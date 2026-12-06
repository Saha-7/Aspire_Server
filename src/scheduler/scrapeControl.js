// src/scheduler/scrapeControl.js
// ─────────────────────────────────────────────────────────────
// Shared rules for AUTOMATED scraping. Used by the scheduler (Function App),
// the API (manual runs + Settings) and the unit tests.
//
//   Global switch  : AppSettings.AUTO_SCRAPE_ENABLED ('true' / 'false')
//   Category switch: CategorySettings.IsScrapEnabled
//   A category is scraped AUTOMATICALLY only when BOTH are ON and it is due.
//   Manual "Run Scraper" ignores both switches (a deliberate admin action).
//
//   Lock           : AppSettings.SCRAPER_LOCK = '<owner>|<expiry UTC>' or ''.
//                    Scheduled runs take it exclusively; manual runs share it
//                    with each other. A scheduled run never starts while a
//                    manual run holds it, and vice versa.
// ─────────────────────────────────────────────────────────────

const sql = require('mssql');

const AUTO_SCRAPE_KEY = 'AUTO_SCRAPE_ENABLED';
const LOCK_KEY        = 'SCRAPER_LOCK';
const DEFAULT_FREQ_DAYS = 7;

const num = (v, d) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : d);

/** Tunables (env vars, all optional). */
function getSchedulerConfig(env = process.env) {
  return {
    timeBudgetMin  : num(env.SCHEDULER_TIME_BUDGET_MIN, 40),  // stop starting work after this (Function timeout is 60)
    lockLeaseMin   : num(env.SCHEDULER_LOCK_LEASE_MIN, 60),
    manualLeaseMin : num(env.MANUAL_SCRAPE_LOCK_LEASE_MIN, 300),
    minSuccessRatio: Math.min(1, num(env.SCRAPE_MIN_SUCCESS_RATIO, 0.5)),
    retryHours     : num(env.SCRAPE_RETRY_HOURS, 6),           // failed category waits this long, not a full cycle
    // Max store pages one hourly run scrapes. Spreads the first backlog (and so the
    // weekly due dates) over many hours instead of one big Bright Data burst.
    maxStorePagesPerRun: num(env.SCHEDULER_MAX_STORE_PAGES_PER_RUN, 10),
  };
}

function parseBool(v) {
  return ['true', '1', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());
}

/** Global switch. Missing row = OFF (safe default: never burn credits by accident). */
async function isAutoScrapeEnabled(pool) {
  const r = await pool.request()
    .input('Key', sql.NVarChar(100), AUTO_SCRAPE_KEY)
    .query('SELECT SettingValue FROM AppSettings WHERE SettingKey = @Key');
  return parseBool(r.recordset[0]?.SettingValue);
}

// ── Lease lock ────────────────────────────────────────────────
// Expiry is stored as 'yyyy-mm-ddThh:mm:ss' (UTC, no Z) so SQL can compare it
// with SYSUTCDATETIME() using style 126.
function leaseValue(owner, minutes, now = new Date()) {
  const exp = new Date(now.getTime() + minutes * 60_000).toISOString().slice(0, 19);
  return `${owner}|${exp}`;
}

function parseLease(value) {
  if (!value || !String(value).includes('|')) return null;
  const [owner, exp] = String(value).split('|');
  return { owner, expiresAt: new Date(`${exp}Z`) };
}

const LEASE_FREE_SQL = `(
  SettingValue IS NULL OR SettingValue = ''
  OR TRY_CONVERT(DATETIME2(0), SUBSTRING(SettingValue, CHARINDEX('|', SettingValue) + 1, 19), 126) < SYSUTCDATETIME()
)`;

/**
 * Try to take the lock. kind = 'sched' (exclusive) or 'manual' (shared between manual runs).
 * Returns { acquired, value, heldBy } — value is what to pass to releaseScrapeLock.
 */
async function acquireScrapeLock(pool, { kind, runId, minutes }) {
  const owner = kind === 'manual' ? 'manual' : `sched:${String(runId).slice(0, 8)}`;
  const value = leaseValue(owner, minutes);
  const extra = kind === 'manual' ? `OR SettingValue LIKE 'manual|%'` : '';

  const r = await pool.request()
    .input('Key',   sql.NVarChar(100), LOCK_KEY)
    .input('Value', sql.NVarChar(100), value)
    .input('By',    sql.NVarChar(150), owner)
    .query(`
      IF NOT EXISTS (SELECT 1 FROM AppSettings WHERE SettingKey = @Key)
        INSERT INTO AppSettings (SettingKey, SettingValue, UpdatedAt, UpdatedBy) VALUES (@Key, '', GETDATE(), 'system');

      UPDATE AppSettings
      SET SettingValue = @Value, UpdatedAt = GETDATE(), UpdatedBy = @By
      WHERE SettingKey = @Key AND (${LEASE_FREE_SQL} ${extra});

      SELECT @@ROWCOUNT AS acquired, (SELECT SettingValue FROM AppSettings WHERE SettingKey = @Key) AS current;
    `);
  const row = r.recordset[0] || {};
  const acquired = Number(row.acquired) === 1;
  return { acquired, value, heldBy: acquired ? null : parseLease(row.current) };
}

/** Release only if we still own it ('manual' releases any manual lease). */
async function releaseScrapeLock(pool, value) {
  const owner = String(value).split('|')[0];
  const pattern = owner === 'manual' ? 'manual|%' : `${owner}|%`;
  await pool.request()
    .input('Key',     sql.NVarChar(100), LOCK_KEY)
    .input('Pattern', sql.NVarChar(100), pattern)
    .query(`UPDATE AppSettings SET SettingValue = '', UpdatedAt = GETDATE(), UpdatedBy = 'system'
            WHERE SettingKey = @Key AND SettingValue LIKE @Pattern`);
}

// ── Planning a scheduled run (pure) ───────────────────────────
function isEnabledFlag(v) {
  return v === true || v === 1 || v === '1' || v === 'true';
}

function isDue(nextDue, now = new Date()) {
  if (!nextDue) return true;
  const t = new Date(nextDue).getTime();
  return Number.isNaN(t) || now.getTime() >= t;
}

/**
 * @param mappings      [{ categoryName, storeName, slug }] from CategoryMappings
 * @param settingsRows  [{ CategoryName, IsScrapEnabled, ScrapFreqDays, ProductCount, NextScrapDueAt }]
 *   (CategorySettings joined with MAX dates from InternalProducts — see loadCategoryScheduleRows)
 * @returns { groups, dueCategories, paused, notDue, noSettings, noProducts }
 *   noProducts: categories with no InternalProducts rows. The scrape dates live on
 *   InternalProducts, so these could never be stamped and used to be "due forever"
 *   (re-scraped every run). They are skipped and logged instead.
 *   groups: [{ storeName, slug, categoryNames }] — only categories that are enabled AND due.
 *   A store page shared by a paused and an enabled category is scraped for the enabled
 *   one only, and only the enabled one gets stamped.
 */
function planScheduledRun(mappings, settingsRows, now = new Date()) {
  const settings = new Map(settingsRows.map(r => [r.CategoryName, r]));
  const dueCategories = new Map();   // name -> { freqDays }
  const paused = new Set(), notDue = new Set(), noSettings = new Set(), noProducts = new Set();

  for (const name of new Set(mappings.map(m => m.categoryName))) {
    const s = settings.get(name);
    if (!s) { noSettings.add(name); continue; }
    if (s.ProductCount !== undefined && !(Number(s.ProductCount) > 0)) { noProducts.add(name); continue; }
    if (!isEnabledFlag(s.IsScrapEnabled)) { paused.add(name); continue; }
    if (!isDue(s.NextScrapDueAt, now)) { notDue.add(name); continue; }
    dueCategories.set(name, { freqDays: num(s.ScrapFreqDays, DEFAULT_FREQ_DAYS), nextDue: s.NextScrapDueAt || null });
  }

  const byKey = new Map();
  for (const m of mappings) {
    if (!dueCategories.has(m.categoryName)) continue;
    const key = `${m.storeName}::${m.slug}`;
    if (!byKey.has(key)) byKey.set(key, { storeName: m.storeName, slug: m.slug, categoryNames: [] });
    const g = byKey.get(key);
    if (!g.categoryNames.includes(m.categoryName)) g.categoryNames.push(m.categoryName);
  }

  return {
    groups: [...byKey.values()],
    dueCategories,
    paused: [...paused], notDue: [...notDue], noSettings: [...noSettings], noProducts: [...noProducts],
  };
}

/**
 * Decide each category's new schedule after a run (pure).
 * @param groupResults [{ categoryNames, saved, failed, completed }]
 *   completed=false → cancelled / timed out / never started.
 * @returns Map name -> { outcome: 'success'|'retry'|'unfinished', lastScrapedAt?, nextDueAt? }
 *   success    : enough products scraped → next due = now + frequency
 *   retry      : too few products (blocked / parser broken) → next due = now + retryHours
 *   unfinished : not every store page finished → leave as is, picked up next run
 */
/**
 * Keep one run within maxStorePages store pages (pure).
 * Whole categories are picked — never only some of a category's store pages, or it
 * would be stamped "done" with stores missing. Most overdue first (never scraped
 * = most overdue), then by name. A category bigger than the limit still runs when
 * it is first in line, so it cannot be starved. The rest stay due for the next run.
 * @returns plan with groups / dueCategories cut down, plus `deferred` (category names)
 */
function limitPlan(plan, maxStorePages) {
  if (!maxStorePages || plan.groups.length <= maxStorePages) return { ...plan, deferred: [] };

  const keyOf = (g) => `${g.storeName}::${g.slug}`;
  const t = (v) => (v ? new Date(v).getTime() || 0 : -Infinity);
  const order = [...plan.dueCategories.entries()]
    .sort((a, b) => (t(a[1].nextDue) - t(b[1].nextDue)) || a[0].localeCompare(b[0]));

  const chosen = new Set();
  const keys = new Set();
  for (const [name] of order) {
    const newKeys = plan.groups.filter(g => g.categoryNames.includes(name)).map(keyOf).filter(k => !keys.has(k));
    if (chosen.size > 0 && keys.size + newKeys.length > maxStorePages) continue;
    chosen.add(name);
    newKeys.forEach(k => keys.add(k));
  }

  const groups = plan.groups
    .map(g => ({ ...g, categoryNames: g.categoryNames.filter(n => chosen.has(n)) }))
    .filter(g => g.categoryNames.length > 0);
  const dueCategories = new Map([...plan.dueCategories].filter(([n]) => chosen.has(n)));
  const deferred = [...plan.dueCategories.keys()].filter(n => !chosen.has(n));
  return { ...plan, groups, dueCategories, deferred };
}

function decideCategoryOutcomes(groupResults, dueCategories, cfg, now = new Date()) {
  const agg = new Map();
  for (const name of dueCategories.keys()) agg.set(name, { saved: 0, failed: 0, unfinished: false, seen: false });

  for (const g of groupResults) {
    for (const name of g.categoryNames) {
      const a = agg.get(name);
      if (!a) continue;
      a.seen = true;
      if (!g.completed) a.unfinished = true;
      a.saved  += g.saved  || 0;
      a.failed += g.failed || 0;
    }
  }

  const out = new Map();
  for (const [name, a] of agg) {
    if (!a.seen || a.unfinished) { out.set(name, { outcome: 'unfinished' }); continue; }
    const total = a.saved + a.failed;
    const ratio = total === 0 ? 0 : a.saved / total;
    if (a.saved > 0 && ratio >= cfg.minSuccessRatio) {
      const freq = dueCategories.get(name).freqDays;
      out.set(name, { outcome: 'success', lastScrapedAt: now, nextDueAt: new Date(now.getTime() + freq * 86_400_000), saved: a.saved, failed: a.failed });
    } else {
      out.set(name, { outcome: 'retry', nextDueAt: new Date(now.getTime() + cfg.retryHours * 3_600_000), saved: a.saved, failed: a.failed });
    }
  }
  return out;
}

// ── SQL reads / writes for the schedule ───────────────────────
// No schema changes: the switch + frequency are on CategorySettings, the dates stay
// on InternalProducts (NVarChar ISO strings, UTC) — MAX() of ISO strings sorts by time.
async function loadCategoryScheduleRows(pool) {
  const r = await pool.request().query(`
    SELECT cs.CategoryName, cs.IsScrapEnabled, cs.ScrapFreqDays,
           ISNULL(ip.ProductCount, 0) AS ProductCount, ip.LastScrapedAt, ip.NextScrapDueAt
    FROM CategorySettings cs
    LEFT JOIN (
      SELECT Category, COUNT(*) AS ProductCount,
             MAX(LastScrapedAt) AS LastScrapedAt, MAX(NextScrapDueAt) AS NextScrapDueAt
      FROM InternalProducts GROUP BY Category
    ) ip ON ip.Category = cs.CategoryName`);
  return r.recordset;
}

const iso = (d) => (d ? new Date(d).toISOString() : null);

/** Stamp one category on all its InternalProducts rows. lastScrapedAt omitted = keep the old value. */
async function stampCategorySchedule(pool, categoryName, { lastScrapedAt = null, nextDueAt }) {
  await pool.request()
    .input('Category', sql.NVarChar(200), categoryName)
    .input('Last',     sql.NVarChar(50),  iso(lastScrapedAt))
    .input('Next',     sql.NVarChar(50),  iso(nextDueAt))
    .query(`
      UPDATE InternalProducts
      SET LastScrapedAt  = COALESCE(@Last, LastScrapedAt),
          NextScrapDueAt = @Next
      WHERE Category = @Category`);
}

module.exports = {
  AUTO_SCRAPE_KEY, LOCK_KEY, DEFAULT_FREQ_DAYS,
  getSchedulerConfig, parseBool, isAutoScrapeEnabled,
  leaseValue, parseLease, acquireScrapeLock, releaseScrapeLock,
  isDue, isEnabledFlag, planScheduledRun, limitPlan, decideCategoryOutcomes,
  loadCategoryScheduleRows, stampCategorySchedule,
};

// tests/scrapeControl.test.js
// Automated-scraping rules: global + per-category switches, due logic, outcomes, lock.
// Offline: SQL is a fake pool. Run: node --test tests/

const test   = require('node:test');
const assert = require('node:assert/strict');
const sc     = require('../src/scheduler/scrapeControl');

const NOW = new Date('2026-12-04T10:00:00Z');
const past = '2026-12-01T00:00:00Z', future = '2026-12-10T00:00:00Z';

const mappings = [
  { categoryName: 'CPU Cooler',        storeName: 'primeabgb', slug: 'cpu-cooler' },
  { categoryName: 'CPU Liquid Cooler', storeName: 'primeabgb', slug: 'cpu-cooler' },   // same store page
  { categoryName: 'RAM',               storeName: 'vedant',    slug: 'ram' },
  { categoryName: 'RAM',               storeName: 'mdcomputers', slug: 'ram' },
  { categoryName: 'SSD',               storeName: 'vedant',    slug: 'ssd' },
  { categoryName: 'Orphan',            storeName: 'vedant',    slug: 'orphan' },
];
const settings = [
  { CategoryName: 'CPU Cooler',        IsScrapEnabled: true,  ScrapFreqDays: 7,  NextScrapDueAt: past },
  { CategoryName: 'CPU Liquid Cooler', IsScrapEnabled: false, ScrapFreqDays: 7,  NextScrapDueAt: past },
  { CategoryName: 'RAM',               IsScrapEnabled: 1,     ScrapFreqDays: 3,  NextScrapDueAt: null },
  { CategoryName: 'SSD',               IsScrapEnabled: true,  ScrapFreqDays: 7,  NextScrapDueAt: future },
];

test('plan: only categories switched ON and due are scraped', () => {
  const p = sc.planScheduledRun(mappings, settings, NOW);
  assert.deepEqual([...p.dueCategories.keys()].sort(), ['CPU Cooler', 'RAM']);
  assert.deepEqual(p.paused, ['CPU Liquid Cooler']);
  assert.deepEqual(p.notDue, ['SSD']);
  assert.deepEqual(p.noSettings, ['Orphan']);
});

test('plan: a shared store page is scraped once and only for the enabled category', () => {
  const p = sc.planScheduledRun(mappings, settings, NOW);
  const cooler = p.groups.find(g => g.slug === 'cpu-cooler');
  assert.deepEqual(cooler.categoryNames, ['CPU Cooler']);
  assert.equal(p.groups.filter(g => g.slug === 'ram').length, 2); // two stores
  assert.equal(p.groups.length, 3);
});

test('plan: everything switched off → nothing to do', () => {
  const off = settings.map(s => ({ ...s, IsScrapEnabled: false }));
  assert.equal(sc.planScheduledRun(mappings, off, NOW).groups.length, 0);
});

test('isDue: null / invalid / past are due, future is not', () => {
  assert.equal(sc.isDue(null, NOW), true);
  assert.equal(sc.isDue('garbage', NOW), true);
  assert.equal(sc.isDue(past, NOW), true);
  assert.equal(sc.isDue(future, NOW), false);
});

test('outcomes: success → +frequency, too few products → retry later, unfinished → untouched', () => {
  const p = sc.planScheduledRun(mappings, settings, NOW);
  const cfg = { minSuccessRatio: 0.5, retryHours: 6 };
  const results = [
    { categoryNames: ['CPU Cooler'], saved: 40, failed: 10, completed: true },
    { categoryNames: ['RAM'], saved: 2, failed: 50, completed: true },
    { categoryNames: ['RAM'], saved: 0, failed: 0, completed: true },
  ];
  const out = sc.decideCategoryOutcomes(results, p.dueCategories, cfg, NOW);
  assert.equal(out.get('CPU Cooler').outcome, 'success');
  assert.equal(out.get('CPU Cooler').nextDueAt.toISOString(), '2026-12-11T10:00:00.000Z');
  assert.equal(out.get('RAM').outcome, 'retry');
  assert.equal(out.get('RAM').nextDueAt.toISOString(), '2026-12-04T16:00:00.000Z');
  assert.equal(out.get('RAM').lastScrapedAt, undefined); // last scraped is not moved on a retry

  const unfinished = sc.decideCategoryOutcomes(
    [{ categoryNames: ['RAM'], saved: 30, failed: 0, completed: true },
     { categoryNames: ['RAM'], saved: 5, failed: 0, completed: false }],   // stopped by time budget
    p.dueCategories, cfg, NOW);
  assert.equal(unfinished.get('RAM').outcome, 'unfinished');
  assert.equal(unfinished.get('CPU Cooler').outcome, 'unfinished');       // never started
});

test('parseBool / lease helpers', () => {
  for (const v of ['true', 'TRUE', '1', 'on', ' yes ']) assert.equal(sc.parseBool(v), true);
  for (const v of ['false', '0', '', null, undefined, 'off']) assert.equal(sc.parseBool(v), false);

  const v = sc.leaseValue('sched:abcd1234', 60, NOW);
  assert.equal(v, 'sched:abcd1234|2026-12-04T11:00:00');
  assert.ok(v.length <= 100);
  const l = sc.parseLease(v);
  assert.equal(l.owner, 'sched:abcd1234');
  assert.equal(l.expiresAt.toISOString(), '2026-12-04T11:00:00.000Z');
  assert.equal(sc.parseLease(''), null);
});

// ── SQL helpers with a fake pool ─────────────────────────────
function fakePool(recordset) {
  const calls = [];
  return {
    calls,
    request() {
      const inputs = {};
      return {
        input(name, _type, value) { inputs[name] = value; return this; },
        async query(text) { calls.push({ text, inputs }); return { recordset: recordset(text, inputs) }; },
      };
    },
  };
}

test('global switch: missing row or "false" = OFF, "true" = ON', async () => {
  assert.equal(await sc.isAutoScrapeEnabled(fakePool(() => [])), false);
  assert.equal(await sc.isAutoScrapeEnabled(fakePool(() => [{ SettingValue: 'false' }])), false);
  assert.equal(await sc.isAutoScrapeEnabled(fakePool(() => [{ SettingValue: 'true' }])), true);
});

test('lock: scheduled run gets an exclusive lease; manual runs may share theirs', async () => {
  const taken = fakePool(() => [{ acquired: 0, current: 'manual|2026-12-04T15:00:00' }]);
  const r = await sc.acquireScrapeLock(taken, { kind: 'sched', runId: 'abcdef123456', minutes: 60 });
  assert.equal(r.acquired, false);
  assert.equal(r.heldBy.owner, 'manual');
  assert.ok(!taken.calls[0].text.includes("LIKE 'manual|%'"), 'scheduler must not join a manual lease');

  const manual = fakePool(() => [{ acquired: 1, current: '' }]);
  const m = await sc.acquireScrapeLock(manual, { kind: 'manual', runId: 'x', minutes: 300 });
  assert.equal(m.acquired, true);
  assert.ok(m.value.startsWith('manual|'));
  assert.ok(manual.calls[0].text.includes("LIKE 'manual|%'"));
});

test('lock release only clears our own lease', async () => {
  const pool = fakePool(() => []);
  await sc.releaseScrapeLock(pool, 'sched:abcd1234|2026-12-04T11:00:00');
  assert.equal(pool.calls[0].inputs.Pattern, 'sched:abcd1234|%');
  await sc.releaseScrapeLock(pool, 'manual|2026-12-04T11:00:00');
  assert.equal(pool.calls[1].inputs.Pattern, 'manual|%');
});

test('plan: categories with no InternalProducts rows are skipped (no more "due forever")', () => {
  const rows = settings.map(s => ({ ...s, ProductCount: s.CategoryName === 'RAM' ? 0 : 12 }));
  const p = sc.planScheduledRun(mappings, rows, NOW);
  assert.deepEqual(p.noProducts, ['RAM']);
  assert.deepEqual([...p.dueCategories.keys()], ['CPU Cooler']);
});

test('stamp writes ISO strings to InternalProducts (no schema change)', async () => {
  const pool = fakePool(() => []);
  await sc.stampCategorySchedule(pool, 'RAM', { nextDueAt: new Date('2026-12-04T16:00:00Z') });
  const { text, inputs } = pool.calls[0];
  assert.match(text, /UPDATE InternalProducts/);
  assert.equal(inputs.Next, '2026-12-04T16:00:00.000Z');
  assert.equal(inputs.Last, null, 'retry keeps the old LastScrapedAt');
});

// ── per-run store-page limit ──────────────────────────────────
function bigPlan() {
  const maps = [], rows = [];
  // 6 categories × 3 stores = 18 store pages; 'Cat-B' and 'Cat-D' have older due dates
  for (const c of ['Cat-A', 'Cat-B', 'Cat-C', 'Cat-D', 'Cat-E', 'Cat-F']) {
    for (const st of ['s1', 's2', 's3']) maps.push({ categoryName: c, storeName: st, slug: c.toLowerCase() });
    rows.push({ CategoryName: c, IsScrapEnabled: true, ScrapFreqDays: 7, ProductCount: 5,
      NextScrapDueAt: c === 'Cat-B' ? '2026-11-01T00:00:00Z' : c === 'Cat-D' ? '2026-11-15T00:00:00Z' : null });
  }
  return sc.planScheduledRun(maps, rows, NOW);
}

test('limit: default is 10 store pages per run', () => {
  assert.equal(sc.getSchedulerConfig({}).maxStorePagesPerRun, 10);
  assert.equal(sc.getSchedulerConfig({ SCHEDULER_MAX_STORE_PAGES_PER_RUN: '25' }).maxStorePagesPerRun, 25);
});

test('limit: whole categories only, never-scraped first, then oldest due, rest deferred', () => {
  const p = sc.limitPlan(bigPlan(), 10);
  assert.ok(p.groups.length <= 10);
  assert.deepEqual([...p.dueCategories.keys()].sort(), ['Cat-A', 'Cat-C', 'Cat-E']); // 3 never-scraped × 3 pages = 9
  assert.deepEqual(p.deferred.sort(), ['Cat-B', 'Cat-D', 'Cat-F']);
  for (const name of p.dueCategories.keys()) {
    assert.equal(p.groups.filter(g => g.categoryNames.includes(name)).length, 3, `${name} must keep all its store pages`);
  }
});

test('limit: under the limit nothing changes; an oversized first category still runs', () => {
  const plan = bigPlan();
  assert.equal(sc.limitPlan(plan, 50).groups.length, 18);
  assert.deepEqual(sc.limitPlan(plan, 50).deferred, []);
  const tiny = sc.limitPlan(plan, 2);
  assert.equal(tiny.dueCategories.size, 1, 'first category (3 pages) runs even though the limit is 2');
});

test('limit: a store page shared with a deferred category is stamped only for the chosen one', () => {
  const maps = [
    { categoryName: 'X', storeName: 's', slug: 'shared' }, { categoryName: 'Y', storeName: 's', slug: 'shared' },
    { categoryName: 'Y', storeName: 's', slug: 'y2' },
  ];
  const rows = ['X', 'Y'].map(c => ({ CategoryName: c, IsScrapEnabled: true, ScrapFreqDays: 7, ProductCount: 1, NextScrapDueAt: null }));
  const p = sc.limitPlan(sc.planScheduledRun(maps, rows, NOW), 1);
  assert.deepEqual(p.groups, [{ storeName: 's', slug: 'shared', categoryNames: ['X'] }]);
  assert.deepEqual(p.deferred, ['Y']);
});

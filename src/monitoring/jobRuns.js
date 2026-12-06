// src/monitoring/jobRuns.js
// ─────────────────────────────────────────────────────────────
// runJob(): the wrapper every timer job uses.
//
//   await runJob('sp-only-sync', () => syncSPOnly(), { trigger: 'timer' });
//
//   1. runs the job
//   2. updates the job's status JSON in Blob Storage (jobStatusStore — no DB tables)
//   3. decides if an alert mail is due (alertPolicy) and sends it (notifier)
//   4. re-throws the job's error, so the Function host also records a failure
//
// Monitoring must never break a job: every storage / mail problem here is logged
// and swallowed. Without AZURE_BLOB_LOG_CONNECTION_STRING there is no status
// (and so no throttling); alert mails stay dormant until the ALERT_* settings exist.
//
// Watchdog: runWatchdog() alerts when a job has NOT RUN AT ALL for too long
// (crashed host, disabled timer, broken deploy). It runs in the same Function App,
// so it cannot report the whole app being down — phase 2 (Azure Monitor) covers that.
// ─────────────────────────────────────────────────────────────

const os = require('os');
const { log } = require('../../blobLogger');
const { applyRun, markAlertSent, findStaleJobs, decideWatchdogAlert } = require('./alertPolicy');
const store = require('./jobStatusStore');
const notifier = require('./notifier');

const HOST = (process.env.LOG_SOURCE
  || (process.env.FUNCTIONS_WORKER_RUNTIME ? 'func' : process.env.WEBSITE_SITE_NAME ? 'api' : `local-${os.hostname()}`)).slice(0, 100);

// Jobs the watchdog expects to see, with how old their newest run may be.
// (internal sync every 30 min, SP sync every 10 min, scheduler hourly — it records
// SKIPPED runs while automated scraping is OFF, so it is always expected.)
const WATCHED_JOBS = [
  { name: 'internal-db-sync', label: 'InternalProducts sync', everyMin: 30, maxAgeMin: 75 },
  { name: 'sp-only-sync',     label: 'SP-only sync',          everyMin: 10, maxAgeMin: 35 },
  { name: 'scheduler',        label: 'Automated scraper',     everyMin: 60, maxAgeMin: 150 },
];
const WATCHDOG = { name: 'job-watchdog', label: 'Watchdog', everyMin: 15, maxAgeMin: 40 };
const JOB_LABELS = Object.fromEntries([...WATCHED_JOBS, WATCHDOG].map(j => [j.name, j.label]));
const labelOf = (name) => JOB_LABELS[name] || name;

const remindHours = () => Number(process.env.ALERT_REMIND_HOURS) > 0 ? Number(process.env.ALERT_REMIND_HOURS) : 3;

/** Map a job's return value to { status, rows, summary }. Jobs may return { jobStatus, rows, summary }. */
function interpretResult(result) {
  if (!result || typeof result !== 'object') return { status: 'SUCCESS', rows: null, summary: null };
  const status = result.jobStatus || 'SUCCESS';
  const rows = result.rows ?? result.rowsTouched ?? result.rowsChanged ?? null;
  const summary = result.summary || null;
  return { status, rows: rows != null && Number.isFinite(Number(rows)) ? Number(rows) : null, summary };
}

function buildJobAlertMail(jobName, alert, run) {
  return notifier.renderAlertEmail({
    type: alert.type,
    jobName: labelOf(jobName),
    errorMessage: alert.type === 'recovered' ? null : run.errorMessage,
    rows: [
      ['Status', alert.type === 'recovered' ? 'Succeeded again' : 'Failed'],
      alert.type === 'recovered'
        ? ['Failed runs before this', String(alert.consecutiveFailures)]
        : ['Failures in a row', String(alert.consecutiveFailures)],
      ['Last success before this', notifier.fmtIST(alert.lastSuccessAt)],
      ['Duration', `${run.durationSec}s`],
      ['Host', HOST],
    ],
  });
}

/**
 * Run a job with status tracking + alerting. Returns the job's result; re-throws its error.
 * @param deps for tests: { store, notifier, now }
 */
async function runJob(jobName, fn, { trigger = 'timer', logFn = () => {}, deps = {} } = {}) {
  const st = deps.store || store;
  const mailer = deps.notifier || notifier;
  const startedAt = deps.now ? deps.now() : new Date();
  const t0 = Date.now();

  let result, jobError = null;
  try {
    result = await fn();
  } catch (err) {
    jobError = err;
  }

  const durationSec = Math.round((Date.now() - t0) / 100) / 10;
  const outcome = jobError ? { status: 'FAILED', rows: null, summary: null } : interpretResult(result);
  const run = {
    job: jobName, startedAt, status: outcome.status, durationSec, rows: outcome.rows,
    summary: outcome.summary ? `${outcome.summary} (${trigger})` : trigger,
    error: jobError ? (jobError.stack || jobError.message || String(jobError)) : null,
    errorMessage: jobError ? (jobError.message || String(jobError)) : null,
    host: HOST,
  };

  try {
    let alert = null;
    const saved = await st.update(jobName, (prev) => {
      const r = applyRun(prev, run, { remindHours: remindHours() });
      alert = r.alert;
      return r.status;
    });

    if (!saved.ok) {
      log('WARN', 'jobRuns.js', 'runJob', `${jobName}: status not saved (${saved.reason})`);
      logFn(`⚠️ job status not saved: ${saved.reason}`);
      // No status → no throttling: still report a failure, never a reminder storm of successes.
      if (jobError) alert = { type: 'failure', consecutiveFailures: 1, lastSuccessAt: null };
      else alert = null;
    }

    if (alert) {
      const { subject, html } = buildJobAlertMail(jobName, alert, run);
      const sent = await mailer.sendAlertMail({ subject, html });
      if (sent.sent && saved.ok) {
        await st.update(jobName, (prev) => (prev ? markAlertSent(prev, alert.type) : undefined));
      }
    }
  } catch (err) {
    log('WARN', 'jobRuns.js', 'runJob', `${jobName}: monitoring step failed: ${err.message}`);
  }

  if (jobError) throw jobError;
  return result;
}

// ── Watchdog ──────────────────────────────────────────────────
async function runWatchdog({ logFn = () => {}, deps = {} } = {}) {
  const st = deps.store || store;
  const mailer = deps.notifier || notifier;
  const now = deps.now ? deps.now() : new Date();

  const statuses = await Promise.all(WATCHED_JOBS.map(j => st.read(j.name)));
  const lastRun = new Map();
  WATCHED_JOBS.forEach((j, i) => { if (statuses[i]?.lastRunAt) lastRun.set(j.name, new Date(statuses[i].lastRunAt)); });

  // Jobs that never reported yet (e.g. right after deploy) are not "stale".
  const stale = findStaleJobs(WATCHED_JOBS.filter(j => lastRun.has(j.name)), lastRun, now);
  const staleKey = stale.map(s => s.name).sort().join(',');

  const prev = await st.read(WATCHDOG.name);
  const type = decideWatchdogAlert(prev, staleKey, now, remindHours());

  let sent = false;
  if (type) {
    const names = type === 'stale' ? stale.map(s => labelOf(s.name)) : String(prev.alertedKey || '').split(',').filter(Boolean).map(labelOf);
    const { subject, html } = notifier.renderAlertEmail({
      type,
      jobName: names.join(', ') || 'Background jobs',
      rows: type === 'stale'
        ? stale.map(s => [labelOf(s.name), `last run ${notifier.fmtIST(s.lastRunAt)} — expected every ${s.everyMin} min`])
        : [['Status', 'Running on schedule again']],
    });
    sent = (await mailer.sendAlertMail({ subject, html })).sent;
  }

  await st.update(WATCHDOG.name, (p) => {
    const base = p || { job: WATCHDOG.name };
    const next = { ...base, lastRunAt: now.toISOString(), lastStatus: 'SUCCESS', lastSuccessAt: now.toISOString(),
      staleKey, summary: staleKey ? `STALE: ${staleKey}` : 'OK' };
    if (sent) Object.assign(next, { lastAlertAt: now.toISOString(), lastAlertType: type, alertedKey: type === 'stale' ? staleKey : null });
    return next;
  });

  logFn(`watchdog: ${staleKey ? `STALE ${staleKey}` : 'OK'}${sent ? ' (alert sent)' : ''}`);
  return { stale: stale.map(s => s.name), alertType: type, alertSent: sent };
}

// ── System Health (API) ───────────────────────────────────────
async function getSystemHealth({ deps = {} } = {}) {
  const st = deps.store || store;
  const now = deps.now ? deps.now() : new Date();
  const jobs = [...WATCHED_JOBS, WATCHDOG];
  const statuses = await Promise.all(jobs.map(j => st.read(j.name)));

  return jobs.map((j, i) => {
    const s = statuses[i];
    const stale = s?.lastRunAt ? (now - new Date(s.lastRunAt)) / 60_000 > j.maxAgeMin : null;
    return {
      job: j.name, label: j.label, everyMin: j.everyMin,
      health: !s?.lastRunAt ? 'unknown' : stale ? 'stale' : s.lastStatus === 'FAILED' ? 'failing' : 'ok',
      lastRunAt: s?.lastRunAt || null,
      lastStatus: s?.lastStatus || null,
      lastSuccessAt: s?.lastSuccessAt || null,
      consecutiveFailures: s?.consecutiveFailures || 0,
      lastError: s?.lastError ? String(s.lastError).split('\n')[0].slice(0, 300) : null,
      lastAlertAt: s?.lastAlertAt || null,
      recent: s?.recent || [],
    };
  });
}

module.exports = { runJob, runWatchdog, getSystemHealth, interpretResult, WATCHED_JOBS };

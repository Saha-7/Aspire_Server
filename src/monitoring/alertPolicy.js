// src/monitoring/alertPolicy.js
// ─────────────────────────────────────────────────────────────
// Pure rules (no I/O). Each job keeps ONE small status object (stored as JSON in
// Blob Storage, see jobStatusStore.js). applyRun() turns "previous status + this run"
// into "new status + which alert mail, if any":
//
//   failure   : first failed run after a success → mail now
//   reminder  : still failing → one reminder every ALERT_REMIND_HOURS (default 3)
//   recovered : first success after a failure streak that was alerted
//   null      : stay quiet (an SP-only sync failing every 10 min must not
//               send ~144 mails a day)
// SKIPPED runs (e.g. scheduler while automated scraping is OFF) only update lastRunAt.
// ─────────────────────────────────────────────────────────────

const OK = new Set(['SUCCESS', 'PARTIAL']);
const RECENT_MAX = 10;

function emptyStatus(job) {
  return {
    job, lastRunAt: null, lastStatus: null, lastSuccessAt: null,
    consecutiveFailures: 0, failingSince: null, lastError: null,
    lastAlertAt: null, lastAlertType: null, recent: [],
  };
}

/**
 * @param prev  previous status object (or null)
 * @param run   { job, startedAt: Date, status, durationSec, rows, summary, error, host }
 * @returns { status: newStatusObject, alert: { type, consecutiveFailures, lastSuccessAt } | null }
 *   The caller sets lastAlertAt/lastAlertType via markAlertSent() only when the mail really went out.
 */
function applyRun(prev, run, { remindHours = 3 } = {}) {
  const p = prev ? { ...emptyStatus(run.job), ...prev } : emptyStatus(run.job);
  const at = new Date(run.startedAt).toISOString();
  const s = { ...p, lastRunAt: at, lastStatus: run.status, host: run.host || p.host || null };

  s.recent = [{
    startedAt: at, status: run.status, durationSec: run.durationSec ?? null,
    rows: run.rows ?? null, summary: run.summary ?? null,
    error: run.error ? String(run.error).split('\n')[0].slice(0, 300) : null,
  }, ...(p.recent || [])].slice(0, RECENT_MAX);

  let alert = null;
  const alertedThisStreak = p.failingSince && p.lastAlertAt && p.lastAlertAt >= p.failingSince;

  if (run.status === 'FAILED') {
    s.consecutiveFailures = (p.consecutiveFailures || 0) + 1;
    s.failingSince = p.consecutiveFailures > 0 && p.failingSince ? p.failingSince : at;
    s.lastError = run.error ? String(run.error).slice(0, 2000) : 'unknown error';
    const info = { consecutiveFailures: s.consecutiveFailures, lastSuccessAt: p.lastSuccessAt };
    if (s.consecutiveFailures === 1 || !alertedThisStreak) {
      alert = { type: 'failure', ...info };
    } else {
      const hours = (new Date(at) - new Date(p.lastAlertAt)) / 3_600_000;
      if (hours >= remindHours) alert = { type: 'reminder', ...info };
    }
  } else if (OK.has(run.status)) {
    if (p.consecutiveFailures > 0 && alertedThisStreak) {
      alert = { type: 'recovered', consecutiveFailures: p.consecutiveFailures, lastSuccessAt: p.lastSuccessAt };
    }
    s.consecutiveFailures = 0;
    s.failingSince = null;
    s.lastSuccessAt = at;
  }
  // SKIPPED: nothing besides lastRunAt / recent

  return { status: s, alert };
}

function markAlertSent(status, type, at = new Date()) {
  return { ...status, lastAlertAt: new Date(at).toISOString(), lastAlertType: type };
}

/**
 * Watchdog: which jobs have not RUN at all (any status) within their window.
 * @param jobs    [{ name, maxAgeMin }]
 * @param lastRun Map name -> Date of the newest run, or missing
 */
function findStaleJobs(jobs, lastRun, now = new Date()) {
  return jobs
    .map(j => {
      const at = lastRun.get(j.name) || null;
      const ageMin = at ? (now.getTime() - at.getTime()) / 60_000 : Infinity;
      return { ...j, lastRunAt: at, ageMin };
    })
    .filter(j => j.ageMin > j.maxAgeMin);
}

/**
 * Watchdog alert decision (pure).
 * @param prev { staleKey, lastAlertAt, lastAlertType } stored in the watchdog's own status
 * @param staleKey sorted comma list of stale job names ('' = all fine)
 * @returns 'stale' | 'recovered' | null
 */
function decideWatchdogAlert(prev, staleKey, now = new Date(), remindHours = 3) {
  const lastAlertedStale = prev?.lastAlertType === 'stale' ? prev.alertedKey : null;
  if (staleKey) {
    if (!lastAlertedStale || lastAlertedStale !== staleKey) return 'stale';
    const hours = (now - new Date(prev.lastAlertAt)) / 3_600_000;
    return hours >= remindHours ? 'stale' : null;
  }
  return lastAlertedStale ? 'recovered' : null;
}

module.exports = { applyRun, markAlertSent, emptyStatus, findStaleJobs, decideWatchdogAlert, RECENT_MAX };

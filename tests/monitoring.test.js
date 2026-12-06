// tests/monitoring.test.js
// Alert rules, job status store (fake blob container), runJob/watchdog with fakes,
// and the Graph mailer with a FAKE fetch. Nothing is sent anywhere; blobLogger is
// replaced via require.cache.
// Run: node --test tests/

const test   = require('node:test');
const assert = require('node:assert/strict');
const path   = require('path');

const blobPath = path.resolve(__dirname, '../blobLogger.js');
require.cache[blobPath] = { id: blobPath, filename: blobPath, loaded: true,
  exports: { log: () => {}, flush: async () => {} } };

const { applyRun, markAlertSent, findStaleJobs, decideWatchdogAlert } = require('../src/monitoring/alertPolicy');
const notifier = require('../src/monitoring/notifier');
const statusStore = require('../src/monitoring/jobStatusStore');
const { runJob, runWatchdog, getSystemHealth, interpretResult } = require('../src/monitoring/jobRuns');

const T0 = new Date('2026-12-04T10:00:00Z');
const at = (min) => new Date(T0.getTime() + min * 60_000);
const run = (status, min, extra = {}) => ({ job: 'sp-only-sync', startedAt: at(min), status, durationSec: 1, ...extra });

// ── alert rules ───────────────────────────────────────────────
test('first failure after a success → alert; then quiet; reminder after 3h; recovered once', () => {
  let s = applyRun(null, run('SUCCESS', 0)).status;
  assert.equal(s.lastSuccessAt, at(0).toISOString());

  let r = applyRun(s, run('FAILED', 10, { error: 'boom\nstack' }));
  assert.equal(r.alert.type, 'failure');
  assert.equal(r.status.consecutiveFailures, 1);
  s = markAlertSent(r.status, 'failure', at(10));

  r = applyRun(s, run('FAILED', 20));
  assert.equal(r.alert, null, 'no mail 10 minutes later');
  s = r.status;
  assert.equal(s.consecutiveFailures, 2);

  r = applyRun(s, run('FAILED', 10 + 180));
  assert.equal(r.alert.type, 'reminder');
  assert.equal(r.alert.consecutiveFailures, 3);
  s = markAlertSent(r.status, 'reminder', at(190));

  r = applyRun(s, run('SUCCESS', 200));
  assert.equal(r.alert.type, 'recovered');
  assert.equal(r.status.consecutiveFailures, 0);
  s = markAlertSent(r.status, 'recovered', at(200));

  assert.equal(applyRun(s, run('SUCCESS', 210)).alert, null);
});

test('failing streak where no mail went out yet (mailer not configured) → keeps trying "failure"', () => {
  let s = applyRun(null, run('FAILED', 0)).status;             // alert not marked as sent
  const r = applyRun(s, run('FAILED', 10));
  assert.equal(r.alert.type, 'failure');
  s = r.status;
  assert.equal(applyRun(s, run('SUCCESS', 20)).alert, null, 'no "recovered" for a streak nobody was told about');
});

test('SKIPPED runs only move lastRunAt and keep the recent list short', () => {
  let s = applyRun(null, run('SUCCESS', 0)).status;
  for (let i = 1; i <= 15; i++) s = applyRun(s, run('SKIPPED', i)).status;
  assert.equal(s.lastStatus, 'SKIPPED');
  assert.equal(s.lastSuccessAt, at(0).toISOString());
  assert.equal(s.recent.length, 10);
});

test('watchdog: stale detection and alert decisions', () => {
  const jobs = [{ name: 'a', maxAgeMin: 35 }, { name: 'b', maxAgeMin: 75 }, { name: 'c', maxAgeMin: 10 }];
  const last = new Map([['a', at(-50)], ['b', at(-30)]]);
  assert.deepEqual(findStaleJobs(jobs, last, T0).map(j => j.name), ['a', 'c']);

  assert.equal(decideWatchdogAlert(null, 'a', T0), 'stale');
  const alerted = { lastAlertType: 'stale', alertedKey: 'a', lastAlertAt: at(-30).toISOString() };
  assert.equal(decideWatchdogAlert(alerted, 'a', T0), null);
  assert.equal(decideWatchdogAlert(alerted, 'a,b', T0), 'stale');
  assert.equal(decideWatchdogAlert(alerted, 'a', at(200)), 'stale');
  assert.equal(decideWatchdogAlert(alerted, '', T0), 'recovered');
  assert.equal(decideWatchdogAlert({ lastAlertType: 'recovered' }, '', T0), null);
});

test('interpretResult maps job return values', () => {
  assert.deepEqual(interpretResult({ rowsTouched: 12 }), { status: 'SUCCESS', rows: 12, summary: null });
  assert.deepEqual(interpretResult({ jobStatus: 'SKIPPED', summary: 'disabled' }), { status: 'SKIPPED', rows: null, summary: 'disabled' });
  assert.equal(interpretResult(undefined).status, 'SUCCESS');
});

// ── job status store (fake blob container with ETags) ─────────
function fakeContainer() {
  const blobs = new Map(); // name -> { text, etag }
  let n = 0;
  const state = { blobs, clashOnce: false };
  state.client = {
    getBlockBlobClient(name) {
      return {
        async download() {
          const b = blobs.get(name);
          if (!b) { const e = new Error('BlobNotFound'); e.statusCode = 404; throw e; }
          return { etag: b.etag, readableStreamBody: (async function* () { yield Buffer.from(b.text); })() };
        },
        async upload(body, _len, opts) {
          const b = blobs.get(name);
          const c = opts.conditions || {};
          if (state.clashOnce) { state.clashOnce = false; blobs.set(name, { text: b ? b.text : '{}', etag: `e${++n}` }); }
          const cur = blobs.get(name);
          if ((c.ifMatch && (!cur || cur.etag !== c.ifMatch)) || (c.ifNoneMatch === '*' && cur)) {
            const e = new Error('ConditionNotMet'); e.statusCode = 412; throw e;
          }
          blobs.set(name, { text: body, etag: `e${++n}` });
        },
      };
    },
  };
  return state;
}

test('store: creates, updates, retries after an ETag clash, no-op without config', async () => {
  const fc = fakeContainer();
  let r = await statusStore.update('x', () => ({ v: 1 }), { container: fc.client });
  assert.equal(r.ok, true);
  assert.deepEqual(await statusStore.read('x', { container: fc.client }), { v: 1 });
  assert.equal(statusStore.blobName('x'), 'job-status/x.json');

  fc.clashOnce = true;   // someone else writes between our read and write
  let calls = 0;
  r = await statusStore.update('x', (prev) => { calls++; return { v: (prev?.v || 0) + 1 }; }, { container: fc.client });
  assert.equal(r.ok, true);
  assert.equal(calls, 2, 'fn re-applied on fresh data after the clash');

  const none = await statusStore.update('x', () => ({}), { container: null });
  assert.deepEqual(none, { ok: false, reason: 'not-configured', data: null });
  assert.equal(await statusStore.read('x', { container: null }), null);
});

// ── runJob / watchdog / system health with fakes ──────────────
function memStore() {
  const m = new Map();
  return {
    m,
    async read(job) { return m.get(job) ?? null; },
    async update(job, fn) { const next = await fn(m.get(job) ?? null); if (next !== undefined) m.set(job, next); return { ok: true, data: next }; },
  };
}
function fakeMailer(sent = true) {
  const mails = [];
  return { mails, async sendAlertMail(m) { mails.push(m); return { sent }; } };
}

test('runJob: success recorded; failure mailed once, re-thrown; status stores the error', async () => {
  const st = memStore(), mail = fakeMailer();
  const ok = await runJob('sp-only-sync', async () => ({ rowsChanged: 5 }), { deps: { store: st, notifier: mail } });
  assert.equal(ok.rowsChanged, 5);
  assert.equal(st.m.get('sp-only-sync').lastStatus, 'SUCCESS');
  assert.equal(st.m.get('sp-only-sync').recent[0].rows, 5);

  await assert.rejects(runJob('sp-only-sync', async () => { throw new Error('SQL timeout'); }, { deps: { store: st, notifier: mail } }), /SQL timeout/);
  await assert.rejects(runJob('sp-only-sync', async () => { throw new Error('SQL timeout'); }, { deps: { store: st, notifier: mail } }), /SQL timeout/);
  assert.equal(mail.mails.length, 1, 'second failure in a row is not mailed again');
  assert.match(mail.mails[0].subject, /FAILED: SP-only sync/);
  const s = st.m.get('sp-only-sync');
  assert.equal(s.consecutiveFailures, 2);
  assert.match(s.lastError, /SQL timeout/);
  assert.equal(s.lastAlertType, 'failure');

  await runJob('sp-only-sync', async () => ({ rowsChanged: 1 }), { deps: { store: st, notifier: mail } });
  assert.match(mail.mails[1].subject, /RECOVERED/);
});

test('runJob: a broken status store never breaks the job', async () => {
  const brokenStore = { async read() { throw new Error('x'); }, async update() { throw new Error('storage down'); } };
  const r = await runJob('internal-db-sync', async () => ({ rowsTouched: 3 }), { deps: { store: brokenStore, notifier: fakeMailer() } });
  assert.equal(r.rowsTouched, 3);
});

test('watchdog: mails once for a job that stopped running, then "recovered"', async () => {
  const st = memStore(), mail = fakeMailer();
  st.m.set('sp-only-sync', { lastRunAt: at(-60).toISOString(), lastStatus: 'SUCCESS' });
  st.m.set('internal-db-sync', { lastRunAt: at(-5).toISOString(), lastStatus: 'SUCCESS' });

  let r = await runWatchdog({ deps: { store: st, notifier: mail, now: () => T0 } });
  assert.deepEqual(r.stale, ['sp-only-sync']);
  assert.equal(mail.mails.length, 1);
  assert.match(mail.mails[0].subject, /NOT RUNNING: SP-only sync/);

  r = await runWatchdog({ deps: { store: st, notifier: mail, now: () => at(15) } });
  assert.equal(mail.mails.length, 1, 'no repeat within the reminder window');

  st.m.set('sp-only-sync', { lastRunAt: at(20).toISOString(), lastStatus: 'SUCCESS' });
  r = await runWatchdog({ deps: { store: st, notifier: mail, now: () => at(25) } });
  assert.equal(r.alertType, 'recovered');
  assert.equal(mail.mails.length, 2);

  const health = await getSystemHealth({ deps: { store: st, now: () => at(25) } });
  assert.equal(health.find(h => h.job === 'sp-only-sync').health, 'ok');
  assert.equal(health.find(h => h.job === 'scheduler').health, 'unknown');
});

// ── notifier ──────────────────────────────────────────────────
const CONFIGURED = {
  ALERT_TENANT_ID: 'tenant-1', ALERT_CLIENT_ID: 'client-1', ALERT_CLIENT_SECRET: 'secret-1',
  ALERT_SENDER: 'alerts@example.com', ALERT_RECIPIENTS: 'a@example.com; b@example.com',
};

function fakeFetch({ tokenStatus = 200, sendStatus = 202 } = {}) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('/oauth2/v2.0/token')) {
      return { ok: tokenStatus === 200, status: tokenStatus,
        json: async () => (tokenStatus === 200 ? { access_token: 'tok', expires_in: 3600 } : { error: 'invalid_client' }) };
    }
    return { ok: sendStatus < 300, status: sendStatus, text: async () => 'denied' };
  };
  fn.calls = calls;
  return fn;
}

test('mailer: not configured → skipped, nothing called', async () => {
  const f = fakeFetch();
  const r = await notifier.sendAlertMail({ subject: 's', html: 'h' }, { env: {}, fetchImpl: f });
  assert.deepEqual(r, { sent: false, reason: 'not-configured' });
  assert.equal(f.calls.length, 0);
});

test('mailer: token + sendMail to every recipient', async () => {
  notifier._resetTokenCache();
  const f = fakeFetch();
  const r = await notifier.sendAlertMail({ subject: 'Subj', html: '<b>x</b>' }, { env: CONFIGURED, fetchImpl: f });
  assert.equal(r.sent, true);
  assert.equal(f.calls[0].url, 'https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token');
  assert.match(f.calls[0].opts.body, /grant_type=client_credentials/);
  assert.equal(f.calls[1].url, 'https://graph.microsoft.com/v1.0/users/alerts%40example.com/sendMail');
  assert.equal(f.calls[1].opts.headers.Authorization, 'Bearer tok');
  const msg = JSON.parse(f.calls[1].opts.body).message;
  assert.deepEqual(msg.toRecipients.map(r => r.emailAddress.address), ['a@example.com', 'b@example.com']);
  assert.equal(msg.body.contentType, 'HTML');
});

test('mailer never throws on Graph errors', async () => {
  notifier._resetTokenCache();
  const bad = await notifier.sendAlertMail({ subject: 's', html: 'h' }, { env: CONFIGURED, fetchImpl: fakeFetch({ tokenStatus: 401 }) });
  assert.equal(bad.sent, false);
  notifier._resetTokenCache();
  const denied = await notifier.sendAlertMail({ subject: 's', html: 'h' }, { env: CONFIGURED, fetchImpl: fakeFetch({ sendStatus: 403 }) });
  assert.equal(denied.sent, false);
  assert.match(denied.reason, /403/);
});

test('email template escapes error text and names the job', () => {
  const { subject, html } = notifier.renderAlertEmail({
    type: 'failure', jobName: 'SP-only sync', errorMessage: '<script>alert(1)</script>', rows: [['Failures in a row', '2']],
  });
  assert.equal(subject, '[TPS Aspire] FAILED: SP-only sync');
  assert.ok(!html.includes('<script>'));
  assert.ok(html.includes('&lt;script&gt;'));
  assert.ok(html.includes('Failures in a row'));
});

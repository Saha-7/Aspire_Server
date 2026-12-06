// src/monitoring/notifier.js
// ─────────────────────────────────────────────────────────────
// Sends alert emails through Microsoft Graph (client-credentials flow), the same
// method other TPS internal apps use:
//   POST https://login.microsoftonline.com/{tenant}/oauth2/v2.0/token
//   POST https://graph.microsoft.com/v1.0/users/{sender}/sendMail
//
// App settings (Function App / API / .env) — all needed, otherwise mails are
// skipped and only logged (everything else keeps working):
//   ALERT_TENANT_ID, ALERT_CLIENT_ID, ALERT_CLIENT_SECRET  (app registration with Graph Mail.Send)
//   ALERT_SENDER       mailbox the mail is sent from (e.g. a shared internal-alerts mailbox)
//   ALERT_RECIPIENTS   comma-separated list of addresses
//
// sendAlertMail() NEVER throws: a broken mailer must not break a sync.
// ─────────────────────────────────────────────────────────────

const { log } = require('../../blobLogger');

const APP_NAME = 'TPS Aspire';

function getMailConfig(env = process.env) {
  const cfg = {
    tenantId    : env.ALERT_TENANT_ID,
    clientId    : env.ALERT_CLIENT_ID,
    clientSecret: env.ALERT_CLIENT_SECRET,
    sender      : env.ALERT_SENDER,
    recipients  : String(env.ALERT_RECIPIENTS || '').split(/[,;]/).map(s => s.trim()).filter(Boolean),
  };
  cfg.configured = Boolean(cfg.tenantId && cfg.clientId && cfg.clientSecret && cfg.sender && cfg.recipients.length);
  return cfg;
}

let _token = null;
let _tokenExp = 0;

async function getGraphToken(cfg, fetchImpl) {
  if (_token && Date.now() < _tokenExp - 60_000) return _token;
  const res = await fetchImpl(`https://login.microsoftonline.com/${encodeURIComponent(cfg.tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: cfg.clientId,
      client_secret: cfg.clientSecret,
      scope: 'https://graph.microsoft.com/.default',
      grant_type: 'client_credentials',
    }).toString(),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || !body.access_token) {
    throw new Error(`token request failed (${res.status}): ${body.error_description || body.error || 'no access_token'}`);
  }
  _token = body.access_token;
  _tokenExp = Date.now() + (Number(body.expires_in) || 3600) * 1000;
  return _token;
}

/**
 * @returns { sent: boolean, reason?: string }
 */
async function sendAlertMail({ subject, html }, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const cfg = getMailConfig(env);
  if (!cfg.configured) {
    log('WARN', 'notifier.js', 'sendAlertMail', `Alert mail NOT sent (ALERT_* settings missing): ${subject}`);
    return { sent: false, reason: 'not-configured' };
  }
  try {
    const token = await getGraphToken(cfg, fetchImpl);
    const res = await fetchImpl(`https://graph.microsoft.com/v1.0/users/${encodeURIComponent(cfg.sender)}/sendMail`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: {
          subject,
          body: { contentType: 'HTML', content: html },
          toRecipients: cfg.recipients.map(address => ({ emailAddress: { address } })),
        },
        saveToSentItems: false,
      }),
    });
    if (res.status !== 202 && !res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`sendMail failed (${res.status}): ${text.slice(0, 300)}`);
    }
    log('INFO', 'notifier.js', 'sendAlertMail', `Alert mail sent to ${cfg.recipients.length} recipient(s): ${subject}`);
    return { sent: true };
  } catch (err) {
    log('ERROR', 'notifier.js', 'sendAlertMail', `Alert mail failed: ${err.message} — subject: ${subject}`);
    return { sent: false, reason: err.message };
  }
}

// ── Email template ────────────────────────────────────────────
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtIST(d) {
  if (!d) return 'never (in the recorded history)';
  return new Date(d).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' }) + ' IST';
}

const TYPE_STYLE = {
  failure  : { tag: 'FAILED',    color: '#b42318', title: 'failed' },
  reminder : { tag: 'STILL FAILING', color: '#b42318', title: 'is still failing' },
  recovered: { tag: 'RECOVERED', color: '#067647', title: 'is working again' },
  stale    : { tag: 'NOT RUNNING', color: '#b54708', title: 'has not run' },
};

/**
 * @param type 'failure' | 'reminder' | 'recovered' | 'stale'
 * @param rows [[label, value], ...] extra detail rows
 */
function renderAlertEmail({ type, jobName, when = new Date(), errorMessage, rows = [] }) {
  const st = TYPE_STYLE[type] || TYPE_STYLE.failure;
  const subject = `[${APP_NAME}] ${st.tag}: ${jobName}`;
  const detailRows = [['Job', jobName], ['Time', fmtIST(when)], ...rows]
    .map(([k, v]) => `<tr><td style="padding:6px 12px 6px 0;color:#475467;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;color:#101828">${esc(v)}</td></tr>`)
    .join('');
  const errBlock = errorMessage
    ? `<p style="margin:16px 0 6px;color:#475467;font-size:13px">Error</p>
       <pre style="margin:0;padding:12px;background:#f9fafb;border:1px solid #eaecf0;border-radius:6px;font-size:12px;white-space:pre-wrap;word-break:break-word;color:#101828">${esc(String(errorMessage).slice(0, 3000))}</pre>`
    : '';
  const html = `
<div style="font-family:Segoe UI,Arial,sans-serif;max-width:640px;color:#101828">
  <div style="border-left:4px solid ${st.color};padding:4px 0 4px 12px;margin-bottom:16px">
    <div style="font-size:12px;font-weight:600;color:${st.color};letter-spacing:.04em">${esc(st.tag)}</div>
    <div style="font-size:18px;font-weight:600">${esc(jobName)} ${esc(st.title)}</div>
  </div>
  <table style="border-collapse:collapse;font-size:14px">${detailRows}</table>
  ${errBlock}
  <p style="margin-top:20px;font-size:12px;color:#667085">
    Where to look: Aspire → Settings → System Health for run history; blob logs (AZURE_BLOB_LOG_CONTAINER, hourly files) for details;
    Azure Portal → tpsazurefx-node → the function → Invocations.<br>
    This is an automated message from ${APP_NAME}. Reminders are sent at most every few hours while a job keeps failing.
  </p>
</div>`;
  return { subject, html };
}

module.exports = { sendAlertMail, renderAlertEmail, getMailConfig, fmtIST, _resetTokenCache: () => { _token = null; _tokenExp = 0; } };

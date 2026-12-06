'use strict';

// Every run updates job-status/<job>.json in Blob Storage and failures send an alert mail
// (see src/monitoring/jobRuns.js). The error is re-thrown so the Functions host
// also records the invocation as FAILED (timer triggers are not retried).
module.exports = async function (context, myTimer) {
  const timeStamp = new Date().toISOString();
  context.log('⏰ sp-only-sync-trigger fired:', timeStamp);

  let blob = null;
  try {
    blob = require('../blobLogger');
  } catch (e) {
    context.log.error('❌ blobLogger failed to load:', e.stack || e.message);
  }
  const wl = (level, msg) => { if (blob) blob.log(level, 'sp-only-sync-trigger', 'run', msg); };

  try {
    wl('INFO', `fired at ${timeStamp}`);
    const { runJob } = require('../src/monitoring/jobRuns');
    const result = await runJob('sp-only-sync', async () => {
      const { syncSPOnly } = require('../src/sp_only_sync');
      return syncSPOnly();
    }, { trigger: 'timer', logFn: (m) => context.log(m) });
    wl('INFO', `done — rows changed: ${result.rowsChanged}, total: ${result.totalSec}s`);
    context.log(`✅ SP-only sync completed — ${result.rowsChanged} rows changed`);
  } catch (err) {
    wl('ERROR', `failed: ${err.stack || err.message}`);
    context.log.error('❌ SP-only sync failed:', err.stack || err.message);
    throw err;
  } finally {
    if (blob) await blob.flush();
  }
};

'use strict';

// Every run updates job-status/<job>.json in Blob Storage and failures send an alert mail
// (see src/monitoring/jobRuns.js). The error is re-thrown so the Functions host
// also records the invocation as FAILED (timer triggers are not retried).
module.exports = async function (context, myTimer) {
  const timeStamp = new Date().toISOString();
  context.log('⏰ internal-db-sync-trigger fired:', timeStamp, 'pastDue=', !!(myTimer && myTimer.isPastDue));

  let blob = null;
  try {
    blob = require('../blobLogger');
  } catch (e) {
    context.log.error('❌ blobLogger failed to load:', e.stack || e.message);
  }
  const wl = (level, msg) => { if (blob) blob.log(level, 'internal-db-sync-trigger', 'run', msg); };

  try {
    wl('INFO', `fired at ${timeStamp}`);
    const { runJob } = require('../src/monitoring/jobRuns');
    const result = await runJob('internal-db-sync', async () => {
      const { syncInternalProducts } = require('../src/internal_db_sync');
      return syncInternalProducts();
    }, { trigger: 'timer', logFn: (m) => context.log(m) });
    wl('INFO', `done — rows touched: ${result.rowsTouched}, total: ${result.totalSec}s`);
    context.log(`✅ InternalProducts sync completed — ${result.rowsTouched} rows touched`);
  } catch (err) {
    wl('ERROR', `failed: ${err.stack || err.message}`);
    context.log.error('❌ InternalProducts sync failed:', err.stack || err.message);
    throw err;
  } finally {
    if (blob) await blob.flush();
  }
};

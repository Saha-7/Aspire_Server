'use strict';

// Every 15 min: mails when a sync / the scheduler has not RUN at all for too long
// (stopped timer, broken deploy, crashed host). Failures inside a run are mailed
// by runJob itself. See src/monitoring/jobRuns.js → runWatchdog().
module.exports = async function (context) {
  let blob = null;
  try { blob = require('../blobLogger'); } catch (_) {}
  try {
    const { runWatchdog } = require('../src/monitoring/jobRuns');
    await runWatchdog({ logFn: (m) => context.log(m) });
  } catch (err) {
    if (blob) blob.log('ERROR', 'job-watchdog-trigger', 'run', `failed: ${err.stack || err.message}`);
    context.log.error('❌ Watchdog failed:', err.stack || err.message);
  } finally {
    if (blob) await blob.flush();
  }
};

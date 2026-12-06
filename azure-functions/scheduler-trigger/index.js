'use strict';

// Automated scraping. Runs every hour; does real work only when
// Settings → Scraping Config → "Automated scraping" is ON, and then only for
// categories whose own switch is ON and that are due (see src/scheduler/index.js).
//
// Errors are NOT re-thrown: a failed run is recorded in the job status blob and mailed by
// runJob, and the next hourly run continues where this one stopped.
module.exports = async function (context, myTimer) {
  const timeStamp = new Date().toISOString();
  context.log('⏰ scheduler-trigger fired:', timeStamp, 'pastDue=', !!(myTimer && myTimer.isPastDue));

  let blob = null;
  try {
    blob = require('../blobLogger');
  } catch (e) {
    context.log.error('❌ blobLogger failed to load:', e.stack || e.message);
  }
  const wl = (level, msg) => { if (blob) blob.log(level, 'scheduler-trigger', 'run', msg); };

  try {
    const { runJob } = require('../src/monitoring/jobRuns');
    const summary = await runJob('scheduler', async () => {
      // Required inside the job so a broken require is recorded + alerted too.
      const { runScheduler } = require('../src/scheduler/index');
      const s = await runScheduler({ log: (m) => context.log(m) });
      const skipped = ['disabled', 'locked', 'nothing-due'].includes(s.status);
      return {
        ...s,
        jobStatus: skipped ? 'SKIPPED' : (s.categoriesRetry || s.categoriesUnfinished ? 'PARTIAL' : 'SUCCESS'),
        rows: s.productsScraped,
        summary: skipped ? s.status
          : `scraped ${s.categoriesScraped}, retry ${s.categoriesRetry}, unfinished ${s.categoriesUnfinished}, waiting (limit) ${s.deferred || 0}, products ${s.productsScraped}`,
      };
    }, { trigger: 'timer', logFn: (m) => context.log(m) });
    context.log(`✅ Scheduler: ${summary.summary}`);
  } catch (err) {
    wl('ERROR', `failed: ${err.stack || err.message}`);
    context.log.error('❌ Scheduler failed:', err.stack || err.message);
  } finally {
    if (blob) await blob.flush();
  }
};

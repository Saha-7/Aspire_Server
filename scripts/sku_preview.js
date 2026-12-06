// scripts/sku_preview.js
// ─────────────────────────────────────────────────────────────
// READ-ONLY preview of the SKU normalization fix.
// Runs the same fetch + match + duplicate rule + old-row clean-up plan as
// internal_db_sync.js, but ONLY reads. It never runs the MERGE, never deletes,
// never updates, and never writes to the production blob log.
//
// Run from the Backend folder (needs `az login` locally, same as the sync):
//   node scripts/sku_preview.js
//
// Output: CSV files in Backend/output/sku_preview_<time>/ :
//   summary.txt          — counts
//   changed_rows.csv     — existing InternalProducts rows whose PP/SP/flags/LastBillDate would change
//   new_rows.csv         — SKUs that would be INSERTED (e.g. "KP.1800H.001" if missing)
//   stale_rows.csv       — rows in InternalProducts that no current Shopify SKU produces
//   collisions.csv       — SKUs with several Shopify listings and which one is kept
//   legacy_plan.csv      — old broken row → new row, and what apply mode would do
//   unusual_chars.csv    — SKUs that still contain non-ASCII characters (kept as-is)
//   pp_source.csv        — which Zoho SKU set each PP and why (raw match / -OLD fallback ...)
// ─────────────────────────────────────────────────────────────
const path = require('node:path');
const { useConsoleLogger, writeCsv, timestamp } = require('./_readonly_helpers');
useConsoleLogger();

require('dotenv/config');
const {
  fetchCombinedData, clearTokenTimers, resolveSkuCollisions, findUnusualChars, showCodePoints,
} = require('../src/services/azureSqlService.js');
const { retireLegacySkuRows, loadCategorySettings, getTargetPool } = require('../src/internal_db_sync.js');

const num  = (v) => (v === null || v === undefined ? null : Number(v));
const day  = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);
const same = (a, b) => (a === null && b === null) || (a !== null && b !== null && Math.abs(a - b) < 0.005);

async function main() {
  const outDir = path.resolve(__dirname, `../output/sku_preview_${timestamp()}`);
  const pool = await getTargetPool();
  try {
    const categorySettings = await loadCategorySettings(pool);
    const { combined } = await fetchCombinedData(categorySettings);
    const valid = combined.filter(r => r.SKU_ID);
    const { winners, collisions } = resolveSkuCollisions(valid);

    const dbRows = (await pool.request().query(`
      SELECT SKU_ID, PP, SP, isActive, isInStock, LastBillDate, ManualPP_UpdatedAt
      FROM InternalProducts`)).recordset;
    const dbByKey = new Map(dbRows.map(r => [String(r.SKU_ID).toLowerCase(), r]));
    const newKeys = new Set(winners.map(w => String(w.SKU_ID).toLowerCase()));

    const changed = [], inserted = [], ppSource = [];
    for (const w of winners) {
      const db = dbByKey.get(String(w.SKU_ID).toLowerCase());
      ppSource.push({
        SKU_ID: w.SKU_ID, shopify_original: showCodePoints(w._rawSKU),
        PP: num(w.PP), zoho_sku: w._ppSource ? showCodePoints(w._ppSource.zohoSku) : '',
        how: w._ppSource ? w._ppSource.reason : (w.LastBillDate ? 'bill outside window' : 'no bill'),
      });
      if (!db) {
        inserted.push({ SKU_ID: w.SKU_ID, shopify_original: showCodePoints(w._rawSKU), old_broken_key: w._legacySKU,
          PP: num(w.PP), SP: num(w.SP), isActive: w.isActive, isInStock: w.isInStock, LastBillDate: day(w.LastBillDate) });
        continue;
      }
      const diffs = [];
      if (!same(num(db.PP), num(w.PP))) diffs.push('PP');
      if (!same(num(db.SP), num(w.SP))) diffs.push('SP');
      if (Number(db.isActive) !== w.isActive) diffs.push('isActive');
      if (Number(db.isInStock) !== w.isInStock) diffs.push('isInStock');
      if (day(db.LastBillDate) !== day(w.LastBillDate)) diffs.push('LastBillDate');
      if (diffs.length) changed.push({
        SKU_ID: w.SKU_ID, changes: diffs.join(' '),
        PP_now: num(db.PP), PP_after: num(w.PP), manual_PP_set: db.ManualPP_UpdatedAt ? 'yes' : '',
        SP_now: num(db.SP), SP_after: num(w.SP),
        isActive_now: Number(db.isActive), isActive_after: w.isActive,
        isInStock_now: Number(db.isInStock), isInStock_after: w.isInStock,
        LastBillDate_now: day(db.LastBillDate), LastBillDate_after: day(w.LastBillDate),
      });
    }
    const stale = dbRows.filter(r => !newKeys.has(String(r.SKU_ID).toLowerCase()))
      .map(r => ({ SKU_ID: showCodePoints(r.SKU_ID), PP: num(r.PP), SP: num(r.SP), isActive: r.isActive, isInStock: r.isInStock,
                   looks_broken: /^[.\-+]/.test(String(r.SKU_ID)) ? 'yes' : '' }));

    // Old-row clean-up plan — FORCED to dry: only SELECT queries are run.
    const legacy = await retireLegacySkuRows(pool, valid, winners, 'dry');
    const legacyRows = (legacy.plan || []).map(p => ({
      old_broken_sku: showCodePoints(p.oldKey), new_sku: showCodePoints(p.newKey),
      apply_would: p.action, alerts_to_delete: p.alerts ?? '',
    }));

    const unusual = winners.map(w => ({ SKU_ID: showCodePoints(w.SKU_ID), chars: findUnusualChars(w.SKU_ID).join(' ') }))
      .filter(x => x.chars);
    const collisionRows = collisions.flatMap(c => c.candidates.map(x => ({
      SKU_ID: c.sku, listing_original: showCodePoints(x.raw), kept: x.raw === c.winnerRaw ? 'KEPT' : '',
      isActive: x.isActive, isInStock: x.isInStock, SP: num(x.SP),
    })));

    const files = [
      writeCsv(outDir, 'changed_rows.csv', changed),
      writeCsv(outDir, 'new_rows.csv', inserted),
      writeCsv(outDir, 'stale_rows.csv', stale),
      writeCsv(outDir, 'collisions.csv', collisionRows),
      writeCsv(outDir, 'legacy_plan.csv', legacyRows),
      writeCsv(outDir, 'unusual_chars.csv', unusual),
      writeCsv(outDir, 'pp_source.csv', ppSource),
    ];
    const ppChanged = changed.filter(c => c.changes.includes('PP')).length;
    const summary = [
      `SKU preview (READ-ONLY) — ${new Date().toISOString()}`,
      `Shopify rows: ${combined.length}, with SKU: ${valid.length}, unique after duplicate rule: ${winners.length}`,
      `Duplicate SKUs (several listings): ${collisions.length}`,
      `InternalProducts rows now: ${dbRows.length}`,
      `Rows that would be INSERTED: ${inserted.length}`,
      `Existing rows that would CHANGE: ${changed.length} (PP changes: ${ppChanged})`,
      `Rows no Shopify SKU produces any more: ${stale.length} (looking broken: ${stale.filter(s => s.looks_broken).length})`,
      `Old broken → new pairs: ${legacyRows.length}, apply would delete ${legacy.actionable ?? 0} rows and ${legacy.alertsToRemove ?? 0} alerts`,
      `SKUs still with unusual characters: ${unusual.length}`,
      `PP by -OLD fallback: ${ppSource.filter(p => p.how === 'old-fallback').length}, by exact raw SKU: ${ppSource.filter(p => p.how === 'raw-match').length}`,
      '', 'Files:', ...files,
    ].join('\n');
    require('node:fs').writeFileSync(path.join(outDir, 'summary.txt'), summary + '\n', 'utf8');
    console.log('\n' + summary);
  } finally {
    clearTokenTimers();
    await pool.close();
  }
}

main().then(() => process.exit(0)).catch(err => {
  console.error('❌ Preview failed:', err.message);
  console.error(err.stack);
  process.exit(1);
});

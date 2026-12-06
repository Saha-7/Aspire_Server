// src/internal_db_sync.js
// CHANGE: TVP + MERGE now includes LastBillDate column.
// CHANGE (SKU normalization):
//   - SKUs are cleaned by normalizeSKU() in azureSqlService.js (look-alike
//     Greek/Cyrillic letters -> Latin, invisible characters removed, special
//     spaces/hyphens -> normal, real characters like the trademark sign kept).
//   - Duplicate SKUs are resolved with resolveSkuCollisions() (fixed rule,
//     logged) instead of "last row wins".
//   - NEW one-time clean-up of the OLD rows that were stored under a broken
//     SKU (e.g. ".1800H.001" for "KP.1800H.001"): see retireLegacySkuRows().
//     Controlled by the env var SKU_MIGRATION_MODE = off | dry | apply
//     (default dry = only logs what it WOULD do, changes nothing).
//     In apply mode the InsightAlerts rows of each old SKU are deleted in the
//     same transaction (history tables are left untouched).
//
// ManualPP_UpdatedAt / ManualPP_UpdatedBy are NEVER touched here —
// those are owned exclusively by the manual PP update API.
//
// CHANGE: PP bill recency is now a per-category setting
// (CategorySettings.PPLookbackDays), same table/pattern as GST /
// CostOfBusiness / ProfitMargin, instead of the old single global
// AppSettings.BILL_LOOKBACK_DAYS row. See loadCategorySettings() below.
//
// NEW:
//   - syncInternalProducts() is now exported (was previously only
//     ever self-invoked). It NO LONGER calls process.exit() itself —
//     that only happens in the require.main guard at the bottom, so
//     it's safe to `require()` this file from api_server.js or an
//     Azure Function without risking a crash of the whole process.
//
// REMOVED:
//   - syncCategoryFlags(category) — the on-demand, per-category
//     isActive/isInStock sync triggered from the UI on category
//     switch has been removed entirely per product decision: no
//     manual trigger, full stop. isActive/isInStock are now updated
//     exclusively by syncInternalProducts() via the 9 AM daily
//     timer trigger (see azure-functions/internal-db-sync-trigger).
//     fetchShopifyFlagsByCategory and sanitizeSKU are no longer
//     imported here since nothing in this file uses them anymore.
//   - getNumericSetting() / DEFAULT_BILL_LOOKBACK_DAYS — the global
//     AppSettings lookup for BILL_LOOKBACK_DAYS is gone, replaced by
//     loadCategorySettings() below.

require('dotenv/config');
const sql = require('mssql');
const { AzureCliCredential, ManagedIdentityCredential } = require('@azure/identity');
const { connectWithRetry } = require('./utils/connectWithRetry');
const {
  fetchCombinedData,
  clearTokenTimers,
  resolveSkuCollisions,
  findUnusualChars,
  showCodePoints,
} = require('./services/azureSqlService.js');
const { log } = require('../blobLogger');

// ── Load CategorySettings — mirrors loadCategorySettings() in
// recommendation_engine.js, but only needs PPLookbackDays here. Kept as a
// separate local copy rather than a shared import since this file runs
// standalone (node src/internal_db_sync.js) and via the Azure Function
// timer trigger, not just inside api_server.js. ──────────────────
async function loadCategorySettings(pool) {
  const result = await pool.request().query(`
    SELECT CategoryName, PPLookbackDays FROM CategorySettings
  `);
  const map = new Map();
  for (const row of result.recordset) {
    map.set(row.CategoryName, {
      ppLookbackDays: row.PPLookbackDays != null ? parseInt(row.PPLookbackDays) : null,
    });
  }
  return map;
}

// ─────────────────────────────────────────────────────────────
async function getTargetPool() {
  const credential = process.env.AZURE_ENV === 'production'
    ? new ManagedIdentityCredential({ clientId: process.env.db_userclientid })
    : new AzureCliCredential();

  const tokenResponse = await credential.getToken('https://database.windows.net/.default');

  return await connectWithRetry({
    server  : process.env.db_serverendpoint,
    database: 'db_tpstechautomata',
    authentication: { type: 'azure-active-directory-access-token', options: { token: tokenResponse.token } },
    options : { encrypt: true, trustServerCertificate: false, requestTimeout: 120_000 },
  }, { label: 'db_tpstechautomata' });
}

// ── TVP — now includes LastBillDate ───────────────────────────
function buildTVP(rows) {
  const table = new sql.Table('InternalProductsType');
  table.columns.add('SKU_ID',       sql.NVarChar(100));
  table.columns.add('Title',        sql.NVarChar(500));
  table.columns.add('Brand',        sql.NVarChar(200));
  table.columns.add('Category',     sql.NVarChar(200));
  table.columns.add('PP',           sql.Decimal(10, 2));
  table.columns.add('SP',           sql.Decimal(10, 2));
  table.columns.add('isActive',     sql.Bit);
  table.columns.add('isInStock',    sql.Bit);
  table.columns.add('LastBillDate', sql.Date);   // NEW

  rows.forEach((row) => {
    table.rows.add(
      row.SKU_ID       ?? null,
      row.Title        ?? null,
      row.Brand        ?? null,
      row.Category     ?? null,
      row.PP           ?? null,
      row.SP           ?? null,
      row.isActive     ?? 0,
      row.isInStock    ?? 0,
      row.LastBillDate ?? null,  // NEW — may be null if outside the category's PP lookback window
    );
  });

  return table;
}

// ── One-time clean-up of OLD rows stored under a broken SKU ───────────────
// Before the normalization fix, a SKU like "<Greek K><Greek P>.1800H.001" was
// stored as ".1800H.001" (letters deleted), "48GQ900<nb-hyphen>B" as "48GQ900B",
// and so on. Those old rows never match anything and are never updated again.
// For every SKU whose OLD key differs from its NEW key we know the exact pair
// (old, new) straight from the Shopify view, so nothing is guessed.
//
// SKU_MIGRATION_MODE (env var / Function App setting):
//   off   — do nothing
//   dry   — DEFAULT. Only logs what it would do. Changes nothing.
//   apply — for each pair whose NEW row already exists: copy the manual PP
//           (PP + ManualPP_UpdatedAt/By) from the old row to the new row when
//           the new row has no manual PP and no newer bill, then DELETE the
//           old row. All in ONE transaction: any error rolls everything back.
// Safe to leave on: once the old rows are gone it finds nothing to do.
const MAX_LEGACY_PAIRS = 300; // sanity limit — expected is a few dozen

// modeOverride: used by scripts/sku_preview.js to force 'dry' (read-only).
async function retireLegacySkuRows(pool, allRows, finalRows, modeOverride = null) {
  const mode = String(modeOverride || process.env.SKU_MIGRATION_MODE || 'dry').toLowerCase();
  if (mode === 'off') return { mode, pairs: 0 };

  const live = new Set(finalRows.map(r => String(r.SKU_ID).toLowerCase()));
  const byOld = new Map(); // oldKey -> Set(newKey)
  for (const r of allRows) {
    const oldKey = r._legacySKU;
    const newKey = r.SKU_ID;
    if (!oldKey || !newKey || oldKey === newKey) continue;
    if (oldKey.toLowerCase() === newKey.toLowerCase()) continue;
    if (live.has(oldKey.toLowerCase())) continue; // a real, current SKU — never touch
    if (!byOld.has(oldKey)) byOld.set(oldKey, new Set());
    byOld.get(oldKey).add(newKey);
  }

  console.log(`\n🧹 Legacy SKU clean-up (mode=${mode}): ${byOld.size} old→new SKU pairs found`);
  if (byOld.size === 0) return { mode, pairs: 0 };

  if (byOld.size > MAX_LEGACY_PAIRS) {
    const msg = `Refusing to run: ${byOld.size} pairs found (limit ${MAX_LEGACY_PAIRS}). Something looks wrong — nothing was changed.`;
    console.log(`   ❌ ${msg}`);
    log('ERROR', 'internal_db_sync.js', 'retireLegacySkuRows', msg);
    return { mode, pairs: byOld.size, refused: true };
  }

  // Look at the current state of every pair (read-only).
  const plan = [];
  for (const [oldKey, newSet] of byOld) {
    if (newSet.size > 1) {
      plan.push({ oldKey, newKey: [...newSet].join(' | '), action: 'SKIP-AMBIGUOUS' });
      continue;
    }
    const newKey = [...newSet][0];
    const r = await pool.request()
      .input('o', sql.NVarChar(100), oldKey)
      .input('n', sql.NVarChar(100), newKey)
      .query(`
        SELECT
          (SELECT COUNT(*) FROM InternalProducts WHERE SKU_ID = @o)                 AS oldExists,
          (SELECT COUNT(*) FROM InternalProducts WHERE SKU_ID = @n)                 AS newExists,
          (SELECT ManualPP_UpdatedAt FROM InternalProducts WHERE SKU_ID = @o)       AS oldManualAt,
          (SELECT PP FROM InternalProducts WHERE SKU_ID = @o)                       AS oldPP,
          (SELECT ManualPP_UpdatedAt FROM InternalProducts WHERE SKU_ID = @n)       AS newManualAt,
          (SELECT COUNT(*) FROM InsightAlerts WHERE SKU_ID = @o)                    AS oldAlerts
      `);
    const st = r.recordset[0];
    let action;
    if (!st.oldExists)      action = 'NOTHING (old row already gone)';
    else if (!st.newExists) action = 'WAIT (new row not created yet)';
    else                    action = `DELETE old row${st.oldManualAt && st.oldPP != null && !st.newManualAt ? ' + copy manual PP' : ''}${st.oldAlerts ? ` + ${st.oldAlerts} alert(s)` : ''}`;
    plan.push({ oldKey, newKey, action, doIt: !!(st.oldExists && st.newExists), alerts: st.oldAlerts || 0 });
  }

  plan.slice(0, 100).forEach(p => console.log(
    `   → "${showCodePoints(p.oldKey)}"  ⇒  "${showCodePoints(p.newKey)}"   [${p.action}]`));
  const actionable = plan.filter(p => p.doIt);
  log('INFO', 'internal_db_sync.js', 'retireLegacySkuRows',
    `mode=${mode}, pairs=${plan.length}, actionable=${actionable.length}. ` +
    plan.slice(0, 20).map(p => `"${showCodePoints(p.oldKey)}"=>"${showCodePoints(p.newKey)}" [${p.action}]`).join(' | '));

  if (mode !== 'apply') {
    const alertsToRemove = actionable.reduce((n, p) => n + p.alerts, 0);
    console.log(`   (dry run — nothing changed. Set SKU_MIGRATION_MODE=apply to perform: ${actionable.length} rows and ${alertsToRemove} InsightAlerts would be removed)`);
    return { mode, pairs: plan.length, actionable: actionable.length, alertsToRemove, plan };
  }

  const tx = new sql.Transaction(pool);
  await tx.begin();
  try {
    let copied = 0, deleted = 0, alertsDeleted = 0;
    for (const p of actionable) {
      const up = await new sql.Request(tx)
        .input('o', sql.NVarChar(100), p.oldKey)
        .input('n', sql.NVarChar(100), p.newKey)
        .query(`
          UPDATE n
          SET n.PP = o.PP,
              n.ManualPP_UpdatedAt = o.ManualPP_UpdatedAt,
              n.ManualPP_UpdatedBy = o.ManualPP_UpdatedBy
          FROM InternalProducts n
          CROSS JOIN InternalProducts o
          WHERE n.SKU_ID = @n AND o.SKU_ID = @o
            AND o.ManualPP_UpdatedAt IS NOT NULL
            AND o.PP IS NOT NULL   -- a manual date with no PP left is not worth copying
            AND n.ManualPP_UpdatedAt IS NULL
            AND (n.LastBillDate IS NULL OR CAST(n.LastBillDate AS DATE) <= CAST(o.ManualPP_UpdatedAt AS DATE))
        `);
      copied += up.rowsAffected[0] || 0;

      // Alerts of the old SKU point at a row that is about to disappear.
      // History tables (AuditEvents, InventoryUpdateLog, ...) are NOT touched.
      const delAlerts = await new sql.Request(tx)
        .input('o', sql.NVarChar(100), p.oldKey)
        .query(`DELETE FROM InsightAlerts WHERE SKU_ID = @o`);
      alertsDeleted += delAlerts.rowsAffected[0] || 0;

      const del = await new sql.Request(tx)
        .input('o', sql.NVarChar(100), p.oldKey)
        .query(`DELETE FROM InternalProducts WHERE SKU_ID = @o`);
      deleted += del.rowsAffected[0] || 0;
    }
    await tx.commit();
    console.log(`   ✅ Clean-up applied — manual PP copied: ${copied}, old rows deleted: ${deleted}, alerts deleted: ${alertsDeleted}`);
    log('INFO', 'internal_db_sync.js', 'retireLegacySkuRows',
      `APPLIED — manual PP copied: ${copied}, old rows deleted: ${deleted}, alerts deleted: ${alertsDeleted}`);
    return { mode, pairs: plan.length, copied, deleted, alertsDeleted };
  } catch (err) {
    try { await tx.rollback(); } catch (_) {}
    console.log(`   ❌ Clean-up failed and was rolled back (nothing changed): ${err.message}`);
    log('ERROR', 'internal_db_sync.js', 'retireLegacySkuRows', `Rolled back: ${err.message}`);
    return { mode, pairs: plan.length, error: err.message };
  }
}

async function syncInternalProducts() {
  const startTime = Date.now();
  log('INFO', 'internal_db_sync.js', 'syncInternalProducts', 'Starting internal products sync');

  // Connect to db_tpstechautomata FIRST (moved up from below) so we can
  // read per-category PPLookbackDays before calling fetchCombinedData() —
  // the Zoho query needs a lookback window as an input, not something
  // applied after.
  console.log('\n🔌 Connecting to db_tpstechautomata...');
  const pool = await getTargetPool();
  console.log('   Connected');

  const categorySettings = await loadCategorySettings(pool);
  console.log(`   ⚙️  Loaded PPLookbackDays overrides for ${categorySettings.size} categories`);

  const { combined } = await fetchCombinedData(categorySettings);
  console.log(`\n📦 Products to sync: ${combined.length}`);

  const valid   = combined.filter(r => r.SKU_ID);
  const skipped = combined.length - valid.length;
  console.log(`   Valid  : ${valid.length}`);
  console.log(`   Skipped: ${skipped} (null SKU)`);

  // One row per SKU. When two Shopify listings normalize to the same SKU a
  // fixed rule decides (see resolveSkuCollisions) and every case is logged.
  const { winners: deduped, collisions } = resolveSkuCollisions(valid);
  console.log(`   Deduped: ${deduped.length} unique SKUs (removed ${valid.length - deduped.length} duplicates)`);
  if (collisions.length > 0) {
    console.log(`   ⚠️  ${collisions.length} SKUs have more than one Shopify listing — kept one each (original-looking SKU first, then enabled, then in stock):`);
    collisions.slice(0, 50).forEach(c => console.log(
      `      → "${c.sku}" ← [${c.candidates.map(x => `"${showCodePoints(x.raw)}"${x.raw === c.winnerRaw ? ' (kept)' : ''}`).join(', ')}]`));
    log('WARN', 'internal_db_sync.js', 'syncInternalProducts',
      `${collisions.length} SKU collisions (kept one each): ` +
      collisions.slice(0, 20).map(c => `"${c.sku}" <- [${c.candidates.map(x => `"${showCodePoints(x.raw)}"`).join(', ')}]`).join(' | '));
  }

  // SKUs that still contain unusual non-ASCII characters after cleaning are
  // kept exactly as they are, but listed here so nothing is silently odd.
  const unusual = deduped
    .map(r => ({ sku: r.SKU_ID, cps: findUnusualChars(r.SKU_ID) }))
    .filter(x => x.cps.length > 0);
  if (unusual.length > 0) {
    console.log(`   ℹ️  ${unusual.length} SKUs still contain unusual characters (kept as-is):`);
    unusual.slice(0, 10).forEach(x => console.log(`      → "${showCodePoints(x.sku)}" (${x.cps.join(', ')})`));
    log('WARN', 'internal_db_sync.js', 'syncInternalProducts',
      `${unusual.length} SKUs contain unusual characters kept as-is. First: ` +
      unusual.slice(0, 5).map(x => `"${showCodePoints(x.sku)}" (${x.cps.join(',')})`).join(' | '));
  }

  const activeCount  = deduped.filter(r => r.isActive   === 1).length;
  const inStockCount = deduped.filter(r => r.isInStock  === 1).length;
  const bothCount    = deduped.filter(r => r.isActive === 1 && r.isInStock === 1).length;
  console.log(`\n   📊 Shopify flags:`);
  console.log(`      isActive=1  : ${activeCount}`);
  console.log(`      isInStock=1 : ${inStockCount}`);
  console.log(`      both=1      : ${bothCount}  (eligible for recommendation engine)`);

  log('INFO', 'internal_db_sync.js', 'syncInternalProducts',
    `Products to sync: ${combined.length}, Valid: ${valid.length}, Skipped: ${skipped}, Deduped: ${deduped.length}, categories with PPLookbackDays override: ${categorySettings.size}`);

  console.log('\n🏗️  Building TVP...');
  const tvp = buildTVP(deduped);
  console.log(`   TVP ready — ${deduped.length} rows packed`);

  console.log('\n📤 Running bulk MERGE into InternalProducts...');
  const mergeStart = Date.now();

  const result = await pool.request()
    .input('tvp', tvp)
    .query(`
      MERGE InternalProducts AS target
      USING (
        SELECT
          SKU_ID,
          MAX(Title)              AS Title,
          MAX(Brand)              AS Brand,
          MAX(Category)           AS Category,
          MAX(PP)                 AS PP,
          MAX(SP)                 AS SP,
          CAST(MAX(CAST(isActive  AS INT)) AS BIT) AS isActive,
          CAST(MAX(CAST(isInStock AS INT)) AS BIT) AS isInStock,
          MAX(LastBillDate)       AS LastBillDate
        FROM @tvp
        GROUP BY SKU_ID
      ) AS source
        ON target.SKU_ID = source.SKU_ID

      WHEN MATCHED THEN
        UPDATE SET
          Title        = source.Title,
          Brand        = source.Brand,
          Category     = source.Category,
          PP           = source.PP,
          SP           = source.SP,
          isActive     = source.isActive,
          isInStock    = source.isInStock,
          LastBillDate = source.LastBillDate,
          UpdatedAt    = GETDATE()
          -- NOTE: ManualPP_UpdatedAt and ManualPP_UpdatedBy are deliberately
          -- NOT updated here. They are owned by the manual PP update API only.

      WHEN NOT MATCHED THEN
        INSERT (SKU_ID, Title, Brand, Category, PP, SP, isActive, isInStock, LastBillDate, UpdatedAt)
        VALUES (source.SKU_ID, source.Title, source.Brand, source.Category,
                source.PP, source.SP, source.isActive, source.isInStock,
                source.LastBillDate, GETDATE());
    `);

  const mergeSec = ((Date.now() - mergeStart) / 1000).toFixed(1);
  const totalSec = ((Date.now() - startTime)  / 1000).toFixed(1);

  console.log(`\n🎉 Done!`);
  console.log(`   Rows touched : ${result.rowsAffected[0]}`);
  console.log(`   Merge time   : ${mergeSec}s`);
  console.log(`   Total time   : ${totalSec}s`);

  log('INFO', 'internal_db_sync.js', 'syncInternalProducts',
    `Done — Rows touched: ${result.rowsAffected[0]}, Merge time: ${mergeSec}s, Total time: ${totalSec}s`);

  // One-time clean-up of old broken-SKU rows (default mode = dry run). A
  // failure here must never fail the sync itself, which has already succeeded.
  try {
    await retireLegacySkuRows(pool, valid, deduped);
  } catch (err) {
    console.log(`   ⚠️  Legacy SKU clean-up skipped due to error: ${err.message}`);
    log('ERROR', 'internal_db_sync.js', 'retireLegacySkuRows', `Skipped due to error: ${err.message}`);
  }

  clearTokenTimers();
  await pool.close();

  return { rowsTouched: result.rowsAffected[0], mergeSec, totalSec };
}

module.exports = { syncInternalProducts, retireLegacySkuRows, buildTVP, loadCategorySettings, getTargetPool };

// ── Only run automatically when executed directly ─────────────
// (`node src/internal_db_sync.js`), NOT when required by
// api_server.js or the Azure Function timer trigger.
if (require.main === module) {
  syncInternalProducts()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('\n❌ Fatal error:', err.message);
      console.error(err.stack);
      log('ERROR', 'internal_db_sync.js', 'syncInternalProducts', `Fatal error: ${err.message}`);
      process.exit(1);
    });
}





























// // src/internal_db_sync.js
// // CHANGE: TVP + MERGE now includes LastBillDate column.
// // ManualPP_UpdatedAt / ManualPP_UpdatedBy are NEVER touched here —
// // those are owned exclusively by the manual PP update API.
// //
// // NEW:
// //   - syncInternalProducts() is now exported (was previously only
// //     ever self-invoked). It NO LONGER calls process.exit() itself —
// //     that only happens in the require.main guard at the bottom, so
// //     it's safe to `require()` this file from api_server.js or an
// //     Azure Function without risking a crash of the whole process.
// //
// // REMOVED:
// //   - syncCategoryFlags(category) — the on-demand, per-category
// //     isActive/isInStock sync triggered from the UI on category
// //     switch has been removed entirely per product decision: no
// //     manual trigger, full stop. isActive/isInStock are now updated
// //     exclusively by syncInternalProducts() via the 9 AM daily
// //     timer trigger (see azure-functions/internal-db-sync-trigger).
// //     fetchShopifyFlagsByCategory and sanitizeSKU are no longer
// //     imported here since nothing in this file uses them anymore.

// require('dotenv/config');
// const sql = require('mssql');
// const { AzureCliCredential, ManagedIdentityCredential } = require('@azure/identity');
// const { connectWithRetry } = require('./utils/connectWithRetry');
// const {
//   fetchCombinedData,
//   clearTokenTimers,
// } = require('./services/azureSqlService.js');
// const { log } = require('../blobLogger');

// // Same table/DB as VARIANCE_THRESHOLD (db_tpstechautomata.dbo.AppSettings) —
// // read here (not in azureSqlService.js) because this file already owns the
// // db_tpstechautomata connection via getTargetPool().
// const DEFAULT_BILL_LOOKBACK_DAYS = 30;

// // ── Read a numeric AppSettings value, with a safe fallback ──────
// // Mirrors getNumericSetting() in api_server.js — duplicated here rather
// // than imported since this file runs standalone (node src/internal_db_sync.js)
// // and via the Azure Function timer trigger, not just inside api_server.js.
// async function getNumericSetting(pool, key, fallback) {
//   try {
//     const result = await pool.request()
//       .input('Key', sql.NVarChar(100), key)
//       .query(`SELECT SettingValue FROM AppSettings WHERE SettingKey = @Key`);
//     const raw = result.recordset[0]?.SettingValue;
//     const parsed = parseFloat(raw);
//     return isNaN(parsed) ? fallback : parsed;
//   } catch {
//     return fallback; // never let a settings-lookup failure block a sync
//   }
// }

// // ─────────────────────────────────────────────────────────────
// async function getTargetPool() {
//   const credential = process.env.AZURE_ENV === 'production'
//     ? new ManagedIdentityCredential({ clientId: process.env.db_userclientid })
//     : new AzureCliCredential();

//   const tokenResponse = await credential.getToken('https://database.windows.net/.default');

//   return await connectWithRetry({
//     server  : process.env.db_serverendpoint,
//     database: 'db_tpstechautomata',
//     authentication: { type: 'azure-active-directory-access-token', options: { token: tokenResponse.token } },
//     options : { encrypt: true, trustServerCertificate: false, requestTimeout: 120_000 },
//   }, { label: 'db_tpstechautomata' });
// }

// // ── TVP — now includes LastBillDate ───────────────────────────
// function buildTVP(rows) {
//   const table = new sql.Table('InternalProductsType');
//   table.columns.add('SKU_ID',       sql.NVarChar(100));
//   table.columns.add('Title',        sql.NVarChar(500));
//   table.columns.add('Brand',        sql.NVarChar(200));
//   table.columns.add('Category',     sql.NVarChar(200));
//   table.columns.add('PP',           sql.Decimal(10, 2));
//   table.columns.add('SP',           sql.Decimal(10, 2));
//   table.columns.add('isActive',     sql.Bit);
//   table.columns.add('isInStock',    sql.Bit);
//   table.columns.add('LastBillDate', sql.Date);   // NEW

//   rows.forEach((row) => {
//     table.rows.add(
//       row.SKU_ID       ?? null,
//       row.Title        ?? null,
//       row.Brand        ?? null,
//       row.Category     ?? null,
//       row.PP           ?? null,
//       row.SP           ?? null,
//       row.isActive     ?? 0,
//       row.isInStock    ?? 0,
//       row.LastBillDate ?? null,  // NEW — may be null if no bill in last 30 days
//     );
//   });

//   return table;
// }

// async function syncInternalProducts() {
//   const startTime = Date.now();
//   log('INFO', 'internal_db_sync.js', 'syncInternalProducts', 'Starting internal products sync');

//   // Connect to db_tpstechautomata FIRST (moved up from below) so we can
//   // read BILL_LOOKBACK_DAYS before calling fetchCombinedData() — the Zoho
//   // query needs the lookback window as an input, not something applied after.
//   console.log('\n🔌 Connecting to db_tpstechautomata...');
//   const pool = await getTargetPool();
//   console.log('   Connected');

//   const lookbackDays = await getNumericSetting(pool, 'BILL_LOOKBACK_DAYS', DEFAULT_BILL_LOOKBACK_DAYS);
//   console.log(`   ⚙️  BILL_LOOKBACK_DAYS = ${lookbackDays}`);

//   const { combined } = await fetchCombinedData(lookbackDays);
//   console.log(`\n📦 Products to sync: ${combined.length}`);

//   const valid   = combined.filter(r => r.SKU_ID);
//   const skipped = combined.length - valid.length;
//   console.log(`   Valid  : ${valid.length}`);
//   console.log(`   Skipped: ${skipped} (null SKU)`);

//   const dedupMap = new Map();
//   for (const row of valid) dedupMap.set(row.SKU_ID, row);
//   const deduped = [...dedupMap.values()];
//   console.log(`   Deduped: ${deduped.length} unique SKUs (removed ${valid.length - deduped.length} duplicates)`);

//   const activeCount  = deduped.filter(r => r.isActive   === 1).length;
//   const inStockCount = deduped.filter(r => r.isInStock  === 1).length;
//   const bothCount    = deduped.filter(r => r.isActive === 1 && r.isInStock === 1).length;
//   console.log(`\n   📊 Shopify flags:`);
//   console.log(`      isActive=1  : ${activeCount}`);
//   console.log(`      isInStock=1 : ${inStockCount}`);
//   console.log(`      both=1      : ${bothCount}  (eligible for recommendation engine)`);

//   log('INFO', 'internal_db_sync.js', 'syncInternalProducts',
//     `Products to sync: ${combined.length}, Valid: ${valid.length}, Skipped: ${skipped}, Deduped: ${deduped.length}, BillLookbackDays: ${lookbackDays}`);

//   console.log('\n🏗️  Building TVP...');
//   const tvp = buildTVP(deduped);
//   console.log(`   TVP ready — ${deduped.length} rows packed`);

//   console.log('\n📤 Running bulk MERGE into InternalProducts...');
//   const mergeStart = Date.now();

//   const result = await pool.request()
//     .input('tvp', tvp)
//     .query(`
//       MERGE InternalProducts AS target
//       USING (
//         SELECT
//           SKU_ID,
//           MAX(Title)              AS Title,
//           MAX(Brand)              AS Brand,
//           MAX(Category)           AS Category,
//           MAX(PP)                 AS PP,
//           MAX(SP)                 AS SP,
//           CAST(MAX(CAST(isActive  AS INT)) AS BIT) AS isActive,
//           CAST(MAX(CAST(isInStock AS INT)) AS BIT) AS isInStock,
//           MAX(LastBillDate)       AS LastBillDate
//         FROM @tvp
//         GROUP BY SKU_ID
//       ) AS source
//         ON target.SKU_ID = source.SKU_ID

//       WHEN MATCHED THEN
//         UPDATE SET
//           Title        = source.Title,
//           Brand        = source.Brand,
//           Category     = source.Category,
//           PP           = source.PP,
//           SP           = source.SP,
//           isActive     = source.isActive,
//           isInStock    = source.isInStock,
//           LastBillDate = source.LastBillDate,
//           UpdatedAt    = GETDATE()
//           -- NOTE: ManualPP_UpdatedAt and ManualPP_UpdatedBy are deliberately
//           -- NOT updated here. They are owned by the manual PP update API only.

//       WHEN NOT MATCHED THEN
//         INSERT (SKU_ID, Title, Brand, Category, PP, SP, isActive, isInStock, LastBillDate, UpdatedAt)
//         VALUES (source.SKU_ID, source.Title, source.Brand, source.Category,
//                 source.PP, source.SP, source.isActive, source.isInStock,
//                 source.LastBillDate, GETDATE());
//     `);

//   const mergeSec = ((Date.now() - mergeStart) / 1000).toFixed(1);
//   const totalSec = ((Date.now() - startTime)  / 1000).toFixed(1);

//   console.log(`\n🎉 Done!`);
//   console.log(`   Rows touched : ${result.rowsAffected[0]}`);
//   console.log(`   Merge time   : ${mergeSec}s`);
//   console.log(`   Total time   : ${totalSec}s`);

//   log('INFO', 'internal_db_sync.js', 'syncInternalProducts',
//     `Done — Rows touched: ${result.rowsAffected[0]}, Merge time: ${mergeSec}s, Total time: ${totalSec}s`);

//   clearTokenTimers();
//   await pool.close();

//   return { rowsTouched: result.rowsAffected[0], mergeSec, totalSec };
// }

// module.exports = { syncInternalProducts };

// // ── Only run automatically when executed directly ─────────────
// // (`node src/internal_db_sync.js`), NOT when required by
// // api_server.js or the Azure Function timer trigger.
// if (require.main === module) {
//   syncInternalProducts()
//     .then(() => process.exit(0))
//     .catch((err) => {
//       console.error('\n❌ Fatal error:', err.message);
//       console.error(err.stack);
//       log('ERROR', 'internal_db_sync.js', 'syncInternalProducts', `Fatal error: ${err.message}`);
//       process.exit(1);
//     });
// }

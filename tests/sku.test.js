// tests/sku.test.js
// Offline tests for the SKU normalization fix. NO database, NO Shopify, NO blob
// logging: every outside call is replaced by a fake below.
// Run:  node --test tests/        (from the Backend folder)

const test   = require('node:test');
const assert = require('node:assert/strict');
const path   = require('node:path');
const { pathToFileURL } = require('node:url');

// ── 1. Fakes that must be in place BEFORE the app modules are loaded ──────────
// Dummy env vars so azureSqlService.js loads (it throws when they are missing).
process.env.db_serverendpoint = process.env.db_serverendpoint || 'test-server';
process.env.db_zoho           = process.env.db_zoho           || 'test-zoho';
process.env.db_returns        = process.env.db_returns        || 'test-returns';

// The real blobLogger writes to Azure Blob Storage — replace it with a list.
const logged = [];
const blobLoggerPath = path.resolve(__dirname, '../blobLogger.js');
require.cache[blobLoggerPath] = {
  id: blobLoggerPath, filename: blobLoggerPath, loaded: true,
  exports: { log: (...args) => logged.push(args), flush: async () => {} },
};
// Keep test output readable (the modules print progress with console.log).
const realConsoleLog = console.log;
console.log = () => {};
test.after(() => { console.log = realConsoleLog; });

const sql = require('mssql');
const az  = require('../src/services/azureSqlService.js');
const {
  normalizeSKU, legacySanitizeSKU, skuMatchKey, resolveSkuCollisions,
  combineData, pickZohoBill, baseMatchKey, isOldSku, buildListingsIndex, pickListing,
} = az;

const G_K = '\u039A', G_P = '\u03A1';           // Greek capital Kappa / Rho
const GREEK_KP = `${G_K}${G_P}.1800H.001`;      // looks like "KP.1800H.001"

// ═════════════════════════════════════════════════════════════════════════════
// Cleaning
// ═════════════════════════════════════════════════════════════════════════════
test('normalizeSKU: every character type from the scan', () => {
  const cases = [
    [GREEK_KP,                    'KP.1800H.001'],   // Greek K (922) / P (929)
    ['48GQ900\u2011B',            '48GQ900-B'],      // non-breaking hyphen (8209)
    ['ABC\u00A0123',              'ABC 123'],        // non-breaking space (160)
    ['ABC\u202F123',              'ABC 123'],        // narrow no-break space (8239)
    ['\u200EXYZ-100',             'XYZ-100'],        // invisible direction mark (8206)
    ['XYZ-100\u200E',             'XYZ-100'],
    ['SuperDrive™',          'SuperDrive™'], // ™ (8482) is KEPT
    ['  DS1522+  ',               'DS1522+'],        // ends trimmed, + kept
    ['\uFEFFBOM-1',               'BOM-1'],          // byte-order mark
    ['A\u200BB',                  'AB'],             // zero-width space
    ['\u0420\u0421-1',            'PC-1'],           // Cyrillic look-alikes
    ['KP.1800H.001+TPS-LPC-S10',  'KP.1800H.001+TPS-LPC-S10'], // ASCII untouched
  ];
  for (const [input, expected] of cases) assert.equal(normalizeSKU(input), expected, JSON.stringify(input));
});

test('normalizeSKU: empty values', () => {
  assert.equal(normalizeSKU(null), null);
  assert.equal(normalizeSKU(undefined), null);
  assert.equal(normalizeSKU(''), null);
  assert.equal(normalizeSKU('   '), null);
  assert.equal(normalizeSKU('\u200E'), null);
});

test('normalizeSKU is idempotent (cleaning twice changes nothing)', () => {
  for (const s of [GREEK_KP, '48GQ900\u2011B', 'ABC\u00A0123', 'Foo™', 'plain-1']) {
    assert.equal(normalizeSKU(normalizeSKU(s)), normalizeSKU(s));
  }
});

test('legacySanitizeSKU reproduces the OLD broken keys', () => {
  assert.equal(legacySanitizeSKU(GREEK_KP), '.1800H.001');
  assert.equal(legacySanitizeSKU('48GQ900\u2011B'), '48GQ900B');
  assert.equal(legacySanitizeSKU('ABC\u00A0123'), 'ABC123');
});

test('skuMatchKey ignores case and ™ ® ©', () => {
  assert.equal(skuMatchKey('Foo™'), skuMatchKey('FOO'));
  assert.equal(skuMatchKey(GREEK_KP), 'kp.1800h.001');
  assert.equal(skuMatchKey(null), '');
});

test('-OLD helpers', () => {
  assert.equal(isOldSku('X1-OLD'), true);
  assert.equal(isOldSku('x1-old'), true);
  assert.equal(isOldSku('X1-OLDER'), false);
  assert.equal(isOldSku('GOLD'), false);
  assert.equal(baseMatchKey('X1-OLD'), 'x1');
  assert.equal(baseMatchKey('X1'), 'x1');
  assert.equal(baseMatchKey(`${G_K}1-OLD`), 'k1');
});

// ═════════════════════════════════════════════════════════════════════════════
// Zoho ↔ Shopify matching (PP)
// ═════════════════════════════════════════════════════════════════════════════
const NOW = new Date('2026-12-02T10:00:00Z');
const daysAgo = (n) => { const d = new Date(NOW); d.setDate(d.getDate() - n); return d; };
const bill = (sku, price, ageDays) => ({ col_Zoho_SKU: sku, col_item_price_per_item: price, col_date: daysAgo(ageDays) });
const shop = (sku, category = 'Accessories', extra = {}) =>
  ({ sku, title: `T-${sku}`, shopify_type_name: category, brand_name: 'B', price: 100, compare_at_price: 120, is_enabled: 1, in_stock: 1, ...extra });
const settings = new Map([['Monitors', { ppLookbackDays: 15 }], ['Accessories', { ppLookbackDays: null }]]);

function run(zoho, shopify) {
  const out = combineData(zoho, shopify, settings, NOW);
  return Object.fromEntries(out.map(r => [r._rawSKU, r]));
}

test('Greek Shopify SKU matches the Latin Zoho SKU', () => {
  const r = run([bill('KP.1800H.001', 3000, 5)], [shop(GREEK_KP)]);
  assert.equal(r[GREEK_KP].SKU_ID, 'KP.1800H.001');
  assert.equal(r[GREEK_KP].PP, 3000);
  assert.equal(r[GREEK_KP]._legacySKU, '.1800H.001');
});

test('two Zoho SKUs that look the same: the raw-equal one wins (senior rule)', () => {
  const zoho = [bill(GREEK_KP, 100, 2), bill('KP.1800H.001', 200, 10)];
  const r = run(zoho, [shop('KP.1800H.001'), shop(GREEK_KP)]);
  assert.equal(r['KP.1800H.001'].PP, 200);   // exact Latin bill, though the Greek one is newer
  assert.equal(r[GREEK_KP].PP, 100);         // exact Greek bill
  assert.equal(r['KP.1800H.001']._ppSource.reason, 'raw-match');
});

test('no raw-equal Zoho SKU: most recent normalized bill wins', () => {
  const zoho = [bill('kp.1800h.001', 150, 3), bill('KP.1800H.001 ', 175, 8)];
  const r = run(zoho, [shop(GREEK_KP)]);
  assert.equal(r[GREEK_KP].PP, 150);
  assert.equal(r[GREEK_KP]._ppSource.reason, 'normalized-match');
});

test('-OLD: current item preferred, -OLD used only when current has no bill in window', () => {
  const zoho = [
    bill('X1', 500, 60), bill('X1-OLD', 450, 5),   // X1 bill too old → use X1-OLD
    bill('X2', 700, 20), bill('X2-OLD', 650, 1),   // X2 has a bill in window → X2 wins
    bill('X3-OLD', 300, 90),                       // only an old -OLD bill → nothing at all
    bill('X5', 800, 90), bill('X5-OLD', 750, 95),  // both outside window → X5's date only
  ];
  const r = run(zoho, [shop('X1'), shop('X2'), shop('X3'), shop('X5')]);
  assert.equal(r.X1.PP, 450);
  assert.equal(r.X1._ppSource.reason, 'old-fallback');
  assert.equal(r.X1.LastBillDate.getTime(), daysAgo(5).getTime());
  assert.equal(r.X2.PP, 700);
  assert.equal(r.X3.PP, null);
  assert.equal(r.X3.LastBillDate, null);         // an -OLD date outside the window is never used
  assert.equal(r.X5.PP, null);
  assert.equal(r.X5.LastBillDate.getTime(), daysAgo(90).getTime());
});

test('a Shopify SKU that itself ends in -OLD prefers the Zoho -OLD bill', () => {
  const r = run([bill('X4', 10, 1), bill('X4-OLD', 20, 3)], [shop('X4-OLD')]);
  assert.equal(r['X4-OLD'].PP, 20);
});

test('PP window is per category', () => {
  const zoho = [bill('MON-1', 9000, 20), bill('ACC-1', 90, 20)];
  const r = run(zoho, [shop('MON-1', 'Monitors'), shop('ACC-1', 'Accessories')]);
  assert.equal(r['MON-1'].PP, null);                        // 20 days > 15-day Monitors window
  assert.equal(r['MON-1'].LastBillDate.getTime(), daysAgo(20).getTime());
  assert.equal(r['ACC-1'].PP, 90);                          // default 30 days
});

test('no bill → PP and LastBillDate are null; ™ SKU still matches', () => {
  const r = run([bill('FOO', 55, 1)], [shop('NOBILL-1'), shop('Foo™')]);
  assert.equal(r['NOBILL-1'].PP, null);
  assert.equal(r['NOBILL-1'].LastBillDate, null);
  assert.equal(r['Foo™'].PP, 55);
  assert.equal(r['Foo™'].SKU_ID, 'Foo™');
});

test('pickZohoBill with no candidates', () => {
  assert.deepEqual(pickZohoBill('X', undefined, NOW), { bill: null, lastBillDate: null, reason: 'no-bill' });
});

// ═════════════════════════════════════════════════════════════════════════════
// Duplicate (collision) rule
// ═════════════════════════════════════════════════════════════════════════════
const row = (raw, extra = {}) => ({ SKU_ID: normalizeSKU(raw), _rawSKU: raw, isActive: 1, isInStock: 1, SP: 100, ...extra });

test('Greek + Latin copies: the Latin (original == cleaned) listing is kept', () => {
  const { winners, collisions } = resolveSkuCollisions([
    row(GREEK_KP, { SP: 3849 }), row('KP.1800H.001', { isActive: 0, SP: 4000 }),
  ]);
  assert.equal(winners.length, 1);
  assert.equal(winners[0]._rawSKU, 'KP.1800H.001');
  assert.equal(collisions.length, 1);
});

test('case-only duplicates are ONE group (SQL compares without case)', () => {
  const { winners } = resolveSkuCollisions([row('abc-1'), row('ABC-1')]);
  assert.equal(winners.length, 1);
});

test('collision winner does not depend on row order', () => {
  const rows = [row(GREEK_KP), row(`${G_K}P.1800H.001`), row('KP.1800H.001', { isActive: 0 }), row('kp.1800h.001')];
  const first = resolveSkuCollisions(rows).winners[0]._rawSKU;
  for (let i = 0; i < 10; i++) {
    const shuffled = [...rows].sort(() => Math.random() - 0.5);
    assert.equal(resolveSkuCollisions(shuffled).winners[0]._rawSKU, first);
  }
});

test('main sync and SP-only sync keep the SAME listing', () => {
  const { buildTVP } = require('../src/sp_only_sync.js');
  const shopifyRows = [
    shop(GREEK_KP, 'X', { price: 3849, is_enabled: 1 }),
    shop('KP.1800H.001', 'X', { price: 3999, is_enabled: 0 }),
    shop('DUP-1', 'X', { price: 10, in_stock: 0 }),
    shop('DUP-1', 'X', { price: 20, in_stock: 1 }),
  ];
  const tvp = buildTVP(shopifyRows);
  const spOnly = Object.fromEntries(tvp.rows.map(r => [r[0], r[1]]));
  const main = resolveSkuCollisions(combineData([], shopifyRows, settings, NOW).filter(r => r.SKU_ID)).winners;
  for (const w of main) assert.equal(Number(spOnly[w.SKU_ID]), Number(w.SP), w.SKU_ID);
  assert.equal(Number(spOnly['KP.1800H.001']), 3999);   // Latin listing kept
  assert.equal(Number(spOnly['DUP-1']), 20);            // in-stock duplicate kept
});

// ═════════════════════════════════════════════════════════════════════════════
// One-time clean-up of old broken rows (fake database)
// ═════════════════════════════════════════════════════════════════════════════
const { retireLegacySkuRows } = require('../src/internal_db_sync.js');

function makeDb() {
  return {
    products: [
      { SKU_ID: '.1800H.001',   PP: 2500, ManualPP_UpdatedAt: new Date('2026-11-01'), ManualPP_UpdatedBy: 'krishna', LastBillDate: null },
      { SKU_ID: 'KP.1800H.001', PP: null, ManualPP_UpdatedAt: null, ManualPP_UpdatedBy: null, LastBillDate: null },
      { SKU_ID: '48GQ900B',     PP: 10,   ManualPP_UpdatedAt: null, ManualPP_UpdatedBy: null, LastBillDate: null },
      { SKU_ID: '48GQ900-B',    PP: 11,   ManualPP_UpdatedAt: null, ManualPP_UpdatedBy: null, LastBillDate: null },
      { SKU_ID: 'ABC123',       PP: 1,    ManualPP_UpdatedAt: null, ManualPP_UpdatedBy: null, LastBillDate: null }, // live SKU
      { SKU_ID: '9',            PP: 1,    ManualPP_UpdatedAt: null, ManualPP_UpdatedBy: null, LastBillDate: null }, // ambiguous old key
      { SKU_ID: '.WAIT-1',      PP: 1,    ManualPP_UpdatedAt: null, ManualPP_UpdatedBy: null, LastBillDate: null }, // new row missing
    ],
    alerts: [
      { SKU_ID: '.1800H.001', AlertType: 'A' }, { SKU_ID: '.1800H.001', AlertType: 'B' },
      { SKU_ID: 'KP.1800H.001', AlertType: 'A' },
    ],
    failOnDeleteOf: null,
  };
}
const eq = (a, b) => String(a).toLowerCase() === String(b).toLowerCase(); // SQL: case-insensitive

function execFake(db, q, p) {
  const find = (k) => db.products.find(r => eq(r.SKU_ID, k));
  if (/SELECT\s+\(SELECT COUNT\(\*\) FROM InternalProducts WHERE SKU_ID = @o\)/.test(q)) {
    return { recordset: [{
      oldExists: db.products.filter(r => eq(r.SKU_ID, p.o)).length,
      newExists: db.products.filter(r => eq(r.SKU_ID, p.n)).length,
      oldManualAt: find(p.o)?.ManualPP_UpdatedAt ?? null,
      newManualAt: find(p.n)?.ManualPP_UpdatedAt ?? null,
      oldAlerts: db.alerts.filter(a => eq(a.SKU_ID, p.o)).length,
      oldPP: find(p.o)?.PP ?? null,
    }] };
  }
  if (/UPDATE n\s+SET n\.PP = o\.PP/.test(q)) {
    const n = find(p.n), o = find(p.o);
    if (n && o && o.ManualPP_UpdatedAt && o.PP != null && !n.ManualPP_UpdatedAt &&
        (!n.LastBillDate || n.LastBillDate <= o.ManualPP_UpdatedAt)) {
      Object.assign(n, { PP: o.PP, ManualPP_UpdatedAt: o.ManualPP_UpdatedAt, ManualPP_UpdatedBy: o.ManualPP_UpdatedBy });
      return { rowsAffected: [1] };
    }
    return { rowsAffected: [0] };
  }
  if (/DELETE FROM InsightAlerts WHERE SKU_ID = @o/.test(q)) {
    const before = db.alerts.length;
    db.alerts = db.alerts.filter(a => !eq(a.SKU_ID, p.o));
    return { rowsAffected: [before - db.alerts.length] };
  }
  if (/DELETE FROM InternalProducts WHERE SKU_ID = @o/.test(q)) {
    if (db.failOnDeleteOf && eq(db.failOnDeleteOf, p.o)) throw new Error('simulated SQL failure');
    const before = db.products.length;
    db.products = db.products.filter(r => !eq(r.SKU_ID, p.o));
    return { rowsAffected: [before - db.products.length] };
  }
  throw new Error('Unexpected query in fake DB: ' + q.slice(0, 120));
}

class FakeRequest {
  constructor(db) { this.db = db; this.params = {}; }
  input(name, _type, value) { this.params[name] = value; return this; }
  async query(q) { return execFake(this.db, q, this.params); }
}
function fakePool(db) { return { db, request: () => new FakeRequest(db) }; }

// Patch mssql's Transaction / Request for the duration of these tests.
const RealTransaction = sql.Transaction, RealRequest = sql.Request;
test.before(() => {
  sql.Transaction = class {
    constructor(pool) { this.pool = pool; }
    async begin()    { this.saved = JSON.parse(JSON.stringify({ p: this.pool.db.products, a: this.pool.db.alerts })); }
    async commit()   {}
    async rollback() { this.pool.db.products = this.saved.p; this.pool.db.alerts = this.saved.a; }
  };
  sql.Request = class extends FakeRequest { constructor(tx) { super(tx.pool.db); } };
});
test.after(() => { sql.Transaction = RealTransaction; sql.Request = RealRequest; });

// Rows as combineData would produce them for the current Shopify listings.
function legacyInput() {
  const shopifyRows = [
    shop(GREEK_KP), shop('48GQ900\u2011B'), shop('ABC\u00A0123'), shop('ABC123'),
    shop('\u03A79'), shop('\u03959'),      // Greek X9 and Greek E9 → both used to be "9"
    shop(`.WAIT-${''}1\u2011X`),           // new key ".WAIT-1-X" not in DB yet; old ".WAIT-1X"
  ];
  const all = combineData([], shopifyRows, settings, NOW).filter(r => r.SKU_ID);
  return { all, final: resolveSkuCollisions(all).winners };
}

test('clean-up dry run changes nothing and reports the plan', async () => {
  const db = makeDb(); const before = JSON.stringify(db);
  const { all, final } = legacyInput();
  const res = await retireLegacySkuRows(fakePool(db), all, final, 'dry');
  assert.equal(JSON.stringify(db), before);
  assert.equal(res.actionable, 2);                // .1800H.001 and 48GQ900B
  assert.equal(res.alertsToRemove, 2);
  const actions = Object.fromEntries(res.plan.map(p => [p.oldKey, p.action]));
  assert.match(actions['.1800H.001'], /DELETE old row \+ copy manual PP \+ 2 alert/);
  assert.equal(actions['9'], 'SKIP-AMBIGUOUS');
  assert.equal(actions['ABC123'], undefined);     // live SKU never touched
});

test('clean-up apply: deletes old rows + their alerts, copies manual PP', async () => {
  const db = makeDb();
  const { all, final } = legacyInput();
  const res = await retireLegacySkuRows(fakePool(db), all, final, 'apply');
  assert.equal(res.deleted, 2);
  assert.equal(res.alertsDeleted, 2);
  assert.equal(res.copied, 1);
  const ids = db.products.map(r => r.SKU_ID);
  assert.ok(!ids.includes('.1800H.001'));
  assert.ok(!ids.includes('48GQ900B'));
  assert.ok(ids.includes('ABC123') && ids.includes('9') && ids.includes('.WAIT-1'));
  const kp = db.products.find(r => r.SKU_ID === 'KP.1800H.001');
  assert.equal(kp.PP, 2500);
  assert.equal(kp.ManualPP_UpdatedBy, 'krishna');
  assert.deepEqual(db.alerts.map(a => a.SKU_ID), ['KP.1800H.001']);
});

test('clean-up apply: a manual date with PP = NULL is NOT copied (real .1800H.001 case)', async () => {
  const db = makeDb();
  db.products.find(r => r.SKU_ID === '.1800H.001').PP = null;
  const { all, final } = legacyInput();
  const dry = await retireLegacySkuRows(fakePool(db), all, final, 'dry');
  assert.doesNotMatch(dry.plan.find(p => p.oldKey === '.1800H.001').action, /copy manual PP/);
  const res = await retireLegacySkuRows(fakePool(db), all, final, 'apply');
  assert.equal(res.copied, 0);
  const kp = db.products.find(r => r.SKU_ID === 'KP.1800H.001');
  assert.equal(kp.ManualPP_UpdatedAt, null);
  assert.ok(!db.products.some(r => r.SKU_ID === '.1800H.001'));
});

test('clean-up apply: any error rolls EVERYTHING back', async () => {
  const db = makeDb(); db.failOnDeleteOf = '48GQ900B';
  const before = JSON.stringify({ p: db.products, a: db.alerts });
  const { all, final } = legacyInput();
  const res = await retireLegacySkuRows(fakePool(db), all, final, 'apply');
  assert.match(res.error, /simulated/);
  assert.equal(JSON.stringify({ p: db.products, a: db.alerts }), before);
});

test('clean-up refuses when there are too many pairs', async () => {
  const db = makeDb(); const before = JSON.stringify(db);
  const all = [];
  for (let i = 0; i < 301; i++) {
    const raw = `${G_K}${i}`;
    all.push({ SKU_ID: normalizeSKU(raw), _rawSKU: raw, _legacySKU: legacySanitizeSKU(raw) });
  }
  const res = await retireLegacySkuRows(fakePool(db), all, all, 'apply');
  assert.equal(res.refused, true);
  assert.equal(JSON.stringify(db), before);
});

test('clean-up off does nothing', async () => {
  const db = makeDb(); const before = JSON.stringify(db);
  const { all, final } = legacyInput();
  const res = await retireLegacySkuRows(fakePool(db), all, final, 'off');
  assert.deepEqual(res, { mode: 'off', pairs: 0 });
  assert.equal(JSON.stringify(db), before);
});

// ═════════════════════════════════════════════════════════════════════════════
// Push to Shopify: variant lookup (fake GraphQL, nothing is sent)
// ═════════════════════════════════════════════════════════════════════════════
const { getShopifyVariantBySku, quoteForShopifySearch } = require('../src/services/shopifyService.js');

function unquote(q) {
  const m = /^sku:"((?:[^"\\]|\\.)*)"$/.exec(q);
  return m ? m[1].replace(/\\(.)/g, '$1') : null;
}
function fakeShopify(variants, { searchable = true } = {}) {
  const calls = [];
  const gql = async (query, vars) => {
    calls.push(vars);
    if (/productVariants/.test(query)) {
      const value = unquote(vars.query);
      assert.ok(value !== null, 'search value must be quoted: ' + vars.query);
      const hits = searchable ? variants.filter(v => v.sku === value) : [];
      return { productVariants: { edges: hits.map(v => ({ node: { id: v.id, price: '1', sku: v.sku, product: { id: v.productId } } })) } };
    }
    if (/inventoryItem/.test(query)) {
      const v = variants.find(x => x.itemId === vars.id);
      return { inventoryItem: v ? { id: v.itemId, variant: { id: v.id, sku: v.sku, product: { id: v.productId } } } : null };
    }
    throw new Error('unexpected query');
  };
  return { gql, calls };
}
const listingsFrom = (raws) => async (sku) => {
  const index = buildListingsIndex(raws.map(r => ({ sku: r.sku, price: 1, is_enabled: r.enabled ?? 1, in_stock: 1 })),
                                   raws.map(r => ({ sku: r.sku, item_id: r.itemId })));
  return pickListing(index.get(normalizeSKU(sku).toLowerCase()));
};

test('push finds the Greek Shopify variant from the cleaned SKU', async () => {
  const variants = [{ id: 'V1', productId: 'P1', sku: GREEK_KP, itemId: 'gid://shopify/InventoryItem/1' }];
  const { gql, calls } = fakeShopify(variants);
  const res = await getShopifyVariantBySku('KP.1800H.001',
    { gql, getShopifyListingsForSku: listingsFrom([{ sku: GREEK_KP, itemId: 'gid://shopify/InventoryItem/1' }]) });
  assert.equal(res.variantId, 'V1');
  assert.equal(res.method, 'original-sku');
  assert.equal(calls[0].query, `sku:"${GREEK_KP}"`);
});

test('push falls back to the inventory item when search cannot find hidden characters', async () => {
  const raw = '\u200EXYZ-100';
  const variants = [{ id: 'V2', productId: 'P2', sku: raw, itemId: 'gid://shopify/InventoryItem/2' }];
  const { gql } = fakeShopify(variants, { searchable: false });
  const res = await getShopifyVariantBySku('XYZ-100',
    { gql, getShopifyListingsForSku: listingsFrom([{ sku: raw, itemId: 'gid://shopify/InventoryItem/2' }]) });
  assert.equal(res.variantId, 'V2');
  assert.equal(res.method, 'inventory-item');
});

test('push uses the same listing the sync shows when Greek and Latin copies exist', async () => {
  const variants = [
    { id: 'VG', productId: 'PG', sku: GREEK_KP,       itemId: 'g' },
    { id: 'VL', productId: 'PL', sku: 'KP.1800H.001', itemId: 'l' },
  ];
  const { gql } = fakeShopify(variants);
  const res = await getShopifyVariantBySku('KP.1800H.001', { gql,
    getShopifyListingsForSku: listingsFrom([{ sku: GREEK_KP, itemId: 'g' }, { sku: 'KP.1800H.001', itemId: 'l' }]) });
  assert.equal(res.variantId, 'VL');
});

test('push tries the other listings when the kept one is not in Shopify', async () => {
  const NBSP = String.fromCharCode(0xA0);
  const variants = [{ id: 'VN', productId: 'PN', sku: 'CRU12V3A' + NBSP }];   // only the odd one exists
  const { gql } = fakeShopify(variants);
  const res = await getShopifyVariantBySku('CRU12V3A', { gql,
    getShopifyListingsForSku: listingsFrom([{ sku: 'CRU12V3A' }, { sku: 'CRU12V3A' + NBSP }]) });
  assert.equal(res.variantId, 'VN');
  assert.equal(res.method, 'other-listing');
});

test('push still refuses an ambiguous SKU', async () => {
  const variants = [{ id: 'A', productId: 'P', sku: 'SAME-1' }, { id: 'B', productId: 'Q', sku: 'SAME-1' }];
  const { gql } = fakeShopify(variants);
  await assert.rejects(
    getShopifyVariantBySku('SAME-1', { gql, getShopifyListingsForSku: listingsFrom([{ sku: 'SAME-1' }]) }),
    /Ambiguous SKU/);
});

test('push: SKU view unavailable → searches with the SKU as given', async () => {
  const { gql } = fakeShopify([{ id: 'V3', productId: 'P3', sku: 'PLAIN 1+2' }]);
  const res = await getShopifyVariantBySku('PLAIN 1+2',
    { gql, getShopifyListingsForSku: async () => { throw new Error('db down'); } });
  assert.equal(res.variantId, 'V3');
});

test('push: not found gives the same error as before', async () => {
  const { gql } = fakeShopify([]);
  await assert.rejects(
    getShopifyVariantBySku('NOPE-1', { gql, getShopifyListingsForSku: async () => ({ winner: null, others: [] }) }),
    /No Shopify variant found for SKU: NOPE-1/);
});

test('quoteForShopifySearch escapes quotes and backslashes', () => {
  assert.equal(quoteForShopifySearch('A "B" \\ C'), '"A \\"B\\" \\\\ C"');
});

// ═════════════════════════════════════════════════════════════════════════════
// Stock snapshot: Greek SKU in the view == Latin SKU in the sheet
// ═════════════════════════════════════════════════════════════════════════════
test('stock snapshot matches the Greek view SKU and picks the sync listing', async () => {
  const shopifySvc = require('../src/services/shopifyService.js');
  const viewRows = [
    { sku: GREEK_KP,        item_id: 'gid://shopify/InventoryItem/G', location_name: 'Delhi',  location_id: 'L1', quantity: 4 },
    { sku: 'KP.1800H.001',  item_id: 'gid://shopify/InventoryItem/L', location_name: 'Delhi',  location_id: 'L1', quantity: 9 },
    { sku: '48GQ900\u2011B',item_id: 'gid://shopify/InventoryItem/M', location_name: 'Mumbai', location_id: 'L2', quantity: 2 },
  ];
  const saved = { f: az.fetchInventoryViewRows, l: az.loadListingsIndex, loc: shopifySvc.fetchShopifyLocations };
  az.fetchInventoryViewRows = async () => viewRows;
  az.loadListingsIndex = async () => buildListingsIndex(
    viewRows.map(r => ({ sku: r.sku, price: 1, is_enabled: 1, in_stock: 1 })), viewRows);
  shopifySvc.fetchShopifyLocations = async () => [];
  const invPath = require.resolve('../src/services/inventoryService.js');
  delete require.cache[invPath];
  try {
    const { getStockSnapshot, snapshotToJson } = require(invPath);
    const snap = await getStockSnapshot(['KP.1800H.001', '48GQ900-B'], { skipLive: 'test' });
    const json = snapshotToJson(snap);
    assert.deepEqual(json.stock['kp.1800h.001'], { Delhi: 9 });   // Latin listing (the sync's winner)
    assert.deepEqual(json.stock['48gq900-b'], { Mumbai: 2 });
  } finally {
    az.fetchInventoryViewRows = saved.f; az.loadListingsIndex = saved.l; shopifySvc.fetchShopifyLocations = saved.loc;
    delete require.cache[invPath];
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Frontend copy of normalizeSKU must give the same results
// ═════════════════════════════════════════════════════════════════════════════
test('Frontend/src/utils/sku.js == backend normalizeSKU', async () => {
  const feUrl = pathToFileURL(path.resolve(__dirname, '../../Frontend/src/utils/sku.js')).href;
  const fe = await import(feUrl);
  const samples = [
    GREEK_KP, '48GQ900\u2011B', 'ABC\u00A0123', 'ABC\u202F123', '\u200EXYZ', 'Foo™', '  x  ', '', null,
    '\uFEFFBOM', 'A\u200BB', '\u0391\u0392\u0395\u0396\u0397\u0399\u039A\u039C\u039D\u039F\u03A1\u03A4\u03A5\u03A7\u03BF',
    '\u0410\u0412\u0415\u041A\u041C\u041D\u041E\u0420\u0421\u0422\u0423\u0425\u0430\u0435\u043E\u0440\u0441\u0443\u0445',
  ];
  for (const s of samples) assert.equal(fe.normalizeSKU(s), normalizeSKU(s) ?? '', JSON.stringify(s));
});

test('warnings went to the fake logger (never to Azure Blob Storage)', () => {
  // The Greek+Latin push test must have logged which listing it skipped.
  assert.ok(logged.some(([level, file, fn, msg]) =>
    level === 'WARN' && fn === 'getShopifyVariantBySku' && /pushing to "KP\.1800H\.001" only/.test(msg)));
});

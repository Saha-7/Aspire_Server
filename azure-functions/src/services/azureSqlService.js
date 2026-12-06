// src/services/azureSqlService.js
// ─────────────────────────────────────────────────────────────
// CHANGE (SKU normalization):
//   - sanitizeSKU used to DELETE every non-ASCII character. That was right
//     for invisible characters (left-to-right mark, zero-width chars) but
//     wrong for visible look-alikes: Greek K/P in "KP.1800H.001" were
//     deleted (-> ".1800H.001"), a non-breaking hyphen was deleted
//     (-> "48GQ900B"), and special spaces glued words together.
//   - normalizeSKU() now converts instead of deleting: invisible chars are
//     removed, special spaces -> " ", special hyphens -> "-", Greek/Cyrillic
//     look-alike letters -> Latin. Real visible characters such as the
//     trademark sign are KEPT as they come from the Shopify view. Leading
//     and trailing spaces are trimmed (same as before).
//   - sanitizeSKU is kept as an alias of normalizeSKU so every existing
//     caller keeps working.
//   - skuMatchKey() is the key used ONLY to match a Shopify SKU with a Zoho
//     SKU (lower-case, trademark/registered/copyright signs ignored). It is
//     never stored.
//   - resolveSkuCollisions() picks ONE row when two Shopify SKUs normalize to
//     the same SKU, with a fixed rule, and reports what it did.
//   - legacySanitizeSKU() is the OLD behaviour, kept only so the one-time
//     clean-up of old rows in internal_db_sync.js can work out the old key.
// ─────────────────────────────────────────────────────────────
// CHANGE in this version:
//   - PP recency is now evaluated PER CATEGORY (CategorySettings.PPLookbackDays)
//     instead of one global 30-day window. fetchPurchasePrices() takes a
//     windowDays param (the widest window needed across all categories, used
//     purely to size the SQL pre-filter), and combineData() takes a
//     categorySettings map so each row's bill recency is checked against ITS
//     OWN category's window.
//   - buildPriceMap now stores { price, date } where date is col_date
//   - combineData now includes LastBillDate (most recent bill date per SKU)
//     so internal_db_sync can write it to InternalProducts.
//   - sanitizeSKU is exported so callers writing back to
//     InternalProducts use the exact same SKU format that was stored.
//
// REMOVED:
//   - fetchShopifyFlagsByCategory(category) — the targeted, lightweight
//     flags-only read used by the on-demand category-filter sync has
//     been removed. That sync path no longer exists (isActive/isInStock
//     are now updated exclusively by the daily 9 AM full sync via
//     syncInternalProducts / fetchCombinedData).
// ─────────────────────────────────────────────────────────────

const sql = require('mssql');
const { AzureCliCredential, ManagedIdentityCredential } = require('@azure/identity');

const { connectWithRetry } = require('../utils/connectWithRetry');

// System-wide fallback used when a category has no PPLookbackDays override
// (NULL in CategorySettings) — mirrors DEFAULT_GST / DEFAULT_COST_OF_BUSINESS
// / DEFAULT_PROFIT_MARGIN in recommendation_engine.js.
const DEFAULT_PP_LOOKBACK_DAYS = 30;

const SERVER     = process.env.db_serverendpoint;
const DB_ZOHO    = process.env.db_zoho;
const DB_RETURNS = process.env.db_returns;
const CLIENT_ID  = process.env.db_userclientid;

if (!SERVER)     throw new Error('Missing env var: db_serverendpoint');
if (!DB_ZOHO)    throw new Error('Missing env var: db_zoho');
if (!DB_RETURNS) throw new Error('Missing env var: db_returns');

const SQL_SCOPE        = 'https://database.windows.net//.default';
const TOKEN_REFRESH_MS = 50 * 60 * 1000;

const tokenCache = {
  db_zoho_accesstoken:    { token: null, refreshTimer: null },
  db_returns_accesstoken: { token: null, refreshTimer: null },
};

function getCredential() {
  if (process.env.AZURE_ENV === 'production' && CLIENT_ID) {
    return new ManagedIdentityCredential({ clientId: CLIENT_ID });
  }
  return new AzureCliCredential();
}

async function fetchFreshToken() {
  const credential = getCredential();
  const result = await credential.getToken(SQL_SCOPE);
  return result.token;
}

function scheduleTokenRefresh(cacheKey) {
  if (tokenCache[cacheKey].refreshTimer) clearTimeout(tokenCache[cacheKey].refreshTimer);
  tokenCache[cacheKey].refreshTimer = setTimeout(async () => {
    try {
      tokenCache[cacheKey].token = await fetchFreshToken();
    } catch (err) {
      console.error(`   ⚠️ Token refresh failed: ${err.message}`);
    }
    scheduleTokenRefresh(cacheKey);
  }, TOKEN_REFRESH_MS);
}

async function getToken(cacheKey) {
  if (!tokenCache[cacheKey].token) {
    tokenCache[cacheKey].token = await fetchFreshToken();
    scheduleTokenRefresh(cacheKey);
  }
  return tokenCache[cacheKey].token;
}

function buildConfig(database, accessToken) {
  return {
    server: SERVER,
    database,
    authentication: { type: 'azure-active-directory-access-token', options: { token: accessToken } },
    options: { encrypt: true, trustServerCertificate: false, connectTimeout: 30_000 },
  };
}

async function queryDB(database, queryString, accessToken) {
  let pool;
  try {
    pool = await connectWithRetry(buildConfig(database, accessToken), { label: database });
    const result = await pool.request().query(queryString);
    return result.recordset;
  } finally {
    if (pool) await pool.close();
  }
}

// ── SKU normalization ──────────────────────────────────────────
// OLD behaviour (delete every char outside printable ASCII). Only used to
// work out which old InternalProducts row a SKU used to be stored under.
function legacySanitizeSKU(sku) {
  if (!sku) return null;
  return String(sku).replace(/[^\x20-\x7E]/g, '').trim();
}

// 1) Invisible characters -> removed: control chars, soft hyphen,
//    zero-width space/joiners, left/right-to-left marks, bidi controls,
//    word joiner and invisible operators, byte-order mark.
const SKU_INVISIBLE_RE = /[\u0000-\u001F\u007F-\u009F\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF]/g;
// 2) Special spaces -> normal space (no-break space, narrow no-break space,
//    en/em/thin spaces, ideographic space, ...)
const SKU_SPACE_RE = /[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g;
// 3) Special hyphens -> "-" (hyphen U+2010, non-breaking hyphen U+2011)
const SKU_HYPHEN_RE = /[\u2010\u2011]/g;
// 4) Look-alike letters (Greek / Cyrillic that look exactly like Latin) -> Latin
const SKU_LOOKALIKES = {
  // Greek capitals
  '\u0391': 'A', '\u0392': 'B', '\u0395': 'E', '\u0396': 'Z', '\u0397': 'H',
  '\u0399': 'I', '\u039A': 'K', '\u039C': 'M', '\u039D': 'N', '\u039F': 'O',
  '\u03A1': 'P', '\u03A4': 'T', '\u03A5': 'Y', '\u03A7': 'X',
  // Greek lowercase omicron
  '\u03BF': 'o',
  // Cyrillic capitals
  '\u0410': 'A', '\u0412': 'B', '\u0415': 'E', '\u041A': 'K', '\u041C': 'M',
  '\u041D': 'H', '\u041E': 'O', '\u0420': 'P', '\u0421': 'C', '\u0422': 'T',
  '\u0423': 'Y', '\u0425': 'X',
  // Cyrillic lowercase
  '\u0430': 'a', '\u0435': 'e', '\u043E': 'o', '\u0440': 'p', '\u0441': 'c',
  '\u0443': 'y', '\u0445': 'x',
};
const SKU_LOOKALIKE_RE = new RegExp('[' + Object.keys(SKU_LOOKALIKES).join('') + ']', 'g');

// Convert a raw SKU (exactly as stored in Shopify / Zoho) into the standard
// form used everywhere in Aspire. Anything not listed above is left alone
// (e.g. the trademark sign) — it is NOT deleted.
function normalizeSKU(sku) {
  if (sku === null || sku === undefined) return null;
  const out = String(sku)
    .replace(SKU_INVISIBLE_RE, '')
    .replace(SKU_SPACE_RE, ' ')
    .replace(SKU_HYPHEN_RE, '-')
    .replace(SKU_LOOKALIKE_RE, ch => SKU_LOOKALIKES[ch])
    .trim();
  return out === '' ? null : out;
}

// Alias kept so existing callers (sp_only_sync.js, etc.) keep working.
const sanitizeSKU = normalizeSKU;

// Key used ONLY to match a Shopify SKU with a Zoho SKU. Lower-case, and the
// trademark / registered / copyright signs are ignored so a Shopify SKU that
// has "™" still matches a Zoho SKU that was typed without it. Never stored.
function skuMatchKey(sku) {
  const n = normalizeSKU(sku);
  if (!n) return '';
  return n.replace(/[\u2122\u00AE\u00A9]/g, '').trim().toLowerCase();
}

// Characters that are still non-ASCII AFTER normalization (and are not ™ ® ©).
// These are kept as-is, but we list them so nobody is surprised.
function findUnusualChars(normalizedSku) {
  if (!normalizedSku) return [];
  const found = new Set();
  for (const ch of String(normalizedSku)) {
    const cp = ch.codePointAt(0);
    if (cp > 126 && ch !== '\u2122' && ch !== '\u00AE' && ch !== '\u00A9') {
      found.add('U+' + cp.toString(16).toUpperCase().padStart(4, '0'));
    }
  }
  return [...found];
}

// ── Collision rule ─────────────────────────────────────────────
// Two different Shopify SKUs can normalize to the same SKU (e.g. the Greek
// and the Latin copy of "KP.1800H.001"). The table can hold only ONE row per
// SKU, so we pick one with a fixed, repeatable rule (same in BOTH syncs):
//   1. the listing whose original SKU already equals the normalized SKU
//      (so a Push to Shopify by SKU hits the same listing we show),
//   2. then enabled,  3. then in stock,
//   4. then the original SKU text (so the result never depends on row order),
//   5. then the lowest selling price.
// SKUs are grouped WITHOUT case ("abc" and "ABC" are one group), because SQL
// Server compares SKU_ID without case: two TVP rows that differ only in case
// would hit the same InternalProducts row in the MERGE.
// rows: [{ SKU_ID, _rawSKU, isActive, isInStock, SP }]
// returns { winners: [...one row per SKU_ID...], collisions: [...] }
function resolveSkuCollisions(rows) {
  const groups = new Map();
  for (const r of rows) {
    const g = String(r.SKU_ID).toLowerCase();
    if (!groups.has(g)) groups.set(g, []);
    groups.get(g).push(r);
  }

  const rank = (a, b) => {
    const aClean = a._rawSKU === a.SKU_ID ? 1 : 0;
    const bClean = b._rawSKU === b.SKU_ID ? 1 : 0;
    if (aClean !== bClean) return bClean - aClean;
    if ((b.isActive  ? 1 : 0) !== (a.isActive  ? 1 : 0)) return (b.isActive  ? 1 : 0) - (a.isActive  ? 1 : 0);
    if ((b.isInStock ? 1 : 0) !== (a.isInStock ? 1 : 0)) return (b.isInStock ? 1 : 0) - (a.isInStock ? 1 : 0);
    const ar = String(a._rawSKU ?? ''), br = String(b._rawSKU ?? '');
    if (ar !== br) return ar < br ? -1 : 1;
    const as = a.SP == null ? Infinity : Number(a.SP);
    const bs = b.SP == null ? Infinity : Number(b.SP);
    return as - bs;
  };

  const winners = [];
  const collisions = [];
  for (const list of groups.values()) {
    if (list.length === 1) { winners.push(list[0]); continue; }
    const ranked = [...list].sort(rank);
    winners.push(ranked[0]);
    collisions.push({
      sku: ranked[0].SKU_ID,
      winnerRaw: ranked[0]._rawSKU,
      candidates: ranked.map(c => ({
        raw: c._rawSKU, isActive: c.isActive ? 1 : 0, isInStock: c.isInStock ? 1 : 0, SP: c.SP ?? null,
      })),
    });
  }
  return { winners, collisions };
}

// Shows invisible / look-alike characters as code points so logs are readable.
function showCodePoints(s) {
  return String(s ?? '').replace(/[^\x20-\x7E]/g, ch =>
    '<U+' + ch.codePointAt(0).toString(16).toUpperCase().padStart(4, '0') + '>');
}

// ── Fetch purchase prices from Zoho ────────────────────────────
// windowDays is the WIDEST lookback needed across all categories (see
// getMaxLookbackDays below) — this is a coarse pre-filter to keep the row
// count sane. The actual per-category recency check happens in combineData()
// against each row's own PPLookbackDays, since a single SQL WHERE clause
// can't vary by category.
async function fetchPurchasePrices(windowDays = DEFAULT_PP_LOOKBACK_DAYS) {
  console.log(`📡 Fetching from ${DB_ZOHO} → vw_Zoho_Bills_Data (last ${windowDays} days)...`);
  const accessToken = await getToken('db_zoho_accesstoken');
  const pool = await connectWithRetry(buildConfig(DB_ZOHO, accessToken), { label: DB_ZOHO });
  let rows;
  try {
    const result = await pool.request()
      .input('WindowDays', sql.Int, windowDays)
      .query(`
        SELECT col_Zoho_SKU, col_item_price_per_item, col_date
        FROM [dbo].[vw_Zoho_Bills_Data]
        -- Bills that count toward PP. NOT counted: pending_approval, draft,
        -- rejected, void/cancelled (agreed with Pritam/Krishna, Dec 2026).
        WHERE col_status IN ('paid', 'partially_paid', 'open', 'overdue', 'approved')
          AND col_Zoho_SKU IS NOT NULL
          AND col_date >= DATEADD(DAY, -@WindowDays, CAST(GETDATE() AS DATE))
      `);
    rows = result.recordset;
  } finally {
    await pool.close();
  }
  console.log(`   ✅ ${rows.length} rows from Zoho (≤${windowDays} days old)`);
  rows.slice(0, 5).forEach(r =>
    console.log(`      → SKU="${r.col_Zoho_SKU}" | Price=${r.col_item_price_per_item} | Date=${r.col_date}`)
  );
  return rows;
}

// ── Effective PP lookback window for a category, mirroring
// getBusinessVars() in recommendation_engine.js: NULL/missing override
// falls back to the system default. ───────────────────────────
function getEffectivePPLookbackDays(categorySettings, categoryName) {
  const days = categorySettings?.get(categoryName)?.ppLookbackDays;
  return days ?? DEFAULT_PP_LOOKBACK_DAYS;
}

// Widest window across all configured categories (plus the system default,
// in case a category isn't in CategorySettings yet) — used to size the
// single Zoho query so every category's own window is covered by it.
function getMaxLookbackDays(categorySettings) {
  let max = DEFAULT_PP_LOOKBACK_DAYS;
  if (categorySettings) {
    for (const { ppLookbackDays } of categorySettings.values()) {
      if (ppLookbackDays != null && ppLookbackDays > max) max = ppLookbackDays;
    }
  }
  return Math.min(max, 365);
}

// ── Fetch SKUs from Shopify ───────────────────────────────────
async function fetchShopifySKUs() {
  console.log(`📡 Fetching from ${DB_RETURNS} → vw_Shopify_Product_SKUs...`);
  const accessToken = await getToken('db_returns_accesstoken');
  const rows = await queryDB(
    DB_RETURNS,
    `SELECT title, shopify_type_name, sku, brand_name, price, compare_at_price,
            is_enabled, in_stock
     FROM [dbo].[vw_Shopify_Product_SKUs]`,
    accessToken
  );
  console.log(`   ✅ ${rows.length} rows from Shopify`);
  rows.slice(0, 5).forEach(r =>
    console.log(`      → SKU="${r.sku}" | Title="${r.title}" | is_enabled=${r.is_enabled} | in_stock=${r.in_stock}`)
  );
  return rows;
}

// ── Zoho "-OLD" items ──────────────────────────────────────────
// Zoho marks a retired item by adding "-OLD" to its SKU (e.g. "X" and
// "X-OLD"). For matching, "X-OLD" is grouped under "X"; pickZohoBill() then
// prefers the bill on "X" and only falls back to "X-OLD" when "X" has no bill
// inside the category's PP window (same idea as the senior's Zoho item lookup).
const OLD_SUFFIX_RE = /\s*-\s*old$/i;

function isOldSku(sku) {
  const n = normalizeSKU(sku);
  return !!n && OLD_SUFFIX_RE.test(n);
}

// Match key with any "-OLD" suffix removed. Used on BOTH sides (Zoho and
// Shopify) so "X", "X-OLD", "\u03A7" (Greek) and "x" all land in the same group.
function baseMatchKey(sku) {
  return skuMatchKey(sku).replace(OLD_SUFFIX_RE, '').trim();
}

// ── Build price map ───────────────────────────────────────────
// key: baseMatchKey → array of candidates, ONE per distinct raw Zoho SKU:
//   { raw, isOld, price, date }   (the most recent bill of that raw SKU)
// Keeping each raw Zoho SKU separate lets pickZohoBill() prefer the Zoho SKU
// that is exactly the same as the Shopify SKU when two Zoho SKUs normalize to
// the same thing (e.g. a Greek and a Latin copy).
function buildPriceMap(zohoRows) {
  const grouped = new Map(); // key -> Map(raw -> candidate)

  for (const row of zohoRows) {
    const raw = row.col_Zoho_SKU == null ? '' : String(row.col_Zoho_SKU).trim();
    const key = baseMatchKey(raw);
    if (!key) continue;

    const date = row.col_date ? new Date(row.col_date) : new Date(0);
    if (!grouped.has(key)) grouped.set(key, new Map());
    const byRaw = grouped.get(key);
    const prev  = byRaw.get(raw);
    if (!prev || date > prev.date) {
      byRaw.set(raw, { raw, isOld: isOldSku(raw), price: row.col_item_price_per_item, date });
    }
  }

  const priceMap = new Map();
  for (const [key, byRaw] of grouped) priceMap.set(key, [...byRaw.values()]);

  console.log(`   🗺️  Zoho priceMap size: ${priceMap.size} unique SKUs`);
  return priceMap;
}

// ── Pick the bill that sets PP for one Shopify SKU ────────────
// candidates: the priceMap entry for this SKU (may be undefined)
// cutoff:     oldest bill date that still counts (category window)
// Order (first that has a bill INSIDE the window wins, most recent bill):
//   1. raw Zoho SKU exactly equal to the raw Shopify SKU (senior's raw compare)
//   2. normalized match of the same kind (a normal SKU prefers normal Zoho
//      SKUs, a Shopify "-OLD" SKU prefers Zoho "-OLD" SKUs)
//   3. normalized match of the other kind ("-OLD" fallback)
// Returns { bill, lastBillDate, reason }. lastBillDate = the chosen bill's
// date; with no bill in the window it is the most recent bill of the SAME
// kind only (a normal SKU never gets an "-OLD" item's date here — same as the
// old behaviour, because LastBillDate decides manual-vs-bill PP labels).
function pickZohoBill(rawShopifySku, candidates, cutoff) {
  if (!candidates || candidates.length === 0) {
    return { bill: null, lastBillDate: null, reason: 'no-bill' };
  }
  const newest = list => list.reduce((best, c) => (!best || c.date > best.date ? c : best), null);
  const rawTrim   = rawShopifySku == null ? '' : String(rawShopifySku).trim();
  const shopIsOld = isOldSku(rawShopifySku);

  const inWindow = candidates.filter(c => c.date >= cutoff);
  if (inWindow.length === 0) {
    const latest = newest(candidates.filter(c => c.isOld === shopIsOld));
    return { bill: null, lastBillDate: latest ? latest.date : null, reason: 'outside-window' };
  }

  const exact = inWindow.filter(c => c.raw === rawTrim);
  if (exact.length) {
    const b = newest(exact);
    return { bill: b, lastBillDate: b.date, reason: 'raw-match' };
  }
  const sameKind = inWindow.filter(c => c.isOld === shopIsOld);
  if (sameKind.length) {
    const b = newest(sameKind);
    return { bill: b, lastBillDate: b.date, reason: 'normalized-match' };
  }
  const b = newest(inWindow);
  return { bill: b, lastBillDate: b.date, reason: 'old-fallback' };
}

// ── Combine Zoho + Shopify ────────────────────────────────────
// PP recency is evaluated PER-CATEGORY: categorySettings is the Map built by
// loadCategorySettings() (internal_db_sync.js), keyed by CategoryName →
// { ppLookbackDays, ... }. A bill only counts toward PP if it falls inside
// THAT category's window — a category with no override (or not present at
// all) uses DEFAULT_PP_LOOKBACK_DAYS.
// `now` can be passed in by tests; production callers leave it out.
function combineData(zohoRows, shopifyRows, categorySettings, now = new Date()) {
  const priceMap = buildPriceMap(zohoRows);
  let ppMatched = 0, ppMissed = 0, ppStale = 0, skusCleaned = 0;
  let ppRawPicked = 0, ppOldFallback = 0;

  const combined = shopifyRows.map(row => {
    const rawSKU   = row.sku ?? null;
    const cleanSKU = normalizeSKU(rawSKU);
    if (rawSKU && cleanSKU !== rawSKU) skusCleaned++;

    const category   = row.shopify_type_name ?? null;
    const candidates = priceMap.get(baseMatchKey(rawSKU));

    // Category-specific window — a bill older than this doesn't count.
    const lookbackDays = getEffectivePPLookbackDays(categorySettings, category);
    const cutoff = new Date(now);
    cutoff.setDate(cutoff.getDate() - lookbackDays);

    const { bill, lastBillDate, reason } = pickZohoBill(rawSKU, candidates, cutoff);
    const pp = bill ? bill.price : null;

    if (pp !== null) {
      ppMatched++;
      if (reason === 'old-fallback') ppOldFallback++;
      if (reason === 'raw-match' && new Set(candidates.map(c => c.raw)).size > 1) ppRawPicked++;
    } else if (candidates) ppStale++;   // had a bill, but outside this category's window
    else                   ppMissed++;

    return {
      SKU_ID       : cleanSKU,
      Title        : row.title             ?? null,
      Brand        : row.brand_name        ?? null,
      Category     : category,
      SP           : row.price             ?? null,
      MRP          : row.compare_at_price  ?? null,
      PP           : pp,
      isActive     : row.is_enabled ? 1 : 0,
      isInStock    : row.in_stock   ? 1 : 0,
      LastBillDate : lastBillDate,
      // NOT written to the DB (buildTVP picks its own columns). Used for the
      // collision rule, the one-time clean-up of old rows and the preview.
      _rawSKU      : rawSKU,
      _legacySKU   : legacySanitizeSKU(rawSKU),
      _ppSource    : bill ? { zohoSku: bill.raw, reason } : null,
    };
  });

  if (skusCleaned > 0) console.log(`   🧹 SKUs normalized (differ from the original Shopify SKU): ${skusCleaned}`);
  console.log(`   ✅ PP matched : ${ppMatched} | ⏳ Outside category window: ${ppStale} | ⚠️  No bill: ${ppMissed}`);
  if (ppRawPicked > 0)   console.log(`   🔤 PP picked by exact raw SKU (several Zoho SKUs looked the same): ${ppRawPicked}`);
  if (ppOldFallback > 0) console.log(`   🗄️  PP taken from a Zoho "-OLD" item (no bill on the current item): ${ppOldFallback}`);

  if (ppMissed > 0) {
    console.log('   🔍 Sample unmatched Shopify SKUs (first 5):');
    shopifyRows
      .filter(r => !priceMap.has(baseMatchKey(r.sku)))
      .slice(0, 5)
      .forEach(r => console.log(`      → SKU="${showCodePoints(r.sku)}" | Title="${r.title}"`));
  }

  return combined;
}

// categorySettings: optional Map from loadCategorySettings() (keyed by
// CategoryName → { ppLookbackDays, ... }). When omitted, every category
// falls back to DEFAULT_PP_LOOKBACK_DAYS (same as before this change).
async function fetchCombinedData(categorySettings) {
  console.log('🔄 Fetching from both SQL views...');
  const windowDays  = getMaxLookbackDays(categorySettings);
  const zohoRows    = await fetchPurchasePrices(windowDays);
  const shopifyRows = await fetchShopifySKUs();
  const combined    = combineData(zohoRows, shopifyRows, categorySettings);
  console.log(`✅ Combined ${combined.length} products`);
  return { zohoRows, shopifyRows, combined };
}

function clearTokenTimers() {
  for (const key of Object.keys(tokenCache)) {
    if (tokenCache[key].refreshTimer) {
      clearTimeout(tokenCache[key].refreshTimer);
      tokenCache[key].refreshTimer = null;
    }
  }
}

// ── Fetch per-location inventory rows from Shopify view ───────
// One row per SKU x location. Used to know each SKU's inventory_item_id and
// location ids (needed for the Shopify push) and as a fallback for quantities.
async function fetchInventoryViewRows() {
  console.log(`📡 Fetching from ${DB_RETURNS} → vw_Shopify_Product_SKU_Inventory...`);
  const accessToken = await getToken('db_returns_accesstoken');
  const rows = await queryDB(
    DB_RETURNS,
    `SELECT location_id, sku, item_id, location_name, quantity
     FROM [dbo].[vw_Shopify_Product_SKU_Inventory]`,
    accessToken
  );
  console.log(`   ✅ ${rows.length} inventory rows from Shopify view`);
  return rows;
}

// ── Original Shopify listings for a cleaned SKU (used by Push) ─
// InternalProducts stores the CLEANED SKU (e.g. Latin "KP.1800H.001"), but the
// Shopify variant still carries the ORIGINAL text (Greek letters, invisible
// marks, non-breaking hyphens...). Push needs that original text, so we look
// it up in the Shopify views: every listing whose cleaned SKU equals the given
// SKU (ignoring case), with its inventory item id(s) as a second way to find
// the variant. The views are read at most once per LISTINGS_CACHE_MS.
const LISTINGS_CACHE_MS = 5 * 60 * 1000;
let listingsCache = { at: 0, index: null, promise: null };

function buildListingsIndex(skuRows, inventoryRows) {
  const itemIdsBySku = new Map(); // raw sku -> Set(item_id)
  for (const r of inventoryRows || []) {
    if (r.sku == null || !r.item_id) continue;
    if (!itemIdsBySku.has(r.sku)) itemIdsBySku.set(r.sku, new Set());
    itemIdsBySku.get(r.sku).add(String(r.item_id));
  }
  const index = new Map(); // cleaned sku lower -> [listing]
  for (const r of skuRows || []) {
    const clean = normalizeSKU(r.sku);
    if (!clean) continue;
    const k = clean.toLowerCase();
    if (!index.has(k)) index.set(k, []);
    index.get(k).push({
      SKU_ID   : clean,
      _rawSKU  : r.sku,
      isActive : r.is_enabled ? 1 : 0,
      isInStock: r.in_stock   ? 1 : 0,
      SP       : r.price ?? null,
      itemIds  : [...(itemIdsBySku.get(r.sku) || [])],
    });
  }
  return index;
}

async function loadListingsIndex() {
  if (listingsCache.index && Date.now() - listingsCache.at < LISTINGS_CACHE_MS) return listingsCache.index;
  if (listingsCache.promise) return listingsCache.promise;
  listingsCache.promise = (async () => {
    try {
      const accessToken = await getToken('db_returns_accesstoken');
      const skuRows = await queryDB(DB_RETURNS,
        `SELECT sku, price, is_enabled, in_stock FROM [dbo].[vw_Shopify_Product_SKUs]`, accessToken);
      // The inventory view only adds the inventory item ids (the last-resort
      // way to find a variant). If this identity can't read it, carry on
      // without them instead of failing the whole lookup.
      let invRows = [];
      try {
        invRows = await queryDB(DB_RETURNS,
          `SELECT DISTINCT sku, item_id FROM [dbo].[vw_Shopify_Product_SKU_Inventory]`, accessToken);
      } catch (err) {
        console.log(`   ⚠️ Inventory view not readable, continuing without inventory item ids: ${err.message}`);
      }
      listingsCache = { at: Date.now(), index: buildListingsIndex(skuRows, invRows), promise: null };
      return listingsCache.index;
    } catch (err) {
      listingsCache.promise = null;
      throw err;
    }
  })();
  return listingsCache.promise;
}

// Returns { winner, others } for a cleaned SKU, or { winner: null, others: [] }.
// The winner is chosen with the SAME rule the syncs use (resolveSkuCollisions),
// so Push always changes the listing whose data the app is showing.
function pickListing(listings) {
  if (!listings || listings.length === 0) return { winner: null, others: [] };
  const { winners } = resolveSkuCollisions(listings);
  const winner = winners[0];
  return { winner, others: listings.filter(l => l !== winner) };
}

async function getShopifyListingsForSku(skuId) {
  const clean = normalizeSKU(skuId);
  if (!clean) return { winner: null, others: [] };
  const index = await loadListingsIndex();
  return pickListing(index.get(clean.toLowerCase()));
}



// ── Fetch category/brand -> salesperson mapping (admin panel) ──
// Distinct combinations only; the view itself is SKU-level.
async function fetchSalespersonMappingRows() {
  console.log(`📡 Fetching from ${DB_RETURNS} → vw_Shopify_Product_SKUs_With_SalesPerson...`);
  const accessToken = await getToken('db_returns_accesstoken');
  const rows = await queryDB(
    DB_RETURNS,
    `SELECT DISTINCT shopify_type_name, brand_name, first_name, last_name, email_id
     FROM [dbo].[vw_Shopify_Product_SKUs_With_SalesPerson]`,
    accessToken
  );
  console.log(`   ✅ ${rows.length} salesperson mapping rows`);
  return rows;
}

module.exports = {
  fetchPurchasePrices,
  fetchShopifySKUs,
  fetchInventoryViewRows,
  fetchCombinedData,
  clearTokenTimers,
  sanitizeSKU,
  normalizeSKU,
  legacySanitizeSKU,
  skuMatchKey,
  findUnusualChars,
  resolveSkuCollisions,
  showCodePoints,
  fetchSalespersonMappingRows,
  getEffectivePPLookbackDays,
  getShopifyListingsForSku,
  loadListingsIndex,
  // pure helpers, exported for tests / preview scripts
  combineData,
  buildPriceMap,
  pickZohoBill,
  baseMatchKey,
  isOldSku,
  buildListingsIndex,
  pickListing,
};






















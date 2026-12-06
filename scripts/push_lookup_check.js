// scripts/push_lookup_check.js
// ─────────────────────────────────────────────────────────────
// READ-ONLY check of the new "Push to Shopify" variant lookup.
// For each SKU it only FINDS the Shopify variant (search + inventory item
// read). It never calls the price-update mutation, so nothing in Shopify
// changes.
//
// Run from the Backend folder:
//   node scripts/push_lookup_check.js                 → every Shopify SKU whose original text has
//                                                        non-ASCII characters or spaces at the ends
//   node scripts/push_lookup_check.js KP.1800H.001 48GQ900-B   → only these SKUs
//   node scripts/push_lookup_check.js --file failing_skus.txt  → one SKU per line (e.g. the ~140 failing ones)
//
// Output: Backend/output/push_lookup_<time>.csv  (sku, original Shopify SKU,
// result, method, variant id, error)
// ─────────────────────────────────────────────────────────────
const fs   = require('node:fs');
const path = require('node:path');
const { useConsoleLogger, writeCsv, timestamp } = require('./_readonly_helpers');
useConsoleLogger();

require('dotenv/config');
const { fetchShopifySKUs, normalizeSKU, showCodePoints, clearTokenTimers } = require('../src/services/azureSqlService.js');
const { getShopifyVariantBySku } = require('../src/services/shopifyService.js');

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const DELAY_MS = 350; // stay well under Shopify's rate limit

async function pickSkus() {
  const args = process.argv.slice(2);
  const fileIdx = args.indexOf('--file');
  if (fileIdx >= 0) {
    const text = fs.readFileSync(args[fileIdx + 1], 'utf8');
    return text.split(/\r?\n/).map(s => normalizeSKU(s)).filter(Boolean);
  }
  if (args.length) return args.map(s => normalizeSKU(s)).filter(Boolean);

  const rows = await fetchShopifySKUs();
  const odd = rows.filter(r => r.sku && (/[^\x20-\x7E]/.test(r.sku) || r.sku !== r.sku.trim()));
  return [...new Set(odd.map(r => normalizeSKU(r.sku)).filter(Boolean))];
}

async function main() {
  const skus = await pickSkus();
  console.log(`\n🔎 Checking ${skus.length} SKUs (read-only)...`);
  const out = [];
  for (const sku of skus) {
    try {
      const r = await getShopifyVariantBySku(sku);
      out.push({ sku, shopify_sku: showCodePoints(r.shopifySku), result: 'FOUND', method: r.method, variant_id: r.variantId, error: '' });
    } catch (err) {
      out.push({ sku, shopify_sku: '', result: /Ambiguous/.test(err.message) ? 'AMBIGUOUS' : 'NOT FOUND', method: '', variant_id: '', error: err.message });
    }
    await sleep(DELAY_MS);
  }
  const file = writeCsv(path.resolve(__dirname, '../output'), `push_lookup_${timestamp()}.csv`, out);
  const count = (k) => out.filter(o => o.result === k).length;
  console.log(`\n✅ Found: ${count('FOUND')} | ❌ Not found: ${count('NOT FOUND')} | ⚠️ Ambiguous: ${count('AMBIGUOUS')}`);
  const byMethod = {};
  for (const o of out.filter(o => o.method)) byMethod[o.method] = (byMethod[o.method] || 0) + 1;
  console.log('   Found by:', JSON.stringify(byMethod));
  console.log(`   File: ${file}`);
  clearTokenTimers();
}

main().then(() => process.exit(0)).catch(err => {
  console.error('❌ Check failed:', err.message);
  process.exit(1);
});

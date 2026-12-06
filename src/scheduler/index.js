// src/scheduler/index.js
// ─────────────────────────────────────────────────────────────
// PHASE 1 REWRITE — fixes:
//
//  FIX 1: findStoreConfig() replaced with explicit SCRAPER_CONFIG array.
//         No fuzzy .includes() matching. Each entry maps an exact
//         InternalProducts.Category name → store name → slug in urls.js.
//         Wrong store bug eliminated entirely.
//
//  FIX 2: NextScrapDueAt is only updated when result.saved > 0.
//         A 0-product scrape no longer locks out a category for 7 days.
//
//  FIX 3: runCleanupMapper() validates COSMOS_CONNECTION_STRING before
//         touching CosmosClient. Missing env var no longer crashes the
//         entire scheduler run.
//
//  FIX 4: Removed noisy "no store config found" log for every one of
//         the 179 Shopify-only categories that have no scraper.
//         Scheduler only logs categories it actually processes.
//
// ─────────────────────────────────────────────────────────────
// PHASE 2 REWRITE — DB-driven category mapping:
//
//  The hardcoded SCRAPER_CONFIG array below is now DEAD CODE, kept only
//  as a commented-out historical reference. Live config is loaded fresh
//  on every run from the CategoryMappings SQL table via
//  loadScraperConfigFromDB(pool). Business owners manage this mapping
//  through Settings → Category Mapping in the frontend — no code
//  changes needed to add a new store/category mapping.
//
//  MANY-TO-MANY: one {storeName, slug} can map to multiple
//  InternalCategory rows (e.g. primeabgb/cpu-cooler → "CPU Cooler" AND
//  "CPU Air Cooler" AND "CPU Liquid Cooler"). The scraper still only
//  scrapes that store/slug page ONCE per run — entries are grouped by
//  {storeName, slug} before scraping, and the single scrape result is
//  then stamped (LastScrapedAt/NextScrapDueAt) for every internal
//  category that mapping points to.
// ─────────────────────────────────────────────────────────────

require('dotenv').config();


//
const { v4: uuidv4 } = require('uuid');
const { createLimiter, getGlobalScrapeLimiter } = require('../scraper/concurrency');const { createMutex }   = require('../scraper/mutex'); // ← add this
const {
  loadInternalSkuSets,
  computeStatsForBatch,
  collectMatchedSkuRows,
  saveRunStats,
  saveSkuMatchRows,
} = require('../services/scrapeStatsService');
//



const fs   = require('fs');
const { log: blobLog } = require('../../blobLogger');
const sql  = require('mssql');
const { AzureCliCredential, ManagedIdentityCredential } = require('@azure/identity');
const { CosmosClient }         = require('@azure/cosmos');

const { STORES }               = require('../urls');
const { scrapeCategory }       = require('../scraper/index');
const { upsertManyFromCosmos } = require('../services/competitorPriceService');
// File names are case-sensitive on the Linux Function host: match them exactly.
const { getPaths }             = require('../scraper/Filehelpers');
const scrapeControl            = require('./scrapeControl');

// ─────────────────────────────────────────────────────────────
// SCRAPER_CONFIG — DEAD CODE, kept ONLY as historical reference.
// This array is NOT used anywhere in the live code below. The real,
// live config is loaded on every run from the CategoryMappings SQL
// table via loadScraperConfigFromDB(pool). To change what gets
// scraped, use Settings → Category Mapping in the app — do not edit
// this array, it has no effect.
// ─────────────────────────────────────────────────────────────
/*
const SCRAPER_CONFIG_REFERENCE_ONLY = [

  // ── Processor ───────────────────────────────────────────────
  // DB: "Processor" | Scraped from all 5 stores
  { categoryName: 'Processor', storeName: 'primeabgb',   slug: 'cpu-processor'  },
  { categoryName: 'Processor', storeName: 'mdcomputers', slug: 'cpu-processor'  },
  { categoryName: 'Processor', storeName: 'vedant',      slug: 'cpu-processor'  },
  { categoryName: 'Processor', storeName: 'vishal',      slug: 'cpu-processor'  },
  { categoryName: 'Processor', storeName: 'pcstudio',    slug: 'cpu-processor'  },

  // ── RAM ─────────────────────────────────────────────────────
  // DB: "RAM" | Scraped from 5 stores
  { categoryName: 'RAM', storeName: 'primeabgb',   slug: 'ram-memory' },
  { categoryName: 'RAM', storeName: 'mdcomputers', slug: 'ram-memory' },
  { categoryName: 'RAM', storeName: 'vedant',      slug: 'ram-memory' },
  { categoryName: 'RAM', storeName: 'vishal',      slug: 'ram-memory' },
  { categoryName: 'RAM', storeName: 'pcstudio',    slug: 'ram-memory' },

  // ── Graphics Card ────────────────────────────────────────────
  // DB: "Graphics Card" | Scraped from all 5 stores
  { categoryName: 'Graphics Card', storeName: 'primeabgb',   slug: 'graphic-cards'  },
  { categoryName: 'Graphics Card', storeName: 'mdcomputers', slug: 'graphic-cards'  },
  { categoryName: 'Graphics Card', storeName: 'vedant',      slug: 'graphic-cards'  },
  { categoryName: 'Graphics Card', storeName: 'vishal',      slug: 'graphic-cards'  },
  { categoryName: 'Graphics Card', storeName: 'pcstudio',    slug: 'graphics-card'  },

  // ── Motherboard ──────────────────────────────────────────────
  // DB: "Motherboard" | Scraped from all 5 stores
  { categoryName: 'Motherboard', storeName: 'primeabgb',   slug: 'motherboards' },
  { categoryName: 'Motherboard', storeName: 'mdcomputers', slug: 'motherboards' },
  { categoryName: 'Motherboard', storeName: 'vedant',      slug: 'motherboards' },
  { categoryName: 'Motherboard', storeName: 'vishal',      slug: 'motherboards' },
  { categoryName: 'Motherboard', storeName: 'pcstudio',    slug: 'motherboard'  },

  // ── Monitor ──────────────────────────────────────────────────
  // DB: "Monitor" | Scraped from 4 stores (vedant has no monitor category)
  { categoryName: 'Monitor', storeName: 'primeabgb',   slug: 'monitors' },
  { categoryName: 'Monitor', storeName: 'mdcomputers', slug: 'monitors' },
  { categoryName: 'Monitor', storeName: 'vishal',      slug: 'monitors' },
  { categoryName: 'Monitor', storeName: 'pcstudio',    slug: 'monitors' },

  // ── SSD ──────────────────────────────────────────────────────
  { categoryName: 'SSD', storeName: 'primeabgb',   slug: 'ssd'       },
  { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-sata'  },
  { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-gen3'  },
  { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-gen4'  },
  { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-gen5'  },
  { categoryName: 'SSD', storeName: 'vedant',      slug: 'ssd'       },
  { categoryName: 'SSD', storeName: 'vishal',      slug: 'ssd'       },
  { categoryName: 'SSD', storeName: 'pcstudio',    slug: 'storage'   },

  // ── External SSD ─────────────────────────────────────────────
  { categoryName: 'External SSD', storeName: 'mdcomputers', slug: 'external-ssd' },

  // ── HDD ──────────────────────────────────────────────────────
  { categoryName: 'HDD', storeName: 'primeabgb',   slug: 'hdd'          },
  { categoryName: 'HDD', storeName: 'mdcomputers', slug: 'internal-hdd' },
  { categoryName: 'HDD', storeName: 'vedant',      slug: 'hdd'          },
  { categoryName: 'HDD', storeName: 'vishal',      slug: 'hdd'          },

  // ── External Hard Drive ──────────────────────────────────────
  { categoryName: 'External Hard Drive', storeName: 'mdcomputers', slug: 'external-hdd' },

  // ── Cabinet ──────────────────────────────────────────────────
  { categoryName: 'Cabinet', storeName: 'primeabgb',   slug: 'pc-case-cabinets' },
  { categoryName: 'Cabinet', storeName: 'mdcomputers', slug: 'cabinet'          },
  { categoryName: 'Cabinet', storeName: 'vedant',      slug: 'cabinet'          },
  { categoryName: 'Cabinet', storeName: 'vishal',      slug: 'cabinet'          },
  { categoryName: 'Cabinet', storeName: 'pcstudio',    slug: 'cabinets'         },

  // ── Power Supply ─────────────────────────────────────────────
  { categoryName: 'Power Supply', storeName: 'primeabgb',   slug: 'smps'          },
  { categoryName: 'Power Supply', storeName: 'vedant',      slug: 'power-supply'  },
  { categoryName: 'Power Supply', storeName: 'vishal',      slug: 'power-supply'  },
  { categoryName: 'Power Supply', storeName: 'pcstudio',    slug: 'power-supply'  },

  // ── CPU Cooler ───────────────────────────────────────────────
  { categoryName: 'CPU Cooler', storeName: 'primeabgb',   slug: 'cpu-cooler' },
  { categoryName: 'CPU Cooler', storeName: 'vedant',      slug: 'cpu-cooler' },
  { categoryName: 'CPU Cooler', storeName: 'pcstudio',    slug: 'cpu-cooler' },

  // ── NAS ──────────────────────────────────────────────────────
  { categoryName: 'NAS', storeName: 'primeabgb', slug: 'nas' },

  // ── Rackmount NAS ─────────────────────────────────────────────
  { categoryName: 'Rackmount NAS', storeName: 'primeabgb', slug: 'nas' },

  // ── Headset ──────────────────────────────────────────────────
  { categoryName: 'Headset', storeName: 'primeabgb', slug: 'gaming-headset' },

  // ── Thermal Paste ────────────────────────────────────────────
  { categoryName: 'Thermal Paste', storeName: 'vedant', slug: 'thermal-paste' },

  // ── Case Fan ─────────────────────────────────────────────────
  { categoryName: 'Case Fan', storeName: 'vedant', slug: 'case-fan' },

  // ── Laptop Cooler ────────────────────────────────────────────
  { categoryName: 'Laptop Cooler', storeName: 'vedant', slug: 'laptop-cooler' },

  // ── Pendrive ─────────────────────────────────────────────────
  { categoryName: 'Pendrive', storeName: 'mdcomputers', slug: 'pen-drives' },

];
*/

// ── Load live scraper config from CategoryMappings table ──────
// Returns the same shape the old SCRAPER_CONFIG array had:
//   [{ categoryName, storeName, slug }]
// Many-to-many is fine here — if one StoreName+StoreSlug maps to
// multiple InternalCategory rows, each becomes its own entry in the
// returned array. De-duplication for "scrape once, count for all" is
// handled separately, at scrape time, by grouping on storeName+slug.
async function loadScraperConfigFromDB(pool) {
  const result = await pool.request().query(`
    SELECT InternalCategory AS categoryName,
           StoreName        AS storeName,
           StoreSlug        AS slug
    FROM CategoryMappings
    ORDER BY InternalCategory, StoreName, StoreSlug
  `);
  return result.recordset;
}

// ─────────────────────────────────────────────────────────────

const DEFAULT_FREQ_DAYS = 7;

function isDue(nextScrapDueAt) {
  if (!nextScrapDueAt) return true;
  return new Date() >= new Date(nextScrapDueAt);
}

// ── SQL connection ────────────────────────────────────────────
async function getSqlPool() {
  const credential = process.env.AZURE_ENV === 'production'
    ? new ManagedIdentityCredential({ clientId: process.env.db_userclientid })
    : new AzureCliCredential();

  const tokenResponse = await credential.getToken(
    'https://database.windows.net/.default'
  );

  return await sql.connect({
    server  : process.env.db_serverendpoint,
    database: 'db_tpstechautomata',
    authentication: {
      type   : 'azure-active-directory-access-token',
      options: { token: tokenResponse.token },
    },
    options: {
      encrypt              : true,
      trustServerCertificate: false,
      requestTimeout       : 60_000,
    },
  });
}

// ── FIX: AAD access tokens expire after ~60-90 min. Long manual
// scraper runs (many categories, or one big one like 1338 products)
// regularly outlive that window, so a `pool` grabbed once at the
// start of the job goes stale before the diagnostics/stats writes
// at the end — surfacing as "Connection is closed".
//
// getHealthySqlPool() re-authenticates with a fresh AAD token
// whenever the current pool looks dead, and is safe to call as
// often as needed (cheap no-op when the pool is still alive).
// Callers should always reassign: pool = await getHealthySqlPool(pool);
async function getHealthySqlPool(existingPool) {
  if (existingPool && existingPool.connected) {
    return existingPool;
  }
  if (existingPool) {
    try { await existingPool.close(); } catch (_) { /* already dead, ignore */ }
  }
  return await getSqlPool();
}

// ── Runs a SQL operation with one automatic reconnect-and-retry
// if it fails with a stale/closed connection. Returns the (possibly
// new) pool alongside the result so the caller can keep using it.
async function withSqlRetry(pool, fn, { log = console.log, label = 'SQL operation' } = {}) {
  try {
    const result = await fn(pool);
    return { pool, result };
  } catch (err) {
    const isConnIssue = /closed|connection|ECONNRESET|ETIMEOUT|ESOCKET/i.test(err.message || '');
    if (!isConnIssue) throw err;

    log(`⚠️  ${label} failed (${err.message}) — reconnecting and retrying once...`);
    pool = await getHealthySqlPool(null); // force a brand-new pool + fresh token
    const result = await fn(pool);
    log(`✅ ${label} succeeded after reconnect`);
    return { pool, result };
  }
}

// ── Load schedule only for categories we actually scrape ──────
// Only queries for categories present in the live scraperConfig
// (loaded from CategoryMappings). Ignores all Shopify-only
// categories that have no store mapping entirely.
async function loadScrapingSchedule(pool, scraperConfig) {
  if (scraperConfig.length === 0) return [];

  // De-dupe category names before building params — many-to-many
  // mappings can repeat the same categoryName across multiple
  // store/slug rows, and we only need one SQL param per unique name.
  const uniqueCategoryNames = [...new Set(scraperConfig.map(c => c.categoryName))];

  const request    = pool.request();
  const paramNames = uniqueCategoryNames.map((catName, i) => {
    request.input(`cat${i}`, sql.NVarChar(200), catName);
    return `@cat${i}`;
  });

  const result = await request.query(`
    SELECT
      ip.Category,
      MAX(ip.NextScrapDueAt)                           AS NextScrapDueAt,
      MAX(ip.LastScrapedAt)                            AS LastScrapedAt,
      MAX(cs.ScrapFreqDays)                            AS ScrapFreqDays,
      CAST(MAX(CAST(cs.IsScrapEnabled AS INT)) AS BIT) AS IsScrapEnabled
    FROM InternalProducts ip
    LEFT JOIN CategorySettings cs ON cs.CategoryName = ip.Category
    WHERE ip.Category IN (${paramNames.join(',')})
    GROUP BY ip.Category
    ORDER BY ip.Category
  `);

  return result.recordset;
}

// ── Update timestamps — only called when saved > 0 ────────────
async function updateScrapedTimestamps(pool, categoryName, frequencyDays) {
  const now     = new Date();
  const nextDue = new Date(now);
  nextDue.setDate(nextDue.getDate() + frequencyDays);

  await pool.request()
    .input('Category',       sql.NVarChar(200), categoryName)
    .input('LastScrapedAt',  sql.NVarChar(50),  now.toISOString())
    .input('NextScrapDueAt', sql.NVarChar(50),  nextDue.toISOString())
    .query(`
      UPDATE InternalProducts
      SET LastScrapedAt  = @LastScrapedAt,
          NextScrapDueAt = @NextScrapDueAt
      WHERE Category = @Category
    `);
}

// ── Resolve store + category objects from urls.js ─────────────
// Clean lookup — exact match only, no fuzzy logic.
function resolveStoreConfig(storeName, slug) {
  const store = STORES.find(s => s.name === storeName);
  if (!store) return null;
  const category = store.categories.find(c => c.slug === slug);
  if (!category) return null;
  return { store, category };
}

// ── Clear stale cache files ───────────────────────────────────
function clearCategoryCache(storeName, categorySlug) {
  const paths = getPaths(storeName, categorySlug);
  const filesToDelete = [
    paths.visitedCache,
    paths.urlsCache,
    paths.fullOutput,
    paths.priceOutput,
  ];
  for (const filePath of filesToDelete) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  }
}

// ── Push scraped products to Cosmos ──────────────────────────
async function pushScrapedDataToCosmos(products, label, log, meta = {}) {
  if (!products || products.length === 0) {
    log(`⚠️  No products to push for ${label}`);
    return { pushed: 0, failed: 0 };
  }

  // FIX 3: Guard before touching CosmosClient
  if (!process.env.COSMOS_CONNECTION_STRING) {
    log(`❌ COSMOS_CONNECTION_STRING missing — skipping Cosmos push`);
    log(`   Go to Azure Portal → App Service → Configuration → Application settings`);
    return { pushed: 0, failed: products.length };
  }

  let client;
  try {
    client = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
  } catch (err) {
    log(`❌ CosmosClient init failed: ${err.message}`);
    log(`   Check COSMOS_CONNECTION_STRING value in Azure App Settings`);
    return { pushed: 0, failed: products.length };
  }

  const container = client.database('ScraperDB').container('scrap_results');

  let pushed = 0;
  let failed = 0;

  log(`☁️  Pushing ${products.length} products to Cosmos (${label})...`);

  for (const product of products) {
    try {
      product.id = Buffer.from(product.url).toString('base64').substring(0, 255);
      // Carry the store page slug into Cosmos so cleanup_mapper can store it in
      // CompetitorPrices.StoreSlug and Insights can resolve the internal category
      // via CategoryMappings (StoreName + StoreSlug -> InternalCategory).
      if (meta.storeSlug) product.storeSlug = meta.storeSlug;
      await container.items.upsert(product);
      pushed++;
    } catch (err) {
      log(`❌ Cosmos upsert failed: ${product.url} — ${err.message}`);
      failed++;
    }
  }

  log(`✅ Cosmos: pushed ${pushed} | failed ${failed}`);
  return { pushed, failed };
}

// ── Refresh Insights alerts once new competitor data is in SQL ─
// Without this the alerts only caught up when somebody reopened the page.
async function refreshInsightsAfterScrape(log) {
  try {
    const { recomputeInsights } = require('../services/Insightsservice');
    const pool = await getSqlPool();
    await recomputeInsights(pool);
    log('🔔 Insights alerts refreshed from the latest scrape');
    blobLog('INFO', 'scheduler/index.js', 'refreshInsightsAfterScrape', 'Insights alerts refreshed after scrape');
  } catch (err) {
    log(`⚠️  Insights refresh failed (alerts will refresh on next page load): ${err.message}`);
    blobLog('ERROR', 'scheduler/index.js', 'refreshInsightsAfterScrape', `Insights refresh failed: ${err.message}`);
  }
}

// ── Cosmos → SQL cleanup mapper ───────────────────────────────
async function runCleanupMapper(log) {
  if (!process.env.COSMOS_CONNECTION_STRING) {
    log(`❌ COSMOS_CONNECTION_STRING missing — skipping cleanup mapper`);
    return;
  }

  let client;
  try {
    client = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
  } catch (err) {
    log(`❌ CosmosClient init failed: ${err.message}`);
    log(`   Cleanup mapper skipped — CompetitorPrices not updated this run`);
    return;
  }

  // These lines also go to the blob log (the job log is in memory only), so a
  // slow or failed Cosmos → SQL step can be seen after the fact.
  const t0 = Date.now();
  blobLog('INFO', 'scheduler/index.js', 'runCleanupMapper', 'Cosmos → SQL started');
  const container = client.database('ScraperDB').container('scrap_results');
  const { resources } = await container.items.query('SELECT * FROM c').fetchAll();

  log(`📦 Cosmos → SQL: ${resources.length} documents`);
  blobLog('INFO', 'scheduler/index.js', 'runCleanupMapper', `Read ${resources.length} Cosmos documents in ${Math.round((Date.now() - t0) / 1000)}s`);
  const stats = await upsertManyFromCosmos(resources);
  log(`✅ Inserted: ${stats.inserted} | Updated: ${stats.updated} | Failed: ${stats.failed}`);
  blobLog('INFO', 'scheduler/index.js', 'runCleanupMapper',
    `Cosmos → SQL done in ${Math.round((Date.now() - t0) / 1000)}s — inserted ${stats.inserted}, updated ${stats.updated}, failed ${stats.failed}`);
}

// ── Group config entries by storeName+slug ─────────────────────
// Many-to-many support: if the same {storeName, slug} maps to
// multiple internal categories, we only want to scrape that store
// page ONCE. This groups entries so the caller can scrape one job
// per unique store/slug pair, then stamp timestamps for every
// categoryName in that group afterwards.
//
// Returns: [{ storeName, slug, categoryNames: string[] }]
function groupByStoreSlug(entries) {
  const map = new Map();
  for (const entry of entries) {
    const key = `${entry.storeName}::${entry.slug}`;
    if (!map.has(key)) {
      map.set(key, { storeName: entry.storeName, slug: entry.slug, categoryNames: [] });
    }
    map.get(key).categoryNames.push(entry.categoryName);
  }
  return [...map.values()];
}

// ── Per-group watchdog ────────────────────────────────────────
// One store page that never settles (a hung request, a stuck promise) used to
// keep the WHOLE run "running" forever: Promise.all waited for it, so
// diagnostics were never saved and the cleanup mapper never ran. After the
// limit the group is marked failed and the run carries on without it.
// Default 240 min (a slow 137-product page legitimately took ~133 min);
// override with SCRAPE_GROUP_TIMEOUT_MIN.
function withGroupWatchdog(group, log, work, onTimeout) {
  const ms = (Number(process.env.SCRAPE_GROUP_TIMEOUT_MIN) || 240) * 60_000;
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      log(`⏱️  ${group.storeName}/${group.slug} did not finish within ${ms / 60000} min — giving up on it so the run can finish (its categories are NOT locked, safe to retry)`);
      try { onTimeout && onTimeout(); } catch (_) {}
      resolve();
    }, ms);
  });
  return Promise.race([work(), timeout]).finally(() => clearTimeout(timer));
}

// ─────────────────────────────────────────────────────────────
// MAIN SCHEDULER
// ─────────────────────────────────────────────────────────────
// async function runScheduler(options = {}) {
//   const log         = options.log         || ((msg) => console.log(msg));
//   const isCancelled = options.isCancelled || (() => false);

//   const startTime = Date.now();
//   log('⏰ Scheduler starting...');

//   let pool;

//   try {
//     pool = await getSqlPool();
//     log('🔌 Connected to SQL');

//     // Load live scraper config from CategoryMappings (DB-driven)
//     const scraperConfig = await loadScraperConfigFromDB(pool);
//     log(`📋 Loaded ${scraperConfig.length} mapping rows from CategoryMappings`);

//     if (scraperConfig.length === 0) {
//       log('⚠️  No category mappings found in DB — nothing to scrape.');
//       log('   Go to Settings → Category Mapping and link store categories to internal categories first.');
//       return;
//     }

//     // Load schedule only for categories present in the live config
//     const scheduleRows = await loadScrapingSchedule(pool, scraperConfig);

//     // Build map: categoryName → schedule row
//     const scheduleMap = new Map(scheduleRows.map(r => [r.Category, r]));

//     // Determine due / skipped / paused
//     const due     = [];
//     const skipped = [];
//     const paused  = [];

//     for (const config of scraperConfig) {
//       const schedule   = scheduleMap.get(config.categoryName);
//       const isEnabled  = schedule ? (schedule.IsScrapEnabled !== false && schedule.IsScrapEnabled !== 0) : true;
//       const freqDays   = schedule?.ScrapFreqDays ?? DEFAULT_FREQ_DAYS;
//       const nextDue    = schedule?.NextScrapDueAt ?? null;

//       if (!isEnabled) {
//         paused.push({ ...config, freqDays });
//         continue;
//       }

//       if (isDue(nextDue)) {
//         due.push({ ...config, freqDays, nextDue });
//       } else {
//         skipped.push({ ...config, freqDays, nextDue });
//       }
//     }

//     log(`✅ Due for scraping  : ${due.length} category mappings`);
//     log(`⏭️  Not due yet       : ${skipped.length} category mappings`);

//     if (paused.length > 0) {
//       log(`⏸️  Paused (Settings) : ${paused.length} category mappings`);
//       paused.forEach(r => log(`   → ${r.categoryName}`));
//     }

//     skipped.forEach(r =>
//       log(`⏭️  Skipping ${r.categoryName} — next due: ${r.nextDue}`)
//     );

//     if (due.length === 0) {
//       log('ℹ️  Nothing to scrape — all categories are up to date.');
//       return;
//     }

//     // ── Group by storeName+slug so each store page is scraped
//     // exactly once, even if it maps to several internal categories ──
//     const dueGroups = groupByStoreSlug(due);
//     log(`\n🚀 Starting scrapes for ${dueGroups.length} unique store pages (covering ${due.length} category mappings)...`);

//     let totalScraped   = 0;
//     let totalFailed    = 0;
//     let totalPushed    = 0;
//     let categoriesDone = 0;

//     for (const group of dueGroups) {
//       // Check cancel between groups — never mid-scrape
//       if (isCancelled()) {
//         log(`🛑 Cancellation requested — stopping after ${categoriesDone} category mappings.`);
//         log(`   Remaining categories will be retried on next run.`);
//         break;
//       }

//       // Resolve store + category objects from urls.js
//       const resolved = resolveStoreConfig(group.storeName, group.slug);

//       if (!resolved) {
//         log(`⚠️  Config error: storeName="${group.storeName}" slug="${group.slug}" not found in urls.js`);
//         log(`   Check the Category Mapping for: ${group.categoryNames.join(', ')}`);
//         continue;
//       }

//       const { store, category } = resolved;

//       // Use the freqDays from the first mapped category in this group
//       // (they typically share the same frequency; if they differ,
//       // the first one found wins — this matches prior single-category
//       // behaviour closely enough for now).
//       const freqDays = due.find(d => d.storeName === group.storeName && d.slug === group.slug)?.freqDays ?? DEFAULT_FREQ_DAYS;

//       log(`━━━ ${store.name}/${category.slug} → maps to: ${group.categoryNames.join(', ')} (every ${freqDays}d) ━━━`);

//       log(`   🗑️  Clearing stale cache...`);
//       clearCategoryCache(store.name, category.slug);

//       try {
//         log(`   🌐 Scraping ${store.name}/${category.slug}...`);
//         const result = await scrapeCategory(store, category);

//         log(`   📦 Scraped: ${result.saved} products | Failed: ${result.failed}`);

//         if (result.saved === 0) {
//           // FIX 2: Do NOT update NextScrapDueAt on zero results.
//           // Category stays due so it retries next run.
//           log(`   ⚠️  0 products scraped — NextScrapDueAt NOT updated (will retry next run)`);
//           totalFailed++;
//           continue;
//         }

//         totalScraped += result.saved;

//         // Push to Cosmos immediately after each scrape (crash-safe)
//         if (result.products?.length > 0) {
//           const { pushed } = await pushScrapedDataToCosmos(
//             result.products,
//             `${store.name}/${category.slug}`,
//             log
//           );
//           totalPushed += pushed;
//         }

//         // FIX 2: Only stamp timestamps when we actually got products.
//         // Stamp for EVERY internal category this store/slug maps to —
//         // this is the "scrape once, count for all" many-to-many behaviour.
//         for (const categoryName of group.categoryNames) {
//           await updateScrapedTimestamps(pool, categoryName, freqDays);
//         }
//         log(`   ⏰ Next scrape in ${freqDays} days — stamped for: ${group.categoryNames.join(', ')}`);
//         categoriesDone += group.categoryNames.length;

//       } catch (err) {
//         log(`   ❌ Scrape failed for ${store.name}/${category.slug}: ${err.message}`);
//         totalFailed++;
//         // No timestamp update on exception — these categories retry next run
//       }
//     }

//     // Run cleanup mapper once at the end
//     if (categoriesDone > 0) {
//       log('\n📤 Running cleanup mapper (Cosmos → SQL CompetitorPrices)...');
//       await runCleanupMapper(log);
//     } else {
//       log('\n⚠️  No categories completed — skipping cleanup mapper');
//     }

//     const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
//     log(`\n🎉 Scheduler finished in ${totalSec}s`);
//     log(`   Category mappings done : ${categoriesDone}`);
//     log(`   Products scraped       : ${totalScraped}`);
//     log(`   Cosmos pushed          : ${totalPushed}`);
//     log(`   Failed/skipped         : ${totalFailed}`);

//   } catch (err) {
//     log(`❌ Scheduler fatal error: ${err.message}`);
//     throw err;
//   } finally {
//     if (pool) await pool.close();
//   }
// }

// ─────────────────────────────────────────────────────────────
// runScheduler — AUTOMATED scraping (Function App timer, hourly).
//
//  1. Global switch AUTO_SCRAPE_ENABLED off → return in ~1s (no Bright Data, no Cosmos).
//  2. Take the SCRAPER_LOCK lease (skips if a manual or other scheduled run holds it).
//  3. Scrape only categories whose own switch (IsScrapEnabled) is on AND that are due
//     (CategorySettings.NextScrapDueAt). Categories without a CategorySettings row are skipped.
//  4. Time budget (SCHEDULER_TIME_BUDGET_MIN, default 40): after it, no new products are
//     started; unfinished categories stay due and continue on the next hourly run.
//  5. Each category: enough products → next due = now + frequency; too few (blocked /
//     parser broken) → retry after SCRAPE_RETRY_HOURS instead of every hour.
//  6. Writes ScrapeRunStats / ScrapeRunSkuMatches like a manual run (Scrape Stats page).
//
// Returns a summary object (status: 'disabled' | 'locked' | 'nothing-due' | 'done' | 'cancelled').
// ─────────────────────────────────────────────────────────────
async function runScheduler(options = {}) {
  const log         = options.log || ((msg) => console.log(msg));
  const externalCancel = options.isCancelled || (() => false);
  const cfg         = scrapeControl.getSchedulerConfig();
  const runId       = options.runId || uuidv4();
  const runStartedAt = new Date();
  const startTime   = Date.now();
  const deadline    = startTime + cfg.timeBudgetMin * 60_000;
  let budgetHit = false;
  let switchedOff = false;   // set when someone turns the global switch OFF mid-run
  const isCancelled = () => {
    if (externalCancel() || switchedOff) return true;
    if (Date.now() >= deadline) {
      if (!budgetHit) {
        budgetHit = true;
        log(`⏱️  Time budget of ${cfg.timeBudgetMin} min reached — finishing up; the rest continues next run`);
      }
      return true;
    }
    return false;
  };
  const elog = (level, msg) => blobLog(level, 'scheduler/index.js', 'runScheduler', msg);

  let pool;
  let lock = null;
  let switchPoll = null;
  const summary = {
    status: 'done', runId, groups: 0, categoriesScraped: 0, categoriesRetry: 0,
    categoriesUnfinished: 0, productsScraped: 0, cosmosPushed: 0, paused: 0, notDue: 0, deferred: 0,
  };

  try {
    pool = await getSqlPool();

    // 1. Global switch
    if (!(await scrapeControl.isAutoScrapeEnabled(pool))) {
      log('⏸️  Automated scraping is OFF (Settings → Scraping Config). Nothing to do.');
      return { ...summary, status: 'disabled' };
    }

    // 2. Lock
    lock = await scrapeControl.acquireScrapeLock(pool, { kind: 'sched', runId, minutes: cfg.lockLeaseMin });
    if (!lock.acquired) {
      const h = lock.heldBy;
      log(`🔒 Another scraper run holds the lock (${h?.owner || 'unknown'} until ${h?.expiresAt?.toISOString?.() || '?'}) — skipping this run`);
      elog('WARN', `Skipped: lock held by ${h?.owner || 'unknown'}`);
      lock = null;
      return { ...summary, status: 'locked' };
    }

    // Re-read the global switch every 2 min: turning it OFF stops new products.
    switchPoll = setInterval(async () => {
      try {
        pool = await getHealthySqlPool(pool);
        if (!(await scrapeControl.isAutoScrapeEnabled(pool)) && !switchedOff) {
          switchedOff = true;
          log('⏸️  Automated scraping was switched OFF — stopping after the products in flight');
          elog('INFO', 'Global switch turned OFF mid-run — stopping');
        }
      } catch (_) { /* transient: try again next tick */ }
    }, 120_000);
    if (switchPoll.unref) switchPoll.unref();

    // 3. Plan
    const mappings = await loadScraperConfigFromDB(pool);
    const settingsRows = await scrapeControl.loadCategoryScheduleRows(pool);
    const fullPlan = scrapeControl.planScheduledRun(mappings, settingsRows, new Date());
    const plan = scrapeControl.limitPlan(fullPlan, cfg.maxStorePagesPerRun);
    summary.paused = plan.paused.length;
    summary.notDue = plan.notDue.length;
    summary.groups = plan.groups.length;
    summary.deferred = plan.deferred.length;
    if (plan.deferred.length) {
      log(`🧮 Limit: ${cfg.maxStorePagesPerRun} store pages per run — ${plan.deferred.length} due categories wait for the next run(s)`);
      elog('INFO', `Per-run limit ${cfg.maxStorePagesPerRun}: deferred ${plan.deferred.length} categories (${plan.deferred.slice(0, 20).join(', ')}${plan.deferred.length > 20 ? ', …' : ''})`);
    }

    log(`📋 Categories — due: ${fullPlan.dueCategories.size} (this run: ${plan.dueCategories.size}) | not due: ${plan.notDue.length} | switched off: ${plan.paused.length}` +
        (plan.noSettings.length ? ` | no settings row (skipped): ${plan.noSettings.length}` : '') +
        (plan.noProducts.length ? ` | no products (skipped): ${plan.noProducts.length}` : ''));
    if (plan.noSettings.length) elog('WARN', `Mapped categories without CategorySettings row (skipped): ${plan.noSettings.join(', ')}`);
    if (plan.noProducts.length) elog('WARN', `Mapped categories without InternalProducts rows (skipped, nowhere to store scrape dates): ${plan.noProducts.join(', ')}`);

    if (plan.groups.length === 0) {
      log('ℹ️  Nothing due.');
      return { ...summary, status: 'nothing-due' };
    }

    log(`🚀 Scraping ${plan.groups.length} store pages for: ${[...plan.dueCategories.keys()].join(', ')}`);
    elog('INFO', `Run ${runId}: ${plan.groups.length} store pages, categories: ${[...plan.dueCategories.keys()].join(', ')}`);

    const SCRAPE_CONCURRENCY = Number(process.env.SCRAPE_CONCURRENCY) || 8;
    const limit = getGlobalScrapeLimiter(SCRAPE_CONCURRENCY);

    // Scrape stats are optional — a failure here must not stop the run.
    let skuSets = null;
    try { skuSets = await loadInternalSkuSets(pool); }
    catch (err) { log(`⚠️  Could not load SKU sets for stats: ${err.message}`); }

    const groupResults = [];
    const statsRows = [];
    const skuMatchRows = [];

    await Promise.all(plan.groups.map((group) => {
      const gr = { categoryNames: group.categoryNames, saved: 0, failed: 0, completed: false };
      groupResults.push(gr);
      const label = `${group.storeName}/${group.slug}`;

      return withGroupWatchdog(group, log, async () => {
        if (isCancelled()) return;

        const resolved = resolveStoreConfig(group.storeName, group.slug);
        if (!resolved) {
          log(`⚠️  ${label} not found in urls.js (categories: ${group.categoryNames.join(', ')})`);
          gr.completed = true; // config error: count as a failed attempt, not "unfinished"
          statsRows.push({ runId, runStartedAt, startedBy: 'scheduler', storeName: group.storeName, storeSlug: group.slug,
            categoryNames: group.categoryNames, status: 'error', errorMessage: 'Store/slug not found in urls.js' });
          return;
        }
        const { store, category } = resolved;

        try {
          clearCategoryCache(store.name, category.slug);
          const result = await scrapeCategory(store, category, isCancelled, limit);
          gr.saved = result.saved;
          gr.failed = result.failed;
          gr.completed = !result.cancelled;
          log(`   ${label}: ${result.saved} ok, ${result.failed} failed${result.cancelled ? ' (stopped early)' : ''}`);

          if (skuSets) {
            const stats = computeStatsForBatch(result.products || [], skuSets);
            statsRows.push({ runId, runStartedAt, startedBy: 'scheduler', storeName: store.name, storeSlug: category.slug,
              categoryNames: group.categoryNames, status: 'ok', stats });
            skuMatchRows.push(...collectMatchedSkuRows(result.products || [], skuSets, {
              runId, runStartedAt, storeName: store.name, storeSlug: category.slug, categoryNames: group.categoryNames,
            }));
          }

          if (result.products?.length > 0) {
            const { pushed } = await pushScrapedDataToCosmos(result.products, label, () => {}, { storeSlug: category.slug });
            summary.cosmosPushed += pushed;
          }
          summary.productsScraped += result.saved;
        } catch (err) {
          gr.completed = true;
          log(`   ❌ ${label} failed: ${err.message}`);
          elog('ERROR', `${label} failed: ${err.message}`);
          statsRows.push({ runId, runStartedAt, startedBy: 'scheduler', storeName: store.name, storeSlug: category.slug,
            categoryNames: group.categoryNames, status: 'error', errorMessage: err.message });
        }
      }, () => { gr.timedOut = true; });
    }));

    // 5. Stamp schedules (fresh pool: the AAD token may have expired during a long run)
    pool = await getHealthySqlPool(pool);
    const outcomes = scrapeControl.decideCategoryOutcomes(
      groupResults.map(g => ({ ...g, completed: g.completed && !g.timedOut })), plan.dueCategories, cfg, new Date());
    for (const [name, o] of outcomes) {
      if (o.outcome === 'unfinished') { summary.categoriesUnfinished++; continue; }
      try {
        ({ pool } = await withSqlRetry(pool, (p) => scrapeControl.stampCategorySchedule(p, name, o),
          { log, label: `stamp ${name}` }));
        if (o.outcome === 'success') summary.categoriesScraped++;
        else {
          summary.categoriesRetry++;
          log(`   ⚠️  ${name}: only ${o.saved}/${o.saved + o.failed} products scraped — retry in ${cfg.retryHours}h`);
          elog('WARN', `${name}: only ${o.saved}/${o.saved + o.failed} products — retry in ${cfg.retryHours}h`);
        }
      } catch (err) {
        log(`   ❌ Could not update schedule for ${name}: ${err.message}`);
        elog('ERROR', `stamp ${name} failed: ${err.message}`);
      }
    }

    // 6. Diagnostics (never fatal)
    try {
      if (statsRows.length) ({ pool } = await withSqlRetry(pool, (p) => saveRunStats(p, statsRows), { log, label: 'saveRunStats' }));
      if (skuMatchRows.length) ({ pool } = await withSqlRetry(pool, (p) => saveSkuMatchRows(p, skuMatchRows), { log, label: 'saveSkuMatchRows' }));
    } catch (err) {
      log(`⚠️  Scrape stats not saved: ${err.message}`);
      elog('WARN', `Scrape stats not saved for run ${runId}: ${err.message}`);
    }

    // 7. Cosmos → CompetitorPrices → Insights (never fatal)
    if (summary.productsScraped > 0) {
      try {
        await runCleanupMapper(log);
        await refreshInsightsAfterScrape(log);
      } catch (err) {
        log(`❌ Cleanup mapper failed: ${err.message}`);
        elog('ERROR', `Cleanup mapper failed: ${err.message}`);
      }
    }

    if (externalCancel() || switchedOff) summary.status = 'cancelled';
    const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
    summary.totalSec = Number(totalSec);
    const line = `Scheduler done in ${totalSec}s — scraped: ${summary.categoriesScraped}, retry later: ${summary.categoriesRetry}, ` +
                 `unfinished: ${summary.categoriesUnfinished}, products: ${summary.productsScraped}, cosmos: ${summary.cosmosPushed}`;
    log(`🎉 ${line}`);
    elog('INFO', line);
    return summary;

  } catch (err) {
    log(`❌ Scheduler fatal error: ${err.message}`);
    elog('ERROR', `Fatal: ${err.stack || err.message}`);
    throw err;
  } finally {
    if (switchPoll) clearInterval(switchPoll);
    if (lock?.acquired) {
      try {
        pool = await getHealthySqlPool(pool);
        await scrapeControl.releaseScrapeLock(pool, lock.value);
      } catch (err) {
        log(`⚠️  Lock release failed (it expires by itself): ${err.message}`);
      }
    }
    if (pool) { try { await pool.close(); } catch (_) {} }
  }
}


// Now async — reads live mappings from CategoryMappings table
// instead of the old hardcoded SCRAPER_CONFIG array.
async function getManualScraperCategories() {
  const pool = await getSqlPool();
  let scraperConfig;
  try {
    scraperConfig = await loadScraperConfigFromDB(pool);
  } finally {
    await pool.close();
  }

  const grouped = new Map();

  for (const entry of scraperConfig) {
    if (!grouped.has(entry.categoryName)) {
      grouped.set(entry.categoryName, {
        categoryName: entry.categoryName,
        stores: [],
      });
    }

    grouped.get(entry.categoryName).stores.push({
      storeName: entry.storeName,
      slug: entry.slug,
    });
  }

  return [...grouped.values()]
    .map(category => ({
      ...category,
      storeCount: new Set(category.stores.map(store => store.storeName)).size,
      jobCount: category.stores.length,
    }))
    .sort((a, b) => a.categoryName.localeCompare(b.categoryName));
}

// A successful manual run also moves the category's next automatic scrape out by
// its frequency — otherwise the scheduler scraped the same category again soon after.
// Dates stay on InternalProducts (no schema change); the frequency comes from CategorySettings.
async function updateManualScrapedAt(pool, categoryName) {
  const f = await pool.request()
    .input('Category', sql.NVarChar(200), categoryName)
    .query(`SELECT ScrapFreqDays FROM CategorySettings WHERE CategoryName = @Category`);
  const freqDays = Number(f.recordset[0]?.ScrapFreqDays) > 0 ? Number(f.recordset[0].ScrapFreqDays) : scrapeControl.DEFAULT_FREQ_DAYS;
  const now = new Date();
  await scrapeControl.stampCategorySchedule(pool, categoryName, {
    lastScrapedAt: now,
    nextDueAt: new Date(now.getTime() + freqDays * 86_400_000),
  });
}




async function runManualScraper(options = {}) {
  const log = options.log || console.log;
  const isCancelled = options.isCancelled || (() => false);

  const runId        = options.runId        || uuidv4();
  const startedBy    = options.startedBy     || null;
  const runStartedAt = options.runStartedAt  || new Date();

  const selectedCategories = [...new Set(
    (options.categoryNames || [])
      .map(category => String(category).trim())
      .filter(Boolean)
  )];

  if (selectedCategories.length === 0) {
    throw new Error('Select at least one category to scrape.');
  }

  let pool;
  let jobsDone = 0;
  let totalScraped = 0;
  let totalPushed = 0;
  let totalFailed = 0;
  const statsRows = [];
  const skuMatchRows = [];
  const succeededCategories = new Set();
  const failedCategories = new Set(); 

  log('Manual scraper starting...');

  try {
    pool = await getSqlPool();
    log('Connected to SQL');

    const scraperConfig = await loadScraperConfigFromDB(pool);

    if (scraperConfig.length === 0) {
      throw new Error('No category mappings found in DB. Map categories in Settings → Category Mapping first.');
    }

    const knownCategories = new Set(scraperConfig.map(entry => entry.categoryName));
    const unknownCategories = selectedCategories.filter(category => !knownCategories.has(category));

    if (unknownCategories.length > 0) {
      throw new Error(`Unknown scraper categories: ${unknownCategories.join(', ')}`);
    }

    const selectedSet   = new Set(selectedCategories);
    const scrapeEntries = scraperConfig.filter(entry => selectedSet.has(entry.categoryName));

    log(`Selected categories: ${selectedCategories.length}`);
    log(`Store/category mapping rows: ${scrapeEntries.length}`);

    const entryGroups = groupByStoreSlug(scrapeEntries);
    log(`Unique store pages to scrape: ${entryGroups.length}`);

    log('Loading internal product SKUs for match diagnostics...');
    const skuSets = await loadInternalSkuSets(pool);
    log(`Internal SKUs known: ${skuSets.allSkuSet.size} | eligible for recommendations: ${skuSets.eligibleSkuSet.size}`);

    // CHANGE: groups now scrape CONCURRENTLY instead of one at a time —
    // same fix already applied to runScheduler(). Actual Bright Data
    // concurrency is capped by the shared `limit` below.
    const SCRAPE_CONCURRENCY = Number(process.env.SCRAPE_CONCURRENCY) || 5;
    const limit = getGlobalScrapeLimiter(SCRAPE_CONCURRENCY);
    log(`Concurrency: ${SCRAPE_CONCURRENCY} parallel Bright Data requests (SCRAPE_CONCURRENCY env var, shared globally)`);

    // CHANGE: pool is a single shared connection reassigned by
    // getHealthySqlPool()/withSqlRetry() (for AAD token refresh). That
    // reassignment is NOT safe if two concurrent groups both try to
    // refresh/write at the same time — this mutex serializes just that
    // section, while the actual scraping above it still runs fully
    // concurrently.
    const sqlMutex = createMutex();

    await Promise.all(entryGroups.map((group) => withGroupWatchdog(group, log, async () => {
      if (isCancelled()) {
        log(`Cancellation requested — skipping ${group.storeName}/${group.slug} (will retry next run)`);
        return;
      }

      const resolved = resolveStoreConfig(group.storeName, group.slug);

      if (!resolved) {
        log(`Config error: ${group.storeName}/${group.slug} not found in urls.js`);
        log(`Affected categories: ${group.categoryNames.join(', ')}`);
        group.categoryNames.forEach(c => failedCategories.add(c));
        totalFailed++;
        statsRows.push({
          runId, runStartedAt, startedBy,
          storeName: group.storeName, storeSlug: group.slug,
          categoryNames: group.categoryNames,
          status: 'error',
          errorMessage: 'Store/slug not found in urls.js',
        });
        return;
      }

      const { store, category } = resolved;

      log(`Starting ${store.name}/${category.slug} -> maps to: ${group.categoryNames.join(', ')}`);

      clearCategoryCache(store.name, category.slug);

      try {
        // CHANGE: pass isCancelled + the shared limit through — previously
        // scrapeCategory was called with no isCancelled at all, so Cancel
        // couldn't actually stop a manual run mid-category.
        const result = await scrapeCategory(store, category, isCancelled, limit);

        log(`Scraped: ${result.saved} products | Failed: ${result.failed}`);

        const stats = computeStatsForBatch(result.products || [], skuSets);
        statsRows.push({
          runId, runStartedAt, startedBy,
          storeName: store.name, storeSlug: category.slug,
          categoryNames: group.categoryNames,
          status: 'ok',
          stats,
        });
        log(`Matched (strict/simple): ${stats.MatchedStrict}/${stats.MatchedSimple} | No SKU: ${stats.NullOrEmptySku} | No internal match: ${stats.SkuNoInternalMatch}`);

        const matchedRows = collectMatchedSkuRows(result.products || [], skuSets, {
          runId, runStartedAt,
          storeName: store.name, storeSlug: category.slug,
          categoryNames: group.categoryNames,
        });
        skuMatchRows.push(...matchedRows);

        if (result.saved === 0) {
          log(`⚠️  0 products scraped for ${group.categoryNames.join(', ')} — likely blocked/throttled by Bright Data, not a real empty category. Scheduler dates not updated, category will NOT be locked.`);
          group.categoryNames.forEach(c => failedCategories.add(c));
          totalFailed++;
          return;
        }

        totalScraped += result.saved;

        if (result.products?.length > 0) {
          const { pushed } = await pushScrapedDataToCosmos(
            result.products,
            `${store.name}/${category.slug}`,
            log,
            { storeSlug: category.slug }
          );
          totalPushed += pushed;
        }

        // Serialized: pool health-check + write, one group at a time.
        await sqlMutex(async () => {
          pool = await getHealthySqlPool(pool);
          for (const categoryName of group.categoryNames) {
            ({ pool } = await withSqlRetry(
              pool,
              (p) => updateManualScrapedAt(p, categoryName),
              { log, label: `updateManualScrapedAt(${categoryName})` }
            ));
          }
        });
        log(`LastScrapedAt updated for: ${group.categoryNames.join(', ')}`);

        group.categoryNames.forEach(c => succeededCategories.add(c));
        jobsDone += group.categoryNames.length;
      } catch (err) {
        log(`Failed ${store.name}/${category.slug}: ${err.message}`);
        group.categoryNames.forEach(c => failedCategories.add(c));
        totalFailed++;
        statsRows.push({
          runId, runStartedAt, startedBy,
          storeName: store.name, storeSlug: category.slug,
          categoryNames: group.categoryNames,
          status: 'error',
          errorMessage: err.message,
        });
      }
    }, () => {
      group.categoryNames.forEach(c => failedCategories.add(c));
      totalFailed++;
      statsRows.push({
        runId, runStartedAt, startedBy,
        storeName: group.storeName, storeSlug: group.slug,
        categoryNames: group.categoryNames,
        status: 'error',
        errorMessage: 'Timed out — group did not finish (see SCRAPE_GROUP_TIMEOUT_MIN)',
      });
    })));

    let diagnosticsSaved = false;
    if (statsRows.length > 0) {
      log('Saving scrape diagnostics...');
      try {
        pool = await getHealthySqlPool(pool);
        ({ pool } = await withSqlRetry(
          pool,
          (p) => saveRunStats(p, statsRows),
          { log, label: 'saveRunStats' }
        ));
        log(`Saved diagnostics for ${statsRows.length} store/category batches (RunId=${runId})`);
        diagnosticsSaved = true;
      } catch (err) {
        log(`❌ Diagnostics save failed even after reconnect: ${err.message}`);
        log(`⚠️  Scrape + Cosmos push for this run were NOT lost — only the`);
        log(`   Scrape Stats page row is missing. RunId=${runId} needs a manual backfill.`);
      }
    }

    let skuMatchesSaved = false;
    if (skuMatchRows.length > 0) {
      log('Saving matched-SKU rows for CSV export...');
      try {
        pool = await getHealthySqlPool(pool);
        ({ pool } = await withSqlRetry(
          pool,
          (p) => saveSkuMatchRows(p, skuMatchRows),
          { log, label: 'saveSkuMatchRows' }
        ));
        log(`Saved ${skuMatchRows.length} matched SKUs (RunId=${runId})`);
        skuMatchesSaved = true;
      } catch (err) {
        log(`❌ SKU match rows save failed even after reconnect: ${err.message}`);
        log(`   RunId=${runId} needs a manual backfill for ScrapeRunSkuMatches too.`);
      }
    }

    if (!diagnosticsSaved || !skuMatchesSaved) {
      log(`⚠️  Diagnostics incomplete for RunId=${runId} — Scrape Stats page will not show this run until backfilled.`);
    }

    if (jobsDone > 0) {
      log('Running cleanup mapper...');
      try {
        await runCleanupMapper(log);
        await refreshInsightsAfterScrape(log);
      } catch (err) {
        log(`❌ Cleanup mapper failed: ${err.message}`);
        log(`   CompetitorPrices may be stale for this run — rerun cleanup_mapper.js manually if needed.`);
      }
    } else {
      log('No jobs completed - skipping cleanup mapper.');
    }

    log('Manual scraper finished.');
    log(`Jobs done: ${jobsDone}`);
    log(`Products scraped: ${totalScraped}`);
    log(`Cosmos pushed: ${totalPushed}`);
    log(`Failed/skipped: ${totalFailed}`);

    return {
      succeededCategories: [...succeededCategories],
      failedCategories   : [...failedCategories],
      totalScraped,
      totalPushed,
      totalFailed,
      jobsDone,
    };
  } finally {
    if (pool) await pool.close();
  }
}


// async function runManualScraper(options = {}) {
//   const log = options.log || console.log;
//   const isCancelled = options.isCancelled || (() => false);

//   const runId        = options.runId        || uuidv4();
//   const startedBy    = options.startedBy     || null;
//   const runStartedAt = options.runStartedAt  || new Date();

//   const selectedCategories = [...new Set(
//     (options.categoryNames || [])
//       .map(category => String(category).trim())
//       .filter(Boolean)
//   )];

//   if (selectedCategories.length === 0) {
//     throw new Error('Select at least one category to scrape.');
//   }

//   let pool;
//   let jobsDone = 0;
//   let totalScraped = 0;
//   let totalPushed = 0;
//   let totalFailed = 0;
//   const statsRows = [];
//   const skuMatchRows = []; // matched SKUs only, across the whole run — saved to ScrapeRunSkuMatches for CSV export

//   log('Manual scraper starting...');

//   try {
//     pool = await getSqlPool();
//     log('Connected to SQL');

//     const scraperConfig = await loadScraperConfigFromDB(pool);

//     if (scraperConfig.length === 0) {
//       throw new Error('No category mappings found in DB. Map categories in Settings → Category Mapping first.');
//     }

//     const knownCategories = new Set(scraperConfig.map(entry => entry.categoryName));
//     const unknownCategories = selectedCategories.filter(category => !knownCategories.has(category));

//     if (unknownCategories.length > 0) {
//       throw new Error(`Unknown scraper categories: ${unknownCategories.join(', ')}`);
//     }

//     const selectedSet   = new Set(selectedCategories);
//     const scrapeEntries = scraperConfig.filter(entry => selectedSet.has(entry.categoryName));

//     log(`Selected categories: ${selectedCategories.length}`);
//     log(`Store/category mapping rows: ${scrapeEntries.length}`);

//     const entryGroups = groupByStoreSlug(scrapeEntries);
//     log(`Unique store pages to scrape: ${entryGroups.length}`);

//     log('Loading internal product SKUs for match diagnostics...');
//     const skuSets = await loadInternalSkuSets(pool);
//     log(`Internal SKUs known: ${skuSets.allSkuSet.size} | eligible for recommendations: ${skuSets.eligibleSkuSet.size}`);

//     for (const group of entryGroups) {
//       if (isCancelled()) {
//         log(`Cancellation requested - stopping after ${jobsDone} jobs.`);
//         break;
//       }

//       const resolved = resolveStoreConfig(group.storeName, group.slug);

//       if (!resolved) {
//         log(`Config error: ${group.storeName}/${group.slug} not found in urls.js`);
//         log(`Affected categories: ${group.categoryNames.join(', ')}`);
//         totalFailed++;
//         statsRows.push({
//           runId, runStartedAt, startedBy,
//           storeName: group.storeName, storeSlug: group.slug,
//           categoryNames: group.categoryNames,
//           status: 'error',
//           errorMessage: 'Store/slug not found in urls.js',
//         });
//         continue;
//       }

//       const { store, category } = resolved;

//       log(`Starting ${store.name}/${category.slug} -> maps to: ${group.categoryNames.join(', ')}`);

//       clearCategoryCache(store.name, category.slug);

//       try {
//         const result = await scrapeCategory(store, category);

//         log(`Scraped: ${result.saved} products | Failed: ${result.failed}`);

//         const stats = computeStatsForBatch(result.products || [], skuSets);
//         statsRows.push({
//           runId, runStartedAt, startedBy,
//           storeName: store.name, storeSlug: category.slug,
//           categoryNames: group.categoryNames,
//           status: 'ok',
//           stats,
//         });
//         log(`Matched (strict/simple): ${stats.MatchedStrict}/${stats.MatchedSimple} | No SKU: ${stats.NullOrEmptySku} | No internal match: ${stats.SkuNoInternalMatch}`);

//         // ── CSV export rows: matched SKUs only (Recommendation/Basic Match) ──
//         const matchedRows = collectMatchedSkuRows(result.products || [], skuSets, {
//           runId, runStartedAt,
//           storeName: store.name, storeSlug: category.slug,
//           categoryNames: group.categoryNames,
//         });
//         skuMatchRows.push(...matchedRows);

//         if (result.saved === 0) {
//           log('0 products scraped - scheduler dates not updated.');
//           totalFailed++;
//           continue;
//         }

//         totalScraped += result.saved;

//         if (result.products?.length > 0) {
//           const { pushed } = await pushScrapedDataToCosmos(
//             result.products,
//             `${store.name}/${category.slug}`,
//             log
//           );

//           totalPushed += pushed;
//         }

//         // FIX: re-check pool health before every SQL write in the loop —
//         // a category that scrapes slowly (many products) can push us past
//         // the AAD token's ~60-90 min lifetime mid-job, well before we ever
//         // reach the final diagnostics save.
//         pool = await getHealthySqlPool(pool);
//         for (const categoryName of group.categoryNames) {
//           ({ pool } = await withSqlRetry(
//             pool,
//             (p) => updateManualScrapedAt(p, categoryName),
//             { log, label: `updateManualScrapedAt(${categoryName})` }
//           ));
//         }
//         log(`LastScrapedAt updated for: ${group.categoryNames.join(', ')}`);

//         jobsDone += group.categoryNames.length;
//       } catch (err) {
//         log(`Failed ${store.name}/${category.slug}: ${err.message}`);
//         totalFailed++;
//         statsRows.push({
//           runId, runStartedAt, startedBy,
//           storeName: store.name, storeSlug: category.slug,
//           categoryNames: group.categoryNames,
//           status: 'error',
//           errorMessage: err.message,
//         });
//       }
//     }

//     // FIX: refresh the pool one more time before the final writes — by
//     // this point the job may have run long enough for the AAD token
//     // fetched at the very start to have expired. withSqlRetry() also
//     // covers the case where it dies mid-write. Neither of these two
//     // blocks is allowed to throw: a diagnostics-write failure must NOT
//     // overwrite an otherwise-successful scrape+Cosmos-push run with a
//     // "Fatal error" — see FIX note on jobsDone check below.
//     let diagnosticsSaved = false;
//     if (statsRows.length > 0) {
//       log('Saving scrape diagnostics...');
//       try {
//         pool = await getHealthySqlPool(pool);
//         ({ pool } = await withSqlRetry(
//           pool,
//           (p) => saveRunStats(p, statsRows),
//           { log, label: 'saveRunStats' }
//         ));
//         log(`Saved diagnostics for ${statsRows.length} store/category batches (RunId=${runId})`);
//         diagnosticsSaved = true;
//       } catch (err) {
//         log(`❌ Diagnostics save failed even after reconnect: ${err.message}`);
//         log(`⚠️  Scrape + Cosmos push for this run were NOT lost — only the`);
//         log(`   Scrape Stats page row is missing. RunId=${runId} needs a manual backfill.`);
//       }
//     }

//     // ── Persist matched-SKU rows for the CSV export ──────────────────
//     let skuMatchesSaved = false;
//     if (skuMatchRows.length > 0) {
//       log('Saving matched-SKU rows for CSV export...');
//       try {
//         pool = await getHealthySqlPool(pool);
//         ({ pool } = await withSqlRetry(
//           pool,
//           (p) => saveSkuMatchRows(p, skuMatchRows),
//           { log, label: 'saveSkuMatchRows' }
//         ));
//         log(`Saved ${skuMatchRows.length} matched SKUs (RunId=${runId})`);
//         skuMatchesSaved = true;
//       } catch (err) {
//         log(`❌ SKU match rows save failed even after reconnect: ${err.message}`);
//         log(`   RunId=${runId} needs a manual backfill for ScrapeRunSkuMatches too.`);
//       }
//     }

//     if (!diagnosticsSaved || !skuMatchesSaved) {
//       log(`⚠️  Diagnostics incomplete for RunId=${runId} — Scrape Stats page will not show this run until backfilled.`);
//     }

//     if (jobsDone > 0) {
//       log('Running cleanup mapper...');
//       try {
//         await runCleanupMapper(log);
//       } catch (err) {
//         // FIX: cleanup mapper (Cosmos -> CompetitorPrices) is also a
//         // long-ish DB operation and was previously unguarded — a failure
//         // here used to throw all the way out and get logged as the job's
//         // "Fatal error", even though scraping/Cosmos/diagnostics above
//         // may all have already succeeded.
//         log(`❌ Cleanup mapper failed: ${err.message}`);
//         log(`   CompetitorPrices may be stale for this run — rerun cleanup_mapper.js manually if needed.`);
//       }
//     } else {
//       log('No jobs completed - skipping cleanup mapper.');
//     }

//     log('Manual scraper finished.');
//     log(`Jobs done: ${jobsDone}`);
//     log(`Products scraped: ${totalScraped}`);
//     log(`Cosmos pushed: ${totalPushed}`);
//     log(`Failed/skipped: ${totalFailed}`);
//   } finally {
//     if (pool) await pool.close();
//   }
// }









if (require.main === module) {
  runScheduler().catch(err => {
    console.error('Fatal error:', err.message);
    process.exit(1);
  });
}



module.exports = {
  runScheduler,
  runManualScraper,
  getManualScraperCategories,
};






































// // src/scheduler/index.js
// // ─────────────────────────────────────────────────────────────
// // PHASE 1 REWRITE — fixes:
// //
// //  FIX 1: findStoreConfig() replaced with explicit SCRAPER_CONFIG array.
// //         No fuzzy .includes() matching. Each entry maps an exact
// //         InternalProducts.Category name → store name → slug in urls.js.
// //         Wrong store bug eliminated entirely.
// //
// //  FIX 2: NextScrapDueAt is only updated when result.saved > 0.
// //         A 0-product scrape no longer locks out a category for 7 days.
// //
// //  FIX 3: runCleanupMapper() validates COSMOS_CONNECTION_STRING before
// //         touching CosmosClient. Missing env var no longer crashes the
// //         entire scheduler run.
// //
// //  FIX 4: Removed noisy "no store config found" log for every one of
// //         the 179 Shopify-only categories that have no scraper.
// //         Scheduler only logs categories it actually processes.
// //
// // ─────────────────────────────────────────────────────────────
// // PHASE 2 REWRITE — DB-driven category mapping:
// //
// //  The hardcoded SCRAPER_CONFIG array below is now DEAD CODE, kept only
// //  as a commented-out historical reference. Live config is loaded fresh
// //  on every run from the CategoryMappings SQL table via
// //  loadScraperConfigFromDB(pool). Business owners manage this mapping
// //  through Settings → Category Mapping in the frontend — no code
// //  changes needed to add a new store/category mapping.
// //
// //  MANY-TO-MANY: one {storeName, slug} can map to multiple
// //  InternalCategory rows (e.g. primeabgb/cpu-cooler → "CPU Cooler" AND
// //  "CPU Air Cooler" AND "CPU Liquid Cooler"). The scraper still only
// //  scrapes that store/slug page ONCE per run — entries are grouped by
// //  {storeName, slug} before scraping, and the single scrape result is
// //  then stamped (LastScrapedAt/NextScrapDueAt) for every internal
// //  category that mapping points to.
// // ─────────────────────────────────────────────────────────────

// require('dotenv').config();


// //
// const { v4: uuidv4 } = require('uuid');
// const {
//   loadInternalSkuSets,
//   computeStatsForBatch,
//   collectMatchedSkuRows,
//   saveRunStats,
//   saveSkuMatchRows,
// } = require('../services/scrapeStatsService');
// //



// const fs   = require('fs');
// const sql  = require('mssql');
// const { AzureCliCredential, ManagedIdentityCredential } = require('@azure/identity');
// const { CosmosClient }         = require('@azure/cosmos');

// const { STORES }               = require('../urls');
// const { scrapeCategory }       = require('../scraper/index');
// const { upsertManyFromCosmos } = require('../services/competitorPriceService');
// const { getPaths }             = require('../scraper/fileHelpers');

// // ─────────────────────────────────────────────────────────────
// // SCRAPER_CONFIG — DEAD CODE, kept ONLY as historical reference.
// // This array is NOT used anywhere in the live code below. The real,
// // live config is loaded on every run from the CategoryMappings SQL
// // table via loadScraperConfigFromDB(pool). To change what gets
// // scraped, use Settings → Category Mapping in the app — do not edit
// // this array, it has no effect.
// // ─────────────────────────────────────────────────────────────
// /*
// const SCRAPER_CONFIG_REFERENCE_ONLY = [

//   // ── Processor ───────────────────────────────────────────────
//   // DB: "Processor" | Scraped from all 5 stores
//   { categoryName: 'Processor', storeName: 'primeabgb',   slug: 'cpu-processor'  },
//   { categoryName: 'Processor', storeName: 'mdcomputers', slug: 'cpu-processor'  },
//   { categoryName: 'Processor', storeName: 'vedant',      slug: 'cpu-processor'  },
//   { categoryName: 'Processor', storeName: 'vishal',      slug: 'cpu-processor'  },
//   { categoryName: 'Processor', storeName: 'pcstudio',    slug: 'cpu-processor'  },

//   // ── RAM ─────────────────────────────────────────────────────
//   // DB: "RAM" | Scraped from 5 stores
//   { categoryName: 'RAM', storeName: 'primeabgb',   slug: 'ram-memory' },
//   { categoryName: 'RAM', storeName: 'mdcomputers', slug: 'ram-memory' },
//   { categoryName: 'RAM', storeName: 'vedant',      slug: 'ram-memory' },
//   { categoryName: 'RAM', storeName: 'vishal',      slug: 'ram-memory' },
//   { categoryName: 'RAM', storeName: 'pcstudio',    slug: 'ram-memory' },

//   // ── Graphics Card ────────────────────────────────────────────
//   // DB: "Graphics Card" | Scraped from all 5 stores
//   { categoryName: 'Graphics Card', storeName: 'primeabgb',   slug: 'graphic-cards'  },
//   { categoryName: 'Graphics Card', storeName: 'mdcomputers', slug: 'graphic-cards'  },
//   { categoryName: 'Graphics Card', storeName: 'vedant',      slug: 'graphic-cards'  },
//   { categoryName: 'Graphics Card', storeName: 'vishal',      slug: 'graphic-cards'  },
//   { categoryName: 'Graphics Card', storeName: 'pcstudio',    slug: 'graphics-card'  },

//   // ── Motherboard ──────────────────────────────────────────────
//   // DB: "Motherboard" | Scraped from all 5 stores
//   { categoryName: 'Motherboard', storeName: 'primeabgb',   slug: 'motherboards' },
//   { categoryName: 'Motherboard', storeName: 'mdcomputers', slug: 'motherboards' },
//   { categoryName: 'Motherboard', storeName: 'vedant',      slug: 'motherboards' },
//   { categoryName: 'Motherboard', storeName: 'vishal',      slug: 'motherboards' },
//   { categoryName: 'Motherboard', storeName: 'pcstudio',    slug: 'motherboard'  },

//   // ── Monitor ──────────────────────────────────────────────────
//   // DB: "Monitor" | Scraped from 4 stores (vedant has no monitor category)
//   { categoryName: 'Monitor', storeName: 'primeabgb',   slug: 'monitors' },
//   { categoryName: 'Monitor', storeName: 'mdcomputers', slug: 'monitors' },
//   { categoryName: 'Monitor', storeName: 'vishal',      slug: 'monitors' },
//   { categoryName: 'Monitor', storeName: 'pcstudio',    slug: 'monitors' },

//   // ── SSD ──────────────────────────────────────────────────────
//   { categoryName: 'SSD', storeName: 'primeabgb',   slug: 'ssd'       },
//   { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-sata'  },
//   { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-gen3'  },
//   { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-gen4'  },
//   { categoryName: 'SSD', storeName: 'mdcomputers', slug: 'ssd-gen5'  },
//   { categoryName: 'SSD', storeName: 'vedant',      slug: 'ssd'       },
//   { categoryName: 'SSD', storeName: 'vishal',      slug: 'ssd'       },
//   { categoryName: 'SSD', storeName: 'pcstudio',    slug: 'storage'   },

//   // ── External SSD ─────────────────────────────────────────────
//   { categoryName: 'External SSD', storeName: 'mdcomputers', slug: 'external-ssd' },

//   // ── HDD ──────────────────────────────────────────────────────
//   { categoryName: 'HDD', storeName: 'primeabgb',   slug: 'hdd'          },
//   { categoryName: 'HDD', storeName: 'mdcomputers', slug: 'internal-hdd' },
//   { categoryName: 'HDD', storeName: 'vedant',      slug: 'hdd'          },
//   { categoryName: 'HDD', storeName: 'vishal',      slug: 'hdd'          },

//   // ── External Hard Drive ──────────────────────────────────────
//   { categoryName: 'External Hard Drive', storeName: 'mdcomputers', slug: 'external-hdd' },

//   // ── Cabinet ──────────────────────────────────────────────────
//   { categoryName: 'Cabinet', storeName: 'primeabgb',   slug: 'pc-case-cabinets' },
//   { categoryName: 'Cabinet', storeName: 'mdcomputers', slug: 'cabinet'          },
//   { categoryName: 'Cabinet', storeName: 'vedant',      slug: 'cabinet'          },
//   { categoryName: 'Cabinet', storeName: 'vishal',      slug: 'cabinet'          },
//   { categoryName: 'Cabinet', storeName: 'pcstudio',    slug: 'cabinets'         },

//   // ── Power Supply ─────────────────────────────────────────────
//   { categoryName: 'Power Supply', storeName: 'primeabgb',   slug: 'smps'          },
//   { categoryName: 'Power Supply', storeName: 'vedant',      slug: 'power-supply'  },
//   { categoryName: 'Power Supply', storeName: 'vishal',      slug: 'power-supply'  },
//   { categoryName: 'Power Supply', storeName: 'pcstudio',    slug: 'power-supply'  },

//   // ── CPU Cooler ───────────────────────────────────────────────
//   { categoryName: 'CPU Cooler', storeName: 'primeabgb',   slug: 'cpu-cooler' },
//   { categoryName: 'CPU Cooler', storeName: 'vedant',      slug: 'cpu-cooler' },
//   { categoryName: 'CPU Cooler', storeName: 'pcstudio',    slug: 'cpu-cooler' },

//   // ── NAS ──────────────────────────────────────────────────────
//   { categoryName: 'NAS', storeName: 'primeabgb', slug: 'nas' },

//   // ── Rackmount NAS ─────────────────────────────────────────────
//   { categoryName: 'Rackmount NAS', storeName: 'primeabgb', slug: 'nas' },

//   // ── Headset ──────────────────────────────────────────────────
//   { categoryName: 'Headset', storeName: 'primeabgb', slug: 'gaming-headset' },

//   // ── Thermal Paste ────────────────────────────────────────────
//   { categoryName: 'Thermal Paste', storeName: 'vedant', slug: 'thermal-paste' },

//   // ── Case Fan ─────────────────────────────────────────────────
//   { categoryName: 'Case Fan', storeName: 'vedant', slug: 'case-fan' },

//   // ── Laptop Cooler ────────────────────────────────────────────
//   { categoryName: 'Laptop Cooler', storeName: 'vedant', slug: 'laptop-cooler' },

//   // ── Pendrive ─────────────────────────────────────────────────
//   { categoryName: 'Pendrive', storeName: 'mdcomputers', slug: 'pen-drives' },

// ];
// */

// // ── Load live scraper config from CategoryMappings table ──────
// // Returns the same shape the old SCRAPER_CONFIG array had:
// //   [{ categoryName, storeName, slug }]
// // Many-to-many is fine here — if one StoreName+StoreSlug maps to
// // multiple InternalCategory rows, each becomes its own entry in the
// // returned array. De-duplication for "scrape once, count for all" is
// // handled separately, at scrape time, by grouping on storeName+slug.
// async function loadScraperConfigFromDB(pool) {
//   const result = await pool.request().query(`
//     SELECT InternalCategory AS categoryName,
//            StoreName        AS storeName,
//            StoreSlug        AS slug
//     FROM CategoryMappings
//     ORDER BY InternalCategory, StoreName, StoreSlug
//   `);
//   return result.recordset;
// }

// // ─────────────────────────────────────────────────────────────

// const DEFAULT_FREQ_DAYS = 7;

// function isDue(nextScrapDueAt) {
//   if (!nextScrapDueAt) return true;
//   return new Date() >= new Date(nextScrapDueAt);
// }

// // ── SQL connection ────────────────────────────────────────────
// async function getSqlPool() {
//   const credential = process.env.AZURE_ENV === 'production'
//     ? new ManagedIdentityCredential({ clientId: process.env.db_userclientid })
//     : new AzureCliCredential();

//   const tokenResponse = await credential.getToken(
//     'https://database.windows.net/.default'
//   );

//   return await sql.connect({
//     server  : process.env.db_serverendpoint,
//     database: 'db_tpstechautomata',
//     authentication: {
//       type   : 'azure-active-directory-access-token',
//       options: { token: tokenResponse.token },
//     },
//     options: {
//       encrypt              : true,
//       trustServerCertificate: false,
//       requestTimeout       : 60_000,
//     },
//   });
// }

// // ── FIX: AAD access tokens expire after ~60-90 min. Long manual
// // scraper runs (many categories, or one big one like 1338 products)
// // regularly outlive that window, so a `pool` grabbed once at the
// // start of the job goes stale before the diagnostics/stats writes
// // at the end — surfacing as "Connection is closed".
// //
// // getHealthySqlPool() re-authenticates with a fresh AAD token
// // whenever the current pool looks dead, and is safe to call as
// // often as needed (cheap no-op when the pool is still alive).
// // Callers should always reassign: pool = await getHealthySqlPool(pool);
// async function getHealthySqlPool(existingPool) {
//   if (existingPool && existingPool.connected) {
//     return existingPool;
//   }
//   if (existingPool) {
//     try { await existingPool.close(); } catch (_) { /* already dead, ignore */ }
//   }
//   return await getSqlPool();
// }

// // ── Runs a SQL operation with one automatic reconnect-and-retry
// // if it fails with a stale/closed connection. Returns the (possibly
// // new) pool alongside the result so the caller can keep using it.
// async function withSqlRetry(pool, fn, { log = console.log, label = 'SQL operation' } = {}) {
//   try {
//     const result = await fn(pool);
//     return { pool, result };
//   } catch (err) {
//     const isConnIssue = /closed|connection|ECONNRESET|ETIMEOUT|ESOCKET/i.test(err.message || '');
//     if (!isConnIssue) throw err;

//     log(`⚠️  ${label} failed (${err.message}) — reconnecting and retrying once...`);
//     pool = await getHealthySqlPool(null); // force a brand-new pool + fresh token
//     const result = await fn(pool);
//     log(`✅ ${label} succeeded after reconnect`);
//     return { pool, result };
//   }
// }

// // ── Load schedule only for categories we actually scrape ──────
// // Only queries for categories present in the live scraperConfig
// // (loaded from CategoryMappings). Ignores all Shopify-only
// // categories that have no store mapping entirely.
// async function loadScrapingSchedule(pool, scraperConfig) {
//   if (scraperConfig.length === 0) return [];

//   // De-dupe category names before building params — many-to-many
//   // mappings can repeat the same categoryName across multiple
//   // store/slug rows, and we only need one SQL param per unique name.
//   const uniqueCategoryNames = [...new Set(scraperConfig.map(c => c.categoryName))];

//   const request    = pool.request();
//   const paramNames = uniqueCategoryNames.map((catName, i) => {
//     request.input(`cat${i}`, sql.NVarChar(200), catName);
//     return `@cat${i}`;
//   });

//   const result = await request.query(`
//     SELECT
//       ip.Category,
//       MAX(ip.NextScrapDueAt)                           AS NextScrapDueAt,
//       MAX(ip.LastScrapedAt)                            AS LastScrapedAt,
//       MAX(cs.ScrapFreqDays)                            AS ScrapFreqDays,
//       CAST(MAX(CAST(cs.IsScrapEnabled AS INT)) AS BIT) AS IsScrapEnabled
//     FROM InternalProducts ip
//     LEFT JOIN CategorySettings cs ON cs.CategoryName = ip.Category
//     WHERE ip.Category IN (${paramNames.join(',')})
//     GROUP BY ip.Category
//     ORDER BY ip.Category
//   `);

//   return result.recordset;
// }

// // ── Update timestamps — only called when saved > 0 ────────────
// async function updateScrapedTimestamps(pool, categoryName, frequencyDays) {
//   const now     = new Date();
//   const nextDue = new Date(now);
//   nextDue.setDate(nextDue.getDate() + frequencyDays);

//   await pool.request()
//     .input('Category',       sql.NVarChar(200), categoryName)
//     .input('LastScrapedAt',  sql.NVarChar(50),  now.toISOString())
//     .input('NextScrapDueAt', sql.NVarChar(50),  nextDue.toISOString())
//     .query(`
//       UPDATE InternalProducts
//       SET LastScrapedAt  = @LastScrapedAt,
//           NextScrapDueAt = @NextScrapDueAt
//       WHERE Category = @Category
//     `);
// }

// // ── Resolve store + category objects from urls.js ─────────────
// // Clean lookup — exact match only, no fuzzy logic.
// function resolveStoreConfig(storeName, slug) {
//   const store = STORES.find(s => s.name === storeName);
//   if (!store) return null;
//   const category = store.categories.find(c => c.slug === slug);
//   if (!category) return null;
//   return { store, category };
// }

// // ── Clear stale cache files ───────────────────────────────────
// function clearCategoryCache(storeName, categorySlug) {
//   const paths = getPaths(storeName, categorySlug);
//   const filesToDelete = [
//     paths.visitedCache,
//     paths.urlsCache,
//     paths.fullOutput,
//     paths.priceOutput,
//   ];
//   for (const filePath of filesToDelete) {
//     if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
//   }
// }

// // ── Push scraped products to Cosmos ──────────────────────────
// async function pushScrapedDataToCosmos(products, label, log) {
//   if (!products || products.length === 0) {
//     log(`⚠️  No products to push for ${label}`);
//     return { pushed: 0, failed: 0 };
//   }

//   // FIX 3: Guard before touching CosmosClient
//   if (!process.env.COSMOS_CONNECTION_STRING) {
//     log(`❌ COSMOS_CONNECTION_STRING missing — skipping Cosmos push`);
//     log(`   Go to Azure Portal → App Service → Configuration → Application settings`);
//     return { pushed: 0, failed: products.length };
//   }

//   let client;
//   try {
//     client = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
//   } catch (err) {
//     log(`❌ CosmosClient init failed: ${err.message}`);
//     log(`   Check COSMOS_CONNECTION_STRING value in Azure App Settings`);
//     return { pushed: 0, failed: products.length };
//   }

//   const container = client.database('ScraperDB').container('scrap_results');

//   let pushed = 0;
//   let failed = 0;

//   log(`☁️  Pushing ${products.length} products to Cosmos (${label})...`);

//   for (const product of products) {
//     try {
//       product.id = Buffer.from(product.url).toString('base64').substring(0, 255);
//       await container.items.upsert(product);
//       pushed++;
//     } catch (err) {
//       log(`❌ Cosmos upsert failed: ${product.url} — ${err.message}`);
//       failed++;
//     }
//   }

//   log(`✅ Cosmos: pushed ${pushed} | failed ${failed}`);
//   return { pushed, failed };
// }

// // ── Cosmos → SQL cleanup mapper ───────────────────────────────
// async function runCleanupMapper(log) {
//   if (!process.env.COSMOS_CONNECTION_STRING) {
//     log(`❌ COSMOS_CONNECTION_STRING missing — skipping cleanup mapper`);
//     return;
//   }

//   let client;
//   try {
//     client = new CosmosClient(process.env.COSMOS_CONNECTION_STRING);
//   } catch (err) {
//     log(`❌ CosmosClient init failed: ${err.message}`);
//     log(`   Cleanup mapper skipped — CompetitorPrices not updated this run`);
//     return;
//   }

//   const container = client.database('ScraperDB').container('scrap_results');
//   const { resources } = await container.items.query('SELECT * FROM c').fetchAll();

//   log(`📦 Cosmos → SQL: ${resources.length} documents`);
//   const stats = await upsertManyFromCosmos(resources);
//   log(`✅ Inserted: ${stats.inserted} | Updated: ${stats.updated} | Failed: ${stats.failed}`);
// }

// // ── Group config entries by storeName+slug ─────────────────────
// // Many-to-many support: if the same {storeName, slug} maps to
// // multiple internal categories, we only want to scrape that store
// // page ONCE. This groups entries so the caller can scrape one job
// // per unique store/slug pair, then stamp timestamps for every
// // categoryName in that group afterwards.
// //
// // Returns: [{ storeName, slug, categoryNames: string[] }]
// function groupByStoreSlug(entries) {
//   const map = new Map();
//   for (const entry of entries) {
//     const key = `${entry.storeName}::${entry.slug}`;
//     if (!map.has(key)) {
//       map.set(key, { storeName: entry.storeName, slug: entry.slug, categoryNames: [] });
//     }
//     map.get(key).categoryNames.push(entry.categoryName);
//   }
//   return [...map.values()];
// }

// // ─────────────────────────────────────────────────────────────
// // MAIN SCHEDULER
// // ─────────────────────────────────────────────────────────────
// async function runScheduler(options = {}) {
//   const log         = options.log         || ((msg) => console.log(msg));
//   const isCancelled = options.isCancelled || (() => false);

//   const startTime = Date.now();
//   log('⏰ Scheduler starting...');

//   let pool;

//   try {
//     pool = await getSqlPool();
//     log('🔌 Connected to SQL');

//     // Load live scraper config from CategoryMappings (DB-driven)
//     const scraperConfig = await loadScraperConfigFromDB(pool);
//     log(`📋 Loaded ${scraperConfig.length} mapping rows from CategoryMappings`);

//     if (scraperConfig.length === 0) {
//       log('⚠️  No category mappings found in DB — nothing to scrape.');
//       log('   Go to Settings → Category Mapping and link store categories to internal categories first.');
//       return;
//     }

//     // Load schedule only for categories present in the live config
//     const scheduleRows = await loadScrapingSchedule(pool, scraperConfig);

//     // Build map: categoryName → schedule row
//     const scheduleMap = new Map(scheduleRows.map(r => [r.Category, r]));

//     // Determine due / skipped / paused
//     const due     = [];
//     const skipped = [];
//     const paused  = [];

//     for (const config of scraperConfig) {
//       const schedule   = scheduleMap.get(config.categoryName);
//       const isEnabled  = schedule ? (schedule.IsScrapEnabled !== false && schedule.IsScrapEnabled !== 0) : true;
//       const freqDays   = schedule?.ScrapFreqDays ?? DEFAULT_FREQ_DAYS;
//       const nextDue    = schedule?.NextScrapDueAt ?? null;

//       if (!isEnabled) {
//         paused.push({ ...config, freqDays });
//         continue;
//       }

//       if (isDue(nextDue)) {
//         due.push({ ...config, freqDays, nextDue });
//       } else {
//         skipped.push({ ...config, freqDays, nextDue });
//       }
//     }

//     log(`✅ Due for scraping  : ${due.length} category mappings`);
//     log(`⏭️  Not due yet       : ${skipped.length} category mappings`);

//     if (paused.length > 0) {
//       log(`⏸️  Paused (Settings) : ${paused.length} category mappings`);
//       paused.forEach(r => log(`   → ${r.categoryName}`));
//     }

//     skipped.forEach(r =>
//       log(`⏭️  Skipping ${r.categoryName} — next due: ${r.nextDue}`)
//     );

//     if (due.length === 0) {
//       log('ℹ️  Nothing to scrape — all categories are up to date.');
//       return;
//     }

//     // ── Group by storeName+slug so each store page is scraped
//     // exactly once, even if it maps to several internal categories ──
//     const dueGroups = groupByStoreSlug(due);
//     log(`\n🚀 Starting scrapes for ${dueGroups.length} unique store pages (covering ${due.length} category mappings)...`);

//     let totalScraped   = 0;
//     let totalFailed    = 0;
//     let totalPushed    = 0;
//     let categoriesDone = 0;

//     for (const group of dueGroups) {
//       // Check cancel between groups — never mid-scrape
//       if (isCancelled()) {
//         log(`🛑 Cancellation requested — stopping after ${categoriesDone} category mappings.`);
//         log(`   Remaining categories will be retried on next run.`);
//         break;
//       }

//       // Resolve store + category objects from urls.js
//       const resolved = resolveStoreConfig(group.storeName, group.slug);

//       if (!resolved) {
//         log(`⚠️  Config error: storeName="${group.storeName}" slug="${group.slug}" not found in urls.js`);
//         log(`   Check the Category Mapping for: ${group.categoryNames.join(', ')}`);
//         continue;
//       }

//       const { store, category } = resolved;

//       // Use the freqDays from the first mapped category in this group
//       // (they typically share the same frequency; if they differ,
//       // the first one found wins — this matches prior single-category
//       // behaviour closely enough for now).
//       const freqDays = due.find(d => d.storeName === group.storeName && d.slug === group.slug)?.freqDays ?? DEFAULT_FREQ_DAYS;

//       log(`━━━ ${store.name}/${category.slug} → maps to: ${group.categoryNames.join(', ')} (every ${freqDays}d) ━━━`);

//       log(`   🗑️  Clearing stale cache...`);
//       clearCategoryCache(store.name, category.slug);

//       try {
//         log(`   🌐 Scraping ${store.name}/${category.slug}...`);
//         const result = await scrapeCategory(store, category);

//         log(`   📦 Scraped: ${result.saved} products | Failed: ${result.failed}`);

//         if (result.saved === 0) {
//           // FIX 2: Do NOT update NextScrapDueAt on zero results.
//           // Category stays due so it retries next run.
//           log(`   ⚠️  0 products scraped — NextScrapDueAt NOT updated (will retry next run)`);
//           totalFailed++;
//           continue;
//         }

//         totalScraped += result.saved;

//         // Push to Cosmos immediately after each scrape (crash-safe)
//         if (result.products?.length > 0) {
//           const { pushed } = await pushScrapedDataToCosmos(
//             result.products,
//             `${store.name}/${category.slug}`,
//             log
//           );
//           totalPushed += pushed;
//         }

//         // FIX 2: Only stamp timestamps when we actually got products.
//         // Stamp for EVERY internal category this store/slug maps to —
//         // this is the "scrape once, count for all" many-to-many behaviour.
//         for (const categoryName of group.categoryNames) {
//           await updateScrapedTimestamps(pool, categoryName, freqDays);
//         }
//         log(`   ⏰ Next scrape in ${freqDays} days — stamped for: ${group.categoryNames.join(', ')}`);
//         categoriesDone += group.categoryNames.length;

//       } catch (err) {
//         log(`   ❌ Scrape failed for ${store.name}/${category.slug}: ${err.message}`);
//         totalFailed++;
//         // No timestamp update on exception — these categories retry next run
//       }
//     }

//     // Run cleanup mapper once at the end
//     if (categoriesDone > 0) {
//       log('\n📤 Running cleanup mapper (Cosmos → SQL CompetitorPrices)...');
//       await runCleanupMapper(log);
//     } else {
//       log('\n⚠️  No categories completed — skipping cleanup mapper');
//     }

//     const totalSec = ((Date.now() - startTime) / 1000).toFixed(1);
//     log(`\n🎉 Scheduler finished in ${totalSec}s`);
//     log(`   Category mappings done : ${categoriesDone}`);
//     log(`   Products scraped       : ${totalScraped}`);
//     log(`   Cosmos pushed          : ${totalPushed}`);
//     log(`   Failed/skipped         : ${totalFailed}`);

//   } catch (err) {
//     log(`❌ Scheduler fatal error: ${err.message}`);
//     throw err;
//   } finally {
//     if (pool) await pool.close();
//   }
// }



// // Now async — reads live mappings from CategoryMappings table
// // instead of the old hardcoded SCRAPER_CONFIG array.
// async function getManualScraperCategories() {
//   const pool = await getSqlPool();
//   let scraperConfig;
//   try {
//     scraperConfig = await loadScraperConfigFromDB(pool);
//   } finally {
//     await pool.close();
//   }

//   const grouped = new Map();

//   for (const entry of scraperConfig) {
//     if (!grouped.has(entry.categoryName)) {
//       grouped.set(entry.categoryName, {
//         categoryName: entry.categoryName,
//         stores: [],
//       });
//     }

//     grouped.get(entry.categoryName).stores.push({
//       storeName: entry.storeName,
//       slug: entry.slug,
//     });
//   }

//   return [...grouped.values()]
//     .map(category => ({
//       ...category,
//       storeCount: new Set(category.stores.map(store => store.storeName)).size,
//       jobCount: category.stores.length,
//     }))
//     .sort((a, b) => a.categoryName.localeCompare(b.categoryName));
// }

// async function updateManualScrapedAt(pool, categoryName) {
//   await pool.request()
//     .input('Category', sql.NVarChar(200), categoryName)
//     .input('LastScrapedAt', sql.NVarChar(50), new Date().toISOString())
//     .query(`
//       UPDATE InternalProducts
//       SET LastScrapedAt = @LastScrapedAt
//       WHERE Category = @Category
//     `);
// }



// async function runManualScraper(options = {}) {
//   const log = options.log || console.log;
//   const isCancelled = options.isCancelled || (() => false);

//   const runId        = options.runId        || uuidv4();
//   const startedBy    = options.startedBy     || null;
//   const runStartedAt = options.runStartedAt  || new Date();

//   const selectedCategories = [...new Set(
//     (options.categoryNames || [])
//       .map(category => String(category).trim())
//       .filter(Boolean)
//   )];

//   if (selectedCategories.length === 0) {
//     throw new Error('Select at least one category to scrape.');
//   }

//   let pool;
//   let jobsDone = 0;
//   let totalScraped = 0;
//   let totalPushed = 0;
//   let totalFailed = 0;
//   const statsRows = [];
//   const skuMatchRows = []; // matched SKUs only, across the whole run — saved to ScrapeRunSkuMatches for CSV export

//   log('Manual scraper starting...');

//   try {
//     pool = await getSqlPool();
//     log('Connected to SQL');

//     const scraperConfig = await loadScraperConfigFromDB(pool);

//     if (scraperConfig.length === 0) {
//       throw new Error('No category mappings found in DB. Map categories in Settings → Category Mapping first.');
//     }

//     const knownCategories = new Set(scraperConfig.map(entry => entry.categoryName));
//     const unknownCategories = selectedCategories.filter(category => !knownCategories.has(category));

//     if (unknownCategories.length > 0) {
//       throw new Error(`Unknown scraper categories: ${unknownCategories.join(', ')}`);
//     }

//     const selectedSet   = new Set(selectedCategories);
//     const scrapeEntries = scraperConfig.filter(entry => selectedSet.has(entry.categoryName));

//     log(`Selected categories: ${selectedCategories.length}`);
//     log(`Store/category mapping rows: ${scrapeEntries.length}`);

//     const entryGroups = groupByStoreSlug(scrapeEntries);
//     log(`Unique store pages to scrape: ${entryGroups.length}`);

//     log('Loading internal product SKUs for match diagnostics...');
//     const skuSets = await loadInternalSkuSets(pool);
//     log(`Internal SKUs known: ${skuSets.allSkuSet.size} | eligible for recommendations: ${skuSets.eligibleSkuSet.size}`);

//     for (const group of entryGroups) {
//       if (isCancelled()) {
//         log(`Cancellation requested - stopping after ${jobsDone} jobs.`);
//         break;
//       }

//       const resolved = resolveStoreConfig(group.storeName, group.slug);

//       if (!resolved) {
//         log(`Config error: ${group.storeName}/${group.slug} not found in urls.js`);
//         log(`Affected categories: ${group.categoryNames.join(', ')}`);
//         totalFailed++;
//         statsRows.push({
//           runId, runStartedAt, startedBy,
//           storeName: group.storeName, storeSlug: group.slug,
//           categoryNames: group.categoryNames,
//           status: 'error',
//           errorMessage: 'Store/slug not found in urls.js',
//         });
//         continue;
//       }

//       const { store, category } = resolved;

//       log(`Starting ${store.name}/${category.slug} -> maps to: ${group.categoryNames.join(', ')}`);

//       clearCategoryCache(store.name, category.slug);

//       try {
//         const result = await scrapeCategory(store, category);

//         log(`Scraped: ${result.saved} products | Failed: ${result.failed}`);

//         const stats = computeStatsForBatch(result.products || [], skuSets);
//         statsRows.push({
//           runId, runStartedAt, startedBy,
//           storeName: store.name, storeSlug: category.slug,
//           categoryNames: group.categoryNames,
//           status: 'ok',
//           stats,
//         });
//         log(`Matched (strict/simple): ${stats.MatchedStrict}/${stats.MatchedSimple} | No SKU: ${stats.NullOrEmptySku} | No internal match: ${stats.SkuNoInternalMatch}`);

//         // ── CSV export rows: matched SKUs only (Recommendation/Basic Match) ──
//         const matchedRows = collectMatchedSkuRows(result.products || [], skuSets, {
//           runId, runStartedAt,
//           storeName: store.name, storeSlug: category.slug,
//           categoryNames: group.categoryNames,
//         });
//         skuMatchRows.push(...matchedRows);

//         if (result.saved === 0) {
//           log('0 products scraped - scheduler dates not updated.');
//           totalFailed++;
//           continue;
//         }

//         totalScraped += result.saved;

//         if (result.products?.length > 0) {
//           const { pushed } = await pushScrapedDataToCosmos(
//             result.products,
//             `${store.name}/${category.slug}`,
//             log
//           );

//           totalPushed += pushed;
//         }

//         // FIX: re-check pool health before every SQL write in the loop —
//         // a category that scrapes slowly (many products) can push us past
//         // the AAD token's ~60-90 min lifetime mid-job, well before we ever
//         // reach the final diagnostics save.
//         pool = await getHealthySqlPool(pool);
//         for (const categoryName of group.categoryNames) {
//           ({ pool } = await withSqlRetry(
//             pool,
//             (p) => updateManualScrapedAt(p, categoryName),
//             { log, label: `updateManualScrapedAt(${categoryName})` }
//           ));
//         }
//         log(`LastScrapedAt updated for: ${group.categoryNames.join(', ')}`);

//         jobsDone += group.categoryNames.length;
//       } catch (err) {
//         log(`Failed ${store.name}/${category.slug}: ${err.message}`);
//         totalFailed++;
//         statsRows.push({
//           runId, runStartedAt, startedBy,
//           storeName: store.name, storeSlug: category.slug,
//           categoryNames: group.categoryNames,
//           status: 'error',
//           errorMessage: err.message,
//         });
//       }
//     }

//     // FIX: refresh the pool one more time before the final writes — by
//     // this point the job may have run long enough for the AAD token
//     // fetched at the very start to have expired. withSqlRetry() also
//     // covers the case where it dies mid-write. Neither of these two
//     // blocks is allowed to throw: a diagnostics-write failure must NOT
//     // overwrite an otherwise-successful scrape+Cosmos-push run with a
//     // "Fatal error" — see FIX note on jobsDone check below.
//     let diagnosticsSaved = false;
//     if (statsRows.length > 0) {
//       log('Saving scrape diagnostics...');
//       try {
//         pool = await getHealthySqlPool(pool);
//         ({ pool } = await withSqlRetry(
//           pool,
//           (p) => saveRunStats(p, statsRows),
//           { log, label: 'saveRunStats' }
//         ));
//         log(`Saved diagnostics for ${statsRows.length} store/category batches (RunId=${runId})`);
//         diagnosticsSaved = true;
//       } catch (err) {
//         log(`❌ Diagnostics save failed even after reconnect: ${err.message}`);
//         log(`⚠️  Scrape + Cosmos push for this run were NOT lost — only the`);
//         log(`   Scrape Stats page row is missing. RunId=${runId} needs a manual backfill.`);
//       }
//     }

//     // ── Persist matched-SKU rows for the CSV export ──────────────────
//     let skuMatchesSaved = false;
//     if (skuMatchRows.length > 0) {
//       log('Saving matched-SKU rows for CSV export...');
//       try {
//         pool = await getHealthySqlPool(pool);
//         ({ pool } = await withSqlRetry(
//           pool,
//           (p) => saveSkuMatchRows(p, skuMatchRows),
//           { log, label: 'saveSkuMatchRows' }
//         ));
//         log(`Saved ${skuMatchRows.length} matched SKUs (RunId=${runId})`);
//         skuMatchesSaved = true;
//       } catch (err) {
//         log(`❌ SKU match rows save failed even after reconnect: ${err.message}`);
//         log(`   RunId=${runId} needs a manual backfill for ScrapeRunSkuMatches too.`);
//       }
//     }

//     if (!diagnosticsSaved || !skuMatchesSaved) {
//       log(`⚠️  Diagnostics incomplete for RunId=${runId} — Scrape Stats page will not show this run until backfilled.`);
//     }

//     if (jobsDone > 0) {
//       log('Running cleanup mapper...');
//       try {
//         await runCleanupMapper(log);
//       } catch (err) {
//         // FIX: cleanup mapper (Cosmos -> CompetitorPrices) is also a
//         // long-ish DB operation and was previously unguarded — a failure
//         // here used to throw all the way out and get logged as the job's
//         // "Fatal error", even though scraping/Cosmos/diagnostics above
//         // may all have already succeeded.
//         log(`❌ Cleanup mapper failed: ${err.message}`);
//         log(`   CompetitorPrices may be stale for this run — rerun cleanup_mapper.js manually if needed.`);
//       }
//     } else {
//       log('No jobs completed - skipping cleanup mapper.');
//     }

//     log('Manual scraper finished.');
//     log(`Jobs done: ${jobsDone}`);
//     log(`Products scraped: ${totalScraped}`);
//     log(`Cosmos pushed: ${totalPushed}`);
//     log(`Failed/skipped: ${totalFailed}`);
//   } finally {
//     if (pool) await pool.close();
//   }
// }




// // async function runManualScraper(options = {}) {
// //   const log = options.log || console.log;
// //   const isCancelled = options.isCancelled || (() => false);

// //   const selectedCategories = [...new Set(
// //     (options.categoryNames || [])
// //       .map(category => String(category).trim())
// //       .filter(Boolean)
// //   )];

// //   if (selectedCategories.length === 0) {
// //     throw new Error('Select at least one category to scrape.');
// //   }

// //   let pool;
// //   let jobsDone = 0;
// //   let totalScraped = 0;
// //   let totalPushed = 0;
// //   let totalFailed = 0;

// //   log('Manual scraper starting...');

// //   try {
// //     pool = await getSqlPool();
// //     log('Connected to SQL');

// //     // Load live scraper config from CategoryMappings (DB-driven).
// //     // Must happen before validating selectedCategories, since the
// //     // "known categories" set now comes from the DB, not a hardcoded array.
// //     const scraperConfig = await loadScraperConfigFromDB(pool);

// //     if (scraperConfig.length === 0) {
// //       throw new Error('No category mappings found in DB. Map categories in Settings → Category Mapping first.');
// //     }

// //     const knownCategories = new Set(scraperConfig.map(entry => entry.categoryName));
// //     const unknownCategories = selectedCategories.filter(category => !knownCategories.has(category));

// //     if (unknownCategories.length > 0) {
// //       throw new Error(`Unknown scraper categories: ${unknownCategories.join(', ')}`);
// //     }

// //     const selectedSet   = new Set(selectedCategories);
// //     const scrapeEntries = scraperConfig.filter(entry => selectedSet.has(entry.categoryName));

// //     log(`Selected categories: ${selectedCategories.length}`);
// //     log(`Store/category mapping rows: ${scrapeEntries.length}`);

// //     // ── Group by storeName+slug — scrape each store page once even
// //     // if it maps to multiple selected internal categories ──────────
// //     const entryGroups = groupByStoreSlug(scrapeEntries);
// //     log(`Unique store pages to scrape: ${entryGroups.length}`);

// //     for (const group of entryGroups) {
// //       if (isCancelled()) {
// //         log(`Cancellation requested - stopping after ${jobsDone} jobs.`);
// //         break;
// //       }

// //       const resolved = resolveStoreConfig(group.storeName, group.slug);

// //       if (!resolved) {
// //         log(`Config error: ${group.storeName}/${group.slug} not found in urls.js`);
// //         log(`Affected categories: ${group.categoryNames.join(', ')}`);
// //         totalFailed++;
// //         continue;
// //       }

// //       const { store, category } = resolved;

// //       log(`Starting ${store.name}/${category.slug} -> maps to: ${group.categoryNames.join(', ')}`);

// //       clearCategoryCache(store.name, category.slug);

// //       try {
// //         const result = await scrapeCategory(store, category);

// //         log(`Scraped: ${result.saved} products | Failed: ${result.failed}`);

// //         if (result.saved === 0) {
// //           log('0 products scraped - scheduler dates not updated.');
// //           totalFailed++;
// //           continue;
// //         }

// //         totalScraped += result.saved;

// //         if (result.products?.length > 0) {
// //           const { pushed } = await pushScrapedDataToCosmos(
// //             result.products,
// //             `${store.name}/${category.slug}`,
// //             log
// //           );

// //           totalPushed += pushed;
// //         }

// //         // Update LastScrapedAt only — does NOT touch NextScrapDueAt
// //         // so the auto-scheduler's due-date logic stays unaffected.
// //         // Stamp for EVERY internal category this store/slug maps to.
// //         for (const categoryName of group.categoryNames) {
// //           await updateManualScrapedAt(pool, categoryName);
// //         }
// //         log(`LastScrapedAt updated for: ${group.categoryNames.join(', ')}`);

// //         jobsDone += group.categoryNames.length;
// //       } catch (err) {
// //         log(`Failed ${store.name}/${category.slug}: ${err.message}`);
// //         totalFailed++;
// //       }
// //     }

// //     if (jobsDone > 0) {
// //       log('Running cleanup mapper...');
// //       await runCleanupMapper(log);
// //     } else {
// //       log('No jobs completed - skipping cleanup mapper.');
// //     }

// //     log('Manual scraper finished.');
// //     log(`Jobs done: ${jobsDone}`);
// //     log(`Products scraped: ${totalScraped}`);
// //     log(`Cosmos pushed: ${totalPushed}`);
// //     log(`Failed/skipped: ${totalFailed}`);
// //   } finally {
// //     if (pool) await pool.close();
// //   }
// // }





// if (require.main === module) {
//   runScheduler().catch(err => {
//     console.error('Fatal error:', err.message);
//     process.exit(1);
//   });
// }



// module.exports = {
//   runScheduler,
//   runManualScraper,
//   getManualScraperCategories,
// };
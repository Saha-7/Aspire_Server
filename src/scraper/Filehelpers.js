// src/scraper/fileHelpers.js
// All file system helpers for the scraper.
// Centralised here so scrapeProduct, index, and scheduler
// all read/write output files the same way.

const fs   = require('fs');
const path = require('path');

/**
 * Creates a directory (and all parents) if it doesn't exist.
 */
function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

/**
 * Reads a JSON file. Returns fallback if file doesn't exist or is corrupt.
 */
function readJson(filePath, fallback) {
  if (!fs.existsSync(filePath)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (_) {
    return fallback;
  }
}

/**
 * Writes data as pretty-printed JSON to filePath.
 */
function writeJson(filePath, data) {
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
}

/**
 * Returns all output file paths for a given store + category slug.
 * This is the single source of truth for the output folder structure.
 *
 * output/
 *   <storeName>/
 *     <categorySlug>/
 *       collected_urls.json   ← all product URLs found during listing crawl
 *       visited.json          ← URLs already scraped (resume support)
 *       products_full.json    ← full scraped data for every product
 *       products_prices.json  ← lightweight price-only extract
 */
// The Function App's code folder is read-only (run-from-package), so there the
// scratch files go to the temp folder. SCRAPER_OUTPUT_DIR overrides both.
function getOutputRoot() {
  if (process.env.SCRAPER_OUTPUT_DIR) return process.env.SCRAPER_OUTPUT_DIR;
  if (process.env.FUNCTIONS_WORKER_RUNTIME) return path.join(require('os').tmpdir(), 'aspire-scraper-output');
  return 'output';
}

function getPaths(storeName, categorySlug) {
  const dir = path.join(getOutputRoot(), storeName, categorySlug);
  return {
    dir,
    urlsCache   : path.join(dir, 'collected_urls.json'),
    visitedCache: path.join(dir, 'visited.json'),
    fullOutput  : path.join(dir, 'products_full.json'),
    priceOutput : path.join(dir, 'products_prices.json'),
  };
}

/**
 * Appends a single product object to products_full.json.
 * Used during scraping so each product is saved immediately —
 * crash-safe, no data loss on interruption.
 *
 * FIX: previously pushed unconditionally, so if the same product URL
 * was ever handed to this function twice in one run (pagination
 * re-visiting a URL, a listing page re-sorting between fetches, etc.)
 * it recorded the product twice — the direct mechanism behind
 * duplicate SKU rows showing up in ScrapeRunStats/ScrapeRunSkuMatches
 * (e.g. vishal's Power Supply category scraping to ~2x its real count).
 * Now skips (and overwrites in place) if this URL was already saved
 * this run, instead of appending a second copy.
 */
function appendProduct(fullOutputPath, product) {
  const existing = readJson(fullOutputPath, []);

  const dupeIndex = existing.findIndex(p => p.url === product.url);

  if (dupeIndex !== -1) {
    existing[dupeIndex] = product; // keep the latest scrape of this URL, don't duplicate
  } else {
    existing.push(product);
  }

  writeJson(fullOutputPath, existing);
}

/**
 * Rebuilds products_prices.json from products_full.json.
 * Called after every appendProduct so the price file stays in sync.
 * Price file is a lightweight extract — only fields needed for SQL mapping.
 */
function rebuildPriceFile(fullOutputPath, priceOutputPath) {
  const all = readJson(fullOutputPath, []);
  const prices = all.map(p => ({
    store         : p.store,
    sku           : p.sku,
    model         : p.model,
    modelNumber   : p.modelNumber,
    productCode   : p.productCode,
    name          : p.name,
    category      : p.category,
    salePrice     : p.salePrice,
    originalPrice : p.originalPrice,
    stockStatus   : p.stockStatus,
    discountBadge : p.discountBadge,
    partId        : p.partId,
    partId2       : p.partId2,
    lowestPrice   : p.lowestPrice,
    retailerPrices: p.retailerPrices,
    tags          : p.tags,
    url           : p.url,
    scrapedAt     : p.scrapedAt,
    scrapedVia    : p.scrapedVia,
  }));
  writeJson(priceOutputPath, prices);
}

module.exports = {
  ensureDir,
  readJson,
  writeJson,
  getPaths,
  appendProduct,
  rebuildPriceFile,
};

































// // src/scraper/fileHelpers.js
// // All file system helpers for the scraper.
// // Centralised here so scrapeProduct, index, and scheduler
// // all read/write output files the same way.

// const fs   = require('fs');
// const path = require('path');

// /**
//  * Creates a directory (and all parents) if it doesn't exist.
//  */
// function ensureDir(dir) {
//   if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
// }

// /**
//  * Reads a JSON file. Returns fallback if file doesn't exist or is corrupt.
//  */
// function readJson(filePath, fallback) {
//   if (!fs.existsSync(filePath)) return fallback;
//   try {
//     return JSON.parse(fs.readFileSync(filePath, 'utf8'));
//   } catch (_) {
//     return fallback;
//   }
// }

// /**
//  * Writes data as pretty-printed JSON to filePath.
//  */
// function writeJson(filePath, data) {
//   fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
// }

// /**
//  * Returns all output file paths for a given store + category slug.
//  * This is the single source of truth for the output folder structure.
//  *
//  * output/
//  *   <storeName>/
//  *     <categorySlug>/
//  *       collected_urls.json   ← all product URLs found during listing crawl
//  *       visited.json          ← URLs already scraped (resume support)
//  *       products_full.json    ← full scraped data for every product
//  *       products_prices.json  ← lightweight price-only extract
//  */
// function getPaths(storeName, categorySlug) {
//   const dir = path.join('output', storeName, categorySlug);
//   return {
//     dir,
//     urlsCache   : path.join(dir, 'collected_urls.json'),
//     visitedCache: path.join(dir, 'visited.json'),
//     fullOutput  : path.join(dir, 'products_full.json'),
//     priceOutput : path.join(dir, 'products_prices.json'),
//   };
// }

// /**
//  * Appends a single product object to products_full.json.
//  * Used during scraping so each product is saved immediately —
//  * crash-safe, no data loss on interruption.
//  */
// function appendProduct(fullOutputPath, product) {
//   const existing = readJson(fullOutputPath, []);
//   existing.push(product);
//   writeJson(fullOutputPath, existing);
// }

// /**
//  * Rebuilds products_prices.json from products_full.json.
//  * Called after every appendProduct so the price file stays in sync.
//  * Price file is a lightweight extract — only fields needed for SQL mapping.
//  */
// function rebuildPriceFile(fullOutputPath, priceOutputPath) {
//   const all = readJson(fullOutputPath, []);
//   const prices = all.map(p => ({
//     store         : p.store,
//     sku           : p.sku,
//     model         : p.model,
//     modelNumber   : p.modelNumber,
//     productCode   : p.productCode,
//     name          : p.name,
//     category      : p.category,
//     salePrice     : p.salePrice,
//     originalPrice : p.originalPrice,
//     stockStatus   : p.stockStatus,
//     discountBadge : p.discountBadge,
//     partId        : p.partId,
//     partId2       : p.partId2,
//     lowestPrice   : p.lowestPrice,
//     retailerPrices: p.retailerPrices,
//     tags          : p.tags,
//     url           : p.url,
//     scrapedAt     : p.scrapedAt,
//     scrapedVia    : p.scrapedVia,
//   }));
//   writeJson(priceOutputPath, prices);
// }

// module.exports = {
//   ensureDir,
//   readJson,
//   writeJson,
//   getPaths,
//   appendProduct,
//   rebuildPriceFile,
// };






































// // src/scraper/fileHelpers.js
// // All file system helpers for the scraper.
// // Centralised here so scrapeProduct, index, and scheduler
// // all read/write output files the same way.

// const fs   = require('fs');
// const path = require('path');

// /**
//  * Creates a directory (and all parents) if it doesn't exist.
//  */
// function ensureDir(dir) {
//   if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
// }

// /**
//  * Reads a JSON file. Returns fallback if file doesn't exist or is corrupt.
//  */
// function readJson(filePath, fallback) {
//   if (!fs.existsSync(filePath)) return fallback;
//   try {
//     return JSON.parse(fs.readFileSync(filePath, 'utf8'));
//   } catch (_) {
//     return fallback;
//   }
// }

// /**
//  * Writes data as pretty-printed JSON to filePath.
//  */
// function writeJson(filePath, data) {
//   fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
// }

// /**
//  * Returns all output file paths for a given store + category slug.
//  * This is the single source of truth for the output folder structure.
//  *
//  * output/
//  *   <storeName>/
//  *     <categorySlug>/
//  *       collected_urls.json   ← all product URLs found during listing crawl
//  *       visited.json          ← URLs already scraped (resume support)
//  *       products_full.json    ← full scraped data for every product
//  *       products_prices.json  ← lightweight price-only extract
//  */
// function getPaths(storeName, categorySlug) {
//   const dir = path.join('output', storeName, categorySlug);
//   return {
//     dir,
//     urlsCache   : path.join(dir, 'collected_urls.json'),
//     visitedCache: path.join(dir, 'visited.json'),
//     fullOutput  : path.join(dir, 'products_full.json'),
//     priceOutput : path.join(dir, 'products_prices.json'),
//   };
// }

// /**
//  * Appends a single product object to products_full.json.
//  * Used during scraping so each product is saved immediately —
//  * crash-safe, no data loss on interruption.
//  */
// function appendProduct(fullOutputPath, product) {
//   const existing = readJson(fullOutputPath, []);
//   existing.push(product);
//   writeJson(fullOutputPath, existing);
// }

// /**
//  * Rebuilds products_prices.json from products_full.json.
//  * Called after every appendProduct so the price file stays in sync.
//  * Price file is a lightweight extract — only fields needed for SQL mapping.
//  */
// function rebuildPriceFile(fullOutputPath, priceOutputPath) {
//   const all = readJson(fullOutputPath, []);
//   const prices = all.map(p => ({
//     store         : p.store,
//     sku           : p.sku,
//     model         : p.model,
//     modelNumber   : p.modelNumber,
//     productCode   : p.productCode,
//     name          : p.name,
//     category      : p.category,
//     salePrice     : p.salePrice,
//     originalPrice : p.originalPrice,
//     stockStatus   : p.stockStatus,
//     discountBadge : p.discountBadge,
//     partId        : p.partId,
//     partId2       : p.partId2,
//     lowestPrice   : p.lowestPrice,
//     retailerPrices: p.retailerPrices,
//     tags          : p.tags,
//     url           : p.url,
//     scrapedAt     : p.scrapedAt,
//     scrapedVia    : p.scrapedVia,
//   }));
//   writeJson(priceOutputPath, prices);
// }

// module.exports = {
//   ensureDir,
//   readJson,
//   writeJson,
//   getPaths,
//   appendProduct,
//   rebuildPriceFile,
// };

































// // // src/scraper/fileHelpers.js
// // // All file system helpers for the scraper.
// // // Centralised here so scrapeProduct, index, and scheduler
// // // all read/write output files the same way.

// // const fs   = require('fs');
// // const path = require('path');

// // /**
// //  * Creates a directory (and all parents) if it doesn't exist.
// //  */
// // function ensureDir(dir) {
// //   if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
// // }

// // /**
// //  * Reads a JSON file. Returns fallback if file doesn't exist or is corrupt.
// //  */
// // function readJson(filePath, fallback) {
// //   if (!fs.existsSync(filePath)) return fallback;
// //   try {
// //     return JSON.parse(fs.readFileSync(filePath, 'utf8'));
// //   } catch (_) {
// //     return fallback;
// //   }
// // }

// // /**
// //  * Writes data as pretty-printed JSON to filePath.
// //  */
// // function writeJson(filePath, data) {
// //   fs.writeFileSync(filePath, JSON.stringify(data, null, 2));
// // }

// // /**
// //  * Returns all output file paths for a given store + category slug.
// //  * This is the single source of truth for the output folder structure.
// //  *
// //  * output/
// //  *   <storeName>/
// //  *     <categorySlug>/
// //  *       collected_urls.json   ← all product URLs found during listing crawl
// //  *       visited.json          ← URLs already scraped (resume support)
// //  *       products_full.json    ← full scraped data for every product
// //  *       products_prices.json  ← lightweight price-only extract
// //  */
// // function getPaths(storeName, categorySlug) {
// //   const dir = path.join('output', storeName, categorySlug);
// //   return {
// //     dir,
// //     urlsCache   : path.join(dir, 'collected_urls.json'),
// //     visitedCache: path.join(dir, 'visited.json'),
// //     fullOutput  : path.join(dir, 'products_full.json'),
// //     priceOutput : path.join(dir, 'products_prices.json'),
// //   };
// // }

// // /**
// //  * Appends a single product object to products_full.json.
// //  * Used during scraping so each product is saved immediately —
// //  * crash-safe, no data loss on interruption.
// //  */
// // function appendProduct(fullOutputPath, product) {
// //   const existing = readJson(fullOutputPath, []);
// //   existing.push(product);
// //   writeJson(fullOutputPath, existing);
// // }

// // /**
// //  * Rebuilds products_prices.json from products_full.json.
// //  * Called after every appendProduct so the price file stays in sync.
// //  * Price file is a lightweight extract — only fields needed for SQL mapping.
// //  */
// // function rebuildPriceFile(fullOutputPath, priceOutputPath) {
// //   const all = readJson(fullOutputPath, []);
// //   const prices = all.map(p => ({
// //     store         : p.store,
// //     sku           : p.sku,
// //     model         : p.model,
// //     modelNumber   : p.modelNumber,
// //     productCode   : p.productCode,
// //     name          : p.name,
// //     category      : p.category,
// //     salePrice     : p.salePrice,
// //     originalPrice : p.originalPrice,
// //     stockStatus   : p.stockStatus,
// //     discountBadge : p.discountBadge,
// //     partId        : p.partId,
// //     partId2       : p.partId2,
// //     lowestPrice   : p.lowestPrice,
// //     retailerPrices: p.retailerPrices,
// //     tags          : p.tags,
// //     url           : p.url,
// //     scrapedAt     : p.scrapedAt,
// //     scrapedVia    : p.scrapedVia,
// //   }));
// //   writeJson(priceOutputPath, prices);
// // }

// // module.exports = {
// //   ensureDir,
// //   readJson,
// //   writeJson,
// //   getPaths,
// //   appendProduct,
// //   rebuildPriceFile,
// // };

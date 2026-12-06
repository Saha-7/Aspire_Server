// scripts/_readonly_helpers.js
// Shared bits for the READ-ONLY check scripts (sku_preview.js,
// push_lookup_check.js). They never write to any database or to Shopify.

const fs   = require('node:fs');
const path = require('node:path');

// Send log() lines to the console only, so a preview run does not end up in
// the production blob logs and look like a real sync. Must be called BEFORE
// any src/ module is required.
function useConsoleLogger() {
  const blobLoggerPath = path.resolve(__dirname, '../blobLogger.js');
  require.cache[blobLoggerPath] = {
    id: blobLoggerPath, filename: blobLoggerPath, loaded: true,
    exports: {
      log: (level, mod, fn, msg) => console.log(`[${level}] ${mod} › ${fn} › ${msg}`),
      flush: async () => {},
    },
  };
}

function csvCell(v) {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) v = v.toISOString().slice(0, 10);
  const s = String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// Writes rows (array of objects) as CSV with a UTF-8 BOM so Excel shows ™ and
// Greek letters correctly. Returns the file path.
function writeCsv(dir, name, rows) {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  const cols = rows.length ? Object.keys(rows[0]) : ['(no rows)'];
  const lines = [cols.join(',')].concat(rows.map(r => cols.map(c => csvCell(r[c])).join(',')));
  fs.writeFileSync(file, '\uFEFF' + lines.join('\r\n') + '\r\n', 'utf8');
  return file;
}

function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
}

module.exports = { useConsoleLogger, writeCsv, timestamp };

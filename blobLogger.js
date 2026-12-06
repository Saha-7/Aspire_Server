// blobLogger.js
// ─────────────────────────────────────────────────────────────
// Buffers log lines and appends them to hourly blobs in Azure Blob Storage:
//   <container>/<yyyy-mm-dd>/aspire-log-<yyyymmdd>-<hh>.log   (UTC hour)
// Every line is also printed to the console.
//
// CHANGE (Dec 2026) — logs were often only partly captured. Fixed:
//   1. The final flush() (e.g. at the end of an Azure Function run) used to do
//      NOTHING if the 10-second timer's flush was still busy, so the last lines
//      were lost when the Function host paused. flush() now waits for a running
//      flush and then writes whatever is left.
//   2. The API, the Function App and local runs all write to the same hourly
//      blob. "exists() → create()" let two processes both create the blob at
//      the start of an hour, and the second create ERASED what the first had
//      written. Now createIfNotExists() is used (never overwrites).
//   3. Azure accepts at most 4 MiB per appendBlock. A bigger batch failed on
//      every retry and blocked all logging. Batches are now split into chunks.
//   4. The buffer is capped (oldest lines dropped, with a notice) so a long
//      storage outage cannot use up memory.
//   5. Each line goes to the blob of the hour it was LOGGED in (not flushed).
//      Hours are UTC everywhere (Azure was already UTC; local runs used local
//      time and created differently named blobs).
//   6. Missing AZURE_BLOB_LOG_* settings no longer crash the app at start-up;
//      lines then go to the console only.
//   7. The flush timer no longer keeps a script alive; pending lines are
//      flushed before a normal exit and on SIGTERM / SIGINT, and the process
//      then exits (unless another part of the app handles that signal).
//   8. Every line now says WHICH app wrote it (all apps share one hourly blob):
//        <time> || <LEVEL> || <source> || <file> || <function> || <message>
//      source = "func" (Azure Function App), "api" (App Service) or
//      "local-<computer name>" (someone running the code locally). Can be
//      overridden with the LOG_SOURCE app setting.
// The log() / flush() API is unchanged.
// ─────────────────────────────────────────────────────────────

require('dotenv').config();

const { BlobServiceClient } = require('@azure/storage-blob');

const connectionString = process.env.AZURE_BLOB_LOG_CONNECTION_STRING;
const containerName    = process.env.AZURE_BLOB_LOG_CONTAINER;
const PREFIX            = 'aspire-log';
const FLUSH_INTERVAL_MS = 10000;
const MAX_APPEND_BYTES  = 4 * 1024 * 1024 - 64 * 1024; // Azure limit is 4 MiB per append block
const MAX_BUFFER_LINES  = 50000;                       // ~ a long outage's worth of lines
const MAX_LINE_CHARS    = 32 * 1024;                   // one giant message can't fill a block

// Which app is writing. Azure sets FUNCTIONS_WORKER_RUNTIME only in a Function
// App, and WEBSITE_SITE_NAME in every App Service / Function App.
const SOURCE = process.env.LOG_SOURCE
  || (process.env.FUNCTIONS_WORKER_RUNTIME ? 'func'
    : process.env.WEBSITE_SITE_NAME ? 'api'
    : `local-${require('os').hostname()}`);

let containerClient = null;
if (connectionString && containerName) {
  try {
    containerClient = BlobServiceClient.fromConnectionString(connectionString).getContainerClient(containerName);
  } catch (err) {
    console.error('Blob logging disabled (bad connection string):', err.message);
  }
} else {
  console.warn('Blob logging disabled: AZURE_BLOB_LOG_CONNECTION_STRING / AZURE_BLOB_LOG_CONTAINER not set. Logging to console only.');
}

let buffer = [];             // [{ blobName, text }]
let dropped = 0;             // lines dropped because the buffer was full
let flushPromise = null;     // the flush that is running right now, if any
const createdBlobs = new Set();

function pad(n) { return String(n).padStart(2, '0'); }

// Blob for the UTC hour of the given date.
function blobNameFor(d) {
  const yyyy = d.getUTCFullYear();
  const mm   = pad(d.getUTCMonth() + 1);
  const dd   = pad(d.getUTCDate());
  const hh   = pad(d.getUTCHours());
  return `${yyyy}-${mm}-${dd}/${PREFIX}-${yyyy}${mm}${dd}-${hh}.log`;
}

function trimBuffer() {
  if (buffer.length > MAX_BUFFER_LINES) {
    const extra = buffer.length - MAX_BUFFER_LINES;
    buffer.splice(0, extra);
    dropped += extra;
  }
}

function log(level, moduleName, funcName, message) {
  const now = new Date();
  let msg = String(message);
  if (msg.length > MAX_LINE_CHARS) msg = msg.slice(0, MAX_LINE_CHARS) + ` …[truncated ${msg.length - MAX_LINE_CHARS} chars]`;
  const line = `${now.toISOString()} || ${level} || ${SOURCE} || ${moduleName} || ${funcName} || ${msg}`;
  buffer.push({ blobName: blobNameFor(now), text: line });
  trimBuffer();
  // still mirror to console so local `npm run dev` behavior is unchanged
  console.log(line);
}

// Group lines into chunks of one blob each, every chunk below the size limit.
function toChunks(entries) {
  const chunks = [];
  let cur = null;
  for (const e of entries) {
    const piece = e.text + '\n';
    const bytes = Buffer.byteLength(piece);
    if (!cur || cur.blobName !== e.blobName || cur.bytes + bytes > MAX_APPEND_BYTES) {
      cur = { blobName: e.blobName, entries: [], content: '', bytes: 0 };
      chunks.push(cur);
    }
    cur.entries.push(e);
    cur.content += piece;
    cur.bytes += bytes;
  }
  return chunks;
}

async function appendChunk(chunk) {
  const client = containerClient.getAppendBlobClient(chunk.blobName);
  if (!createdBlobs.has(chunk.blobName)) {
    await client.createIfNotExists();   // never overwrites another process's blob
    createdBlobs.add(chunk.blobName);
  }
  try {
    await client.appendBlock(chunk.content, chunk.bytes);
  } catch (err) {
    // Blob was removed (e.g. by retention) after we created it: create once more.
    if (err && (err.statusCode === 404 || err.code === 'BlobNotFound')) {
      createdBlobs.delete(chunk.blobName);
      await client.createIfNotExists();
      createdBlobs.add(chunk.blobName);
      await client.appendBlock(chunk.content, chunk.bytes);
    } else {
      throw err;
    }
  }
}

async function writeBuffered() {
  const entries = buffer.splice(0, buffer.length);
  if (dropped > 0) {
    const now = new Date();
    entries.unshift({
      blobName: blobNameFor(now),
      text: `${now.toISOString()} || WARN || ${SOURCE} || blobLogger.js || flush || ${dropped} log line(s) were dropped because Blob Storage could not be reached for a long time`,
    });
    dropped = 0;
  }
  const chunks = toChunks(entries);
  for (let i = 0; i < chunks.length; i++) {
    try {
      await appendChunk(chunks[i]);
    } catch (err) {
      console.error('Blob flush failed, requeueing lines:', err.message);
      // Put back this chunk and everything after it (in order); written chunks are NOT repeated.
      const rest = chunks.slice(i).flatMap(c => c.entries);
      buffer = rest.concat(buffer);
      trimBuffer();
      return;
    }
  }
}

// Writes every buffered line. If a flush is already running, waits for it and
// then writes the lines that arrived meanwhile — so `await flush()` at the end
// of a run really means "everything logged so far has been sent".
function flush() {
  if (flushPromise) {
    return flushPromise.then(() => (buffer.length ? flush() : undefined));
  }
  if (!containerClient || buffer.length === 0) {
    if (!containerClient) buffer = []; // console-only mode: nothing to send
    return Promise.resolve();
  }
  flushPromise = writeBuffered()
    .catch(err => console.error('Blob flush error:', err.message))
    .finally(() => { flushPromise = null; });
  return flushPromise;
}

const intervalHandle = setInterval(() => { flush(); }, FLUSH_INTERVAL_MS);
intervalHandle.unref(); // the timer alone must not keep a script running

// Normal end of a script: send what is left.
process.on('beforeExit', () => { if (buffer.length) flush(); });

// Make sure buffered lines aren't lost if the app shuts down.
async function onSignal(signal) {
  clearInterval(intervalHandle);
  await flush();
  // If nothing else handles this signal, finish shutting down (Node does not
  // exit on its own once a signal listener exists).
  if (process.listenerCount(signal) === 1) process.exit(signal === 'SIGINT' ? 130 : 143);
}
process.on('SIGTERM', () => onSignal('SIGTERM'));
process.on('SIGINT',  () => onSignal('SIGINT'));

// Test-only hooks (used by tests/blobLogger.test.js with a fake blob client).
function _setContainerClientForTests(client) {
  containerClient = client;
  buffer = []; dropped = 0; flushPromise = null; createdBlobs.clear();
}
function _bufferSizeForTests() { return buffer.length; }

module.exports = {
  log, flush,
  _setContainerClientForTests, _bufferSizeForTests,
  MAX_APPEND_BYTES, MAX_BUFFER_LINES, SOURCE,
};

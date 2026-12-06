// tests/blobLogger.test.js
// Tests for blobLogger.js with a FAKE blob client — nothing is sent to Azure.
// Run:  node --test tests/        (from the Backend folder)

const test   = require('node:test');
const assert = require('node:assert/strict');

// No real storage account: start in console-only mode, then inject a fake.
process.env.AZURE_BLOB_LOG_CONNECTION_STRING = ''; // dotenv never overrides an existing variable
process.env.LOG_SOURCE = 'test';
const realLog = console.log, realErr = console.error, realWarn = console.warn;
console.log = () => {}; console.error = () => {}; console.warn = () => {};
const logger = require('../blobLogger.js');
test.after(() => { console.log = realLog; console.error = realErr; console.warn = realWarn; });

const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// Fake container: blobs Map(name -> text). Behaves like Azure for what we use.
function fakeContainer({ appendDelayMs = 0 } = {}) {
  const blobs = new Map();
  const state = { blobs, appendCalls: [], failAppends: 0, createCalls: 0 };
  state.client = {
    getAppendBlobClient(name) {
      return {
        async create() { throw new Error('create() must not be used: it overwrites an existing blob'); },
        async createIfNotExists() { state.createCalls++; if (!blobs.has(name)) blobs.set(name, ''); },
        async appendBlock(content, len) {
          if (appendDelayMs) await sleep(appendDelayMs);
          if (state.failAppends > 0) { state.failAppends--; throw new Error('simulated storage outage'); }
          if (len > 4 * 1024 * 1024) throw new Error('block too large');
          if (!blobs.has(name)) { const e = new Error('BlobNotFound'); e.statusCode = 404; throw e; }
          state.appendCalls.push({ name, len });
          blobs.set(name, blobs.get(name) + content);
        },
      };
    },
  };
  return state;
}
const allText = (s) => [...s.blobs.values()].join('');
const lineCount = (s, re) => allText(s).split('\n').filter(l => re.test(l)).length;

test('final flush waits for a running flush and sends the lines logged meanwhile', async () => {
  const s = fakeContainer({ appendDelayMs: 50 });
  logger._setContainerClientForTests(s.client);
  logger.log('INFO', 't', 'f', 'line-1');
  const timerFlush = logger.flush();           // like the 10-second timer
  logger.log('INFO', 't', 'f', 'line-2');      // logged while that flush is busy
  await logger.flush();                        // like `await blob.flush()` at the end of a Function run
  await timerFlush;
  assert.match(allText(s), /line-1/);
  assert.match(allText(s), /line-2/);
  assert.equal(logger._bufferSizeForTests(), 0);
});

test('the hourly blob is created with createIfNotExists, never overwritten', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  logger.log('INFO', 't', 'f', 'mine');
  await logger.flush();
  // Another process writes to the same hourly blob:
  const [blobName] = [...s.blobs.keys()];
  s.blobs.set(blobName, 'OTHER-PROCESS-LINE\n' + s.blobs.get(blobName));
  logger._setContainerClientForTests(s.client); // a fresh process: has not created anything yet
  logger.log('INFO', 't', 'f', 'second');
  await logger.flush();
  assert.match(s.blobs.get(blobName), /OTHER-PROCESS-LINE/);
  assert.match(s.blobs.get(blobName), /mine[\s\S]*second/);
});

test('a big batch is split into blocks below the 4 MiB limit', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  const big = 'x'.repeat(30000);
  for (let i = 0; i < 400; i++) logger.log('INFO', 't', 'f', `${i} ${big}`);   // ~12 MB
  await logger.flush();
  assert.ok(s.appendCalls.length >= 3, `expected several blocks, got ${s.appendCalls.length}`);
  for (const c of s.appendCalls) assert.ok(c.len <= logger.MAX_APPEND_BYTES);
  assert.equal(lineCount(s, /\|\| INFO \|\| test \|\| t \|\| f \|\|/), 400);
});

test('a failed write is retried later, in order, without duplicates', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  for (let i = 1; i <= 3; i++) logger.log('INFO', 't', 'f', `n${i}`);
  s.failAppends = 1;
  await logger.flush();                       // fails, lines go back to the buffer
  assert.equal(logger._bufferSizeForTests(), 3);
  logger.log('INFO', 't', 'f', 'n4');
  await logger.flush();                       // succeeds
  const text = allText(s);
  assert.match(text, /n1[\s\S]*n2[\s\S]*n3[\s\S]*n4/);
  for (const n of ['n1', 'n2', 'n3', 'n4']) assert.equal(lineCount(s, new RegExp(`\\|\\| ${n}$`)), 1);
});

test('the buffer is capped during a long outage and the drop is reported', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  const total = logger.MAX_BUFFER_LINES + 25;
  for (let i = 0; i < total; i++) logger.log('INFO', 't', 'f', `m${i}`);
  assert.equal(logger._bufferSizeForTests(), logger.MAX_BUFFER_LINES);
  await logger.flush();
  assert.equal(lineCount(s, /25 log line\(s\) were dropped/), 1);
  assert.equal(lineCount(s, /\|\| m0$/), 0);                 // oldest dropped
  assert.equal(lineCount(s, new RegExp(`\\|\\| m${total - 1}$`)), 1); // newest kept
});

test('a blob deleted after creation is created again', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  logger.log('INFO', 't', 'f', 'a');
  await logger.flush();
  s.blobs.clear();                            // e.g. removed by a retention policy
  logger.log('INFO', 't', 'f', 'b');
  await logger.flush();
  assert.match(allText(s), /\|\| b\n/);
});

test('very long messages are truncated', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  logger.log('INFO', 't', 'f', 'y'.repeat(100000));
  await logger.flush();
  assert.match(allText(s), /truncated 67232 chars/);
});

test('every line says which app wrote it', async () => {
  const s = fakeContainer();
  logger._setContainerClientForTests(s.client);
  logger.log('ERROR', 'api_server.js', 'requestLogger', 'POST /api/x 500 12ms');
  await logger.flush();
  assert.match(allText(s), /^\S+Z \|\| ERROR \|\| test \|\| api_server\.js \|\| requestLogger \|\| POST \/api\/x 500 12ms\n$/);
});

test('without a storage account, log() still works (console only)', async () => {
  logger._setContainerClientForTests(null);
  logger.log('INFO', 't', 'f', 'console only');
  await logger.flush();
  assert.equal(logger._bufferSizeForTests(), 0);
});

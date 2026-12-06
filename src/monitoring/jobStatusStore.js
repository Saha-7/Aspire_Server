// src/monitoring/jobStatusStore.js
// ─────────────────────────────────────────────────────────────
// One small JSON file per background job in the EXISTING log storage account:
//   <AZURE_BLOB_LOG_CONTAINER>/job-status/<job>.json
// (JOB_STATUS_CONTAINER overrides the container.) No database tables needed.
//
// update(job, fn) reads the blob, applies fn(prev) and writes it back only if the
// blob did not change in between (ETag check); on a clash it retries.
// Nothing here throws: without AZURE_BLOB_LOG_CONNECTION_STRING it is a no-op.
// ─────────────────────────────────────────────────────────────

const PREFIX = 'job-status/';

let _container = null;

function getContainer(env = process.env) {
  if (_container) return _container;
  const conn = env.AZURE_BLOB_LOG_CONNECTION_STRING;
  const name = env.JOB_STATUS_CONTAINER || env.AZURE_BLOB_LOG_CONTAINER;
  if (!conn || !name) return null;
  const { BlobServiceClient } = require('@azure/storage-blob');
  _container = BlobServiceClient.fromConnectionString(conn).getContainerClient(name);
  return _container;
}

const blobName = (job) => `${PREFIX}${String(job).replace(/[^a-z0-9_-]/gi, '_')}.json`;

async function streamToString(stream) {
  const chunks = [];
  for await (const c of stream) chunks.push(typeof c === 'string' ? Buffer.from(c) : c);
  return Buffer.concat(chunks).toString('utf8');
}

/** @returns { data, etag } — data null when the blob does not exist yet */
async function readWithEtag(container, job) {
  const blob = container.getBlockBlobClient(blobName(job));
  try {
    const res = await blob.download();
    const text = await streamToString(res.readableStreamBody);
    let data = null;
    try { data = JSON.parse(text); } catch (_) { data = null; }
    return { data, etag: res.etag };
  } catch (err) {
    if (err.statusCode === 404) return { data: null, etag: null };
    throw err;
  }
}

async function read(job, { container = getContainer() } = {}) {
  if (!container) return null;
  try { return (await readWithEtag(container, job)).data; }
  catch (_) { return null; }
}

/**
 * @param fn (prev) => next  (prev null for a new job). Return undefined to skip writing.
 * @returns { ok, data, reason? }
 */
async function update(job, fn, { container = getContainer(), attempts = 4 } = {}) {
  if (!container) return { ok: false, reason: 'not-configured', data: null };
  for (let i = 0; i < attempts; i++) {
    try {
      const { data, etag } = await readWithEtag(container, job);
      const next = await fn(data);
      if (next === undefined) return { ok: true, data };
      const body = JSON.stringify(next);
      await container.getBlockBlobClient(blobName(job)).upload(body, Buffer.byteLength(body), {
        conditions: etag ? { ifMatch: etag } : { ifNoneMatch: '*' },
        blobHTTPHeaders: { blobContentType: 'application/json' },
      });
      return { ok: true, data: next };
    } catch (err) {
      const clash = err.statusCode === 412 || err.statusCode === 409;
      if (!clash || i === attempts - 1) return { ok: false, reason: err.message, data: null };
      await new Promise(r => setTimeout(r, 200 * (i + 1)));
    }
  }
  return { ok: false, reason: 'too many write clashes', data: null };
}

module.exports = { read, update, blobName, getContainer, _reset: () => { _container = null; } };

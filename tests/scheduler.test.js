// tests/scheduler.test.js
// runScheduler() end to end against a FAKE SQL connection: no Azure, no Bright Data.
// Run: node --test tests/

const test   = require('node:test');
const assert = require('node:assert/strict');
const path   = require('path');

process.env.db_serverendpoint = process.env.db_serverendpoint || 'dummy';
process.env.db_zoho = process.env.db_zoho || 'dummy';
process.env.db_returns = process.env.db_returns || 'dummy';
process.env.COSMOS_CONNECTION_STRING = '';

const blobPath = path.resolve(__dirname, '../blobLogger.js');
require.cache[blobPath] = { id: blobPath, filename: blobPath, loaded: true,
  exports: { log: () => {}, flush: async () => {} } };

const sql = require('mssql');
const identity = require('@azure/identity');
identity.AzureCliCredential.prototype.getToken = async () => ({ token: 'fake', expiresOnTimestamp: Date.now() + 3_600_000 });

// Fake pool: answers by matching the SQL text.
function installFakeSql(handlers) {
  const queries = [];
  const pool = {
    connected: true,
    async close() { this.connected = false; },
    request() {
      const inputs = {};
      return {
        input(n, _t, v) { inputs[n] = v; return this; },
        async query(text) {
          queries.push(text);
          for (const [re, fn] of handlers) if (re.test(text)) return { recordset: fn(inputs) };
          throw new Error(`unexpected query: ${text.slice(0, 80)}`);
        },
      };
    },
  };
  sql.connect = async () => { pool.connected = true; return pool; };
  return queries;
}

const { runScheduler } = require('../src/scheduler/index');
const quiet = () => {};

test('global switch OFF → returns "disabled" without locking or scraping', async () => {
  const queries = installFakeSql([
    [/FROM AppSettings WHERE SettingKey = @Key/, () => [{ SettingValue: 'false' }]],
  ]);
  const r = await runScheduler({ log: quiet });
  assert.equal(r.status, 'disabled');
  assert.equal(queries.length, 1);
});

test('lock held by a manual run → returns "locked" and scrapes nothing', async () => {
  const queries = installFakeSql([
    // lock query first: it also contains a SELECT on AppSettings
    [/UPDATE AppSettings\s+SET SettingValue = @Value/, () => [{ acquired: 0, current: 'manual|2099-01-01T00:00:00' }]],
    [/SELECT SettingValue FROM AppSettings WHERE SettingKey = @Key/, () => [{ SettingValue: 'true' }]],
  ]);
  const r = await runScheduler({ log: quiet });
  assert.equal(r.status, 'locked');
  assert.ok(!queries.some(q => /CategoryMappings/.test(q)));
});

test('ON but every category switched off → "nothing-due", lock released', async () => {
  const queries = installFakeSql([
    [/UPDATE AppSettings\s+SET SettingValue = @Value/, () => [{ acquired: 1, current: '' }]],
    [/SET SettingValue = ''/, () => []],
    [/SELECT SettingValue FROM AppSettings WHERE SettingKey = @Key/, () => [{ SettingValue: 'true' }]],
    [/FROM CategoryMappings/, () => [{ categoryName: 'RAM', storeName: 'vedant', slug: 'ram' }]],
    [/FROM CategorySettings/, () => [{ CategoryName: 'RAM', IsScrapEnabled: false, ScrapFreqDays: 7, NextScrapDueAt: null }]],
  ]);
  const r = await runScheduler({ log: quiet });
  assert.equal(r.status, 'nothing-due');
  assert.equal(r.paused, 1);
  assert.ok(queries.some(q => /SET SettingValue = ''/.test(q)), 'lock must be released');
});

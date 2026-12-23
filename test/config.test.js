'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-config-'));
const configFile = path.join(tmpDir, 'wa-bot.config.json');
const keysFile = path.join(tmpDir, '.wa-bot-keys.json');
process.env.WA_BOT_CONFIG = configFile;
process.env.WA_BOT_KEYS_FILE = keysFile;
process.env.WA_BOT_NO_PRETTY = '1';

const testWebKey = 'a'.repeat(64);
const testApiKey = 'b'.repeat(64);
fs.writeFileSync(keysFile, JSON.stringify({ webuiApiKey: testWebKey, apiApiKey: testApiKey }));

const config = require('../config');

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('config file is created without API keys and keys are read from the keys file', () => {
  assert.equal(fs.existsSync(configFile), true);
  const cfg = config.getConfig();
  assert.equal(cfg.webui.enabled, false);
  assert.equal(cfg.api.enabled, false);
  assert.equal('apiKey' in cfg.webui, false);
  assert.equal('apiKey' in cfg.api, false);
  const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal('apiKey' in onDisk.webui, false);
  assert.equal('apiKey' in onDisk.api, false);
  assert.deepEqual(config.getKeys(), { webuiApiKey: testWebKey, apiApiKey: testApiKey });
});

test('sanitizeConfig normalizes paths/ports, strips unknown fields and ignores apiKey', () => {
  const fallback = config.getConfig();
  const result = config.sanitizeConfig({
    ownerJid: ' 123@s.whatsapp.net ',
    extra: 'ignored',
    groupApproval: { enabled: false, other: 1 },
    webui: { enabled: true, host: '', port: 99999, basePath: 'panel/', apiKey: 'should-be-dropped' },
    api: { enabled: true, port: '4000', basePath: 'v1/api/', apiKey: 'should-be-dropped' },
  }, fallback);

  assert.equal(result.ownerJid, '123@s.whatsapp.net');
  assert.equal(result.extra, undefined);
  assert.deepEqual(result.groupApproval, { enabled: false });
  assert.equal(result.webui.host, fallback.webui.host);
  assert.equal(result.webui.port, fallback.webui.port);
  assert.equal(result.webui.basePath, '/panel');
  assert.equal('apiKey' in result.webui, false);
  assert.equal(result.api.port, 4000);
  assert.equal(result.api.basePath, '/v1/api');
  assert.equal('apiKey' in result.api, false);
});

test('saveConfig persists config without keys and leaves keys file untouched', () => {
  const beforeKeys = config.getKeys();
  const beforeKeysRaw = fs.readFileSync(keysFile, 'utf8');
  const saved = config.saveConfig({
    ownerJid: '999@s.whatsapp.net',
    groupApproval: { enabled: true },
    webui: { enabled: true, host: '127.0.0.1', port: 3456, basePath: '/', apiKey: 'ignored' },
    api: { enabled: false, host: '127.0.0.1', port: 3457, basePath: '/api', apiKey: 'ignored' },
  });
  assert.equal(saved.webui.port, 3456);
  assert.equal('apiKey' in saved.webui, false);
  const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(onDisk.ownerJid, '999@s.whatsapp.net');
  assert.equal(onDisk.webui.port, 3456);
  assert.equal('apiKey' in onDisk.webui, false);
  assert.equal(fs.readFileSync(keysFile, 'utf8'), beforeKeysRaw);
  assert.deepEqual(config.getKeys(), beforeKeys);
});

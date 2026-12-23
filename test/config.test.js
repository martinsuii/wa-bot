'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-config-'));
const configFile = path.join(tmpDir, 'wa-bot.config.json');
process.env.WA_BOT_CONFIG = configFile;
process.env.WA_BOT_NO_PRETTY = '1';

const config = require('../config');

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('config file is created with long random API keys', () => {
  assert.equal(fs.existsSync(configFile), true);
  const cfg = config.getConfig();
  assert.equal(cfg.webui.enabled, false);
  assert.equal(cfg.api.enabled, false);
  assert.match(cfg.webui.apiKey, /^[0-9a-f]{64}$/);
  assert.match(cfg.api.apiKey, /^[0-9a-f]{64}$/);
  assert.notEqual(cfg.webui.apiKey, cfg.api.apiKey);
});

test('sanitizeConfig normalizes paths/ports and strips unknown fields', () => {
  const fallback = config.getConfig();
  const result = config.sanitizeConfig({
    ownerJid: ' 123@s.whatsapp.net ',
    extra: 'ignored',
    groupApproval: { enabled: false, other: 1 },
    webui: { enabled: true, host: '', port: 99999, basePath: 'panel/', apiKey: 'short' },
    api: { enabled: true, port: '4000', basePath: 'v1/api/', apiKey: 'long-enough-key-123' },
  }, fallback);

  assert.equal(result.ownerJid, '123@s.whatsapp.net');
  assert.equal(result.extra, undefined);
  assert.deepEqual(result.groupApproval, { enabled: false });
  assert.equal(result.webui.host, fallback.webui.host);
  assert.equal(result.webui.port, fallback.webui.port);
  assert.equal(result.webui.basePath, '/panel');
  assert.equal(result.webui.apiKey, fallback.webui.apiKey);
  assert.equal(result.api.port, 4000);
  assert.equal(result.api.basePath, '/v1/api');
  assert.equal(result.api.apiKey, 'long-enough-key-123');
});

test('saveConfig preserves blank keys and persists to disk', () => {
  const before = config.getConfig();
  const saved = config.saveConfig({
    ownerJid: '999@s.whatsapp.net',
    groupApproval: { enabled: true },
    webui: { enabled: true, host: '127.0.0.1', port: 3456, basePath: '/', apiKey: '' },
    api: { enabled: false, host: '127.0.0.1', port: 3457, basePath: '/api', apiKey: '' },
  });
  assert.equal(saved.webui.apiKey, before.webui.apiKey);
  assert.equal(saved.api.apiKey, before.api.apiKey);
  assert.equal(saved.webui.port, 3456);
  const onDisk = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(onDisk.ownerJid, '999@s.whatsapp.net');
  assert.equal(onDisk.webui.port, 3456);
});

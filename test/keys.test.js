'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

test('generate_keys.py creates gitignored keys file, prints keys, and sets mode 600', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-keys-'));
  const keysFile = path.join(tmpDir, '.wa-bot-keys.json');
  try {
    const res = spawnSync('python3', [path.join(__dirname, '..', 'generate_keys.py')], {
      env: { ...process.env, WA_BOT_KEYS_FILE: keysFile },
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    const keys = JSON.parse(fs.readFileSync(keysFile, 'utf8'));
    assert.match(keys.webuiApiKey, /^[0-9a-f]{64}$/);
    assert.match(keys.apiApiKey, /^[0-9a-f]{64}$/);
    assert.notEqual(keys.webuiApiKey, keys.apiApiKey);
    assert.match(res.stdout, new RegExp(keys.webuiApiKey));
    assert.match(res.stdout, new RegExp(keys.apiApiKey));
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(keysFile).mode & 0o777, 0o600);
    }
    const gitignore = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
    assert.match(gitignore, /\.wa-bot-keys\.json/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

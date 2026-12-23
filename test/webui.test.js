'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-webui-'));
const keysFile = path.join(tmpDir, '.wa-bot-keys.json');
const testWebKey = 'c'.repeat(64);
const testApiKey = 'd'.repeat(64);
fs.writeFileSync(keysFile, JSON.stringify({ webuiApiKey: testWebKey, apiApiKey: testApiKey }));
process.env.WA_BOT_CONFIG = path.join(tmpDir, 'wa-bot.config.json');
process.env.WA_BOT_KEYS_FILE = keysFile;
process.env.WA_BOT_GROUPS_FILE = path.join(tmpDir, 'groups.json');
process.env.WA_BOT_NO_PRETTY = '1';

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
  });
}

async function waitFor(url) {
  for (let i = 0; i < 50; i++) {
    try {
      const res = await fetch(url);
      if (res) return;
    } catch (_) {}
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error('server did not start');
}

test('web UI and API authenticate, serve page, and manage groups', async (t) => {
  const port = await freePort();
  const config = require('../config');
  const cfg = config.getConfig();
  cfg.webui.enabled = true;
  cfg.webui.host = '127.0.0.1';
  cfg.webui.port = port;
  cfg.webui.basePath = '/';
  config.saveConfig(cfg);

  const approvals = require('../approvals');
  approvals.initializeExisting([]);
  approvals.addPending('123@g.us', 'Test Group');

  const webui = require('../webui');
  const left = [];
  webui.start({
    getStatus: () => ({ connected: true, uptimeMs: 5000, groupsCount: 1 }),
    listGroups: async () => [{ jid: '123@g.us', subject: 'Test Group', status: 'pending', present: true }],
    leaveGroup: async (jid) => { left.push(jid); return true; },
    onConfigChanged: () => {},
  });
  t.after(() => webui.stop());

  const base = `http://127.0.0.1:${port}`;
  await waitFor(`${base}/api/status`);

  const page = await fetch(`${base}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /WA Mod Bot Control Panel/);

  const noKey = await fetch(`${base}/api/status`);
  assert.equal(noKey.status, 401);

  const headers = { 'X-API-Key': testWebKey };
  const status = await fetch(`${base}/api/status`, { headers });
  assert.equal(status.status, 200);
  const statusJson = await status.json();
  assert.equal(statusJson.ok, true);
  assert.equal(statusJson.connected, true);
  assert.equal(statusJson.keysConfigured, true);

  const groups = await fetch(`${base}/api/groups`, { headers });
  assert.equal(groups.status, 200);
  const groupsJson = await groups.json();
  assert.equal(groupsJson.groups[0].jid, '123@g.us');

  const approve = await fetch(`${base}/api/groups/${encodeURIComponent('123@g.us')}/approve`, { method: 'POST', headers });
  assert.equal(approve.status, 200);
  assert.equal(approvals.isApproved('123@g.us'), true);

  const reject = await fetch(`${base}/api/groups/${encodeURIComponent('456@g.us')}/reject`, { method: 'POST', headers });
  assert.equal(reject.status, 200);
  const rejectJson = await reject.json();
  assert.equal(rejectJson.left, true);
  assert.deepEqual(left, ['456@g.us']);
  assert.equal(approvals.isBlocked('456@g.us'), true);
});

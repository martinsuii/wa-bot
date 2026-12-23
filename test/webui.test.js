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
  const sent = [];
  webui.start({
    getStatus: () => ({ connected: true, uptimeMs: 5000, groupsCount: 1 }),
    listGroups: async () => [{ jid: '123@g.us', subject: 'Test Group', status: 'pending', present: true }],
    leaveGroup: async (jid) => { left.push(jid); return true; },
    sendMessage: async (to, text, mentions) => { sent.push({ to, text, mentions }); return { id: 'MSG1' }; },
    getGroupInfo: async (jid) => ({
      jid, subject: 'Test Group', size: 1, participants: [{ id: '111@s.whatsapp.net', admin: 'admin' }],
    }),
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

  const send = await fetch(`${base}/api/send`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: '+1 (555) 123-4567', text: 'hello from api', mentions: ['999@s.whatsapp.net'] }),
  });
  assert.equal(send.status, 200);
  const sendJson = await send.json();
  assert.equal(sendJson.to, '15551234567@s.whatsapp.net');
  assert.equal(sendJson.id, 'MSG1');
  assert.deepEqual(sent, [{ to: '15551234567@s.whatsapp.net', text: 'hello from api', mentions: ['999@s.whatsapp.net'] }]);

  const sendBad = await fetch(`${base}/api/send`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ to: 'not-a-number', text: 'hi' }),
  });
  assert.equal(sendBad.status, 400);

  const sendPath = await fetch(`${base}/api/send/${encodeURIComponent('1234567890@s.whatsapp.net')}`, {
    method: 'POST',
    headers: { ...headers, 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'path target' }),
  });
  assert.equal(sendPath.status, 200);
  const sendPathJson = await sendPath.json();
  assert.equal(sendPathJson.to, '1234567890@s.whatsapp.net');

  const members = await fetch(`${base}/api/groups/${encodeURIComponent('123@g.us')}/members`, { headers });
  assert.equal(members.status, 200);
  const membersJson = await members.json();
  assert.equal(membersJson.participants[0].id, '111@s.whatsapp.net');

  const leave = await fetch(`${base}/api/groups/${encodeURIComponent('789@g.us')}/leave`, { method: 'POST', headers });
  assert.equal(leave.status, 200);
  assert.equal(approvals.isApproved('789@g.us'), false);
});

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wa-bot-approvals-'));
process.env.WA_BOT_GROUPS_FILE = path.join(tmpDir, 'groups.json');
process.env.WA_BOT_NO_PRETTY = '1';

const approvals = require('../approvals');

test.after(() => {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) {}
});

test('approval lifecycle: initialize, pending, approve, reject, unblock', () => {
  approvals.initializeExisting(['old@g.us']);
  assert.equal(approvals.isInitialized(), true);
  assert.equal(approvals.isApproved('old@g.us'), true);

  assert.equal(approvals.addPending('new@g.us', 'New Group'), true);
  assert.equal(approvals.isPending('new@g.us'), true);
  assert.equal(approvals.getState().pending[0].subject, 'New Group');

  approvals.approve('new@g.us');
  assert.equal(approvals.isApproved('new@g.us'), true);
  assert.equal(approvals.isPending('new@g.us'), false);

  approvals.reject('bad@g.us');
  assert.equal(approvals.isBlocked('bad@g.us'), true);
  assert.equal(approvals.addPending('bad@g.us', 'Blocked'), false);

  approvals.unblock('bad@g.us');
  assert.equal(approvals.isBlocked('bad@g.us'), false);

  approvals.addPending('a@g.us', 'A');
  approvals.addPending('b@g.us', 'B');
  assert.equal(approvals.approveAllPending(), 2);
  assert.equal(approvals.isApproved('a@g.us'), true);
  assert.equal(approvals.isApproved('b@g.us'), true);
  assert.equal(approvals.getState().pending.length, 0);

  approvals.forget('a@g.us');
  assert.equal(approvals.isApproved('a@g.us'), false);
});

'use strict';

/**
 * Group approval state persisted in `data/groups.json`.
 * - approved: groups where the bot is active
 * - blocked: groups the bot left and will auto-leave if re-added
 * - pending: groups waiting for an owner decision in the Web UI / API
 */

const fs = require('fs');
const path = require('path');
const { logger } = require('./logger');

const FILE = process.env.WA_BOT_GROUPS_FILE || path.join('./data', 'groups.json');

const state = {
  initialized: false,
  approved: new Set(),
  blocked: new Set(),
  pending: new Map(), // jid -> { subject, addedAt }
};

function load() {
  try {
    if (!fs.existsSync(FILE)) return;
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
    state.initialized = !!raw.initialized;
    if (Array.isArray(raw.approved)) state.approved = new Set(raw.approved.filter((x) => typeof x === 'string'));
    if (Array.isArray(raw.blocked)) state.blocked = new Set(raw.blocked.filter((x) => typeof x === 'string'));
    if (raw.pending && typeof raw.pending === 'object' && !Array.isArray(raw.pending)) {
      for (const [jid, info] of Object.entries(raw.pending)) {
        if (typeof jid !== 'string') continue;
        state.pending.set(jid, {
          subject: typeof info?.subject === 'string' ? info.subject : jid,
          addedAt: typeof info?.addedAt === 'number' ? info.addedAt : Date.now(),
        });
      }
    }
  } catch (err) {
    logger.error({ err }, 'Failed to load group approvals');
  }
}

function save() {
  try {
    const dir = path.dirname(FILE);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const data = {
      initialized: state.initialized,
      approved: [...state.approved],
      blocked: [...state.blocked],
      pending: Object.fromEntries(state.pending),
    };
    const tmp = `${FILE}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
    fs.renameSync(tmp, FILE);
  } catch (err) {
    logger.error({ err }, 'Failed to save group approvals');
  }
}

function isInitialized() { return state.initialized; }
function isApproved(jid) { return state.approved.has(jid); }
function isBlocked(jid) { return state.blocked.has(jid); }
function isPending(jid) { return state.pending.has(jid); }

/** First run: treat groups the bot is already in as approved. */
function initializeExisting(jids) {
  if (state.initialized) return;
  for (const jid of jids) {
    if (!state.blocked.has(jid) && !state.pending.has(jid)) state.approved.add(jid);
  }
  state.initialized = true;
  save();
}

function addPending(jid, subject) {
  if (state.approved.has(jid) || state.blocked.has(jid) || state.pending.has(jid)) return false;
  state.pending.set(jid, { subject: subject || jid, addedAt: Date.now() });
  save();
  return true;
}

function updatePendingSubject(jid, subject) {
  const entry = state.pending.get(jid);
  if (!entry || !subject || entry.subject === subject) return;
  entry.subject = subject;
  save();
}

function approve(jid) {
  const changed = !state.approved.has(jid) || state.blocked.has(jid) || state.pending.has(jid);
  state.pending.delete(jid);
  state.blocked.delete(jid);
  state.approved.add(jid);
  state.initialized = true;
  if (changed) save();
  return true;
}

function reject(jid) {
  state.pending.delete(jid);
  state.approved.delete(jid);
  state.blocked.add(jid);
  state.initialized = true;
  save();
  return true;
}

function unblock(jid) {
  if (!state.blocked.delete(jid)) return false;
  save();
  return true;
}

/** Remove all approval state for a group (e.g. after the bot leaves it). */
function forget(jid) {
  const changed = state.approved.delete(jid) | state.blocked.delete(jid) | state.pending.delete(jid);
  if (changed) save();
  return !!changed;
}

function approveAllPending() {
  let count = 0;
  for (const jid of [...state.pending.keys()]) {
    state.pending.delete(jid);
    state.blocked.delete(jid);
    state.approved.add(jid);
    count++;
  }
  state.initialized = true;
  if (count) save();
  return count;
}

function getState() {
  return {
    initialized: state.initialized,
    approved: [...state.approved],
    blocked: [...state.blocked],
    pending: [...state.pending.entries()].map(([jid, info]) => ({ jid, ...info })),
  };
}

load();

module.exports = {
  FILE,
  load,
  save,
  isInitialized,
  isApproved,
  isBlocked,
  isPending,
  initializeExisting,
  addPending,
  updatePendingSubject,
  approve,
  reject,
  unblock,
  forget,
  approveAllPending,
  getState,
};

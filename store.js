'use strict';

/**
 * In-memory state and JSON persistence for the bot.
 * Writes are atomic (temp file + rename) and debounced; flushSaves() writes
 * any pending snapshots synchronously.
 */

const fs = require('fs');
const path = require('path');
const { logger } = require('./logger');
const { DEFAULT_LANG } = require('./lang');
const { sameJid, findCustomCommandFor } = require('./utils');

const DATA_DIR = './data';
const BANNED_FILE = path.join(DATA_DIR, 'banned.json');
const LANGS_FILE = path.join(DATA_DIR, 'langs.json');
const MUTES_FILE = path.join(DATA_DIR, 'mutes.json');
const WARNINGS_FILE = path.join(DATA_DIR, 'warnings.json');
const CUSTOM_WORDS_FILE = path.join(DATA_DIR, 'custom_words.json');
const ALLOWED_WORDS_FILE = path.join(DATA_DIR, 'allowed_words.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const IGNORED_FILE = path.join(DATA_DIR, 'ignored.json');
const CUSTOM_COMMANDS_FILE = path.join(DATA_DIR, 'custom_commands.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const NON_ADMIN_FILE = path.join(DATA_DIR, 'nonadmin.json');
const SAVE_DEBOUNCE_MS = 250;
const DEFAULT_WARN_LIMIT = 3;

const nonAdminNotified = new Map();
const bannedUsers = new Map();
const groupLangs = new Map();
const mutedUsers = new Map();
const warnings = new Map();
const customBadwords = new Map();
const allowedWords = new Map();
const groupSettings = new Map();
const ignoredUsers = new Map();
const groupStats = new Map();
const customCommands = new Map();
const pendingSaves = new Map();
let saveTimer = null;

const loadJson = (file, label) => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) return {};
      logger.info({ count: Object.keys(data).length }, `Loaded ${label}`);
      return data;
    }
  } catch (err) {
    logger.error({ err }, `Failed to load ${label}`);
  }
  return {};
};

/**
 * Write `data` to `file` atomically (tmp file + rename) so a crash mid-write
 * cannot leave a truncated JSON file behind.
 */
function writeJsonAtomic(file, data) {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, file);
}

function flushSaves() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  for (const [file, entry] of pendingSaves) {
    try {
      writeJsonAtomic(file, entry.get());
    } catch (err) {
      logger.error({ err }, `Failed to save ${entry.label}`);
    }
  }
  pendingSaves.clear();
}

/**
 * Queue a debounced save. `data` may be a value or a getter; a getter keeps
 * the on-disk snapshot in sync with mutations made before the flush runs.
 */
const saveJson = (file, label, data) => {
  const get = typeof data === 'function' ? data : () => data;
  pendingSaves.set(file, { label, get });
  if (saveTimer) return;
  saveTimer = setTimeout(() => { saveTimer = null; flushSaves(); }, SAVE_DEBOUNCE_MS);
  if (typeof saveTimer.unref === 'function') saveTimer.unref();
};

function loadBannedUsers() {
  const data = loadJson(BANNED_FILE, 'banned users');
  for (const [gJid, users] of Object.entries(data)) {
    if (Array.isArray(users)) bannedUsers.set(gJid, new Set(users));
  }
}
function saveBannedUsers() {
  saveJson(BANNED_FILE, 'banned users', () => {
    const data = {};
    for (const [gJid, users] of bannedUsers) data[gJid] = [...users];
    return data;
  });
}

/** Ban-list lookup tolerant of LID/phone and device-suffix differences. */
function isBannedJid(groupJid, jid) {
  const set = bannedUsers.get(groupJid);
  if (!set || !jid) return false;
  if (set.has(jid)) return true;
  for (const banned of set) {
    if (sameJid(banned, jid)) return true;
  }
  return false;
}

function loadGroupLangs() {
  const data = loadJson(LANGS_FILE, 'group languages');
  for (const [gJid, lang] of Object.entries(data)) groupLangs.set(gJid, lang);
}
function saveGroupLangs() {
  saveJson(LANGS_FILE, 'group languages', () => Object.fromEntries(groupLangs));
}

function getGroupLang(groupJid) {
  return groupLangs.get(groupJid) || DEFAULT_LANG;
}

function loadMutes() {
  const data = loadJson(MUTES_FILE, 'muted users');
  for (const [gJid, users] of Object.entries(data)) {
    if (!users || typeof users !== 'object') continue;
    const map = new Map();
    for (const [user, expires] of Object.entries(users)) map.set(user, expires);
    mutedUsers.set(gJid, map);
  }
  cleanExpiredMutes();
}
function saveMutes() {
  saveJson(MUTES_FILE, 'muted users', () => {
    const data = {};
    for (const [gJid, users] of mutedUsers) {
      const obj = {};
      for (const [u, e] of users) obj[u] = e;
      if (Object.keys(obj).length) data[gJid] = obj;
    }
    return data;
  });
}

function isMuted(groupJid, userJid) {
  const group = mutedUsers.get(groupJid);
  if (!group) return false;
  for (const [key, expires] of group) {
    if (key !== userJid && !sameJid(key, userJid)) continue;
    if (Date.now() > expires) return false;
    return true;
  }
  return false;
}

function cleanExpiredMutes() {
  for (const [gJid, users] of mutedUsers) {
    for (const [user, expires] of users) {
      if (Date.now() > expires) users.delete(user);
    }
    if (users.size === 0) mutedUsers.delete(gJid);
  }
}

function loadWarnings() {
  const data = loadJson(WARNINGS_FILE, 'warnings');
  for (const [gJid, users] of Object.entries(data)) {
    if (!users || typeof users !== 'object') continue;
    const map = new Map();
    for (const [user, entries] of Object.entries(users)) {
      if (Array.isArray(entries)) map.set(user, entries);
    }
    warnings.set(gJid, map);
  }
}
function saveWarnings() {
  saveJson(WARNINGS_FILE, 'warnings', () => {
    const data = {};
    for (const [gJid, users] of warnings) data[gJid] = Object.fromEntries(users);
    return data;
  });
}

function loadStats() {
  const data = loadJson(STATS_FILE, 'group stats');
  for (const [gJid, stats] of Object.entries(data)) {
    if (stats && typeof stats === 'object' && !Array.isArray(stats)) groupStats.set(gJid, stats);
  }
}
function saveStats() {
  saveJson(STATS_FILE, 'group stats', () => Object.fromEntries(groupStats));
}

function loadNonAdminNotified() {
  const data = loadJson(NON_ADMIN_FILE, 'admin request timestamps');
  for (const [gJid, ts] of Object.entries(data)) {
    if (typeof ts === 'number') nonAdminNotified.set(gJid, ts);
  }
}
function saveNonAdminNotified() {
  saveJson(NON_ADMIN_FILE, 'admin request timestamps', () => Object.fromEntries(nonAdminNotified));
}

function addWarning(groupJid, userJid, reason, by) {
  pruneWarnings(groupJid, userJid);
  if (!warnings.has(groupJid)) warnings.set(groupJid, new Map());
  const users = warnings.get(groupJid);
  if (!users.has(userJid)) users.set(userJid, []);
  users.get(userJid).push({ reason, by, time: Date.now() });
  saveWarnings();
  return users.get(userJid).length;
}

function getWarnLimit(groupJid) {
  return groupSettings.get(groupJid)?.warnLimit || DEFAULT_WARN_LIMIT;
}

/** Days after which warnings expire (0 = never). */
function getWarnDecayDays(groupJid) {
  const days = Number(groupSettings.get(groupJid)?.warnDecayDays);
  return Number.isFinite(days) && days > 0 ? Math.floor(days) : 0;
}

/** Drop expired warnings for a user and return the remaining entries. */
function pruneWarnings(groupJid, userJid) {
  const users = warnings.get(groupJid);
  const entries = users?.get(userJid);
  if (!entries) return [];
  const days = getWarnDecayDays(groupJid);
  if (days <= 0) return entries;
  const cutoff = Date.now() - days * 86_400_000;
  const kept = entries.filter((entry) => !entry?.time || entry.time >= cutoff);
  if (kept.length !== entries.length) {
    if (kept.length) users.set(userJid, kept);
    else users.delete(userJid);
    if (users.size === 0) warnings.delete(groupJid);
    saveWarnings();
  }
  return kept;
}

function loadCustomBadwords() {
  const data = loadJson(CUSTOM_WORDS_FILE, 'custom words');
  for (const [gJid, words] of Object.entries(data)) {
    if (Array.isArray(words)) customBadwords.set(gJid, new Set(words));
  }
}
function saveCustomBadwords() {
  saveJson(CUSTOM_WORDS_FILE, 'custom words', () => {
    const data = {};
    for (const [gJid, words] of customBadwords) data[gJid] = [...words];
    return data;
  });
}

function loadAllowedWords() {
  const data = loadJson(ALLOWED_WORDS_FILE, 'allowed words');
  for (const [gJid, words] of Object.entries(data)) {
    if (Array.isArray(words)) allowedWords.set(gJid, new Set(words));
  }
}
function saveAllowedWords() {
  saveJson(ALLOWED_WORDS_FILE, 'allowed words', () => {
    const data = {};
    for (const [gJid, words] of allowedWords) data[gJid] = [...words];
    return data;
  });
}

function loadSettings() {
  const data = loadJson(SETTINGS_FILE, 'group settings');
  for (const [gJid, settings] of Object.entries(data)) {
    if (settings && typeof settings === 'object' && !Array.isArray(settings)) {
      groupSettings.set(gJid, settings);
    }
  }
}
function saveSettings() {
  saveJson(SETTINGS_FILE, 'group settings', () => Object.fromEntries(groupSettings));
}

function getSetting(groupJid, key, def) {
  return groupSettings.get(groupJid)?.[key] ?? def;
}

function setSetting(groupJid, key, value) {
  if (!groupSettings.has(groupJid)) groupSettings.set(groupJid, {});
  groupSettings.get(groupJid)[key] = value;
  saveSettings();
}

function loadIgnored() {
  const data = loadJson(IGNORED_FILE, 'ignored users');
  for (const [gJid, users] of Object.entries(data)) {
    if (Array.isArray(users)) ignoredUsers.set(gJid, new Set(users));
  }
}
function saveIgnored() {
  saveJson(IGNORED_FILE, 'ignored users', () => {
    const data = {};
    for (const [gJid, s] of ignoredUsers) data[gJid] = [...s];
    return data;
  });
}

function isIgnored(groupJid, userJid) {
  const set = ignoredUsers.get(groupJid);
  if (!set) return false;
  if (set.has(userJid)) return true;
  for (const ignored of set) {
    if (sameJid(ignored, userJid)) return true;
  }
  return false;
}

function bumpStat(groupJid, key) {
  if (!groupStats.has(groupJid)) groupStats.set(groupJid, { warns: 0, bans: 0, kicks: 0, mutes: 0, deleted: 0, lastDay: 0 });
  const s = groupStats.get(groupJid);
  s[key] = (s[key] || 0) + 1;
  if (Date.now() - s.lastDay > 86400000) { s.lastDay = Date.now(); s.today = 0; }
  s.today = (s.today || 0) + 1;
  saveStats();
}

function loadCustomCommands() {
  const data = loadJson(CUSTOM_COMMANDS_FILE, 'custom commands');
  for (const [gJid, arr] of Object.entries(data)) {
    customCommands.set(gJid, Array.isArray(arr) ? arr : []);
  }
}
function saveCustomCommands() {
  saveJson(CUSTOM_COMMANDS_FILE, 'custom commands', () => Object.fromEntries(customCommands));
}

function findCustomCommand(groupJid, cmd) {
  return findCustomCommandFor(customCommands.get(groupJid), cmd);
}

module.exports = {
  DEFAULT_WARN_LIMIT,
  nonAdminNotified,
  bannedUsers,
  groupLangs,
  mutedUsers,
  warnings,
  customBadwords,
  allowedWords,
  groupSettings,
  ignoredUsers,
  groupStats,
  customCommands,
  flushSaves,
  loadBannedUsers,
  saveBannedUsers,
  isBannedJid,
  loadGroupLangs,
  saveGroupLangs,
  getGroupLang,
  loadMutes,
  saveMutes,
  isMuted,
  cleanExpiredMutes,
  loadWarnings,
  saveWarnings,
  loadStats,
  saveStats,
  loadNonAdminNotified,
  saveNonAdminNotified,
  addWarning,
  getWarnLimit,
  getWarnDecayDays,
  pruneWarnings,
  loadCustomBadwords,
  saveCustomBadwords,
  loadAllowedWords,
  saveAllowedWords,
  loadSettings,
  saveSettings,
  getSetting,
  setSetting,
  loadIgnored,
  saveIgnored,
  isIgnored,
  bumpStat,
  loadCustomCommands,
  saveCustomCommands,
  findCustomCommand,
};

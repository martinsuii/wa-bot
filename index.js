const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const pino = require('pino');
const qrcode = require('qrcode-terminal');
const fs = require('fs');
const path = require('path');
const dns = require('dns').promises;
const { checkText, stripDiacritics } = require('./badwords');
const { t, DEFAULT_LANG, translations } = require('./lang');
const {
  extractText,
  getTargetJids,
  parseDuration,
  formatDuration,
  renderTemplate,
  storeFetchResult,
  bareJid,
  stripDevice,
  sameJid,
  findCustomCommandFor,
  isPrivateIp,
  isBlockedHostname,
  isParticipantMatch,
  canonicalParticipantJid,
} = require('./utils');

const AUTH_DIR = './auth';
const DATA_DIR = './data';
const BANNED_FILE = path.join(DATA_DIR, 'banned.json');
const LANGS_FILE = path.join(DATA_DIR, 'langs.json');
const MUTES_FILE = path.join(DATA_DIR, 'mutes.json');
const WARNINGS_FILE = path.join(DATA_DIR, 'warnings.json');
const CUSTOM_WORDS_FILE = path.join(DATA_DIR, 'custom_words.json');
const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');
const IGNORED_FILE = path.join(DATA_DIR, 'ignored.json');
const CUSTOM_COMMANDS_FILE = path.join(DATA_DIR, 'custom_commands.json');
const STATS_FILE = path.join(DATA_DIR, 'stats.json');
const NON_ADMIN_FILE = path.join(DATA_DIR, 'nonadmin.json');
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';
const ADMIN_CACHE_TTL = 60_000;
const GROUP_META_TTL = 60_000;
const MAINTENANCE_INTERVAL = 60_000;
const ADMIN_REQUEST_INTERVAL = 86_400_000; // ask for admin at most once a day per group
const SAVE_DEBOUNCE_MS = 250;
const FETCH_TIMEOUT_MS = 10_000;
const FETCH_MAX_REDIRECTS = 3;
const FETCH_MAX_BYTES = 4_000;
const SPAM_WINDOW = 5000;
const SPAM_THRESHOLD = 5;
const SPAM_MUTE_DURATION = 300_000;
const DEFAULT_WARN_LIMIT = 3;
const PURGE_BUFFER = 100;

const logger = pino({
  level: LOG_LEVEL,
  transport: {
    target: 'pino-pretty',
    options: {
      colorize: true,
      translateTime: 'HH:MM:ss',
      ignore: 'pid,hostname',
      messageFormat: '{msg}',
      hideObject: true,
    },
  },
});
const adminCache = new Map();
const nonAdminNotified = new Map();
const bannedUsers = new Map();
const groupLangs = new Map();
const mutedUsers = new Map();
const warnings = new Map();
const customBadwords = new Map();
const groupSettings = new Map();
const spamTimestamps = new Map();
const msgKeyBuffer = new Map();
const ignoredUsers = new Map();
const groupStats = new Map();
const customCommands = new Map();
const senderAdminCache = new Map();
const groupMetaCache = new Map();
const pendingSaves = new Map();
let saveTimer = null;
let currentSock = null;
let shuttingDown = false;
let reconnectAttempt = 0;
let reconnectTimer = null;

const STATUS = {
  startTime: Date.now(),
  connected: false,
  groupsCount: 0,
};

function isGroup(jid) {
  return jid?.endsWith('@g.us');
}

function getBotId(sock) {
  return sock.user?.id;
}

async function getGroupMeta(sock, groupJid, { force = false } = {}) {
  const cached = groupMetaCache.get(groupJid);
  if (!force && cached && Date.now() - cached.time < GROUP_META_TTL) return cached.value;
  const value = await sock.groupMetadata(groupJid);
  groupMetaCache.set(groupJid, { time: Date.now(), value });
  return value;
}

/** Resolve a raw sender JID to its canonical participant identity. */
async function resolveSenderJid(sock, groupJid, jid) {
  if (!isGroup(groupJid) || !jid) return jid;
  try {
    const meta = await getGroupMeta(sock, groupJid);
    return canonicalParticipantJid(meta, jid);
  } catch (_) {
    return jid;
  }
}

/** Resolve and de-duplicate command targets (mentions or reply author). */
async function resolveTargetJids(sock, groupJid, jids) {
  if (!jids.length) return [];
  let meta;
  try { meta = await getGroupMeta(sock, groupJid); } catch (_) { return jids; }
  const seen = new Set();
  const out = [];
  for (const jid of jids) {
    const canonical = canonicalParticipantJid(meta, jid) || jid;
    const key = stripDevice(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(canonical);
  }
  return out;
}

async function isBotAdmin(sock, groupJid) {
  const botId = getBotId(sock);
  if (!botId) return null;

  const now = Date.now();
  const cached = adminCache.get(groupJid);
  if (cached && (now - cached.time) < ADMIN_CACHE_TTL) {
    return cached.value;
  }

  try {
    const meta = await getGroupMeta(sock, groupJid);
    const me = meta.participants.find((p) => (
      isParticipantMatch(p, botId) || (sock.user?.lid && isParticipantMatch(p, sock.user.lid))
    ));
    const result = !!(me?.admin === 'admin' || me?.admin === 'superadmin' || me?.isAdmin);
    adminCache.set(groupJid, { time: now, value: result });
    return result;
  } catch (err) {
    logger.error({ err, groupJid }, 'Failed to fetch group metadata');
    return null;
  }
}

const loadJson = (file, label) => {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    if (fs.existsSync(file)) {
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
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
    bannedUsers.set(gJid, new Set(users));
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
    if (Date.now() > expires) {
      group.delete(key);
      if (group.size === 0) mutedUsers.delete(groupJid);
      saveMutes();
      return false;
    }
    return true;
  }
  return false;
}

async function checkExpiredMutes(sock) {
  const now = Date.now();
  for (const [gJid, users] of mutedUsers) {
    for (const [user, expires] of users) {
      if (now > expires) {
        users.delete(user);
        const lang = getGroupLang(gJid);
        let groupName = gJid;
        try { groupName = (await getGroupMeta(sock, gJid)).subject || gJid; } catch (_) {}
        try {
          await sock.sendMessage(user, { text: t(lang, 'unmuteDm')(groupName) });
        } catch (_) {}
        try {
          await sock.sendMessage(gJid, { text: t(lang, 'unmuteGc')(bareJid(user)), mentions: [user] });
        } catch (_) {}
        saveMutes();
      }
    }
    if (users.size === 0) mutedUsers.delete(gJid);
  }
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
    const map = new Map();
    for (const [user, entries] of Object.entries(users)) map.set(user, entries);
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
  for (const [gJid, stats] of Object.entries(data)) groupStats.set(gJid, stats);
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
    customBadwords.set(gJid, new Set(words));
  }
}
function saveCustomBadwords() {
  saveJson(CUSTOM_WORDS_FILE, 'custom words', () => {
    const data = {};
    for (const [gJid, words] of customBadwords) data[gJid] = [...words];
    return data;
  });
}

function loadSettings() {
  const data = loadJson(SETTINGS_FILE, 'group settings');
  for (const [gJid, settings] of Object.entries(data)) {
    groupSettings.set(gJid, settings);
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

function trackMsgKey(groupJid, key) {
  if (!msgKeyBuffer.has(groupJid)) msgKeyBuffer.set(groupJid, []);
  const buf = msgKeyBuffer.get(groupJid);
  buf.push(key);
  if (buf.length > PURGE_BUFFER) buf.shift();
}

function loadIgnored() {
  const data = loadJson(IGNORED_FILE, 'ignored users');
  for (const [gJid, users] of Object.entries(data)) {
    ignoredUsers.set(gJid, new Set(users));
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

function checkSpam(groupJid, userJid) {
  if (!groupJid || !userJid) return false;
  if (!getSetting(groupJid, 'antiSpam', true)) return false;

  if (!spamTimestamps.has(groupJid)) spamTimestamps.set(groupJid, new Map());
  const users = spamTimestamps.get(groupJid);
  if (!users.has(userJid)) users.set(userJid, []);
  const stamps = users.get(userJid);
  stamps.push(Date.now());
  const cutoff = Date.now() - SPAM_WINDOW;
  while (stamps.length && stamps[0] < cutoff) stamps.shift();
  return stamps.length >= SPAM_THRESHOLD;
}

function checkCustomWords(text, groupJid) {
  if (!text) return { found: false };
  const words = customBadwords.get(groupJid);
  if (!words || words.size === 0) return { found: false };
  const folded = new Set([...words].map(w => stripDiacritics(w.toLowerCase())));
  const tokens = stripDiacritics(text.toLowerCase()).split(/[\s\-_.,!?;:'"()\[\]{}<>\/\\|@#$%^&*+=~`]+/).filter(Boolean);
  for (const token of tokens) {
    if (folded.has(token)) return { found: true, word: token };
  }
  const compact = stripDiacritics(text.toLowerCase()).replace(/[^a-z0-9]/g, '');
  for (const w of folded) {
    if (w.length >= 3 && compact.includes(w)) return { found: true, word: w };
  }
  return { found: false };
}

async function autoPunish(sock, groupJid, userJid, groupName) {
  const count = pruneWarnings(groupJid, userJid).length;
  const limit = getWarnLimit(groupJid);
  if (count < limit) return false;

  const punish = getSetting(groupJid, 'warnPunish', 'ban');
  const lang = getGroupLang(groupJid);

  try {
    if (punish === 'mute') {
      const duration = getSetting(groupJid, 'warnPunishDuration', 300000);
      if (!mutedUsers.has(groupJid)) mutedUsers.set(groupJid, new Map());
      mutedUsers.get(groupJid).set(userJid, Date.now() + duration);
      saveMutes();
      warnings.get(groupJid)?.delete(userJid);
      saveWarnings();
      const durStr = formatDuration(duration);
      try {
        await sock.sendMessage(userJid, { text: t(lang, 'autoMuteDm')(groupName, count, limit, durStr) });
      } catch (_) {}
      await sock.sendMessage(groupJid, { text: t(lang, 'autoMuted')(bareJid(userJid), count, limit, durStr), mentions: [userJid] });
      return true;
    }

    const [result] = await sock.groupParticipantsUpdate(groupJid, [userJid], 'remove');
    if (result.status === '200') {
      warnings.get(groupJid)?.delete(userJid);
      saveWarnings();

      if (punish === 'ban') {
        if (!bannedUsers.has(groupJid)) bannedUsers.set(groupJid, new Set());
        bannedUsers.get(groupJid).add(userJid);
        saveBannedUsers();
        try { await sock.groupJoinApprovalMode(groupJid, 'on'); } catch (_) {}
        try {
          await sock.sendMessage(userJid, { text: t(lang, 'autoBanDm')(groupName, count, limit) });
        } catch (_) {}
        await sock.sendMessage(groupJid, { text: t(lang, 'autoBanned')(bareJid(userJid), count, limit), mentions: [userJid] });
      } else {
        try {
          await sock.sendMessage(userJid, { text: t(lang, 'autoKickDm')(groupName, count, limit) });
        } catch (_) {}
        await sock.sendMessage(groupJid, { text: t(lang, 'autoKicked')(bareJid(userJid), count, limit), mentions: [userJid] });
      }
      return true;
    }
  } catch (err) {
    logger.error({ err, userJid, group: groupJid }, 'Failed to auto-punish');
  }
  return false;
}

async function notifyNonAdminGroups(sock) {
  if (!sock.user?.id) return;
  try {
    const groups = await sock.groupFetchAllParticipating();
    STATUS.groupsCount = Object.keys(groups || {}).length;
    for (const [jid] of Object.entries(groups || {})) {
      const isAdmin = await isBotAdmin(sock, jid);
      if (isAdmin === null || isAdmin === true) continue;
      const now = Date.now();
      // Persisted + daily: an un-admin'd group is asked at most once a day.
      if (now - (nonAdminNotified.get(jid) || 0) < ADMIN_REQUEST_INTERVAL) continue;
      nonAdminNotified.set(jid, now);
      saveNonAdminNotified();
      await sock.sendMessage(jid, { text: t(getGroupLang(jid), 'adminRequest') });
    }
  } catch (err) {
    logger.error({ err }, 'Failed in notifyNonAdminGroups');
  }
}

async function connect() {
  if (shuttingDown) return;
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  if (currentSock) {
    try { currentSock.end(undefined); } catch (_) {}
    currentSock = null;
  }

  const sock = makeWASocket({
    auth: state,
    logger,
    browser: Browsers.macOS('Chrome'),
    markOnlineOnConnect: true,
  });
  currentSock = sock;

  let maintenanceTimer = null;

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', ({ connection, lastDisconnect, qr }) => {
    if (qr) { qrcode.generate(qr, { small: true }); logger.info('Scan the QR code to pair'); }
    if (connection === 'open') {
      STATUS.connected = true;
      reconnectAttempt = 0;
      logger.info('Bot started successfully');
      adminCache.clear();
      senderAdminCache.clear();
      groupMetaCache.clear();
      if (maintenanceTimer) clearInterval(maintenanceTimer);
      maintenanceTimer = setInterval(() => { notifyNonAdminGroups(sock); checkExpiredMutes(sock); }, MAINTENANCE_INTERVAL);
      notifyNonAdminGroups(sock);
    }
    if (connection === 'close') {
      STATUS.connected = false;
      if (maintenanceTimer) { clearInterval(maintenanceTimer); maintenanceTimer = null; }
      flushSaves();
      if (shuttingDown) return;

      const code = (lastDisconnect?.error instanceof Boom) ? lastDisconnect.error.output.statusCode : undefined;
      if (code === DisconnectReason.loggedOut) {
        logger.error('Session logged out. Delete ./auth and re-pair the device.');
        process.exit(1);
      }
      if (code === DisconnectReason.connectionReplaced) {
        logger.error('Connection replaced by another session. Refusing to reconnect to avoid a login fight.');
        process.exit(1);
      }

      reconnectAttempt += 1;
      const delay = Math.min(30_000, 1000 * 2 ** (reconnectAttempt - 1)) + Math.floor(Math.random() * 500);
      logger.warn({ attempt: reconnectAttempt, delay, statusCode: code }, 'Connection closed; reconnecting');
      if (reconnectTimer) clearTimeout(reconnectTimer);
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        connect().catch((err) => logger.error({ err }, 'Reconnect failed'));
      }, delay);
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;
    for (const msg of messages) {
      try { await handleMessage(sock, msg); }
      catch (err) { logger.error({ err, msgKey: msg.key }, 'Unhandled message error'); }
    }
  });

  sock.ev.on('group-participants.update', async ({ id, participants, action, author }) => {
    adminCache.delete(id);
    groupMetaCache.delete(id);
    // Promotion/demotion must take effect immediately, so drop cached roles.
    for (const key of senderAdminCache.keys()) {
      if (key.startsWith(`${id}:`)) senderAdminCache.delete(key);
    }

    const now = Date.now();
    if (nonAdminNotified.get(id) && now - nonAdminNotified.get(id) >= ADMIN_REQUEST_INTERVAL) {
      nonAdminNotified.delete(id);
      saveNonAdminNotified();
    }

    let meta = null;
    try { meta = await getGroupMeta(sock, id, { force: true }); } catch (_) {}

    if (action === 'add' || action === 'request_join') {
      for (const p of participants) {
        const canonical = meta ? canonicalParticipantJid(meta, p) : p;
        if (isBannedJid(id, p) || isBannedJid(id, canonical)) {
          try {
            await sock.groupParticipantsUpdate(id, [p], 'remove');
            logger.info({ group: id, participant: p }, 'Kicked banned user who was re-added');
          } catch (_) {}
          continue;
        }
        const welcome = getSetting(id, 'welcome', '');
        if (action === 'add' && welcome) {
          try {
            await sock.sendMessage(id, { text: welcome.replace('{user}', `@${bareJid(canonical) || bareJid(p)}`), mentions: [p] });
          } catch (_) {}
        }
      }
    }

    if (action === 'remove') {
      const goodbye = getSetting(id, 'goodbye', '');
      if (goodbye) {
        for (const p of participants) {
          if (author && sameJid(author, p)) continue;
          const canonical = meta ? canonicalParticipantJid(meta, p) : p;
          try {
            await sock.sendMessage(id, { text: goodbye.replace('{user}', `@${bareJid(canonical) || bareJid(p)}`), mentions: [p] });
          } catch (_) {}
        }
      }
    }
  });

  sock.ev.on('group.join-request', async ({ id, participant }) => {
    let canonical = participant;
    try { canonical = canonicalParticipantJid(await getGroupMeta(sock, id, { force: true }), participant); } catch (_) {}
    if (isBannedJid(id, participant) || isBannedJid(id, canonical)) {
      try { await sock.groupRequestParticipantsUpdate(id, [participant], 'reject'); }
      catch (err) { logger.error({ err }, 'Failed to reject join request'); }
    }
  });

  return sock;
}

function shutdown(signal) {
  if (shuttingDown) return;
  shuttingDown = true;
  logger.info({ signal }, 'Shutting down');
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  flushSaves();
  try { currentSock?.end?.(undefined); } catch (_) {}
  setTimeout(() => process.exit(0), 500).unref?.();
}


function formatUptime(ms) {
  const s = Math.floor(ms / 1000);
  const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  const parts = [];
  if (d) parts.push(`${d}d`);
  if (h) parts.push(`${h}h`);
  if (m) parts.push(`${m}m`);
  parts.push(`${s % 60}s`);
  return parts.join(' ');
}

async function runPublicCommand(sock, cmd, replyJid, remoteJid) {
  const lang = getGroupLang(remoteJid);
  if (cmd === '!ping') { await sock.sendMessage(replyJid, { text: t(lang, 'pong') }); return true; }
  if (cmd === '!credits') { await sock.sendMessage(replyJid, { text: t(lang, 'credits') }); return true; }
  if (cmd === '!help') {
    await sock.sendMessage(replyJid, { text: t(lang, 'helpPublic') + '\n' + t(lang, 'helpPublicExtra') });
    return true;
  }
  if (cmd === '!coinflip') {
    const result = Math.random() < 0.5 ? 'heads' : 'tails';
    await sock.sendMessage(replyJid, { text: t(lang, 'coinflip')(t(lang, result)) });
    return true;
  }
  if (cmd === '!status') {
    await sock.sendMessage(replyJid, { text: t(lang, 'status')(STATUS.connected, formatUptime(Date.now() - STATUS.startTime)) });
    return true;
  }
  // Public because reading the rules helps every member; setting them is admin-only.
  if (cmd === '?rules') {
    if (!isGroup(remoteJid)) return false;
    const rules = (getSetting(remoteJid, 'rules', '') || '').trim();
    await sock.sendMessage(replyJid, {
      text: rules ? t(lang, 'rulesTitle')(rules) : t(lang, 'rulesEmpty'),
    });
    return true;
  }
  return false;
}

async function runAdminCommand(sock, cmd, msg, remoteJid, sender) {
  const commandMap = {
    '?set-lang': () => handleSetLang(sock, cmd, remoteJid),
    '?help': () => {
      const lang = getGroupLang(remoteJid);
      const codes = Object.keys(translations).map(c => c === lang ? `*${c}*` : c).join(', ');
      sock.sendMessage(remoteJid, { text: t(lang, 'helpAdmin') + '\n' + t(lang, 'helpAdminExtra') + '\n\n*Available languages:* ' + codes });
    },
    '?warnings': () => handleWarnings(sock, msg, cmd, remoteJid),
    '?warn': () => handleAdminCommand(sock, msg, cmd, remoteJid, sender),
    '?kick': () => handleAdminCommand(sock, msg, cmd, remoteJid, sender),
    '?ban': () => handleAdminCommand(sock, msg, cmd, remoteJid, sender),
    '?unban': () => handleUnban(sock, msg, cmd, remoteJid),
    '?admins': () => handleAdmins(sock, remoteJid),
    '?resetwarnings': () => handleResetWarnings(sock, msg, cmd, remoteJid),
    '?clearwarnings': () => handleResetWarnings(sock, msg, cmd, remoteJid),
    '?unmute': () => handleMuteCommand(sock, msg, cmd, remoteJid, sender),
    '?mute': () => handleMuteCommand(sock, msg, cmd, remoteJid, sender),
    '?addword': () => handleAddWord(sock, cmd, remoteJid),
    '?removeword': () => handleRemoveWord(sock, cmd, remoteJid),
    '?settings': () => handleSettings(sock, remoteJid),
    '?set-warnlimit': () => handleSetWarnLimit(sock, cmd, remoteJid),
    '?set-warndecay': () => handleSetWarnDecay(sock, cmd, remoteJid),
    '?set-warnpunish': () => handleSetWarnPunish(sock, cmd, remoteJid),
    '?set-rules': () => handleSetRules(sock, cmd, remoteJid),
    '?set-antispam': () => handleSetAntiSpam(sock, cmd, remoteJid),
    '?set-welcome': () => handleSetWelcome(sock, cmd, remoteJid),
    '?set-goodbye': () => handleSetGoodbye(sock, cmd, remoteJid),
    '?purge': () => handlePurge(sock, cmd, remoteJid),
    '?ignore': () => handleIgnore(sock, msg, remoteJid),
    '?unignore': () => handleUnignore(sock, msg, remoteJid),
    '?stats': () => handleStats(sock, remoteJid),
    '?export': () => handleExport(sock, remoteJid),
    '?import': () => handleImport(sock, cmd, remoteJid),
  };

  const prefix = Object.keys(commandMap).find(k => cmd.startsWith(k));
  if (!prefix) return false;

  // Admin commands must be issued by a group admin, not just run through a
  // group where the bot itself happens to be admin.
  if (!(await isSenderAdmin(sock, remoteJid, sender))) {
    const lang = getGroupLang(remoteJid);
    try { await sock.sendMessage(remoteJid, { text: t(lang, 'notAdmin') }); } catch (_) {}
    return true;
  }

  await commandMap[prefix]();
  return true;
}

async function handleMessage(sock, msg) {
  if (!msg.key || msg.key.fromMe) return;
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid) return;

  let sender = msg.key.participant || remoteJid;
  const text = extractText(msg.message);
  if (!text) return;
  if (isGroup(remoteJid)) sender = await resolveSenderJid(sock, remoteJid, sender);

  if (isGroup(remoteJid)) trackMsgKey(remoteJid, msg.key);

  if (isGroup(remoteJid) && isMuted(remoteJid, sender)) {
    await sock.sendMessage(remoteJid, { delete: msg.key });
    addWarning(remoteJid, sender, 'muted', 'bot');
    let groupName = 'Unknown Group';
    try { groupName = (await getGroupMeta(sock, remoteJid)).subject || groupName; } catch (_) {}
    await autoPunish(sock, remoteJid, sender, groupName);
    return;
  }

  const cmd = text.trim();
  const replyJid = isGroup(remoteJid) ? remoteJid : sender;

  if (await runPublicCommand(sock, cmd, replyJid, remoteJid)) return;

  if (!isGroup(remoteJid)) return;

  if (checkSpam(remoteJid, sender)) {
    if (!isMuted(remoteJid, sender)) {
      if (!mutedUsers.has(remoteJid)) mutedUsers.set(remoteJid, new Map());
      mutedUsers.get(remoteJid).set(sender, Date.now() + SPAM_MUTE_DURATION);
      saveMutes();
      const lang = getGroupLang(remoteJid);
      try {
        let gname = 'Unknown Group';
        try { gname = (await getGroupMeta(sock, remoteJid)).subject || gname; } catch (_) {}
        await sock.sendMessage(sender, { text: t(lang, 'spamMuteDm')(gname, formatDuration(SPAM_MUTE_DURATION)) });
      } catch (_) {}
      await sock.sendMessage(remoteJid, { text: t(lang, 'spamMuted')(bareJid(sender)), mentions: [sender] });
    }
    await sock.sendMessage(remoteJid, { delete: msg.key });
    return;
  }

  if (await runCustomCommand(sock, cmd, msg, remoteJid, sender)) return;

  const admin = await isBotAdmin(sock, remoteJid);
  if (!admin) return;

  if (await runAdminCommand(sock, cmd, msg, remoteJid, sender)) return;

  if (isIgnored(remoteJid, sender)) return;

  let badResult = checkCustomWords(text, remoteJid);
  if (!badResult.found) badResult = checkText(text);
  if (!badResult.found) return;

  let groupName = 'Unknown Group';
  try { groupName = (await getGroupMeta(sock, remoteJid)).subject || groupName; } catch (_) {}

  await sock.sendMessage(remoteJid, { delete: msg.key });
  bumpStat(remoteJid, 'deleted');

  const lang = getGroupLang(remoteJid);
  const warnMsg = t(lang, 'profanityWarn')(groupName);
  try { await sock.sendMessage(sender, { text: warnMsg }); } catch (_) {}

  addWarning(remoteJid, sender, badResult.word, 'bot');
  await autoPunish(sock, remoteJid, sender, groupName);
}

async function handleAdminCommand(sock, msg, cmd, groupJid, sender) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }

  const botId = getBotId(sock);
  let meta;
  try { meta = await getGroupMeta(sock, groupJid); } catch (_) {}
  const ownerJid = meta?.owner;
  const groupName = meta?.subject || 'Unknown Group';

  for (const target of targets) {
    const name = bareJid(target);
    if (sameJid(target, botId) || (sock.user?.lid && sameJid(target, sock.user.lid))) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantSelf') });
      continue;
    }
    if (sameJid(target, ownerJid)) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantOwner') });
      continue;
    }

    if (cmd.startsWith('?warn')) {
      bumpStat(groupJid, 'warns');
      const reason = cmd.replace(/^\?warn\s*/, '').trim() || 'No reason provided';
      try { await sock.sendMessage(target, { text: t(lang, 'adminWarn')(groupName, reason) }); } catch (_) {}
      const count = addWarning(groupJid, target, reason, bareJid(sender));
      const limit = getWarnLimit(groupJid);
      await sock.sendMessage(groupJid, { text: t(lang, 'warnCount')(name, count, limit), mentions: [target] });
      await autoPunish(sock, groupJid, target, groupName);
    }

    if (cmd.startsWith('?kick')) {
      bumpStat(groupJid, 'kicks');
      try {
        const [r] = await sock.groupParticipantsUpdate(groupJid, [target], 'remove');
        if (r.status === '200') {
          warnings.get(groupJid)?.delete(target);
          saveWarnings();
        } else { await sock.sendMessage(groupJid, { text: t(lang, 'kickFail')(name, r.status), mentions: [target] }); }
      } catch (_) { await sock.sendMessage(groupJid, { text: t(lang, 'kickFailSimple')(name), mentions: [target] }); }
    }

    if (cmd.startsWith('?ban')) {
      bumpStat(groupJid, 'bans');
      try {
        const [r] = await sock.groupParticipantsUpdate(groupJid, [target], 'remove');
        if (r.status === '200') {
          if (!bannedUsers.has(groupJid)) bannedUsers.set(groupJid, new Set());
          bannedUsers.get(groupJid).add(target);
          saveBannedUsers();
          try { await sock.groupJoinApprovalMode(groupJid, 'on'); } catch (_) {}
          warnings.get(groupJid)?.delete(target);
          saveWarnings();
          await sock.sendMessage(groupJid, { text: t(lang, 'banned')(name), mentions: [target] });
        } else { await sock.sendMessage(groupJid, { text: t(lang, 'banFail')(name, r.status), mentions: [target] }); }
      } catch (_) { await sock.sendMessage(groupJid, { text: t(lang, 'banFailSimple')(name), mentions: [target] }); }
    }
  }
}

async function handleMuteCommand(sock, msg, cmd, groupJid, sender) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }

  const names = targets.map((j) => `@${bareJid(j)}`).join(', ');

  if (cmd.startsWith('?unmute')) {
    const group = mutedUsers.get(groupJid);
    for (const target of targets) {
      if (!group) break;
      for (const key of [...group.keys()]) {
        if (sameJid(key, target)) group.delete(key);
      }
    }
    if (group && group.size === 0) mutedUsers.delete(groupJid);
    saveMutes();
    await sock.sendMessage(groupJid, { text: t(lang, 'unmuted')(names), mentions: targets });
    return;
  }

  const rawDuration = cmd.replace(/^\?mute\s*/, '').replace(/@\d+\s*/g, '').trim();
  const ms = parseDuration(rawDuration);
  if (!ms) { await sock.sendMessage(groupJid, { text: t(lang, 'muteInvalid') }); return; }

  const botId = getBotId(sock);
  let meta;
  try { meta = await getGroupMeta(sock, groupJid); } catch (_) {}
  const ownerJid = meta?.owner;
  const duration = formatDuration(ms);
  const groupName = meta?.subject || 'Unknown Group';

  for (const target of targets) {
    if (sameJid(target, botId) || (sock.user?.lid && sameJid(target, sock.user.lid))) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantSelf') });
      continue;
    }
    if (sameJid(target, ownerJid)) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantOwner') });
      continue;
    }
    if (!mutedUsers.has(groupJid)) mutedUsers.set(groupJid, new Map());
    mutedUsers.get(groupJid).set(target, Date.now() + ms);
    bumpStat(groupJid, 'mutes');
    try { await sock.sendMessage(target, { text: t(lang, 'muteDm')(groupName, duration) }); } catch (_) {}
  }
  saveMutes();
  await sock.sendMessage(groupJid, { text: t(lang, 'muted')(names, duration), mentions: targets });
}

async function handleUnban(sock, msg, cmd, groupJid) {
  const lang = getGroupLang(groupJid);

  if (/^\?unban\s+all$/i.test(cmd.trim())) {
    const count = bannedUsers.get(groupJid)?.size || 0;
    bannedUsers.delete(groupJid);
    saveBannedUsers();
    await sock.sendMessage(groupJid, { text: t(lang, 'unbannedAll')(count) });
    return;
  }

  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }
  const group = bannedUsers.get(groupJid);
  if (!group) return;
  for (const target of targets) {
    for (const key of [...group]) {
      if (sameJid(key, target)) group.delete(key);
    }
  }
  if (group.size === 0) bannedUsers.delete(groupJid);
  saveBannedUsers();
  const names = targets.map((j) => `@${bareJid(j)}`).join(', ');
  await sock.sendMessage(groupJid, { text: t(lang, 'unbanned')(names), mentions: targets });
}

async function handleWarnings(sock, msg, cmd, groupJid) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }
  for (const target of targets) {
    const w = pruneWarnings(groupJid, target);
    if (w.length === 0) {
      await sock.sendMessage(groupJid, { text: t(lang, 'warningsNone')(bareJid(target)), mentions: [target] });
    } else {
      const entries = w.map((e, i) => `${i + 1}. ${e.reason} (${e.by})`).join('\n');
      await sock.sendMessage(groupJid, { text: t(lang, 'warningsList')(bareJid(target), w.length, getWarnLimit(groupJid), entries), mentions: [target] });
    }
  }
}

async function handleResetWarnings(sock, msg, cmd, groupJid) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }
  const users = warnings.get(groupJid);
  for (const target of targets) {
    let cleared = 0;
    if (users) {
      for (const key of [...users.keys()]) {
        if (sameJid(key, target)) cleared += (users.get(key) || []).length;
      }
    }
    if (!cleared) { await sock.sendMessage(groupJid, { text: t(lang, 'warningsNone')(bareJid(target)), mentions: [target] }); continue; }
    for (const key of [...users.keys()]) {
      if (sameJid(key, target)) users.delete(key);
    }
    if (users.size === 0) warnings.delete(groupJid);
    saveWarnings();
    await sock.sendMessage(groupJid, { text: t(lang, 'warningsReset')(bareJid(target), cleared), mentions: [target] });
  }
}

async function handleAdmins(sock, groupJid) {
  const lang = getGroupLang(groupJid);
  let meta;
  try { meta = await getGroupMeta(sock, groupJid, { force: true }); } catch (_) {}
  const admins = (meta?.participants || [])
    .filter((p) => p.admin === 'admin' || p.admin === 'superadmin' || p.isAdmin)
    .map((p) => p.phoneNumber || p.id || p.lid)
    .filter(Boolean);
  if (admins.length === 0) {
    await sock.sendMessage(groupJid, { text: t(lang, 'adminsEmpty') });
    return;
  }
  const list = admins.map((jid) => `• @${bareJid(jid)}`).join('\n');
  await sock.sendMessage(groupJid, { text: t(lang, 'adminsList')(list), mentions: admins });
}

async function handleAddWord(sock, cmd, groupJid) {
  const word = cmd.replace(/^\?addword\s*/, '').trim().toLowerCase();
  if (!word) return;
  if (!customBadwords.has(groupJid)) customBadwords.set(groupJid, new Set());
  customBadwords.get(groupJid).add(word);
  saveCustomBadwords();
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'wordAdded')(word) });
}

async function handleRemoveWord(sock, cmd, groupJid) {
  const word = cmd.replace(/^\?removeword\s*/, '').trim().toLowerCase();
  if (!word) return;
  const set = customBadwords.get(groupJid);
  const existed = set?.delete(word);
  if (existed) { saveCustomBadwords(); if (set.size === 0) customBadwords.delete(groupJid); }
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), existed ? 'wordRemoved' : 'wordNotFound')(word) });
}

async function handleSettings(sock, groupJid) {
  const lang = getGroupLang(groupJid);
  const s = groupSettings.get(groupJid) || {};
  const banCount = bannedUsers.get(groupJid)?.size || 0;
  const muteCount = mutedUsers.get(groupJid)?.size || 0;
  const customCount = customBadwords.get(groupJid)?.size || 0;
  const warnLimit = s.warnLimit ?? DEFAULT_WARN_LIMIT;
  const antiSpam = s.antiSpam !== false;
  const welcome = s.welcome || '-';
  const punish = s.warnPunish || 'ban';
  const punishDur = s.warnPunishDuration ? formatDuration(s.warnPunishDuration) : '';
  const langName = translations[lang]?.name || lang;
  const ignoredCount = ignoredUsers.get(groupJid)?.size || 0;
  const decayDays = getWarnDecayDays(groupJid);
  const decay = decayDays > 0 ? `${decayDays}d` : '-';
  const rules = (s.rules || '').trim() || '-';
  const msg = t(lang, 'settingsDisplay')(langName, lang, warnLimit, punish, punishDur, antiSpam ? 'ON' : 'OFF', banCount, muteCount, customCount, ignoredCount, welcome, s.goodbye || '-')
    + '\n' + t(lang, 'settingsExtra')(decay, rules);
  await sock.sendMessage(groupJid, { text: msg });
}

async function handleSetWarnDecay(sock, cmd, groupJid) {
  const lang = getGroupLang(groupJid);
  const raw = cmd.replace(/^\?set-warndecay\s*/, '').trim();
  const days = parseInt(raw, 10);
  if (!Number.isFinite(days) || days < 0) {
    await sock.sendMessage(groupJid, { text: t(lang, 'warnDecayInvalid') });
    return;
  }
  if (days === 0) delete groupSettings.get(groupJid)?.warnDecayDays;
  else setSetting(groupJid, 'warnDecayDays', days);
  saveSettings();
  await sock.sendMessage(groupJid, { text: t(lang, 'warnDecaySet')(days) });
}

async function handleSetRules(sock, cmd, groupJid) {
  const lang = getGroupLang(groupJid);
  const rules = cmd.replace(/^\?set-rules\s*/, '').trim();
  setSetting(groupJid, 'rules', rules);
  await sock.sendMessage(groupJid, { text: t(lang, rules ? 'rulesSet' : 'rulesCleared')(rules) });
}

async function handleSetWarnLimit(sock, cmd, groupJid) {
  const n = parseInt(cmd.replace(/^\?set-warnlimit\s*/, '').trim(), 10);
  if (!n || n < 1) return;
  setSetting(groupJid, 'warnLimit', n);
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'warnLimitSet')(n) });
}

async function handleSetWarnPunish(sock, cmd, groupJid) {
  const args = cmd.replace(/^\?set-warnpunish\s*/, '').trim().toLowerCase().split(/\s+/);
  const type = args[0];
  if (!['ban', 'kick', 'mute'].includes(type)) {
    await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'warnPunishInvalid') });
    return;
  }
  setSetting(groupJid, 'warnPunish', type);
  if (type === 'mute') {
    const ms = parseDuration(args[1] || '5m');
    setSetting(groupJid, 'warnPunishDuration', ms);
    await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'warnPunishSet')(type, formatDuration(ms)) });
  } else {
    await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'warnPunishSet')(type, '') });
  }
}

async function handleSetAntiSpam(sock, cmd, groupJid) {
  const val = cmd.replace(/^\?set-antispam\s*/, '').trim().toLowerCase();
  const on = val === 'on' || val === 'true' || val === '1';
  const off = val === 'off' || val === 'false' || val === '0';
  if (!on && !off) return;
  setSetting(groupJid, 'antiSpam', on);
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'antiSpamSet')(on ? 'ON' : 'OFF') });
}

async function handleSetWelcome(sock, cmd, groupJid) {
  const msg = cmd.replace(/^\?set-welcome\s*/, '').trim();
  if (!msg) { setSetting(groupJid, 'welcome', ''); }
  else { setSetting(groupJid, 'welcome', msg); }
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'welcomeSet')(msg || '(cleared)') });
}

async function handleSetGoodbye(sock, cmd, groupJid) {
  const msg = cmd.replace(/^\?set-goodbye\s*/, '').trim();
  if (!msg) { setSetting(groupJid, 'goodbye', ''); }
  else { setSetting(groupJid, 'goodbye', msg); }
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'goodbyeSet')(msg || '(cleared)') });
}

async function handlePurge(sock, cmd, groupJid) {
  const n = parseInt(cmd.replace(/^\?purge\s*/, '').trim(), 10);
  if (!n || n < 1 || n > PURGE_BUFFER) return;
  const buf = msgKeyBuffer.get(groupJid);
  if (!buf || buf.length === 0) return;
  const keys = buf.splice(-Math.min(n, buf.length));
  try {
    for (const key of keys) await sock.sendMessage(groupJid, { delete: key });
  } catch (_) {}
}

async function handleIgnore(sock, msg, groupJid) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }
  for (const target of targets) {
    if (!ignoredUsers.has(groupJid)) ignoredUsers.set(groupJid, new Set());
    ignoredUsers.get(groupJid).add(target);
  }
  saveIgnored();
  const nameList = targets.map((j) => `@${bareJid(j)}`).join(', ');
  await sock.sendMessage(groupJid, { text: t(lang, 'ignored')(nameList), mentions: targets });
}

async function handleUnignore(sock, msg, groupJid) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }
  const set = ignoredUsers.get(groupJid);
  for (const target of targets) {
    for (const key of [...(set || [])]) {
      if (sameJid(key, target)) set.delete(key);
    }
  }
  if (set && set.size === 0) ignoredUsers.delete(groupJid);
  saveIgnored();
  const nameList = targets.map((j) => `@${bareJid(j)}`).join(', ');
  await sock.sendMessage(groupJid, { text: t(lang, 'unignored')(nameList), mentions: targets });
}

async function handleStats(sock, groupJid) {
  const lang = getGroupLang(groupJid);
  const s = groupStats.get(groupJid) || { warns: 0, bans: 0, kicks: 0, mutes: 0, deleted: 0, today: 0 };
  const msg = t(lang, 'statsDisplay')(s.warns || 0, s.bans || 0, s.kicks || 0, s.mutes || 0, s.deleted || 0, s.today || 0);
  await sock.sendMessage(groupJid, { text: msg });
}

async function handleExport(sock, groupJid) {
  const data = {
    lang: groupLangs.get(groupJid) || DEFAULT_LANG,
    settings: groupSettings.get(groupJid) || {},
    banned: [...(bannedUsers.get(groupJid) || [])],
    ignored: [...(ignoredUsers.get(groupJid) || [])],
    customWords: [...(customBadwords.get(groupJid) || [])],
    customCommands: customCommands.get(groupJid) || [],
  };
  const code = Buffer.from(JSON.stringify(data)).toString('base64');
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'exported')(code) });
}

async function handleImport(sock, cmd, groupJid) {
  const code = cmd.replace(/^\?import\s*/, '').trim();
  try {
    const data = JSON.parse(Buffer.from(code, 'base64').toString('utf8'));
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('bad payload');

    if (data.settings && typeof data.settings === 'object' && !Array.isArray(data.settings)) {
      const settings = { ...data.settings };
      if (settings.warnDecayDays !== undefined) {
        const days = parseInt(settings.warnDecayDays, 10);
        if (Number.isFinite(days) && days > 0) settings.warnDecayDays = days;
        else delete settings.warnDecayDays;
      }
      if (settings.rules !== undefined) settings.rules = String(settings.rules).slice(0, 4000);
      groupSettings.set(groupJid, settings);
    }
    if (data.lang && translations[data.lang]) { groupLangs.set(groupJid, data.lang); saveGroupLangs(); }
    if (Array.isArray(data.banned)) { bannedUsers.set(groupJid, new Set(data.banned)); saveBannedUsers(); }
    if (Array.isArray(data.ignored)) { ignoredUsers.set(groupJid, new Set(data.ignored)); saveIgnored(); }
    if (Array.isArray(data.customWords)) { customBadwords.set(groupJid, new Set(data.customWords)); saveCustomBadwords(); }
    if (Array.isArray(data.customCommands)) { customCommands.set(groupJid, data.customCommands); saveCustomCommands(); }
    saveSettings();
    await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'imported') });
  } catch (_) {
    await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'importInvalid') });
  }
}

async function handleSetLang(sock, cmd, groupJid) {
  const code = cmd.replace(/^\?set-lang\s*/, '').trim().toLowerCase();
  if (!translations[code]) { await sock.sendMessage(groupJid, { text: t(DEFAULT_LANG, 'langUnknown')(code) }); return; }
  groupLangs.set(groupJid, code);
  saveGroupLangs();
  await sock.sendMessage(groupJid, { text: t(code, 'langSet')(code, translations[code].name) });
}

async function fetchText(url) {
  const safeUrl = await validateFetchUrl(url);
  if (!safeUrl) return 'Error: URL not allowed';

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let current = safeUrl;
    let res;
    for (let redirects = 0; redirects <= FETCH_MAX_REDIRECTS; redirects++) {
      res = await fetch(current, {
        signal: controller.signal,
        redirect: 'manual',
        headers: { 'User-Agent': 'wa-mod-bot' },
      });
      if (res.status < 300 || res.status >= 400) break;
      const location = res.headers.get('location');
      if (!location) break;
      const next = await validateFetchUrl(new URL(location, current).toString());
      if (!next) return 'Error: redirect not allowed';
      current = next;
    }
    if (!res.ok) return `HTTP ${res.status}`;
    const type = (res.headers.get('content-type') || '').toLowerCase();
    if (type && !/^(text\/|application\/(json|xml|x-www-form-urlencoded)|[^;]*\+(json|xml))/.test(type)) {
      return `Error: unsupported content type (${type.split(';')[0]})`;
    }
    return await readBodyLimited(res, FETCH_MAX_BYTES);
  } catch (err) {
    return `Error: ${err.message}`;
  } finally {
    clearTimeout(timer);
  }
}

/** Reject non-http(s), local hostnames and hosts resolving to private IPs. */
async function validateFetchUrl(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch (_) { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (isBlockedHostname(parsed.hostname)) return null;

  const literal = parsed.hostname.replace(/^\[|\]$/g, '');
  if (/^[\d.:]+$/.test(literal) && isPrivateIp(literal)) return null;

  let addresses;
  try {
    addresses = await dns.lookup(parsed.hostname, { all: true });
  } catch (_) {
    return null;
  }
  if (!addresses.length) return null;
  if (addresses.some((entry) => isPrivateIp(entry.address))) return null;
  return parsed.toString();
}

async function readBodyLimited(res, limit) {
  if (!res.body) return '';
  const decoder = new TextDecoder();
  let text = '';
  for await (const chunk of res.body) {
    text += decoder.decode(chunk, { stream: true });
    if (text.length > limit) break;
  }
  text += decoder.decode();
  return text.length > limit ? text.slice(0, limit) + '…' : text;
}

async function isSenderAdmin(sock, groupJid, senderJid) {
  if (!isGroup(groupJid) || !senderJid) return false;
  const cacheKey = `${groupJid}:${senderJid}`;
  const now = Date.now();
  const cached = senderAdminCache.get(cacheKey);
  if (cached && (now - cached.time) < ADMIN_CACHE_TTL) return cached.value;
  try {
    const meta = await getGroupMeta(sock, groupJid);
    const p = meta.participants.find((x) => isParticipantMatch(x, senderJid));
    const result = !!(p?.admin === 'admin' || p?.admin === 'superadmin' || p?.isAdmin);
    senderAdminCache.set(cacheKey, { time: now, value: result });
    return result;
  } catch (err) {
    logger.error({ err, groupJid, senderJid }, 'Failed to check sender admin status');
    return false;
  }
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

async function runCustomCommand(sock, cmd, msg, remoteJid, sender) {
  const cc = findCustomCommand(remoteJid, cmd);
  if (!cc) return false;

  if (cc.adminOnly && !(await isSenderAdmin(sock, remoteJid, sender))) return false;

  const replyJid = isGroup(remoteJid) ? remoteJid : sender;
  const args = cmd.replace(/^\S+\s*/, '').trim();
  const ctx = {
    user: bareJid(sender),
    mention: sender,
    args,
    result: '',
  };

  for (const step of cc.steps || []) {
    try {
      if (step.type === 'reply') {
        await sock.sendMessage(replyJid, { text: renderTemplate(step.text || '', ctx) });
      } else if (step.type === 'webfetch') {
        const url = renderTemplate(step.url || '', ctx);
        const body = await fetchText(url);
        storeFetchResult(ctx, body, (step.var || '').trim());
      } else if (step.type === 'command') {
        const cmdStr = renderTemplate(step.command || '', ctx).trim();
        if (cmdStr.startsWith('!') || cmdStr === '?rules') {
          await runPublicCommand(sock, cmdStr, replyJid, remoteJid);
        } else if (cmdStr.startsWith('?') && await isBotAdmin(sock, remoteJid)) {
          await runAdminCommand(sock, cmdStr, msg, remoteJid, sender);
        }
      }
    } catch (err) {
      logger.error({ err, step }, 'Custom command step failed');
    }
  }
  return true;
}

loadIgnored();
loadBannedUsers();
loadGroupLangs();
loadMutes();
loadWarnings();
loadCustomBadwords();
loadSettings();
loadCustomCommands();
loadStats();
loadNonAdminNotified();

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => { logger.error({ err }, 'Unhandled rejection'); });

connect().catch((err) => { logger.error(err, 'Fatal startup error'); process.exit(1); });

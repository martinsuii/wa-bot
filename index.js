const {
  default: makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  Browsers,
} = require('@whiskeysockets/baileys');
const { Boom } = require('@hapi/boom');
const qrcode = require('qrcode-terminal');
const { logger } = require('./logger');
const config = require('./config');
const approvals = require('./approvals');
const webui = require('./webui');
const { fetchText } = require('./fetch');
const { checkText, stripDiacritics } = require('./badwords');
const { t, DEFAULT_LANG, translations } = require('./lang');
const {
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
} = require('./store');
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
  commandToken,
  isPrivateIp,
  isBlockedHostname,
  isParticipantMatch,
  canonicalParticipantJid,
  sanitizeImportPayload,
} = require('./utils');

const AUTH_DIR = './auth';
const ADMIN_CACHE_TTL = 60_000;
const GROUP_META_TTL = 60_000;
const MAINTENANCE_INTERVAL = 60_000;
const ADMIN_REQUEST_INTERVAL = 86_400_000; // ask for admin at most once a day per group
const SPAM_WINDOW = 5000;
const SPAM_THRESHOLD = 5;
const SPAM_MUTE_DURATION = 300_000;
const PURGE_BUFFER = 100;

const adminCache = new Map();
const processedMsgIds = new Set();
const PROCESSED_MSG_LIMIT = 2000;
const spamTimestamps = new Map();
const msgKeyBuffer = new Map();
const senderAdminCache = new Map();
const groupMetaCache = new Map();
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

function isDuplicateMessage(msg) {
  const id = msg?.key?.id;
  if (!id) return false;
  const key = `${msg.key.remoteJid || ''}:${id}`;
  if (processedMsgIds.has(key)) return true;
  processedMsgIds.add(key);
  if (processedMsgIds.size > PROCESSED_MSG_LIMIT) {
    const oldest = processedMsgIds.values().next().value;
    if (oldest !== undefined) processedMsgIds.delete(oldest);
  }
  return false;
}

function getBotId(sock) {
  return sock.user?.id;
}

function isBotOwner(jid) {
  const owner = config.getConfig().ownerJid;
  return !!(owner && jid && sameJid(owner, jid));
}

function matchesBot(sock, jid) {
  if (!jid) return false;
  const botId = getBotId(sock);
  if (botId && sameJid(jid, botId)) return true;
  const lid = sock.user?.lid;
  return !!(lid && sameJid(jid, lid));
}

function isApprovalEnforced() {
  const cfg = config.getConfig();
  return !!(cfg.groupApproval?.enabled && (cfg.webui?.enabled || cfg.api?.enabled));
}

/** Groups that are blocked or awaiting approval have moderation disabled. */
function isGroupActive(groupJid) {
  if (approvals.isBlocked(groupJid)) return false;
  if (!isApprovalEnforced()) return true;
  return approvals.isApproved(groupJid);
}

async function leaveGroup(sock, groupJid) {
  if (!sock) return false;
  try {
    if (typeof sock.groupLeave === 'function') {
      await sock.groupLeave(groupJid);
    } else {
      const botId = getBotId(sock) || sock.user?.lid;
      if (!botId) return false;
      await sock.groupParticipantsUpdate(groupJid, [botId], 'remove');
    }
    groupMetaCache.delete(groupJid);
    adminCache.delete(groupJid);
    logger.info({ group: groupJid }, 'Left group');
    return true;
  } catch (err) {
    logger.error({ err, group: groupJid }, 'Failed to leave group');
    return false;
  }
}

/** Sync participating groups with approval state (called on connect/config change). */
async function syncGroupApprovals(sock) {
  if (!sock) return;
  let groups = {};
  try {
    groups = await sock.groupFetchAllParticipating() || {};
  } catch (err) {
    logger.error({ err }, 'Failed to fetch groups for approval sync');
    return;
  }
  const jids = Object.keys(groups);
  STATUS.groupsCount = jids.length;
  if (!approvals.isInitialized()) approvals.initializeExisting(jids);
  const enforced = isApprovalEnforced();

  for (const jid of jids) {
    const meta = groups[jid];
    if (approvals.isBlocked(jid)) {
      await leaveGroup(sock, jid);
      continue;
    }
    if (approvals.isApproved(jid)) continue;
    if (enforced) approvals.addPending(jid, meta?.subject || jid);
    else approvals.approve(jid);
  }
}

async function listGroupsForUi() {
  const live = new Map();
  if (currentSock) {
    try {
      const groups = await currentSock.groupFetchAllParticipating();
      for (const [jid, meta] of Object.entries(groups || {})) {
        live.set(jid, {
          jid,
          subject: meta?.subject || jid,
          size: meta?.participants?.length || 0,
        });
      }
    } catch (_) {}
  }
  const state = approvals.getState();
  const enforced = isApprovalEnforced();
  const out = [];

  for (const [jid, meta] of live) {
    let status = 'approved';
    if (approvals.isBlocked(jid)) status = 'blocked';
    else if (approvals.isApproved(jid)) status = 'approved';
    else status = enforced ? 'pending' : 'approved';
    if (status === 'pending') approvals.updatePendingSubject(jid, meta.subject);
    out.push({ ...meta, status, present: true });
  }
  for (const p of state.pending) {
    if (live.has(p.jid)) continue;
    out.push({
      jid: p.jid,
      subject: p.subject || p.jid,
      size: 0,
      status: 'pending',
      present: false,
      addedAt: p.addedAt,
    });
  }
  for (const jid of state.blocked) {
    if (live.has(jid)) continue;
    out.push({ jid, subject: jid, size: 0, status: 'blocked', present: false });
  }
  return out;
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

function trackMsgKey(groupJid, key) {
  if (!msgKeyBuffer.has(groupJid)) msgKeyBuffer.set(groupJid, []);
  const buf = msgKeyBuffer.get(groupJid);
  buf.push(key);
  if (buf.length > PURGE_BUFFER) buf.shift();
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

/** Drop stale cache/spam entries so long-running processes don't grow forever. */
function pruneCaches() {
  const now = Date.now();
  const spamCutoff = now - SPAM_WINDOW;
  for (const [gJid, users] of spamTimestamps) {
    for (const [user, stamps] of users) {
      while (stamps.length && stamps[0] < spamCutoff) stamps.shift();
      if (stamps.length === 0) users.delete(user);
    }
    if (users.size === 0) spamTimestamps.delete(gJid);
  }
  for (const [key, entry] of senderAdminCache) {
    if (now - entry.time >= ADMIN_CACHE_TTL) senderAdminCache.delete(key);
  }
  for (const [key, entry] of adminCache) {
    if (now - entry.time >= ADMIN_CACHE_TTL) adminCache.delete(key);
  }
  for (const [key, entry] of groupMetaCache) {
    if (now - entry.time >= GROUP_META_TTL) groupMetaCache.delete(key);
  }
}

function checkCustomWords(text, groupJid, allowed = null) {
  if (!text) return { found: false };
  const words = customBadwords.get(groupJid);
  if (!words || words.size === 0) return { found: false };
  const allowedSet = new Set([...(allowed || [])].map(w => stripDiacritics(String(w).toLowerCase())));
  const folded = new Set([...words].map(w => stripDiacritics(w.toLowerCase())));
  const tokens = stripDiacritics(text.toLowerCase()).split(/[\s\-_.,!?;:'"()\[\]{}<>\/\\|@#$%^&*+=~`]+/).filter(Boolean);
  for (const token of tokens) {
    if (allowedSet.has(token)) continue;
    if (folded.has(token)) return { found: true, word: token };
  }
  const compact = stripDiacritics(text.toLowerCase()).replace(/[^a-z0-9]/g, '');
  for (const w of folded) {
    if (allowedSet.has(w)) continue;
    if (w.length >= 3 && compact.includes(w)) return { found: true, word: w };
  }
  return { found: false };
}

function detectLinkViolation(text, groupJid) {
  const antiInvite = getSetting(groupJid, 'antiInvite', false);
  const antiLink = getSetting(groupJid, 'antiLink', false);
  if (!antiInvite && !antiLink) return null;
  if (antiInvite && /(?:chat\.whatsapp\.com|whatsapp\.com\/channel)\/\S+/i.test(text)) return 'invite';
  if (antiLink && (/(?:https?:\/\/|www\.)\S+/i.test(text) || /(?:wa\.me|t\.me|chat\.whatsapp\.com)\/\S+/i.test(text))) return 'link';
  return null;
}

async function autoPunish(sock, groupJid, userJid, groupName) {
  if (isBotOwner(userJid)) return false;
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
      if (!isGroupActive(jid)) continue;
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
      maintenanceTimer = setInterval(() => { notifyNonAdminGroups(sock); checkExpiredMutes(sock); pruneCaches(); }, MAINTENANCE_INTERVAL);
      syncGroupApprovals(sock).catch((err) => logger.error({ err }, 'Approval sync failed'));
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
      if (isDuplicateMessage(msg)) continue;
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

    const botParticipant = (participants || []).find((p) => matchesBot(sock, p));
    if ((action === 'add' || action === 'request_join') && botParticipant) {
      if (approvals.isBlocked(id)) {
        await leaveGroup(sock, id);
        return;
      }
      if (isApprovalEnforced()) {
        if (!approvals.isApproved(id)) approvals.addPending(id, meta?.subject || id);
      } else if (!approvals.isApproved(id)) {
        approvals.approve(id);
      }
    }

    if (!isGroupActive(id)) return;

    if (action === 'add' || action === 'request_join') {
      for (const p of participants) {
        if (matchesBot(sock, p)) continue;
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
            const text = renderTemplate(welcome, { user: `@${bareJid(canonical) || bareJid(p)}` });
            await sock.sendMessage(id, { text, mentions: [p] });
          } catch (_) {}
        }
      }
    }

    if (action === 'remove') {
      const goodbye = getSetting(id, 'goodbye', '');
      if (goodbye) {
        for (const p of participants) {
          if (matchesBot(sock, p)) continue;
          if (author && sameJid(author, p)) continue;
          const canonical = meta ? canonicalParticipantJid(meta, p) : p;
          try {
            const text = renderTemplate(goodbye, { user: `@${bareJid(canonical) || bareJid(p)}` });
            await sock.sendMessage(id, { text, mentions: [p] });
          } catch (_) {}
        }
      }
    }
  });

  sock.ev.on('group.join-request', async ({ id, participant }) => {
    if (!isGroupActive(id)) return;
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
  try { webui.stop(); } catch (_) {}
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

async function runPublicCommand(sock, cmd, replyJid, remoteJid, sender) {
  const lang = getGroupLang(remoteJid);
  if (cmd === '!ping') { await sock.sendMessage(replyJid, { text: t(lang, 'pong') }); return true; }
  if (cmd === '!whoami') {
    const id = sender ? stripDevice(sender) : '';
    await sock.sendMessage(replyJid, { text: t(lang, 'whoami')(id) });
    return true;
  }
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
    '?help': async () => {
      const lang = getGroupLang(remoteJid);
      const codes = Object.keys(translations).map(c => c === lang ? `*${c}*` : c).join(', ');
      await sock.sendMessage(remoteJid, { text: t(lang, 'helpAdmin') + '\n' + t(lang, 'helpAdminExtra') + '\n\n*Available languages:* ' + codes });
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
    '?set-antilink': () => handleSetToggleSetting(sock, cmd, remoteJid, 'antiLink', 'antiLinkSet'),
    '?set-antiinvite': () => handleSetToggleSetting(sock, cmd, remoteJid, 'antiInvite', 'antiInviteSet'),
    '?set-sensitivity': () => handleSetSensitivity(sock, cmd, remoteJid),
    '?addallowword': () => handleAddAllowWord(sock, cmd, remoteJid),
    '?removeallowword': () => handleRemoveAllowWord(sock, cmd, remoteJid),
    '?set-welcome': () => handleSetWelcome(sock, cmd, remoteJid),
    '?set-goodbye': () => handleSetGoodbye(sock, cmd, remoteJid),
    '?purge': () => handlePurge(sock, cmd, remoteJid),
    '?ignore': () => handleIgnore(sock, msg, remoteJid),
    '?unignore': () => handleUnignore(sock, msg, remoteJid),
    '?stats': () => handleStats(sock, remoteJid),
    '?export': () => handleExport(sock, remoteJid),
    '?import': () => handleImport(sock, cmd, remoteJid),
  };

  const token = commandToken(cmd);
  const handler = commandMap[token];
  if (!handler) return false;

  // Admin commands must be issued by a group admin, not just run through a
  // group where the bot itself happens to be admin.
  if (!(await isSenderAdmin(sock, remoteJid, sender))) {
    const lang = getGroupLang(remoteJid);
    try { await sock.sendMessage(remoteJid, { text: t(lang, 'notAdmin') }); } catch (_) {}
    return true;
  }

  await handler();
  return true;
}

async function handleMessage(sock, msg) {
  if (!msg.key || msg.key.fromMe) return;
  const remoteJid = msg.key.remoteJid;
  if (!remoteJid) return;

  let sender = msg.key.participant || remoteJid;
  const text = extractText(msg.message);
  if (!text) return;
  const group = isGroup(remoteJid);
  if (group && !isGroupActive(remoteJid)) return;
  if (group) sender = await resolveSenderJid(sock, remoteJid, sender);

  if (group) trackMsgKey(remoteJid, msg.key);

  // Ignored users skip all moderation (mute/spam/profanity) but can still use commands.
  const ignored = group && isIgnored(remoteJid, sender);
  const senderIsOwner = group && isBotOwner(sender);
  // Admins and the configured bot owner are exempt from moderation (including mute enforcement).
  const senderIsAdmin = group && !ignored && !senderIsOwner ? await isSenderAdmin(sock, remoteJid, sender) : false;
  const senderExempt = senderIsOwner || senderIsAdmin;

  if (group && !ignored && !senderExempt && isMuted(remoteJid, sender)) {
    await sock.sendMessage(remoteJid, { delete: msg.key });
    addWarning(remoteJid, sender, 'muted', 'bot');
    let groupName = 'Unknown Group';
    try { groupName = (await getGroupMeta(sock, remoteJid)).subject || groupName; } catch (_) {}
    await autoPunish(sock, remoteJid, sender, groupName);
    return;
  }

  const cmd = text.trim();
  const replyJid = group ? remoteJid : sender;

  if (await runPublicCommand(sock, cmd, replyJid, remoteJid, sender)) return;

  if (!group) return;

  if (!ignored && !senderExempt && checkSpam(remoteJid, sender)) {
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

  if (ignored || senderExempt) return;

  const linkViolation = detectLinkViolation(text, remoteJid);
  const allowed = allowedWords.get(remoteJid);
  const sensitivity = getSetting(remoteJid, 'sensitivity', 'normal');
  let badResult = { found: false };
  if (!linkViolation) {
    badResult = checkCustomWords(text, remoteJid, allowed);
    if (!badResult.found) badResult = checkText(text, { allowedWords: allowed, sensitivity });
  }
  if (!linkViolation && !badResult.found) return;

  let groupName = 'Unknown Group';
  try { groupName = (await getGroupMeta(sock, remoteJid)).subject || groupName; } catch (_) {}

  await sock.sendMessage(remoteJid, { delete: msg.key });
  bumpStat(remoteJid, 'deleted');

  const lang = getGroupLang(remoteJid);
  if (linkViolation) {
    const warnKey = linkViolation === 'invite' ? 'inviteWarn' : 'linkWarn';
    try { await sock.sendMessage(sender, { text: t(lang, warnKey)(groupName) }); } catch (_) {}
    addWarning(remoteJid, sender, linkViolation, 'bot');
  } else {
    const warnMsg = t(lang, 'profanityWarn')(groupName);
    try { await sock.sendMessage(sender, { text: warnMsg }); } catch (_) {}
    addWarning(remoteJid, sender, badResult.word, 'bot');
  }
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
    if (isBotOwner(target)) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantBotOwner') });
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

function formatNameList(jids) {
  return jids.map((j) => `@${bareJid(j)}`).join(', ');
}

async function handleMuteCommand(sock, msg, cmd, groupJid, sender) {
  const targets = await resolveTargetJids(sock, groupJid, getTargetJids(msg.message));
  const lang = getGroupLang(groupJid);
  if (targets.length === 0) { await sock.sendMessage(groupJid, { text: t(lang, 'noMention') }); return; }

  if (cmd.startsWith('?unmute')) {
    const group = mutedUsers.get(groupJid);
    const unmuted = [];
    const notMuted = [];
    for (const target of targets) {
      let matched = false;
      if (group) {
        for (const key of [...group.keys()]) {
          if (sameJid(key, target)) { group.delete(key); matched = true; }
        }
      }
      if (matched) unmuted.push(target);
      else notMuted.push(target);
    }
    if (group && group.size === 0) mutedUsers.delete(groupJid);
    if (unmuted.length) {
      saveMutes();
      await sock.sendMessage(groupJid, { text: t(lang, 'unmuted')(formatNameList(unmuted)), mentions: unmuted });
    }
    if (notMuted.length) {
      await sock.sendMessage(groupJid, { text: t(lang, 'notMuted')(formatNameList(notMuted)), mentions: notMuted });
    }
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
  const muted = [];

  for (const target of targets) {
    if (sameJid(target, botId) || (sock.user?.lid && sameJid(target, sock.user.lid))) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantSelf') });
      continue;
    }
    if (sameJid(target, ownerJid)) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantOwner') });
      continue;
    }
    if (isBotOwner(target)) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantBotOwner'), mentions: [target] });
      continue;
    }
    const participant = meta?.participants?.find((p) => isParticipantMatch(p, target));
    if (participant?.admin === 'admin' || participant?.admin === 'superadmin' || participant?.isAdmin) {
      await sock.sendMessage(groupJid, { text: t(lang, 'cantAdmin'), mentions: [target] });
      continue;
    }
    if (!mutedUsers.has(groupJid)) mutedUsers.set(groupJid, new Map());
    mutedUsers.get(groupJid).set(target, Date.now() + ms);
    bumpStat(groupJid, 'mutes');
    muted.push(target);
    try { await sock.sendMessage(target, { text: t(lang, 'muteDm')(groupName, duration) }); } catch (_) {}
  }
  if (muted.length) {
    saveMutes();
    await sock.sendMessage(groupJid, { text: t(lang, 'muted')(formatNameList(muted), duration), mentions: muted });
  }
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
  const unbanned = [];
  const notBanned = [];
  for (const target of targets) {
    let matched = false;
    if (group) {
      for (const key of [...group]) {
        if (sameJid(key, target)) { group.delete(key); matched = true; }
      }
    }
    if (matched) unbanned.push(target);
    else notBanned.push(target);
  }
  if (group && group.size === 0) bannedUsers.delete(groupJid);
  if (unbanned.length) {
    saveBannedUsers();
    await sock.sendMessage(groupJid, { text: t(lang, 'unbanned')(formatNameList(unbanned)), mentions: unbanned });
  }
  if (notBanned.length) {
    await sock.sendMessage(groupJid, { text: t(lang, 'notBanned')(formatNameList(notBanned)), mentions: notBanned });
  }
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

async function handleAddAllowWord(sock, cmd, groupJid) {
  const word = cmd.replace(/^\?addallowword\s*/, '').trim().toLowerCase();
  if (!word) return;
  if (!allowedWords.has(groupJid)) allowedWords.set(groupJid, new Set());
  allowedWords.get(groupJid).add(word);
  saveAllowedWords();
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'allowWordAdded')(word) });
}

async function handleRemoveAllowWord(sock, cmd, groupJid) {
  const word = cmd.replace(/^\?removeallowword\s*/, '').trim().toLowerCase();
  if (!word) return;
  const set = allowedWords.get(groupJid);
  const existed = set?.delete(word);
  if (existed) { saveAllowedWords(); if (set.size === 0) allowedWords.delete(groupJid); }
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), existed ? 'allowWordRemoved' : 'allowWordNotFound')(word) });
}

async function handleSettings(sock, groupJid) {
  const lang = getGroupLang(groupJid);
  const s = groupSettings.get(groupJid) || {};
  const banCount = bannedUsers.get(groupJid)?.size || 0;
  const muteCount = mutedUsers.get(groupJid)?.size || 0;
  const customCount = customBadwords.get(groupJid)?.size || 0;
  const allowedCount = allowedWords.get(groupJid)?.size || 0;
  const sensitivity = s.sensitivity || 'normal';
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
    + '\n' + t(lang, 'settingsExtra')(decay, rules)
    + `\n*Sensitivity:* ${sensitivity}`
    + `\n*Anti-link:* ${s.antiLink ? 'ON' : 'OFF'}`
    + `\n*Anti-invite:* ${s.antiInvite ? 'ON' : 'OFF'}`
    + `\n*Allowed words:* ${allowedCount}`;
  await sock.sendMessage(groupJid, { text: msg });
}

async function handleSetWarnDecay(sock, cmd, groupJid) {
  const lang = getGroupLang(groupJid);
  const raw = cmd.replace(/^\?set-warndecay\s*/, '').trim();
  if (!/^\d+$/.test(raw)) {
    await sock.sendMessage(groupJid, { text: t(lang, 'warnDecayInvalid') });
    return;
  }
  const days = parseInt(raw, 10);
  if (!Number.isFinite(days) || days < 0 || days > 3650) {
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
  const raw = cmd.replace(/^\?set-warnlimit\s*/, '').trim();
  if (!/^\d+$/.test(raw)) return;
  const n = parseInt(raw, 10);
  if (!n || n < 1 || n > 100) return;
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
  if (type === 'mute') {
    const ms = parseDuration(args[1] || '5m');
    if (!ms) {
      await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'warnPunishInvalid') });
      return;
    }
    setSetting(groupJid, 'warnPunish', type);
    setSetting(groupJid, 'warnPunishDuration', ms);
    await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'warnPunishSet')(type, formatDuration(ms)) });
  } else {
    setSetting(groupJid, 'warnPunish', type);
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

async function handleSetToggleSetting(sock, cmd, groupJid, key, translationKey) {
  const val = cmd.replace(/^\?\S+\s*/, '').trim().toLowerCase();
  const on = val === 'on' || val === 'true' || val === '1';
  const off = val === 'off' || val === 'false' || val === '0';
  if (!on && !off) return;
  setSetting(groupJid, key, on);
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), translationKey)(on ? 'ON' : 'OFF') });
}

async function handleSetSensitivity(sock, cmd, groupJid) {
  const lang = getGroupLang(groupJid);
  const val = cmd.replace(/^\?set-sensitivity\s*/, '').trim().toLowerCase();
  if (!['low', 'normal', 'strict'].includes(val)) {
    await sock.sendMessage(groupJid, { text: t(lang, 'sensitivityInvalid') });
    return;
  }
  setSetting(groupJid, 'sensitivity', val);
  await sock.sendMessage(groupJid, { text: t(lang, 'sensitivitySet')(val) });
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
    allowedWords: [...(allowedWords.get(groupJid) || [])],
    customCommands: customCommands.get(groupJid) || [],
  };
  const code = Buffer.from(JSON.stringify(data)).toString('base64');
  await sock.sendMessage(groupJid, { text: t(getGroupLang(groupJid), 'exported')(code) });
}

async function handleImport(sock, cmd, groupJid) {
  const code = cmd.replace(/^\?import\s*/, '').trim();
  try {
    const raw = JSON.parse(Buffer.from(code, 'base64').toString('utf8'));
    const data = sanitizeImportPayload(raw, Object.keys(translations));
    if (!data) throw new Error('bad payload');

    if (data.settings) groupSettings.set(groupJid, data.settings);
    if (data.lang) { groupLangs.set(groupJid, data.lang); saveGroupLangs(); }
    if (data.banned) { bannedUsers.set(groupJid, new Set(data.banned)); saveBannedUsers(); }
    if (data.ignored) { ignoredUsers.set(groupJid, new Set(data.ignored)); saveIgnored(); }
    if (data.customWords) { customBadwords.set(groupJid, new Set(data.customWords)); saveCustomBadwords(); }
    if (data.allowedWords) { allowedWords.set(groupJid, new Set(data.allowedWords)); saveAllowedWords(); }
    if (data.customCommands) { customCommands.set(groupJid, data.customCommands); saveCustomCommands(); }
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
          await runPublicCommand(sock, cmdStr, replyJid, remoteJid, sender);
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
loadAllowedWords();
loadSettings();
loadCustomCommands();
loadStats();
loadNonAdminNotified();

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('unhandledRejection', (err) => { logger.error({ err }, 'Unhandled rejection'); });

webui.start({
  getStatus: () => ({
    connected: STATUS.connected,
    uptimeMs: Date.now() - STATUS.startTime,
    groupsCount: STATUS.groupsCount,
    ownerJid: config.getConfig().ownerJid,
  }),
  listGroups: listGroupsForUi,
  leaveGroup: (jid) => leaveGroup(currentSock, jid),
  sendMessage: async (to, text, mentions) => {
    const sock = currentSock;
    if (!sock || !STATUS.connected) {
      const err = new Error('Bot is not connected');
      err.statusCode = 503;
      throw err;
    }
    const payload = { text };
    if (mentions && mentions.length) payload.mentions = mentions;
    const sent = await sock.sendMessage(to, payload);
    return { id: sent?.key?.id || null, to };
  },
  getGroupInfo: async (jid) => {
    const sock = currentSock;
    if (!sock || !STATUS.connected) {
      const err = new Error('Bot is not connected');
      err.statusCode = 503;
      throw err;
    }
    const meta = await getGroupMeta(sock, jid, { force: true });
    const participants = (meta.participants || []).map((p) => ({
      id: p.id || null,
      phoneNumber: p.phoneNumber || null,
      lid: p.lid || null,
      admin: p.admin || null,
    }));
    return {
      jid,
      subject: meta.subject || jid,
      size: participants.length,
      participants,
    };
  },
  onConfigChanged: () => {
    if (currentSock) {
      syncGroupApprovals(currentSock).catch((err) => logger.error({ err }, 'Approval sync failed'));
    }
  },
});

connect().catch((err) => { logger.error(err, 'Fatal startup error'); process.exit(1); });

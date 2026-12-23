'use strict';

/**
 * Pure helpers used by the bot. Kept free of Baileys/fs dependencies so they
 * can be unit-tested in isolation.
 */

const MESSAGE_WRAPPERS = [
  'ephemeralMessage',
  'viewOnceMessage',
  'viewOnceMessageV2',
  'viewOnceMessageV2Extension',
  'documentWithCaptionMessage',
  'editedMessage',
  'deviceSentMessage',
];

/** Peel off container messages (disappearing, view-once, edited, ...). */
function unwrapMessage(message) {
  let current = message;
  for (let i = 0; i < MESSAGE_WRAPPERS.length + 2 && current; i++) {
    const wrapper = MESSAGE_WRAPPERS.find((key) => current[key]?.message);
    if (!wrapper) break;
    current = current[wrapper].message;
  }
  return current || null;
}

/** Extract the user-visible text from any supported message shape. */
function extractText(message) {
  const m = unwrapMessage(message);
  if (!m) return null;
  if (m.conversation) return m.conversation;
  if (m.extendedTextMessage?.text) return m.extendedTextMessage.text;
  if (m.imageMessage?.caption) return m.imageMessage.caption;
  if (m.videoMessage?.caption) return m.videoMessage.caption;
  if (m.documentMessage?.caption) return m.documentMessage.caption;
  if (m.audioMessage?.caption) return m.audioMessage.caption;
  if (m.buttonsResponseMessage?.selectedDisplayText) return m.buttonsResponseMessage.selectedDisplayText;
  if (m.buttonsResponseMessage?.selectedButtonId) return m.buttonsResponseMessage.selectedButtonId;
  if (m.listResponseMessage?.title) return m.listResponseMessage.title;
  if (m.listResponseMessage?.singleSelectReply?.selectedRowId) {
    return m.listResponseMessage.singleSelectReply.selectedRowId;
  }
  if (m.templateButtonReplyMessage?.selectedDisplayText) return m.templateButtonReplyMessage.selectedDisplayText;
  if (m.templateButtonReplyMessage?.selectedId) return m.templateButtonReplyMessage.selectedId;
  if (m.reactionMessage?.text) return m.reactionMessage.text;
  return null;
}

/** First contextInfo found on the (unwrapped) message. */
function getContextInfo(message) {
  const m = unwrapMessage(message);
  if (!m) return null;
  for (const key of Object.keys(m)) {
    const info = m[key]?.contextInfo;
    if (info) return info;
  }
  return null;
}

function getMentionedJids(message) {
  const info = getContextInfo(message);
  return info?.mentionedJid?.length ? info.mentionedJid : [];
}

/**
 * Command targets: explicit @mentions win, otherwise the author of the
 * message being replied to.
 */
function getTargetJids(message) {
  const mentioned = getMentionedJids(message);
  if (mentioned.length > 0) return mentioned;
  const participant = getContextInfo(message)?.participant;
  return participant ? [participant] : [];
}

function parseDuration(text) {
  const match = String(text).trim().match(/^(\d+)\s*(s|m|h|d)?$/i);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  return n * ({ s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 })[(match[2] || 'm').toLowerCase()];
}

function formatDuration(ms) {
  if (ms >= 86_400_000) return `${ms / 86_400_000}d`;
  if (ms >= 3_600_000) return `${ms / 3_600_000}h`;
  if (ms >= 60_000) return `${ms / 60_000}m`;
  return `${ms / 1000}s`;
}

function renderTemplate(str, ctx) {
  return String(str).replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(ctx, key) ? String(ctx[key]) : match
  ));
}

/** Store a web-fetch result on the template context, flattening JSON objects. */
const RESERVED_TEMPLATE_KEYS = new Set(['user', 'mention', 'args', 'result', '__proto__', 'constructor', 'prototype']);

function storeFetchResult(ctx, raw, varName) {
  ctx.result = raw;
  const safeVar = varName && !RESERVED_TEMPLATE_KEYS.has(varName) ? varName : '';
  if (safeVar) ctx[safeVar] = raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
        if (RESERVED_TEMPLATE_KEYS.has(key)) continue;
        ctx[key] = typeof value === 'string'
          ? value
          : (value == null ? '' : (typeof value === 'object' ? JSON.stringify(value) : String(value)));
      }
    }
  } catch (_) {}
}

/** User part of a JID, without device suffix or server. */
function bareJid(jid) {
  if (!jid) return null;
  return String(jid).split('@')[0].split(':')[0];
}

/** Compare two JIDs ignoring device suffix (`123:4@s.whatsapp.net` vs `123@...`).
 *  Different servers (e.g. `@lid` vs `@s.whatsapp.net`) never compare equal. */
function sameJid(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  if (bareJid(a) !== bareJid(b)) return false;
  const serverA = jidServer(a);
  const serverB = jidServer(b);
  return !serverA || !serverB || serverA === serverB;
}

function jidServer(jid) {
  const str = String(jid);
  const at = str.indexOf('@');
  return at === -1 ? null : str.slice(at + 1);
}

/** Normalize a user-supplied target (JID or phone number) into a WhatsApp JID. */
function normalizeTargetJid(input) {
  if (typeof input === 'number' && Number.isFinite(input)) input = String(input);
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw) return null;

  if (raw.includes('@')) {
    const at = raw.lastIndexOf('@');
    const userPart = raw.slice(0, at);
    let server = raw.slice(at + 1).toLowerCase();
    if (server === 'c.us') server = 's.whatsapp.net';
    if (!['s.whatsapp.net', 'g.us', 'lid'].includes(server)) return null;
    if (server === 'g.us') {
      if (!/^[0-9-]+$/.test(userPart)) return null;
      return `${userPart}@g.us`;
    }
    const baseUser = userPart.split(':')[0];
    if (!/^\d+$/.test(baseUser)) return null;
    return `${baseUser}@${server}`;
  }

  const compact = raw.replace(/[\s\-().]/g, '');
  if (!/^\+?\d+$/.test(compact)) return null;
  const digits = compact.replace(/^\+/, '');
  if (digits.length < 5 || digits.length > 15) return null;
  return `${digits}@s.whatsapp.net`;
}

/** Remove the `:device` part while keeping the server. */
function stripDevice(jid) {
  return String(jid).replace(/:\d+@/, '@');
}

function commandToken(cmd) {
  return String(cmd).trim().split(/\s+/)[0];
}

function findCustomCommandFor(list, cmd) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const trigger = String(cmd).split(/\s+/)[0].toLowerCase();
  for (const entry of list) {
    if (String(entry.prefix + entry.name).toLowerCase() === trigger) return entry;
  }
  return null;
}

function expandIpv6(addr) {
  if ((addr.match(/::/g) || []).length > 1) return null;
  const hasDoubleColon = addr.includes('::');
  const [left, right] = hasDoubleColon ? addr.split('::') : [addr, null];

  const parseGroups = (part) => {
    if (part === '') return [];
    const items = part.split(':');
    const groups = [];
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (item.includes('.')) {
        if (i !== items.length - 1) return null;
        const v4 = item.split('.').map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(item)) return null;
        groups.push(parseInt(item, 16));
      }
    }
    return groups;
  };

  const leftGroups = parseGroups(left);
  const rightGroups = right === null ? [] : parseGroups(right);
  if (!leftGroups || !rightGroups) return null;
  if (right === null) {
    if (leftGroups.length !== 8) return null;
    return leftGroups;
  }
  const missing = 8 - leftGroups.length - rightGroups.length;
  if (missing < 1) return null;
  return [...leftGroups, ...Array(missing).fill(0), ...rightGroups];
}

/** Return true for loopback/private/link-local/multicast/reserved IPs. */
function isPrivateIp(ip) {
  const addr = String(ip).replace(/^\[|\]$/g, '').toLowerCase().split('%')[0];
  if (!addr) return true;

  if (addr.includes(':')) {
    const groups = expandIpv6(addr);
    if (!groups) return true; // malformed IPv6 fails closed
    const g = groups;
    if (g.every((x) => x === 0)) return true;                        // ::
    if (g.slice(0, 7).every((x) => x === 0) && g[7] === 1) return true; // ::1

    const embeddedV4 = (hi, lo) => `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
    // ::ffff:0:0/96 IPv4-mapped addresses
    if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
      return isPrivateIp(embeddedV4(g[6], g[7]));
    }
    // ::/96 deprecated IPv4-compatible addresses
    if (g.slice(0, 6).every((x) => x === 0)) {
      return isPrivateIp(embeddedV4(g[6], g[7]));
    }
    // 64:ff9b::/96 NAT64 well-known prefix
    if (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every((x) => x === 0)) {
      return isPrivateIp(embeddedV4(g[6], g[7]));
    }
    // 2002::/16 6to4 embeds an IPv4 address in groups 1-2
    if (g[0] === 0x2002) {
      return isPrivateIp(embeddedV4(g[1], g[2]));
    }

    if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7 unique local
    if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10 link local
    if ((g[0] & 0xffc0) === 0xfec0) return true; // fec0::/10 site local (deprecated)
    if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8 multicast
    if (g[0] === 0x0100 && g.slice(1, 4).every((x) => x === 0)) return true; // 100::/64 discard
    if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32 documentation
    return false;
  }

  const parts = addr.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 192 && b === 0) return true;                       // 192.0.0.0/24
  if (a === 198 && (b === 18 || b === 19)) return true;        // benchmarking
  if (a >= 224) return true;                                   // multicast/reserved
  return false;
}

/** Hostnames that must never be fetched (local names and exotic IP encodings). */
function isBlockedHostname(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/\.$/, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  if (host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.home.arpa')) return true;
  if (host === 'metadata' || host === 'metadata.google.internal') return true;
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  return false;
}

function participantIds(participant) {
  const ids = new Set();
  for (const value of [participant?.id, participant?.lid, participant?.phoneNumber]) {
    if (!value) continue;
    ids.add(value);
    ids.add(stripDevice(value));
  }
  return ids;
}

function jidCandidates(jid) {
  if (!jid) return [];
  return [...new Set([jid, stripDevice(jid)])].filter(Boolean);
}

/** True when `jid` refers to this participant (id / lid / phoneNumber). */
function isParticipantMatch(participant, jid) {
  const ids = participantIds(participant);
  return jidCandidates(jid).some((candidate) => ids.has(candidate));
}

/**
 * Canonical identity for a participant. Prefers a phone-number JID when the
 * group metadata exposes one, so warnings/bans/mutes stay keyed consistently
 * even in LID-addressed groups.
 */
function canonicalParticipantJid(meta, jid) {
  if (!meta?.participants?.length || !jid) return jid;
  const p = meta.participants.find((x) => isParticipantMatch(x, jid));
  if (!p) return jid;
  if (p.phoneNumber) return p.phoneNumber;
  if (typeof p.id === 'string' && p.id.endsWith('@s.whatsapp.net')) return p.id;
  return p.id || p.lid || jid;
}


const MAX_IMPORT_TEXT = 4000;
const MAX_IMPORT_ITEMS = 1000;
const MAX_CUSTOM_COMMANDS = 100;
const MAX_CUSTOM_STEPS = 20;
const MAX_MUTE_MS = 365 * 86_400_000;

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function sanitizeImportSettings(input) {
  if (!isPlainObject(input)) return null;
  const out = {};
  const intInRange = (value, min, max) => {
    if (typeof value !== 'number' && typeof value !== 'string') return null;
    if (typeof value === 'string' && !/^\d+$/.test(value.trim())) return null;
    const n = Number(value);
    return Number.isInteger(n) && n >= min && n <= max ? n : null;
  };

  const warnLimit = intInRange(input.warnLimit, 1, 100);
  if (warnLimit !== null) out.warnLimit = warnLimit;

  if (input.warnDecayDays !== undefined) {
    const days = intInRange(input.warnDecayDays, 0, 3650);
    if (days !== null && days > 0) out.warnDecayDays = days;
  }

  if (typeof input.warnPunish === 'string' && ['ban', 'kick', 'mute'].includes(input.warnPunish)) {
    out.warnPunish = input.warnPunish;
  }

  if (input.warnPunishDuration !== undefined) {
    const ms = intInRange(input.warnPunishDuration, 1, MAX_MUTE_MS);
    if (ms !== null) out.warnPunishDuration = ms;
  }

  if (typeof input.antiSpam === 'boolean') out.antiSpam = input.antiSpam;
  if (typeof input.antiLink === 'boolean') out.antiLink = input.antiLink;
  if (typeof input.antiInvite === 'boolean') out.antiInvite = input.antiInvite;
  if (typeof input.sensitivity === 'string' && ['low', 'normal', 'strict'].includes(input.sensitivity)) {
    out.sensitivity = input.sensitivity;
  }

  for (const key of ['welcome', 'goodbye', 'rules']) {
    if (typeof input[key] === 'string') out[key] = input[key].slice(0, MAX_IMPORT_TEXT);
  }
  return out;
}

function sanitizeStringList(input, { maxItems = MAX_IMPORT_ITEMS, maxLen = 200 } = {}) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const item of input) {
    if (out.length >= maxItems) break;
    if (typeof item !== 'string') continue;
    const value = item.trim().slice(0, maxLen);
    if (value) out.push(value);
  }
  return out;
}

function sanitizeCustomCommands(input) {
  if (!Array.isArray(input)) return null;
  const out = [];
  for (const entry of input) {
    if (out.length >= MAX_CUSTOM_COMMANDS) break;
    if (!isPlainObject(entry)) continue;
    const name = typeof entry.name === 'string' ? entry.name.trim().slice(0, 50) : '';
    if (!name) continue;
    const steps = [];
    if (Array.isArray(entry.steps)) {
      for (const step of entry.steps) {
        if (steps.length >= MAX_CUSTOM_STEPS) break;
        if (!isPlainObject(step)) continue;
        if (step.type === 'reply' && typeof step.text === 'string') {
          steps.push({ type: 'reply', text: step.text.slice(0, MAX_IMPORT_TEXT) });
        } else if (step.type === 'webfetch' && typeof step.url === 'string') {
          const varName = typeof step.var === 'string' ? step.var.trim() : '';
          steps.push({
            type: 'webfetch',
            url: step.url.slice(0, 2000),
            var: /^[A-Za-z_][A-Za-z0-9_]{0,49}$/.test(varName) && !RESERVED_TEMPLATE_KEYS.has(varName) ? varName : '',
          });
        } else if (step.type === 'command' && typeof step.command === 'string') {
          steps.push({ type: 'command', command: step.command.slice(0, 500) });
        }
      }
    }
    out.push({
      prefix: entry.prefix === '!' ? '!' : '?',
      name,
      adminOnly: !!entry.adminOnly,
      steps,
    });
  }
  return out;
}

/** Validate and normalize an `?import` payload. Returns null when malformed. */
function sanitizeImportPayload(data, validLangs = []) {
  const out = {};
  if (!isPlainObject(data)) return null;

  if (data.settings !== undefined) {
    const settings = sanitizeImportSettings(data.settings);
    if (!settings) return null;
    out.settings = settings;
  }
  if (data.lang !== undefined) {
    if (typeof data.lang !== 'string' || !validLangs.includes(data.lang)) return null;
    out.lang = data.lang;
  }
  for (const field of ['banned', 'ignored', 'customWords', 'allowedWords']) {
    if (data[field] !== undefined) {
      const list = sanitizeStringList(data[field]);
      if (!list) return null;
      out[field] = list;
    }
  }
  if (data.customCommands !== undefined) {
    const commands = sanitizeCustomCommands(data.customCommands);
    if (!commands) return null;
    out.customCommands = commands;
  }
  return out;
}

module.exports = {
  MESSAGE_WRAPPERS,
  unwrapMessage,
  extractText,
  getContextInfo,
  getMentionedJids,
  getTargetJids,
  parseDuration,
  formatDuration,
  renderTemplate,
  storeFetchResult,
  bareJid,
  jidServer,
  stripDevice,
  sameJid,
  normalizeTargetJid,
  commandToken,
  findCustomCommandFor,
  isPrivateIp,
  isBlockedHostname,
  participantIds,
  jidCandidates,
  isParticipantMatch,
  canonicalParticipantJid,
  expandIpv6,
  sanitizeImportSettings,
  sanitizeStringList,
  sanitizeCustomCommands,
  sanitizeImportPayload,
};

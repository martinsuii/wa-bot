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
  const match = String(text).trim().match(/^(\d+)\s*(s|m|d)?$/i);
  if (!match) return null;
  const n = parseInt(match[1], 10);
  return n * ({ s: 1000, m: 60_000, d: 86_400_000 })[(match[2] || 'm').toLowerCase()];
}

function formatDuration(ms) {
  if (ms >= 86_400_000) return `${ms / 86_400_000}d`;
  if (ms >= 60_000) return `${ms / 60_000}m`;
  return `${ms / 1000}s`;
}

function renderTemplate(str, ctx) {
  return String(str).replace(/\{(\w+)\}/g, (match, key) => (
    Object.prototype.hasOwnProperty.call(ctx, key) ? String(ctx[key]) : match
  ));
}

/** Store a web-fetch result on the template context, flattening JSON objects. */
function storeFetchResult(ctx, raw, varName) {
  ctx.result = raw;
  if (varName) ctx[varName] = raw;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const [key, value] of Object.entries(parsed)) {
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

/** Remove the `:device` part while keeping the server. */
function stripDevice(jid) {
  return String(jid).replace(/:\d+@/, '@');
}

function findCustomCommandFor(list, cmd) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const trigger = String(cmd).split(/\s+/)[0].toLowerCase();
  for (const entry of list) {
    if (String(entry.prefix + entry.name).toLowerCase() === trigger) return entry;
  }
  return null;
}

/** Return true for loopback/private/link-local/multicast/reserved IPs. */
function isPrivateIp(ip) {
  const addr = String(ip).replace(/^\[|\]$/g, '').toLowerCase();
  if (!addr) return true;

  if (addr.includes(':')) {
    if (addr === '::' || addr === '::1') return true;
    if (addr.startsWith('::ffff:')) return isPrivateIp(addr.slice(7));
    if (/^f[cd]/.test(addr)) return true;        // fc00::/7 unique local
    if (/^fe[89ab]/.test(addr)) return true;      // fe80::/10 link local
    if (addr.startsWith('ff')) return true;       // multicast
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
  findCustomCommandFor,
  isPrivateIp,
  isBlockedHostname,
  participantIds,
  jidCandidates,
  isParticipantMatch,
  canonicalParticipantJid,
};

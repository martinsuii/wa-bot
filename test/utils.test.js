'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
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
  commandToken,
  normalizeTargetJid,
  isPrivateIp,
  isBlockedHostname,
  isParticipantMatch,
  canonicalParticipantJid,
} = require('../utils');

test('unwrapMessage peels ephemeral and view-once wrappers', () => {
  const inner = { conversation: 'hello' };
  assert.deepEqual(unwrapMessage({ ephemeralMessage: { message: inner } }), inner);
  assert.deepEqual(
    unwrapMessage({ viewOnceMessageV2: { message: { ephemeralMessage: { message: inner } } } }),
    inner,
  );
  assert.equal(unwrapMessage(null), null);
  assert.deepEqual(unwrapMessage({ conversation: 'x' }), { conversation: 'x' });
});

test('extractText reads wrapped and interactive messages', () => {
  assert.equal(extractText({ conversation: 'hi' }), 'hi');
  assert.equal(extractText({ extendedTextMessage: { text: 'ext' } }), 'ext');
  assert.equal(extractText({ ephemeralMessage: { message: { conversation: 'secret' } } }), 'secret');
  assert.equal(extractText({ viewOnceMessage: { message: { imageMessage: { caption: 'cap' } } } }), 'cap');
  assert.equal(extractText({ documentMessage: { caption: 'doc' } }), 'doc');
  assert.equal(extractText({ audioMessage: { caption: 'audio' } }), 'audio');
  assert.equal(extractText({ buttonsResponseMessage: { selectedButtonId: 'yes' } }), 'yes');
  assert.equal(extractText({ listResponseMessage: { singleSelectReply: { selectedRowId: 'row' } } }), 'row');
  assert.equal(extractText({ templateButtonReplyMessage: { selectedId: 'tpl' } }), 'tpl');
  assert.equal(extractText({ reactionMessage: { text: '👍' } }), '👍');
  assert.equal(extractText({ stickerMessage: {} }), null);
  assert.equal(extractText(null), null);
});

test('getTargetJids prefers mentions and falls back to the replied-to author', () => {
  const byMention = {
    extendedTextMessage: {
      text: '?kick',
      contextInfo: { mentionedJid: ['111@s.whatsapp.net'] },
    },
  };
  assert.deepEqual(getTargetJids(byMention), ['111@s.whatsapp.net']);

  const byReply = {
    extendedTextMessage: {
      text: '?kick',
      contextInfo: { participant: '222@s.whatsapp.net', quotedMessage: { conversation: 'x' } },
    },
  };
  assert.deepEqual(getTargetJids(byReply), ['222@s.whatsapp.net']);

  const wrapped = {
    ephemeralMessage: {
      message: { extendedTextMessage: { text: '?kick', contextInfo: { participant: '333@lid' } } },
    },
  };
  assert.deepEqual(getTargetJids(wrapped), ['333@lid']);

  assert.deepEqual(getTargetJids({ conversation: '?kick' }), []);
  assert.deepEqual(getMentionedJids({ conversation: 'x' }), []);
  assert.equal(getContextInfo({ conversation: 'x' }), null);
});

test('parseDuration parses supported units and defaults to minutes', () => {
  assert.equal(parseDuration('10'), 600_000);
  assert.equal(parseDuration('10s'), 10_000);
  assert.equal(parseDuration('5m'), 300_000);
  assert.equal(parseDuration('2d'), 172_800_000);
  assert.equal(parseDuration(' 7M '), 420_000);
  assert.equal(parseDuration('abc'), null);
  assert.equal(parseDuration(''), null);
  assert.equal(parseDuration('1h'), 3_600_000);
});

test('formatDuration renders compact durations', () => {
  assert.equal(formatDuration(30_000), '30s');
  assert.equal(formatDuration(300_000), '5m');
  assert.equal(formatDuration(172_800_000), '2d');
  assert.equal(formatDuration(3_600_000), '1h');
});

test('renderTemplate substitutes known keys only', () => {
  const ctx = { user: 'alice', args: 'hello', zero: 0 };
  assert.equal(renderTemplate('{user}: {args}', ctx), 'alice: hello');
  assert.equal(renderTemplate('{missing}', ctx), '{missing}');
  assert.equal(renderTemplate('{zero}', ctx), '0');
});

test('storeFetchResult flattens JSON and keeps the raw body', () => {
  const ctx = {};
  storeFetchResult(ctx, '{"status":"ok","count":3,"nested":{"a":1},"nil":null}', 'weather');
  assert.equal(ctx.result, '{"status":"ok","count":3,"nested":{"a":1},"nil":null}');
  assert.equal(ctx.weather, ctx.result);
  assert.equal(ctx.status, 'ok');
  assert.equal(ctx.count, '3');
  assert.equal(ctx.nested, '{"a":1}');
  assert.equal(ctx.nil, '');

  const raw = {};
  storeFetchResult(raw, 'not json', 'body');
  assert.equal(raw.body, 'not json');
  assert.equal(raw.result, 'not json');

  const reserved = { user: 'alice', args: 'original', mention: 'jid', result: '' };
  storeFetchResult(reserved, '{"user":"evil","args":"changed","status":"ok"}', 'user');
  assert.equal(reserved.user, 'alice');
  assert.equal(reserved.args, 'original');
  assert.equal(reserved.status, 'ok');
  assert.equal(reserved.result, '{"user":"evil","args":"changed","status":"ok"}');
});

test('JID helpers ignore device suffixes', () => {
  assert.equal(bareJid('123:4@s.whatsapp.net'), '123');
  assert.equal(bareJid('123@lid'), '123');
  assert.equal(bareJid(null), null);
  assert.equal(stripDevice('123:4@s.whatsapp.net'), '123@s.whatsapp.net');
  assert.equal(jidServer('123:4@s.whatsapp.net'), 's.whatsapp.net');
  assert.equal(jidServer('123'), null);
  assert.equal(sameJid('123:4@s.whatsapp.net', '123@s.whatsapp.net'), true);
  // LID and phone namespaces must not be conflated by sharing a number.
  assert.equal(sameJid('123@lid', '123@s.whatsapp.net'), false);
  assert.equal(sameJid('123@lid', '456@lid'), false);
  assert.equal(sameJid('123', '123@lid'), true);
  assert.equal(sameJid(null, '123@lid'), false);
});

test('findCustomCommandFor matches the first token, case-insensitively', () => {
  const list = [
    { prefix: '?', name: 'rules' },
    { prefix: '!', name: 'Hello' },
  ];
  assert.equal(findCustomCommandFor(list, '?rules'), list[0]);
  assert.equal(findCustomCommandFor(list, '!hello extra args'), list[1]);
  assert.equal(findCustomCommandFor(list, '?missing'), null);
  assert.equal(findCustomCommandFor(undefined, '?rules'), null);
});

test('isPrivateIp blocks loopback, private, link-local and reserved ranges', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254',
    '0.0.0.0', '100.64.0.1', '224.0.0.1', '::1', '::', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1']) {
    assert.equal(isPrivateIp(ip), true, `${ip} should be private`);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '93.184.216.34', '2606:4700:4700::1111']) {
    assert.equal(isPrivateIp(ip), false, `${ip} should be public`);
  }
  assert.equal(isPrivateIp('not-an-ip'), true);
});

test('isBlockedHostname blocks local and obfuscated names', () => {
  for (const host of ['localhost', 'foo.localhost', 'printer.local', 'svc.internal',
    'metadata.google.internal', '2130706433', '0x7f000001', '']) {
    assert.equal(isBlockedHostname(host), true, `${host} should be blocked`);
  }
  for (const host of ['example.com', 'api.github.com', '1.1.1.1']) {
    assert.equal(isBlockedHostname(host), false, `${host} should be allowed`);
  }
});

test('participant matching never conflates LID and phone namespaces', () => {
  const p = { id: '999@lid' };
  assert.equal(isParticipantMatch(p, '999@lid'), true);
  assert.equal(isParticipantMatch(p, '999:7@lid'), true);
  assert.equal(isParticipantMatch(p, '999@s.whatsapp.net'), false);
  assert.equal(isParticipantMatch(p, '1000@lid'), false);
});

test('canonicalParticipantJid maps LID senders to a phone JID when known', () => {
  const meta = {
    participants: [
      { id: '111@lid', phoneNumber: '222@s.whatsapp.net', admin: 'admin' },
      { id: '333@s.whatsapp.net', admin: null },
      { id: '444@lid', admin: null },
    ],
  };
  assert.equal(canonicalParticipantJid(meta, '111@lid'), '222@s.whatsapp.net');
  assert.equal(canonicalParticipantJid(meta, '111:4@lid'), '222@s.whatsapp.net');
  assert.equal(canonicalParticipantJid(meta, '222@s.whatsapp.net'), '222@s.whatsapp.net');
  assert.equal(canonicalParticipantJid(meta, '333@s.whatsapp.net'), '333@s.whatsapp.net');
  // No phone number available: keep the LID identity.
  assert.equal(canonicalParticipantJid(meta, '444@lid'), '444@lid');
  // Unknown JIDs pass through unchanged.
  assert.equal(canonicalParticipantJid(meta, '555@lid'), '555@lid');
  assert.equal(canonicalParticipantJid(null, '555@lid'), '555@lid');
});

const { sanitizeImportPayload } = require('../utils');
const { checkText } = require('../badwords');

test('checkText ignores benign words that contain short bad words', () => {
  for (const word of ['cockpit', 'peacock', 'dickens', 'pussycat', 'shitake',
    'belly', 'bellow', 'prickly', 'shore', 'grape', 'drape', 'spice', 'putamen',
    'culotte', 'heebie', 'wankel']) {
    assert.equal(checkText(word).found, false, `${word} should not be flagged`);
  }
  for (const word of ['fucking', 'shitty', 'cock', 'rape']) {
    assert.equal(checkText(word).found, true, `${word} should be flagged`);
  }
});

test('checkText supports sensitivity levels and per-group allowlists', () => {
  assert.equal(checkText('fuckface').found, false);
  assert.equal(checkText('fuckface', { sensitivity: 'strict' }).found, true);
  assert.equal(checkText('fucking', { sensitivity: 'normal' }).found, true);
  assert.equal(checkText('fucking', { sensitivity: 'low' }).found, false);
  assert.equal(checkText('fuck', { sensitivity: 'low' }).found, true);
  assert.equal(checkText('scunthorpe', { sensitivity: 'strict' }).found, true);
  assert.equal(checkText('scunthorpe', { sensitivity: 'strict', allowedWords: new Set(['scunthorpe']) }).found, false);
  assert.equal(checkText('fuck', { allowedWords: ['fuck'] }).found, false);
  assert.equal(checkText('fuck', { allowedWords: ['fucking'] }).found, true);
});

test('sanitizeImportPayload whitelists settings and validates lists/commands', () => {
  const valid = sanitizeImportPayload({
    lang: 'cs',
    settings: {
      warnLimit: 2,
      warnDecayDays: 7,
      warnPunish: 'mute',
      warnPunishDuration: 300000,
      antiSpam: false,
      antiLink: true,
      antiInvite: true,
      sensitivity: 'strict',
      welcome: 'hi {user}',
      goodbye: 'bye',
      rules: 'be nice',
      evil: 'ignored',
    },
    banned: ['123@s.whatsapp.net', '', 42, ' 456@s.whatsapp.net '],
    ignored: ['789@lid'],
    customWords: ['foo'],
    allowedWords: ['bar', ''],
    customCommands: [{
      prefix: '!',
      name: ' hello ',
      adminOnly: 1,
      steps: [
        { type: 'reply', text: 'hi' },
        { type: 'webfetch', url: 'https://example.com', var: 'weather' },
        { type: 'webfetch', url: 'https://example.com', var: '__proto__' },
        { type: 'command', command: '?rules' },
        { type: 'evil', text: 'drop' },
      ],
    }],
  }, ['en', 'cs']);

  assert.deepEqual(valid.settings, {
    warnLimit: 2,
    warnDecayDays: 7,
    warnPunish: 'mute',
    warnPunishDuration: 300000,
    antiSpam: false,
    antiLink: true,
    antiInvite: true,
    sensitivity: 'strict',
    welcome: 'hi {user}',
    goodbye: 'bye',
    rules: 'be nice',
  });
  assert.equal(valid.lang, 'cs');
  assert.deepEqual(valid.banned, ['123@s.whatsapp.net', '456@s.whatsapp.net']);
  assert.deepEqual(valid.allowedWords, ['bar']);
  assert.deepEqual(valid.customCommands, [{
    prefix: '!',
    name: 'hello',
    adminOnly: true,
    steps: [
      { type: 'reply', text: 'hi' },
      { type: 'webfetch', url: 'https://example.com', var: 'weather' },
      { type: 'webfetch', url: 'https://example.com', var: '' },
      { type: 'command', command: '?rules' },
    ],
  }]);

  assert.equal(sanitizeImportPayload(null, ['en']), null);
  assert.equal(sanitizeImportPayload({ settings: 'bad' }, ['en']), null);
  assert.equal(sanitizeImportPayload({ lang: 'xx' }, ['en']), null);
  assert.equal(sanitizeImportPayload({ banned: 'not-array' }, ['en']), null);
  assert.equal(sanitizeImportPayload({ customCommands: {} }, ['en']), null);
});

test('commandToken extracts the exact command name without prefix matching', () => {
  assert.equal(commandToken('?warn @user spam'), '?warn');
  assert.equal(commandToken('  ?rules  '), '?rules');
  assert.equal(commandToken('?warnfoo @user'), '?warnfoo');
  assert.equal(commandToken(''), '');
});

test('normalizeTargetJid accepts JIDs, groups and phone numbers', () => {
  assert.equal(normalizeTargetJid('1234567890@s.whatsapp.net'), '1234567890@s.whatsapp.net');
  assert.equal(normalizeTargetJid('123:4@s.whatsapp.net'), '123@s.whatsapp.net');
  assert.equal(normalizeTargetJid('123@c.us'), '123@s.whatsapp.net');
  assert.equal(normalizeTargetJid('123@lid'), '123@lid');
  assert.equal(normalizeTargetJid('120363012345678901@g.us'), '120363012345678901@g.us');
  assert.equal(normalizeTargetJid('+1 (555) 123-4567'), '15551234567@s.whatsapp.net');
  assert.equal(normalizeTargetJid('491234567890'), '491234567890@s.whatsapp.net');
  assert.equal(normalizeTargetJid(491234567890), '491234567890@s.whatsapp.net');
  for (const bad of ['', 'abc', '123', '1234567890123456', '123@example.com', '12345a6']) {
    assert.equal(normalizeTargetJid(bad), null, `${bad} should be rejected`);
  }
});

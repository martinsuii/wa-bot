'use strict';

/**
 * Optional authenticated Web UI and JSON API.
 *
 * Config (`wa-bot.config.json`):
 *   webui: { enabled, host, port, basePath, apiKey }
 *     - Serves the dashboard and its API under `${basePath}/api/...`
 *   api: { enabled, host, port, basePath, apiKey }
 *     - Serves the JSON API under `basePath`
 * Both servers can share the same host/port; requests are matched by route + key.
 */

const http = require('http');
const crypto = require('crypto');
const configModule = require('./config');
const approvals = require('./approvals');
const { normalizeTargetJid } = require('./utils');
const { logger } = require('./logger');

let servers = [];
let callbacks = {};

function joinPath(base, sub) {
  if (base === '/') return sub.startsWith('/') ? sub : `/${sub}`;
  return `${base}${sub.startsWith('/') ? sub : `/${sub}`}`;
}

function sendJson(res, status, body) {
  if (res.headersSent) return;
  const dir = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(dir),
    'Cache-Control': 'no-store',
  });
  res.end(dir);
}

function sendHtml(res, html) {
  if (res.headersSent) return;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'X-Frame-Options': 'DENY',
  });
  res.end(html);
}

function readJson(req, limit = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) { resolve({}); return; }
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch (_) { reject(new Error('invalid json')); }
    });
    req.on('error', reject);
  });
}

function getProvidedKey(req, url) {
  const header = req.headers['x-api-key'];
  if (typeof header === 'string' && header.trim()) return header.trim();
  const auth = req.headers.authorization;
  if (typeof auth === 'string') {
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (m) return m[1].trim();
  }
  const q = url.searchParams.get('key');
  return q ? q.trim() : '';
}

function keyMatches(provided, expected) {
  if (!provided || !expected) return false;
  const a = Buffer.from(String(provided));
  const b = Buffer.from(String(expected));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function approvalEnforced() {
  const cfg = configModule.getConfig();
  return !!(cfg.groupApproval?.enabled && (cfg.webui.enabled || cfg.api.enabled));
}

async function handleApi(endpoint, req, res, url) {
  const method = req.method || 'GET';

  if (method === 'GET' && (endpoint === '/status' || endpoint === '/health')) {
    let status = {};
    try { status = callbacks.getStatus?.() || {}; } catch (_) {}
    const keys = configModule.getKeys();
    sendJson(res, 200, {
      ok: true,
      ...status,
      approvalEnforced: approvalEnforced(),
      keysConfigured: !!(keys.webuiApiKey && keys.apiApiKey),
      configFile: configModule.CONFIG_FILE,
    });
    return;
  }

  if (method === 'GET' && endpoint === '/config') {
    sendJson(res, 200, { ok: true, config: configModule.getConfig(), configFile: configModule.CONFIG_FILE });
    return;
  }

  if ((method === 'PUT' || method === 'POST') && endpoint === '/config') {
    if (req.headers['content-type'] && !/^application\/json\b/i.test(String(req.headers['content-type']))) {
      sendJson(res, 415, { error: 'content-type must be application/json' });
      return;
    }
    let body;
    try { body = await readJson(req); } catch (err) { sendJson(res, 400, { error: err.message }); return; }
    const input = body && typeof body === 'object' && body.config && typeof body.config === 'object' ? body.config : body;
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      sendJson(res, 400, { error: 'invalid config payload' });
      return;
    }
    const saved = configModule.saveConfig(input);
    res.once('finish', () => {
      setTimeout(() => {
        reload();
        try { callbacks.onConfigChanged?.(saved); } catch (err) { logger.error({ err }, 'onConfigChanged failed'); }
      }, 100);
    });
    sendJson(res, 200, { ok: true, config: saved, reloading: true });
    return;
  }

  const sendMatch = endpoint.match(/^\/send(?:\/(.+))?$/);
  if (method === 'POST' && (sendMatch || endpoint === '/messages/send' || endpoint === '/message')) {
    if (req.headers['content-type'] && !/^application\/json\b/i.test(String(req.headers['content-type']))) {
      sendJson(res, 415, { error: 'content-type must be application/json' });
      return;
    }
    let body;
    try { body = await readJson(req); } catch (err) { sendJson(res, 400, { error: err.message }); return; }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      sendJson(res, 400, { error: 'invalid payload' });
      return;
    }
    let rawTo = sendMatch?.[1] ? sendMatch[1] : (body.to ?? body.jid ?? body.phone);
    if (sendMatch?.[1]) {
      try { rawTo = decodeURIComponent(rawTo); } catch (_) { sendJson(res, 400, { error: 'invalid target' }); return; }
    }
    const to = normalizeTargetJid(rawTo);
    if (!to) {
      sendJson(res, 400, { error: 'invalid target: provide a JID or phone number' });
      return;
    }
    const text = typeof body.text === 'string' ? body.text : body.message;
    if (typeof text !== 'string' || !text.trim()) {
      sendJson(res, 400, { error: 'text is required' });
      return;
    }
    if (text.length > 10000) {
      sendJson(res, 400, { error: 'text too long (max 10000 characters)' });
      return;
    }
    let mentions = [];
    if (body.mentions !== undefined) {
      if (!Array.isArray(body.mentions)) {
        sendJson(res, 400, { error: 'mentions must be an array' });
        return;
      }
      if (body.mentions.length > 100) {
        sendJson(res, 400, { error: 'too many mentions (max 100)' });
        return;
      }
      for (const entry of body.mentions) {
        const jid = normalizeTargetJid(entry);
        if (!jid || jid.endsWith('@g.us')) {
          sendJson(res, 400, { error: 'invalid mention target' });
          return;
        }
        mentions.push(jid);
      }
    }
    try {
      const result = await callbacks.sendMessage?.(to, text, mentions);
      sendJson(res, 200, { ok: true, to, id: result?.id ?? null });
    } catch (err) {
      sendJson(res, err.statusCode || 502, { error: err.message || 'send failed' });
    }
    return;
  }

  if (method === 'GET' && endpoint === '/groups') {
    let groups = [];
    try { groups = await callbacks.listGroups?.() || []; } catch (err) {
      logger.error({ err }, 'Failed to list groups');
    }
    sendJson(res, 200, {
      ok: true,
      approvalEnforced: approvalEnforced(),
      groups,
      state: approvals.getState(),
    });
    return;
  }

  if (method === 'POST' && endpoint === '/groups/approve-all') {
    const count = approvals.approveAllPending();
    sendJson(res, 200, { ok: true, count });
    return;
  }

  let match = endpoint.match(/^\/groups\/([^/]+)\/members$/);
  if (method === 'GET' && match) {
    let jid;
    try { jid = decodeURIComponent(match[1]); } catch (_) { sendJson(res, 400, { error: 'invalid group id' }); return; }
    try {
      const info = await callbacks.getGroupInfo?.(jid);
      if (!info) { sendJson(res, 503, { error: 'bot is not connected' }); return; }
      sendJson(res, 200, { ok: true, ...info });
    } catch (err) {
      sendJson(res, err.statusCode || 502, { error: err.message || 'failed to get group info' });
    }
    return;
  }

  match = endpoint.match(/^\/groups\/([^/]+)\/leave$/);
  if (method === 'POST' && match) {
    let jid;
    try { jid = decodeURIComponent(match[1]); } catch (_) { sendJson(res, 400, { error: 'invalid group id' }); return; }
    approvals.forget(jid);
    let left = false;
    try { left = await callbacks.leaveGroup?.(jid); } catch (err) { logger.error({ err, group: jid }, 'Leave group failed'); }
    sendJson(res, 200, { ok: true, group: jid, left });
    return;
  }

  match = endpoint.match(/^\/groups\/([^/]+)\/approve$/);
  if (method === 'POST' && match) {
    let jid;
    try { jid = decodeURIComponent(match[1]); } catch (_) { sendJson(res, 400, { error: 'invalid group id' }); return; }
    approvals.approve(jid);
    sendJson(res, 200, { ok: true, group: jid, status: 'approved' });
    return;
  }

  match = endpoint.match(/^\/groups\/([^/]+)\/reject$/);
  if (method === 'POST' && match) {
    let jid;
    try { jid = decodeURIComponent(match[1]); } catch (_) { sendJson(res, 400, { error: 'invalid group id' }); return; }
    approvals.reject(jid);
    let left = false;
    try { left = await callbacks.leaveGroup?.(jid); } catch (err) { logger.error({ err, group: jid }, 'Leave group failed'); }
    sendJson(res, 200, { ok: true, group: jid, status: 'blocked', left });
    return;
  }

  match = endpoint.match(/^\/groups\/([^/]+)\/unblock$/);
  if (method === 'POST' && match) {
    let jid;
    try { jid = decodeURIComponent(match[1]); } catch (_) { sendJson(res, 400, { error: 'invalid group id' }); return; }
    approvals.unblock(jid);
    sendJson(res, 200, { ok: true, group: jid, status: 'unblocked' });
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

async function handleRequest(entry, req, res) {
  const url = new URL(req.url || '/', 'http://localhost');
  const path = url.pathname;

  if (entry.webui) {
    const webBase = configModule.normalizeBasePath(entry.webui.basePath, '/');
    const pagePath = webBase === '/' ? '/' : `${webBase}/`;
    if (path === webBase && webBase !== '/') {
      res.writeHead(302, { Location: pagePath });
      res.end();
      return;
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && path === pagePath) {
      sendHtml(res, PAGE_HTML);
      return;
    }
  }

  const keys = configModule.getKeys();
  const candidates = [];
  if (entry.webui) {
    candidates.push({
      base: joinPath(configModule.normalizeBasePath(entry.webui.basePath, '/'), 'api'),
      key: keys.webuiApiKey,
    });
  }
  if (entry.api) {
    candidates.push({
      base: configModule.normalizeBasePath(entry.api.basePath, '/api'),
      key: keys.apiApiKey,
    });
  }

  const matches = candidates.filter((c) => path === c.base || path.startsWith(`${c.base}/`));
  if (matches.length) {
    const provided = getProvidedKey(req, url);
    const chosen = matches.find((c) => keyMatches(provided, c.key));
    if (!chosen) {
      sendJson(res, 401, { error: 'unauthorized' });
      return;
    }
    const endpoint = path.slice(chosen.base.length) || '/';
    await handleApi(endpoint, req, res, url);
    return;
  }

  sendJson(res, 404, { error: 'not found' });
}

let reloadSeq = 0;

function stop() {
  const list = servers;
  servers = [];
  if (!list.length) return Promise.resolve();
  return Promise.all(list.map((server) => new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      resolve();
    };
    try {
      server.close(finish);
      server.closeAllConnections?.();
    } catch (_) {
      finish();
    }
    setTimeout(finish, 500).unref?.();
  })));
}

async function reload() {
  const seq = ++reloadSeq;
  await stop();
  if (seq !== reloadSeq) return;
  configModule.reloadKeys();
  const cfg = configModule.getConfig();
  const keys = configModule.getKeys();
  if (cfg.webui?.enabled && !keys.webuiApiKey) {
    logger.warn('Web UI is enabled but .wa-bot-keys.json has no webuiApiKey; run python3 generate_keys.py');
  }
  if (cfg.api?.enabled && !keys.apiApiKey) {
    logger.warn('API is enabled but .wa-bot-keys.json has no apiApiKey; run python3 generate_keys.py');
  }
  const listeners = new Map();

  const add = (kind) => {
    const c = cfg[kind];
    if (!c?.enabled) return;
    const key = `${c.host}:${c.port}`;
    if (!listeners.has(key)) {
      listeners.set(key, { host: c.host, port: c.port, webui: null, api: null });
    }
    listeners.get(key)[kind] = c;
  };

  add('webui');
  add('api');

  for (const entry of listeners.values()) {
    const server = http.createServer((req, res) => {
      handleRequest(entry, req, res).catch((err) => {
        logger.error({ err }, 'Web/API request failed');
        if (!res.headersSent) sendJson(res, 500, { error: 'internal error' });
        else res.end();
      });
    });
    server.on('error', (err) => {
      const detail = err?.code || err?.message || String(err);
      const hint = err?.code === 'EADDRINUSE'
        ? ` — port ${entry.port} is already in use on ${entry.host}; change webui/api port in wa-bot.config.json`
        : '';
      logger.error(`Web/API server error on ${entry.host}:${entry.port}: ${detail}${hint}`);
    });
    server.listen(entry.port, entry.host, () => {
      logger.info(
        { host: entry.host, port: entry.port, webui: !!entry.webui, api: !!entry.api },
        'Web/API server listening',
      );
    });
    servers.push(server);
  }
}

function start(opts = {}) {
  callbacks = opts;
  reload();
}

function getListening() {
  return servers.map((s) => {
    const addr = s.address();
    return addr && typeof addr === 'object' ? { host: addr.address, port: addr.port } : null;
  }).filter(Boolean);
}

const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WA Mod Bot — Control Panel</title>
<style>
  :root { color-scheme: dark; --bg: #0f1115; --card: #171a21; --border: #2a2f3a; --text: #e7e9ee; --muted: #9aa3b2; --accent: #4f8cff; --ok: #46c37b; --warn: #e0a23a; --bad: #e05555; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 14px/1.5 system-ui, -apple-system, Segoe UI, sans-serif; background: var(--bg); color: var(--text); }
  header { display: flex; align-items: center; justify-content: space-between; gap: 12px; padding: 16px 20px; border-bottom: 1px solid var(--border); background: var(--card); position: sticky; top: 0; z-index: 2; }
  header h1 { margin: 0; font-size: 16px; }
  main { max-width: 1000px; margin: 0 auto; padding: 20px; display: grid; gap: 18px; }
  .card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 16px; }
  .card h2 { margin: 0 0 12px; font-size: 14px; text-transform: uppercase; letter-spacing: .04em; color: var(--muted); }
  .row { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; }
  .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 10px; }
  .stat { background: #12151b; border: 1px solid var(--border); border-radius: 8px; padding: 10px 12px; }
  .stat .label { color: var(--muted); font-size: 12px; }
  .stat .value { font-size: 18px; font-weight: 650; margin-top: 2px; word-break: break-word; }
  table { width: 100%; border-collapse: collapse; }
  th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid var(--border); vertical-align: middle; }
  th { color: var(--muted); font-size: 12px; font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; color: var(--muted); word-break: break-all; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 650; border: 1px solid currentColor; }
  .badge.approved { color: var(--ok); }
  .badge.pending { color: var(--warn); }
  .badge.blocked { color: var(--bad); }
  button { font: inherit; border: 1px solid var(--border); background: #202532; color: var(--text); border-radius: 7px; padding: 7px 12px; cursor: pointer; }
  button:hover { border-color: var(--accent); }
  button.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
  button.danger { border-color: var(--bad); color: #ffb3b3; }
  button.small { padding: 4px 9px; font-size: 12px; }
  input[type=text], input[type=number], input[type=password] { font: inherit; background: #11141a; color: var(--text); border: 1px solid var(--border); border-radius: 7px; padding: 7px 9px; width: 100%; }
  label.field { display: grid; gap: 4px; color: var(--muted); font-size: 12px; }
  .grid2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 12px; }
  label.check { display: flex; align-items: center; gap: 8px; color: var(--text); }
  .muted { color: var(--muted); }
  .status-pill { font-size: 12px; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); }
  .status-pill.online { color: var(--ok); border-color: var(--ok); }
  .status-pill.offline { color: var(--bad); border-color: var(--bad); }
  #login { min-height: 100vh; display: grid; place-items: center; padding: 20px; }
  #login .box { width: min(420px, 100%); }
  #app { display: none; }
  .toast { position: fixed; bottom: 18px; right: 18px; background: #202532; border: 1px solid var(--border); border-radius: 8px; padding: 10px 14px; opacity: 0; transform: translateY(8px); transition: .18s; pointer-events: none; }
  .toast.show { opacity: 1; transform: translateY(0); }
</style>
</head>
<body>
<div id="login">
  <div class="card box">
    <h2>WA Mod Bot Control Panel</h2>
    <p class="muted">Enter the Web UI API key printed by <span class="mono">generate_keys.py</span>.</p>
    <div class="row" style="margin-top:12px">
      <input id="keyInput" type="password" placeholder="API key" style="flex:1" autocomplete="off">
      <button class="primary" id="loginBtn">Unlock</button>
    </div>
    <p id="loginError" class="muted" style="color:var(--bad)"></p>
  </div>
</div>

<div id="app">
  <header>
    <h1>WA Mod Bot Control Panel</h1>
    <div class="row">
      <span id="statusPill" class="status-pill offline">offline</span>
      <button id="logoutBtn" class="small">Log out</button>
    </div>
  </header>
  <main>
    <section class="card">
      <h2>Status</h2>
      <div class="stats">
        <div class="stat"><div class="label">Connection</div><div class="value" id="stConnected">—</div></div>
        <div class="stat"><div class="label">Uptime</div><div class="value" id="stUptime">—</div></div>
        <div class="stat"><div class="label">Groups</div><div class="value" id="stGroups">—</div></div>
        <div class="stat"><div class="label">Bot owner</div><div class="value mono" id="stOwner">—</div></div>
        <div class="stat"><div class="label">Approval mode</div><div class="value" id="stApproval">—</div></div>
      </div>
    </section>

    <section class="card">
      <div class="row" style="justify-content:space-between; margin-bottom:10px">
        <h2 style="margin:0">Groups</h2>
        <div class="row">
          <button id="approveAllBtn" class="small">Approve all pending</button>
          <button id="refreshBtn" class="small">Refresh</button>
        </div>
      </div>
      <p class="muted" id="groupsHint" style="margin-top:0"></p>
      <div style="overflow-x:auto">
        <table>
          <thead><tr><th>Group</th><th>Status</th><th>Actions</th></tr></thead>
          <tbody id="groupsBody"></tbody>
        </table>
      </div>
    </section>

    <section class="card">
      <h2>Configuration</h2>
      <form id="configForm">
        <div class="grid2">
          <label class="field">Bot owner JID
            <input id="cfgOwnerJid" type="text" placeholder="1234567890@s.whatsapp.net">
          </label>
          <label class="check" style="align-self:end">
            <input id="cfgApprovalEnabled" type="checkbox"> Require Web UI approval for new groups
          </label>
        </div>

        <h3 style="font-size:13px; color:var(--muted); margin:18px 0 8px">Web UI</h3>
        <div class="grid2">
          <label class="check"><input id="cfgWebEnabled" type="checkbox"> Enabled</label>
          <label class="field">Host <input id="cfgWebHost" type="text"></label>
          <label class="field">Port <input id="cfgWebPort" type="number" min="1" max="65535"></label>
          <label class="field">Base path <input id="cfgWebPath" type="text" placeholder="/"></label>
        </div>

        <h3 style="font-size:13px; color:var(--muted); margin:18px 0 8px">API</h3>
        <div class="grid2">
          <label class="check"><input id="cfgApiEnabled" type="checkbox"> Enabled</label>
          <label class="field">Host <input id="cfgApiHost" type="text"></label>
          <label class="field">Port <input id="cfgApiPort" type="number" min="1" max="65535"></label>
          <label class="field">Base path <input id="cfgApiPath" type="text" placeholder="/api"></label>
        </div>
        <p class="muted" style="margin-bottom:0">API keys are generated and stored by <span class="mono">generate_keys.py</span> in <span class="mono">.wa-bot-keys.json</span> (gitignored) and cannot be edited here.</p>

        <div class="row" style="margin-top:16px">
          <button class="primary" type="submit">Save configuration</button>
          <span class="muted" id="cfgMsg"></span>
        </div>
      </form>
    </section>
  </main>
  <div id="toast" class="toast"></div>
</div>

<script>
(function () {
  var KEY_STORAGE = 'waModBotApiKey';
  var API = 'api';
  var state = { config: null, groups: [] };

  var $ = function (id) { return document.getElementById(id); };
  var key = localStorage.getItem(KEY_STORAGE) || '';
  var loginEl = $('login');
  var appEl = $('app');

  function toast(msg) {
    var t = $('toast');
    t.textContent = msg;
    t.classList.add('show');
    setTimeout(function () { t.classList.remove('show'); }, 1800);
  }

  function showLogin(message) {
    loginEl.style.display = 'grid';
    appEl.style.display = 'none';
    $('loginError').textContent = message || '';
    $('keyInput').focus();
  }

  function showApp() {
    loginEl.style.display = 'none';
    appEl.style.display = 'block';
  }

  function api(method, path, body) {
    var opts = {
      method: method,
      headers: { 'X-API-Key': key, 'Accept': 'application/json' }
    };
    if (body !== undefined) {
      opts.headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(body);
    }
    return fetch(API + '/' + path, opts).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          key = '';
          localStorage.removeItem(KEY_STORAGE);
          showLogin('Invalid or expired API key.');
          throw new Error('unauthorized');
        }
        if (!res.ok) throw new Error(data.error || ('HTTP ' + res.status));
        return data;
      });
    });
  }

  function fmtUptime(ms) {
    var s = Math.floor((ms || 0) / 1000);
    var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
    var parts = [];
    if (d) parts.push(d + 'd');
    if (h) parts.push(h + 'h');
    if (m) parts.push(m + 'm');
    parts.push((s % 60) + 's');
    return parts.join(' ');
  }

  function renderStatus(data) {
    var online = !!data.connected;
    var pill = $('statusPill');
    pill.textContent = online ? 'online' : 'offline';
    pill.className = 'status-pill ' + (online ? 'online' : 'offline');
    $('stConnected').textContent = online ? 'Connected' : 'Disconnected';
    $('stUptime').textContent = fmtUptime(data.uptimeMs);
    $('stGroups').textContent = data.groupsCount == null ? '—' : String(data.groupsCount);
    var cfg = state.config;
    $('stOwner').textContent = cfg && cfg.ownerJid ? cfg.ownerJid : 'not set';
    $('stApproval').textContent = data.approvalEnforced ? 'enforced' : 'off';
  }

  function renderGroups(data) {
    state.groups = data.groups || [];
    var body = $('groupsBody');
    body.innerHTML = '';
    $('groupsHint').textContent = data.approvalEnforced
      ? 'New groups stay pending until approved. Rejecting a group makes the bot leave it and auto-leave if re-added.'
      : 'Approval mode is inactive (enable Web UI/API or group approval). Rejected groups still auto-leave.';
    if (!state.groups.length) {
      var tr = document.createElement('tr');
      var td = document.createElement('td');
      td.colSpan = 3;
      td.className = 'muted';
      td.textContent = 'No groups found.';
      tr.appendChild(td);
      body.appendChild(tr);
      return;
    }
    var order = { pending: 0, approved: 1, blocked: 2 };
    state.groups.sort(function (a, b) {
      return (order[a.status] == null ? 9 : order[a.status]) - (order[b.status] == null ? 9 : order[b.status]);
    });
    state.groups.forEach(function (g) {
      var tr = document.createElement('tr');

      var tdInfo = document.createElement('td');
      var name = document.createElement('div');
      name.textContent = g.subject || g.jid;
      name.style.fontWeight = '600';
      var jid = document.createElement('div');
      jid.className = 'mono';
      jid.textContent = g.jid + (g.present === false ? ' (not currently in group)' : '');
      tdInfo.appendChild(name);
      tdInfo.appendChild(jid);
      tr.appendChild(tdInfo);

      var tdStatus = document.createElement('td');
      var badge = document.createElement('span');
      badge.className = 'badge ' + g.status;
      badge.textContent = g.status;
      tdStatus.appendChild(badge);
      tr.appendChild(tdStatus);

      var tdActions = document.createElement('td');
      var actions = document.createElement('div');
      actions.className = 'row';
      if (g.status !== 'approved') {
        var approveBtn = document.createElement('button');
        approveBtn.className = 'small primary';
        approveBtn.textContent = 'Approve';
        approveBtn.onclick = function () {
          api('POST', 'groups/' + encodeURIComponent(g.jid) + '/approve')
            .then(function () { toast('Group approved'); refreshAll(); })
            .catch(function (err) { toast(err.message); });
        };
        actions.appendChild(approveBtn);
      }
      if (g.status !== 'blocked') {
        var rejectBtn = document.createElement('button');
        rejectBtn.className = 'small danger';
        rejectBtn.textContent = 'Reject';
        rejectBtn.onclick = function () {
          if (!confirm('Reject this group and make the bot leave?')) return;
          api('POST', 'groups/' + encodeURIComponent(g.jid) + '/reject')
            .then(function () { toast('Group blocked; bot leaving'); refreshAll(); })
            .catch(function (err) { toast(err.message); });
        };
        actions.appendChild(rejectBtn);
      }
      tdActions.appendChild(actions);
      tr.appendChild(tdActions);

      body.appendChild(tr);
    });
  }

  function fillConfig(cfg) {
    state.config = cfg;
    $('cfgOwnerJid').value = cfg.ownerJid || '';
    $('cfgApprovalEnabled').checked = !!(cfg.groupApproval && cfg.groupApproval.enabled);
    $('cfgWebEnabled').checked = !!cfg.webui.enabled;
    $('cfgWebHost').value = cfg.webui.host;
    $('cfgWebPort').value = cfg.webui.port;
    $('cfgWebPath').value = cfg.webui.basePath;
    $('cfgApiEnabled').checked = !!cfg.api.enabled;
    $('cfgApiHost').value = cfg.api.host;
    $('cfgApiPort').value = cfg.api.port;
    $('cfgApiPath').value = cfg.api.basePath;
  }

  function refreshAll() {
    return Promise.all([
      api('GET', 'status'),
      api('GET', 'config'),
      api('GET', 'groups')
    ]).then(function (results) {
      fillConfig(results[1].config);
      renderStatus(results[0]);
      renderGroups(results[2]);
    }).catch(function (err) {
      if (err.message !== 'unauthorized') toast(err.message);
    });
  }

  function submitConfig(ev) {
    ev.preventDefault();
    var cfg = {
      ownerJid: $('cfgOwnerJid').value.trim(),
      groupApproval: { enabled: $('cfgApprovalEnabled').checked },
      webui: {
        enabled: $('cfgWebEnabled').checked,
        host: $('cfgWebHost').value.trim(),
        port: Number($('cfgWebPort').value),
        basePath: $('cfgWebPath').value.trim()
      },
      api: {
        enabled: $('cfgApiEnabled').checked,
        host: $('cfgApiHost').value.trim(),
        port: Number($('cfgApiPort').value),
        basePath: $('cfgApiPath').value.trim()
      }
    };
    $('cfgMsg').textContent = 'Saving...';
    api('PUT', 'config', cfg).then(function (res) {
      $('cfgMsg').textContent = 'Saved. Reloading server...';
      toast('Configuration saved');
      setTimeout(function () { location.reload(); }, 900);
    }).catch(function (err) {
      $('cfgMsg').textContent = 'Error: ' + err.message;
      toast(err.message);
    });
  }

  $('loginBtn').onclick = function () {
    var candidate = $('keyInput').value.trim();
    if (!candidate) return;
    key = candidate;
    api('GET', 'status').then(function () {
      localStorage.setItem(KEY_STORAGE, key);
      showApp();
      refreshAll();
    }).catch(function (err) {
      key = '';
      if (err.message !== 'unauthorized') showLogin(err.message);
      else showLogin('Invalid API key.');
    });
  };
  $('keyInput').addEventListener('keydown', function (ev) {
    if (ev.key === 'Enter') $('loginBtn').click();
  });
  $('logoutBtn').onclick = function () {
    key = '';
    localStorage.removeItem(KEY_STORAGE);
    showLogin('');
  };
  $('refreshBtn').onclick = function () { refreshAll(); };
  $('approveAllBtn').onclick = function () {
    api('POST', 'groups/approve-all').then(function (res) {
      toast('Approved ' + (res.count || 0) + ' group(s)');
      refreshAll();
    }).catch(function (err) { toast(err.message); });
  };
  $('configForm').addEventListener('submit', submitConfig);

  if (key) {
    api('GET', 'status').then(function () {
      showApp();
      refreshAll();
    }).catch(function () { showLogin('Enter your Web UI API key.'); });
  } else {
    showLogin('');
  }
})();
</script>
</body>
</html>`;

module.exports = { start, stop, reload, getListening };

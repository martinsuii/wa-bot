'use strict';

/**
 * Bot configuration stored in `wa-bot.config.json` at the project root.
 * The file is created automatically on first run with long random API keys.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CONFIG_FILE = process.env.WA_BOT_CONFIG || path.join(__dirname, 'wa-bot.config.json');

function generateApiKey() {
  return crypto.randomBytes(32).toString('hex'); // 64 hex chars
}

function defaultConfig() {
  return {
    ownerJid: '',
    groupApproval: { enabled: true },
    webui: {
      enabled: false,
      host: '127.0.0.1',
      port: 3000,
      basePath: '/',
      apiKey: generateApiKey(),
    },
    api: {
      enabled: false,
      host: '127.0.0.1',
      port: 3001,
      basePath: '/api',
      apiKey: generateApiKey(),
    },
  };
}

function normalizeBasePath(value, fallback) {
  let s = typeof value === 'string' ? value.trim() : '';
  if (!s) s = fallback;
  if (!s.startsWith('/')) s = `/${s}`;
  s = s.replace(/\/+$/, '');
  return s || '/';
}

function toPort(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function toHost(value, fallback) {
  const s = typeof value === 'string' ? value.trim() : '';
  return s && s.length <= 255 ? s : fallback;
}

function toKey(value, fallback) {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length >= 8) return s.slice(0, 512);
  return fallback;
}

function sanitizeConfig(input, fallback) {
  const base = fallback || defaultConfig();
  const raw = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const rawWeb = raw.webui && typeof raw.webui === 'object' && !Array.isArray(raw.webui) ? raw.webui : {};
  const rawApi = raw.api && typeof raw.api === 'object' && !Array.isArray(raw.api) ? raw.api : {};
  const rawApproval = raw.groupApproval && typeof raw.groupApproval === 'object' && !Array.isArray(raw.groupApproval)
    ? raw.groupApproval
    : {};

  return {
    ownerJid: typeof raw.ownerJid === 'string' ? raw.ownerJid.trim().slice(0, 200) : base.ownerJid,
    groupApproval: {
      enabled: typeof rawApproval.enabled === 'boolean' ? rawApproval.enabled : base.groupApproval.enabled,
    },
    webui: {
      enabled: typeof rawWeb.enabled === 'boolean' ? rawWeb.enabled : base.webui.enabled,
      host: toHost(rawWeb.host, base.webui.host),
      port: toPort(rawWeb.port, base.webui.port),
      basePath: normalizeBasePath(rawWeb.basePath, base.webui.basePath),
      apiKey: toKey(rawWeb.apiKey, base.webui.apiKey),
    },
    api: {
      enabled: typeof rawApi.enabled === 'boolean' ? rawApi.enabled : base.api.enabled,
      host: toHost(rawApi.host, base.api.host),
      port: toPort(rawApi.port, base.api.port),
      basePath: normalizeBasePath(rawApi.basePath, base.api.basePath),
      apiKey: toKey(rawApi.apiKey, base.api.apiKey),
    },
  };
}

function writeConfigFile(cfg) {
  const tmp = `${CONFIG_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(cfg, null, 2)}\n`);
  fs.renameSync(tmp, CONFIG_FILE);
}

function loadConfig() {
  const defaults = defaultConfig();
  let raw = null;
  try {
    if (fs.existsSync(CONFIG_FILE)) {
      raw = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
    }
  } catch (_) {
    raw = null;
  }
  const cfg = sanitizeConfig(raw, defaults);
  try {
    // Persist immediately so generated keys are stable across restarts.
    if (!raw || JSON.stringify(raw) !== JSON.stringify(cfg)) writeConfigFile(cfg);
  } catch (_) {}
  return cfg;
}

let currentConfig = loadConfig();

function getConfig() {
  return currentConfig;
}

function saveConfig(input) {
  // Blank keys fall back to the current values, so keys are preserved unless replaced.
  currentConfig = sanitizeConfig(input, currentConfig);
  writeConfigFile(currentConfig);
  return currentConfig;
}

function reloadConfig() {
  currentConfig = loadConfig();
  return currentConfig;
}

module.exports = {
  CONFIG_FILE,
  generateApiKey,
  defaultConfig,
  sanitizeConfig,
  getConfig,
  saveConfig,
  reloadConfig,
  normalizeBasePath,
};

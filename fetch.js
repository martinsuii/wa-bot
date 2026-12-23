'use strict';

/**
 * SSRF-safe HTTP(S) text fetcher used by custom commands.
 * Validates and pins the resolved address, follows only validated redirects,
 * enforces a timeout and limits the response body size.
 */

const http = require('http');
const https = require('https');
const dns = require('dns').promises;
const { isPrivateIp, isBlockedHostname } = require('./utils');

const FETCH_TIMEOUT_MS = 10_000;
const FETCH_MAX_REDIRECTS = 3;
const FETCH_MAX_BYTES = 4_000;

function httpGet(target, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Request timed out')); return; }
    const transport = target.url.protocol === 'https:' ? https : http;
    const req = transport.request(target.url, {
      method: 'GET',
      agent: false,
      headers: { 'User-Agent': 'wa-mod-bot' },
      // Pin the connection to the address validated above, preventing DNS rebinding.
      lookup: (_hostname, opts, cb) => {
        if (opts && opts.all) cb(null, [{ address: target.address, family: target.family }]);
        else cb(null, target.address, target.family);
      },
    }, (res) => resolve({ req, res }));
    const onAbort = () => req.destroy(new Error('Request timed out'));
    signal?.addEventListener('abort', onAbort, { once: true });
    req.on('error', reject);
    req.setTimeout(FETCH_TIMEOUT_MS, () => req.destroy(new Error('Request timed out')));
    req.end();
  });
}

/** Reject non-http(s), local hostnames and hosts resolving to private IPs. */
async function resolveSafeUrl(raw) {
  let parsed;
  try { parsed = new URL(raw); } catch (_) { return null; }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (isBlockedHostname(hostname)) return null;

  const looksLikeIp = /^[\d.]+$/.test(hostname) || hostname.includes(':');
  if (looksLikeIp && isPrivateIp(hostname)) return null;

  let addresses;
  try {
    addresses = await dns.lookup(hostname, { all: true, verbatim: true });
  } catch (_) {
    return null;
  }
  if (!addresses.length) return null;
  if (addresses.some((entry) => isPrivateIp(entry.address))) return null;

  const chosen = addresses[0];
  return { url: parsed, hostname, address: chosen.address, family: chosen.family };
}

function readBodyLimited(res, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let bytes = 0;
    let settled = false;
    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) reject(err);
      else resolve(value);
    };

    res.on('data', (chunk) => {
      if (settled) return;
      const remaining = limit - bytes;
      if (chunk.length > remaining) {
        if (remaining > 0) chunks.push(chunk.subarray(0, remaining));
        bytes = limit;
        const text = Buffer.concat(chunks).toString('utf8') + '…';
        finish(null, text);
        res.destroy();
        return;
      }
      chunks.push(chunk);
      bytes += chunk.length;
    });
    res.on('end', () => finish(null, Buffer.concat(chunks).toString('utf8')));
    res.on('error', (err) => finish(err));
    res.on('aborted', () => finish(new Error('Response aborted')));
  });
}

async function fetchText(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    let current = await resolveSafeUrl(url);
    if (!current) return 'Error: URL not allowed';

    for (let redirects = 0; redirects <= FETCH_MAX_REDIRECTS; redirects++) {
      const { res } = await httpGet(current, controller.signal);
      const status = res.statusCode || 0;

      if (status >= 300 && status < 400) {
        const location = res.headers.location;
        res.resume();
        if (!location) return `HTTP ${status}`;
        if (redirects === FETCH_MAX_REDIRECTS) return 'Error: too many redirects';
        const next = await resolveSafeUrl(new URL(location, current.url).toString());
        if (!next) return 'Error: redirect not allowed';
        current = next;
        continue;
      }
      if (status < 200 || status >= 300) {
        res.resume();
        return `HTTP ${status}`;
      }

      const type = String(res.headers['content-type'] || '').toLowerCase();
      if (type && !/^(text\/|application\/(json|xml|x-www-form-urlencoded)|[^;]*\+(json|xml))/.test(type)) {
        res.resume();
        return `Error: unsupported content type (${type.split(';')[0]})`;
      }
      return await readBodyLimited(res, FETCH_MAX_BYTES);
    }
    return 'Error: too many redirects';
  } catch (err) {
    return `Error: ${err.message}`;
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { fetchText, resolveSafeUrl, readBodyLimited };

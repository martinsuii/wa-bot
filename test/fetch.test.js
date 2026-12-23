'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { fetchText, resolveSafeUrl } = require('../fetch');

test('resolveSafeUrl rejects non-http(s), credentials and private targets', async () => {
  for (const url of [
    'ftp://example.com/',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'http://user:pass@example.com/',
    'http://localhost/',
    'http://foo.localhost/',
    'http://127.0.0.1/',
    'http://10.0.0.1/',
    'http://[::ffff:127.0.0.1]/',
    'http://[::ffff:7f00:1]/',
    'http://2130706433/',
    'http://0x7f000001/',
    'not a url',
  ]) {
    assert.equal(await resolveSafeUrl(url), null, `${url} should be rejected`);
  }
});

test('fetchText returns an error string without touching blocked URLs', async () => {
  for (const url of ['http://localhost/', 'http://127.0.0.1/', 'http://169.254.169.254/', 'file:///etc/passwd']) {
    assert.match(await fetchText(url), /^Error: URL not allowed$/, `${url} should be blocked`);
  }
});

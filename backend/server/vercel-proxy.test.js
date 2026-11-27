import assert from 'node:assert/strict';
import test from 'node:test';
import { proxyRequest } from '../../api/[...route].js';

test('proxies API requests to Render and preserves auth cookies', async () => {
  const calls = [];
  const response = {
    headers: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body) {
      this.body = body;
    },
  };
  const request = {
    method: 'POST',
    url: '/api/auth/login?source=vercel',
    headers: {
      host: 'morellies-phamacy1.vercel.app',
      origin: 'https://morellies-phamacy1.vercel.app',
      cookie: 'mc_refresh=refresh-token',
      'content-type': 'application/json',
      'content-length': '20',
    },
  };

  await proxyRequest(request, response, {
    renderApiUrl: 'https://morellies-pharmacy.onrender.com',
    fetchImpl: async (url, options) => {
      calls.push({ url: String(url), options });
      const headers = new Headers({ 'content-type': 'application/json' });
      headers.append('set-cookie', 'mc_access=access-token; Path=/; HttpOnly');
      headers.append('set-cookie', 'mc_refresh=refresh-token; Path=/; HttpOnly');
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers });
    },
  });

  assert.equal(
    calls[0].url,
    'https://morellies-pharmacy.onrender.com/api/auth/login?source=vercel',
  );
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.get('origin'), request.headers.origin);
  assert.equal(calls[0].options.headers.get('cookie'), request.headers.cookie);
  assert.equal(calls[0].options.headers.has('host'), false);
  assert.equal(calls[0].options.body, request);
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['set-cookie'].length, 2);
  assert.deepEqual(JSON.parse(response.body), { ok: true });
});

test('returns a clear configuration error when Render is not configured', async () => {
  const response = {
    headers: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(body) {
      this.body = body;
    },
  };

  await proxyRequest({ url: '/api/health' }, response, { renderApiUrl: '' });

  assert.equal(response.statusCode, 503);
  assert.equal(JSON.parse(response.body).error, 'The Render API URL is not configured.');
});

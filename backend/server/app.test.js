import assert from 'node:assert/strict';
import test from 'node:test';
import { handleRequest } from './app.js';

async function request(pathname) {
  const response = {
    headersSent: false,
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers;
      this.headersSent = true;
    },
    end(body) {
      this.body = body;
    },
  };
  await handleRequest(
    { method: 'GET', url: pathname, headers: { host: 'localhost' } },
    response,
  );
  return response;
}

test('serves the frontend and API from the reorganized project', async () => {
  const [home, logo, health] = await Promise.all([
    request('/'),
    request('/morellies-pharmacy-logo.png'),
    request('/api/health'),
  ]);

  assert.equal(home.status, 200);
  assert.match(home.body.toString(), /Morellies Pharmacy/);
  assert.equal(logo.status, 200);
  assert.match(logo.headers['Content-Type'], /image\/png/);
  assert.equal(health.status, 200);
  assert.equal(JSON.parse(health.body).ok, true);
});

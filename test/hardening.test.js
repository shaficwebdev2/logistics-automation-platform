'use strict';

// Request-level protections: forged cross-site requests, wrong content types, rate limits,
// oversized uploads, the health check. None of these need poppler or tesseract.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

process.env.DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'hardening-'));
const { createServer } = require('../src/server');
const { createLimiter } = require('../src/limits');

async function withServer(env, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(env)) { saved[key] = process.env[key]; process.env[key] = value; }
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    await fn(`http://127.0.0.1:${port}`, port);
  } finally {
    server.close();
    for (const [key, value] of Object.entries(saved)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  }
}

const ID = '123e4567-e89b-12d3-a456-426614174000';

test('a JSON action sent as text/plain (what a hostile page can send) is refused', async () => {
  await withServer({}, async (base) => {
    const r = await fetch(`${base}/api/docs/${ID}/approve`, { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: '{"expectedRevision":1}' });
    assert.equal(r.status, 415);
    assert.match((await r.json()).error, /application\/json/);
  });
});

test('requests that come from another site are refused, same-site ones are not', async () => {
  await withServer({}, async (base) => {
    const headers = { 'Content-Type': 'application/json' };
    const body = JSON.stringify({ expectedRevision: 1 });
    const foreign = await fetch(`${base}/api/docs/${ID}/approve`, { method: 'POST', headers: { ...headers, Origin: 'http://evil.example' }, body });
    assert.equal(foreign.status, 403);
    const nullOrigin = await fetch(`${base}/api/docs/${ID}/approve`, { method: 'POST', headers: { ...headers, Origin: 'null' }, body });
    assert.equal(nullOrigin.status, 403);
    const crossSite = await fetch(`${base}/api/docs/${ID}/approve`, { method: 'POST', headers: { ...headers, 'Sec-Fetch-Site': 'cross-site' }, body });
    assert.equal(crossSite.status, 403);
    // same origin passes the check and then fails only because the document does not exist
    const same = await fetch(`${base}/api/docs/${ID}/approve`, { method: 'POST', headers: { ...headers, Origin: base }, body });
    assert.equal(same.status, 404);
  });
});

test('an upload from another site is refused before any of it is read', async () => {
  await withServer({}, async (base) => {
    const r = await fetch(`${base}/api/docs`, { method: 'POST', headers: { Origin: 'http://evil.example', 'X-Filename': 'x.pdf' }, body: Buffer.from('%PDF-1.4') });
    assert.equal(r.status, 403);
  });
});

test('/healthz answers without signing in and says nothing sensitive', async () => {
  const auth = require('../src/auth');
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: 'correct horse battery' });
  try {
    await withServer({}, async (base) => {
      const r = await fetch(`${base}/healthz`);
      assert.equal(r.status, 200);
      const body = await r.json();
      assert.equal(body.status, 'ok');
      assert.deepEqual(Object.keys(body).sort(), ['queue', 'status']);
      assert.equal((await fetch(`${base}/api/stats`)).status, 401); // everything else needs a session
    });
  } finally {
    fs.rmSync(path.join(process.env.DATA_DIR, 'users.json'), { force: true }); // back to open demo mode for the other tests
    auth.resetState();
  }
});

test('too many uploads in a minute get 429 with Retry-After', async () => {
  await withServer({ UPLOADS_PER_MINUTE: '2' }, async (base) => {
    const send = () => fetch(`${base}/api/docs`, { method: 'POST', headers: { 'X-Filename': 'x.pdf' }, body: Buffer.from('not a pdf') });
    assert.equal((await send()).status, 415);
    assert.equal((await send()).status, 415);
    const limited = await send();
    assert.equal(limited.status, 429);
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  });
});

test('an upload that declares itself too large is refused without reading it', async () => {
  await withServer({}, async (base, port) => {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ port, method: 'POST', path: '/api/docs', headers: { 'X-Filename': 'big.pdf', 'Content-Length': String(40 * 1024 * 1024), Connection: 'close' } });
      req.on('response', (res) => { res.resume(); resolve(res.statusCode); req.destroy(); });
      req.on('error', reject);
      req.write('%PDF-1.4'); // a few bytes, then the server answers
    });
    assert.equal(status, 413);
  });
});

test('security headers are set on every answer', async () => {
  await withServer({}, async (base) => {
    const r = await fetch(`${base}/healthz`);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
    assert.match(r.headers.get('content-security-policy'), /default-src 'self'/);
    assert.equal(r.headers.get('strict-transport-security'), null); // plain HTTP: no HSTS
  });
  await withServer({ TRUST_PROXY: '1' }, async (base) => {
    const r = await fetch(`${base}/healthz`, { headers: { 'X-Forwarded-Proto': 'https' } });
    assert.match(r.headers.get('strict-transport-security'), /max-age/);
  });
});

test('peek reports a full quota without using any, and clear forgets a caller', () => {
  const limiter = createLimiter({ max: 1, windowMs: 1000, now: () => 0 });
  assert.equal(limiter.peek('a').ok, true);
  assert.equal(limiter.peek('a').ok, true, 'peeking does not use the quota');
  limiter.take('a');
  assert.equal(limiter.peek('a').ok, false);
  limiter.clear('a');
  assert.equal(limiter.peek('a').ok, true);
});

test('the limiter allows its quota, then waits, then allows again', () => {
  let now = 1000;
  const limiter = createLimiter({ max: 2, windowMs: 1000, now: () => now });
  assert.equal(limiter.take('a').ok, true);
  assert.equal(limiter.take('a').ok, true);
  const blocked = limiter.take('a');
  assert.equal(blocked.ok, false);
  assert.equal(blocked.retryAfterMs, 1000);
  assert.equal(limiter.take('b').ok, true); // another caller has its own quota
  now += 1001;
  assert.equal(limiter.take('a').ok, true);
});

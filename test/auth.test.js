'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { missingTools } = require('../src/tools');
const { makePdf } = require('./helpers/make-pdf');

const DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-'));
process.env.DATA_DIR = DATA_DIR;
const auth = require('../src/auth');
const { createServer } = require('../src/server');

const PASSWORD = 'correct horse battery';
const fresh = () => { fs.rmSync(path.join(DATA_DIR, 'users.json'), { force: true }); auth.resetState(); };
const rejects = (promise, status, pattern) => assert.rejects(promise, (e) => e.status === status && pattern.test(e.message));

// ---- passwords and accounts ----

test('passwords are stored as salted scrypt hashes and verified in constant time', async () => {
  const a = await auth.hashPassword(PASSWORD);
  const b = await auth.hashPassword(PASSWORD);
  assert.match(a, /^scrypt\$32768\$8\$1\$/);
  assert.notEqual(a, b, 'a new salt every time');
  assert.equal(await auth.verifyPassword(PASSWORD, a), true);
  assert.equal(await auth.verifyPassword('wrong password!', a), false);
  assert.equal(await auth.verifyPassword(PASSWORD, 'plain$text'), false);
});

test('accounts are checked when they are created', async () => {
  fresh();
  await rejects(auth.createUser({ email: 'not-an-email', role: 'admin', password: PASSWORD }), 400, /email/);
  await rejects(auth.createUser({ email: 'a@example.com', role: 'boss', password: PASSWORD }), 400, /role/);
  await rejects(auth.createUser({ email: 'a@example.com', role: 'admin', password: 'short' }), 400, /at least 10/);
  await rejects(auth.createUser({ email: 'maria@example.com', role: 'admin', password: 'xx-maria-password' }), 400, /email name/);
  const user = await auth.createUser({ email: '  Ann@Example.com ', role: 'approver', password: PASSWORD });
  assert.equal(user.email, 'ann@example.com');
  assert.equal(user.passwordHash, undefined, 'the hash never leaves the module');
  await rejects(auth.createUser({ email: 'ann@example.com', role: 'reviewer', password: PASSWORD }), 409, /already/);
  const file = path.join(DATA_DIR, 'users.json');
  assert.ok(!fs.readFileSync(file, 'utf8').includes(PASSWORD), 'the password itself is never stored');
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'only the owner can read the users file');
});

test('roles map to permissions: a reviewer cannot approve, an approver can, only an admin can delete', () => {
  assert.equal(auth.ROLES.reviewer.includes('document.approve'), false);
  assert.equal(auth.ROLES.reviewer.includes('validation.override'), false);
  assert.equal(auth.ROLES.approver.includes('document.approve'), true);
  assert.equal(auth.ROLES.approver.includes('document.delete'), false);
  assert.equal(auth.ROLES.admin.includes('document.delete'), true);
});

test('signing in: right password works, and wrong password and unknown email give the same answer', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  const ok = await auth.login('ann@example.com', PASSWORD, '10.0.0.1');
  assert.ok(ok.token.length >= 40);
  assert.equal(ok.user.role, 'approver');
  let wrong; let unknown;
  try { await auth.login('ann@example.com', 'not the password', '10.0.0.2'); } catch (e) { wrong = e; }
  try { await auth.login('nobody@example.com', 'not the password', '10.0.0.3'); } catch (e) { unknown = e; }
  assert.equal(wrong.status, 401);
  assert.equal(wrong.message, unknown.message);
});

test('signing in often is never punished: only failures count', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  for (let i = 0; i < 12; i++) assert.ok(await auth.login('ann@example.com', PASSWORD, '10.1.0.1'));
});

test('after 5 failed attempts for one email, further attempts wait, even with the right password', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  for (let i = 0; i < 5; i++) await rejects(auth.login('ann@example.com', 'wrong password!', `10.1.1.${i}`), 401, /Incorrect/);
  await rejects(auth.login('ann@example.com', PASSWORD, '10.1.1.99'), 429, /Too many/);
});

test('a successful sign-in clears the failure count', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  for (let i = 0; i < 4; i++) await rejects(auth.login('ann@example.com', 'wrong password!', `10.1.2.${i}`), 401, /Incorrect/);
  assert.ok(await auth.login('ann@example.com', PASSWORD, '10.1.2.50'));
  for (let i = 0; i < 4; i++) await rejects(auth.login('ann@example.com', 'wrong password!', `10.1.3.${i}`), 401, /Incorrect/);
  assert.ok(await auth.login('ann@example.com', PASSWORD, '10.1.3.50'), 'still not blocked: the count started again');
});

test('ten failures from one address block that address, whoever it tries', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  for (let i = 0; i < 10; i++) await rejects(auth.login(`user${i}@example.com`, 'wrong password!', '10.1.4.1'), 401, /Incorrect/);
  await rejects(auth.login('ann@example.com', PASSWORD, '10.1.4.1'), 429, /Too many/);
  assert.ok(await auth.login('ann@example.com', PASSWORD, '10.1.4.2'), 'another address is unaffected');
});

test('a disabled user cannot sign in, and disabling signs them out', async () => {
  fresh();
  await auth.createUser({ email: 'bob@example.com', role: 'reviewer', password: PASSWORD });
  const { token } = await auth.login('bob@example.com', PASSWORD, '10.2.0.1');
  assert.ok(auth.lookupSession(token));
  auth.setDisabled('bob@example.com', true);
  assert.equal(auth.lookupSession(token), null);
  await rejects(auth.login('bob@example.com', PASSWORD, '10.2.0.2'), 401, /Incorrect/);
  auth.setDisabled('bob@example.com', false);
  assert.ok(await auth.login('bob@example.com', PASSWORD, '10.2.0.3'));
});

test('changing a password signs the person out everywhere', async () => {
  fresh();
  await auth.createUser({ email: 'cy@example.com', role: 'reviewer', password: PASSWORD });
  const { token } = await auth.login('cy@example.com', PASSWORD, '10.3.0.1');
  await auth.setPassword('cy@example.com', 'a different long password');
  assert.equal(auth.lookupSession(token), null);
  await rejects(auth.login('cy@example.com', PASSWORD, '10.3.0.2'), 401, /Incorrect/);
  assert.ok(await auth.login('cy@example.com', 'a different long password', '10.3.0.3'));
});

test('sessions end after idling or after a day, and a signed-out token is dead', async () => {
  fresh();
  let now = 1_000_000;
  auth.resetState({ now: () => now });
  await auth.createUser({ email: 'dee@example.com', role: 'reviewer', password: PASSWORD });
  const { token } = await auth.login('dee@example.com', PASSWORD, '10.4.0.1');
  now += 7 * 3600 * 1000;
  assert.ok(auth.lookupSession(token), 'still valid after 7 hours of use');
  now += 9 * 3600 * 1000;
  assert.equal(auth.lookupSession(token), null, 'idle for 9 hours');

  auth.resetState({ now: () => now });
  const second = await auth.login('dee@example.com', PASSWORD, '10.4.0.2');
  for (let i = 0; i < 4; i++) { now += 7 * 3600 * 1000; assert.ok(i === 3 ? !auth.lookupSession(second.token) : auth.lookupSession(second.token)); }
  auth.resetState();
  const third = await auth.login('dee@example.com', PASSWORD, '10.4.0.3');
  auth.destroySession(third.token);
  assert.equal(auth.lookupSession(third.token), null);
});

test('the session cookie is HttpOnly and SameSite=Strict, and Secure over HTTPS', () => {
  assert.match(auth.sessionCookie('tok', { secure: false }), /^session=tok; HttpOnly; SameSite=Strict; Path=\/; Max-Age=\d+$/);
  assert.match(auth.sessionCookie('tok', { secure: true }), /; Secure$/);
  assert.match(auth.clearedCookie({ secure: false }), /Max-Age=0/);
  assert.deepEqual(auth.parseCookies('a=1; session=abc%20d; b=2'), { a: '1', session: 'abc d', b: '2' });
});

// ---- the server ----

async function withServer(fn) {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try { await fn(base); } finally { server.close(); }
}
const json = (base, url, { cookie, method = 'GET', body, headers = {} } = {}) => fetch(base + url, {
  method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined,
});
async function signIn(base, email, password = PASSWORD) {
  const r = await json(base, '/api/login', { method: 'POST', body: { email, password } });
  return { status: r.status, cookie: (r.headers.get('set-cookie') || '').split(';')[0], raw: r.headers.get('set-cookie'), body: await r.json() };
}

test('with no users the server is in open demo mode', async () => {
  fresh();
  await withServer(async (base) => {
    const me = await (await json(base, '/api/me')).json();
    assert.equal(me.open, true);
    assert.equal(me.user.role, 'admin');
    assert.equal((await json(base, '/api/stats')).status, 200);
  });
});

test('once users exist, everything except the page, /healthz and sign-in needs a session', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  await withServer(async (base) => {
    assert.equal((await json(base, '/api/me')).status, 401);
    assert.equal((await json(base, '/api/stats')).status, 401);
    assert.equal((await json(base, '/api/docs')).status, 401);
    assert.equal((await json(base, '/api/export.csv')).status, 401);
    assert.equal((await fetch(`${base}/api/docs`, { method: 'POST', headers: { 'X-Filename': 'x.pdf' }, body: '%PDF-1.4' })).status, 401);
    assert.equal((await json(base, '/')).status, 200, 'the page that shows the sign-in form');
    assert.equal((await json(base, '/healthz')).status, 200);
  });
});

test('sign in, use the session, sign out', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  await withServer(async (base) => {
    const bad = await signIn(base, 'ann@example.com', 'not the password');
    assert.equal(bad.status, 401);
    const ok = await signIn(base, 'ann@example.com');
    assert.equal(ok.status, 200);
    assert.match(ok.raw, /HttpOnly/);
    assert.match(ok.raw, /SameSite=Strict/);
    const me = await (await json(base, '/api/me', { cookie: ok.cookie })).json();
    assert.equal(me.user.email, 'ann@example.com');
    assert.equal(me.open, false);
    assert.ok(me.permissions.includes('document.approve'));
    assert.equal((await json(base, '/api/stats', { cookie: ok.cookie })).status, 200);

    const out = await json(base, '/api/logout', { method: 'POST', body: {}, cookie: ok.cookie });
    assert.equal(out.status, 200);
    assert.equal((await json(base, '/api/stats', { cookie: ok.cookie })).status, 401, 'the old token no longer works');
  });
});

test('signing in is limited, and a sign-in from another site is refused', async () => {
  fresh();
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  await withServer(async (base) => {
    const foreign = await json(base, '/api/login', { method: 'POST', body: { email: 'ann@example.com', password: PASSWORD }, headers: { Origin: 'http://evil.example' } });
    assert.equal(foreign.status, 403);
    auth.resetState();
    for (let i = 0; i < 5; i++) assert.equal((await signIn(base, 'ann@example.com', 'wrong password!')).status, 401);
    const limited = await signIn(base, 'ann@example.com');
    assert.equal(limited.status, 429);
  });
});

test('a reviewer is refused where an approver is allowed', async () => {
  fresh();
  await auth.createUser({ email: 'rob@example.com', role: 'reviewer', password: PASSWORD });
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  const id = '123e4567-e89b-12d3-a456-426614174000';
  await withServer(async (base) => {
    const rob = await signIn(base, 'rob@example.com');
    const ann = await signIn(base, 'ann@example.com');
    const approve = (cookie) => json(base, `/api/docs/${id}/approve`, { method: 'POST', body: { expectedRevision: 1 }, cookie });
    assert.equal((await approve(rob.cookie)).status, 403);
    assert.equal((await approve(ann.cookie)).status, 404, 'allowed, and then the document does not exist');
    assert.equal((await json(base, '/api/export.csv', { cookie: rob.cookie })).status, 403);
    assert.equal((await json(base, '/api/export.csv', { cookie: ann.cookie })).status, 200);
    assert.equal((await json(base, '/api/stats', { cookie: rob.cookie })).status, 200);
  });
});

const tools = missingTools();
test('only an approver can accept a flagged value, and the audit names the person', { skip: tools.length > 0 && `missing ${tools.join(', ')}`, timeout: 60000 }, async () => {
  fresh();
  await auth.createUser({ email: 'rob@example.com', role: 'reviewer', password: PASSWORD });
  await auth.createUser({ email: 'ann@example.com', role: 'approver', password: PASSWORD });
  const bill = makePdf([
    [50, 750, 'BILL OF LADING'], [50, 720, 'B/L Number: TEST12345'],
    [50, 690, 'Shipper:'], [50, 675, 'Oceanic Trading Co.'], [50, 630, 'Consignee:'], [50, 615, 'Atlas Imports Ltd'],
    [50, 520, 'CSQU3054384'], // wrong check digit: flagged
  ]);
  await withServer(async (base) => {
    const rob = await signIn(base, 'rob@example.com');
    const ann = await signIn(base, 'ann@example.com');
    const up = await fetch(`${base}/api/docs`, { method: 'POST', headers: { 'X-Filename': 'b.pdf', Cookie: rob.cookie }, body: bill });
    assert.equal(up.status, 202, 'a reviewer may upload');
    const { id } = await up.json();
    let doc;
    for (let i = 0; i < 200; i++) {
      doc = await (await json(base, `/api/docs/${id}`, { cookie: rob.cookie })).json();
      if (doc.state !== 'processing') break;
      await new Promise((r) => setTimeout(r, 150));
    }
    assert.equal(doc.state, 'in_review');
    assert.equal(doc.audit[0].actor, 'rob@example.com', 'the uploader is named');
    const flagged = doc.fields.find((f) => f.key === 'container.1.number');
    assert.equal(flagged.status, 'review');

    const act = (cookie, body) => json(base, `/api/docs/${id}/fields`, { method: 'POST', cookie, body: { key: flagged.key, expectedRevision: doc.revision, ...body } });
    const refused = await act(rob.cookie, { action: 'confirm', reason: 'looks fine to me' });
    assert.equal(refused.status, 403);
    assert.match((await refused.json()).error, /Only an approver/);
    assert.equal((await act(rob.cookie, { action: 'correct', value: 'CSQU3054384', reason: 'printed that way' })).status, 403, 'keeping a failed check is an override too');
    const fixed = await act(rob.cookie, { action: 'correct', value: 'CSQU3054383' });
    assert.equal(fixed.status, 200, 'a reviewer can correct it to a value that passes');

    const after = await (await json(base, `/api/docs/${id}`, { cookie: ann.cookie })).json();
    assert.ok(after.audit.some((e) => e.action === 'field.corrected' && e.actor === 'rob@example.com'));
    assert.equal(after.auditIntact, true);
  });
});

// ---- the command line ----

const run = (args, env = {}) => spawnSync('node', ['scripts/users.js', ...args], { cwd: path.join(__dirname, '..'), env: { ...process.env, ...env }, encoding: 'utf8' });

test('the user command adds, lists, disables and resets, and refuses weak passwords', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cli-'));
  const env = { DATA_DIR: dir, NEW_PASSWORD: PASSWORD };
  assert.match(run(['list'], env).stdout, /No users yet/);
  const weak = run(['add', 'x@example.com', 'admin'], { ...env, NEW_PASSWORD: 'short' });
  assert.equal(weak.status, 1);
  assert.match(weak.stderr, /at least 10/);
  assert.match(run(['add', 'x@example.com', 'admin'], env).stdout, /Created x@example.com \(admin\)/);
  assert.match(run(['list'], env).stdout, /x@example.com\s+admin\s+active/);
  assert.match(run(['disable', 'x@example.com'], env).stdout, /disabled/);
  assert.match(run(['list'], env).stdout, /disabled/);
  assert.match(run(['reset-password', 'x@example.com'], { ...env, NEW_PASSWORD: 'another long password' }).stdout, /Password changed/);
  assert.equal(run(['frobnicate'], env).status, 1);
  assert.ok(!fs.readFileSync(path.join(dir, 'users.json'), 'utf8').includes('another long password'));
});

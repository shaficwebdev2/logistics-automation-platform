'use strict';

// First-start helpers for hosts with no terminal (Render): scripts/bootstrap-admin.js and scripts/docker-entrypoint.sh.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const freshDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'bootstrap-'));
const cleanEnv = () => {
  const env = { ...process.env };
  delete env.ADMIN_EMAIL; delete env.ADMIN_PASSWORD; delete env.NEW_PASSWORD;
  return env;
};
const bootstrap = (dataDir, extra = {}) => spawnSync('node', ['scripts/bootstrap-admin.js'], { cwd: ROOT, env: { ...cleanEnv(), DATA_DIR: dataDir, ...extra }, encoding: 'utf8' });
const users = (dataDir, args, extra = {}) => spawnSync('node', ['scripts/users.js', ...args], { cwd: ROOT, env: { ...cleanEnv(), DATA_DIR: dataDir, ...extra }, encoding: 'utf8' });

const PASSWORD = 'Correct-Horse-Battery-9';

test('bootstrap creates the first admin from ADMIN_EMAIL and ADMIN_PASSWORD, and never prints the password', () => {
  const dir = freshDir();
  const result = bootstrap(dir, { ADMIN_EMAIL: 'Owner@Example.com', ADMIN_PASSWORD: PASSWORD });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /created the first admin, owner@example\.com/);
  assert.ok(!(result.stdout + result.stderr).includes(PASSWORD));
  assert.match(users(dir, ['list']).stdout, /owner@example\.com\s+admin\s+active/);
  assert.ok(!fs.readFileSync(path.join(dir, 'users.json'), 'utf8').includes(PASSWORD), 'only a hash is stored');
});

test('bootstrap does nothing once any user exists: it cannot add an admin or reset a password', () => {
  const dir = freshDir();
  assert.equal(users(dir, ['add', 'owner@example.com', 'admin'], { NEW_PASSWORD: PASSWORD }).status, 0);
  const before = fs.readFileSync(path.join(dir, 'users.json'), 'utf8');

  const result = bootstrap(dir, { ADMIN_EMAIL: 'intruder@example.com', ADMIN_PASSWORD: 'Another-Long-Password-7' });
  assert.equal(result.status, 0);
  assert.match(result.stdout, /users already exist, nothing to do/);
  assert.equal(fs.readFileSync(path.join(dir, 'users.json'), 'utf8'), before, 'the users file is untouched');

  const sameEmail = bootstrap(dir, { ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'Another-Long-Password-7' });
  assert.equal(sameEmail.status, 0);
  assert.equal(fs.readFileSync(path.join(dir, 'users.json'), 'utf8'), before, 'the existing admin password is not reset');
});

test('bootstrap with no users and no variables fails clearly (so the host shows why the deploy did not start)', () => {
  const dir = freshDir();
  const result = bootstrap(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Set ADMIN_EMAIL and ADMIN_PASSWORD/);
  assert.equal(fs.existsSync(path.join(dir, 'users.json')), false);

  assert.equal(bootstrap(dir, { ADMIN_EMAIL: 'owner@example.com' }).status, 1, 'email alone is not enough');
});

test('bootstrap refuses a weak password or a bad email without echoing the password or creating anyone', () => {
  const dir = freshDir();
  const weak = bootstrap(dir, { ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: 'short1' });
  assert.equal(weak.status, 1);
  assert.match(weak.stderr, /at least 10 characters/);
  assert.ok(!(weak.stdout + weak.stderr).includes('short1'));

  const bad = bootstrap(dir, { ADMIN_EMAIL: 'not-an-email', ADMIN_PASSWORD: PASSWORD });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /does not look like an email/);
  assert.equal(fs.existsSync(path.join(dir, 'users.json')), false);
});

// The entry point drops from root to the app user, which only makes sense (and only works) when the
// tests themselves are not running as root. CI and a normal Termux user are not.
const runningAsRoot = typeof process.getuid === 'function' && process.getuid() === 0;
const entrypoint = (dataDir, command, extra = {}) => spawnSync('sh', ['scripts/docker-entrypoint.sh', ...command], { cwd: ROOT, env: { ...cleanEnv(), DATA_DIR: dataDir, ...extra }, encoding: 'utf8' });

test('entry point: creates the first admin, then starts the command', { skip: runningAsRoot && 'skipped when run as root' }, () => {
  const dir = freshDir();
  const result = entrypoint(dir, ['node', '-e', "console.log('server would start here')"], { ADMIN_EMAIL: 'owner@example.com', ADMIN_PASSWORD: PASSWORD });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /created the first admin/);
  assert.match(result.stdout, /server would start here/);
});

test('entry point: does not start the command when there is no user to sign in with', { skip: runningAsRoot && 'skipped when run as root' }, () => {
  const dir = freshDir();
  const result = entrypoint(dir, ['node', '-e', "console.log('server would start here')"]);
  assert.equal(result.status, 1);
  assert.ok(!result.stdout.includes('server would start here'));
  assert.match(result.stderr, /ADMIN_EMAIL/);
});

test('entry point: works from any folder and passes the command through with its arguments', { skip: runningAsRoot && 'skipped when run as root' }, () => {
  const dir = freshDir();
  assert.equal(users(dir, ['add', 'owner@example.com', 'admin'], { NEW_PASSWORD: PASSWORD }).status, 0);
  const result = spawnSync('sh', [path.join(ROOT, 'scripts', 'docker-entrypoint.sh'), 'node', 'scripts/users.js', 'list'], { cwd: os.tmpdir(), env: { ...cleanEnv(), DATA_DIR: dir }, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /owner@example\.com\s+admin\s+active/);
});

'use strict';

// Accounts, sign-in and permissions. No outside packages: passwords are hashed with scrypt
// (built into Node) and sessions are random tokens held in memory, so everyone signs in again
// after a restart. A production deployment should use a managed identity provider instead
// (the build manual specifies Supabase Auth); the rest of the app only needs authenticate()
// and the permission names below, so it can be swapped.
//
// With no users at all the server is in "open" mode: every request acts as the local demo
// admin, and the server refuses to listen on a public address.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { promisify } = require('util');
const store = require('./store');
const { createLimiter } = require('./limits');
const { RuleError } = require('./review');

const scrypt = promisify(crypto.scrypt);
const SCRYPT = { N: 32768, r: 8, p: 1, keylen: 64, maxmem: 64 * 1024 * 1024 };
const MIN_PASSWORD = 10;
const MAX_PASSWORD = 128;
const SESSION_IDLE_MS = 8 * 60 * 60 * 1000;
const SESSION_MAX_MS = 24 * 60 * 60 * 1000;

const BASE = ['documents.read', 'documents.upload', 'field.edit'];
const APPROVER = [...BASE, 'validation.override', 'document.approve', 'export.csv'];
const ROLES = {
  reviewer: BASE,
  approver: APPROVER,
  admin: [...APPROVER, 'document.delete', 'users.manage'],
};
const ALL_PERMISSIONS = ROLES.admin;

// A RuleError, so the server answers it like any other refusal (status, message, Retry-After).
class AuthError extends RuleError {}

const usersFile = () => path.join(store.DATA_DIR, 'users.json');
const authLogFile = () => path.join(store.DATA_DIR, 'auth-log.jsonl');

// ---- the users file (re-read only when it changes) ----

let usersCache = { mtimeMs: -1, users: [] };

function readUsers() {
  let stat;
  try {
    stat = fs.statSync(usersFile());
  } catch (error) {
    if (error.code === 'ENOENT') { usersCache = { mtimeMs: -1, users: [] }; return []; }
    throw error;
  }
  if (stat.mtimeMs !== usersCache.mtimeMs) {
    usersCache = { mtimeMs: stat.mtimeMs, users: JSON.parse(fs.readFileSync(usersFile(), 'utf8')).users };
  }
  return usersCache.users;
}

function writeUsers(users) {
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  const temp = `${usersFile()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify({ users }, null, 2), { mode: 0o600 }); // only this account can read it
  fs.renameSync(temp, usersFile());
  usersCache = { mtimeMs: -1, users: [] };
}

const isOpenMode = () => readUsers().length === 0;

// ---- passwords ----

function normalizeEmail(email) {
  const value = String(email || '').trim().toLowerCase();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value) || value.length > 200) throw new AuthError(400, 'That does not look like an email address.');
  return value;
}

function validatePassword(password, email) {
  const text = String(password || '');
  if (text.length < MIN_PASSWORD) throw new AuthError(400, `The password must be at least ${MIN_PASSWORD} characters.`);
  if (text.length > MAX_PASSWORD) throw new AuthError(400, `The password must be at most ${MAX_PASSWORD} characters.`);
  const local = String(email || '').split('@')[0];
  if (local.length >= 4 && text.toLowerCase().includes(local)) throw new AuthError(400, 'The password must not contain the email name.');
}

async function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = await scrypt(password, salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, maxmem: SCRYPT.maxmem });
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64'), hash.toString('base64')].join('$');
}

async function verifyPassword(password, stored) {
  const [scheme, N, r, p, salt, hash] = String(stored).split('$');
  if (scheme !== 'scrypt' || !hash) return false;
  const expected = Buffer.from(hash, 'base64');
  const actual = await scrypt(String(password), Buffer.from(salt, 'base64'), expected.length, { N: +N, r: +r, p: +p, maxmem: SCRYPT.maxmem });
  return crypto.timingSafeEqual(actual, expected);
}

// Checked against when the email is unknown, so "no such user" takes as long as "wrong password".
let dummyHash = null;
async function getDummyHash() {
  if (!dummyHash) dummyHash = await hashPassword(crypto.randomBytes(12).toString('hex'));
  return dummyHash;
}

const publicUser = (user) => ({ id: user.id, email: user.email, role: user.role, disabled: Boolean(user.disabled), createdAt: user.createdAt });

async function createUser({ email, role, password }) {
  const normalized = normalizeEmail(email);
  if (!ROLES[role]) throw new AuthError(400, `The role must be one of: ${Object.keys(ROLES).join(', ')}.`);
  validatePassword(password, normalized);
  const users = readUsers();
  if (users.some((u) => u.email === normalized)) throw new AuthError(409, 'There is already a user with that email.');
  const user = { id: crypto.randomUUID(), email: normalized, role, passwordHash: await hashPassword(password), createdAt: new Date().toISOString(), disabled: false };
  writeUsers([...users, user]);
  return publicUser(user);
}

async function setPassword(email, password) {
  const normalized = normalizeEmail(email);
  validatePassword(password, normalized);
  const users = readUsers();
  const user = users.find((u) => u.email === normalized);
  if (!user) throw new AuthError(404, 'No such user.');
  user.passwordHash = await hashPassword(password);
  writeUsers(users);
  for (const [key, session] of sessions) if (session.userId === user.id) sessions.delete(key); // signs them out everywhere
}

function setDisabled(email, disabled) {
  const normalized = normalizeEmail(email);
  const users = readUsers();
  const user = users.find((u) => u.email === normalized);
  if (!user) throw new AuthError(404, 'No such user.');
  user.disabled = Boolean(disabled);
  writeUsers(users);
  if (disabled) for (const [key, session] of sessions) if (session.userId === user.id) sessions.delete(key);
}

const listUsers = () => readUsers().map(publicUser);

// ---- sessions ----

const sessions = new Map(); // sha256(token) -> { userId, createdAt, lastSeen }
let clock = Date.now;
const keyOf = (token) => crypto.createHash('sha256').update(token).digest('hex');

function createSession(user) {
  const token = crypto.randomBytes(32).toString('base64url');
  const t = clock();
  sessions.set(keyOf(token), { userId: user.id, createdAt: t, lastSeen: t });
  return token;
}

function lookupSession(token) {
  if (!token) return null;
  const key = keyOf(token);
  const session = sessions.get(key);
  if (!session) return null;
  const t = clock();
  if (t - session.lastSeen > SESSION_IDLE_MS || t - session.createdAt > SESSION_MAX_MS) { sessions.delete(key); return null; }
  const user = readUsers().find((u) => u.id === session.userId);
  if (!user || user.disabled) { sessions.delete(key); return null; }
  session.lastSeen = t;
  return user;
}

const destroySession = (token) => { if (token) sessions.delete(keyOf(token)); };

function parseCookies(header) {
  const cookies = {};
  for (const part of String(header || '').split(';')) {
    const at = part.indexOf('=');
    if (at > 0) cookies[part.slice(0, at).trim()] = decodeURIComponent(part.slice(at + 1).trim());
  }
  return cookies;
}

// HttpOnly keeps the token away from page scripts; SameSite=Strict keeps the browser from sending it with requests from other sites.
function sessionCookie(token, { secure }) {
  return `session=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MAX_MS / 1000}${secure ? '; Secure' : ''}`;
}
const clearedCookie = ({ secure }) => `session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secure ? '; Secure' : ''}`;

// ---- signing in ----

// Only FAILED attempts count, so signing in often is never punished. Five failures for one email,
// or ten from one address, within 15 minutes block further attempts (even with the right password)
// until the window passes. A success clears the email's count.
let loginByIp = createLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
let loginByEmail = createLimiter({ max: 5, windowMs: 15 * 60 * 1000 });

function logEvent(event, fields) {
  try {
    fs.mkdirSync(store.DATA_DIR, { recursive: true });
    fs.appendFileSync(authLogFile(), `${JSON.stringify({ at: new Date().toISOString(), event, ...fields })}\n`);
  } catch { /* the sign-in log must never stop a sign-in */ }
}

// Returns { token, user } or throws AuthError. The same message is used for an unknown email and a wrong password.
async function login(email, password, ip) {
  let normalized;
  try { normalized = normalizeEmail(email); } catch { normalized = null; }
  const emailKey = normalized || `invalid:${ip}`;
  const byIp = loginByIp.peek(ip);
  const byEmail = loginByEmail.peek(emailKey);
  if (!byIp.ok || !byEmail.ok) {
    logEvent('login.throttled', { email: normalized, ip });
    throw new AuthError(429, 'Too many failed sign-in attempts. Wait a few minutes and try again.', { retryAfter: Math.ceil(Math.max(byIp.retryAfterMs || 0, byEmail.retryAfterMs || 0) / 1000) });
  }
  const user = normalized && readUsers().find((u) => u.email === normalized);
  const ok = await verifyPassword(String(password || ''), user ? user.passwordHash : await getDummyHash());
  if (!user || !ok || user.disabled) {
    loginByIp.take(ip);
    loginByEmail.take(emailKey);
    logEvent('login.failed', { email: normalized, ip });
    throw new AuthError(401, 'Incorrect email or password.');
  }
  loginByEmail.clear(emailKey);
  logEvent('login.ok', { email: user.email, ip });
  return { token: createSession(user), user: publicUser(user) };
}

// ---- who is asking ----

const OPEN_IDENTITY = { user: { id: 'local-demo', email: 'local-demo', role: 'admin' }, permissions: ALL_PERMISSIONS };
const identityOf = (user) => ({ user: publicUser(user), permissions: ROLES[user.role] || [] });

// Returns { user, permissions } or null (not signed in).
function authenticate(req) {
  if (isOpenMode()) return OPEN_IDENTITY;
  const user = lookupSession(parseCookies(req.headers.cookie).session);
  return user ? identityOf(user) : null;
}

const can = (identity, permission) => identity.permissions.includes(permission);

// For tests.
function resetState({ now } = {}) {
  sessions.clear();
  clock = now || Date.now;
  usersCache = { mtimeMs: -1, users: [] };
  loginByIp = createLimiter({ max: 10, windowMs: 15 * 60 * 1000 });
  loginByEmail = createLimiter({ max: 5, windowMs: 15 * 60 * 1000 });
}

module.exports = {
  AuthError, ROLES, ALL_PERMISSIONS, createUser, setPassword, setDisabled, listUsers, isOpenMode, login, authenticate, can,
  lookupSession, createSession, destroySession, parseCookies, sessionCookie, clearedCookie, hashPassword, verifyPassword, resetState,
};

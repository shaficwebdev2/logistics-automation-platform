'use strict';

// Local web server: serves the review screen and a small JSON API.
//   node src/server.js            (listens on 127.0.0.1:8080 by default)
// Environment (all optional):
//   PORT, HOST            where to listen. A public HOST needs at least one user (see scripts/users.js).
//   DATA_DIR              where documents and users are stored (default data/store)
//   READ_CONCURRENCY      how many documents are read at once (default 1)
//   TRUST_PROXY=1         behind a reverse proxy: use X-Forwarded-For / X-Forwarded-Proto
// With no users the server is in open demo mode (acts as a local admin) and only listens locally.

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const store = require('./store');
const documents = require('./documents');
const auth = require('./auth');
const { toCsv } = require('./export');
const { RuleError, approvalIntact } = require('./review');
const { receiveUpload } = require('./upload');
const { missingTools } = require('./tools');
const { log } = require('./log');
const { createLimiter, clientIp } = require('./limits');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const CONTENT_TYPES = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.png': 'image/png', '.jpg': 'image/jpeg', '.pdf': 'application/pdf', '.svg': 'image/svg+xml' };
const CSV_TEMPLATE_VERSION = 'csv-v1';
const MAX_UPLOADS_IN_FLIGHT = 6; // files being received at once; the rest wait their turn

function sendJson(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
  res.end(JSON.stringify(body));
}

async function readJsonBody(req) {
  // Browsers cannot send application/json across sites without asking permission first, so
  // insisting on it closes the "forged form post" route.
  if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) {
    throw new RuleError(415, 'Send JSON with Content-Type: application/json.');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new RuleError(413, 'The request is too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new RuleError(400, 'The request body is not valid JSON.');
  }
}

// A page on another site must not be able to make this browser change our data.
function requireSameOrigin(req) {
  const origin = req.headers.origin;
  if (origin !== undefined) {
    let host = null;
    try { host = new URL(origin).host; } catch { host = null; }
    if (origin === 'null' || host !== req.headers.host) throw new RuleError(403, 'Requests from other sites are not allowed.');
  }
  const site = req.headers['sec-fetch-site'];
  if (site && site !== 'same-origin' && site !== 'none') throw new RuleError(403, 'Requests from other sites are not allowed.');
}

const isSecure = (req) => Boolean(req.socket.encrypted || (process.env.TRUST_PROXY === '1' && req.headers['x-forwarded-proto'] === 'https'));
const FORBIDDEN = 'You do not have permission to do that.';

// ---- routes. permission: what the signed-in person needs; public: no sign-in needed ----

const routes = [];
const route = (method, pattern, handler, options = {}) => routes.push({ method, pattern, handler, ...options });
const ID = '([a-f0-9-]{36})';
const intParam = (query, name, fallback, min, max) => Math.min(max, Math.max(min, Number.parseInt(query.get(name), 10) || fallback));
const actorOf = (identity) => identity.user.email;

route('POST', /^\/api\/login$/, async (req, res, params, ctx) => {
  const body = await readJsonBody(req);
  const { token, user } = await auth.login(body.email, body.password, clientIp(req));
  return { body: { user }, headers: { 'Set-Cookie': auth.sessionCookie(token, { secure: isSecure(req) }) } };
}, { public: true });

route('POST', /^\/api\/logout$/, async (req) => {
  auth.destroySession(auth.parseCookies(req.headers.cookie).session);
  return { body: { ok: true }, headers: { 'Set-Cookie': auth.clearedCookie({ secure: isSecure(req) }) } };
}, { public: true });

route('GET', /^\/api\/me$/, async (req) => {
  const identity = auth.authenticate(req);
  if (!identity) throw new RuleError(401, 'Please sign in.');
  return { body: { user: identity.user, permissions: identity.permissions, open: auth.isOpenMode() } };
}, { public: true });

route('GET', /^\/api\/stats$/, async () => ({ body: documents.stats() }), { permission: 'documents.read' });

route('GET', /^\/api\/docs$/, async (req, res, params, { query }) => ({
  body: documents.listDocuments({ limit: intParam(query, 'limit', 50, 1, 200), offset: intParam(query, 'offset', 0, 0, 1e9) }),
}), { permission: 'documents.read' });

let uploadsInFlight = 0;
route('POST', /^\/api\/docs$/, async (req, res, params, { identity }) => {
  let filename = 'document';
  try {
    filename = decodeURIComponent(String(req.headers['x-filename'] || 'document'));
  } catch {
    throw new RuleError(400, 'The file name header is not valid.');
  }
  if (uploadsInFlight >= MAX_UPLOADS_IN_FLIGHT) throw new RuleError(503, 'The server is busy receiving other files. Try again in a few seconds.', { retryAfter: 5 });
  uploadsInFlight++;
  try {
    const upload = await receiveUpload(req, store.newTempPath());
    return { status: 202, body: documents.ingest(filename, upload, actorOf(identity)) }; // saved now, read in the background
  } finally {
    uploadsInFlight--;
  }
}, { limiter: 'upload', permission: 'documents.upload' });

route('GET', new RegExp(`^/api/docs/${ID}$`), async (req, res, [id]) => {
  const record = documents.mustLoad(id);
  const { entries, intact } = store.readAudit(id);
  return { body: { ...record, audit: entries, auditIntact: intact, approvalIntact: approvalIntact(record) } };
}, { permission: 'documents.read' });

route('POST', new RegExp(`^/api/docs/${ID}/fields$`), async (req, res, [id], { identity }) => (
  { body: documents.applyFieldAction(id, await readJsonBody(req), actorOf(identity), identity.permissions) }
), { limiter: 'write', permission: 'field.edit' });

route('POST', new RegExp(`^/api/docs/${ID}/doctype$`), async (req, res, [id], { identity }) => (
  { body: documents.changeDocType(id, await readJsonBody(req), actorOf(identity)) }
), { limiter: 'write', permission: 'field.edit' });

route('POST', new RegExp(`^/api/docs/${ID}/approve$`), async (req, res, [id], { identity }) => (
  { body: documents.approveDocument(id, await readJsonBody(req), actorOf(identity)) }
), { limiter: 'write', permission: 'document.approve' });

route('DELETE', new RegExp(`^/api/docs/${ID}$`), async (req, res, [id], { identity }) => (
  { body: documents.deleteDocument(id, await readJsonBody(req), actorOf(identity)) }
), { limiter: 'write', permission: 'document.delete' });

route('GET', new RegExp(`^/api/docs/${ID}/page/(\\d{1,3})$`), async (req, res, [id, number]) => {
  const record = documents.mustLoad(id);
  const page = record.pages.find((p) => p.index === Number(number));
  if (!page) throw new RuleError(404, 'No such page.');
  return { file: path.join(store.dirFor(id), 'pages', page.image), type: CONTENT_TYPES[path.extname(page.image)] || 'application/octet-stream' };
}, { permission: 'documents.read' });

route('GET', new RegExp(`^/api/docs/${ID}/original$`), async (req, res, [id]) => {
  const record = documents.mustLoad(id);
  return { file: path.join(store.dirFor(id), `original.${record.kind}`), type: CONTENT_TYPES[`.${record.kind}`], download: record.filename };
}, { permission: 'documents.read' });

route('GET', /^\/api\/export\.csv$/, async (req, res, params, { identity }) => {
  const approved = [...store.approvedRecords()];
  // Never hand on data whose approval no longer matches its fingerprint.
  const broken = approved.filter((record) => !approvalIntact(record));
  if (broken.length > 0) {
    log('error', 'export blocked: approved records failed their integrity check', { documentIds: broken.map((r) => r.id) });
    throw new RuleError(409, `Export blocked: ${broken.length} approved record${broken.length === 1 ? '' : 's'} no longer match${broken.length === 1 ? 'es' : ''} the fingerprint taken at approval (${broken.slice(0, 5).map((r) => r.id).join(', ')}). Restore them from a backup or investigate before exporting.`);
  }
  const csv = toCsv(approved);
  const checksum = crypto.createHash('sha256').update(csv).digest('hex');
  fs.mkdirSync(store.DATA_DIR, { recursive: true });
  fs.appendFileSync(path.join(store.DATA_DIR, 'exports.jsonl'), `${JSON.stringify({ at: new Date().toISOString(), actor: actorOf(identity), template: CSV_TEMPLATE_VERSION, sha256: checksum, bytes: Buffer.byteLength(csv) })}\n`);
  const day = new Date().toISOString().slice(0, 10);
  return { raw: csv, type: 'text/csv; charset=utf-8', download: `approved-${day}-${CSV_TEMPLATE_VERSION}.csv`, headers: { 'X-Export-SHA256': checksum } };
}, { limiter: 'write', permission: 'export.csv' });

function serveFile(res, file, type, download) {
  fs.stat(file, (error, stat) => {
    if (error || !stat.isFile()) return sendJson(res, 404, { error: 'Not found.' });
    const headers = { 'Content-Type': type, 'Content-Length': stat.size, 'Cache-Control': 'no-store' };
    if (download) headers['Content-Disposition'] = `attachment; filename="${download.replace(/[^\w.\- ]/g, '_')}"`;
    res.writeHead(200, headers);
    return fs.createReadStream(file).pipe(res);
  });
}

// The page itself holds no data, so it is served before sign-in: it is what shows the sign-in form.
function serveStatic(res, pathname) {
  const name = pathname === '/' ? 'index.html' : pathname.slice(1);
  if (!/^[\w.-]+$/.test(name) || !fs.existsSync(path.join(PUBLIC_DIR, name))) return sendJson(res, 404, { error: 'Not found.' });
  return serveFile(res, path.join(PUBLIC_DIR, name), CONTENT_TYPES[path.extname(name)] || 'application/octet-stream');
}

// For a load balancer or uptime check. No sign-in, and nothing sensitive in the answer.
function health(res) {
  try {
    fs.mkdirSync(store.DATA_DIR, { recursive: true });
    fs.accessSync(store.DATA_DIR, fs.constants.W_OK);
    sendJson(res, 200, { status: 'ok', queue: documents.queueState() });
  } catch {
    sendJson(res, 503, { status: 'storage unavailable' });
  }
}

function createServer() {
  const limiters = {
    upload: createLimiter({ max: Number(process.env.UPLOADS_PER_MINUTE || 30), windowMs: 60_000 }),
    write: createLimiter({ max: Number(process.env.WRITES_PER_MINUTE || 240), windowMs: 60_000 }),
  };

  return http.createServer(async (req, res) => {
    const requestId = crypto.randomUUID();
    const started = Date.now();
    const { pathname, searchParams } = new URL(req.url, 'http://localhost');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Cross-Origin-Opener-Policy', 'same-origin');
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'");
    if (isSecure(req)) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    res.on('finish', () => log('info', 'request', { requestId, method: req.method, path: pathname.replace(/[a-f0-9-]{36}/g, ':id'), status: res.statusCode, ms: Date.now() - started }));

    try {
      if (req.method === 'GET' && pathname === '/healthz') return health(res);
      if (req.method === 'GET' && !pathname.startsWith('/api/')) return serveStatic(res, pathname);
      if (req.method !== 'GET' && req.method !== 'HEAD') requireSameOrigin(req);

      const matched = routes.map((r) => ({ r, m: r.method === req.method ? pathname.match(r.pattern) : null })).find((x) => x.m);
      if (!matched) return sendJson(res, 404, { error: 'Not found.' });

      let identity = null;
      if (!matched.r.public) {
        identity = auth.authenticate(req);
        if (!identity) throw new RuleError(401, 'Please sign in.');
        if (matched.r.permission && !auth.can(identity, matched.r.permission)) throw new RuleError(403, FORBIDDEN);
      }
      if (matched.r.limiter) {
        const verdict = limiters[matched.r.limiter].take(clientIp(req));
        if (!verdict.ok) throw new RuleError(429, 'Too many requests. Please slow down.', { retryAfter: Math.ceil(verdict.retryAfterMs / 1000) });
      }

      const out = await matched.r.handler(req, res, matched.m.slice(1), { query: searchParams, identity });
      if (out.file) return serveFile(res, out.file, out.type, out.download);
      if (out.raw !== undefined) {
        res.writeHead(200, { 'Content-Type': out.type, 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="${out.download}"`, ...(out.headers || {}) });
        return res.end(out.raw);
      }
      return sendJson(res, out.status || 200, out.body, out.headers || {});
    } catch (error) {
      // Nobody to answer if the connection is gone. (Do not test req.destroyed: Node sets it as soon as
      // the request body has been read, while the connection is still open and waiting for our reply.)
      if (res.headersSent || res.writableEnded || !res.socket || res.socket.destroyed) return undefined;
      if (error instanceof RuleError) {
        return sendJson(res, error.status, { error: error.message, open: error.open, currentRevision: error.currentRevision }, error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : {});
      }
      log('error', 'unhandled', { requestId, message: error.message });
      return sendJson(res, 500, { error: 'Something went wrong on the server.' });
    }
  });
}

if (require.main === module) {
  const missing = missingTools();
  if (missing.length > 0) {
    console.error(`Missing tools: ${missing.join(', ')}.\nIn Termux run: pkg install poppler tesseract\nThen check that "tesseract --list-langs" lists eng.`);
    process.exit(1);
  }
  const host = process.env.HOST || '127.0.0.1';
  const port = Number(process.env.PORT || 8080);
  if (host !== '127.0.0.1' && auth.isOpenMode()) {
    console.error('Refusing to listen on a public address with no users (anyone could use it).\nCreate one first:  node scripts/users.js add you@example.com admin');
    process.exit(1);
  }

  log('info', 'recovery', documents.recoverInterrupted()); // before listening: rescue anything a crash left behind
  const server = createServer();
  server.listen(port, host, () => log('info', 'listening', { host, port, mode: auth.isOpenMode() ? 'open demo (no users)' : 'sign-in required' }));

  // On a stop signal (a deploy, a restart): finish the document being read, start no new ones.
  // Anything not finished stays "processing" on disk and is read again on the next start.
  let shuttingDown = false;
  const shutdown = async (signal) => {
    if (shuttingDown) return;
    shuttingDown = true;
    log('info', 'shutting down', { signal });
    documents.stopAccepting();
    server.close();
    const finished = await documents.drain(25_000);
    if (!finished) log('warn', 'a document was still being read; it will be read again on the next start');
    process.exit(0);
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
  // After an unexpected error the process state cannot be trusted: stop, and let the supervisor restart it.
  process.on('uncaughtException', (error) => { log('error', 'uncaught exception', { detail: String(error.message).slice(0, 300) }); process.exit(1); });
  process.on('unhandledRejection', (error) => { log('error', 'unhandled rejection', { detail: String(error && error.message).slice(0, 300) }); process.exit(1); });
}

module.exports = { createServer };

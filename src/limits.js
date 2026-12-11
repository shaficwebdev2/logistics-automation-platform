'use strict';

// A sliding-window limiter kept in memory. Fine for one server process; a deployment with
// several instances needs a shared store instead.

function createLimiter({ max, windowMs, now = Date.now }) {
  const hits = new Map(); // key -> timestamps inside the window

  function prune(t) {
    for (const [key, list] of hits) {
      if (list.every((stamp) => t - stamp >= windowMs)) hits.delete(key);
    }
  }

  const recentFor = (key, t) => (hits.get(key) || []).filter((stamp) => t - stamp < windowMs);

  return {
    // Is this caller over its quota right now? Does not count as a use.
    peek(key) {
      const t = now();
      const recent = recentFor(key, t);
      return recent.length >= max ? { ok: false, retryAfterMs: windowMs - (t - recent[0]) } : { ok: true };
    },

    // Forgets a caller's uses (for example after a successful sign-in).
    clear(key) {
      hits.delete(key);
    },

    // Counts one use. Returns { ok: true } or { ok: false, retryAfterMs }.
    take(key) {
      const t = now();
      const recent = recentFor(key, t);
      if (recent.length >= max) {
        hits.set(key, recent);
        return { ok: false, retryAfterMs: windowMs - (t - recent[0]) };
      }
      recent.push(t);
      hits.set(key, recent);
      if (hits.size > 5000) prune(t); // keep memory bounded under a flood of different addresses
      return { ok: true };
    },
  };
}

// The caller's address. Behind a proxy (TRUST_PROXY=1) the first X-Forwarded-For entry is used.
function clientIp(req) {
  if (process.env.TRUST_PROXY === '1') {
    const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
    if (forwarded) return forwarded;
  }
  return req.socket.remoteAddress || 'unknown';
}

module.exports = { createLimiter, clientIp };

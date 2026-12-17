/**
 * Token-Based Authentication & Admin Token Management
 * Zero external dependencies (uses Node.js built-in crypto, fs, path).
 *
 * - Tokens are never stored in plaintext on disk (SHA-256 hashed).
 * - Sessions use HMAC-SHA256 signed HttpOnly cookies verified against active tokens on every request.
 * - Bootstraps an initial Admin token on first run (from ADMIN_TOKEN env var or auto-generated).
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const COOKIE_NAME = 'ce_monitor_session';
const SESSION_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const REMEMBER_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days

function sha256(str) {
  return crypto.createHash('sha256').update(String(str)).digest('hex');
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a || ''), 'utf8');
  const bufB = Buffer.from(String(b || ''), 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function parseCookies(cookieHeader) {
  const out = {};
  if (!cookieHeader) return out;
  for (const part of String(cookieHeader).split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function generateRawToken(role = 'member') {
  const tag = role === 'admin' ? 'adm' : 'mbr';
  const body = crypto.randomBytes(24).toString('hex'); // 192 bits of entropy
  return `ddm_${tag}_${body}`;
}

function createAuthManager({ baseDir, adminName = 'Admin (Owner)' } = {}) {
  const storeFile = path.join(baseDir, 'auth_tokens.json');
  const bootstrapFile = path.join(baseDir, 'ADMIN_TOKEN_KEEP_PRIVATE.txt');

  let store = null;
  let bootstrapAdminToken = null;

  function saveStore() {
    fs.writeFileSync(storeFile, JSON.stringify(store, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  function loadOrInitStore() {
    if (fs.existsSync(storeFile)) {
      try {
        store = JSON.parse(fs.readFileSync(storeFile, 'utf8'));
      } catch {
        store = null;
      }
    }

    if (!store || typeof store !== 'object' || !Array.isArray(store.tokens)) {
      store = {
        sessionSecret: process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex'),
        createdAt: new Date().toISOString(),
        tokens: []
      };
    }

    if (!store.sessionSecret) {
      store.sessionSecret = process.env.SESSION_SECRET || crypto.randomBytes(32).toString('hex');
    }

    // Support explicit ADMIN_TOKEN from environment
    const envAdminToken = (process.env.ADMIN_TOKEN || '').trim();
    if (envAdminToken) {
      const envHash = sha256(envAdminToken);
      const existing = store.tokens.find(t => t.tokenHash === envHash);
      if (!existing) {
        store.tokens.unshift({
          id: 'tok_admin_env',
          label: process.env.ADMIN_NAME || adminName,
          role: 'admin',
          prefix: envAdminToken.slice(0, 12) + '...',
          tokenHash: envHash,
          createdAt: new Date().toISOString(),
          expiresAt: null,
          lastUsedAt: null,
          revoked: false,
          createdBy: 'env'
        });
        saveStore();
      } else if (existing.revoked || existing.role !== 'admin') {
        existing.revoked = false;
        existing.role = 'admin';
        saveStore();
      }
    }

    // Save initialized store; if no active admin exists yet, the browser /login page
    // will show the First-Time Admin Setup screen so the owner can configure their own token.
    saveStore();
  }

  function needsSetup() {
    return !store.tokens.some(t => t.role === 'admin' && !t.revoked && !isExpired(t));
  }

  function setupAdmin({ label, token, remember = true }) {
    if (!needsSetup()) {
      return { ok: false, error: 'An administrator account is already configured.' };
    }
    const cleanToken = String(token || '').trim();
    if (cleanToken.length < 8) {
      return { ok: false, error: 'Admin token must be at least 8 characters long.' };
    }
    const cleanLabel = String(label || adminName).trim().slice(0, 80) || adminName;
    const entry = {
      id: 'tok_' + crypto.randomBytes(6).toString('hex'),
      label: cleanLabel,
      role: 'admin',
      prefix: cleanToken.slice(0, Math.min(12, cleanToken.length)) + '...',
      tokenHash: sha256(cleanToken),
      createdAt: new Date().toISOString(),
      expiresAt: null,
      lastUsedAt: new Date().toISOString(),
      revoked: false,
      createdBy: 'setup'
    };
    store.tokens.unshift(entry);
    saveStore();

    const ttlMs = remember ? REMEMBER_TTL_MS : SESSION_TTL_MS;
    const sessionVal = signSession(entry.id, ttlMs);
    const maxAgeSec = Math.floor(ttlMs / 1000);
    const cookie = `${COOKIE_NAME}=${encodeURIComponent(sessionVal)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
    return { ok: true, user: sanitizeUser(entry), cookie };
  }

  function isExpired(tok) {
    if (!tok || !tok.expiresAt) return false;
    return Date.now() > new Date(tok.expiresAt).getTime();
  }

  function signSession(tokenId, ttlMs = SESSION_TTL_MS) {
    const payload = Buffer.from(JSON.stringify({
      tid: tokenId,
      exp: Date.now() + ttlMs
    })).toString('base64url');
    const sig = crypto
      .createHmac('sha256', store.sessionSecret)
      .update(payload)
      .digest('base64url');
    return `${payload}.${sig}`;
  }

  function verifySessionCookie(cookieVal) {
    if (!cookieVal || !cookieVal.includes('.')) return null;
    const [payload, sig] = cookieVal.split('.');
    if (!payload || !sig) return null;
    const expected = crypto
      .createHmac('sha256', store.sessionSecret)
      .update(payload)
      .digest('base64url');
    if (!safeEqual(sig, expected)) return null;
    try {
      const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      if (!data.tid || !data.exp || Date.now() > data.exp) return null;
      const tok = store.tokens.find(t => t.id === data.tid);
      if (!tok || tok.revoked || isExpired(tok)) return null;
      return tok;
    } catch {
      return null;
    }
  }

  function verifyRawToken(rawToken) {
    const clean = String(rawToken || '').trim();
    if (!clean) return null;
    const hash = sha256(clean);
    const tok = store.tokens.find(t => safeEqual(t.tokenHash, hash));
    if (!tok) return null;
    if (tok.revoked || isExpired(tok)) return null;
    return tok;
  }

  function touchToken(tok) {
    const now = Date.now();
    const prev = tok.lastUsedAt ? new Date(tok.lastUsedAt).getTime() : 0;
    // Throttle disk writes to at most once per minute per token
    if (now - prev > 60000) {
      tok.lastUsedAt = new Date(now).toISOString();
      try { saveStore(); } catch {}
    }
  }

  function authenticateRequest(req) {
    // 1. Check Authorization: Bearer <token>
    const authHeader = req.headers.authorization || '';
    if (authHeader.toLowerCase().startsWith('bearer ')) {
      const raw = authHeader.slice(7).trim();
      const tok = verifyRawToken(raw);
      if (tok) {
        touchToken(tok);
        return sanitizeUser(tok);
      }
      return null;
    }

    // 2. Check signed session cookie
    const cookies = parseCookies(req.headers.cookie);
    const sessionVal = cookies[COOKIE_NAME];
    if (sessionVal) {
      const tok = verifySessionCookie(sessionVal);
      if (tok) {
        touchToken(tok);
        return sanitizeUser(tok);
      }
    }
    return null;
  }

  function sanitizeUser(tok) {
    return {
      id: tok.id,
      label: tok.label,
      role: tok.role,
      prefix: tok.prefix,
      expiresAt: tok.expiresAt,
      createdAt: tok.createdAt,
      lastUsedAt: tok.lastUsedAt
    };
  }

  function loginWithToken(rawToken, { remember = true } = {}) {
    const clean = String(rawToken || '').trim();
    if (!clean) return { ok: false, error: 'Please enter an access token.' };
    const hash = sha256(clean);
    const tok = store.tokens.find(t => safeEqual(t.tokenHash, hash));
    if (!tok) return { ok: false, error: 'Invalid access token.' };
    if (tok.revoked) return { ok: false, error: 'This token has been revoked by the administrator.' };
    if (isExpired(tok)) return { ok: false, error: 'This token has expired. Ask the administrator for a new token.' };

    tok.lastUsedAt = new Date().toISOString();
    saveStore();

    const ttlMs = remember ? REMEMBER_TTL_MS : SESSION_TTL_MS;
    const sessionVal = signSession(tok.id, ttlMs);
    const maxAgeSec = Math.floor(ttlMs / 1000);
    const cookie = `${COOKIE_NAME}=${encodeURIComponent(sessionVal)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAgeSec}`;
    return { ok: true, user: sanitizeUser(tok), cookie };
  }

  function logoutCookie() {
    return `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
  }

  function listTokens() {
    return store.tokens.map(t => ({
      id: t.id,
      label: t.label,
      role: t.role,
      prefix: t.prefix,
      createdAt: t.createdAt,
      expiresAt: t.expiresAt,
      lastUsedAt: t.lastUsedAt,
      revoked: Boolean(t.revoked),
      status: t.revoked ? 'REVOKED' : isExpired(t) ? 'EXPIRED' : 'ACTIVE',
      createdBy: t.createdBy || 'admin'
    }));
  }

  function createTeamToken({ label, role = 'member', expiresInDays = 30, createdBy = 'admin' }) {
    const cleanLabel = String(label || '').trim();
    if (!cleanLabel) throw new Error('Teammate name or label is required.');
    const safeRole = role === 'admin' ? 'admin' : 'member';
    const days = expiresInDays === null || expiresInDays === '' || Number(expiresInDays) <= 0
      ? null
      : Math.min(3650, Math.max(1, Number(expiresInDays)));

    const rawToken = generateRawToken(safeRole);
    const entry = {
      id: 'tok_' + crypto.randomBytes(6).toString('hex'),
      label: cleanLabel.slice(0, 80),
      role: safeRole,
      prefix: rawToken.slice(0, 12) + '...',
      tokenHash: sha256(rawToken),
      createdAt: new Date().toISOString(),
      expiresAt: days ? new Date(Date.now() + days * 24 * 60 * 60 * 1000).toISOString() : null,
      lastUsedAt: null,
      revoked: false,
      createdBy
    };
    store.tokens.push(entry);
    saveStore();

    return {
      token: rawToken, // Returned ONCE to the admin
      record: {
        ...sanitizeUser(entry),
        revoked: false,
        status: 'ACTIVE',
        createdBy: entry.createdBy
      }
    };
  }

  function revokeToken(tokenId, actingUserId) {
    const tok = store.tokens.find(t => t.id === tokenId);
    if (!tok) throw new Error('Token not found.');
    if (tok.id === actingUserId) {
      throw new Error('You cannot revoke the token you are currently signed in with.');
    }
    tok.revoked = true;
    saveStore();
    return { id: tok.id, revoked: true };
  }

  function deleteToken(tokenId, actingUserId) {
    const idx = store.tokens.findIndex(t => t.id === tokenId);
    if (idx < 0) throw new Error('Token not found.');
    if (store.tokens[idx].id === actingUserId) {
      throw new Error('You cannot delete the token you are currently signed in with.');
    }
    store.tokens.splice(idx, 1);
    saveStore();
    return { id: tokenId, deleted: true };
  }

  loadOrInitStore();

  return {
    authenticateRequest,
    needsSetup,
    setupAdmin,
    loginWithToken,
    logoutCookie,
    listTokens,
    createTeamToken,
    revokeToken,
    deleteToken,
    generateRawToken,
    getBootstrapAdminToken: () => bootstrapAdminToken,
    bootstrapFile
  };
}

module.exports = { createAuthManager };

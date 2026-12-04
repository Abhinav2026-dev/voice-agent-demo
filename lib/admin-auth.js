// Test-run admin authentication: one username/password kept as plain JSON in storage (GCS in
// deployment), exchanged for a short-lived JWT that the admin client sends on every admin call.
//
// Credentials object (default key admin/credentials.json): { "username": "...", "password": "..." }
// Plain text on purpose for the test run so the team can read it. Not for production.

const crypto = require('node:crypto');
const jwt = require('jsonwebtoken');

const CREDENTIALS_CACHE_MS = 60_000;

function safeEqual(a, b) {
  // Hash both sides first so timingSafeEqual gets equal-length buffers and length never leaks.
  const ha = crypto.createHash('sha256').update(String(a)).digest();
  const hb = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function createAdminAuth({ storage, secret, ttl = '8h', credentialsKey = 'admin/credentials.json' }) {
  if (!secret) throw new Error('ADMIN_JWT_SECRET is required (signs the admin login tokens)');

  let cached = null;
  let cachedAt = 0;

  async function loadCredentials() {
    if (cached && Date.now() - cachedAt < CREDENTIALS_CACHE_MS) return cached;
    try {
      const buf = await storage.getObject(credentialsKey);
      if (!buf) {
        console.error(`[admin-auth] credentials file not found in storage at key "${credentialsKey}"`);
        return null;
      }
      const parsed = JSON.parse(buf.toString('utf8'));
      if (typeof parsed.username !== 'string' || typeof parsed.password !== 'string') return null;
      cached = parsed;
      cachedAt = Date.now();
      return cached;
    } catch (err) {
      console.error('[admin-auth] could not read credentials:', err.message);
      return null;
    }
  }

  // Returns true | false, or null when the credentials file is unavailable.
  async function verifyCredentials(username, password) {
    const creds = await loadCredentials();
    if (!creds) return null;
    // Evaluate both so timing doesn't reveal which field was wrong.
    const userOk = safeEqual(username, creds.username);
    const passOk = safeEqual(password, creds.password);
    return userOk && passOk;
  }

  function signToken(username) {
    const token = jwt.sign({ sub: username, role: 'admin' }, secret, { algorithm: 'HS256', expiresIn: ttl });
    const { exp, iat } = jwt.decode(token);
    return { token, expiresIn: exp - iat };
  }

  function requireAdminAuth(req, res, next) {
    const header = req.get('Authorization') || '';
    const [scheme, token] = header.split(' ');
    if (scheme !== 'Bearer' || !token) {
      return res.status(401).json({ error: 'unauthorized', message: 'Sign in required.' });
    }
    try {
      req.admin = jwt.verify(token, secret, { algorithms: ['HS256'] });
      next();
    } catch (_err) {
      res.status(401).json({ error: 'unauthorized', message: 'Session expired or invalid. Please sign in again.' });
    }
  }

  return { verifyCredentials, signToken, requireAdminAuth };
}

module.exports = { createAdminAuth };

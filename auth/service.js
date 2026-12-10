const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { promisify } = require('util');
const pool = require('../config/db');

const scrypt = promisify(crypto.scrypt);
const SESSION_COOKIE = 'renara_route_session';
const SESSION_SECONDS = 8 * 60 * 60;
const HASH_BYTES = 64;

function isGmail(value) {
  return typeof value === 'string' && /^[a-z0-9._%+-]+@gmail\.com$/i.test(value.trim());
}

function normalizeEmail(value) {
  return String(value || '').trim().toLowerCase();
}

function normalizeName(value) {
  return String(value || '').normalize('NFKC').trim().toLocaleLowerCase('id-ID');
}

async function hashSecret(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = await scrypt(secret, salt, HASH_BYTES, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return 'scrypt$16384$8$1$' + salt + '$' + derived.toString('hex');
}

async function verifySecret(secret, encoded) {
  if (typeof secret !== 'string' || typeof encoded !== 'string') return false;
  const parts = encoded.split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const cost = Number(parts[1]);
  const blockSize = Number(parts[2]);
  const parallelization = Number(parts[3]);
  const salt = parts[4];
  const expected = Buffer.from(parts[5], 'hex');
  if (
    !Number.isInteger(cost) || cost < 16384 || cost > 32768 ||
    blockSize !== 8 || parallelization !== 1 || expected.length !== HASH_BYTES ||
    !/^[a-f0-9]{32}$/i.test(salt)
  ) return false;
  const actual = await scrypt(secret, salt, expected.length, {
    N: cost,
    r: blockSize,
    p: parallelization,
    maxmem: 64 * 1024 * 1024
  });
  return crypto.timingSafeEqual(actual, expected);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function getCookie(req) {
  const cookies = String(req.headers.cookie || '').split(';');
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=');
    if (separator < 0 || cookie.slice(0, separator).trim() !== SESSION_COOKIE) continue;
    return cookie.slice(separator + 1).trim();
  }
  return '';
}

function setSessionCookie(res, token) {
  const secure = process.env.SESSION_COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';
  const attributes = [
    SESSION_COOKIE + '=' + encodeURIComponent(token),
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    'Max-Age=' + SESSION_SECONDS
  ];
  if (secure) attributes.push('Secure');
  res.setHeader('Set-Cookie', attributes.join('; '));
}

function clearSessionCookie(res) {
  const secure = process.env.SESSION_COOKIE_SECURE === 'true' || process.env.NODE_ENV === 'production';
  const attributes = [SESSION_COOKIE + '=', 'Path=/', 'HttpOnly', 'SameSite=Strict', 'Max-Age=0'];
  if (secure) attributes.push('Secure');
  res.setHeader('Set-Cookie', attributes.join('; '));
}

async function createSessionToken(userId, connection) {
  const token = crypto.randomBytes(32).toString('base64url');
  const executor = connection || pool;
  await executor.query(
    'INSERT INTO auth_sessions (user_id, token_hash, expires_at) VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 8 HOUR))',
    [userId, hashToken(token)]
  );
  return token;
}

async function currentSession(req) {
  const token = getCookie(req);
  if (!token) return null;
  const [rows] = await pool.query(
    `SELECT u.user_id, u.role, u.email, u.display_name
     FROM auth_sessions s
     JOIN app_users u ON u.user_id = s.user_id
     WHERE s.token_hash = ? AND s.revoked_at IS NULL
       AND s.expires_at > UTC_TIMESTAMP() AND u.is_active = 1
     LIMIT 1`,
    [hashToken(token)]
  );
  return rows[0] || null;
}

async function requireSession(req, res, next) {
  try {
    const user = await currentSession(req);
    if (!user) {
      clearSessionCookie(res);
      return res.status(401).json({ status: 'error', message: 'Sesi tidak valid atau akses telah dicabut. Silakan masuk kembali.' });
    }
    req.auth = user;
    next();
  } catch (error) {
    console.error('Gagal memverifikasi sesi:', error);
    res.status(500).json({ status: 'error', message: 'Sesi tidak dapat diverifikasi.' });
  }
}

function requireOwner(req, res, next) {
  if (!req.auth || req.auth.role !== 'OWNER') {
    return res.status(403).json({ status: 'error', message: 'Akses ini hanya tersedia untuk Owner.' });
  }
  next();
}

function authorizeApi(req, res, next) {
  const path = req.path || '';
  if (req.auth.role === 'OWNER') {
    if (
      req.method === 'PATCH' &&
      /^\/orders\/\d+\/status$/.test(path) &&
      !['PENDING', 'DELIVERED'].includes(req.body && req.body.delivery_status)
    ) {
      return res.status(403).json({ status: 'error', message: 'Owner hanya dapat mengatur status Packing atau Terkirim.' });
    }
    return next();
  }

  if (req.auth.role === 'CASHIER') {
    if (
      req.method === 'GET' &&
      ['/routes', '/customers', '/products', '/orders'].includes(path)
    ) return next();
    if (
      req.method === 'POST' &&
      ['/customers', '/orders'].includes(path)
    ) return next();
    if (
      req.method === 'PATCH' &&
      /^\/orders\/\d+\/status$/.test(path) &&
      ['PENDING', 'DELIVERED'].includes(req.body && req.body.delivery_status)
    ) return next();
    return res.status(403).json({ status: 'error', message: 'Akses Kasir dibatasi pada penambahan pelanggan dan pesanan baru.' });
  }

  if (req.method === 'GET' && ['/routes', '/customers', '/orders', '/products'].includes(path)) {
    return next();
  }
  if (req.method === 'PATCH' && /^\/orders\/\d+\/status$/.test(path)) {
    if (['DELIVERED', 'CANCELLED'].includes(req.body && req.body.delivery_status)) return next();
    return res.status(403).json({ status: 'error', message: 'Kurir hanya dapat mengonfirmasi status Terima atau Batal.' });
  }
  if (
    req.method === 'PATCH' &&
    /^\/orders\/\d+\/payment$/.test(path) &&
    req.body && req.body.payment_status === 'PAID'
  ) {
    return next();
  }
  res.status(403).json({ status: 'error', message: 'Akses Kurir dibatasi pada data rute dan konfirmasi pesanan.' });
}

async function initializeAuth() {
  const migration = fs.readFileSync(path.join(__dirname, '..', 'database', 'migrations', '002_authentication.sql'), 'utf8');
  const statements = migration.split(/;\s*(?:\r?\n|$)/).map(function (statement) { return statement.trim(); }).filter(Boolean);
  for (const statement of statements) await pool.query(statement);

  const email = normalizeEmail(process.env.OWNER_EMAIL);
  const password = process.env.OWNER_PASSWORD;
  if (!email && !password) {
    const [owners] = await pool.query("SELECT user_id FROM app_users WHERE role = 'OWNER' LIMIT 1");
    if (!owners.length) console.warn('Owner belum dikonfigurasi. Atur OWNER_EMAIL dan OWNER_PASSWORD pada .env.');
    return;
  }
  if (!isGmail(email) || typeof password !== 'string' || password.length < 12) {
    throw new Error('OWNER_EMAIL harus berupa Gmail dan OWNER_PASSWORD harus terdiri dari minimal 12 karakter.');
  }

  const passwordHash = await hashSecret(password);
  const displayName = String(process.env.OWNER_NAME || 'Owner Renara Route').trim().slice(0, 100);
  const [owners] = await pool.query(
    "SELECT user_id, password_hash FROM app_users WHERE role = 'OWNER' AND email = ? LIMIT 1",
    [email]
  );
  if (!owners.length) {
    await pool.query(
      `INSERT INTO app_users (role, email, display_name, password_hash, is_active)
       VALUES ('OWNER', ?, ?, ?, 1)`,
      [email, displayName || 'Owner Renara Route', passwordHash]
    );
  } else if (!owners[0].password_hash) {
    await pool.query(
      'UPDATE app_users SET password_hash = ?, display_name = ?, is_active = 1 WHERE user_id = ?',
      [passwordHash, displayName || 'Owner Renara Route', owners[0].user_id]
    );
  }
}

async function revokeCurrentSession(req) {
  const token = getCookie(req);
  if (!token) return;
  await pool.query(
    'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE token_hash = ? AND revoked_at IS NULL',
    [hashToken(token)]
  );
}

module.exports = {
  SESSION_COOKIE,
  authorizeApi,
  clearSessionCookie,
  createSessionToken,
  currentSession,
  getCookie,
  hashSecret,
  hashToken,
  initializeAuth,
  isGmail,
  normalizeEmail,
  normalizeName,
  requireOwner,
  requireSession,
  revokeCurrentSession,
  setSessionCookie,
  verifySecret
};

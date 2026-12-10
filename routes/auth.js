const crypto = require('crypto');
const express = require('express');
const { OAuth2Client } = require('google-auth-library');
const nodemailer = require('nodemailer');
const pool = require('../config/db');
const auth = require('../auth/service');

const router = express.Router();
const googleClient = new OAuth2Client();
const requestAttempts = new Map();
const MAX_ATTEMPTS = 8;
const ATTEMPT_WINDOW_MS = 15 * 60 * 1000;
const REQUEST_TTL_MINUTES = 15;
const dummySecretHash = auth.hashSecret(crypto.randomBytes(32).toString('hex'));

function isLoopback(req) {
  let hostname = '';
  try {
    hostname = new URL(req.protocol + '://' + req.get('host')).hostname.replace(/^\[|\]$/g, '').toLowerCase();
  } catch {
    return false;
  }
  return ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) &&
    ['localhost', '127.0.0.1', '::1'].includes(hostname);
}

function rateLimit(req, res, next) {
  const now = Date.now();
  const key = req.socket.remoteAddress || 'unknown';
  const current = requestAttempts.get(key);
  if (!current || now - current.startedAt >= ATTEMPT_WINDOW_MS) {
    requestAttempts.set(key, { startedAt: now, count: 1 });
    return next();
  }
  if (current.count >= MAX_ATTEMPTS) {
    return res.status(429).json({ status: 'error', message: 'Terlalu banyak percobaan. Coba lagi dalam 15 menit.' });
  }
  current.count += 1;
  next();
}

function boundedString(value, maxLength) {
  return typeof value === 'string' && value.trim().length > 0 && value.trim().length <= maxLength
    ? value.trim()
    : null;
}

function validAccessCode(value) {
  return typeof value === 'string' && value.length >= 8 && value.length <= 128;
}

async function verifySecretOrDummy(secret, encoded) {
  if (encoded) return auth.verifySecret(secret, encoded);
  await auth.verifySecret(secret, await dummySecretHash);
  return false;
}

function smtpTransport() {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASSWORD) return null;
  const port = Number(process.env.SMTP_PORT || 587);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('SMTP_PORT harus berupa nomor port yang valid.');
  }
  return nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: port,
    secure: process.env.SMTP_SECURE === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASSWORD }
  });
}

async function notifyOwnerOfLoginRequest(staff, requestId) {
  const [owners] = await pool.query(
    "SELECT email FROM app_users WHERE role = 'OWNER' AND is_active = 1 ORDER BY user_id LIMIT 1"
  );
  const ownerEmail = owners[0] && owners[0].email;
  if (!ownerEmail) return { sent: false, reason: 'Email Owner belum dikonfigurasi.' };

  const transport = smtpTransport();
  if (!transport) return { sent: false, reason: 'SMTP belum dikonfigurasi; permintaan tersedia di panel Owner.' };

  await transport.sendMail({
    from: process.env.SMTP_FROM || process.env.SMTP_USER,
    to: ownerEmail,
    subject: 'Permintaan login ' + (staff.role === 'CASHIER' ? 'Kasir' : 'Kurir') + ' Renara Route',
    text: staff.display_name + ' meminta akses ' + (staff.role === 'CASHIER' ? 'Kasir' : 'Kurir') +
      '. Konfirmasikan permintaan #' + requestId + ' pada panel Kelola Akses.'
  });
  return { sent: true };
}

function handleError(res, error, message) {
  console.error(message, error);
  if (res.headersSent) return;
  res.status(500).json({ status: 'error', message: 'Permintaan autentikasi gagal diproses.' });
}

router.get('/config', async (req, res) => {
  try {
    const [owners] = await pool.query(
      "SELECT user_id FROM app_users WHERE role = 'OWNER' AND is_active = 1 LIMIT 1"
    );
    const googleClientId = String(process.env.GOOGLE_CLIENT_ID || '').trim();
    const demoEnabled = process.env.ALLOW_DEMO_GOOGLE_LOGIN === 'true' &&
      process.env.NODE_ENV !== 'production' && isLoopback(req);
    res.json({
      status: 'ok',
      data: {
        ownerConfigured: owners.length > 0,
        googleClientId: googleClientId || null,
        demoGoogleEnabled: demoEnabled
      }
    });
  } catch (error) {
    handleError(res, error, 'Gagal memuat konfigurasi autentikasi:');
  }
});

router.get('/session', async (req, res) => {
  try {
    const user = await auth.currentSession(req);
    if (!user) {
      auth.clearSessionCookie(res);
      return res.json({ status: 'ok', data: null });
    }
    res.json({
      status: 'ok',
      data: { id: user.user_id, role: user.role, name: user.display_name, email: user.email }
    });
  } catch (error) {
    handleError(res, error, 'Gagal memeriksa sesi:');
  }
});

router.post('/owner/login', rateLimit, async (req, res) => {
  const email = auth.normalizeEmail(req.body && req.body.email);
  const password = req.body && req.body.password;
  if (!auth.isGmail(email) || typeof password !== 'string' || password.length > 256) {
    return res.status(400).json({ status: 'error', message: 'Masukkan Gmail Owner dan password yang valid.' });
  }
  try {
    const [rows] = await pool.query(
      "SELECT user_id, email, display_name, password_hash FROM app_users WHERE role = 'OWNER' AND email = ? AND is_active = 1 LIMIT 1",
      [email]
    );
    const validPassword = await verifySecretOrDummy(password, rows[0] && rows[0].password_hash);
    if (!rows.length || !validPassword) {
      return res.status(401).json({ status: 'error', message: 'Gmail atau password Owner tidak sesuai.' });
    }
    const token = await auth.createSessionToken(rows[0].user_id);
    auth.setSessionCookie(res, token);
    res.json({
      status: 'ok',
      data: { id: rows[0].user_id, role: 'OWNER', name: rows[0].display_name, email: rows[0].email }
    });
  } catch (error) {
    handleError(res, error, 'Login Owner gagal:');
  }
});

router.post('/owner/forgot-password', rateLimit, async (req, res) => {
  const email = auth.normalizeEmail(req.body && req.body.email);
  if (!auth.isGmail(email)) {
    return res.status(400).json({ status: 'error', message: 'Masukkan Gmail Owner yang valid.' });
  }
  try {
    const [owners] = await pool.query(
      "SELECT user_id, email, display_name FROM app_users WHERE role = 'OWNER' AND email = ? AND is_active = 1 LIMIT 1",
      [email]
    );
    if (!owners.length) {
      return res.status(404).json({ status: 'error', message: 'Gmail tersebut tidak terdaftar sebagai Owner Renara Route.' });
    }

    const otp = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const otpHash = auth.hashToken(otp);
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      await connection.query(
        `UPDATE owner_password_resets SET used_at = UTC_TIMESTAMP()
         WHERE owner_user_id = ? AND used_at IS NULL AND expires_at > UTC_TIMESTAMP()`,
        [owners[0].user_id]
      );
      await connection.query(
        `INSERT INTO owner_password_resets
          (owner_user_id, otp_hash, expires_at)
         VALUES (?, ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 15 MINUTE))`,
        [owners[0].user_id, otpHash]
      );
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }

    const transport = smtpTransport();
    if (transport) {
      try {
        await transport.sendMail({
          from: process.env.SMTP_FROM || process.env.SMTP_USER,
          to: email,
          subject: 'Kode reset password Owner Renara Route',
          text: 'Kode reset password Owner Renara Route Anda adalah ' + otp + '. Kode berlaku selama 15 menit.'
        });
        return res.json({
          status: 'ok',
          message: 'Kode reset telah dikirim ke Gmail Owner.',
          data: { expiresInSeconds: 15 * 60, delivery: 'EMAIL' }
        });
      } catch (emailError) {
        console.error('Pengiriman kode reset password gagal:', emailError);
      }
    }

    if (isLoopback(req)) {
      return res.json({
        status: 'ok',
        message: 'SMTP belum tersedia atau gagal dikirim. Gunakan kode demo lokal untuk menyelesaikan reset.',
        data: { expiresInSeconds: 15 * 60, delivery: 'LOCAL_DEMO', code: otp }
      });
    }

    res.json({
      status: 'ok',
      message: 'Permintaan reset diproses, tetapi SMTP belum dikonfigurasi dan pengiriman lokal tidak diizinkan.',
      data: { expiresInSeconds: 15 * 60, delivery: 'UNAVAILABLE' }
    });
  } catch (error) {
    handleError(res, error, 'Permintaan reset password gagal:');
  }
});

router.post('/owner/reset-password', rateLimit, async (req, res) => {
  const email = auth.normalizeEmail(req.body && req.body.email);
  const otpValue = req.body && req.body.otp;
  const otp = typeof otpValue === 'number'
    ? String(otpValue).padStart(6, '0')
    : typeof otpValue === 'string'
      ? otpValue.trim()
      : '';
  const newPassword = req.body && req.body.new_password;
  const confirmPassword = req.body && req.body.confirm_password;

  if (!auth.isGmail(email)) {
    return res.status(400).json({ status: 'error', message: 'Gmail Owner tidak valid.' });
  }
  if (!/^\d{6}$/.test(otp)) {
    return res.status(400).json({ status: 'error', message: 'Kode verifikasi harus terdiri dari 6 digit.' });
  }
  if (typeof newPassword !== 'string' || newPassword.length < 12 || newPassword.length > 256) {
    return res.status(400).json({ status: 'error', message: 'Password baru harus terdiri dari 12 sampai 256 karakter.' });
  }
  if (newPassword !== confirmPassword) {
    return res.status(400).json({ status: 'error', message: 'Konfirmasi password baru tidak sama.' });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [owners] = await connection.query(
      "SELECT user_id FROM app_users WHERE role = 'OWNER' AND email = ? AND is_active = 1 LIMIT 1",
      [email]
    );
    if (!owners.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Gmail Owner tidak ditemukan.' });
    }

    const [resets] = await connection.query(
      `SELECT reset_id
       FROM owner_password_resets
       WHERE owner_user_id = ? AND otp_hash = ? AND used_at IS NULL
         AND expires_at > UTC_TIMESTAMP()
       ORDER BY reset_id DESC
       LIMIT 1
       FOR UPDATE`,
      [owners[0].user_id, auth.hashToken(otp)]
    );
    if (!resets.length) {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: 'Kode reset tidak valid atau sudah kedaluwarsa.' });
    }

    const passwordHash = await auth.hashSecret(newPassword);
    await connection.query(
      'UPDATE app_users SET password_hash = ?, updated_at = UTC_TIMESTAMP() WHERE user_id = ?',
      [passwordHash, owners[0].user_id]
    );
    await connection.query(
      'UPDATE owner_password_resets SET used_at = UTC_TIMESTAMP() WHERE reset_id = ?',
      [resets[0].reset_id]
    );
    await connection.query(
      'UPDATE owner_password_resets SET used_at = UTC_TIMESTAMP() WHERE owner_user_id = ? AND used_at IS NULL',
      [owners[0].user_id]
    );
    await connection.query(
      'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
      [owners[0].user_id]
    );
    await connection.commit();
    res.json({ status: 'ok', message: 'Password Owner berhasil diperbarui. Silakan login kembali.' });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan reset password Owner:', rollbackError); }
    }
    handleError(res, error, 'Reset password Owner gagal:');
  } finally {
    if (connection) connection.release();
  }
});

router.post('/owner/google', rateLimit, async (req, res) => {
  try {
    let email;
    if (typeof process.env.GOOGLE_CLIENT_ID === 'string' && process.env.GOOGLE_CLIENT_ID.trim()) {
      const credential = boundedString(req.body && req.body.credential, 8192);
      if (!credential) return res.status(400).json({ status: 'error', message: 'Token Google tidak tersedia.' });
      const ticket = await googleClient.verifyIdToken({
        idToken: credential,
        audience: process.env.GOOGLE_CLIENT_ID.trim()
      });
      const payload = ticket.getPayload();
      if (!payload || payload.email_verified !== true || !auth.isGmail(payload.email)) {
        return res.status(401).json({ status: 'error', message: 'Akun Google harus menggunakan Gmail terverifikasi.' });
      }
      email = auth.normalizeEmail(payload.email);
    } else {
      const demoEnabled = process.env.ALLOW_DEMO_GOOGLE_LOGIN === 'true' &&
        process.env.NODE_ENV !== 'production' && isLoopback(req);
      if (!demoEnabled) {
        return res.status(503).json({ status: 'error', message: 'Google Login belum dikonfigurasi. Gunakan Gmail dan password Owner.' });
      }
      const [owners] = await pool.query(
        "SELECT user_id, email, display_name FROM app_users WHERE role = 'OWNER' AND is_active = 1 ORDER BY user_id LIMIT 1"
      );
      if (!owners.length) {
        return res.status(503).json({ status: 'error', message: 'Konfigurasikan akun Owner terlebih dahulu sebelum memakai demo lokal.' });
      }
      const token = await auth.createSessionToken(owners[0].user_id);
      auth.setSessionCookie(res, token);
      return res.json({
        status: 'ok',
        data: { id: owners[0].user_id, role: 'OWNER', name: owners[0].display_name, email: owners[0].email },
        demo: true
      });
    }

    const [owners] = await pool.query(
      "SELECT user_id, email, display_name FROM app_users WHERE role = 'OWNER' AND email = ? AND is_active = 1 LIMIT 1",
      [email]
    );
    if (!owners.length) return res.status(403).json({ status: 'error', message: 'Gmail ini tidak terdaftar sebagai Owner Renara Route.' });
    const token = await auth.createSessionToken(owners[0].user_id);
    auth.setSessionCookie(res, token);
    res.json({
      status: 'ok',
      data: { id: owners[0].user_id, role: 'OWNER', name: owners[0].display_name, email: owners[0].email }
    });
  } catch (error) {
    handleError(res, error, 'Login Google gagal:');
  }
});

router.post('/courier/requests', rateLimit, async (req, res) => {
  const name = boundedString(req.body && req.body.name, 100);
  const accessCode = req.body && req.body.access_code;
  if (!name || !validAccessCode(accessCode)) {
    return res.status(400).json({ status: 'error', message: 'Nama wajib diisi dan kode akses harus terdiri dari 8 sampai 128 karakter.' });
  }
  try {
    const nameKey = auth.normalizeName(name);
    const [couriers] = await pool.query(
      "SELECT user_id, display_name, access_code_hash, is_active FROM app_users WHERE role = 'COURIER' AND name_key = ? LIMIT 1",
      [nameKey]
    );
    const validAccess = await verifySecretOrDummy(accessCode, couriers[0] && couriers[0].access_code_hash);
    if (
      !couriers.length || !couriers[0].is_active ||
      !validAccess
    ) {
      return res.status(401).json({ status: 'error', message: 'Nama atau kode akses tidak sesuai, atau akses Kurir sedang nonaktif.' });
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    const [result] = await pool.query(
      `INSERT INTO courier_login_requests
        (courier_user_id, challenge_hash, status, expires_at)
       VALUES (?, ?, 'PENDING', DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${REQUEST_TTL_MINUTES} MINUTE))`,
      [couriers[0].user_id, auth.hashToken(challenge)]
    );
    let notification;
    try {
      notification = await notifyOwnerOfLoginRequest(couriers[0], result.insertId);
    } catch (emailError) {
      console.error('Email permintaan login Kurir gagal dikirim:', emailError);
      notification = { sent: false, reason: 'Email gagal dikirim; permintaan tetap dapat ditinjau di panel Owner.' };
    }
    res.status(201).json({
      status: 'ok',
      data: {
        requestToken: challenge,
        expiresInSeconds: REQUEST_TTL_MINUTES * 60,
        notification: notification
      },
      message: 'Permintaan login dikirim ke Owner. Tunggu persetujuan sebelum masuk.'
    });
  } catch (error) {
    handleError(res, error, 'Gagal membuat permintaan login Kurir:');
  }
});

router.get('/courier/requests/:token', async (req, res) => {
  const token = boundedString(req.params.token, 128);
  if (!token) return res.status(400).json({ status: 'error', message: 'Token permintaan tidak valid.' });
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [requests] = await connection.query(
      `SELECT r.request_id, r.status, r.expires_at, r.consumed_at,
              (r.expires_at > UTC_TIMESTAMP()) AS request_valid,
              u.user_id, u.role, u.email, u.display_name, u.is_active
       FROM courier_login_requests r
       JOIN app_users u ON u.user_id = r.courier_user_id
       WHERE r.challenge_hash = ? AND u.role = 'COURIER'
       FOR UPDATE`,
      [auth.hashToken(token)]
    );
    if (!requests.length || !requests[0].request_valid || requests[0].consumed_at) {
      await connection.rollback();
      return res.status(410).json({ status: 'error', message: 'Permintaan login sudah kedaluwarsa atau telah digunakan.' });
    }
    const request = requests[0];
    if (request.status === 'REJECTED' || !request.is_active) {
      await connection.commit();
      return res.json({ status: 'ok', data: { status: 'REJECTED' } });
    }
    if (request.status !== 'APPROVED') {
      await connection.commit();
      return res.json({ status: 'ok', data: { status: 'PENDING' } });
    }
    const sessionToken = await auth.createSessionToken(request.user_id, connection);
    await connection.query(
      'UPDATE courier_login_requests SET consumed_at = UTC_TIMESTAMP() WHERE request_id = ?',
      [request.request_id]
    );
    await connection.commit();
    auth.setSessionCookie(res, sessionToken);
    res.json({
      status: 'ok',
      data: { status: 'APPROVED', user: { id: request.user_id, role: 'COURIER', name: request.display_name } }
    });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan pengecekan permintaan Kurir:', rollbackError); }
    }
    handleError(res, error, 'Gagal memeriksa persetujuan Kurir:');
  } finally {
    if (connection) connection.release();
  }
});

router.post('/cashier/requests', rateLimit, async (req, res) => {
  const name = boundedString(req.body && req.body.name, 100);
  const accessCode = req.body && req.body.access_code;
  if (!name || !validAccessCode(accessCode)) {
    return res.status(400).json({ status: 'error', message: 'Nama wajib diisi dan kode akses harus terdiri dari 8 sampai 128 karakter.' });
  }
  try {
    const nameKey = auth.normalizeName(name);
    const [cashiers] = await pool.query(
      "SELECT user_id, role, display_name, access_code_hash, is_active FROM app_users WHERE role = 'CASHIER' AND name_key = ? LIMIT 1",
      [nameKey]
    );
    const validAccess = await verifySecretOrDummy(accessCode, cashiers[0] && cashiers[0].access_code_hash);
    if (!cashiers.length || !cashiers[0].is_active || !validAccess) {
      return res.status(401).json({ status: 'error', message: 'Nama atau kode akses tidak sesuai, atau akses Kasir sedang nonaktif.' });
    }
    const challenge = crypto.randomBytes(32).toString('base64url');
    const [result] = await pool.query(
      `INSERT INTO courier_login_requests
        (courier_user_id, challenge_hash, status, expires_at)
       VALUES (?, ?, 'PENDING', DATE_ADD(UTC_TIMESTAMP(), INTERVAL ${REQUEST_TTL_MINUTES} MINUTE))`,
      [cashiers[0].user_id, auth.hashToken(challenge)]
    );
    let notification;
    try {
      notification = await notifyOwnerOfLoginRequest(cashiers[0], result.insertId);
    } catch (emailError) {
      console.error('Email permintaan login Kasir gagal dikirim:', emailError);
      notification = { sent: false, reason: 'Email gagal dikirim; permintaan tetap dapat ditinjau di panel Owner.' };
    }
    res.status(201).json({
      status: 'ok',
      data: {
        requestToken: challenge,
        expiresInSeconds: REQUEST_TTL_MINUTES * 60,
        notification: notification
      },
      message: 'Permintaan login dikirim ke Owner. Tunggu persetujuan sebelum masuk.'
    });
  } catch (error) {
    handleError(res, error, 'Gagal membuat permintaan login Kasir:');
  }
});

router.get('/cashier/requests/:token', async (req, res) => {
  const token = boundedString(req.params.token, 128);
  if (!token) return res.status(400).json({ status: 'error', message: 'Token permintaan tidak valid.' });
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [requests] = await connection.query(
      `SELECT r.request_id, r.status, r.expires_at, r.consumed_at,
              (r.expires_at > UTC_TIMESTAMP()) AS request_valid,
              u.user_id, u.role, u.email, u.display_name, u.is_active
       FROM courier_login_requests r
       JOIN app_users u ON u.user_id = r.courier_user_id
       WHERE r.challenge_hash = ? AND u.role = 'CASHIER'
       FOR UPDATE`,
      [auth.hashToken(token)]
    );
    if (!requests.length || !requests[0].request_valid || requests[0].consumed_at) {
      await connection.rollback();
      return res.status(410).json({ status: 'error', message: 'Permintaan login sudah kedaluwarsa atau telah digunakan.' });
    }
    const request = requests[0];
    if (request.status === 'REJECTED' || !request.is_active) {
      await connection.commit();
      return res.json({ status: 'ok', data: { status: 'REJECTED' } });
    }
    if (request.status !== 'APPROVED') {
      await connection.commit();
      return res.json({ status: 'ok', data: { status: 'PENDING' } });
    }
    const sessionToken = await auth.createSessionToken(request.user_id, connection);
    await connection.query(
      'UPDATE courier_login_requests SET consumed_at = UTC_TIMESTAMP() WHERE request_id = ?',
      [request.request_id]
    );
    await connection.commit();
    auth.setSessionCookie(res, sessionToken);
    res.json({
      status: 'ok',
      data: { status: 'APPROVED', user: { id: request.user_id, role: 'CASHIER', name: request.display_name } }
    });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan pengecekan permintaan Kasir:', rollbackError); }
    }
    handleError(res, error, 'Gagal memeriksa persetujuan Kasir:');
  } finally {
    if (connection) connection.release();
  }
});

router.post('/logout', async (req, res) => {
  try {
    await auth.revokeCurrentSession(req);
    auth.clearSessionCookie(res);
    res.json({ status: 'ok', message: 'Anda telah keluar.' });
  } catch (error) {
    handleError(res, error, 'Logout gagal:');
  }
});

router.get('/couriers', auth.requireSession, auth.requireOwner, async (req, res) => {
  try {
    const [couriers] = await pool.query(
      `SELECT user_id, display_name, is_active, created_at
       FROM app_users WHERE role = 'COURIER'
       ORDER BY display_name`
    );
    const [requests] = await pool.query(
      `SELECT r.request_id, r.status, r.requested_at, r.expires_at,
              u.user_id AS courier_id, u.display_name AS courier_name
       FROM courier_login_requests r
       JOIN app_users u ON u.user_id = r.courier_user_id
       WHERE r.expires_at > UTC_TIMESTAMP() AND r.status = 'PENDING' AND u.role = 'COURIER'
       ORDER BY r.requested_at DESC`
    );
    res.json({ status: 'ok', data: { couriers: couriers, requests: requests } });
  } catch (error) {
    handleError(res, error, 'Gagal mengambil daftar akses Kurir:');
  }
});

router.post('/couriers', auth.requireSession, auth.requireOwner, async (req, res) => {
  const name = boundedString(req.body && req.body.name, 100);
  const accessCode = req.body && req.body.access_code;
  if (!name || !validAccessCode(accessCode)) {
    return res.status(400).json({ status: 'error', message: 'Nama wajib diisi dan kode akses harus terdiri dari 8 sampai 128 karakter.' });
  }
  let connection;
  try {
    const nameKey = auth.normalizeName(name);
    const accessCodeHash = await auth.hashSecret(accessCode);
    connection = await pool.getConnection();
    await connection.beginTransaction();
    await connection.query(
      `INSERT INTO app_users (role, name_key, display_name, access_code_hash, is_active)
       VALUES ('COURIER', ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE display_name = VALUES(display_name),
         access_code_hash = VALUES(access_code_hash), is_active = 1`,
      [nameKey, name, accessCodeHash]
    );
    const [rows] = await connection.query(
      'SELECT user_id, display_name, is_active FROM app_users WHERE role = ? AND name_key = ?',
      ['COURIER', nameKey]
    );
    if (!rows.length) throw new Error('Akun Kurir tidak ditemukan setelah disimpan.');
    await connection.query(
      'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
      [rows[0].user_id]
    );
    await connection.query(
      `UPDATE courier_login_requests SET status = 'REJECTED', resolved_at = UTC_TIMESTAMP()
       WHERE courier_user_id = ? AND status = 'PENDING'`,
      [rows[0].user_id]
    );
    await connection.commit();
    res.status(201).json({ status: 'ok', message: 'Akun Kurir berhasil disimpan. Login baru tetap memerlukan persetujuan Owner.', data: rows[0] });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan penyimpanan akun Kurir:', rollbackError); }
    }
    handleError(res, error, 'Gagal menyimpan akun Kurir:');
  } finally {
    if (connection) connection.release();
  }
});

router.get('/cashiers', auth.requireSession, auth.requireOwner, async (req, res) => {
  try {
    const [cashiers] = await pool.query(
      `SELECT user_id, display_name, is_active, created_at
       FROM app_users WHERE role = 'CASHIER'
       ORDER BY display_name`
    );
    const [requests] = await pool.query(
      `SELECT r.request_id, r.status, r.requested_at, r.expires_at,
              u.user_id AS cashier_id, u.display_name AS cashier_name
       FROM courier_login_requests r
       JOIN app_users u ON u.user_id = r.courier_user_id
       WHERE r.expires_at > UTC_TIMESTAMP() AND r.status = 'PENDING' AND u.role = 'CASHIER'
       ORDER BY r.requested_at DESC`
    );
    res.json({ status: 'ok', data: { cashiers: cashiers, requests: requests } });
  } catch (error) {
    handleError(res, error, 'Gagal mengambil daftar akses Kasir:');
  }
});

router.post('/cashiers', auth.requireSession, auth.requireOwner, async (req, res) => {
  const name = boundedString(req.body && req.body.name, 100);
  const accessCode = req.body && req.body.access_code;
  if (!name || !validAccessCode(accessCode)) {
    return res.status(400).json({ status: 'error', message: 'Nama wajib diisi dan kode akses harus terdiri dari 8 sampai 128 karakter.' });
  }
  let connection;
  try {
    const nameKey = auth.normalizeName(name);
    const accessCodeHash = await auth.hashSecret(accessCode);
    connection = await pool.getConnection();
    await connection.beginTransaction();
    await connection.query(
      `INSERT INTO app_users (role, name_key, display_name, access_code_hash, is_active)
       VALUES ('CASHIER', ?, ?, ?, 1)
       ON DUPLICATE KEY UPDATE display_name = VALUES(display_name),
         access_code_hash = VALUES(access_code_hash), is_active = 1`,
      [nameKey, name, accessCodeHash]
    );
    const [rows] = await connection.query(
      'SELECT user_id, display_name, is_active FROM app_users WHERE role = ? AND name_key = ?',
      ['CASHIER', nameKey]
    );
    if (!rows.length) throw new Error('Akun Kasir tidak ditemukan setelah disimpan.');
    await connection.query(
      'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
      [rows[0].user_id]
    );
    await connection.query(
      `UPDATE courier_login_requests SET status = 'REJECTED', resolved_at = UTC_TIMESTAMP()
       WHERE courier_user_id = ? AND status = 'PENDING'`,
      [rows[0].user_id]
    );
    await connection.commit();
    res.status(201).json({ status: 'ok', message: 'Akun Kasir berhasil disimpan. Login baru tetap memerlukan persetujuan Owner.', data: rows[0] });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan penyimpanan akun Kasir:', rollbackError); }
    }
    handleError(res, error, 'Gagal menyimpan akun Kasir:');
  } finally {
    if (connection) connection.release();
  }
});

router.patch('/cashiers/:id', auth.requireSession, auth.requireOwner, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ status: 'error', message: 'ID Kasir tidak valid.' });
  const name = req.body && req.body.name === undefined ? undefined : boundedString(req.body && req.body.name, 100);
  const accessCode = req.body && req.body.access_code;
  const isActive = req.body && req.body.is_active;
  if (name === null || (accessCode !== undefined && !validAccessCode(accessCode)) || (isActive !== undefined && typeof isActive !== 'boolean')) {
    return res.status(400).json({ status: 'error', message: 'Nama, kode akses, atau status aktif tidak valid.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.query(
      "SELECT user_id, display_name, name_key FROM app_users WHERE user_id = ? AND role = 'CASHIER' FOR UPDATE",
      [userId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Akun Kasir tidak ditemukan.' });
    }
    const updates = [];
    const values = [];
    if (name !== undefined) {
      updates.push('display_name = ?', 'name_key = ?');
      values.push(name, auth.normalizeName(name));
    }
    if (accessCode !== undefined) {
      updates.push('access_code_hash = ?');
      values.push(await auth.hashSecret(accessCode));
    }
    if (isActive !== undefined) {
      updates.push('is_active = ?');
      values.push(isActive ? 1 : 0);
    }
    if (updates.length) {
      values.push(userId);
      await connection.query('UPDATE app_users SET ' + updates.join(', ') + ' WHERE user_id = ?', values);
    }
    if (isActive === false || accessCode !== undefined) {
      await connection.query(
        'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
        [userId]
      );
      await connection.query(
        `UPDATE courier_login_requests SET status = 'REJECTED', resolved_at = UTC_TIMESTAMP()
         WHERE courier_user_id = ? AND status = 'PENDING'`,
        [userId]
      );
    }
    const [updated] = await connection.query(
      'SELECT user_id, display_name, is_active FROM app_users WHERE user_id = ?',
      [userId]
    );
    await connection.commit();
    res.json({ status: 'ok', message: isActive === false ? 'Akses dicabut dan sesi Kasir dihentikan.' : 'Akun Kasir berhasil diperbarui.', data: updated[0] });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan perubahan akun Kasir:', rollbackError); }
    }
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ status: 'error', message: 'Nama Kasir tersebut sudah digunakan.' });
    }
    handleError(res, error, 'Gagal memperbarui akun Kasir:');
  } finally {
    if (connection) connection.release();
  }
});

router.patch('/couriers/:id', auth.requireSession, auth.requireOwner, async (req, res) => {
  const userId = Number(req.params.id);
  if (!Number.isSafeInteger(userId) || userId < 1) return res.status(400).json({ status: 'error', message: 'ID Kurir tidak valid.' });
  const name = req.body && req.body.name === undefined ? undefined : boundedString(req.body && req.body.name, 100);
  const accessCode = req.body && req.body.access_code;
  const isActive = req.body && req.body.is_active;
  if (name === null || (accessCode !== undefined && !validAccessCode(accessCode)) || (isActive !== undefined && typeof isActive !== 'boolean')) {
    return res.status(400).json({ status: 'error', message: 'Nama, kode akses, atau status aktif tidak valid.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [rows] = await connection.query(
      "SELECT user_id, display_name, name_key FROM app_users WHERE user_id = ? AND role = 'COURIER' FOR UPDATE",
      [userId]
    );
    if (!rows.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Akun Kurir tidak ditemukan.' });
    }
    const updates = [];
    const values = [];
    if (name !== undefined) {
      updates.push('display_name = ?', 'name_key = ?');
      values.push(name, auth.normalizeName(name));
    }
    if (accessCode !== undefined) {
      updates.push('access_code_hash = ?');
      values.push(await auth.hashSecret(accessCode));
    }
    if (isActive !== undefined) {
      updates.push('is_active = ?');
      values.push(isActive ? 1 : 0);
    }
    if (updates.length) {
      values.push(userId);
      await connection.query('UPDATE app_users SET ' + updates.join(', ') + ' WHERE user_id = ?', values);
    }
    if (isActive === false || accessCode !== undefined) {
      await connection.query(
        'UPDATE auth_sessions SET revoked_at = UTC_TIMESTAMP() WHERE user_id = ? AND revoked_at IS NULL',
        [userId]
      );
      await connection.query(
        `UPDATE courier_login_requests SET status = 'REJECTED', resolved_at = UTC_TIMESTAMP()
         WHERE courier_user_id = ? AND status = 'PENDING'`,
        [userId]
      );
    }
    const [updated] = await connection.query(
      'SELECT user_id, display_name, is_active FROM app_users WHERE user_id = ?',
      [userId]
    );
    await connection.commit();
    res.json({ status: 'ok', message: isActive === false ? 'Akses dicabut dan sesi Kurir dihentikan.' : 'Akun Kurir berhasil diperbarui.', data: updated[0] });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan perubahan akun Kurir:', rollbackError); }
    }
    if (error.code === 'ER_DUP_ENTRY') {
      return res.status(409).json({ status: 'error', message: 'Nama Kurir tersebut sudah digunakan.' });
    }
    handleError(res, error, 'Gagal memperbarui akun Kurir:');
  } finally {
    if (connection) connection.release();
  }
});

router.post('/courier-requests/:id/decision', auth.requireSession, auth.requireOwner, async (req, res) => {
  const requestId = Number(req.params.id);
  const decision = req.body && req.body.decision;
  if (!Number.isSafeInteger(requestId) || requestId < 1 || !['APPROVED', 'REJECTED'].includes(decision)) {
    return res.status(400).json({ status: 'error', message: 'ID atau keputusan permintaan tidak valid.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [requests] = await connection.query(
      `SELECT r.request_id, r.status, r.expires_at,
              (r.expires_at > UTC_TIMESTAMP()) AS request_valid, u.is_active
       FROM courier_login_requests r JOIN app_users u ON u.user_id = r.courier_user_id
       WHERE r.request_id = ? FOR UPDATE`,
      [requestId]
    );
    if (!requests.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Permintaan login tidak ditemukan.' });
    }
    if (requests[0].status !== 'PENDING' || !requests[0].request_valid) {
      await connection.rollback();
      return res.status(409).json({ status: 'error', message: 'Permintaan tidak lagi menunggu persetujuan atau sudah kedaluwarsa.' });
    }
    if (decision === 'APPROVED' && !requests[0].is_active) {
      await connection.rollback();
      return res.status(409).json({ status: 'error', message: 'Akses Kurir nonaktif dan tidak dapat disetujui.' });
    }
    await connection.query(
      'UPDATE courier_login_requests SET status = ?, resolved_at = UTC_TIMESTAMP() WHERE request_id = ?',
      [decision, requestId]
    );
    await connection.commit();
    res.json({ status: 'ok', message: decision === 'APPROVED' ? 'Akses login Kurir disetujui.' : 'Permintaan login Kurir ditolak.' });
  } catch (error) {
    if (connection) {
      try { await connection.rollback(); } catch (rollbackError) { console.error('Gagal membatalkan keputusan permintaan Kurir:', rollbackError); }
    }
    handleError(res, error, 'Gagal menyimpan keputusan akses Kurir:');
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;

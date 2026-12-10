const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();
const pool = require('./config/db');
const authService = require('./auth/service');

const app = express();
const PORT = process.env.PORT || 3000;
const allowedOrigins = new Set(
  String(process.env.CORS_ORIGIN || 'http://localhost:3000')
    .split(',')
    .map(function (origin) { return origin.trim(); })
    .filter(Boolean)
);

app.use(cors({
  origin: function (origin, callback) {
    callback(null, !origin || allowedOrigins.has(origin));
  },
  credentials: true
}));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

app.use('/api', (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

app.use('/api', (req, res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  const origin = req.get('origin');
  const sameOrigin = origin && origin === req.protocol + '://' + req.get('host');
  if (!origin || (!sameOrigin && !allowedOrigins.has(origin))) {
    return res.status(403).json({ status: 'error', message: 'Asal permintaan tidak diizinkan.' });
  }
  next();
});

app.use('/api/auth', require('./routes/auth'));

app.get('/api/health', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT DATABASE() AS database_name');
    if (!rows[0] || rows[0].database_name !== (process.env.DB_NAME || 'renara_route')) {
      return res.status(503).json({
        status: 'error',
        message: 'Koneksi aktif tetapi database yang digunakan bukan renara_route.',
      });
    }
    res.json({
      status: 'ok',
      message: 'Backend Renara Route aktif dan terhubung ke MySQL',
      db: true,
    });
  } catch (err) {
    console.error('Koneksi database gagal:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal terhubung ke database MySQL renara_route.',
    });
  }
});

app.use('/api', authService.requireSession, authService.authorizeApi);
app.use('/api/routes', require('./routes/routes'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/products', require('./routes/products'));

app.use('/api', (req, res) => {
  res.status(404).json({ status: 'error', message: 'Endpoint API tidak ditemukan.' });
});

app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed' || err.type === 'entity.too.large') {
    console.warn('Request ditolak karena body JSON tidak valid atau terlalu besar.');
  } else {
    console.error('Request gagal diproses:', err);
  }
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  res.status(status).json({
    status: 'error',
    message: status === 400 ? 'Body JSON tidak valid atau terlalu besar.' : 'Terjadi kesalahan server.',
  });
});

async function start() {
  await authService.initializeAuth();
  app.listen(PORT, () => {
    console.log(`Server Renara Route berjalan di http://localhost:${PORT}`);
  });
}

start().catch(async (error) => {
  console.error('Server Renara Route gagal memulai autentikasi:', error);
  try {
    await pool.end();
  } catch (closeError) {
    console.error('Gagal menutup koneksi database:', closeError);
  }
  process.exitCode = 1;
});
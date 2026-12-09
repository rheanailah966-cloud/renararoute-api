const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();
const pool = require('./config/db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors({ origin: process.env.CORS_ORIGIN || 'http://localhost:3000' }));
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));
app.use('/api/routes', require('./routes/routes'));
app.use('/api/customers', require('./routes/customers'));
app.use('/api/orders', require('./routes/orders'));
app.use('/api/products', require('./routes/products'));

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
      message: 'Backend RenaraRoute aktif dan terhubung ke MySQL',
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

app.use('/api', (req, res) => {
  res.status(404).json({ status: 'error', message: 'Endpoint API tidak ditemukan.' });
});

app.use((err, req, res, next) => {
  console.error('Request gagal diproses:', err);
  const status = Number.isInteger(err.status) && err.status >= 400 && err.status < 500 ? err.status : 500;
  res.status(status).json({
    status: 'error',
    message: status === 400 ? 'Body JSON tidak valid atau terlalu besar.' : 'Terjadi kesalahan server.',
  });
});

app.listen(PORT, () => {
  console.log(`Server RenaraRoute berjalan di http://localhost:${PORT}`);
});
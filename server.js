const express = require('express');
const cors = require('cors');
const path = require('path');
require('dotenv').config();
const pool = require('./config/db');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));
const itemsRouter = require('./routes/routes');
app.use('/api/routes', itemsRouter);
// Endpoint cek status server & koneksi database
app.get('/api/health', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT 1 AS connected');
    res.json({
      status: 'ok',
      message: 'Backend RenaraRoute aktif dan terhubung ke MySQL',
      db: rows[0].connected === 1,
    });
  } catch (err) {
    console.error('Database connection error:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal terhubung ke database MySQL',
      error: err.message,
    });
  }
});

app.listen(PORT, () => {
  console.log(`Server RenaraRoute berjalan di http://localhost:${PORT}`);
});
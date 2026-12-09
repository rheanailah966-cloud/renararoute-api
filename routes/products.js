const express = require('express');
const pool = require('../config/db');

const router = express.Router();

router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT product_id, product_name, price FROM products ORDER BY product_name, product_id'
    );
    res.json({ status: 'ok', data: rows });
  } catch (error) {
    console.error('Gagal mengambil produk:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengambil daftar produk.' });
  }
});

module.exports = router;

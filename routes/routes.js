const express = require('express');
const router = express.Router();
const pool = require('../config/db');

// GET semua data zona pengiriman
router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query('SELECT * FROM delivery_zones');
    res.json({
      status: 'ok',
      data: rows,
    });
  } catch (err) {
    console.error('Error GET data:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal mengambil data dari database',
      error: err.message,
    });
  }
});

// GET satu data berdasarkan ID
router.get('/:id', async (req, res) => {
  try {
    const [rows] = await pool.query(
      'SELECT * FROM delivery_zones WHERE zone_id = ?',
      [req.params.id]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Data tidak ditemukan',
      });
    }

    res.json({
      status: 'ok',
      data: rows[0],
    });
  } catch (err) {
    console.error('Error GET detail data:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal mengambil detail data',
      error: err.message,
    });
  }
});

module.exports = router;
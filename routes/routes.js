const express = require('express');
const router = express.Router();
const pool = require('../config/db');

const DISTANCE_CATEGORIES = new Set(['DEKAT', 'SEDANG', 'JAUH']);

function validateZonePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body permintaan harus berupa objek JSON.' };
  }

  const zoneName = typeof body.zone_name === 'string' ? body.zone_name.trim() : '';
  if (!zoneName) {
    return { error: 'Nama zona wajib diisi.' };
  }

  if (!DISTANCE_CATEGORIES.has(body.distance_category)) {
    return { error: 'Kategori jarak harus DEKAT, SEDANG, atau JAUH.' };
  }

  const fee = body.delivery_fee;
  if (
    (typeof fee !== 'number' && (typeof fee !== 'string' || fee.trim() === '')) ||
    !Number.isFinite(Number(fee)) ||
    Number(fee) < 0
  ) {
    return { error: 'Tarif ongkir harus berupa angka nol atau lebih.' };
  }

  if (!Array.isArray(body.boundary)) {
    return { error: 'Boundary harus berupa array koordinat JSON.' };
  }

  return {
    value: {
      zone_name: zoneName,
      distance_category: body.distance_category,
      delivery_fee: Number(fee),
      boundary: JSON.stringify(body.boundary),
    },
  };
}

function parseZoneId(value) {
  if (!/^[1-9]\d*$/.test(value)) {
    return null;
  }

  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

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

// POST zona pengiriman baru
router.post('/', async (req, res) => {
  const validation = validateZonePayload(req.body);
  if (validation.error) {
    return res.status(400).json({
      status: 'error',
      message: validation.error,
    });
  }

  try {
    const [result] = await pool.query(
      `INSERT INTO delivery_zones
        (zone_name, distance_category, delivery_fee, boundary)
       VALUES (?, ?, ?, ?)`,
      [
        validation.value.zone_name,
        validation.value.distance_category,
        validation.value.delivery_fee,
        validation.value.boundary,
      ]
    );
    const [rows] = await pool.query(
      'SELECT * FROM delivery_zones WHERE zone_id = ?',
      [result.insertId]
    );

    res.status(201).json({
      status: 'ok',
      message: 'Zona pengiriman berhasil ditambahkan.',
      data: rows[0],
    });
  } catch (err) {
    console.error('Error POST data:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal menambahkan zona pengiriman',
      error: err.message,
    });
  }
});

// PUT perbarui zona pengiriman
router.put('/:id', async (req, res) => {
  const zoneId = parseZoneId(req.params.id);
  if (zoneId === null) {
    return res.status(400).json({
      status: 'error',
      message: 'ID zona harus berupa bilangan bulat positif.',
    });
  }

  const validation = validateZonePayload(req.body);
  if (validation.error) {
    return res.status(400).json({
      status: 'error',
      message: validation.error,
    });
  }

  try {
    await pool.query(
      `UPDATE delivery_zones
       SET zone_name = ?, distance_category = ?, delivery_fee = ?, boundary = ?
       WHERE zone_id = ?`,
      [
        validation.value.zone_name,
        validation.value.distance_category,
        validation.value.delivery_fee,
        validation.value.boundary,
        zoneId,
      ]
    );
    const [rows] = await pool.query(
      'SELECT * FROM delivery_zones WHERE zone_id = ?',
      [zoneId]
    );

    if (rows.length === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Data tidak ditemukan',
      });
    }

    res.json({
      status: 'ok',
      message: 'Zona pengiriman berhasil diperbarui.',
      data: rows[0],
    });
  } catch (err) {
    console.error('Error PUT data:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal memperbarui zona pengiriman',
      error: err.message,
    });
  }
});

// DELETE zona pengiriman
router.delete('/:id', async (req, res) => {
  const zoneId = parseZoneId(req.params.id);
  if (zoneId === null) {
    return res.status(400).json({
      status: 'error',
      message: 'ID zona harus berupa bilangan bulat positif.',
    });
  }

  try {
    const [result] = await pool.query(
      'DELETE FROM delivery_zones WHERE zone_id = ?',
      [zoneId]
    );

    if (result.affectedRows === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Data tidak ditemukan',
      });
    }

    res.json({
      status: 'ok',
      message: 'Zona pengiriman berhasil dihapus.',
    });
  } catch (err) {
    console.error('Error DELETE data:', err);
    res.status(500).json({
      status: 'error',
      message: 'Gagal menghapus zona pengiriman',
      error: err.message,
    });
  }
});

module.exports = router;
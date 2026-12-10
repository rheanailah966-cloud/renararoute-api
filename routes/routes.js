const express = require('express');
const pool = require('../config/db');
const { parseBoundary } = require('../utils/spatial');

const router = express.Router();
const DISTANCE_CATEGORIES = new Set(['DEKAT', 'SEDANG', 'JAUH']);

function parseZoneId(value) {
  if (!/^[1-9]\d*$/.test(value)) return null;
  const id = Number(value);
  return Number.isSafeInteger(id) ? id : null;
}

function validateZonePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body permintaan harus berupa objek JSON.' };
  }
  const zoneName = typeof body.zone_name === 'string' ? body.zone_name.trim() : '';
  if (!zoneName || zoneName.length > 100) {
    return { error: 'Nama zona wajib diisi dan maksimal 100 karakter.' };
  }
  if (!DISTANCE_CATEGORIES.has(body.distance_category)) {
    return { error: 'Kategori jarak harus DEKAT, SEDANG, atau JAUH.' };
  }
  const fee = body.delivery_fee;
  if (
    (typeof fee !== 'number' && (typeof fee !== 'string' || fee.trim() === '')) ||
    !Number.isFinite(Number(fee)) ||
    Number(fee) < 0 ||
    Number(fee) > 99999999.99
  ) {
    return { error: 'Tarif ongkir harus berada di antara Rp 0 dan Rp 99.999.999,99.' };
  }

  try {
    return {
      value: {
        zone_name: zoneName,
        distance_category: body.distance_category,
        delivery_fee: Math.round(Number(fee) * 100) / 100,
        boundary: Object.prototype.hasOwnProperty.call(body, 'boundary')
          ? parseBoundary(body.boundary)
          : null,
        boundaryProvided: Object.prototype.hasOwnProperty.call(body, 'boundary'),
      },
    };
  } catch (error) {
    return { error: error.message };
  }
}

const selectZones = `SELECT zone_id, zone_name, distance_category, delivery_fee,
  ST_AsGeoJSON(boundary) AS boundary
  FROM delivery_zones`;

router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(selectZones + ' ORDER BY zone_id');
    res.json({ status: 'ok', data: rows });
  } catch (error) {
    console.error('Gagal mengambil zona pengiriman:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengambil data zona pengiriman.' });
  }
});

router.get('/:id', async (req, res) => {
  const zoneId = parseZoneId(req.params.id);
  if (zoneId === null) {
    return res.status(400).json({ status: 'error', message: 'ID zona harus berupa bilangan bulat positif.' });
  }
  try {
    const [rows] = await pool.query(selectZones + ' WHERE zone_id = ?', [zoneId]);
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Zona pengiriman tidak ditemukan.' });
    }
    res.json({ status: 'ok', data: rows[0] });
  } catch (error) {
    console.error('Gagal mengambil detail zona:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengambil detail zona pengiriman.' });
  }
});

router.post('/', async (req, res) => {
  const validation = validateZonePayload(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }

  try {
    const zone = validation.value;
    const [result] = zone.boundary
      ? await pool.query(
        `INSERT INTO delivery_zones
          (zone_name, distance_category, delivery_fee, boundary)
         VALUES (?, ?, ?, ST_GeomFromText(?, 4326, 'axis-order=long-lat'))`,
        [zone.zone_name, zone.distance_category, zone.delivery_fee, zone.boundary]
      )
      : await pool.query(
        `INSERT INTO delivery_zones
          (zone_name, distance_category, delivery_fee, boundary)
         VALUES (?, ?, ?, NULL)`,
        [zone.zone_name, zone.distance_category, zone.delivery_fee]
      );
    const [rows] = await pool.query(selectZones + ' WHERE zone_id = ?', [result.insertId]);
    res.status(201).json({ status: 'ok', message: 'Zona pengiriman berhasil ditambahkan.', data: rows[0] });
  } catch (error) {
    console.error('Gagal menambahkan zona pengiriman:', error);
    res.status(500).json({ status: 'error', message: 'Gagal menambahkan zona pengiriman.' });
  }
});

router.put('/:id', async (req, res) => {
  const zoneId = parseZoneId(req.params.id);
  if (zoneId === null) {
    return res.status(400).json({ status: 'error', message: 'ID zona harus berupa bilangan bulat positif.' });
  }
  const validation = validateZonePayload(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }

  try {
    const zone = validation.value;
    if (!zone.boundaryProvided) {
      await pool.query(
        `UPDATE delivery_zones
         SET zone_name = ?, distance_category = ?, delivery_fee = ?
         WHERE zone_id = ?`,
        [zone.zone_name, zone.distance_category, zone.delivery_fee, zoneId]
      );
    } else if (zone.boundary) {
      await pool.query(
        `UPDATE delivery_zones
         SET zone_name = ?, distance_category = ?, delivery_fee = ?,
             boundary = ST_GeomFromText(?, 4326, 'axis-order=long-lat')
         WHERE zone_id = ?`,
        [zone.zone_name, zone.distance_category, zone.delivery_fee, zone.boundary, zoneId]
      );
    } else {
      await pool.query(
        `UPDATE delivery_zones
         SET zone_name = ?, distance_category = ?, delivery_fee = ?, boundary = NULL
         WHERE zone_id = ?`,
        [zone.zone_name, zone.distance_category, zone.delivery_fee, zoneId]
      );
    }
    const [rows] = await pool.query(selectZones + ' WHERE zone_id = ?', [zoneId]);
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Zona pengiriman tidak ditemukan.' });
    }
    res.json({ status: 'ok', message: 'Zona pengiriman berhasil diperbarui.', data: rows[0] });
  } catch (error) {
    console.error('Gagal memperbarui zona pengiriman:', error);
    res.status(500).json({ status: 'error', message: 'Gagal memperbarui zona pengiriman.' });
  }
});

router.delete('/:id', async (req, res) => {
  const zoneId = parseZoneId(req.params.id);
  if (zoneId === null) {
    return res.status(400).json({ status: 'error', message: 'ID zona harus berupa bilangan bulat positif.' });
  }
  try {
    const [result] = await pool.query('DELETE FROM delivery_zones WHERE zone_id = ?', [zoneId]);
    if (!result.affectedRows) {
      return res.status(404).json({ status: 'error', message: 'Zona pengiriman tidak ditemukan.' });
    }
    res.json({ status: 'ok', message: 'Zona pengiriman berhasil dihapus.' });
  } catch (error) {
    console.error('Gagal menghapus zona pengiriman:', error);
    const referenced = error.code === 'ER_ROW_IS_REFERENCED' || error.code === 'ER_ROW_IS_REFERENCED_2';
    res.status(referenced ? 409 : 500).json({
      status: 'error',
      message: referenced ? 'Zona tidak dapat dihapus karena masih digunakan pelanggan.' : 'Gagal menghapus zona pengiriman.',
    });
  }
});

module.exports = router;

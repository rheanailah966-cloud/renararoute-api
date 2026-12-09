const express = require('express');
const pool = require('../config/db');
const { parseLocation } = require('../utils/spatial');

const router = express.Router();
const CUSTOMER_TYPES = new Set(['REGULAR', 'NEW']);
const selectCustomers = `SELECT c.customer_id, c.full_name, c.phone_number, c.address,
  ST_AsGeoJSON(c.location) AS location, c.distance_km, c.zone_id, c.customer_type,
  dz.zone_name
  FROM customers c
  LEFT JOIN delivery_zones dz ON dz.zone_id = c.zone_id`;

function positiveInteger(value) {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !value.trim())
  ) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function validateCustomer(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body permintaan harus berupa objek JSON.' };
  }
  const fullName = typeof body.full_name === 'string' ? body.full_name.trim() : '';
  const phone = typeof body.phone_number === 'string' ? body.phone_number.trim() : '';
  const address = typeof body.address === 'string' ? body.address.trim() : '';
  const customerType = body.customer_type == null ? 'NEW' : body.customer_type;
  if (!fullName || fullName.length > 150) {
    return { error: 'Nama pelanggan wajib diisi dan maksimal 150 karakter.' };
  }
  if (!phone || phone.length > 32) {
    return { error: 'Nomor telepon wajib diisi dan maksimal 32 karakter.' };
  }
  if (!address || address.length > 1000) {
    return { error: 'Alamat wajib diisi dan maksimal 1000 karakter.' };
  }
  if (!CUSTOMER_TYPES.has(customerType)) {
    return { error: 'Tipe pelanggan harus REGULAR atau NEW.' };
  }

  let zoneId = null;
  if (body.zone_id != null && body.zone_id !== '') {
    zoneId = positiveInteger(body.zone_id);
    if (zoneId === null) return { error: 'ID zona harus berupa bilangan bulat positif.' };
  }
  let distanceKm = null;
  if (body.distance_km != null && body.distance_km !== '') {
    if (typeof body.distance_km !== 'number' && typeof body.distance_km !== 'string') {
      return { error: 'Jarak harus berupa angka nol atau lebih.' };
    }
    distanceKm = Number(body.distance_km);
    if (!Number.isFinite(distanceKm) || distanceKm < 0) {
      return { error: 'Jarak harus berupa angka nol atau lebih.' };
    }
  }

  try {
    const location = parseLocation(body.location);
    if (!location) {
      return { error: 'Lokasi pelanggan wajib diisi dengan longitude dan latitude.' };
    }
    return {
      value: {
        full_name: fullName,
        phone_number: phone,
        address: address,
        location: location,
        distance_km: distanceKm,
        zone_id: zoneId,
        customer_type: customerType,
      },
    };
  } catch (error) {
    return { error: error.message };
  }
}

router.get('/', async (req, res) => {
  try {
    const [rows] = await pool.query(selectCustomers + ' ORDER BY c.customer_id DESC');
    res.json({ status: 'ok', data: rows });
  } catch (error) {
    console.error('Gagal mengambil pelanggan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengambil data pelanggan.' });
  }
});

router.post('/', async (req, res) => {
  const validation = validateCustomer(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }
  const customer = validation.value;

  try {
    if (customer.zone_id !== null) {
      const [zones] = await pool.query('SELECT zone_id FROM delivery_zones WHERE zone_id = ?', [customer.zone_id]);
      if (!zones.length) {
        return res.status(400).json({ status: 'error', message: 'Zona pengiriman yang dipilih tidak ditemukan.' });
      }
    }

    const fields = `(full_name, phone_number, address, location, distance_km, zone_id, customer_type)`;
    const values = [customer.full_name, customer.phone_number, customer.address];
    let locationSql = 'NULL';
    if (customer.location) {
      locationSql = `ST_GeomFromText(?, 4326, 'axis-order=long-lat')`;
      values.push(customer.location);
    }
    values.push(customer.distance_km, customer.zone_id, customer.customer_type);
    const [result] = await pool.query(
      `INSERT INTO customers ${fields}
       VALUES (?, ?, ?, ${locationSql}, ?, ?, ?)`,
      values
    );
    const [rows] = await pool.query(selectCustomers + ' WHERE c.customer_id = ?', [result.insertId]);
    res.status(201).json({ status: 'ok', message: 'Pelanggan berhasil ditambahkan.', data: rows[0] });
  } catch (error) {
    console.error('Gagal menambahkan pelanggan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal menambahkan pelanggan.' });
  }
});

module.exports = router;

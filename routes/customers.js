const express = require('express');
const pool = require('../config/db');
const { parseLocation } = require('../utils/spatial');

const router = express.Router();
const CUSTOMER_TYPES = new Set(['REGULAR', 'NEW']);
const selectCustomers = `SELECT c.customer_id, c.full_name, c.phone_number, c.address,
  ST_AsGeoJSON(c.location) AS location, c.distance_km, c.zone_id, c.customer_type,
  dz.zone_name, dz.delivery_fee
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
  if (!fullName || fullName.length > 100) {
    return { error: 'Nama pelanggan wajib diisi dan maksimal 100 karakter.' };
  }
  if (!phone || phone.length > 15) {
    return { error: 'Nomor telepon wajib diisi dan maksimal 15 karakter.' };
  }
  if (!address || address.length > 255) {
    return { error: 'Alamat wajib diisi dan maksimal 255 karakter.' };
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
    if (!Number.isFinite(distanceKm) || distanceKm < 0 || distanceKm > 9999.99) {
      return { error: 'Jarak harus berada di antara 0 dan 9999,99 km.' };
    }
    distanceKm = Math.round(distanceKm * 100) / 100;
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

async function validateZoneExists(zoneId) {
  if (zoneId === null) return true;
  const [zones] = await pool.query('SELECT zone_id FROM delivery_zones WHERE zone_id = ?', [zoneId]);
  return zones.length > 0;
}

function customerValues(customer) {
  return [
    customer.full_name,
    customer.phone_number,
    customer.address,
    customer.location,
    customer.distance_km,
    customer.zone_id,
    customer.customer_type,
  ];
}

router.post('/', async (req, res) => {
  const validation = validateCustomer(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }
  const customer = validation.value;

  try {
    if (!(await validateZoneExists(customer.zone_id))) {
      return res.status(400).json({ status: 'error', message: 'Zona pengiriman yang dipilih tidak ditemukan.' });
    }

    const [result] = await pool.query(
      `INSERT INTO customers
        (full_name, phone_number, address, location, distance_km, zone_id, customer_type)
       VALUES (?, ?, ?, ST_GeomFromText(?, 4326, 'axis-order=long-lat'), ?, ?, ?)`,
      customerValues(customer)
    );
    const [rows] = await pool.query(selectCustomers + ' WHERE c.customer_id = ?', [result.insertId]);
    res.status(201).json({ status: 'ok', message: 'Pelanggan berhasil ditambahkan.', data: rows[0] });
  } catch (error) {
    console.error('Gagal menambahkan pelanggan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal menambahkan pelanggan.' });
  }
});

router.put('/:id', async (req, res) => {
  const customerId = positiveInteger(req.params.id);
  if (customerId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pelanggan harus berupa bilangan bulat positif.' });
  }
  const validation = validateCustomer(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }

  try {
    if (!(await validateZoneExists(validation.value.zone_id))) {
      return res.status(400).json({ status: 'error', message: 'Zona pengiriman yang dipilih tidak ditemukan.' });
    }
    const [result] = await pool.query(
      `UPDATE customers
       SET full_name = ?, phone_number = ?, address = ?,
           location = ST_GeomFromText(?, 4326, 'axis-order=long-lat'),
           distance_km = ?, zone_id = ?, customer_type = ?
       WHERE customer_id = ?`,
      customerValues(validation.value).concat(customerId)
    );
    const [rows] = await pool.query(selectCustomers + ' WHERE c.customer_id = ?', [customerId]);
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Pelanggan tidak ditemukan.' });
    }
    res.json({
      status: 'ok',
      message: result.affectedRows ? 'Pelanggan berhasil diperbarui.' : 'Data pelanggan tidak berubah.',
      data: rows[0],
    });
  } catch (error) {
    console.error('Gagal memperbarui pelanggan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal memperbarui pelanggan.' });
  }
});

router.delete('/:id', async (req, res) => {
  const customerId = positiveInteger(req.params.id);
  if (customerId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pelanggan harus berupa bilangan bulat positif.' });
  }
  try {
    const [result] = await pool.query('DELETE FROM customers WHERE customer_id = ?', [customerId]);
    if (!result.affectedRows) {
      return res.status(404).json({ status: 'error', message: 'Pelanggan tidak ditemukan.' });
    }
    res.json({ status: 'ok', message: 'Pelanggan berhasil dihapus.' });
  } catch (error) {
    console.error('Gagal menghapus pelanggan:', error);
    const referenced = error.code === 'ER_ROW_IS_REFERENCED' || error.code === 'ER_ROW_IS_REFERENCED_2';
    res.status(referenced ? 409 : 500).json({
      status: 'error',
      message: referenced ? 'Pelanggan tidak dapat dihapus karena memiliki pesanan.' : 'Gagal menghapus pelanggan.',
    });
  }
});

module.exports = router;

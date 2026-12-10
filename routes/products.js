const express = require('express');
const pool = require('../config/db');

const router = express.Router();
const MAX_PRICE = 99999999.99;

function positiveInteger(value) {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !value.trim())
  ) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function validateProduct(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body permintaan harus berupa objek JSON.' };
  }
  const productName = typeof body.product_name === 'string' ? body.product_name.trim() : '';
  if (!productName || productName.length > 100) {
    return { error: 'Nama produk wajib diisi dan maksimal 100 karakter.' };
  }
  if (
    (typeof body.price !== 'number' && typeof body.price !== 'string') ||
    (typeof body.price === 'string' && !body.price.trim())
  ) {
    return { error: 'Harga harus berupa angka nol atau lebih.' };
  }
  const price = Number(body.price);
  if (!Number.isFinite(price) || price < 0 || price > MAX_PRICE) {
    return { error: 'Harga harus berada di antara Rp 0 dan Rp 99.999.999,99.' };
  }
  return { value: { product_name: productName, price: Math.round(price * 100) / 100 } };
}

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

router.post('/', async (req, res) => {
  const validation = validateProduct(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }
  try {
    const [result] = await pool.query(
      'INSERT INTO products (product_name, price) VALUES (?, ?)',
      [validation.value.product_name, validation.value.price]
    );
    const [rows] = await pool.query(
      'SELECT product_id, product_name, price FROM products WHERE product_id = ?',
      [result.insertId]
    );
    res.status(201).json({ status: 'ok', message: 'Produk berhasil ditambahkan.', data: rows[0] });
  } catch (error) {
    console.error('Gagal menambahkan produk:', error);
    res.status(500).json({ status: 'error', message: 'Gagal menambahkan produk.' });
  }
});

router.put('/:id', async (req, res) => {
  const productId = positiveInteger(req.params.id);
  if (productId === null) {
    return res.status(400).json({ status: 'error', message: 'ID produk harus berupa bilangan bulat positif.' });
  }
  const validation = validateProduct(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }
  try {
    await pool.query(
      'UPDATE products SET product_name = ?, price = ? WHERE product_id = ?',
      [validation.value.product_name, validation.value.price, productId]
    );
    const [rows] = await pool.query(
      'SELECT product_id, product_name, price FROM products WHERE product_id = ?',
      [productId]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Produk tidak ditemukan.' });
    }
    res.json({ status: 'ok', message: 'Produk berhasil diperbarui.', data: rows[0] });
  } catch (error) {
    console.error('Gagal memperbarui produk:', error);
    res.status(500).json({ status: 'error', message: 'Gagal memperbarui produk.' });
  }
});

router.delete('/:id', async (req, res) => {
  const productId = positiveInteger(req.params.id);
  if (productId === null) {
    return res.status(400).json({ status: 'error', message: 'ID produk harus berupa bilangan bulat positif.' });
  }
  try {
    const [result] = await pool.query('DELETE FROM products WHERE product_id = ?', [productId]);
    if (!result.affectedRows) {
      return res.status(404).json({ status: 'error', message: 'Produk tidak ditemukan.' });
    }
    res.json({ status: 'ok', message: 'Produk berhasil dihapus.' });
  } catch (error) {
    console.error('Gagal menghapus produk:', error);
    const referenced = error.code === 'ER_ROW_IS_REFERENCED' || error.code === 'ER_ROW_IS_REFERENCED_2';
    res.status(referenced ? 409 : 500).json({
      status: 'error',
      message: referenced ? 'Produk tidak dapat dihapus karena sudah digunakan pada item pesanan.' : 'Gagal menghapus produk.',
    });
  }
});

module.exports = router;

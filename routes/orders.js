const express = require('express');
const pool = require('../config/db');

const router = express.Router();
const ORDER_TYPES = new Set(['DELIVERY', 'PICKUP']);
const DELIVERY_STATUSES = new Set(['PENDING', 'DELIVERED', 'CANCELLED']);
const MAX_AMOUNT_CENTS = 9999999999;

function positiveInteger(value) {
  if (
    (typeof value !== 'number' && typeof value !== 'string') ||
    (typeof value === 'string' && !value.trim())
  ) return null;
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function validateOrder(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { error: 'Body permintaan harus berupa objek JSON.' };
  }
  const customerId = positiveInteger(body.customer_id);
  if (customerId === null) return { error: 'ID pelanggan harus berupa bilangan bulat positif.' };
  if (!ORDER_TYPES.has(body.order_type)) {
    return { error: 'Tipe pesanan harus DELIVERY atau PICKUP.' };
  }
  if (!Array.isArray(body.items) || body.items.length < 1 || body.items.length > 50) {
    return { error: 'Pesanan harus memiliki antara 1 sampai 50 item.' };
  }

  const seen = new Set();
  const items = [];
  for (const item of body.items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      return { error: 'Setiap item pesanan harus berupa objek.' };
    }
    const productId = positiveInteger(item.product_id);
    if (typeof item.quantity !== 'number' && typeof item.quantity !== 'string') {
      return { error: 'ID produk dan kuantitas item tidak valid.' };
    }
    const quantity = Number(item.quantity);
    if (productId === null || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 10000) {
      return { error: 'ID produk dan kuantitas item tidak valid.' };
    }
    if (seen.has(productId)) return { error: 'Produk yang sama tidak boleh muncul lebih dari sekali dalam item.' };
    seen.add(productId);
    items.push({ product_id: productId, quantity: quantity });
  }
  return { value: { customer_id: customerId, order_type: body.order_type, items: items } };
}

async function loadOrder(connection, orderId) {
  const [orders] = await connection.query(
    `SELECT o.order_id, o.customer_id, o.order_date, o.order_type,
            o.total_amount, o.delivery_status, c.full_name AS customer_name,
            c.address AS customer_address, ST_AsGeoJSON(c.location) AS customer_location,
            c.zone_id, dz.zone_name, dz.delivery_fee AS zone_delivery_fee,
            COALESCE(op.payment_status, 'UNPAID') AS payment_status,
            op.confirmed_at AS payment_confirmed_at
     FROM orders o
     LEFT JOIN customers c ON c.customer_id = o.customer_id
     LEFT JOIN delivery_zones dz ON dz.zone_id = c.zone_id
     LEFT JOIN order_payments op ON op.order_id = o.order_id
     WHERE o.order_id = ?`,
    [orderId]
  );
  if (!orders.length) return null;
  const [items] = await connection.query(
    `SELECT oi.item_id, oi.order_id, oi.product_id, p.product_name,
            oi.quantity, oi.subtotal
     FROM order_items oi
     LEFT JOIN products p ON p.product_id = oi.product_id
     WHERE oi.order_id = ?
     ORDER BY oi.item_id`,
    [orderId]
  );
  orders[0].items = items;
  return orders[0];
}

async function loadOrderList(connection) {
  const [orders] = await connection.query(
    `SELECT o.order_id, o.customer_id, o.order_date, o.order_type,
            o.total_amount, o.delivery_status, c.full_name AS customer_name,
            c.address AS customer_address, ST_AsGeoJSON(c.location) AS customer_location,
            c.zone_id, dz.zone_name, dz.delivery_fee AS zone_delivery_fee,
            COALESCE(op.payment_status, 'UNPAID') AS payment_status,
            op.confirmed_at AS payment_confirmed_at
     FROM orders o
     LEFT JOIN customers c ON c.customer_id = o.customer_id
     LEFT JOIN delivery_zones dz ON dz.zone_id = c.zone_id
     LEFT JOIN order_payments op ON op.order_id = o.order_id
     ORDER BY o.order_date DESC, o.order_id DESC`
  );
  if (!orders.length) return orders;

  const orderIds = orders.map(function (order) { return order.order_id; });
  const [items] = await connection.query(
    `SELECT oi.item_id, oi.order_id, oi.product_id, p.product_name,
            oi.quantity, oi.subtotal
     FROM order_items oi
     LEFT JOIN products p ON p.product_id = oi.product_id
     WHERE oi.order_id IN (?)
     ORDER BY oi.item_id`,
    [orderIds]
  );
  const itemsByOrder = new Map(orders.map(function (order) { return [String(order.order_id), []]; }));
  items.forEach(function (item) {
    const orderItems = itemsByOrder.get(String(item.order_id));
    if (orderItems) orderItems.push(item);
  });
  orders.forEach(function (order) { order.items = itemsByOrder.get(String(order.order_id)); });
  return orders;
}

async function priceItems(connection, order, customer) {
  let deliveryFeeCents = 0;
  if (order.order_type === 'DELIVERY') {
    if (customer.zone_id == null) {
      return { error: 'Pelanggan belum memiliki zona pengiriman.' };
    }
    const [zones] = await connection.query(
      'SELECT delivery_fee FROM delivery_zones WHERE zone_id = ?',
      [customer.zone_id]
    );
    if (!zones.length) return { error: 'Zona pengiriman pelanggan tidak ditemukan.' };
    deliveryFeeCents = Math.round(Number(zones[0].delivery_fee) * 100);
  }

  const productIds = order.items.map(function (item) { return item.product_id; });
  const [products] = await connection.query(
    'SELECT product_id, price FROM products WHERE product_id IN (?) FOR UPDATE',
    [productIds]
  );
  const productsById = new Map(products.map(function (product) {
    return [Number(product.product_id), Math.round(Number(product.price) * 100)];
  }));
  if (productsById.size !== order.items.length || order.items.some(function (item) {
    return !productsById.has(item.product_id);
  })) {
    return { error: 'Satu atau lebih produk tidak ditemukan.' };
  }

  const items = order.items.map(function (item) {
    return {
      product_id: item.product_id,
      quantity: item.quantity,
      subtotal_cents: productsById.get(item.product_id) * item.quantity,
    };
  });
  const totalCents = items.reduce(function (sum, item) { return sum + item.subtotal_cents; }, deliveryFeeCents);
  if (
    !Number.isSafeInteger(totalCents) ||
    totalCents < 0 ||
    totalCents > MAX_AMOUNT_CENTS ||
    items.some(function (item) { return item.subtotal_cents > MAX_AMOUNT_CENTS; })
  ) {
    return { error: 'Total pesanan melebihi batas nilai yang dapat disimpan.' };
  }
  return {
    items: items.map(function (item) {
      return {
        product_id: item.product_id,
        quantity: item.quantity,
        subtotal: (item.subtotal_cents / 100).toFixed(2),
      };
    }),
    total_amount: (totalCents / 100).toFixed(2),
  };
}

async function insertItems(connection, orderId, items) {
  for (const item of items) {
    await connection.query(
      'INSERT INTO order_items (order_id, product_id, quantity, subtotal) VALUES (?, ?, ?, ?)',
      [orderId, item.product_id, item.quantity, item.subtotal]
    );
  }
}

function validFilterDay(value) {
  return typeof value === 'string' && /^(0|1|2|3|4|5|6)$/.test(value);
}

function validFilterMonth(value) {
  return typeof value === 'string' && /^([1-9]|1[0-2])$/.test(value);
}

function validFilterYear(value) {
  return typeof value === 'string' && /^\d{4}$/.test(value);
}

function deliveryFilters(req) {
  const day = typeof req.query.day === 'string' ? req.query.day.trim() : '';
  const month = typeof req.query.month === 'string' ? req.query.month.trim() : '';
  const year = typeof req.query.year === 'string' ? req.query.year.trim() : '';
  if (day && !validFilterDay(day)) throw new Error('Hari filter harus berisi nomor hari dari 0 sampai 6.');
  if (month && !validFilterMonth(month)) throw new Error('Bulan filter harus berisi nomor bulan dari 1 sampai 12.');
  if (year && !validFilterYear(year)) throw new Error('Tahun filter harus memakai format YYYY.');
  return { day: day, month: month, year: year };
}

function appendDeliveryFilters(query, parameters, filters) {
  if (filters.day) {
    query += ' AND WEEKDAY(o.order_date) = ?';
    parameters.push(Number(filters.day));
  }
  if (filters.month) {
    query += ' AND MONTH(o.order_date) = ?';
    parameters.push(Number(filters.month));
  }
  if (filters.year) {
    query += ' AND YEAR(o.order_date) = ?';
    parameters.push(Number(filters.year));
  }
  return query;
}

router.get('/delivery-summary', async (req, res) => {
  try {
    const filters = deliveryFilters(req);
    const parameters = [];
    let monthlyQuery =
      `SELECT DATE_FORMAT(o.order_date, '%Y-%m') AS month,
              COUNT(*) AS transaction_count,
              SUM(o.total_amount) AS total_sales
       FROM orders o
       WHERE o.order_type = 'DELIVERY'
         AND o.delivery_status = 'DELIVERED'`;
    monthlyQuery = appendDeliveryFilters(monthlyQuery, parameters, filters);
    monthlyQuery += ' GROUP BY DATE_FORMAT(o.order_date, "%Y-%m") ORDER BY month DESC';
    const [monthly] = await pool.query(monthlyQuery, parameters);

    const totalsParameters = [];
    let totalsQuery =
      `SELECT COUNT(*) AS transaction_count,
              COALESCE(SUM(o.total_amount), 0) AS total_sales
       FROM orders o
       WHERE o.order_type = 'DELIVERY'
         AND o.delivery_status = 'DELIVERED'`;
    totalsQuery = appendDeliveryFilters(totalsQuery, totalsParameters, filters);
    const [totals] = await pool.query(totalsQuery, totalsParameters);
    res.json({
      status: 'ok',
      data: {
        monthly: monthly,
        transaction_count: totals[0] ? totals[0].transaction_count : 0,
        total_sales: totals[0] ? totals[0].total_sales : 0
      }
    });
  } catch (error) {
    console.error('Gagal mengambil rekap penjualan delivery:', error);
    const validation = String(error.message || '').includes('filter');
    res.status(validation ? 400 : 500).json({
      status: 'error',
      message: validation ? error.message : 'Gagal mengambil rekap penjualan delivery.'
    });
  }
});

router.get('/delivery-years', async (req, res) => {
  try {
    const [rows] = await pool.query(
      `SELECT DISTINCT YEAR(o.order_date) AS year
       FROM orders o
       WHERE o.order_type = 'DELIVERY' AND o.order_date IS NOT NULL
       ORDER BY year DESC`
    );
    res.json({ status: 'ok', data: rows });
  } catch (error) {
    console.error('Gagal mengambil tahun transaksi delivery:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengambil pilihan tahun transaksi.' });
  }
});

router.get('/delivery-trend', async (req, res) => {
  try {
    const filters = deliveryFilters(req);
    const mode = req.query.mode === 'month' ? 'month' : 'date';
    const parameters = [];
    let query;
    if (mode === 'month') {
      query =
        `SELECT DATE_FORMAT(o.order_date, '%Y-%m') AS period,
                COUNT(*) AS transaction_count,
                SUM(o.total_amount) AS total_sales
         FROM orders o
         WHERE o.order_type = 'DELIVERY'
           AND o.delivery_status = 'DELIVERED'`;
      query = appendDeliveryFilters(query, parameters, filters);
      query += ' GROUP BY DATE_FORMAT(o.order_date, "%Y-%m") ORDER BY period ASC';
    } else {
      query =
        `SELECT DATE_FORMAT(o.order_date, '%Y-%m-%d') AS period,
                COUNT(*) AS transaction_count,
                SUM(o.total_amount) AS total_sales
         FROM orders o
         WHERE o.order_type = 'DELIVERY'
           AND o.delivery_status = 'DELIVERED'`;
      query = appendDeliveryFilters(query, parameters, filters);
      query += ' GROUP BY DATE_FORMAT(o.order_date, "%Y-%m-%d") ORDER BY period ASC';
    }
    const [rows] = await pool.query(query, parameters);
    res.json({ status: 'ok', data: { mode: mode, points: rows } });
  } catch (error) {
    console.error('Gagal mengambil tren penjualan delivery:', error);
    const validation = String(error.message || '').includes('filter');
    res.status(validation ? 400 : 500).json({
      status: 'error',
      message: validation ? error.message : 'Gagal mengambil tren penjualan delivery.'
    });
  }
});

router.get('/delivery-history', async (req, res) => {
  try {
    const filters = deliveryFilters(req);
    let query =
      `SELECT o.order_id, o.order_date, o.total_amount, o.delivery_status,
              c.full_name AS customer_name, c.address AS customer_address,
              ST_AsGeoJSON(c.location) AS customer_location,
              COALESCE(op.payment_status, 'UNPAID') AS payment_status
       FROM orders o
       LEFT JOIN customers c ON c.customer_id = o.customer_id
       LEFT JOIN order_payments op ON op.order_id = o.order_id
       WHERE o.order_type = 'DELIVERY'`;
    const parameters = [];
    query = appendDeliveryFilters(query, parameters, filters);
    query += ' ORDER BY o.order_date DESC, o.order_id DESC';
    const [orders] = await pool.query(query, parameters);
    if (!orders.length) {
      return res.json({ status: 'ok', data: [] });
    }
    const orderIds = orders.map(function (order) { return order.order_id; });
    const [items] = await pool.query(
      `SELECT oi.order_id, oi.quantity, oi.subtotal, p.product_name
       FROM order_items oi
       LEFT JOIN products p ON p.product_id = oi.product_id
       WHERE oi.order_id IN (?)`,
      [orderIds]
    );
    const grouped = new Map();
    items.forEach(function (item) {
      const key = String(item.order_id);
      if (!grouped.has(key)) grouped.set(key, []);
      grouped.get(key).push(item);
    });
    orders.forEach(function (order) {
      order.items = grouped.get(String(order.order_id)) || [];
    });
    res.json({ status: 'ok', data: orders });
  } catch (error) {
    console.error('Gagal mengambil riwayat transaksi delivery:', error);
    const validation = String(error.message || '').includes('filter');
    res.status(validation ? 400 : 500).json({
      status: 'error',
      message: validation ? error.message : 'Gagal mengambil riwayat transaksi delivery.'
    });
  }
});

router.get('/', async (req, res) => {
  try {
    const orders = await loadOrderList(pool);
    res.json({ status: 'ok', data: orders });
  } catch (error) {
    console.error('Gagal mengambil pesanan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengambil data pesanan.' });
  }
});

router.post('/', async (req, res) => {
  const validation = validateOrder(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }

  let connection;
  try {
    const order = validation.value;
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [customers] = await connection.query(
      'SELECT customer_id, zone_id FROM customers WHERE customer_id = ? FOR UPDATE',
      [order.customer_id]
    );
    if (!customers.length) {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: 'Pelanggan yang dipilih tidak ditemukan.' });
    }

    const priced = await priceItems(connection, order, customers[0]);
    if (priced.error) {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: priced.error });
    }
    const [result] = await connection.query(
      `INSERT INTO orders
        (customer_id, order_date, order_type, total_amount, delivery_status)
       VALUES (?, CURRENT_DATE, ?, ?, 'PENDING')`,
      [order.customer_id, order.order_type, priced.total_amount]
    );
    await insertItems(connection, result.insertId, priced.items);
    await connection.query('INSERT INTO order_payments (order_id) VALUES (?)', [result.insertId]);
    const createdOrder = await loadOrder(connection, result.insertId);
    await connection.commit();
    res.status(201).json({ status: 'ok', message: 'Pesanan berhasil dibuat.', data: createdOrder });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Gagal membatalkan transaksi pesanan:', rollbackError);
      }
    }
    console.error('Gagal membuat pesanan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal membuat pesanan.' });
  } finally {
    if (connection) connection.release();
  }
});

router.put('/:id', async (req, res) => {
  const orderId = positiveInteger(req.params.id);
  if (orderId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pesanan harus berupa bilangan bulat positif.' });
  }
  const validation = validateOrder(req.body);
  if (validation.error) {
    return res.status(400).json({ status: 'error', message: validation.error });
  }

  let connection;
  try {
    const order = validation.value;
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [currentOrders] = await connection.query(
      'SELECT order_id, delivery_status FROM orders WHERE order_id = ? FOR UPDATE',
      [orderId]
    );
    if (!currentOrders.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Pesanan tidak ditemukan.' });
    }
    const [payments] = await connection.query(
      'SELECT payment_status FROM order_payments WHERE order_id = ? FOR UPDATE',
      [orderId]
    );
    if (
      currentOrders[0].delivery_status !== 'PENDING' ||
      (payments[0] && payments[0].payment_status === 'PAID')
    ) {
      await connection.rollback();
      return res.status(409).json({ status: 'error', message: 'Hanya pesanan pending yang belum dibayar dapat diedit.' });
    }
    const [customers] = await connection.query(
      'SELECT customer_id, zone_id FROM customers WHERE customer_id = ? FOR UPDATE',
      [order.customer_id]
    );
    if (!customers.length) {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: 'Pelanggan yang dipilih tidak ditemukan.' });
    }
    const priced = await priceItems(connection, order, customers[0]);
    if (priced.error) {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: priced.error });
    }

    await connection.query(
      'UPDATE orders SET customer_id = ?, order_type = ?, total_amount = ? WHERE order_id = ?',
      [order.customer_id, order.order_type, priced.total_amount, orderId]
    );
    await connection.query('DELETE FROM order_items WHERE order_id = ?', [orderId]);
    await insertItems(connection, orderId, priced.items);
    const updatedOrder = await loadOrder(connection, orderId);
    await connection.commit();
    res.json({ status: 'ok', message: 'Pesanan berhasil diperbarui.', data: updatedOrder });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Gagal membatalkan perubahan pesanan:', rollbackError);
      }
    }
    console.error('Gagal memperbarui pesanan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal memperbarui pesanan.' });
  } finally {
    if (connection) connection.release();
  }
});

router.delete('/:id', async (req, res) => {
  const orderId = positiveInteger(req.params.id);
  if (orderId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pesanan harus berupa bilangan bulat positif.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [orders] = await connection.query('SELECT order_id FROM orders WHERE order_id = ? FOR UPDATE', [orderId]);
    if (!orders.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Pesanan tidak ditemukan.' });
    }
    await connection.query('DELETE FROM order_items WHERE order_id = ?', [orderId]);
    await connection.query('DELETE FROM order_payments WHERE order_id = ?', [orderId]);
    await connection.query('DELETE FROM orders WHERE order_id = ?', [orderId]);
    await connection.commit();
    res.json({ status: 'ok', message: 'Pesanan berhasil dihapus.' });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Gagal membatalkan penghapusan pesanan:', rollbackError);
      }
    }
    console.error('Gagal menghapus pesanan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal menghapus pesanan.' });
  } finally {
    if (connection) connection.release();
  }
});

router.patch('/:id/status', async (req, res) => {
  const orderId = positiveInteger(req.params.id);
  const status = req.body && req.body.delivery_status;
  if (orderId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pesanan harus berupa bilangan bulat positif.' });
  }
  if (!DELIVERY_STATUSES.has(status)) {
    return res.status(400).json({ status: 'error', message: 'Status harus PENDING, DELIVERED, atau CANCELLED.' });
  }
  const role = req.auth && req.auth.role;
  if (role === 'CASHIER' && !['PENDING', 'DELIVERED'].includes(status)) {
    return res.status(403).json({ status: 'error', message: 'Kasir hanya dapat mengubah status menjadi Packing atau Terkirim.' });
  }
  if (role === 'COURIER' && !['DELIVERED', 'CANCELLED'].includes(status)) {
    return res.status(403).json({ status: 'error', message: 'Kurir hanya dapat mengonfirmasi Terima atau Batal.' });
  }
  if (role === 'OWNER' && !['PENDING', 'DELIVERED'].includes(status)) {
    return res.status(403).json({ status: 'error', message: 'Owner hanya dapat mengatur status Packing atau Terkirim.' });
  }
  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [orders] = await connection.query(
      'SELECT delivery_status FROM orders WHERE order_id = ? FOR UPDATE',
      [orderId]
    );
    if (!orders.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Pesanan tidak ditemukan.' });
    }
    const currentStatus = orders[0].delivery_status;
    const role = req.auth && req.auth.role;
    if ((role === 'CASHIER' || role === 'OWNER') && currentStatus === 'CANCELLED') {
      await connection.rollback();
      return res.status(409).json({ status: 'error', message: 'Pesanan yang dibatalkan tidak dapat dikemas atau ditandai terkirim kembali.' });
    }
    if (role === 'COURIER' && currentStatus !== status && currentStatus !== 'PENDING') {
      await connection.rollback();
      return res.status(409).json({ status: 'error', message: 'Status pesanan ini sudah final dan tidak dapat diubah kembali.' });
    }
    if (currentStatus !== status) {
      await connection.query('UPDATE orders SET delivery_status = ? WHERE order_id = ?', [status, orderId]);
    }
    const order = await loadOrder(connection, orderId);
    await connection.commit();
    res.json({ status: 'ok', message: 'Status pesanan berhasil diperbarui.', data: order });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Gagal membatalkan perubahan status pesanan:', rollbackError);
      }
    }
    console.error('Gagal memperbarui status pesanan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal memperbarui status pesanan.' });
  } finally {
    if (connection) connection.release();
  }
});

router.patch('/:id/payment', async (req, res) => {
  const orderId = positiveInteger(req.params.id);
  if (orderId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pesanan harus berupa bilangan bulat positif.' });
  }
  if (!req.body || req.body.payment_status !== 'PAID') {
    return res.status(400).json({ status: 'error', message: 'Konfirmasi pembayaran harus menggunakan status PAID.' });
  }

  let connection;
  try {
    connection = await pool.getConnection();
    await connection.beginTransaction();
    const [orders] = await connection.query(
      'SELECT order_id, delivery_status FROM orders WHERE order_id = ? FOR UPDATE',
      [orderId]
    );
    if (!orders.length) {
      await connection.rollback();
      return res.status(404).json({ status: 'error', message: 'Pesanan tidak ditemukan.' });
    }
    if (orders[0].delivery_status === 'CANCELLED') {
      await connection.rollback();
      return res.status(409).json({ status: 'error', message: 'Pembayaran tidak dapat dikonfirmasi untuk pesanan yang dibatalkan.' });
    }
    await connection.query(
      `INSERT INTO order_payments (order_id, payment_status, confirmed_at)
       VALUES (?, 'PAID', CURRENT_TIMESTAMP)
       ON DUPLICATE KEY UPDATE
         confirmed_at = COALESCE(confirmed_at, CURRENT_TIMESTAMP),
         payment_status = 'PAID'`,
      [orderId]
    );
    const order = await loadOrder(connection, orderId);
    await connection.commit();
    res.json({ status: 'ok', message: 'Pembayaran berhasil dikonfirmasi.', data: order });
  } catch (error) {
    if (connection) {
      try {
        await connection.rollback();
      } catch (rollbackError) {
        console.error('Gagal membatalkan konfirmasi pembayaran:', rollbackError);
      }
    }
    console.error('Gagal mengonfirmasi pembayaran:', error);
    res.status(500).json({ status: 'error', message: 'Gagal mengonfirmasi pembayaran.' });
  } finally {
    if (connection) connection.release();
  }
});

module.exports = router;

const express = require('express');
const pool = require('../config/db');

const router = express.Router();
const ORDER_TYPES = new Set(['DELIVERY', 'PICKUP']);
const DELIVERY_STATUSES = new Set(['PENDING', 'DELIVERED', 'CANCELLED']);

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

async function getOrder(connection, orderId) {
  const [orders] = await connection.query(
    `SELECT o.order_id, o.customer_id, o.order_date, o.order_type,
            o.total_amount, o.delivery_status, c.full_name AS customer_name
     FROM orders o
     LEFT JOIN customers c ON c.customer_id = o.customer_id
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

router.get('/', async (req, res) => {
  try {
    const [orders] = await pool.query(
      `SELECT o.order_id, o.customer_id, o.order_date, o.order_type,
              o.total_amount, o.delivery_status, c.full_name AS customer_name
       FROM orders o
       LEFT JOIN customers c ON c.customer_id = o.customer_id
       ORDER BY o.order_date DESC, o.order_id DESC`
    );
    if (orders.length) {
      const orderIds = orders.map(function (order) { return order.order_id; });
      const [items] = await pool.query(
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
    } else {
      orders.forEach(function (order) { order.items = []; });
    }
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

    let deliveryFee = 0;
    if (order.order_type === 'DELIVERY' && customers[0].zone_id != null) {
      const [zones] = await connection.query(
        'SELECT delivery_fee FROM delivery_zones WHERE zone_id = ?',
        [customers[0].zone_id]
      );
      if (!zones.length) {
        await connection.rollback();
        return res.status(400).json({ status: 'error', message: 'Zona pengiriman pelanggan tidak ditemukan.' });
      }
      deliveryFee = Number(zones[0].delivery_fee);
    } else if (order.order_type === 'DELIVERY') {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: 'Pelanggan belum memiliki zona pengiriman.' });
    }

    const productIds = order.items.map(function (item) { return item.product_id; });
    const [products] = await connection.query(
      'SELECT product_id, price FROM products WHERE product_id IN (?) FOR UPDATE',
      [productIds]
    );
    const productsById = new Map(products.map(function (product) {
      return [Number(product.product_id), Number(product.price)];
    }));
    if (productsById.size !== order.items.length || order.items.some(function (item) {
      return !productsById.has(item.product_id);
    })) {
      await connection.rollback();
      return res.status(400).json({ status: 'error', message: 'Satu atau lebih produk tidak ditemukan.' });
    }

    const roundMoney = function (amount) { return Math.round((amount + Number.EPSILON) * 100) / 100; };
    const items = order.items.map(function (item) {
      return {
        product_id: item.product_id,
        quantity: item.quantity,
        subtotal: roundMoney(productsById.get(item.product_id) * item.quantity),
      };
    });
    const total = roundMoney(items.reduce(function (sum, item) { return sum + item.subtotal; }, deliveryFee));
    const [result] = await connection.query(
      `INSERT INTO orders
        (customer_id, order_date, order_type, total_amount, delivery_status)
       VALUES (?, CURRENT_TIMESTAMP, ?, ?, 'PENDING')`,
      [order.customer_id, order.order_type, total]
    );
    for (const item of items) {
      await connection.query(
        'INSERT INTO order_items (order_id, product_id, quantity, subtotal) VALUES (?, ?, ?, ?)',
        [result.insertId, item.product_id, item.quantity, item.subtotal]
      );
    }
    const createdOrder = await getOrder(connection, result.insertId);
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

router.patch('/:id/status', async (req, res) => {
  const orderId = positiveInteger(req.params.id);
  const status = req.body && req.body.delivery_status;
  if (orderId === null) {
    return res.status(400).json({ status: 'error', message: 'ID pesanan harus berupa bilangan bulat positif.' });
  }
  if (!DELIVERY_STATUSES.has(status)) {
    return res.status(400).json({ status: 'error', message: 'Status harus PENDING, DELIVERED, atau CANCELLED.' });
  }
  try {
    const [result] = await pool.query(
      'UPDATE orders SET delivery_status = ? WHERE order_id = ?',
      [status, orderId]
    );
    if (!result.affectedRows) {
      const [rows] = await pool.query('SELECT order_id FROM orders WHERE order_id = ?', [orderId]);
      if (!rows.length) {
        return res.status(404).json({ status: 'error', message: 'Pesanan tidak ditemukan.' });
      }
    }
    const order = await getOrder(pool, orderId);
    res.json({ status: 'ok', message: 'Status pesanan berhasil diperbarui.', data: order });
  } catch (error) {
    console.error('Gagal memperbarui status pesanan:', error);
    res.status(500).json({ status: 'error', message: 'Gagal memperbarui status pesanan.' });
  }
});

module.exports = router;

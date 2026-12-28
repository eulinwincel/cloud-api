require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { Pool } = require('pg');
const cron = require('node-cron');
const fetch = require('node-fetch');

const app = express();
app.use(cors());
app.use(express.json());

const pool = new Pool({ connectionString: process.env.DATABASE_URL });
const CLOUD_URL = (process.env.CLOUD_URL || '').replace(/\/+$/, '');

if (!CLOUD_URL) {
  console.error('CLOUD_URL is missing from .env. Sync will fail.');
}

// GET all products with categories and inventory
app.get('/api/products', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT p.id, p.name, p.category_id, p.price, p.description, p.image_url,
             c.name AS category, COALESCE(i.quantity, 0) AS quantity
      FROM products p
      LEFT JOIN categories c ON p.category_id = c.id
      LEFT JOIN inventory i ON p.id = i.product_id
      ORDER BY p.id
    `);
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST local POS checkout
app.post('/api/checkout', async (req, res) => {
  const { cart, totalAmount } = req.body;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const orderRes = await client.query(
      'INSERT INTO orders (total_amount, order_type) VALUES ($1, $2) RETURNING id',
      [totalAmount, 'pos']
    );
    for (const item of cart) {
      await client.query(
        'INSERT INTO order_items (order_id, product_id, quantity, price_at_time) VALUES ($1, $2, $3, $4)',
        [orderRes.rows[0].id, item.id, item.cartQuantity, item.price]
      );
      await client.query(
        'UPDATE inventory SET quantity = quantity - $1 WHERE product_id = $2',
        [item.cartQuantity, item.id]
      );
    }
    await client.query('COMMIT');
    res.json({ success: true });
  } catch (err) {
    await client.query('ROLLBACK');
    res.status(500).json({ error: err.message });
  } finally {
    client.release();
  }
});

// Debug endpoint: confirms which DB and which columns the API sees
app.get('/api/debug/db', async (req, res) => {
  try {
    const info = await pool.query(`
      SELECT current_database() AS database, current_user AS user, inet_server_port() AS port
    `);
    const cols = await pool.query(`
      SELECT column_name FROM information_schema.columns
      WHERE table_name = 'orders' ORDER BY ordinal_position
    `);
    res.json({
      connection: info.rows[0],
      orders_columns: cols.rows.map((r) => r.column_name),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// SYNC UP: local to cloud (every 30 seconds)
cron.schedule('*/30 * * * * *', async () => {
  try {
    const unsynced = await pool.query('SELECT * FROM orders WHERE is_synced = FALSE');
    for (const order of unsynced.rows) {
      const items = await pool.query('SELECT * FROM order_items WHERE order_id = $1', [order.id]);
      const response = await fetch(`${CLOUD_URL}/api/sync-sales`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          local_order_id: `POS-${order.id}`,
          total_amount: order.total_amount,
          items: items.rows,
        }),
      });
      const data = await response.json();
      if (data.success) {
        await pool.query('UPDATE orders SET is_synced = TRUE WHERE id = $1', [order.id]);
        await pool.query('INSERT INTO sync_log (event_type, details) VALUES ($1, $2)', ['SYNC_UP', `Order #${order.id} synced to cloud`]);
        console.log('Synced Order #' + order.id + ' UP to cloud.');
      }
    }
  } catch (err) {
    console.log('Sync Up Error:', err.message);
  }
});

// SYNC DOWN: cloud to local (every 60 seconds)
cron.schedule('* * * * *', async () => {
  try {
    const pending = await pool.query('SELECT COUNT(*) FROM orders WHERE is_synced = FALSE');
    if (parseInt(pending.rows[0].count) > 0) {
      return console.log('Sync Down paused: Local sales pending.');
    }

    const categories = await (await fetch(`${CLOUD_URL}/api/categories`)).json();
    for (const c of categories) {
      await pool.query('INSERT INTO categories (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name', [c.id, c.name]);
    }
    const response = await fetch(`${CLOUD_URL}/api/sync-inventory`);
    const cloudProducts = await response.json();

    for (const p of cloudProducts) {
      await pool.query(
        `INSERT INTO products (id, name, category_id, price, description, image_url)
         VALUES ($1, $2, $3, $4, $5, $6)
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           category_id = EXCLUDED.category_id,
           price = EXCLUDED.price,
           description = EXCLUDED.description,
           image_url = EXCLUDED.image_url`,
        [p.id, p.name, p.category_id, p.price, p.description, p.image_url]
      );
      await pool.query(
        `INSERT INTO inventory (product_id, quantity)
         VALUES ($1, $2)
         ON CONFLICT (product_id) DO UPDATE SET quantity = EXCLUDED.quantity`,
        [p.id, p.quantity]
      );
    }

    await pool.query(`SELECT setval('products_id_seq', GREATEST(COALESCE((SELECT MAX(id) FROM products), 1), 1))`);
    await pool.query(`SELECT setval('inventory_id_seq', GREATEST(COALESCE((SELECT MAX(id) FROM inventory), 1), 1))`);

    await pool.query('DELETE FROM products WHERE NOT (id = ANY($1::int[]))', [cloudProducts.map((p) => p.id)]);
    await pool.query('INSERT INTO sync_log (event_type, details) VALUES ($1, $2)', ['SYNC_DOWN', `${cloudProducts.length} products updated from cloud`]);
    console.log('Sync Inventory DOWN from cloud. (' + cloudProducts.length + ' products)');
  } catch (err) {
    console.log('Sync Down Error:', err.message);
  }
});

app.get('/api/sync-log', async (req, res) => {
  try {
    const r = await pool.query('SELECT * FROM sync_log ORDER BY created_at DESC, id DESC LIMIT 50');
    res.json(r.rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

const PORT = process.env.PORT || 3005;
app.listen(PORT, () => console.log('ThreadSync Local API running on port ' + PORT));

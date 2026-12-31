import { Router } from 'express';
import { logAudit } from '../audit.js';
import { requireJeweller } from '../auth.js';
import { pool, query, queryResult } from '../db.js';
import { cacheDel, cacheDelPrefix, cacheGet, cacheSet } from '../redis.js';

export const customersRouter = Router();
customersRouter.use(requireJeweller);

function normalizeOptionalPhone(raw) {
  const digits = String(raw || '').replace(/\D/g, '');
  if (!digits) return '';
  if (digits.length < 10) return null;
  return digits.slice(-10);
}

customersRouter.get('/', async (req, res) => {
  try {
    const cacheKey = `kitaab:cust:${req.jeweller.sub}`;
    const cached = await cacheGet(cacheKey);
    if (cached) {
      return res.json({ status: 'success', customers: cached, cached: true });
    }
    const rows = await query(
      'SELECT id, name, phone, created_at FROM kitaab.customers WHERE jeweller_id = ? ORDER BY name ASC',
      [req.jeweller.sub]
    );
    await cacheSet(cacheKey, rows, 60);
    return res.json({ status: 'success', customers: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to list customers' });
  }
});

customersRouter.post('/', async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const phone = normalizeOptionalPhone(req.body.phone);
    if (phone === null) {
      return res.status(400).json({ status: 'error', message: 'Enter a valid 10-digit mobile number or leave blank' });
    }
    const clientId = req.body.client_id ? String(req.body.client_id).trim().slice(0, 64) : null;
    if (!name) {
      return res.status(400).json({ status: 'error', message: 'Name required' });
    }
    if (clientId) {
      const existing = await query(
        'SELECT id, name, phone, created_at FROM kitaab.customers WHERE jeweller_id = ? AND client_id = ? LIMIT 1',
        [req.jeweller.sub, clientId]
      );
      if (existing.length) {
        return res.status(200).json({ status: 'success', customer: existing[0] });
      }
    }
    const result = await queryResult(
      'INSERT INTO kitaab.customers (jeweller_id, name, phone, client_id) VALUES (?, ?, ?, ?) RETURNING id, name, phone, created_at',
      [req.jeweller.sub, name, phone, clientId]
    );
    await cacheDel(`kitaab:cust:${req.jeweller.sub}`);
    await cacheDel(`kitaab:tx:${req.jeweller.sub}:bootstrap`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'CUSTOMER_CREATE',
      entityType: 'customer',
      entityId: result.rows[0].id,
      details: { name: result.rows[0].name },
    });
    return res.status(201).json({ status: 'success', customer: result.rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to add customer' });
  }
});

customersRouter.put('/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const name = String(req.body.name || '').trim();
    const hasPhone = Object.prototype.hasOwnProperty.call(req.body, 'phone');
    const phone = hasPhone ? normalizeOptionalPhone(req.body.phone) : undefined;
    if (phone === null) {
      return res.status(400).json({ status: 'error', message: 'Enter a valid 10-digit mobile number or leave blank' });
    }
    if (!Number.isInteger(id) || id < 1 || !name) {
      return res.status(400).json({ status: 'error', message: 'Valid id and name required' });
    }
    const rows = hasPhone
      ? await query(
          `UPDATE kitaab.customers SET name = ?, phone = ?
           WHERE id = ? AND jeweller_id = ?
           RETURNING id, name, phone, created_at`,
          [name, phone, id, req.jeweller.sub]
        )
      : await query(
          `UPDATE kitaab.customers SET name = ?
           WHERE id = ? AND jeweller_id = ?
           RETURNING id, name, phone, created_at`,
          [name, id, req.jeweller.sub]
        );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Customer not found' });
    }
    await cacheDel(`kitaab:cust:${req.jeweller.sub}`);
    await cacheDel(`kitaab:tx:${req.jeweller.sub}:bootstrap`);
    await cacheDelPrefix(`kitaab:tx:${req.jeweller.sub}:`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'CUSTOMER_UPDATE',
      entityType: 'customer',
      entityId: id,
      details: { name },
    });
    return res.json({ status: 'success', customer: rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to update customer' });
  }
});

customersRouter.delete('/:id', async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    const jewellerId = req.jeweller.sub;
    await client.query('BEGIN');
    const owned = await client.query(
      'SELECT id FROM kitaab.customers WHERE id = $1 AND jeweller_id = $2 LIMIT 1',
      [id, jewellerId]
    );
    if (!owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Not found' });
    }
    await client.query(
      'DELETE FROM kitaab.transactions WHERE customer_id = $1 AND jeweller_id = $2',
      [id, jewellerId]
    );
    await client.query(
      'DELETE FROM kitaab.customers WHERE id = $1 AND jeweller_id = $2',
      [id, jewellerId]
    );
    await client.query('COMMIT');
    await cacheDel(`kitaab:cust:${jewellerId}`);
    await cacheDelPrefix(`kitaab:tx:${jewellerId}:`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: jewellerId,
      actorName: req.jeweller.name,
      action: 'CUSTOMER_DELETE',
      entityType: 'customer',
      entityId: id,
    });
    return res.json({ status: 'success' });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Delete failed' });
  } finally {
    client.release();
  }
});

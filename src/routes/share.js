import crypto from 'crypto';
import { Router } from 'express';
import { requireJeweller } from '../auth.js';
import { onStatementShared } from '../behavioralTriggers.js';
import { query } from '../db.js';

export const shareRouter = Router();

function computeCategorySummary(list) {
  const sum = (items) =>
    items.reduce(
      (acc, t) => ({
        fine: acc.fine + Number(t.fine || 0),
        weight: acc.weight + Number(t.weight || 0),
        amount: acc.amount + Number(t.amount || 0),
      }),
      { fine: 0, weight: 0, amount: 0 }
    );
  const jamaList = list.filter((t) => t.type === 'jama');
  const udharList = list.filter((t) => t.type === 'udhar');
  const j = sum(jamaList);
  const u = sum(udharList);
  return {
    count: list.length,
    jama: j,
    udhar: u,
    net: {
      fine: j.fine - u.fine,
      weight: j.weight - u.weight,
      amount: j.amount - u.amount,
    },
  };
}

// Authenticated: generate or reuse a shareable deep link for a customer ledger or single entry
shareRouter.post('/share', requireJeweller, async (req, res) => {
  try {
    const jewellerId = req.jeweller.sub;
    const customerId = Number(req.body?.customer_id);
    const transactionId = req.body?.transaction_id ? Number(req.body.transaction_id) : null;

    if (!Number.isInteger(customerId) || customerId < 1) {
      return res.status(400).json({ status: 'error', message: 'Valid customer_id required' });
    }

    const cust = await query(
      'SELECT id, name FROM kitaab.customers WHERE id = ? AND jeweller_id = ? LIMIT 1',
      [customerId, jewellerId]
    );
    if (!cust.length) {
      return res.status(404).json({ status: 'error', message: 'Customer not found' });
    }

    let scope = 'ledger';
    if (transactionId !== null) {
      if (!Number.isInteger(transactionId) || transactionId < 1) {
        return res.status(400).json({ status: 'error', message: 'Valid transaction_id required' });
      }
      const tx = await query(
        'SELECT id FROM kitaab.transactions WHERE id = ? AND customer_id = ? AND jeweller_id = ? LIMIT 1',
        [transactionId, customerId, jewellerId]
      );
      if (!tx.length) {
        return res.status(404).json({ status: 'error', message: 'Transaction not found' });
      }
      scope = 'entry';
    }

    const existing = transactionId
      ? await query(
          `SELECT token, scope FROM kitaab.shared_links
           WHERE jeweller_id = ? AND customer_id = ? AND transaction_id = ? LIMIT 1`,
          [jewellerId, customerId, transactionId]
        )
      : await query(
          `SELECT token, scope FROM kitaab.shared_links
           WHERE jeweller_id = ? AND customer_id = ? AND transaction_id IS NULL LIMIT 1`,
          [jewellerId, customerId]
        );

    let token = existing[0]?.token;
    if (!token) {
      token = crypto.randomBytes(18).toString('base64url');
      await query(
        `INSERT INTO kitaab.shared_links (token, jeweller_id, customer_id, transaction_id, scope)
         VALUES (?, ?, ?, ?, ?)`,
        [token, jewellerId, customerId, transactionId, scope]
      );
    }

    onStatementShared(jewellerId).catch(() => {});
    return res.json({
      status: 'success',
      token,
      scope,
      url: `https://jeweller-ledger.shop/s/${token}`,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to create share link' });
  }
});

// Public (no login required): fetch sanitized read-only ledger or entry view
shareRouter.get('/public/share/:token', async (req, res) => {
  try {
    const token = String(req.params.token || '').trim();
    if (!token || token.length > 64) {
      return res.status(400).json({ status: 'error', message: 'Invalid share link' });
    }

    const links = await query(
      `SELECT s.id, s.token, s.jeweller_id, s.customer_id, s.transaction_id, s.scope, s.created_at,
              j.name AS jeweller_name,
              c.name AS customer_name
       FROM kitaab.shared_links s
       JOIN kitaab.jewellers j ON j.id = s.jeweller_id
       JOIN kitaab.customers c ON c.id = s.customer_id
       WHERE s.token = ?
       LIMIT 1`,
      [token]
    );

    if (!links.length) {
      return res.status(404).json({ status: 'error', message: 'Share link not found or expired' });
    }

    const link = links[0];
    await query('UPDATE kitaab.shared_links SET view_count = view_count + 1 WHERE id = ?', [link.id]);

    const txs = link.transaction_id
      ? await query(
          `SELECT id, type, category, date, fine::float8 AS fine, weight::float8 AS weight,
                  amount::float8 AS amount, remark, created_at
           FROM kitaab.transactions
           WHERE id = ? AND jeweller_id = ?
           LIMIT 1`,
          [link.transaction_id, link.jeweller_id]
        )
      : await query(
          `SELECT id, type, category, date, fine::float8 AS fine, weight::float8 AS weight,
                  amount::float8 AS amount, remark, created_at
           FROM kitaab.transactions
           WHERE customer_id = ? AND jeweller_id = ?
           ORDER BY date DESC, id DESC`,
          [link.customer_id, link.jeweller_id]
        );

    const goldTxs = txs.filter((t) => String(t.category).toLowerCase() === 'gold');
    const silverTxs = txs.filter((t) => String(t.category).toLowerCase() === 'silver');

    return res.json({
      status: 'success',
      scope: link.scope,
      jeweller_name: link.jeweller_name,
      customer_name: link.customer_name,
      gold: computeCategorySummary(goldTxs),
      silver: computeCategorySummary(silverTxs),
      entries: txs,
      generated_at: new Date().toISOString(),
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load shared ledger' });
  }
});

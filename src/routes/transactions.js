import { Router } from 'express';
import multer from 'multer';
import { logAudit } from '../audit.js';
import { requireJeweller } from '../auth.js';
import { pool, query, queryResult } from '../db.js';
import { createJob, updateJob } from '../jobs.js';
import { onTransactionCreated } from '../behavioralTriggers.js';
import { parseStatementPdf } from '../pdfImport.js';
import { cacheDel, cacheDelPrefix, cacheGet, cacheSet } from '../redis.js';
import { importLimiter } from '../security.js';

export const transactionsRouter = Router();
transactionsRouter.use(requireJeweller);

const uploadPdf = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024, files: 1 },
});

function handlePdfUpload(req, res, next) {
  uploadPdf.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({ status: 'error', message: 'PDF file is too large (max 20 MB).' });
    }
    return res.status(400).json({ status: 'error', message: err.message || 'Invalid PDF upload.' });
  });
}

async function assertCustomer(jewellerId, customerId) {
  const rows = await query(
    'SELECT id, name FROM kitaab.customers WHERE id = ? AND jeweller_id = ? LIMIT 1',
    [customerId, jewellerId]
  );
  return rows[0] || null;
}

function sumNet(rows) {
  const jama = rows.filter((r) => r.type === 'jama');
  const udhar = rows.filter((r) => r.type === 'udhar');
  const sum = (list, field) => list.reduce((a, b) => a + Number(b[field] || 0), 0);
  return {
    fine: sum(jama, 'fine') - sum(udhar, 'fine'),
    weight: sum(jama, 'weight') - sum(udhar, 'weight'),
    amount: sum(jama, 'amount') - sum(udhar, 'amount'),
  };
}

transactionsRouter.get('/bootstrap', async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const cacheKey = `kitaab:tx:${jid}:bootstrap`;
    let payload = await cacheGet(cacheKey);
    if (!payload) {
      const [customers, transactions, notifRows] = await Promise.all([
        query(
          'SELECT id, name, phone, created_at FROM kitaab.customers WHERE jeweller_id = ? ORDER BY name ASC',
          [jid]
        ),
        query(
          `SELECT t.*, c.name AS customer_name
           FROM kitaab.transactions t
           LEFT JOIN kitaab.customers c ON c.id = t.customer_id
           WHERE t.jeweller_id = ?
           ORDER BY t.date DESC, t.id DESC`,
          [jid]
        ),
        query(
          'SELECT COUNT(*)::int AS unread FROM kitaab.notifications WHERE (jeweller_id = ? OR jeweller_id IS NULL) AND is_read = false',
          [jid]
        ).catch(() => [{ unread: 0 }]),
      ]);
      const etag = `"kb-${jid}-${customers.length}-${transactions.length}-${transactions[0]?.id || 0}"`;
      payload = {
        status: 'success',
        customers,
        transactions,
        net: sumNet(transactions),
        unread_notifications: notifRows[0]?.unread || 0,
        synced_at: new Date().toISOString(),
        etag,
      };
      await cacheSet(cacheKey, payload, 90);
    }
    if (payload.etag && req.headers['if-none-match'] === payload.etag) {
      return res.status(304).end();
    }
    if (payload.etag) res.setHeader('ETag', payload.etag);
    return res.json(payload);
  } catch (e) {
    console.error('Bootstrap error:', e);
    return res.status(500).json({ status: 'error', message: 'Failed to load bootstrap data' });
  }
});

transactionsRouter.get('/khatabook', async (req, res) => {
  try {
    const category = req.query.category ? String(req.query.category).trim().toLowerCase() : null;
    const type = req.query.type ? String(req.query.type).trim().toLowerCase() : null;
    const customerId = req.query.customer_id ? Number(req.query.customer_id) : null;
    const from = req.query.from ? String(req.query.from).slice(0, 10) : null;
    const to = req.query.to ? String(req.query.to).slice(0, 10) : null;
    const q = req.query.q ? String(req.query.q).trim().toLowerCase().slice(0, 100) : null;
    const minAmt = req.query.min_amount !== undefined && req.query.min_amount !== '' ? Number(req.query.min_amount) : null;
    const maxAmt = req.query.max_amount !== undefined && req.query.max_amount !== '' ? Number(req.query.max_amount) : null;
    const sort = String(req.query.sort || 'date_desc');

    const cacheKey = `kitaab:tx:${req.jeweller.sub}:kb:${category || ''}:${type || ''}:${customerId || ''}:${from || ''}:${to || ''}:${q || ''}:${minAmt ?? ''}:${maxAmt ?? ''}:${sort}`;
    const cached = await cacheGet(cacheKey);
    if (cached) {
      return res.json({ ...cached, cached: true });
    }
    let sql = `
      SELECT t.*, c.name AS customer_name
      FROM kitaab.transactions t
      LEFT JOIN kitaab.customers c ON c.id = t.customer_id
      WHERE t.jeweller_id = ?`;
    const params = [req.jeweller.sub];
    if (category && ['gold', 'silver', 'cash'].includes(category)) {
      sql += ' AND t.category = ?';
      params.push(category);
    }
    if (type && ['jama', 'udhar'].includes(type)) {
      sql += ' AND t.type = ?';
      params.push(type);
    }
    if (customerId && Number.isInteger(customerId) && customerId > 0) {
      sql += ' AND t.customer_id = ?';
      params.push(customerId);
    }
    if (from) {
      sql += ' AND t.date::date >= ?::date';
      params.push(from);
    }
    if (to) {
      sql += ' AND t.date::date <= ?::date';
      params.push(to);
    }
    if (q) {
      sql += " AND (LOWER(COALESCE(c.name, '')) LIKE ? OR LOWER(COALESCE(t.remark, '')) LIKE ?)";
      params.push(`%${q}%`, `%${q}%`);
    }
    if (minAmt !== null && Number.isFinite(minAmt)) {
      sql += ' AND t.amount >= ?';
      params.push(minAmt);
    }
    if (maxAmt !== null && Number.isFinite(maxAmt)) {
      sql += ' AND t.amount <= ?';
      params.push(maxAmt);
    }
    const orderSql =
      sort === 'date_asc'
        ? 'ORDER BY t.date ASC, t.id ASC'
        : sort === 'amount_desc'
          ? 'ORDER BY t.amount DESC, t.date DESC'
          : sort === 'amount_asc'
            ? 'ORDER BY t.amount ASC, t.date DESC'
            : 'ORDER BY t.date DESC, t.id DESC';
    sql += ` ${orderSql}`;
    const rows = await query(sql, params);
    const payload = {
      status: 'success',
      transactions: rows,
      net: sumNet(rows),
      count: rows.length,
    };
    await cacheSet(cacheKey, payload, 60);
    return res.json(payload);
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load khatabook' });
  }
});

transactionsRouter.post('/', async (req, res) => {
  try {
    const customerId = Number(req.body.customer_id);
    const type = String(req.body.type || '');
    const category = String(req.body.category || '');
    const date = String(req.body.date || '');
    const fine = Number(req.body.fine || 0);
    const weight = Number(req.body.weight || 0);
    const amount = Number(req.body.amount || 0);
    const remark = String(req.body.remark || '').trim().slice(0, 240);
    const clientId = req.body.client_id ? String(req.body.client_id).trim().slice(0, 64) : null;

    if (!customerId || !['jama', 'udhar'].includes(type) || !['gold', 'silver', 'cash'].includes(category) || !date) {
      return res.status(400).json({ status: 'error', message: 'Invalid transaction fields' });
    }
    const customer = await assertCustomer(req.jeweller.sub, customerId);
    if (!customer) {
      return res.status(404).json({ status: 'error', message: 'Customer not found' });
    }
    if (clientId) {
      const existing = await query(
        'SELECT * FROM kitaab.transactions WHERE jeweller_id = ? AND client_id = ? LIMIT 1',
        [req.jeweller.sub, clientId]
      );
      if (existing.length) {
        return res.status(200).json({ status: 'success', transaction: existing[0] });
      }
    }

    const result = await queryResult(
      `INSERT INTO kitaab.transactions
       (jeweller_id, customer_id, type, category, date, fine, weight, amount, remark, client_id)
       VALUES (?,?,?,?,?,?,?,?,?,?) RETURNING *`,
      [req.jeweller.sub, customerId, type, category, date, fine, weight, amount, remark, clientId]
    );
    await cacheDelPrefix(`kitaab:tx:${req.jeweller.sub}:`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'TX_CREATE',
      entityType: 'transaction',
      entityId: result.rows[0].id,
      details: { customer_id: customerId, type, category, amount, fine, weight, remark },
    });
    onTransactionCreated({
      jewellerId: req.jeweller.sub,
      customerId,
      transaction: result.rows[0],
    }).catch(() => {});
    return res.status(201).json({ status: 'success', transaction: result.rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save transaction' });
  }
});

transactionsRouter.get('/', async (req, res) => {
  try {
    const customerId = Number(req.query.customer_id);
    const category = req.query.category ? String(req.query.category) : null;
    const type = req.query.type ? String(req.query.type) : null;
    const from = req.query.from || null;
    const to = req.query.to || null;
    if (!customerId) {
      return res.status(400).json({ status: 'error', message: 'customer_id required' });
    }
    const customer = await assertCustomer(req.jeweller.sub, customerId);
    if (!customer) {
      return res.status(404).json({ status: 'error', message: 'Customer not found' });
    }

    let sql =
      'SELECT * FROM kitaab.transactions WHERE jeweller_id = ? AND customer_id = ?';
    const params = [req.jeweller.sub, customerId];
    if (category) {
      sql += ' AND category = ?';
      params.push(category);
    }
    if (type) {
      sql += ' AND type = ?';
      params.push(type);
    }
    if (from) {
      sql += ' AND date::date >= ?::date';
      params.push(String(from).slice(0, 10));
    }
    if (to) {
      sql += ' AND date::date <= ?::date';
      params.push(String(to).slice(0, 10));
    }
    sql += ' ORDER BY date ASC, id ASC';
    const rows = await query(sql, params);

    return res.json({
      status: 'success',
      customer_name: customer.name,
      transactions: rows,
      jama: rows.filter((r) => r.type === 'jama'),
      udhar: rows.filter((r) => r.type === 'udhar'),
      net: sumNet(rows),
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load ledger' });
  }
});

transactionsRouter.put('/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const type = String(req.body.type || '');
    const category = String(req.body.category || '');
    const date = String(req.body.date || '');
    const fine = Number(req.body.fine || 0);
    const weight = Number(req.body.weight || 0);
    const amount = Number(req.body.amount || 0);
    const remark = req.body.remark !== undefined ? String(req.body.remark || '').trim().slice(0, 240) : null;

    if (
      !id ||
      !['jama', 'udhar'].includes(type) ||
      !['gold', 'silver', 'cash'].includes(category) ||
      !date
    ) {
      return res.status(400).json({ status: 'error', message: 'Invalid transaction fields' });
    }

    const rows = await query(
      `UPDATE kitaab.transactions
       SET type = ?, category = ?, date = ?, fine = ?, weight = ?, amount = ?,
           remark = COALESCE(?, remark)
       WHERE id = ? AND jeweller_id = ?
       RETURNING *`,
      [type, category, date, fine, weight, amount, remark, id, req.jeweller.sub]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Not found' });
    }
    await cacheDelPrefix(`kitaab:tx:${req.jeweller.sub}:`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'TX_UPDATE',
      entityType: 'transaction',
      entityId: id,
      details: { type, category, amount, fine, weight, remark },
    });
    return res.json({ status: 'success', transaction: rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to update transaction' });
  }
});

transactionsRouter.delete('/:id', async (req, res) => {
  try {
    const id = Number(req.params.id);
    const rows = await query(
      'DELETE FROM kitaab.transactions WHERE id = ? AND jeweller_id = ? RETURNING id',
      [id, req.jeweller.sub]
    );
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Not found' });
    }
    await cacheDelPrefix(`kitaab:tx:${req.jeweller.sub}:`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: req.jeweller.sub,
      actorName: req.jeweller.name,
      action: 'TX_DELETE',
      entityType: 'transaction',
      entityId: id,
    });
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Delete failed' });
  }
});

transactionsRouter.post(
  '/import-pdf/preview',
  importLimiter,
  handlePdfUpload,
  async (req, res) => {
    try {
      if (!req.file?.buffer) {
        return res.status(400).json({ status: 'error', message: 'PDF file is required' });
      }
      const existing = await query(
        'SELECT id, name FROM kitaab.customers WHERE jeweller_id = ?',
        [req.jeweller.sub]
      );
      const result = await parseStatementPdf(req.file.buffer, existing);
      if (!result.entries.length) {
        return res.status(400).json({
          status: 'error',
          message: 'No valid statement rows found in this PDF. Ensure it has Date, Name, Details, Debit(-), and Credit(+).',
        });
      }
      // Mark duplicates against existing transactions in DB
      const existingTx = await query(
        `SELECT t.date::text AS date, LOWER(c.name) AS cname, t.type, t.amount, COALESCE(t.remark, '') AS remark
         FROM kitaab.transactions t
         JOIN kitaab.customers c ON c.id = t.customer_id
         WHERE t.jeweller_id = ?`,
        [req.jeweller.sub]
      );
      const seen = new Set(
        existingTx.map((x) => `${String(x.date).slice(0, 10)}|${x.cname}|${x.type}|${Number(x.amount)}|${x.remark}`)
      );
      let dupCount = 0;
      const entries = result.entries.map((e) => {
        const key = `${e.date}|${e.customer_name.toLowerCase()}|${e.type}|${Number(e.amount)}|${e.remark}`;
        const isDup = seen.has(key);
        if (isDup) dupCount++;
        return { ...e, is_duplicate: isDup };
      });
      return res.json({
        status: 'success',
        entries,
        summary: { ...result.summary, duplicate_count: dupCount },
      });
    } catch (e) {
      console.error('PDF preview error:', e.message);
      return res.status(400).json({ status: 'error', message: e.message || 'Failed to parse PDF' });
    }
  }
);

async function runPdfImportBatch(req, jewellerId, jewellerName, entries, jobId = null) {
  const client = await pool.connect();
  try {
    if (jobId) await updateJob(jobId, { status: 'processing', progress: 15, message: 'Matching customers…' });
    await client.query('BEGIN');
    const custRows = await client.query(
      'SELECT id, name FROM kitaab.customers WHERE jeweller_id = $1',
      [jewellerId]
    );
    const custMap = new Map(custRows.rows.map((c) => [c.name.trim().toLowerCase(), c.id]));

    const total = entries.length;
    // 1. Normalize and deduplicate incoming rows in memory
    const normalized = [];
    const missingNames = new Map();
    for (let i = 0; i < total; i++) {
      const raw = entries[i];
      const custName = String(raw.customer_name || '').trim().slice(0, 120);
      const type = raw.type === 'jama' ? 'jama' : 'udhar';
      const category = raw.category === 'silver' ? 'silver' : 'gold';
      const date = String(raw.date || '').slice(0, 10);
      const fine = Number(raw.fine || 0);
      const weight = Number(raw.weight || 0);
      const amount = Number(raw.amount || 0);
      const remark = String(raw.remark || '').trim().slice(0, 240);
      if (!custName || !date || (fine <= 0 && weight <= 0 && amount <= 0)) continue;
      const lower = custName.toLowerCase();
      if (!custMap.has(lower) && !missingNames.has(lower)) {
        missingNames.set(lower, custName);
      }
      normalized.push({ custName, lower, type, category, date, fine, weight, amount, remark });
    }

    // 2. Bulk-create any missing customers in a single SQL query
    let createdCustomers = 0;
    if (missingNames.size > 0) {
      if (jobId) await updateJob(jobId, { progress: 30, message: `Creating ${missingNames.size} customer(s)…` });
      const newNames = [...missingNames.values()];
      const insCust = await client.query(
        `INSERT INTO kitaab.customers (jeweller_id, name)
         SELECT $1, u.name FROM UNNEST($2::text[]) AS u(name)
         RETURNING id, name`,
        [jewellerId, newNames]
      );
      for (const c of insCust.rows) {
        custMap.set(c.name.trim().toLowerCase(), c.id);
      }
      createdCustomers = insCust.rows.length;
    }

    // 3. Single-query deduplication check against existing DB rows
    if (jobId) await updateJob(jobId, { progress: 50, message: 'Checking duplicates…' });
    const existingRes = await client.query(
      `SELECT customer_id, date::text AS date, type, amount, COALESCE(remark, '') AS remark
       FROM kitaab.transactions
       WHERE jeweller_id = $1`,
      [jewellerId]
    );
    const seenKeys = new Set(
      existingRes.rows.map(
        (r) => `${r.customer_id}|${String(r.date).slice(0, 10)}|${r.type}|${Number(r.amount)}|${r.remark}`
      )
    );

    const toInsert = [];
    let skippedDuplicates = 0;
    for (const row of normalized) {
      const customerId = custMap.get(row.lower);
      if (!customerId) continue;
      const key = `${customerId}|${row.date}|${row.type}|${row.amount}|${row.remark}`;
      if (seenKeys.has(key)) {
        skippedDuplicates++;
      } else {
        seenKeys.add(key);
        toInsert.push({ ...row, customerId });
      }
    }

    // 4. Bulk-insert in chunks of 200 using UNNEST
    let imported = 0;
    const CHUNK = 200;
    for (let start = 0; start < toInsert.length; start += CHUNK) {
      const slice = toInsert.slice(start, start + CHUNK);
      await client.query(
        `INSERT INTO kitaab.transactions
           (jeweller_id, customer_id, type, category, date, fine, weight, amount, remark)
         SELECT $1, u.cid, u.tp, u.cat, u.dt::date, u.fn, u.wt, u.amt, u.rmk
         FROM UNNEST($2::bigint[], $3::text[], $4::text[], $5::text[], $6::numeric[], $7::numeric[], $8::numeric[], $9::text[])
           AS u(cid, tp, cat, dt, fn, wt, amt, rmk)`,
        [
          jewellerId,
          slice.map((r) => r.customerId),
          slice.map((r) => r.type),
          slice.map((r) => r.category),
          slice.map((r) => r.date),
          slice.map((r) => r.fine),
          slice.map((r) => r.weight),
          slice.map((r) => r.amount),
          slice.map((r) => r.remark),
        ]
      );
      imported += slice.length;
      if (jobId) {
        const pct = Math.min(95, 55 + Math.round(((start + slice.length) / Math.max(1, toInsert.length)) * 40));
        await updateJob(jobId, { progress: pct, message: `Imported ${imported} of ${toInsert.length} rows…` });
      }
    }

    await client.query('COMMIT');
    await cacheDel(`kitaab:cust:${jewellerId}`);
    await cacheDelPrefix(`kitaab:tx:${jewellerId}:`);
    await logAudit(req, {
      actorType: 'jeweller',
      actorId: jewellerId,
      actorName: jewellerName,
      action: 'PDF_IMPORT',
      entityType: 'transaction',
      details: { imported, skipped_duplicates: skippedDuplicates, created_customers: createdCustomers },
    });
    await query(
      `INSERT INTO kitaab.notifications (jeweller_id, title, body, kind)
       VALUES (?, ?, ?, 'import')`,
      [
        jewellerId,
        'PDF Import Complete',
        `Imported ${imported} entries (${skippedDuplicates} duplicate(s) skipped, ${createdCustomers} new customer(s)).`,
      ]
    );
    const result = { imported, skipped_duplicates: skippedDuplicates, created_customers: createdCustomers };
    if (jobId) {
      await updateJob(jobId, {
        status: 'completed',
        progress: 100,
        message: 'Import finished!',
        result,
      });
    }
    return result;
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    if (jobId) {
      await updateJob(jobId, { status: 'failed', error: e.message || 'Import failed', message: 'Import failed' });
    }
    throw e;
  } finally {
    client.release();
  }
}

transactionsRouter.post('/import-pdf/confirm', importLimiter, async (req, res) => {
  const entries = Array.isArray(req.body.entries) ? req.body.entries : [];
  if (!entries.length || entries.length > 1000) {
    return res.status(400).json({ status: 'error', message: 'Provide between 1 and 1000 entries to import' });
  }
  const jewellerId = req.jeweller.sub;
  const jewellerName = req.jeweller.name;

  if (req.body.async === true) {
    const job = await createJob(jewellerId, 'pdf_import', `Queued ${entries.length} entries…`);
    setImmediate(() => {
      runPdfImportBatch(req, jewellerId, jewellerName, entries, job.id).catch((err) =>
        console.error('Async PDF import error:', err.message)
      );
    });
    return res.status(202).json({ status: 'accepted', job_id: job.id, job });
  }

  try {
    const result = await runPdfImportBatch(req, jewellerId, jewellerName, entries, null);
    return res.status(201).json({ status: 'success', ...result });
  } catch (e) {
    console.error('PDF confirm error:', e);
    return res.status(500).json({ status: 'error', message: 'Failed to import entries' });
  }
});

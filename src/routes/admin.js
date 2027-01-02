import { Router } from 'express';
import { logAudit } from '../audit.js';
import {
  hashPasscode,
  requireAdmin,
  signAdminToken,
  verifyPasscode,
} from '../auth.js';
import { config } from '../config.js';
import { getDualDbHealth, pool, query, queryResult, setActiveDbRole } from '../db.js';
import { getMirrorStatus, runPrimaryToFallbackSync } from '../dbMirror.js';
import { reportAdminIncident } from '../adminAlerts.js';
import { DRIP_STEPS, runOnboardingDripSweep } from '../onboardingDrip.js';
import { getVapidPublicKey, sendWebPushToJeweller } from '../webPush.js';
import { cacheDel, cacheDelPrefix, redisPing } from '../redis.js';

export const adminRouter = Router();

adminRouter.post('/login', async (req, res) => {
  try {
    const username = String(req.body.username || '').trim();
    const password = String(req.body.password || '');
    if (!username || !password) {
      return res.status(400).json({ status: 'error', message: 'Username and password required' });
    }
    const rows = await query(
      'SELECT id, username, password_hash FROM kitaab.admins WHERE username = ? LIMIT 1',
      [username]
    );
    if (!rows.length || !(await verifyPasscode(password, rows[0].password_hash))) {
      await logAudit(req, {
        actorType: 'admin',
        actorId: null,
        actorName: username,
        action: 'ADMIN_LOGIN_FAILED',
        entityType: 'admin',
        details: { username },
      });
      return res.status(401).json({ status: 'error', message: 'Invalid username or password' });
    }
    const token = signAdminToken(rows[0]);
    await logAudit(req, {
      actorType: 'admin',
      actorId: rows[0].id,
      actorName: rows[0].username,
      action: 'ADMIN_LOGIN_SUCCESS',
      entityType: 'admin',
      entityId: rows[0].id,
    });
    return res.json({
      status: 'success',
      token,
      admin: { id: rows[0].id, username: rows[0].username },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Login failed' });
  }
});

adminRouter.get('/overview', requireAdmin, async (_req, res) => {
  try {
    const [jewellers] = await query('SELECT COUNT(*)::int AS c FROM kitaab.jewellers');
    const [customers] = await query('SELECT COUNT(*)::int AS c FROM kitaab.customers');
    const [transactions] = await query('SELECT COUNT(*)::int AS c FROM kitaab.transactions');
    const byCustomers = await query(
      `SELECT j.id, j.name,
              (SELECT COUNT(*)::int FROM kitaab.customers c WHERE c.jeweller_id = j.id) AS customer_count
       FROM kitaab.jewellers j
       ORDER BY customer_count DESC, j.name ASC
       LIMIT 5`
    );
    const byTransactions = await query(
      `SELECT j.id, j.name,
              (SELECT COUNT(*)::int FROM kitaab.transactions t WHERE t.jeweller_id = j.id) AS transaction_count
       FROM kitaab.jewellers j
       ORDER BY transaction_count DESC, j.name ASC
       LIMIT 5`
    );
    const recent = await query(
      `SELECT j.id, j.name, j.created_at,
              (SELECT COUNT(*)::int FROM kitaab.customers c WHERE c.jeweller_id = j.id) AS customer_count,
              (SELECT COUNT(*)::int FROM kitaab.transactions t WHERE t.jeweller_id = j.id) AS transaction_count,
              (SELECT MAX(t.date) FROM kitaab.transactions t WHERE t.jeweller_id = j.id) AS last_txn_date
       FROM kitaab.jewellers j
       ORDER BY j.created_at DESC
       LIMIT 20`
    );
    return res.json({
      status: 'success',
      totals: {
        jewellers: jewellers.c,
        customers: customers.c,
        transactions: transactions.c,
      },
      charts: {
        overall: {
          labels: ['Jewellers', 'Customers', 'Transactions'],
          data: [jewellers.c, customers.c, transactions.c],
        },
        top_customers: {
          labels: byCustomers.map((r) => r.name),
          data: byCustomers.map((r) => r.customer_count),
        },
        top_transactions: {
          labels: byTransactions.map((r) => r.name),
          data: byTransactions.map((r) => r.transaction_count),
        },
      },
      recent_jewellers: recent,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load overview' });
  }
});

adminRouter.get('/jewellers', requireAdmin, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim().toLowerCase();
    const from = req.query.from || null;
    const to = req.query.to || null;
    const format = String(req.query.format || '').toLowerCase();
    let sql = `
      SELECT j.id, j.name, j.phone, j.entity_type, j.track_metals, j.created_at,
             (SELECT COUNT(*)::int FROM kitaab.customers c WHERE c.jeweller_id = j.id) AS customer_count,
             (SELECT COUNT(*)::int FROM kitaab.transactions t WHERE t.jeweller_id = j.id) AS transaction_count,
             (SELECT COALESCE(SUM(CASE WHEN t.type='jama' THEN t.amount ELSE -t.amount END),0)
                FROM kitaab.transactions t WHERE t.jeweller_id = j.id) AS net_amount,
             le.created_at AS last_entry_at,
             le.last_entry_summary
      FROM kitaab.jewellers j
      LEFT JOIN LATERAL (
        SELECT t.created_at,
               CONCAT(UPPER(t.category), ' ', UPPER(t.type), ' ₹', ROUND(t.amount::numeric, 2), ' (', COALESCE(c.name, 'Customer'), ')') AS last_entry_summary
        FROM kitaab.transactions t
        LEFT JOIN kitaab.customers c ON c.id = t.customer_id
        WHERE t.jeweller_id = j.id
        ORDER BY t.created_at DESC, t.id DESC
        LIMIT 1
      ) le ON true
      WHERE 1=1`;
    const params = [];
    if (q) {
      sql += ' AND LOWER(j.name) LIKE ?';
      params.push(`%${q}%`);
    }
    if (from) {
      sql += ' AND j.created_at::date >= ?';
      params.push(from);
    }
    if (to) {
      sql += ' AND j.created_at::date <= ?';
      params.push(to);
    }
    sql += ' ORDER BY le.created_at DESC NULLS LAST, j.name ASC';
    const rows = await query(sql, params);

    if (format === 'csv') {
      const header = 'id,name,phone,customers,transactions,net_amount,created_at';
      const lines = rows.map((r) =>
        [
          r.id,
          `"${String(r.name).replace(/"/g, '""')}"`,
          r.customer_count,
          r.transaction_count,
          Number(r.net_amount || 0).toFixed(2),
          r.created_at ? String(r.created_at).slice(0, 19) : '',
        ].join(',')
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="kitaab-jewellers.csv"');
      return res.send([header, ...lines].join('\n'));
    }

    return res.json({ status: 'success', jewellers: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to list jewellers' });
  }
});

adminRouter.post('/jewellers', requireAdmin, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim();
    const passcode = String(req.body.passcode || '1234');
    if (!name) {
      return res.status(400).json({ status: 'error', message: 'Jeweller name required' });
    }
    if (passcode.length < 4) {
      return res.status(400).json({ status: 'error', message: 'Passcode must be at least 4 characters' });
    }
    const existing = await query(
      'SELECT id FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) LIMIT 1',
      [name]
    );
    if (existing.length) {
      return res.status(409).json({ status: 'error', message: 'Jeweller name already exists' });
    }
    const hash = await hashPasscode(passcode);
    const result = await queryResult(
      'INSERT INTO kitaab.jewellers (name, passcode_hash) VALUES (?, ?) RETURNING id, name, created_at',
      [name, hash]
    );
    return res.status(201).json({ status: 'success', jeweller: result.rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to add jeweller' });
  }
});

adminRouter.put('/jewellers/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const name = String(req.body.name || '').trim();
    const passcode = req.body.passcode != null ? String(req.body.passcode) : null;
    if (!id || !name) {
      return res.status(400).json({ status: 'error', message: 'Valid id and name required' });
    }
    const clash = await query(
      'SELECT id FROM kitaab.jewellers WHERE LOWER(name) = LOWER(?) AND id <> ? LIMIT 1',
      [name, id]
    );
    if (clash.length) {
      return res.status(409).json({ status: 'error', message: 'Jeweller name already exists' });
    }
    let rows;
    if (passcode && passcode.length >= 4) {
      const hash = await hashPasscode(passcode);
      rows = await query(
        'UPDATE kitaab.jewellers SET name = ?, passcode_hash = ? WHERE id = ? RETURNING id, name, created_at',
        [name, hash, id]
      );
    } else {
      rows = await query(
        'UPDATE kitaab.jewellers SET name = ? WHERE id = ? RETURNING id, name, created_at',
        [name, id]
      );
    }
    if (!rows.length) {
      return res.status(404).json({ status: 'error', message: 'Jeweller not found' });
    }
    return res.json({ status: 'success', jeweller: rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to update jeweller' });
  }
});

adminRouter.delete('/jewellers/:id', requireAdmin, async (req, res) => {
  const client = await pool.connect();
  try {
    const id = Number(req.params.id);
    await client.query('BEGIN');
    const owned = await client.query('SELECT id FROM kitaab.jewellers WHERE id = $1 LIMIT 1', [id]);
    if (!owned.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ status: 'error', message: 'Jeweller not found' });
    }
    await client.query('DELETE FROM kitaab.transactions WHERE jeweller_id = $1', [id]);
    await client.query('DELETE FROM kitaab.customers WHERE jeweller_id = $1', [id]);
    await client.query('DELETE FROM kitaab.jewellers WHERE id = $1', [id]);
    await client.query('COMMIT');
    return res.json({ status: 'success' });
  } catch (e) {
    try {
      await client.query('ROLLBACK');
    } catch {
      /* ignore */
    }
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to delete jeweller' });
  } finally {
    client.release();
  }
});

adminRouter.get('/jewellers/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    const jewellers = await query(
      'SELECT id, name, created_at, security_question, birth_month FROM kitaab.jewellers WHERE id = ? LIMIT 1',
      [id]
    );
    if (!jewellers.length) {
      return res.status(404).json({ status: 'error', message: 'Jeweller not found' });
    }
    const customers = await query(
      'SELECT id, name, created_at FROM kitaab.customers WHERE jeweller_id = ? ORDER BY name ASC',
      [id]
    );
    const transactions = await query(
      `SELECT t.id, t.type, t.category, t.date, t.fine, t.weight, t.amount, t.remark, t.created_at,
              c.name AS customer_name
       FROM kitaab.transactions t
       LEFT JOIN kitaab.customers c ON c.id = t.customer_id
       WHERE t.jeweller_id = ?
       ORDER BY t.date DESC, t.id DESC
       LIMIT 200`,
      [id]
    );
    const auditLogs = await query(
      `SELECT id, actor_type, actor_id, actor_name, action, entity_type, entity_id, details, ip_address, created_at
       FROM kitaab.audit_logs
       WHERE actor_type = 'jeweller' AND actor_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 100`,
      [id]
    );
    const jamaAmt = transactions.filter((t) => t.type === 'jama').reduce((a, t) => a + Number(t.amount || 0), 0);
    const udharAmt = transactions.filter((t) => t.type === 'udhar').reduce((a, t) => a + Number(t.amount || 0), 0);
    return res.json({
      status: 'success',
      jeweller: {
        ...jewellers[0],
        has_security: !!jewellers[0].security_question,
      },
      customers,
      transactions,
      audit_logs: auditLogs,
      nets: {
        amount: jamaAmt - udharAmt,
        customer_count: customers.length,
        transaction_count: transactions.length,
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load jeweller' });
  }
});

const DB_TABLES = {
  jewellers: {
    columns: ['id', 'name', 'passcode_hash', 'security_question', 'security_answer_hash', 'birth_month', 'created_at'],
    searchCols: ['name', 'security_question', 'birth_month'],
    redact: new Set(['passcode_hash', 'security_answer_hash']),
  },
  customers: {
    columns: ['id', 'jeweller_id', 'name', 'created_at'],
    searchCols: ['name'],
    redact: new Set(),
  },
  transactions: {
    columns: ['id', 'jeweller_id', 'customer_id', 'type', 'category', 'date', 'fine', 'weight', 'amount', 'remark', 'created_at'],
    searchCols: ['type', 'category', 'date::text', 'remark'],
    redact: new Set(),
  },
  audit_logs: {
    columns: ['id', 'actor_type', 'actor_id', 'actor_name', 'action', 'entity_type', 'entity_id', 'details', 'ip_address', 'created_at'],
    searchCols: ['actor_name', 'action', 'entity_type', 'ip_address'],
    redact: new Set(),
  },
  admins: {
    columns: ['id', 'username', 'password_hash', 'created_at'],
    searchCols: ['username'],
    redact: new Set(['password_hash']),
  },
};

function sanitizeRow(row, redactSet) {
  if (!redactSet || !redactSet.size) return row;
  const out = { ...row };
  for (const col of redactSet) {
    if (col in out) out[col] = out[col] ? '[REDACTED]' : null;
  }
  return out;
}

adminRouter.get('/system', requireAdmin, async (_req, res) => {
  const started = Date.now();
  try {
    const [ver] = await query('SELECT version() AS version');
    const dbLatency = Date.now() - started;

    const tableStats = [];
    for (const table of Object.keys(DB_TABLES)) {
      const [cnt] = await query(`SELECT COUNT(*)::int AS c FROM kitaab.${table}`);
      const [sz] = await query(
        `SELECT pg_size_pretty(pg_total_relation_size('kitaab.${table}')) AS size`
      );
      tableStats.push({
        name: table,
        rows: cnt.c,
        size: sz?.size || '—',
        columns: DB_TABLES[table].columns.length,
      });
    }

    const mem = process.memoryUsage();
    return res.json({
      status: 'success',
      api: {
        app: 'kitaab',
        version: '1.0.1',
        node_version: process.version,
        env: config.nodeEnv,
        uptime_sec: Math.floor(process.uptime()),
        memory_rss_mb: Math.round(mem.rss / 1024 / 1024),
        memory_heap_mb: Math.round(mem.heapUsed / 1024 / 1024),
        timestamp: new Date().toISOString(),
      },
      database: {
        connected: true,
        latency_ms: dbLatency,
        schema: 'kitaab',
        pg_version: String(ver?.version || '').split(' ').slice(0, 2).join(' '),
        tables: tableStats,
      },
      integrations: {
        jwt_configured: Boolean(config.jwt.secret),
        admin_configured: Boolean(config.admin.password),
        cloudinary_configured: Boolean(config.cloudinary.cloudName && config.cloudinary.apiKey && config.cloudinary.apiSecret),
      },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to inspect system' });
  }
});

adminRouter.post('/api-check', requireAdmin, async (_req, res) => {
  const checks = [];
  async function runCheck(name, fn) {
    const t0 = Date.now();
    try {
      const detail = await fn();
      checks.push({ name, ok: true, latency_ms: Date.now() - t0, detail: detail || 'OK' });
    } catch (e) {
      checks.push({ name, ok: false, latency_ms: Date.now() - t0, detail: e.message || 'Failed' });
    }
  }

  await runCheck('PostgreSQL SELECT 1', async () => {
    await query('SELECT 1');
    return 'Connected';
  });
  for (const table of Object.keys(DB_TABLES)) {
    await runCheck(`Table kitaab.${table}`, async () => {
      const [r] = await query(`SELECT COUNT(*)::int AS c FROM kitaab.${table}`);
      return `${r.c} rows`;
    });
  }
  await runCheck('Auth & JWT config', async () => {
    if (!config.jwt.secret) throw new Error('JWT_SECRET missing');
    return 'Configured';
  });
  await runCheck('Cloudinary config', async () => {
    return config.cloudinary.cloudName ? `Cloud: ${config.cloudinary.cloudName}` : 'Not configured (optional)';
  });

  return res.json({
    status: 'success',
    all_ok: checks.every((c) => c.ok),
    checked_at: new Date().toISOString(),
    checks,
  });
});

adminRouter.get('/db/tables', requireAdmin, async (_req, res) => {
  try {
    const schemaCols = await query(
      `SELECT table_name, column_name, data_type, is_nullable
       FROM information_schema.columns
       WHERE table_schema = 'kitaab'
       ORDER BY table_name, ordinal_position`
    );
    const tables = [];
    for (const name of Object.keys(DB_TABLES)) {
      const [cnt] = await query(`SELECT COUNT(*)::int AS c FROM kitaab.${name}`);
      tables.push({
        name,
        rows: cnt.c,
        columns: schemaCols
          .filter((c) => c.table_name === name)
          .map((c) => ({
            name: c.column_name,
            type: c.data_type,
            nullable: c.is_nullable === 'YES',
            redacted: DB_TABLES[name].redact.has(c.column_name),
          })),
      });
    }
    return res.json({ status: 'success', tables });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to list database tables' });
  }
});

adminRouter.get('/db/table/:name', requireAdmin, async (req, res) => {
  try {
    const name = String(req.params.name || '').trim().toLowerCase();
    const meta = DB_TABLES[name];
    if (!meta) {
      return res.status(404).json({ status: 'error', message: 'Unknown table' });
    }
    const limit = Math.min(Math.max(Number(req.query.limit) || 25, 1), 100);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const q = String(req.query.q || '').trim().toLowerCase();

    const params = [];
    let where = '';
    if (q && meta.searchCols.length) {
      const likes = meta.searchCols.map((c) => {
        params.push(`%${q}%`);
        return `LOWER(COALESCE(${c}, '')) LIKE ?`;
      });
      where = 'WHERE ' + likes.join(' OR ');
    }

    const [cnt] = await query(`SELECT COUNT(*)::int AS c FROM kitaab.${name} ${where}`, params);
    let colsOut = [...meta.columns];
    let rows;
    if (name === 'transactions') {
      const aliasedCols = meta.columns.map((c) => `t.${c}`).join(', ');
      const tWhere = where ? where.replace(/\b(type|category|remark)\b/g, 't.$1') : '';
      rows = await query(
        `SELECT ${aliasedCols}, j.name AS jeweller_name, c.name AS customer_name
         FROM kitaab.transactions t
         LEFT JOIN kitaab.jewellers j ON j.id = t.jeweller_id
         LEFT JOIN kitaab.customers c ON c.id = t.customer_id
         ${tWhere}
         ORDER BY t.id DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      colsOut = ['id', 'jeweller_name', 'customer_name', ...meta.columns.filter((c) => c !== 'id')];
    } else if (name === 'customers') {
      const aliasedCols = meta.columns.map((c) => `c.${c}`).join(', ');
      const cWhere = where ? where.replace(/\b(name)\b/g, 'c.$1') : '';
      rows = await query(
        `SELECT ${aliasedCols}, j.name AS jeweller_name
         FROM kitaab.customers c
         LEFT JOIN kitaab.jewellers j ON j.id = c.jeweller_id
         ${cWhere}
         ORDER BY c.id DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
      colsOut = ['id', 'jeweller_name', ...meta.columns.filter((c) => c !== 'id')];
    } else {
      const selectCols = meta.columns.join(', ');
      rows = await query(
        `SELECT ${selectCols} FROM kitaab.${name} ${where} ORDER BY id DESC LIMIT ? OFFSET ?`,
        [...params, limit, offset]
      );
    }

    return res.json({
      status: 'success',
      table: name,
      total: cnt.c,
      limit,
      offset,
      columns: colsOut,
      rows: rows.map((r) => sanitizeRow(r, meta.redact)),
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to query table' });
  }
});

adminRouter.get('/app-version', requireAdmin, async (_req, res) => {
  try {
    const rows = await query(
      `SELECT latest_version_code, latest_version_name, min_supported_version_code,
              force_update, release_notes, play_store_url, updated_at
       FROM kitaab.app_config WHERE id = 1 LIMIT 1`
    );
    return res.json({ status: 'success', app_version: rows[0] || null });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load app version' });
  }
});

adminRouter.put('/app-version', requireAdmin, async (req, res) => {
  try {
    const latestCode = Number(req.body.latest_version_code);
    const latestName = String(req.body.latest_version_name || '').trim();
    const minCode = Number(req.body.min_supported_version_code || latestCode);
    const forceUpdate = Boolean(req.body.force_update);
    const releaseNotes = String(req.body.release_notes || '').trim();
    const playStoreUrl =
      String(req.body.play_store_url || '').trim() ||
      'https://play.google.com/store/apps/details?id=com.jeweller.ledger';

    if (!Number.isInteger(latestCode) || latestCode < 1 || !latestName) {
      return res.status(400).json({ status: 'error', message: 'Valid version code and name required' });
    }
    const rows = await query(
      `INSERT INTO kitaab.app_config
         (id, latest_version_code, latest_version_name, min_supported_version_code, force_update, release_notes, play_store_url, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?, NOW())
       ON CONFLICT (id) DO UPDATE SET
         latest_version_code = EXCLUDED.latest_version_code,
         latest_version_name = EXCLUDED.latest_version_name,
         min_supported_version_code = EXCLUDED.min_supported_version_code,
         force_update = EXCLUDED.force_update,
         release_notes = EXCLUDED.release_notes,
         play_store_url = EXCLUDED.play_store_url,
         updated_at = NOW()
       RETURNING *`,
      [latestCode, latestName, minCode, forceUpdate, releaseNotes, playStoreUrl]
    );
    await cacheDel('kitaab:app_version');
    await logAudit(req, {
      actorType: 'admin',
      actorId: req.admin?.sub || null,
      actorName: req.admin?.name || 'admin',
      action: 'APP_VERSION_UPDATE',
      entityType: 'app_config',
      entityId: 1,
      details: { latestCode, latestName, minCode, forceUpdate },
    });
    return res.json({ status: 'success', app_version: rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to update app version' });
  }
});

adminRouter.get('/audit-logs', requireAdmin, async (req, res) => {
  try {
    const actorId = req.query.actor_id ? Number(req.query.actor_id) : null;
    const actorType = String(req.query.actor_type || '').trim();
    const action = String(req.query.action || '').trim();
    const q = String(req.query.q || '').trim().toLowerCase();
    const from = req.query.from ? String(req.query.from) : null;
    const to = req.query.to ? String(req.query.to) : null;
    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 200);
    const offset = Math.max(Number(req.query.offset) || 0, 0);

    let where = 'WHERE 1=1';
    const params = [];
    if (actorId) {
      where += ' AND actor_id = ?';
      params.push(actorId);
    }
    if (actorType) {
      where += ' AND actor_type = ?';
      params.push(actorType);
    }
    if (action) {
      where += ' AND action = ?';
      params.push(action);
    }
    if (q) {
      where += ' AND (LOWER(actor_name) LIKE ? OR LOWER(action) LIKE ? OR LOWER(COALESCE(entity_type, \'\')) LIKE ?)';
      params.push(`%${q}%`, `%${q}%`, `%${q}%`);
    }
    if (from) {
      where += ' AND created_at::date >= ?';
      params.push(from);
    }
    if (to) {
      where += ' AND created_at::date <= ?';
      params.push(to);
    }

    const [cnt] = await query(`SELECT COUNT(*)::int AS c FROM kitaab.audit_logs ${where}`, params);
    const logs = await query(
      `SELECT id, actor_type, actor_id, actor_name, action, entity_type, entity_id, details, ip_address, created_at
       FROM kitaab.audit_logs ${where}
       ORDER BY created_at DESC, id DESC
       LIMIT ? OFFSET ?`,
      [...params, limit, offset]
    );
    return res.json({ status: 'success', total: cnt.c, limit, offset, logs });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load audit logs' });
  }
});

adminRouter.post('/system/clear-cache', requireAdmin, async (req, res) => {
  try {
    await cacheDelPrefix('kitaab:');
    const redis = await redisPing();
    await logAudit(req, {
      actorType: 'admin',
      actorId: req.admin?.sub || null,
      actorName: req.admin?.name || 'admin',
      action: 'CACHE_CLEAR',
      entityType: 'redis',
    });
    return res.json({ status: 'success', redis });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to clear cache' });
  }
});

adminRouter.get('/notifications', requireAdmin, async (_req, res) => {
  try {
    const rows = await query(
      `SELECT n.id, n.jeweller_id, j.name AS jeweller_name, n.title, n.body, n.kind, n.created_at
       FROM kitaab.notifications n
       LEFT JOIN kitaab.jewellers j ON j.id = n.jeweller_id
       ORDER BY n.created_at DESC, n.id DESC
       LIMIT 50`
    );
    return res.json({ status: 'success', notifications: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load notifications' });
  }
});

adminRouter.post('/notifications', requireAdmin, async (req, res) => {
  try {
    const title = String(req.body.title || '').trim().slice(0, 180);
    const body = String(req.body.body || '').trim().slice(0, 1000);
    const jewellerId = req.body.jeweller_id ? Number(req.body.jeweller_id) : null;
    if (!title || !body) {
      return res.status(400).json({ status: 'error', message: 'Title and message body required' });
    }
    const rows = await query(
      `INSERT INTO kitaab.notifications (jeweller_id, title, body, kind)
       VALUES (?, ?, ?, 'admin') RETURNING *`,
      [jewellerId, title, body]
    );
    sendWebPushToJeweller(jewellerId, {
      title,
      body,
      tag: `kitaab-admin-${rows[0].id}`,
    }).catch(() => {});
    await logAudit(req, {
      actorType: 'admin',
      actorId: req.admin?.sub || null,
      actorName: req.admin?.name || 'admin',
      action: 'ADMIN_PUSH_NOTIFICATION',
      entityType: 'notification',
      entityId: rows[0].id,
      details: { jeweller_id: jewellerId, title },
    });
    return res.status(201).json({ status: 'success', notification: rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to send notification' });
  }
});

adminRouter.get('/analytics', requireAdmin, async (req, res) => {
  try {
    const days = Math.min(90, Math.max(1, Number(req.query.days || 14)));

    const [totals] = await query(
      `SELECT
         COUNT(*)::int AS total_events,
         COUNT(*) FILTER (WHERE event_type = 'pageview')::int AS total_impressions,
         COUNT(DISTINCT NULLIF(visitor_hash, ''))::int AS unique_visitors,
         COUNT(*) FILTER (WHERE event_type = 'pageview' AND created_at::date = CURRENT_DATE)::int AS today_impressions,
         COUNT(DISTINCT NULLIF(visitor_hash, '')) FILTER (WHERE created_at::date = CURRENT_DATE)::int AS today_visitors,
         COUNT(*) FILTER (WHERE event_type = 'calculator')::int AS calculator_uses,
         COUNT(*) FILTER (WHERE event_type = 'cta_click')::int AS cta_clicks,
         COUNT(*) FILTER (WHERE event_type = 'lead_submit')::int AS lead_submits
       FROM kitaab.page_events`
    );

    const [signupTotals] = await query(
      `SELECT
         COUNT(*)::int AS total_signups,
         COUNT(*) FILTER (WHERE created_at::date = CURRENT_DATE)::int AS today_signups
       FROM kitaab.jewellers`
    );

    const daily = await query(
      `SELECT
         to_char(d::date, 'YYYY-MM-DD') AS day,
         COALESCE(COUNT(e.id) FILTER (WHERE e.event_type = 'pageview'), 0)::int AS impressions,
         COALESCE(COUNT(DISTINCT NULLIF(e.visitor_hash, '')), 0)::int AS visitors,
         COALESCE(COUNT(e.id) FILTER (WHERE e.event_type IN ('cta_click', 'lead_submit')), 0)::int AS clicks
       FROM generate_series(CURRENT_DATE - (?::int - 1), CURRENT_DATE, '1 day'::interval) d
       LEFT JOIN kitaab.page_events e ON e.created_at::date = d::date
       GROUP BY d::date
       ORDER BY d::date ASC`,
      [days]
    );

    const topPages = await query(
      `SELECT
         path,
         COUNT(*) FILTER (WHERE event_type = 'pageview')::int AS impressions,
         COUNT(DISTINCT NULLIF(visitor_hash, ''))::int AS visitors,
         COUNT(*) FILTER (WHERE event_type IN ('cta_click', 'calculator', 'lead_submit'))::int AS interactions
       FROM kitaab.page_events
       WHERE created_at >= NOW() - (?::int || ' days')::interval
       GROUP BY path
       ORDER BY impressions DESC, interactions DESC
       LIMIT 15`,
      [days]
    );

    const bySource = await query(
      `SELECT source, COUNT(*)::int AS count
       FROM kitaab.page_events
       WHERE created_at >= NOW() - (?::int || ' days')::interval
       GROUP BY source
       ORDER BY count DESC`,
      [days]
    );

    const byDevice = await query(
      `SELECT device_type, COUNT(*)::int AS count
       FROM kitaab.page_events
       WHERE created_at >= NOW() - (?::int || ' days')::interval
       GROUP BY device_type
       ORDER BY count DESC`,
      [days]
    );

    const recentEvents = await query(
      `SELECT id, event_type, path, source, device_type, referrer, created_at
       FROM kitaab.page_events
       ORDER BY created_at DESC, id DESC
       LIMIT 25`
    );

    return res.json({
      status: 'success',
      days,
      totals: {
        ...totals,
        total_signups: signupTotals?.total_signups || 0,
        today_signups: signupTotals?.today_signups || 0,
      },
      daily,
      top_pages: topPages,
      by_source: bySource,
      by_device: byDevice,
      recent_events: recentEvents,
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load analytics' });
  }
});

adminRouter.get('/leads', requireAdmin, async (req, res) => {
  try {
    const format = String(req.query.format || '').toLowerCase();
    const rows = await query(
      `SELECT id, email, name, picture, source, path, visits_count,
              created_at,
              last_seen_at,
              to_char(created_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY, HH12:MI AM') || ' IST' AS created_ist,
              to_char(last_seen_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY, HH12:MI AM') || ' IST' AS last_seen_ist
       FROM kitaab.google_leads
       ORDER BY last_seen_at DESC, id DESC
       LIMIT 200`
    );

    if (format === 'csv') {
      const header = 'id,name,email,source,path,visits_count,first_seen_ist,last_seen_ist';
      const lines = rows.map((r) =>
        [
          r.id,
          `"${String(r.name || '').replace(/"/g, '""')}"`,
          `"${String(r.email || '').replace(/"/g, '""')}"`,
          `"${String(r.source || '').replace(/"/g, '""')}"`,
          `"${String(r.path || '').replace(/"/g, '""')}"`,
          r.visits_count || 1,
          `"${r.created_ist || ''}"`,
          `"${r.last_seen_ist || ''}"`,
        ].join(',')
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="kitaab-google-leads-ist.csv"');
      return res.send([header, ...lines].join('\n'));
    }

    return res.json({ status: 'success', leads: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load leads' });
  }
});

adminRouter.get('/unregistered-numbers', requireAdmin, async (req, res) => {
  try {
    const format = String(req.query.format || '').toLowerCase();
    const rows = await query(
      `SELECT c.id, c.name AS customer_name, c.phone, j.name AS jeweller_name,
              c.created_at,
              to_char(c.created_at AT TIME ZONE 'Asia/Kolkata', 'DD Mon YYYY, HH12:MI AM') || ' IST' AS created_ist
       FROM kitaab.customers c
       JOIN kitaab.jewellers j ON j.id = c.jeweller_id
       WHERE c.phone <> ''
         AND c.phone NOT IN (SELECT phone FROM kitaab.jewellers WHERE phone <> '')
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT 300`
    );

    if (format === 'csv') {
      const header = 'id,customer_name,phone,added_by_jeweller,created_ist';
      const lines = rows.map((r) =>
        [
          r.id,
          `"${String(r.customer_name || '').replace(/"/g, '""')}"`,
          `"${String(r.phone || '').replace(/"/g, '""')}"`,
          `"${String(r.jeweller_name || '').replace(/"/g, '""')}"`,
          `"${r.created_ist || ''}"`,
        ].join(',')
      );
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="kitaab-unregistered-numbers.csv"');
      return res.send([header, ...lines].join('\n'));
    }

    return res.json({ status: 'success', numbers: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load unregistered numbers' });
  }
});

adminRouter.get('/phone-popup', requireAdmin, async (_req, res) => {
  try {
    const rows = await query(
      `SELECT require_phone_popup, phone_popup_mandatory, phone_popup_title, phone_popup_message
       FROM kitaab.app_config WHERE id = 1 LIMIT 1`
    );
    const [stats] = await query(
      `SELECT
         COUNT(*)::int AS total_jewellers,
         COUNT(*) FILTER (WHERE COALESCE(phone, '') <> '')::int AS with_phone,
         COUNT(*) FILTER (WHERE COALESCE(phone, '') = '')::int AS missing_phone
       FROM kitaab.jewellers`
    );
    const r = rows[0] || {};
    return res.json({
      status: 'success',
      config: {
        enabled: r.require_phone_popup !== false,
        mandatory: r.phone_popup_mandatory !== false,
        title: r.phone_popup_title || 'Add Your Mobile Number',
        message:
          r.phone_popup_message ||
          'Please enter your 10-digit mobile number to secure your shop ledger and receive important updates.',
      },
      stats: stats || { total_jewellers: 0, with_phone: 0, missing_phone: 0 },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load phone popup config' });
  }
});

adminRouter.post('/phone-popup', requireAdmin, async (req, res) => {
  try {
    const enabled = Boolean(req.body?.enabled);
    const mandatory = Boolean(req.body?.mandatory);
    const title = String(req.body?.title || 'Add Your Mobile Number').trim().slice(0, 180) || 'Add Your Mobile Number';
    const message =
      String(req.body?.message || '').trim().slice(0, 800) ||
      'Please enter your 10-digit mobile number to secure your shop ledger and receive important updates.';

    await query(
      `UPDATE kitaab.app_config
       SET require_phone_popup = ?,
           phone_popup_mandatory = ?,
           phone_popup_title = ?,
           phone_popup_message = ?,
           updated_at = NOW()
       WHERE id = 1`,
      [enabled, mandatory, title, message]
    );
    await cacheDel('kitaab:phone_popup');
    await logAudit(req, {
      actorType: 'admin',
      actorId: req.admin?.sub || null,
      actorName: req.admin?.name || 'admin',
      action: 'ADMIN_UPDATE_PHONE_POPUP',
      entityType: 'app_config',
      entityId: 1,
      details: { enabled, mandatory, title },
    });
    return res.json({
      status: 'success',
      config: { enabled, mandatory, title, message },
    });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save phone popup config' });
  }
});

adminRouter.get('/notification-presets', requireAdmin, async (_req, res) => {
  try {
    const rows = await query(
      `SELECT id, category, title, body, created_at
       FROM kitaab.notification_presets
       ORDER BY category ASC, id DESC`
    );
    return res.json({ status: 'success', presets: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load presets' });
  }
});

adminRouter.post('/notification-presets', requireAdmin, async (req, res) => {
  try {
    const category = String(req.body?.category || 'Custom').trim().slice(0, 64) || 'Custom';
    const title = String(req.body?.title || '').trim().slice(0, 180);
    const body = String(req.body?.body || '').trim().slice(0, 1000);
    if (!title || !body) {
      return res.status(400).json({ status: 'error', message: 'Title and body required' });
    }
    const rows = await query(
      `INSERT INTO kitaab.notification_presets (category, title, body)
       VALUES (?, ?, ?) RETURNING *`,
      [category, title, body]
    );
    return res.status(201).json({ status: 'success', preset: rows[0] });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save preset' });
  }
});

adminRouter.delete('/notification-presets/:id', requireAdmin, async (req, res) => {
  try {
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id < 1) {
      return res.status(400).json({ status: 'error', message: 'Invalid preset id' });
    }
    await query('DELETE FROM kitaab.notification_presets WHERE id = ?', [id]);
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to delete preset' });
  }
});

adminRouter.get('/onboarding-drip', requireAdmin, async (_req, res) => {
  try {
    const counts = await query(`
      SELECT step_key, status, COUNT(*)::int AS total
      FROM kitaab.onboarding_drip_logs
      GROUP BY step_key, status
    `);
    const map = {};
    for (const r of counts) {
      if (!map[r.step_key]) map[r.step_key] = { sent: 0, skipped: 0 };
      map[r.step_key][r.status] = r.total;
    }
    const steps = DRIP_STEPS.map((s) => ({
      key: s.key,
      dayOffset: s.dayOffset,
      title: s.title,
      sent: map[s.key]?.sent || 0,
      skipped: map[s.key]?.skipped || 0,
    }));
    return res.json({ status: 'success', steps });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load drip stats' });
  }
});

adminRouter.post('/onboarding-drip/run', requireAdmin, async (_req, res) => {
  try {
    const result = await runOnboardingDripSweep();
    return res.json({ status: 'success', ...result });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to run onboarding drip sweep' });
  }
});

adminRouter.get('/db-health', requireAdmin, async (_req, res) => {
  try {
    const [health, redisOk, mirror] = await Promise.all([
      getDualDbHealth(),
      redisPing(),
      getMirrorStatus(),
    ]);
    return res.json({ status: 'success', redis_connected: redisOk, mirror, ...health });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to inspect DB health' });
  }
});

adminRouter.post('/db-mirror/sync', requireAdmin, async (_req, res) => {
  try {
    const result = await runPrimaryToFallbackSync({ full: true });
    return res.json({ status: 'success', ...result });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to mirror database' });
  }
});

adminRouter.post('/db-health/switch', requireAdmin, async (req, res) => {
  try {
    const target = String(req.body?.target || '').trim();
    if (!['primary', 'fallback'].includes(target)) {
      return res.status(400).json({ status: 'error', message: 'Target must be primary or fallback' });
    }
    const active = await setActiveDbRole(target, 'admin_manual_switch');
    await logAudit(req, {
      actorType: 'admin',
      actorId: req.admin?.sub || null,
      actorName: req.admin?.name || 'admin',
      action: 'ADMIN_DB_SWITCH',
      entityType: 'system',
      entityId: null,
      details: { target, active },
    });
    return res.json({ status: 'success', active_role: active });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to switch active DB' });
  }
});

adminRouter.get('/vapid-public-key', requireAdmin, async (_req, res) => {
  try {
    const publicKey = await getVapidPublicKey();
    return res.json({ status: 'success', publicKey });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load VAPID key' });
  }
});

adminRouter.post('/push/subscribe', requireAdmin, async (req, res) => {
  try {
    const adminId = req.admin?.sub || 1;
    const sub = req.body?.subscription || req.body;
    const endpoint = String(sub?.endpoint || '').trim();
    const p256dh = String(sub?.keys?.p256dh || '').trim();
    const auth = String(sub?.keys?.auth || '').trim();
    if (!endpoint || !p256dh || !auth) {
      return res.status(400).json({ status: 'error', message: 'Invalid push subscription' });
    }
    const ua = String(req.headers['user-agent'] || '').slice(0, 250);
    await pool.query(
      `INSERT INTO kitaab.admin_push_subscriptions (admin_id, endpoint, p256dh, auth, user_agent, updated_at)
       VALUES ($1, $2, $3, $4, $5, NOW())
       ON CONFLICT (endpoint) DO UPDATE
       SET admin_id = EXCLUDED.admin_id,
           p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth,
           user_agent = EXCLUDED.user_agent,
           updated_at = NOW()`,
      [adminId, endpoint, p256dh, auth, ua]
    );
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save admin push subscription' });
  }
});

adminRouter.get('/incidents', requireAdmin, async (_req, res) => {
  try {
    const rows = await query(
      `SELECT id, severity, category, title, message, meta, created_at
       FROM kitaab.admin_incidents
       ORDER BY created_at DESC, id DESC
       LIMIT 50`
    );
    return res.json({ status: 'success', incidents: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load incidents' });
  }
});

adminRouter.post('/incidents/test', requireAdmin, async (_req, res) => {
  try {
    const out = await reportAdminIncident({
      severity: 'info',
      category: 'admin_test',
      title: 'Test Admin Alert',
      message: 'Your iPhone / Browser Admin PWA alerts are connected and working!',
      cooldownSec: 0,
    });
    return res.json({ status: 'success', ...out });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to send test alert' });
  }
});

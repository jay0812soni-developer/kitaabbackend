import { fallbackPool, getActiveDbRole, isFallbackConfigured, pool } from './db.js';
import { cacheGet, cacheSet } from './redis.js';
import { reportAdminIncident } from './adminAlerts.js';

const LAST_MIRROR_KEY = 'kitaab:db:last_mirror_at';
const LOCK_KEY = 'kitaab:db:mirror_lock';

const DATE_ONLY_COLUMNS = new Set(['birthdate', 'date']);
const NON_NULL_TEXT_COLUMNS = new Set([
  'phone',
  'profile_photo_url',
  'remark',
  'user_agent',
  'entity_type',
  'category',
  'kind',
  'scope',
]);

function formatParamValue(col, val) {
  if (NON_NULL_TEXT_COLUMNS.has(col)) {
    return val === undefined || val === null ? '' : String(val);
  }
  if (val === undefined || val === null || val === '') return null;
  if (DATE_ONLY_COLUMNS.has(col)) {
    if (val instanceof Date) {
      if (Number.isNaN(val.getTime())) return null;
      // Use local calendar date components to avoid timezone day-shift on DATE columns
      const y = val.getFullYear();
      const m = String(val.getMonth() + 1).padStart(2, '0');
      const d = String(val.getDate()).padStart(2, '0');
      return `${y}-${m}-${d}`;
    }
    const s = String(val).trim();
    const match = s.match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : null;
  }
  return val;
}

async function upsertBatch(targetPool, table, columns, rows) {
  if (!rows.length) return 0;
  const colList = columns.join(', ');
  const updateSet = columns
    .filter((c) => c !== 'id')
    .map((c) => `${c} = EXCLUDED.${c}`)
    .join(', ');

  let count = 0;
  const chunkSize = 100;
  for (let i = 0; i < rows.length; i += chunkSize) {
    const chunk = rows.slice(i, i + chunkSize);
    const values = [];
    const placeholders = chunk.map((row, rIdx) => {
      const rowPlaceholders = columns.map((col, cIdx) => {
        values.push(formatParamValue(col, row[col]));
        return `$${rIdx * columns.length + cIdx + 1}`;
      });
      return `(${rowPlaceholders.join(', ')})`;
    });

    const sql = `
      INSERT INTO ${table} (${colList})
      VALUES ${placeholders.join(', ')}
      ON CONFLICT (id) DO UPDATE SET ${updateSet}
    `;
    await targetPool.query(sql, values);
    count += chunk.length;
  }
  return count;
}

async function syncSequence(targetPool, table) {
  try {
    await targetPool.query(
      `SELECT setval(pg_get_serial_sequence($1, 'id'), COALESCE((SELECT MAX(id) FROM ${table}), 1), true)`,
      [table]
    );
  } catch {
    /* ignore if sequence name differs on TiDB */
  }
}

async function reconcileDeletions(primaryPool, targetPool, table) {
  const [pRes, fRes] = await Promise.all([
    primaryPool.query(`SELECT id FROM ${table}`),
    targetPool.query(`SELECT id FROM ${table}`),
  ]);
  const primaryIds = new Set(pRes.rows.map((r) => String(r.id)));
  const toDelete = fRes.rows.map((r) => r.id).filter((id) => !primaryIds.has(String(id)));
  if (toDelete.length) {
    await targetPool.query(`DELETE FROM ${table} WHERE id = ANY($1::bigint[])`, [toDelete]);
  }
  return toDelete.length;
}

/**
 * Mirrors core ledger & auth data from Primary DB -> Fallback TiDB Cloud.
 * Runs only when fallbackPool is configured and Primary DB is active.
 */
export async function runPrimaryToFallbackSync({ full = false } = {}) {
  if (!isFallbackConfigured() || !fallbackPool) {
    return { skipped: true, reason: 'fallback_not_configured' };
  }
  const activeRole = await getActiveDbRole();
  if (activeRole !== 'primary') {
    return { skipped: true, reason: 'fallback_currently_active' };
  }

  const alreadyLocked = await cacheGet(LOCK_KEY).catch(() => null);
  if (alreadyLocked) {
    return { skipped: true, reason: 'sync_in_progress' };
  }
  await cacheSet(LOCK_KEY, '1', 180).catch(() => {});

  try {
    const lastMirrorRaw = full ? null : await cacheGet(LAST_MIRROR_KEY).catch(() => null);
    const sinceDate = lastMirrorRaw
      ? new Date(new Date(lastMirrorRaw).getTime() - 2 * 60 * 1000).toISOString()
      : null;

    const specs = [
      {
        table: 'kitaab.jewellers',
        columns: [
          'id', 'name', 'phone', 'passcode_hash', 'birthdate', 'birth_month',
          'lockout_time', 'session_token', 'security_question', 'security_answer',
          'recovery_fails', 'entity_type', 'track_metals', 'profile_photo_url',
          'entity_confirmed', 'created_at',
        ],
        timeCol: 'created_at',
        reconcileDeletes: false,
      },
      {
        table: 'kitaab.customers',
        columns: ['id', 'jeweller_id', 'name', 'phone', 'client_id', 'created_at'],
        timeCol: 'created_at',
        reconcileDeletes: true,
      },
      {
        table: 'kitaab.transactions',
        columns: [
          'id', 'jeweller_id', 'customer_id', 'type', 'category', 'date',
          'fine', 'weight', 'amount', 'remark', 'client_id', 'created_at',
        ],
        timeCol: 'created_at',
        reconcileDeletes: true,
      },
      {
        table: 'kitaab.shared_links',
        columns: ['id', 'token', 'jeweller_id', 'customer_id', 'transaction_id', 'scope', 'view_count', 'created_at'],
        timeCol: 'created_at',
        reconcileDeletes: false,
      },
      {
        table: 'kitaab.notifications',
        columns: ['id', 'jeweller_id', 'title', 'body', 'kind', 'is_read', 'created_at'],
        timeCol: 'created_at',
        reconcileDeletes: false,
      },
      {
        table: 'kitaab.push_subscriptions',
        columns: ['id', 'jeweller_id', 'endpoint', 'p256dh', 'auth', 'user_agent', 'created_at', 'updated_at'],
        timeCol: 'updated_at',
        reconcileDeletes: false,
      },
    ];

    const stats = {};
    for (const s of specs) {
      const sql = sinceDate
        ? `SELECT ${s.columns.join(', ')} FROM ${s.table} WHERE ${s.timeCol} >= $1 ORDER BY id ASC`
        : `SELECT ${s.columns.join(', ')} FROM ${s.table} ORDER BY id ASC`;
      const { rows } = sinceDate ? await pool.query(sql, [sinceDate]) : await pool.query(sql);
      const upserted = await upsertBatch(fallbackPool, s.table, s.columns, rows);
      let deleted = 0;
      if (s.reconcileDeletes) {
        deleted = await reconcileDeletions(pool, fallbackPool, s.table);
      }
      await syncSequence(fallbackPool, s.table);
      stats[s.table.replace('kitaab.', '')] = { upserted, deleted };
    }

    const syncedAt = new Date().toISOString();
    await cacheSet(LAST_MIRROR_KEY, syncedAt, 86400 * 30).catch(() => {});
    await cacheSet('kitaab:db:last_mirror_stats', { syncedAt, stats }, 86400 * 30).catch(() => {});
    return { skipped: false, synced_at: syncedAt, stats };
  } catch (e) {
    console.warn('Primary->Fallback mirror error:', e.message);
    reportAdminIncident({
      severity: 'warning',
      category: 'db_mirror_error',
      title: 'Primary → Fallback Sync Failed',
      message: e.message || 'Unknown sync error',
      cooldownSec: 900,
    }).catch(() => {});
    return { skipped: false, error: e.message };
  } finally {
    await cacheSet(LOCK_KEY, '', 1).catch(() => {});
  }
}

export async function getMirrorStatus() {
  return (await cacheGet('kitaab:db:last_mirror_stats').catch(() => null)) || {
    syncedAt: null,
    stats: null,
  };
}

let _mirrorTimer = null;

export function startDbMirrorScheduler() {
  if (_mirrorTimer || !isFallbackConfigured()) return;
  // Initial full sync 30s after boot, then incremental every 5 minutes
  setTimeout(() => {
    runPrimaryToFallbackSync({ full: true }).catch(() => {});
  }, 30000);
  _mirrorTimer = setInterval(() => {
    runPrimaryToFallbackSync({ full: false }).catch(() => {});
  }, 5 * 60 * 1000);
  if (typeof _mirrorTimer.unref === 'function') _mirrorTimer.unref();
}

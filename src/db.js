import pg from 'pg';
import { config } from './config.js';
import { cacheDel, cacheGet, cacheSet } from './redis.js';

const { Pool } = pg;

export const pool = new Pool({
  host: config.db.host,
  port: config.db.port,
  user: config.db.user,
  password: config.db.password,
  database: config.db.database,
  ssl: config.db.ssl ? { rejectUnauthorized: false } : false,
  max: config.db.poolMax,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
  statement_timeout: 15000,
  keepAlive: true,
});

export const fallbackPool = config.fallbackDb.host
  ? new Pool({
      host: config.fallbackDb.host,
      port: config.fallbackDb.port,
      user: config.fallbackDb.user,
      password: config.fallbackDb.password,
      database: config.fallbackDb.database,
      ssl: config.fallbackDb.ssl ? { rejectUnauthorized: false } : false,
      max: config.fallbackDb.poolMax,
      idleTimeoutMillis: 30000,
      connectionTimeoutMillis: 10000,
      statement_timeout: 15000,
      keepAlive: true,
    })
  : null;

const FAILOVER_KEY = 'kitaab:db:active_role';
let _localRole = 'primary';
let _failoverListener = null;

export function registerFailoverListener(fn) {
  _failoverListener = fn;
}

export function isFallbackConfigured() {
  return Boolean(fallbackPool);
}

export async function getActiveDbRole() {
  if (!fallbackPool) return 'primary';
  try {
    const r = await cacheGet(FAILOVER_KEY);
    if (r === 'fallback' || r === 'primary') {
      _localRole = r;
      return r;
    }
  } catch {
    /* ignore redis read error */
  }
  return _localRole;
}

export async function setActiveDbRole(role, reason = 'manual') {
  if (role !== 'primary' && role !== 'fallback') return 'primary';
  if (role === 'fallback' && !fallbackPool) return 'primary';
  const prev = _localRole;
  _localRole = role;
  await cacheSet(FAILOVER_KEY, role, 86400 * 7).catch(() => {});
  if (prev !== role && typeof _failoverListener === 'function') {
    _failoverListener({ from: prev, to: role, reason });
  }
  return role;
}

export function getActivePoolSync() {
  if (_localRole === 'fallback' && fallbackPool) return fallbackPool;
  return pool;
}

function isFailoverTriggerError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  if (['ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT', 'ECONNRESET', '53300', '53100', '57P01', '25006'].includes(code)) {
    return true;
  }
  return (
    msg.includes('quota') ||
    msg.includes('disk full') ||
    msg.includes('read-only') ||
    msg.includes('too many connections') ||
    msg.includes('connection terminated') ||
    msg.includes('timeout')
  );
}

function toPg(sql) {
  let i = 0;
  return sql.replace(/\?/g, () => `$${++i}`);
}

export async function query(sql, params = []) {
  const result = await queryResult(sql, params);
  return result.rows;
}

export async function queryResult(sql, params = []) {
  const pgSql = toPg(sql);
  const role = await getActiveDbRole();
  const primaryTarget = role === 'fallback' && fallbackPool ? fallbackPool : pool;

  try {
    return await primaryTarget.query(pgSql, params);
  } catch (err) {
    if (role === 'primary' && fallbackPool && isFailoverTriggerError(err)) {
      await setActiveDbRole('fallback', err.message || err.code || 'primary_error');
      return await fallbackPool.query(pgSql, params);
    }
    throw err;
  }
}

async function probeSinglePool(targetPool, label, host, quotaLimitMb) {
  if (!targetPool) {
    return {
      label,
      configured: false,
      connected: false,
      status: 'Not Configured',
      host: '',
      latency_ms: 0,
      used_mb: 0,
      limit_mb: quotaLimitMb,
      remaining_mb: quotaLimitMb,
      used_pct: 0,
      pool_total: 0,
      pool_idle: 0,
      pool_waiting: 0,
      error: null,
    };
  }
  const t0 = Date.now();
  try {
    const sizeRes = await targetPool.query(
      'SELECT pg_database_size(current_database())::bigint AS bytes'
    );
    const latencyMs = Date.now() - t0;
    const bytes = Number(sizeRes.rows[0]?.bytes || 0);
    const usedMb = Number((bytes / (1024 * 1024)).toFixed(2));
    const usedPct = Number(Math.min(100, (usedMb / quotaLimitMb) * 100).toFixed(2));
    const remainingMb = Number(Math.max(0, quotaLimitMb - usedMb).toFixed(2));
    let status = 'Healthy';
    if (usedPct >= 90) status = 'Critical';
    else if (usedPct >= 75) status = 'Warning';

    return {
      label,
      configured: true,
      connected: true,
      status,
      host: host || 'configured',
      latency_ms: latencyMs,
      used_mb: usedMb,
      limit_mb: quotaLimitMb,
      remaining_mb: remainingMb,
      used_pct: usedPct,
      pool_total: targetPool.totalCount,
      pool_idle: targetPool.idleCount,
      pool_waiting: targetPool.waitingCount,
      error: null,
    };
  } catch (e) {
    return {
      label,
      configured: true,
      connected: false,
      status: 'Down',
      host: host || 'configured',
      latency_ms: Date.now() - t0,
      used_mb: 0,
      limit_mb: quotaLimitMb,
      remaining_mb: 0,
      used_pct: 0,
      pool_total: targetPool.totalCount,
      pool_idle: targetPool.idleCount,
      pool_waiting: targetPool.waitingCount,
      error: e.message || 'Connection failed',
    };
  }
}

export async function getDualDbHealth() {
  const activeRole = await getActiveDbRole();
  const [primary, fallback] = await Promise.all([
    probeSinglePool(pool, 'Primary DB', config.db.host, config.db.quotaLimitMb),
    probeSinglePool(fallbackPool, 'Fallback TiDB Cloud', config.fallbackDb.host, config.fallbackDb.quotaLimitMb),
  ]);
  return {
    active_role: activeRole,
    failover_configured: isFallbackConfigured(),
    primary,
    fallback,
    checked_at: new Date().toISOString(),
  };
}

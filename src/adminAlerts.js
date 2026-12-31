import { getDualDbHealth, pool, registerFailoverListener } from './db.js';
import { cacheGet, cacheSet, redisPing } from './redis.js';
import { sendWebPushToAdmin } from './webPush.js';

/**
 * Records an admin incident in DB and sends an iOS/Web PWA Push Notification
 * to subscribed admins (deduplicated via Redis cooldown).
 */
export async function reportAdminIncident({
  severity = 'warning',
  category = 'system',
  title,
  message,
  meta = {},
  cooldownSec = 300,
}) {
  try {
    if (cooldownSec > 0) {
      const cdKey = `kitaab:alert_cd:${category}`;
      const recent = await cacheGet(cdKey);
      if (recent) return { throttled: true };
      await cacheSet(cdKey, '1', cooldownSec).catch(() => {});
    }

    await pool
      .query(
        `INSERT INTO kitaab.admin_incidents (severity, category, title, message, meta)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [
          String(severity).slice(0, 16),
          String(category).slice(0, 48),
          String(title || 'KITAAB Alert').slice(0, 180),
          String(message || ''),
          JSON.stringify(meta || {}),
        ]
      )
      .catch(() => {});

    await sendWebPushToAdmin({
      title: `[${String(severity).toUpperCase()}] ${title}`,
      body: message,
      url: '/admin/dashboard.html',
      tag: `kitaab-incident-${category}`,
    });

    return { sent: true };
  } catch (e) {
    console.warn('reportAdminIncident error:', e.message);
    return { sent: false };
  }
}

export async function runHealthMonitorCheck() {
  try {
    const [dbHealth, redisOk] = await Promise.all([getDualDbHealth(), redisPing()]);

    if (!redisOk) {
      await reportAdminIncident({
        severity: 'critical',
        category: 'redis_down',
        title: 'Redis Cache Disconnected',
        message: 'Redis ping failed. Sessions, rate limits, and failover state may fall back to local memory.',
        cooldownSec: 600,
      });
    }

    if (!dbHealth.primary.connected) {
      await reportAdminIncident({
        severity: 'critical',
        category: 'primary_db_down',
        title: 'Primary DB Unreachable',
        message: `Primary DB failed health check: ${dbHealth.primary.error || 'Unknown error'}. Active role: ${dbHealth.active_role}.`,
        meta: dbHealth.primary,
        cooldownSec: 300,
      });
    } else if (dbHealth.primary.used_pct >= 90) {
      await reportAdminIncident({
        severity: 'critical',
        category: 'primary_db_quota_90',
        title: `Primary DB at ${dbHealth.primary.used_pct}% Quota`,
        message: `Used ${dbHealth.primary.used_mb} MB / ${dbHealth.primary.limit_mb} MB. Only ${dbHealth.primary.remaining_mb} MB left!`,
        meta: dbHealth.primary,
        cooldownSec: 1800,
      });
    } else if (dbHealth.primary.used_pct >= 75) {
      await reportAdminIncident({
        severity: 'warning',
        category: 'primary_db_quota_75',
        title: `Primary DB at ${dbHealth.primary.used_pct}% Quota`,
        message: `Used ${dbHealth.primary.used_mb} MB / ${dbHealth.primary.limit_mb} MB (${dbHealth.primary.remaining_mb} MB left).`,
        meta: dbHealth.primary,
        cooldownSec: 3600,
      });
    }

    if (dbHealth.fallback.configured && !dbHealth.fallback.connected) {
      await reportAdminIncident({
        severity: 'warning',
        category: 'fallback_db_down',
        title: 'Fallback TiDB Cloud Unreachable',
        message: `Fallback TiDB Cloud check failed: ${dbHealth.fallback.error || 'Unknown error'}`,
        meta: dbHealth.fallback,
        cooldownSec: 600,
      });
    } else if (dbHealth.fallback.configured && dbHealth.fallback.used_pct >= 85) {
      await reportAdminIncident({
        severity: 'warning',
        category: 'fallback_db_quota_85',
        title: `Fallback TiDB at ${dbHealth.fallback.used_pct}% Quota`,
        message: `Used ${dbHealth.fallback.used_mb} MB / ${dbHealth.fallback.limit_mb} MB.`,
        meta: dbHealth.fallback,
        cooldownSec: 3600,
      });
    }

    return { dbHealth, redisOk };
  } catch (e) {
    console.warn('Health monitor check error:', e.message);
    return null;
  }
}

let _healthTimer = null;

export function startHealthMonitor() {
  registerFailoverListener(({ from, to, reason }) => {
    reportAdminIncident({
      severity: 'critical',
      category: `db_failover_${to}`,
      title: `Database Switched: ${from.toUpperCase()} → ${to.toUpperCase()}`,
      message: `Traffic switched to ${to} DB. Reason: ${reason}`,
      cooldownSec: 60,
    }).catch(() => {});
  });

  if (_healthTimer) return;
  setTimeout(() => {
    runHealthMonitorCheck().catch(() => {});
  }, 25000);
  _healthTimer = setInterval(() => {
    runHealthMonitorCheck().catch(() => {});
  }, 2 * 60 * 1000);
  if (typeof _healthTimer.unref === 'function') _healthTimer.unref();
}

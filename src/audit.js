import { query } from './db.js';

export function getClientIp(req) {
  const fwd = req?.headers?.['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim().slice(0, 64);
  }
  return String(req?.ip || '').slice(0, 64);
}

/** Non-blocking audit logger — never throws or breaks the main request. */
export async function logAudit(
  req,
  {
    actorType = 'jeweller',
    actorId = null,
    actorName = '',
    action,
    entityType = null,
    entityId = null,
    details = null,
  }
) {
  try {
    await query(
      `INSERT INTO kitaab.audit_logs
         (actor_type, actor_id, actor_name, action, entity_type, entity_id, details, ip_address)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        actorType,
        actorId,
        String(actorName || '').slice(0, 255),
        String(action || '').slice(0, 64),
        entityType ? String(entityType).slice(0, 64) : null,
        entityId != null ? Number(entityId) : null,
        details ? JSON.stringify(details) : null,
        getClientIp(req),
      ]
    );
  } catch (e) {
    console.warn('Audit log skipped:', e.message);
  }
}

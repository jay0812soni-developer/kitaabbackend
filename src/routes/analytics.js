import crypto from 'crypto';
import { Router } from 'express';
import { logAudit } from '../audit.js';
import { config } from '../config.js';
import { query } from '../db.js';

export const analyticsRouter = Router();

const ALLOWED_EVENTS = new Set([
  'pageview',
  'calculator',
  'cta_click',
  'app_open',
  'signup_view',
  'login_view',
  'lead_submit',
]);

const ALLOWED_SOURCES = new Set(['landing', 'web', 'android', 'calculator']);

function detectDevice(ua) {
  const s = String(ua || '').toLowerCase();
  if (s.includes('android') || s.includes('iphone') || s.includes('ipad') || s.includes('mobile')) {
    return 'mobile';
  }
  return 'desktop';
}

function makeVisitorHash(req) {
  const ip =
    (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
    req.ip ||
    '0.0.0.0';
  const ua = (req.headers['user-agent'] || '').toString().slice(0, 120);
  const day = new Date().toISOString().slice(0, 10);
  return crypto
    .createHash('sha256')
    .update(`${ip}|${ua}|${day}|${String(config.jwt?.secret || 'kitaab').slice(0, 8)}`)
    .digest('hex')
    .slice(0, 32);
}

analyticsRouter.post('/track', async (req, res) => {
  try {
    const rawType = String(req.body?.event_type || 'pageview').trim().toLowerCase();
    const eventType = ALLOWED_EVENTS.has(rawType) ? rawType : 'pageview';
    const rawSource = String(req.body?.source || 'web').trim().toLowerCase();
    const source = ALLOWED_SOURCES.has(rawSource) ? rawSource : 'web';
    const path = String(req.body?.path || '/')
      .trim()
      .split('?')[0]
      .slice(0, 180) || '/';
    const referrer = String(req.body?.referrer || '')
      .trim()
      .slice(0, 255);
    const visitorHash = makeVisitorHash(req);
    const deviceType = detectDevice(req.headers['user-agent']);

    await query(
      `INSERT INTO kitaab.page_events (event_type, path, source, referrer, visitor_hash, device_type)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [eventType, path, source, referrer, visitorHash, deviceType]
    );
    return res.status(202).json({ status: 'success' });
  } catch (e) {
    console.error('track error:', e.message || e);
    return res.status(202).json({ status: 'success' });
  }
});

analyticsRouter.get('/public-config', (_req, res) => {
  return res.json({
    status: 'success',
    google_client_id: config.googleClientId || null,
  });
});

analyticsRouter.post('/leads/google', async (req, res) => {
  try {
    if (!config.googleClientId) {
      return res.status(503).json({ status: 'error', message: 'Google Sign-In is not configured yet' });
    }
    const credential = String(req.body?.credential || '').trim();
    if (!credential || credential.length > 4096) {
      return res.status(400).json({ status: 'error', message: 'Missing Google credential' });
    }

    const verifyUrl = `https://oauth2.googleapis.com/tokeninfo?id_token=${encodeURIComponent(credential)}`;
    const verifyRes = await fetch(verifyUrl);
    if (!verifyRes.ok) {
      return res.status(401).json({ status: 'error', message: 'Invalid Google token' });
    }
    const info = await verifyRes.json();
    if (info.aud !== config.googleClientId) {
      return res.status(401).json({ status: 'error', message: 'Google token audience mismatch' });
    }
    if (String(info.email_verified) !== 'true' || !info.email) {
      return res.status(401).json({ status: 'error', message: 'Google email not verified' });
    }

    const email = String(info.email).trim().toLowerCase().slice(0, 255);
    const name = String(info.name || email.split('@')[0] || '').trim().slice(0, 255);
    const picture = String(info.picture || '').trim().slice(0, 500);
    const sub = String(info.sub || '').trim().slice(0, 64);
    const source = String(req.body?.source || 'one_tap').trim().slice(0, 40);
    const leadPath = String(req.body?.path || '/').trim().split('?')[0].slice(0, 180) || '/';
    const ip =
      (req.headers['x-forwarded-for'] || '').toString().split(',')[0].trim() ||
      req.ip ||
      '';

    const existing = await query(
      `SELECT id FROM kitaab.google_leads WHERE LOWER(email) = LOWER(?) LIMIT 1`,
      [email]
    );

    let leadId;
    if (existing.length) {
      leadId = existing[0].id;
      await query(
        `UPDATE kitaab.google_leads
         SET name = COALESCE(NULLIF(?, ''), name),
             picture = COALESCE(NULLIF(?, ''), picture),
             google_sub = COALESCE(NULLIF(?, ''), google_sub),
             source = ?,
             path = ?,
             ip_address = ?,
             visits_count = visits_count + 1,
             last_seen_at = NOW()
         WHERE id = ?`,
        [name, picture, sub, source, leadPath, ip, leadId]
      );
    } else {
      const inserted = await query(
        `INSERT INTO kitaab.google_leads (google_sub, email, name, picture, source, path, ip_address)
         VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
        [sub, email, name, picture, source, leadPath, ip]
      );
      leadId = inserted[0]?.id || null;
    }

    await logAudit(req, {
      actorType: 'lead',
      actorId: leadId,
      actorName: email,
      action: 'GOOGLE_LEAD_CAPTURED',
      entityType: 'google_lead',
      entityId: leadId,
      details: { email, name, source, path: leadPath },
    });

    return res.json({
      status: 'success',
      lead: { id: leadId, email, name, picture },
    });
  } catch (e) {
    console.error('google lead error:', e.message || e);
    return res.status(500).json({ status: 'error', message: 'Failed to process Google Sign-In' });
  }
});

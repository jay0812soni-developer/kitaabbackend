import crypto from 'crypto';
import { Router } from 'express';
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
    .update(`${ip}|${ua}|${day}|${config.jwtSecret.slice(0, 8)}`)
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

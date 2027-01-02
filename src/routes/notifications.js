import { Router } from 'express';
import { requireJeweller } from '../auth.js';
import { query } from '../db.js';
import { getJob } from '../jobs.js';
import { getVapidPublicKey } from '../webPush.js';

export const notificationsRouter = Router();
notificationsRouter.use(requireJeweller);

notificationsRouter.get('/vapid-public-key', async (_req, res) => {
  try {
    const publicKey = await getVapidPublicKey();
    return res.json({ status: 'success', publicKey });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load VAPID key' });
  }
});

notificationsRouter.post('/subscribe', async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const sub = req.body?.subscription || req.body;
    const endpoint = String(sub?.endpoint || '').trim();
    const p256dh = String(sub?.keys?.p256dh || '').trim();
    const auth = String(sub?.keys?.auth || '').trim();
    if (!endpoint || !p256dh || !auth) {
      return res.status(400).json({ status: 'error', message: 'Invalid push subscription' });
    }
    const ua = String(req.headers['user-agent'] || '').slice(0, 250);
    await query(
      `INSERT INTO kitaab.push_subscriptions (jeweller_id, endpoint, p256dh, auth, user_agent, updated_at)
       VALUES (?, ?, ?, ?, ?, NOW())
       ON CONFLICT (endpoint) DO UPDATE
       SET jeweller_id = EXCLUDED.jeweller_id,
           p256dh = EXCLUDED.p256dh,
           auth = EXCLUDED.auth,
           user_agent = EXCLUDED.user_agent,
           updated_at = NOW()`,
      [jid, endpoint, p256dh, auth, ua]
    );
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save push subscription' });
  }
});

notificationsRouter.post('/unsubscribe', async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const endpoint = String(req.body?.endpoint || '').trim();
    if (endpoint) {
      await query(
        'DELETE FROM kitaab.push_subscriptions WHERE jeweller_id = ? AND endpoint = ?',
        [jid, endpoint]
      );
    }
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to unsubscribe' });
  }
});

notificationsRouter.post('/device-token', async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const fcmToken = String(req.body?.fcm_token || '').trim();
    const platform = String(req.body?.platform || 'android').trim().slice(0, 24) || 'android';
    if (!fcmToken) {
      return res.status(400).json({ status: 'error', message: 'fcm_token required' });
    }
    await query(
      `INSERT INTO kitaab.device_push_tokens (jeweller_id, fcm_token, platform, updated_at)
       VALUES (?, ?, ?, NOW())
       ON CONFLICT (fcm_token) DO UPDATE
       SET jeweller_id = EXCLUDED.jeweller_id,
           platform = EXCLUDED.platform,
           updated_at = NOW()`,
      [jid, fcmToken, platform]
    );
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to save device token' });
  }
});

notificationsRouter.get('/', async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const rows = await query(
      `SELECT id, jeweller_id, title, body, kind, is_read, created_at
       FROM kitaab.notifications
       WHERE jeweller_id IS NULL OR jeweller_id = ?
       ORDER BY created_at DESC, id DESC
       LIMIT 40`,
      [jid]
    );
    const unread = rows.filter((r) => !r.is_read).length;
    return res.json({ status: 'success', unread, notifications: rows });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to load notifications' });
  }
});

notificationsRouter.post('/read', async (req, res) => {
  try {
    const jid = req.jeweller.sub;
    const id = req.body?.id ? Number(req.body.id) : null;
    if (id) {
      await query(
        'UPDATE kitaab.notifications SET is_read = TRUE WHERE id = ? AND (jeweller_id = ? OR jeweller_id IS NULL)',
        [id, jid]
      );
    } else {
      await query(
        'UPDATE kitaab.notifications SET is_read = TRUE WHERE jeweller_id = ? AND is_read = FALSE',
        [jid]
      );
    }
    return res.json({ status: 'success' });
  } catch (e) {
    console.error(e);
    return res.status(500).json({ status: 'error', message: 'Failed to mark read' });
  }
});

notificationsRouter.get('/jobs/:id', async (req, res) => {
  const job = await getJob(String(req.params.id || ''));
  if (!job || Number(job.jeweller_id) !== Number(req.jeweller.sub)) {
    return res.status(404).json({ status: 'error', message: 'Job not found' });
  }
  return res.json({ status: 'success', job });
});

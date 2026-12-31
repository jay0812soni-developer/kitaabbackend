import { createRequire } from 'module';
import { pool } from './db.js';

const require = createRequire(import.meta.url);
const webpush = require('web-push');

let _vapidKeys = null;
let _vapidConfigured = false;

async function ensureVapidKeys() {
  if (_vapidKeys && _vapidConfigured) return _vapidKeys;

  const envPub = process.env.VAPID_PUBLIC_KEY?.trim();
  const envPriv = process.env.VAPID_PRIVATE_KEY?.trim();
  const subject = process.env.VAPID_SUBJECT?.trim() || 'mailto:support@jeweller-ledger.shop';

  if (envPub && envPriv) {
    _vapidKeys = { publicKey: envPub, privateKey: envPriv };
    webpush.setVapidDetails(subject, envPub, envPriv);
    _vapidConfigured = true;
    return _vapidKeys;
  }

  const client = await pool.connect();
  try {
    const res = await client.query(
      'SELECT vapid_public_key, vapid_private_key FROM kitaab.app_config WHERE id = 1 LIMIT 1'
    );
    let pub = res.rows[0]?.vapid_public_key || '';
    let priv = res.rows[0]?.vapid_private_key || '';
    if (!pub || !priv) {
      const generated = webpush.generateVAPIDKeys();
      pub = generated.publicKey;
      priv = generated.privateKey;
      await client.query(
        `UPDATE kitaab.app_config
         SET vapid_public_key = $1, vapid_private_key = $2
         WHERE id = 1`,
        [pub, priv]
      );
    }
    _vapidKeys = { publicKey: pub, privateKey: priv };
    webpush.setVapidDetails(subject, pub, priv);
    _vapidConfigured = true;
    return _vapidKeys;
  } finally {
    client.release();
  }
}

export async function getVapidPublicKey() {
  const keys = await ensureVapidKeys();
  return keys.publicKey;
}

/**
 * Sends a Web Push notification to a specific jeweller (or all subscribed jewellers if jewellerId is null).
 * Automatically removes expired/unsubscribed endpoints (404/410).
 */
export async function sendWebPushToJeweller(jewellerId, { title, body, url = '/', tag = 'kitaab-alert' }) {
  try {
    await ensureVapidKeys();
    const { rows } = jewellerId
      ? await pool.query(
          'SELECT id, endpoint, p256dh, auth FROM kitaab.push_subscriptions WHERE jeweller_id = $1',
          [jewellerId]
        )
      : await pool.query('SELECT id, endpoint, p256dh, auth FROM kitaab.push_subscriptions');

    if (!rows.length) return { sent: 0 };

    const payload = JSON.stringify({
      title: String(title || 'KITAAB'),
      body: String(body || ''),
      url: String(url || '/'),
      tag: String(tag || 'kitaab-alert'),
    });

    let sent = 0;
    const staleIds = [];

    await Promise.all(
      rows.map(async (sub) => {
        try {
          await webpush.sendNotification(
            {
              endpoint: sub.endpoint,
              keys: { p256dh: sub.p256dh, auth: sub.auth },
            },
            payload,
            { TTL: 86400 }
          );
          sent += 1;
        } catch (err) {
          const code = err?.statusCode || 0;
          if (code === 404 || code === 410) {
            staleIds.push(sub.id);
          }
        }
      })
    );

    if (staleIds.length) {
      await pool.query(
        'DELETE FROM kitaab.push_subscriptions WHERE id = ANY($1::bigint[])',
        [staleIds]
      );
    }
    return { sent };
  } catch (e) {
    console.warn('WebPush dispatch error:', e.message);
    return { sent: 0 };
  }
}

export async function sendWebPushToAdmin({ title, body, url = '/admin/dashboard.html', tag = 'kitaab-admin-alert' }) {
  try {
    await ensureVapidKeys();
    const { rows } = await pool.query('SELECT id, endpoint, p256dh, auth FROM kitaab.admin_push_subscriptions');
    if (!rows.length) return { sent: 0 };

    const payload = JSON.stringify({
      title: String(title || 'KITAAB Admin Alert'),
      body: String(body || ''),
      url: String(url || '/admin/dashboard.html'),
      tag: String(tag || 'kitaab-admin-alert'),
    });

    let sent = 0;
    const staleIds = [];
    await Promise.all(
      rows.map(async (sub) => {
        try {
          await webpush.sendNotification(
            { endpoint: sub.endpoint, keys: { p256dh: sub.p256dh, auth: sub.auth } },
            payload,
            { TTL: 86400 }
          );
          sent += 1;
        } catch (err) {
          const code = err?.statusCode || 0;
          if (code === 404 || code === 410) staleIds.push(sub.id);
        }
      })
    );
    if (staleIds.length) {
      await pool.query(
        'DELETE FROM kitaab.admin_push_subscriptions WHERE id = ANY($1::bigint[])',
        [staleIds]
      );
    }
    return { sent };
  } catch (e) {
    console.warn('Admin WebPush dispatch error:', e.message);
    return { sent: 0 };
  }
}

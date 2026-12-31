import { pool } from './db.js';
import { sendWebPushToJeweller } from './webPush.js';

export const BEHAVIORAL_TRIGGERS = {
  milestone_1: {
    title: 'Pehla kadam, pakka hisaab! 🎉⚖️',
    body: 'Badhai ho Sethji! Aapki pehli entry cloud par safe hai. Ab har sauda bas 5 second ka khel hai.',
  },
  milestone_10: {
    title: '10 entries pure! Calculator ko chhutti dein? 🧮👋',
    body: 'Aapne 10 saude bina kisi jhanjhat ke record kar liye hain. Apni poori dukaan ka live net balance check karein!',
  },
  milestone_50: {
    title: '50 Not Out, Sethji! Century ki taiyari? 🏏🪙',
    body: '50 transactions cloud par 100% surakshit! KITAAB ab aapki dukaan ka asli digital munim ban chuka hai.',
  },
  milestone_100: {
    title: '100 Saude = 100% Bharosa! 🏆✨',
    body: 'Aap KITAAB ke top smart vyapariyon mein shaamil ho gaye hain. Apne hisaab ka summary statement export karke dekhein!',
  },
  first_statement_shared: {
    title: 'Wah Sethji! Ekdum pro level vasooli 📲💸',
    body: 'Pehla PDF statement share ho gaya! Clean hisaab dekh kar ab grahak bhi time par payment karega.',
  },
  offline_queue_synced: {
    title: 'Network wapas aaya, aur aapka hisaab bhi sync ho gaya! 📶✅',
    body: 'Offline mein daali gayi saari Gold, Silver aur Cash entries ab cloud par 100% safe hain.',
  },
  high_value_udhar: {
    title: 'Bada sauda, pakka record! 🤝💎',
    body: 'Badi Udhar entry safe ho gayi hai. Grahak ko confirmation ke liye turant WhatsApp par statement bhejein?',
  },
  security_nudge_5tx: {
    title: 'Tijori khuli toh nahi chhodte na, Sethji? 🔐👀',
    body: 'Aapke khate mein entries badh rahi hain—apne hisaab ko surakshit rakhne ke liye security recovery abhi set karein.',
  },
  customer_settled_zero: {
    title: 'Hisaab barabar, tension khatam! 🤝✨',
    body: 'Is grahak ka Jama-Udhar 0 ho gaya hai. Ek "No Dues" summary bhej kar rishta aur pakka karein!',
  },
  customer_no_tx_2h: {
    title: 'Grahak ka naam likh liya, par sauda baaki hai? ✍️',
    body: 'Bas 10 second aur—is grahak ki pehli Jama ya Udhar entry daal kar khata shuru karein!',
  },
  statement_previewed_not_shared: {
    title: 'Statement ban gaya, par bheja nahi? 📤',
    body: 'Ek tap aur, Sethji! WhatsApp par statement bhej dein taaki payment reminder mein deri na ho.',
  },
};

async function queueTrigger(client, jewellerId, triggerKey, delayMinutes = 5) {
  const tpl = BEHAVIORAL_TRIGGERS[triggerKey];
  if (!tpl) return;
  await client.query(
    `INSERT INTO kitaab.behavioral_trigger_logs (jeweller_id, trigger_key, title, body, status, deliver_at)
     VALUES ($1, $2, $3, $4, 'pending', NOW() + ($5 || ' minutes')::interval)
     ON CONFLICT (jeweller_id, trigger_key) DO NOTHING`,
    [jewellerId, triggerKey, tpl.title, tpl.body, String(delayMinutes)]
  );
}

/**
 * Called asynchronously after a transaction is saved.
 * Schedules milestones (5-min delay) and micro-behavior triggers.
 */
export async function onTransactionCreated({ jewellerId, customerId, transaction }) {
  const client = await pool.connect();
  try {
    const countRes = await client.query(
      'SELECT COUNT(*)::int AS c FROM kitaab.transactions WHERE jeweller_id = $1',
      [jewellerId]
    );
    const txCount = countRes.rows[0]?.c || 0;

    if (txCount === 1) await queueTrigger(client, jewellerId, 'milestone_1', 5);
    else if (txCount === 10) await queueTrigger(client, jewellerId, 'milestone_10', 5);
    else if (txCount === 50) await queueTrigger(client, jewellerId, 'milestone_50', 5);
    else if (txCount === 100) await queueTrigger(client, jewellerId, 'milestone_100', 5);

    if (txCount >= 5) {
      const secRes = await client.query(
        'SELECT security_question FROM kitaab.jewellers WHERE id = $1 LIMIT 1',
        [jewellerId]
      );
      const q = String(secRes.rows[0]?.security_question || '').trim();
      if (!q) {
        await queueTrigger(client, jewellerId, 'security_nudge_5tx', 5);
      }
    }

    const type = String(transaction?.type || '');
    const category = String(transaction?.category || '');
    const amount = Number(transaction?.amount || 0);
    const fine = Number(transaction?.fine || 0);
    const weight = Number(transaction?.weight || 0);

    if (type === 'udhar' && (amount >= 50000 || (category === 'gold' && (fine >= 10 || weight >= 10)))) {
      await queueTrigger(client, jewellerId, 'high_value_udhar', 5);
    }

    // Check if customer's net balance settled to zero
    const balRes = await client.query(
      `SELECT
         COALESCE(SUM(CASE WHEN type = 'jama' THEN fine ELSE -fine END), 0) AS net_fine,
         COALESCE(SUM(CASE WHEN type = 'jama' THEN weight ELSE -weight END), 0) AS net_weight,
         COALESCE(SUM(CASE WHEN type = 'jama' THEN amount ELSE -amount END), 0) AS net_amount
       FROM kitaab.transactions
       WHERE jeweller_id = $1 AND customer_id = $2`,
      [jewellerId, customerId]
    );
    const b = balRes.rows[0];
    if (
      b &&
      Math.abs(Number(b.net_fine)) < 0.001 &&
      Math.abs(Number(b.net_weight)) < 0.001 &&
      Math.abs(Number(b.net_amount)) < 0.01
    ) {
      await queueTrigger(client, jewellerId, 'customer_settled_zero', 5);
    }
  } catch (e) {
    console.warn('Behavioral tx trigger error:', e.message);
  } finally {
    client.release();
  }
}

export async function onStatementShared(jewellerId) {
  const client = await pool.connect();
  try {
    await queueTrigger(client, jewellerId, 'first_statement_shared', 0);
  } catch (e) {
    console.warn('Behavioral share trigger error:', e.message);
  } finally {
    client.release();
  }
}

/**
 * Periodic sweep:
 * 1. Queues "Customer Added, 0 Transactions After 2 Hours"
 * 2. Delivers pending behavioral notifications whose deliver_at <= NOW(),
 *    enforcing a strict cap of max 2 behavioral notifications per IST day per user.
 */
export async function runBehavioralTriggerSweep() {
  const client = await pool.connect();
  let sentCount = 0;
  try {
    const lockRes = await client.query('SELECT pg_try_advisory_lock(77441200) AS ok');
    if (!lockRes.rows[0]?.ok) return { skipped: true, sent: 0 };

    try {
      // 1. Friction trigger: customer added >= 2 hours ago, still 0 transactions
      const { rows: idleCusts } = await client.query(`
        SELECT DISTINCT c.jeweller_id
        FROM kitaab.customers c
        LEFT JOIN kitaab.transactions t
          ON t.customer_id = c.id AND t.jeweller_id = c.jeweller_id
        WHERE c.created_at <= NOW() - INTERVAL '2 hours'
          AND c.created_at >= NOW() - INTERVAL '48 hours'
          AND t.id IS NULL
      `);
      for (const row of idleCusts) {
        await queueTrigger(client, row.jeweller_id, 'customer_no_tx_2h', 0);
      }

      // 2. Count behavioral notifications already sent today (IST) per jeweller
      const { rows: todayCounts } = await client.query(`
        SELECT jeweller_id, COUNT(*)::int AS cnt
        FROM kitaab.behavioral_trigger_logs
        WHERE status = 'sent'
          AND (sent_at AT TIME ZONE 'Asia/Kolkata')::date = (NOW() AT TIME ZONE 'Asia/Kolkata')::date
        GROUP BY jeweller_id
      `);
      const dailyMap = new Map(todayCounts.map((r) => [String(r.jeweller_id), r.cnt]));

      // 3. Deliver due pending behavioral notifications (max 2/day/user)
      const { rows: pending } = await client.query(`
        SELECT id, jeweller_id, trigger_key, title, body
        FROM kitaab.behavioral_trigger_logs
        WHERE status = 'pending' AND deliver_at <= NOW()
        ORDER BY deliver_at ASC, id ASC
        LIMIT 200
      `);

      for (const item of pending) {
        const jKey = String(item.jeweller_id);
        const sentToday = dailyMap.get(jKey) || 0;
        if (sentToday >= 2) {
          continue; // Daily frequency cap reached for this jeweller
        }

        const upd = await client.query(
          `UPDATE kitaab.behavioral_trigger_logs
           SET status = 'sent', sent_at = NOW()
           WHERE id = $1 AND status = 'pending'
           RETURNING id`,
          [item.id]
        );
        if (upd.rowCount > 0) {
          await client.query(
            `INSERT INTO kitaab.notifications (jeweller_id, title, body, kind)
             VALUES ($1, $2, $3, 'behavioral')`,
            [item.jeweller_id, item.title, item.body]
          );
          sendWebPushToJeweller(item.jeweller_id, {
            title: item.title,
            body: item.body,
            tag: `kitaab-behav-${item.trigger_key}`,
          }).catch(() => {});
          dailyMap.set(jKey, sentToday + 1);
          sentCount += 1;
        }
      }

      return { skipped: false, sent: sentCount };
    } finally {
      await client.query('SELECT pg_advisory_unlock(77441200)').catch(() => {});
    }
  } finally {
    client.release();
  }
}

let _timer = null;

export function startBehavioralTriggerScheduler() {
  if (_timer) return;
  setTimeout(() => {
    runBehavioralTriggerSweep().catch((e) => console.warn('Behavioral sweep error:', e.message));
  }, 20000);
  _timer = setInterval(() => {
    runBehavioralTriggerSweep().catch((e) => console.warn('Behavioral sweep error:', e.message));
  }, 2 * 60 * 1000);
  if (typeof _timer.unref === 'function') _timer.unref();
}

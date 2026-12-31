import { pool } from './db.js';
import { sendWebPushToJeweller } from './webPush.js';

export const DRIP_STEPS = [
  {
    key: 'day_0',
    dayOffset: 0,
    minMinutesAfterSignup: 15,
    istHour: 0,
    istMinute: 0,
    requireLowTx: true, // Skip if >= 3 transactions
    requireInactiveHours: 0,
    title: 'Shubh aarambh, Sethji! 🙏✨',
    body: 'Dukaan ka digital khata ready hai—apne pehle grahak ki Gold, Silver ya Cash entry daal kar shuruat karein!',
  },
  {
    key: 'day_1',
    dayOffset: 1,
    minMinutesAfterSignup: 0,
    istHour: 10,
    istMinute: 30,
    requireLowTx: false,
    requireInactiveHours: 0,
    title: 'Subah ka pehla sauda = Pakka hisaab ⚖️',
    body: 'Gross weight ho ya Fine weight, calculator chhodo aur KITAAB par 5 second mein net balance dekho!',
  },
  {
    key: 'day_2',
    dayOffset: 2,
    minMinutesAfterSignup: 0,
    istHour: 15,
    istMinute: 0,
    requireLowTx: false,
    requireInactiveHours: 0,
    title: '"Kal bhejta hoon" ka pakka ilaaj 💸',
    body: 'Kisi bhi grahak ka khata kholo aur 2 tap mein clean PDF statement WhatsApp par bhej kar udhari clear karo.',
  },
  {
    key: 'day_3',
    dayOffset: 3,
    minMinutesAfterSignup: 0,
    istHour: 18,
    istMinute: 30,
    requireLowTx: false,
    requireInactiveHours: 0,
    title: 'Dukaan ke andar network kamzor hai? 📶',
    body: 'Koi tension nahi, Sethji! KITAAB offline bhi entries save karta hai aur internet aate hi auto-sync kar deta hai.',
  },
  {
    key: 'day_4',
    dayOffset: 4,
    minMinutesAfterSignup: 0,
    istHour: 11,
    istMinute: 0,
    requireLowTx: false,
    requireInactiveHours: 0,
    title: 'Chai gire ya phone badle, hisaab 100% safe! ☁️🔐',
    body: 'Aapka poora khata cloud par surakshit hai. Extra safety ke liye apna 6-digit passcode lock zaroor set karein!',
  },
  {
    key: 'day_5',
    dayOffset: 5,
    minMinutesAfterSignup: 0,
    istHour: 20,
    istMinute: 30,
    requireLowTx: false,
    requireInactiveHours: 0,
    title: 'Shutter down karne se pehle 10-second check 🔒',
    body: 'Aaj kitna Sona, Chandi aur Cash Jama-Udhar hua? Poori dukaan ka live net balance ek hi screen par dekhein.',
  },
  {
    key: 'day_6',
    dayOffset: 6,
    minMinutesAfterSignup: 0,
    istHour: 10,
    istMinute: 15,
    requireLowTx: true, // Also triggers if inactive >= 48h
    requireInactiveHours: 48,
    title: 'Sethji, lal diary ka moh abhi tak nahi chhuta? 📕👀',
    body: 'Ek hafta ho gaya! Aaj ke saare saude KITAAB mein daalein aur bina kisi calculation error ke dhandha chalayein.',
  },
];

function getIstParts(date = new Date()) {
  const istMs = date.getTime() + 330 * 60 * 1000;
  const d = new Date(istMs);
  return {
    year: d.getUTCFullYear(),
    month: d.getUTCMonth(),
    day: d.getUTCDate(),
    hour: d.getUTCHours(),
    minute: d.getUTCMinutes(),
    dayStartUtcMs: Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()) - 330 * 60 * 1000,
  };
}

/**
 * Evaluates all jewellers signed up within the last 10 days and sends any due
 * 7-day onboarding drip notifications (idempotent via kitaab.onboarding_drip_logs).
 */
export async function runOnboardingDripSweep() {
  const client = await pool.connect();
  let sentCount = 0;
  try {
    // Advisory lock prevents duplicate work across cluster workers
    const lockRes = await client.query('SELECT pg_try_advisory_lock(77441199) AS ok');
    if (!lockRes.rows[0]?.ok) {
      return { skipped: true, sent: 0 };
    }

    try {
      const now = new Date();
      const nowIst = getIstParts(now);

      const { rows: jewellers } = await client.query(`
        SELECT
          j.id,
          j.created_at,
          COALESCE(t.tx_count, 0)::int AS tx_count,
          t.last_tx_at
        FROM kitaab.jewellers j
        LEFT JOIN (
          SELECT jeweller_id, COUNT(*) AS tx_count, MAX(created_at) AS last_tx_at
          FROM kitaab.transactions
          GROUP BY jeweller_id
        ) t ON t.jeweller_id = j.id
        WHERE j.created_at >= NOW() - INTERVAL '10 days'
      `);

      if (!jewellers.length) return { skipped: false, sent: 0 };

      const { rows: logs } = await client.query(`
        SELECT jeweller_id, step_key
        FROM kitaab.onboarding_drip_logs
        WHERE created_at >= NOW() - INTERVAL '14 days'
      `);
      const sentSet = new Set(logs.map((r) => `${r.jeweller_id}:${r.step_key}`));

      for (const j of jewellers) {
        const signupDate = new Date(j.created_at);
        const signupIst = getIstParts(signupDate);
        const daysSinceSignup = Math.floor(
          (nowIst.dayStartUtcMs - signupIst.dayStartUtcMs) / 86400000
        );
        const minsSinceSignup = (now.getTime() - signupDate.getTime()) / 60000;
        const lastActivity = j.last_tx_at ? new Date(j.last_tx_at) : signupDate;
        const inactiveHours = (now.getTime() - lastActivity.getTime()) / 3600000;

        for (const step of DRIP_STEPS) {
          const logKey = `${j.id}:${step.key}`;
          if (sentSet.has(logKey)) continue;

          if (daysSinceSignup < step.dayOffset) continue;
          if (step.minMinutesAfterSignup && minsSinceSignup < step.minMinutesAfterSignup) {
            continue;
          }

          // Check IST time window on the target day (or any subsequent day)
          if (daysSinceSignup === step.dayOffset && (step.istHour > 0 || step.istMinute > 0)) {
            const nowMins = nowIst.hour * 60 + nowIst.minute;
            const targetMins = step.istHour * 60 + step.istMinute;
            if (nowMins < targetMins) continue;
          }

          // Conditional suppression (Pro-Tip):
          // Day 0 skips if >= 3 tx; Day 6 triggers if < 3 tx OR inactive >= 48h.
          if (step.key === 'day_0' && j.tx_count >= 3) {
            // Mark skipped so we don't re-evaluate forever
            await client.query(
              `INSERT INTO kitaab.onboarding_drip_logs (jeweller_id, step_key, status)
               VALUES ($1, $2, 'skipped')
               ON CONFLICT (jeweller_id, step_key) DO NOTHING`,
              [j.id, step.key]
            );
            sentSet.add(logKey);
            continue;
          }
          if (step.key === 'day_6' && j.tx_count >= 3 && inactiveHours < step.requireInactiveHours) {
            await client.query(
              `INSERT INTO kitaab.onboarding_drip_logs (jeweller_id, step_key, status)
               VALUES ($1, $2, 'skipped')
               ON CONFLICT (jeweller_id, step_key) DO NOTHING`,
              [j.id, step.key]
            );
            sentSet.add(logKey);
            continue;
          }

          const ins = await client.query(
            `INSERT INTO kitaab.onboarding_drip_logs (jeweller_id, step_key, status)
             VALUES ($1, $2, 'sent')
             ON CONFLICT (jeweller_id, step_key) DO NOTHING
             RETURNING id`,
            [j.id, step.key]
          );
          if (ins.rowCount > 0) {
            await client.query(
              `INSERT INTO kitaab.notifications (jeweller_id, title, body, kind)
               VALUES ($1, $2, $3, 'onboarding')`,
              [j.id, step.title, step.body]
            );
            sendWebPushToJeweller(j.id, {
              title: step.title,
              body: step.body,
              tag: `kitaab-drip-${step.key}`,
            }).catch(() => {});
            sentSet.add(logKey);
            sentCount += 1;
          }
        }
      }

      return { skipped: false, sent: sentCount };
    } finally {
      await client.query('SELECT pg_advisory_unlock(77441199)').catch(() => {});
    }
  } finally {
    client.release();
  }
}

let _timer = null;

export function startOnboardingDripScheduler() {
  if (_timer) return;
  // Initial sweep 15s after boot, then every 5 minutes
  setTimeout(() => {
    runOnboardingDripSweep().catch((e) => console.warn('Onboarding drip sweep error:', e.message));
  }, 15000);
  _timer = setInterval(() => {
    runOnboardingDripSweep().catch((e) => console.warn('Onboarding drip sweep error:', e.message));
  }, 5 * 60 * 1000);
  if (typeof _timer.unref === 'function') _timer.unref();
}

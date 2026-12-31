import { pool } from './db.js';

/** Idempotent column/index extras for modern recovery lockout */
export async function ensureSchemaExtras() {
  const client = await pool.connect();
  try {
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS recovery_fails INT NOT NULL DEFAULT 0
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_jewellers_lower_name
      ON kitaab.jewellers (LOWER(name))
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_customers_jeweller_id
      ON kitaab.customers (jeweller_id)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_transactions_jeweller_date
      ON kitaab.transactions (jeweller_id, date DESC)
    `);
    await client.query(`
      ALTER TABLE kitaab.customers
      ADD COLUMN IF NOT EXISTS client_id VARCHAR(64)
    `);
    await client.query(`
      ALTER TABLE kitaab.transactions
      ADD COLUMN IF NOT EXISTS client_id VARCHAR(64)
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_customers_jeweller_client_id
      ON kitaab.customers (jeweller_id, client_id)
      WHERE client_id IS NOT NULL
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ALTER COLUMN birth_month TYPE VARCHAR(255)
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_transactions_jeweller_client_id
      ON kitaab.transactions (jeweller_id, client_id)
      WHERE client_id IS NOT NULL
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.app_config (
        id INT PRIMARY KEY DEFAULT 1,
        latest_version_code INT NOT NULL DEFAULT 10006,
        latest_version_name VARCHAR(32) NOT NULL DEFAULT '1.1.3',
        min_supported_version_code INT NOT NULL DEFAULT 10004,
        force_update BOOLEAN NOT NULL DEFAULT FALSE,
        release_notes TEXT NOT NULL DEFAULT '',
        play_store_url TEXT NOT NULL DEFAULT 'https://play.google.com/store/apps/details?id=com.jeweller.ledger',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      INSERT INTO kitaab.app_config (id, latest_version_code, latest_version_name, min_supported_version_code, force_update, release_notes)
      VALUES (1, 10006, '1.1.3', 10004, FALSE, 'Offline-first ledger, improved View Ledger, biometric lock, and stability fixes.')
      ON CONFLICT (id) DO NOTHING
    `);
    await client.query(`
      ALTER TABLE kitaab.transactions
      ADD COLUMN IF NOT EXISTS remark TEXT NOT NULL DEFAULT ''
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.audit_logs (
        id BIGSERIAL PRIMARY KEY,
        actor_type VARCHAR(20) NOT NULL,
        actor_id BIGINT,
        actor_name VARCHAR(255) NOT NULL DEFAULT '',
        action VARCHAR(64) NOT NULL,
        entity_type VARCHAR(64),
        entity_id BIGINT,
        details JSONB,
        ip_address VARCHAR(64),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_audit_logs_actor_time
      ON kitaab.audit_logs (actor_id, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_audit_logs_action_time
      ON kitaab.audit_logs (action, created_at DESC)
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.notifications (
        id BIGSERIAL PRIMARY KEY,
        jeweller_id BIGINT DEFAULT NULL,
        title VARCHAR(180) NOT NULL,
        body TEXT NOT NULL,
        kind VARCHAR(40) NOT NULL DEFAULT 'info',
        is_read BOOLEAN NOT NULL DEFAULT FALSE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_notifications_jeweller
      ON kitaab.notifications (jeweller_id, created_at DESC)
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.page_events (
        id BIGSERIAL PRIMARY KEY,
        event_type VARCHAR(32) NOT NULL DEFAULT 'pageview',
        path VARCHAR(180) NOT NULL DEFAULT '/',
        source VARCHAR(40) NOT NULL DEFAULT 'web',
        referrer VARCHAR(255) NOT NULL DEFAULT '',
        visitor_hash VARCHAR(64) NOT NULL DEFAULT '',
        device_type VARCHAR(24) NOT NULL DEFAULT 'desktop',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_page_events_created
      ON kitaab.page_events (created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_page_events_type_created
      ON kitaab.page_events (event_type, created_at DESC)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_page_events_path_created
      ON kitaab.page_events (path, created_at DESC)
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.google_leads (
        id BIGSERIAL PRIMARY KEY,
        google_sub VARCHAR(64) NOT NULL DEFAULT '',
        email VARCHAR(255) NOT NULL,
        name VARCHAR(255) NOT NULL DEFAULT '',
        picture TEXT NOT NULL DEFAULT '',
        source VARCHAR(40) NOT NULL DEFAULT 'one_tap',
        path VARCHAR(180) NOT NULL DEFAULT '/',
        ip_address VARCHAR(64) NOT NULL DEFAULT '',
        visits_count INT NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_google_leads_email
      ON kitaab.google_leads (LOWER(email))
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS phone VARCHAR(20) NOT NULL DEFAULT ''
    `);
    await client.query(`
      ALTER TABLE kitaab.customers
      ADD COLUMN IF NOT EXISTS phone VARCHAR(20) NOT NULL DEFAULT ''
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_jewellers_phone
      ON kitaab.jewellers (phone)
      WHERE phone <> ''
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_customers_phone
      ON kitaab.customers (phone)
      WHERE phone <> ''
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.shared_links (
        id BIGSERIAL PRIMARY KEY,
        token VARCHAR(48) NOT NULL UNIQUE,
        jeweller_id BIGINT NOT NULL,
        customer_id BIGINT NOT NULL,
        transaction_id BIGINT DEFAULT NULL,
        scope VARCHAR(16) NOT NULL DEFAULT 'ledger',
        view_count INT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_shared_links_lookup
      ON kitaab.shared_links (jeweller_id, customer_id, transaction_id)
    `);
    await client.query(`
      ALTER TABLE kitaab.app_config
      ADD COLUMN IF NOT EXISTS require_phone_popup BOOLEAN NOT NULL DEFAULT TRUE
    `);
    await client.query(`
      ALTER TABLE kitaab.app_config
      ADD COLUMN IF NOT EXISTS phone_popup_mandatory BOOLEAN NOT NULL DEFAULT TRUE
    `);
    await client.query(`
      ALTER TABLE kitaab.app_config
      ADD COLUMN IF NOT EXISTS phone_popup_title VARCHAR(180) NOT NULL DEFAULT 'Add Your Mobile Number'
    `);
    await client.query(`
      ALTER TABLE kitaab.app_config
      ADD COLUMN IF NOT EXISTS phone_popup_message TEXT NOT NULL DEFAULT 'Please enter your 10-digit mobile number to secure your shop ledger and receive important updates.'
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.notification_presets (
        id BIGSERIAL PRIMARY KEY,
        category VARCHAR(64) NOT NULL DEFAULT 'Custom',
        title VARCHAR(180) NOT NULL,
        body TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    const presetCount = await client.query('SELECT COUNT(*)::int AS c FROM kitaab.notification_presets');
    if ((presetCount.rows[0]?.c || 0) === 0) {
      const seeds = [
        ['Pending Udhar', 'Sona chandi toh okay, par hisaab? 👀', 'Your Jama–Udhar ledger is waiting—settle it before "kal aana" becomes a permanent habit.'],
        ['Pending Udhar', 'Sethji, "Aaje rokda, kaale udhar" yaad chhe ne? 😉', 'Pending Jama-Udhar is piling up! Export a crisp PDF statement and send a gentle reminder right now.'],
        ['Pending Udhar', 'Vasooli time! Maal gaya, paisa kab aayega? 💸', 'Check your top pending Gold, Silver & Cash receivables on KITAAB before the customer forgets.'],
        ['Pending Udhar', 'Khaali vaada nahi, pakka hisaab! 🤝', 'Turn "ek-do din mein bhejta hoon" into instant settlement—share customer ledger summaries in 2 taps.'],
        ['Daily Opening & Closing', 'Jai Jinendra / Ram Ram Sethji! Dukaan khuli? 🙏✨', 'Start your day with Shubh Labh—check yesterday’s closing fine weight and live net balances first.'],
        ['Daily Opening & Closing', 'Shutter down karne se pehle ek last check! 🔒', 'Aaj ka poora Sona-Chandi aur Cash hisaab match hua? Close your counter stress-free with KITAAB.'],
        ['Daily Opening & Closing', 'Dhandho jor-shor ma, par entry baaki? ⚖️', 'Counter rush over? Log today’s Gross & Fine weight entries before heading home for dinner.'],
        ['Daily Opening & Closing', 'Subah ka pehla customer = Shubh Labh ✨', 'Agarbatti jalayi? Check! KITAAB khola? Let’s track today\'s sona-chandi like a pro.'],
        ['Cloud Backup & Safety', 'Lal chopda (red diary) ka zamana gaya, Sethji! 📕➡️☁️', 'Chai gire ya phone badle, aapka ek-ek gram ka hisaab KITAAB cloud par 100% safe hai.'],
        ['Cloud Backup & Safety', 'Tijori ke baad sabse safe jagah 🔐', 'Passcode lock + automatic cloud sync—your bullion and customer khata is guarded 24/7.'],
        ['Cloud Backup & Safety', 'Internet slow? Dhandho nahi rukega! 📶', 'Keep adding entries offline at the counter—KITAAB syncs everything automatically the second network returns.'],
        ['Inactive Win-Back', 'Sethji, itne din bina hisaab ke kaise chal raha hai? 🤔', 'Your KITAAB misses you! Come back and check your net Gold, Silver & Cash balances in seconds.'],
        ['Inactive Win-Back', 'Kahi wapas calculator aur rough paper par toh nahi aa gaye? 👀', 'Ditch the manual headache—log back into KITAAB and manage your entire shop like a smart vyapari.'],
        ['Inactive Win-Back', 'Aapka khata aapko yaad kar raha hai, Sethji! 💛', 'It’s been a while! Open KITAAB today and keep every tola and rupee accounted for.'],
      ];
      for (const [category, title, body] of seeds) {
        await client.query(
          'INSERT INTO kitaab.notification_presets (category, title, body) VALUES ($1, $2, $3)',
          [category, title, body]
        );
      }
    }
  } catch (e) {
    // TiDB / older PG may not support IF NOT EXISTS on ADD COLUMN
    try {
      await client.query(
        `ALTER TABLE kitaab.jewellers ADD COLUMN recovery_fails INT NOT NULL DEFAULT 0`
      );
    } catch (e2) {
      if (!String(e2.message || '').toLowerCase().includes('duplicate') &&
          !String(e2.message || '').toLowerCase().includes('already exists')) {
        console.warn('recovery_fails column:', e2.message);
      }
    }
  } finally {
    client.release();
  }
}

import { fallbackPool, pool } from './db.js';

/** Idempotent column/index extras for modern recovery lockout */
export async function ensureSchemaExtras() {
  await ensureSchemaExtrasOnPool(pool);
  if (fallbackPool) {
    try {
      await ensureSchemaExtrasOnPool(fallbackPool);
    } catch (e) {
      console.warn('Fallback DB schema init skipped:', e.message);
    }
  }
}

async function ensureSchemaExtrasOnPool(targetPool) {
  const client = await targetPool.connect();
  try {
    await client.query(`CREATE SCHEMA IF NOT EXISTS kitaab`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.jewellers (
        id SERIAL PRIMARY KEY,
        name VARCHAR(255) NOT NULL,
        passcode_hash VARCHAR(255) NOT NULL,
        birthdate DATE DEFAULT NULL,
        birth_month VARCHAR(255) DEFAULT NULL,
        lockout_time TIMESTAMPTZ DEFAULT NULL,
        session_token VARCHAR(255) DEFAULT NULL,
        security_question VARCHAR(255) DEFAULT NULL,
        security_answer VARCHAR(255) DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.customers (
        id SERIAL PRIMARY KEY,
        jeweller_id INT NOT NULL,
        name VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.transactions (
        id SERIAL PRIMARY KEY,
        jeweller_id INT NOT NULL,
        customer_id INT NOT NULL,
        type VARCHAR(10) NOT NULL CHECK (type IN ('jama', 'udhar')),
        category VARCHAR(10) NOT NULL CHECK (category IN ('gold', 'silver')),
        date DATE NOT NULL,
        fine DOUBLE PRECISION DEFAULT 0,
        weight DOUBLE PRECISION DEFAULT 0,
        amount DOUBLE PRECISION DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.admins (
        id SERIAL PRIMARY KEY,
        username VARCHAR(100) NOT NULL UNIQUE,
        password_hash VARCHAR(255) NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS recovery_fails INT NOT NULL DEFAULT 0
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS entity_type VARCHAR(24) NOT NULL DEFAULT 'jeweller'
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS track_metals BOOLEAN NOT NULL DEFAULT TRUE
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS profile_photo_url TEXT NOT NULL DEFAULT ''
    `);
    await client.query(`
      ALTER TABLE kitaab.jewellers
      ADD COLUMN IF NOT EXISTS entity_confirmed BOOLEAN NOT NULL DEFAULT FALSE
    `);
    try {
      await client.query(`ALTER TABLE kitaab.transactions DROP CONSTRAINT IF EXISTS transactions_category_check`);
      await client.query(`ALTER TABLE kitaab.transactions ADD CONSTRAINT transactions_category_check CHECK (category IN ('gold', 'silver', 'cash'))`);
    } catch (eCat) {
      console.warn('transactions category constraint update:', eCat.message);
    }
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
      ALTER TABLE kitaab.app_config
      ADD COLUMN IF NOT EXISTS vapid_public_key TEXT NOT NULL DEFAULT ''
    `);
    await client.query(`
      ALTER TABLE kitaab.app_config
      ADD COLUMN IF NOT EXISTS vapid_private_key TEXT NOT NULL DEFAULT ''
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.push_subscriptions (
        id BIGSERIAL PRIMARY KEY,
        jeweller_id BIGINT NOT NULL,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent VARCHAR(255) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_push_subscriptions_jeweller
      ON kitaab.push_subscriptions (jeweller_id)
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.device_push_tokens (
        id BIGSERIAL PRIMARY KEY,
        jeweller_id BIGINT NOT NULL,
        fcm_token TEXT NOT NULL UNIQUE,
        platform VARCHAR(24) NOT NULL DEFAULT 'android',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.admin_push_subscriptions (
        id BIGSERIAL PRIMARY KEY,
        admin_id BIGINT NOT NULL DEFAULT 1,
        endpoint TEXT NOT NULL UNIQUE,
        p256dh TEXT NOT NULL,
        auth TEXT NOT NULL,
        user_agent VARCHAR(255) NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.admin_incidents (
        id BIGSERIAL PRIMARY KEY,
        severity VARCHAR(16) NOT NULL DEFAULT 'warning',
        category VARCHAR(48) NOT NULL DEFAULT 'system',
        title VARCHAR(180) NOT NULL,
        message TEXT NOT NULL,
        meta JSONB DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.onboarding_drip_logs (
        id BIGSERIAL PRIMARY KEY,
        jeweller_id BIGINT NOT NULL,
        step_key VARCHAR(24) NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'sent',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (jeweller_id, step_key)
      )
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS kitaab.behavioral_trigger_logs (
        id BIGSERIAL PRIMARY KEY,
        jeweller_id BIGINT NOT NULL,
        trigger_key VARCHAR(48) NOT NULL,
        title VARCHAR(180) NOT NULL,
        body TEXT NOT NULL,
        status VARCHAR(16) NOT NULL DEFAULT 'pending',
        deliver_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        sent_at TIMESTAMPTZ DEFAULT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE (jeweller_id, trigger_key)
      )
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
      ['Gujarati (ગુજરાતી)', 'શેઠજી, "આજે રોકડા, કાલે ઉધાર" યાદ છે ને? 😉', 'બાકી જમા-ઉધાર વધી રહ્યા છે! 2 ટેપમાં ચોખ્ખું સ્ટેટમેન્ટ મોકલો અને ઉઘરાણી પૂરી કરો.'],
      ['Gujarati (ગુજરાતી)', 'માલ ગયો, પણ પૈસા ક્યારે આવશે? 💸', 'ગ્રાહક ભૂલી જાય તે પહેલાં KITAAB પર સોનું, ચાંદી અને રોકડની બાકી રકમ તપાસો.'],
      ['Gujarati (ગુજરાતી)', 'જય જિનેન્દ્ર / જય શ્રી કૃષ્ણ શેઠજી! દુકાન ખુલી? 🙏✨', 'શુભ લાભ સાથે દિવસની શરૂઆત કરો—કાલનું ક્લોઝિંગ ફાઈન વજન અને નેટ બેલેન્સ જોઈ લો.'],
      ['Gujarati (ગુજરાતી)', 'શટર પાડતા પહેલા એક છેલ્લી નજર! 🔒', 'આજના સોના-ચાંદી અને રોકડનો પૂરો હિસાબ મળી ગયો? KITAAB સાથે નિશ્ચિંત થઈને ઘરે જાઓ.'],
      ['Gujarati (ગુજરાતી)', 'લાલ ચોપડાનો જમાનો ગયો, શેઠજી! 📕➡️☁️', 'ચા ઢોળાય કે ફોન બદલાય, તમારો એક-એક ગ્રામનો હિસાબ KITAAB ક્લાઉડ પર 100% સુરક્ષિત છે.'],
      ['Gujarati (ગુજરાતી)', 'તિજોરી પછી સૌથી સુરક્ષિત જગ્યા 🔐', 'પાસકોડ લોક અને ઓટોમેટિક ક્લાઉડ સિંક—તમારો વેપાર અને ખાતાવહી 24/7 સુરક્ષિત.'],
      ['Gujarati (ગુજરાતી)', 'શેઠજી, આટલા દિવસ હિસાબ વગર કેમ ચાલે છે? 🤔', 'તમારું KITAAB તમને યાદ કરે છે! પાછા આવો અને સેકન્ડોમાં નેટ બેલેન્સ તપાસો.'],
      ['Gujarati (ગુજરાતી)', 'ફરી પાછા કેલ્ક્યુલેટર અને કાચી ચિઠ્ઠી પર તો નથી આવી ગયા ને? 👀', 'માથાકૂટ છોડો—KITAAB ખોલો અને સ્માર્ટ વેપારીની જેમ આખી દુકાનનો હિસાબ રાખો.'],
      ['Marwari (मारवाड़ी)', 'सेठजी, "आज नकद, काल उधार" याद है नी? 😉', 'बाकी जमा-उधार बढ़ रह्यो है! 2 टैप में साफ स्टेटमेंट भेजो अर उगाही पूरी करो।'],
      ['Marwari (मारवाड़ी)', 'माल तो गयो, पण पइसा कद आसी? 💸', 'ग्राहक भूल जावे उण सूं पेलां KITAAB पर सोनो, चांदी अर रोकड़ रो बाकी हिसाब देख ल्यो।'],
      ['Marwari (मारवाड़ी)', 'राम राम / जय जिनेन्द्र सेठजी! दुकान खुली काई? 🙏✨', 'शुभ लाभ सागे दिन री शुरुआत करो—काल रो क्लोजिंग फाइन वजन अर नेट बैलेंस चेक कर ल्यो।'],
      ['Marwari (मारवाड़ी)', 'शटर बंद करण सूं पेलां एक आखरी नजर! 🔒', 'आज रा सोना-चांदी अर रोकड़ रो पूरो हिसाब मिल गयो? KITAAB सागे बेफिक्र होर घर जाओ।'],
      ['Marwari (मारवाड़ी)', 'लाल बही-खाता रो जमानो गयो, सेठजी! 📕➡️☁️', 'चाय ढुळे या फोन बदले, थारो एक-एक ग्राम रो हिसाब KITAAB क्लाउड पर 100% महफूज है।'],
      ['Marwari (मारवाड़ी)', 'तिजोरी रे बाद सबसूं सुरक्षित जगह 🔐', 'पासकोड लॉक अर ऑटोमैटिक क्लाउड सिंक—थारो व्यापार अर बही-खातो 24/7 सुरक्षित।'],
      ['Marwari (मारवाड़ी)', 'सेठजी, इत्ता दिन बिना हिसाब रे कियां चाल रह्यो है? 🤔', 'थारो KITAAB थानै याद कर रह्यो है! पाछा आओ अर सेकेंडां में नेट बैलेंस देखो।'],
      ['Marwari (मारवाड़ी)', 'पाछा कैलकुलेटर अर कच्ची पर्ची पर तो नी आ गया नी? 👀', 'झंझट छोड़ो—KITAAB खोलो अर स्मार्ट व्यापारी ज्यूं पूरी दुकान रो हिसाब राखो।'],
      ['Festival: Akshaya Tritiya', 'Akha Teej ka rush shuru! Counter full hai? ✨🪙', 'Grahak ko wait mat karao—Gross & Fine weight entry 5 second mein log karo aur Shubh Labh badhao!'],
      ['Festival: Akshaya Tritiya', 'Sona kharidne ki bheed, par hisaab 100% clear! 🚀', 'Network slow ho toh bhi no tension—KITAAB offline queue mein saari entries safe rakhta hai.'],
      ['Festival: Akshaya Tritiya', 'અખા ત્રીજની શુભકામના શેઠજી! કાઉન્ટર પર ભીડ જામી? ✨🪙', 'ગ્રાહકને રાહ ન જોવડાવો—સોના-ચાંદીનું ફાઈન વજન અને રોકડ હિસાબ 5 સેકન્ડમાં નોંધો!'],
      ['Festival: Akshaya Tritiya', 'आखा तीज री घणी शुभकामना सेठजी! दुकान में भीड़ जामी? ✨🪙', 'ग्राहक ने इंतजार मत कराओ—सोनो-चांदी रो फाइन वजन अर रोकड़ हिसाब 5 सेकेंड में दर्ज करो!'],
      ['Festival: Dhanteras', 'Dhanteras pe Laxmi ji ka aagman, aur hisaab superfast! 🪔💰', 'Aaj record tod bikri hogi—har grahak ko 2 tap mein clean PDF statement WhatsApp par bhejo.'],
      ['Festival: Dhanteras', 'Dhanteras ka counter close karne se pehle ek tap! 🔒✨', 'Aaj kitna Gold, Silver aur Cash Jama hua? Live net balance dekho aur chain se Diwali manao.'],
      ['Festival: Dhanteras', 'ધનતેરસ પર લક્ષ્મીજીની કૃપા, અને હિસાબ સુપરફાસ્ટ! 🪔💰', 'આજે રેકોર્ડબ્રેક વેચાણ થશે—દરેક ગ્રાહકને 2 ટેપમાં ચોખ્ખું સ્ટેટમેન્ટ WhatsApp પર મોકલો.'],
      ['Festival: Dhanteras', 'धनतेरस माथे लक्ष्मीजी री कृपा, अर हिसाब सुपरफास्ट! 🪔💰', 'आज रिकॉर्ड तोड़ बिक्री होसी—हर ग्राहक ने 2 टैप में साफ स्टेटमेंट WhatsApp पर भेजो।'],
      ['Festival: Pushya Nakshatra', 'Pushya Nakshatra ka shubh muhurat aa gaya, Sethji! 🌟⚖️', 'Diwali se pehle purani udhari clear karni hai? Pending Jama-Udhar list check karke reminder bhejo!'],
      ['Festival: Pushya Nakshatra', 'Chopda Pujan se pehle digital khata 100% ready! 📕✨', 'Naye saal ka shubh aarambh KITAAB ke saath—har gram aur rupaye ka pakka hisaab cloud par safe.'],
      ['Festival: Pushya Nakshatra', 'પુષ્ય નક્ષત્રનું શુભ મુહૂર્ત આવી ગયું, શેઠજી! 🌟⚖️', 'દિવાળી પહેલા જૂની ઉઘરાણી પૂરી કરવી છે? બાકી જમા-ઉધાર લિસ્ટ જોઈને તરત રિમાઇન્ડર મોકલો!'],
      ['Festival: Pushya Nakshatra', 'पुष्य नक्षत्र रो शुभ मुहूर्त आ गयो, सेठजी! 🌟⚖️', 'दीपावली सूं पेलां पुराणी उगाही पूरी करणी है? बाकी जमा-उधार लिस्ट देखर तुरंत रिमाइंडर भेजो!'],
      ['Onboarding Drip (Day 0–6)', 'Shubh aarambh, Sethji! 🙏✨', 'Dukaan ka digital khata ready hai—apne pehle grahak ki Gold, Silver ya Cash entry daal kar shuruat karein!'],
      ['Onboarding Drip (Day 0–6)', 'Subah ka pehla sauda = Pakka hisaab ⚖️', 'Gross weight ho ya Fine weight, calculator chhodo aur KITAAB par 5 second mein net balance dekho!'],
      ['Onboarding Drip (Day 0–6)', '"Kal bhejta hoon" ka pakka ilaaj 💸', 'Kisi bhi grahak ka khata kholo aur 2 tap mein clean PDF statement WhatsApp par bhej kar udhari clear karo.'],
      ['Onboarding Drip (Day 0–6)', 'Dukaan ke andar network kamzor hai? 📶', 'Koi tension nahi, Sethji! KITAAB offline bhi entries save karta hai aur internet aate hi auto-sync kar deta hai.'],
      ['Onboarding Drip (Day 0–6)', 'Chai gire ya phone badle, hisaab 100% safe! ☁️🔐', 'Aapka poora khata cloud par surakshit hai. Extra safety ke liye apna 6-digit passcode lock zaroor set karein!'],
      ['Onboarding Drip (Day 0–6)', 'Shutter down karne se pehle 10-second check 🔒', 'Aaj kitna Sona, Chandi aur Cash Jama-Udhar hua? Poori dukaan ka live net balance ek hi screen par dekhein.'],
      ['Onboarding Drip (Day 0–6)', 'Sethji, lal diary ka moh abhi tak nahi chhuta? 📕👀', 'Ek hafta ho gaya! Aaj ke saare saude KITAAB mein daalein aur bina kisi calculation error ke dhandha chalayein.'],
      ['Behavioral Triggers', 'Pehla kadam, pakka hisaab! 🎉⚖️', 'Badhai ho Sethji! Aapki pehli entry cloud par safe hai. Ab har sauda bas 5 second ka khel hai.'],
      ['Behavioral Triggers', '10 entries pure! Calculator ko chhutti dein? 🧮👋', 'Aapne 10 saude bina kisi jhanjhat ke record kar liye hain. Apni poori dukaan ka live net balance check karein!'],
      ['Behavioral Triggers', '50 Not Out, Sethji! Century ki taiyari? 🏏🪙', '50 transactions cloud par 100% surakshit! KITAAB ab aapki dukaan ka asli digital munim ban chuka hai.'],
      ['Behavioral Triggers', '100 Saude = 100% Bharosa! 🏆✨', 'Aap KITAAB ke top smart vyapariyon mein shaamil ho gaye hain. Apne hisaab ka summary statement export karke dekhein!'],
      ['Behavioral Triggers', 'Wah Sethji! Ekdum pro level vasooli 📲💸', 'Pehla PDF statement share ho gaya! Clean hisaab dekh kar ab grahak bhi time par payment karega.'],
      ['Behavioral Triggers', 'Network wapas aaya, aur aapka hisaab bhi sync ho gaya! 📶✅', 'Offline mein daali gayi saari Gold, Silver aur Cash entries ab cloud par 100% safe hain.'],
      ['Behavioral Triggers', 'Bada sauda, pakka record! 🤝💎', 'Badi Udhar entry safe ho gayi hai. Grahak ko confirmation ke liye turant WhatsApp par statement bhejein?'],
      ['Behavioral Triggers', 'Tijori khuli toh nahi chhodte na, Sethji? 🔐👀', 'Aapke khate mein entries badh rahi hain—apne hisaab ko surakshit rakhne ke liye security recovery abhi set karein.'],
      ['Behavioral Triggers', 'Hisaab barabar, tension khatam! 🤝✨', 'Is grahak ka Jama-Udhar 0 ho gaya hai. Ek "No Dues" summary bhej kar rishta aur pakka karein!'],
      ['Behavioral Triggers', 'Grahak ka naam likh liya, par sauda baaki hai? ✍️', 'Bas 10 second aur—is grahak ki pehli Jama ya Udhar entry daal kar khata shuru karein!'],
      ['Behavioral Triggers', 'Statement ban gaya, par bheja nahi? 📤', 'Ek tap aur, Sethji! WhatsApp par statement bhej dein taaki payment reminder mein deri na ho.'],
    ];
    const existingRes = await client.query('SELECT title FROM kitaab.notification_presets');
    const existingTitles = new Set(existingRes.rows.map((r) => r.title));
    for (const [category, title, body] of seeds) {
      if (!existingTitles.has(title)) {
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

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

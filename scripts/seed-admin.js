import { ensureAdminSeeded } from '../src/auth.js';
import { pool, query } from '../src/db.js';
import { config } from '../src/config.js';

await ensureAdminSeeded();
const rows = await query('SELECT id, username FROM kitaab.admins ORDER BY id');
console.log({ configured: config.admin.username, admins: rows });
await pool.end();

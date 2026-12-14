import { query, pool } from '../src/db.js';
import { verifyPasscode, signAdminToken } from '../src/auth.js';
import { config } from '../src/config.js';

const rows = await query(
  'SELECT id, username, password_hash FROM kitaab.admins WHERE username = ? LIMIT 1',
  [config.admin.username]
);
if (!rows.length) {
  console.error('Admin not found:', config.admin.username);
  process.exit(1);
}
const ok = await verifyPasscode(config.admin.password, rows[0].password_hash);
console.log({
  username: rows[0].username,
  passwordMatches: ok,
  tokenPreview: ok ? signAdminToken(rows[0]).slice(0, 24) + '…' : null,
});
await pool.end();
process.exit(ok ? 0 : 1);

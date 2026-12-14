import { query, pool } from '../src/db.js';

const jewellers = await query('SELECT COUNT(*)::int AS c FROM kitaab.jewellers');
const customers = await query('SELECT COUNT(*)::int AS c FROM kitaab.customers');
const txs = await query('SELECT COUNT(*)::int AS c FROM kitaab.transactions');
console.log({
  jewellers: jewellers[0].c,
  customers: customers[0].c,
  transactions: txs[0].c,
});
await pool.end();

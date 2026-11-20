import pg from 'pg';
import 'dotenv/config';
if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL must be set in server/.env');
export const pool = new pg.Pool({
  connectionString: process.env.DATABASE_URL,
  max: 10,
  connectionTimeoutMillis: 5000,
});
// Neon розриває з'єднання, коли засинає, PostgreSQL — під час перезапуску. Без обробника error процес
// завершився б; запит, що виконувався, отримає помилку, а пул відкине з'єднання.
const logLostConnection = err => console.error("PostgreSQL: з'єднання розірвано:", err.message);
pool.on('error', logLostConnection);
pool.on('connect', client => client.on('error', logLostConnection));
export const query = (sql, params = []) => pool.query(sql, params);
export async function withTransaction(fn) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

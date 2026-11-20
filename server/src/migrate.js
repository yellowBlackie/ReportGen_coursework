import { pool } from './db.js';
import { applySchema } from './schema.js';
try {
  const files = await applySchema(pool);
  console.log('Database schema initialized:', files.join(', '));
} finally {
  await pool.end();
}

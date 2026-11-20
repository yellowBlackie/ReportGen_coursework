import { pool } from './db.js';
import { applySchema } from './schema.js';
// npm run db:init / npm run db:migrate — створює схему й застосовує міграції з sql/migrations (ідемпотентно).
try {
  const files = await applySchema(pool);
  console.log('Database schema initialized:', files.join(', '));
} finally {
  await pool.end();
}

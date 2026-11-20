// Архівування шаблонів (м'яке видалення, міграція 003). Якщо міграцію ще не застосовано, застосунок працює
// без архіву (усі шаблони активні), а архівування/відновлення повертають підказку про міграцію.
import { query } from './db.js';
import { HttpError } from './errors.js';

let cache = { value: null, at: 0 };
const TTL_MS = 30000;
export async function archiveSupported() {
  if (cache.value !== null && Date.now() - cache.at < TTL_MS) return cache.value;
  const r = await query(
    "SELECT 1 FROM information_schema.columns WHERE table_schema=current_schema() AND table_name='templates' AND column_name='deleted_at'",
  );
  cache = { value: r.rowCount > 0, at: Date.now() };
  return cache.value;
}
// Для тестів, що змінюють схему тестової БД.
export function resetArchiveCache() {
  cache = { value: null, at: 0 };
}
// SQL-умова «шаблон не в архіві» (порожня, якщо колонки ще немає).
export async function activeTemplateFilter(alias = 't') {
  return (await archiveSupported()) ? ` AND ${alias}.deleted_at IS NULL` : '';
}
export async function requireArchive() {
  if (!(await archiveSupported()))
    throw new HttpError(503, 'Архівування шаблонів недоступне: застосуйте міграцію БД (npm run db:migrate)');
}

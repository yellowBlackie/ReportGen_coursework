// Скрипти ідемпотентні, тому їх можна виконувати повторно. Міграції йдуть у порядку назв файлів.
import { readFile, readdir } from 'node:fs/promises';

const SQL_DIR = new URL('../sql/', import.meta.url);
export async function migrationFiles() {
  const names = (await readdir(new URL('migrations/', SQL_DIR)))
    .filter(n => /^\d+_[\w-]+\.sql$/.test(n))
    .sort();
  return names.map(n => new URL('migrations/' + n, SQL_DIR));
}
// db — pg.Pool або pg.Client.
export async function applySchema(db) {
  const applied = ['schema.sql'];
  await db.query(await readFile(new URL('schema.sql', SQL_DIR), 'utf8'));
  for (const file of await migrationFiles()) {
    await db.query(await readFile(file, 'utf8'));
    applied.push('migrations/' + file.pathname.split('/').pop());
  }
  return applied;
}

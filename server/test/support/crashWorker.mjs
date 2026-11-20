// Дочірній процес для тестів аварійного завершення планувальника (лише тестова БД).
// Аргументи: <момент ISO> <render|send>. На цьому етапі процес надсилає «HANG» і зависає, доки його не вб'ють.
import { pool } from '../../src/db.js';
const [atIso, stage] = process.argv.slice(2);
const db = (await pool.query('SELECT current_database() AS d')).rows[0].d;
if (!/_test$/.test(db)) {
  console.error('Відмова: не тестова БД');
  process.exit(2);
}
const { runScheduledMail } = await import('../../src/scheduler.js');
const hang = () => {
  process.stdout.write('HANG\n');
  return new Promise(() => {});
};
const renderPdf = async () => (stage === 'render' ? hang() : Buffer.from('%PDF-1.4 test'));
const transport = {
  async sendMail() {
    if (stage === 'send') return hang();
    return {};
  },
};
await runScheduledMail({ transport, renderPdf, now: new Date(atIso) });
process.stdout.write('DONE\n');
await pool.end();

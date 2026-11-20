import bcrypt from 'bcryptjs';
import { pool, query } from './db.js';
const adminEmail = process.env.ADMIN_EMAIL?.trim().toLowerCase();
const adminPass = process.env.ADMIN_PASSWORD;
if (!adminEmail || !adminPass || adminPass.length < 12 || adminPass === 'change-this-before-running-seed') {
  console.error('Set ADMIN_EMAIL and strong ADMIN_PASSWORD (12+ chars) in server/.env');
  process.exit(1);
}
try {
  const hash = await bcrypt.hash(adminPass, 12);
  const { rows } = await query(
    `INSERT INTO users(email,password_hash,role) VALUES($1,$2,'admin') ON CONFLICT(email) DO UPDATE SET role='admin' RETURNING id`,
    [adminEmail, hash],
  );
  const adminId = rows[0].id;
  const blocks = [
    { type: 'heading', content: 'Звіт про продажі' },
    { type: 'text', content: 'Період: {{period_start}} — {{period_end}}' },
    { type: 'variable', content: 'department', label: 'Відділ' },
    {
      type: 'table',
      columns: [
        { key: 'document_no', label: 'Документ' },
        { key: 'customer', label: 'Клієнт' },
        { key: 'amount', label: 'Сума, грн' },
        { key: 'sold_at', label: 'Дата' },
      ],
    },
    { type: 'variable', content: 'grand_total', label: 'Загалом, грн' },
  ];
  const { blocksToHtml, extractVariables } = await import('./template.js');
  const html = blocksToHtml(blocks);
  const check = await query('SELECT id FROM templates WHERE name=$1 AND owner_id=$2', [
    'Звіт про продажі',
    adminId,
  ]);
  if (!check.rowCount)
    await query(
      `INSERT INTO templates(name,description,owner_id,source_type,content_html,blocks,variables,is_published) VALUES($1,$2,$3,'builder',$4,$5,$6,true)`,
      [
        'Звіт про продажі',
        'Аналітичний звіт з бази даних',
        adminId,
        html,
        JSON.stringify(blocks),
        JSON.stringify(extractVariables(html)),
      ],
    );
  const demo = [
    ['SF-101', 'ТОВ Весна', 'Продажі B2B', 5250, '2026-10-11'],
    ['SF-102', 'ПП Логістик', 'Продажі B2B', 7900, '2026-10-19'],
    ['SF-103', 'ФОП Сонце', 'Роздріб', 1520, '2026-10-24'],
    ['SF-104', 'ТОВ Маяк', 'Продажі B2B', 3300, '2026-11-03'],
  ];
  for (const row of demo)
    await query(
      'INSERT INTO sales(document_no,customer,department,amount,sold_at) VALUES($1,$2,$3,$4,$5) ON CONFLICT(document_no) DO NOTHING',
      row,
    );
  console.log('Admin and demo data created. Email:', adminEmail);
} finally {
  await pool.end();
}

import { query } from './db.js';
import { normalizeParams, renderTemplate, documentHtml, escapeLike, formatUaDate } from './template.js';
import { resolveParameters, templateFields } from './parameters.js';
import { activeTemplateFilter } from './archive.js';

// Максимальна кількість рядків, що виводяться в таблиці звіту. Підсумки рахуються за всіма записами.
export const REPORT_ROW_LIMIT = 500;

// Архівні шаблони недоступні нікому, крім адміністратора з явним includeArchived (перегляд і відновлення).
// LEFT JOIN: шаблон без власника (owner_id = NULL після видалення облікового запису) доступний лише адміністратору.
export async function getTemplate(id, user, { includeArchived = false } = {}) {
  const archived = includeArchived && user.role === 'admin' ? '' : await activeTemplateFilter('t');
  const result = await query(
    `SELECT t.*, u.email AS owner_email FROM templates t LEFT JOIN users u ON u.id=t.owner_id WHERE t.id=$1 AND (t.is_published OR t.owner_id=$2 OR $3='admin')${archived}`,
    [id, user.id, user.role],
  );
  return result.rows[0] || null;
}
export async function reportContext(user, rawParams) {
  const params = normalizeParams(rawParams);
  const conditions = [];
  const values = [];
  if (params.date_from) {
    values.push(params.date_from);
    conditions.push(`sold_at >= $${values.length}`);
  }
  if (params.date_to) {
    values.push(params.date_to);
    conditions.push(`sold_at <= $${values.length}`);
  }
  if (params.department) {
    values.push(params.department);
    conditions.push(`department = $${values.length}`);
  }
  if (params.customer) {
    values.push(`%${escapeLike(params.customer)}%`);
    conditions.push(`customer ILIKE $${values.length}`);
  }
  values.push(REPORT_ROW_LIMIT);
  // Віконні агрегати обчислюються ДО LIMIT, тому total_count і total_sum охоплюють усі записи,
  // що відповідають фільтрам, і беруться з того самого знімка даних, що й рядки.
  // Суми рахуються в PostgreSQL (numeric), без похибок чисел з плаваючою комою.
  const sql = `SELECT document_no,customer,department,to_char(sold_at,'DD.MM.YYYY') AS sold_at, amount::text AS amount,
  count(*) OVER () AS total_count, round(sum(amount) OVER (),2)::text AS total_sum
  FROM sales ${conditions.length ? 'WHERE ' + conditions.join(' AND ') : ''}
  ORDER BY sales.sold_at DESC, document_no LIMIT $${values.length}`;
  const result = (await query(sql, values)).rows;
  const totalCount = result.length ? Number(result[0].total_count) : 0;
  const total = result.length ? result[0].total_sum : '0.00';
  const rows = result.map(({ total_count, total_sum, ...row }) => row);
  return {
    ...params,
    date: new Date().toLocaleDateString('uk-UA', { timeZone: 'Europe/Kyiv' }),
    user: user.email,
    rows,
    grand_total: total,
    row_count: rows.length,
    total_count: totalCount,
    row_limit: REPORT_ROW_LIMIT,
    rows_truncated: totalCount > rows.length,
    period_start: formatUaDate(params.date_from) || 'Усі дати',
    period_end: formatUaDate(params.date_to) || 'Усі дати',
    department: params.department || 'Усі підрозділи',
  };
}
export function truncationNotice(data) {
  return data.rows_truncated
    ? `Увага: у таблиці показано перші ${data.row_count} з ${data.total_count} записів. Підсумкова сума розрахована за всіма ${data.total_count} записами, що відповідають фільтрам.`
    : '';
}
// preview:true — HTML для попереднього перегляду (той самий документ + скрипт вирівнювання широких таблиць).
// Параметри перевіряються за налаштуваннями тегів шаблону (parameters.js) — однаково для перегляду, PDF і розсилки.
// parameters у результаті — нормалізовані значення для історії звітів і підписок.
// placeholders:true — лише для перегляду в конструкторі й редакторі: поля форми без значення
// показуються маркером «‹Підпис›». Маркер — звичайний текст (екранується як будь-яке значення);
// на вибірку даних він не впливає. Звичайна генерація звітів цю опцію не використовує.
export const placeholderFor = label => `‹${label}›`;
export async function buildReport(template, user, params, { preview = false, placeholders = false } = {}) {
  const { filters, values, stored } = await resolveParameters(template, params, {
    requireValues: !placeholders,
  });
  const context = await reportContext(user, filters);
  // Значення користувацьких тегів додаються до даних; системні значення мають пріоритет.
  const data = { ...values, ...context };
  if (placeholders)
    for (const f of templateFields(template).fields) {
      if (data[f.key] === undefined || data[f.key] === '') data[f.key] = placeholderFor(f.label);
    }
  return {
    html: documentHtml(renderTemplate(template.content_html, data), template.name, truncationNotice(data), {
      preview,
    }),
    meta: {
      shown_count: data.row_count,
      total_count: data.total_count,
      row_limit: data.row_limit,
      truncated: data.rows_truncated,
    },
    parameters: stored,
  };
}
export async function makeReportHtml(template, user, params) {
  return (await buildReport(template, user, params)).html;
}

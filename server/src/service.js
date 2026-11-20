import { query } from './db.js';
import { normalizeParams, renderTemplate, documentHtml, escapeLike, formatUaDate } from './template.js';
import { resolveParameters, templateFields } from './parameters.js';
import { activeTemplateFilter } from './archive.js';

// Підсумки рахуються за всіма записами, а не лише за виведеними.
export const REPORT_ROW_LIMIT = 500;

// Архівний шаблон доступний лише адміністратору з includeArchived.
// Шаблон без власника (після видалення облікового запису) теж бачить лише адміністратор.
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
  // Віконні агрегати рахуються до LIMIT, тому підсумки охоплюють усі відфільтровані записи
  // з того самого знімка. Суми в numeric, без похибок float.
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
// placeholders — лише для перегляду в редакторі: порожні поля показуються маркером «‹Підпис›»,
// який екранується як звичайне значення і не впливає на вибірку.
// parameters у результаті — нормалізовані значення для історії й підписок.
export const placeholderFor = label => `‹${label}›`;
export async function buildReport(template, user, params, { preview = false, placeholders = false } = {}) {
  const { filters, values, stored } = await resolveParameters(template, params, {
    requireValues: !placeholders,
  });
  const context = await reportContext(user, filters);
  // Системні значення мають пріоритет над користувацькими.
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

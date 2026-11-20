import { createHash } from 'node:crypto';
// Safe, intentionally limited template engine: variables + repeated blocks only.
import { ValidationError } from './errors.js';
const allowedVariable = /^[a-zA-Z_][a-zA-Z0-9_.]*$/;
export function escapeHtml(v) {
  return String(v ?? '').replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
}
function lookup(data, path) {
  if (!allowedVariable.test(path)) return '';
  return path
    .split('.')
    .reduce((obj, part) => (obj && Object.hasOwn(obj, part) ? obj[part] : undefined), data);
}
export function extractVariables(html) {
  const found = new Set();
  const text = String(html || '');
  for (const m of text.matchAll(/{{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*}}/g)) found.add(m[1]);
  return [...found];
}
export function renderTemplate(html, data) {
  let out = String(html || '');
  // Лише підстановка значень, без обчислення виразів; не більше двох проходів вкладеності — без неконтрольованої рекурсії.
  for (let pass = 0; pass < 2; pass++) {
    const prev = out;
    out = out.replace(/{{#each\s+([a-zA-Z_][a-zA-Z0-9_.]*)\s*}}([\s\S]*?){{\/each}}/g, (_, key, inner) => {
      const items = lookup(data, key);
      if (!Array.isArray(items)) return '';
      return items
        .slice(0, 500)
        .map(item =>
          renderVariables(inner, { ...data, ...(item && typeof item === 'object' ? item : { value: item }) }),
        )
        .join('');
    });
    if (out === prev) break;
  }
  return renderVariables(out, data);
}
function renderVariables(s, data) {
  return s.replace(/{{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*}}/g, (_, key) => escapeHtml(lookup(data, key)));
}
export const MAX_BLOCKS = 40;
export const MAX_COLUMNS = 12;
const MAX_LABEL = 200;
const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isOptionalString = (v, max) =>
  v === undefined || v === null || (typeof v === 'string' && v.length <= max);
// Повідомлення вказують номер блоку (і колонки), а field — «blocks.N» або «blocks.N.columns.M»,
// щоб конструктор підсвітив саме той блок, де помилка.
export function validateBlocks(blocks) {
  if (!Array.isArray(blocks) || blocks.length > MAX_BLOCKS)
    throw new ValidationError('Неправильна кількість блоків (максимум 40)', 'blocks');
  blocks.forEach((b, i) => {
    const at = `Блок ${i + 1}`,
      field = `blocks.${i}`;
    if (!isPlainObject(b) || !['heading', 'text', 'table', 'variable'].includes(b.type))
      throw new ValidationError(`${at}: недопустимий тип блоку`, field);
    if (b.content !== undefined && b.content !== null && typeof b.content !== 'string')
      throw new ValidationError(`${at}: вміст блоку має бути текстом`, field);
    if (String(b.content || '').length > 4000)
      throw new ValidationError(`${at}: завеликий текст (максимум 4000 символів)`, field);
    if (!isOptionalString(b.label, MAX_LABEL))
      throw new ValidationError(`${at}: недопустимий підпис (текст до 200 символів)`, field);
    if (b.type === 'variable' && !allowedVariable.test(String(b.content || '')))
      throw new ValidationError(
        `${at}: недопустима змінна — у назві лише латинські літери, цифри, «_» і «.», не з цифри`,
        field,
      );
    if (b.type === 'table') {
      if (!Array.isArray(b.columns) || !b.columns.length || b.columns.length > MAX_COLUMNS)
        throw new ValidationError(`${at}: таблиця повинна мати від 1 до 12 колонок`, field);
      b.columns.forEach((col, j) => {
        const colAt = `${at}, колонка ${j + 1}`,
          colField = `${field}.columns.${j}`;
        if (!isPlainObject(col) || typeof col.key !== 'string' || !allowedVariable.test(col.key))
          throw new ValidationError(
            `${colAt}: недопустимий ключ даних — лише латинські літери, цифри, «_» і «.», не з цифри`,
            colField,
          );
        if (!isOptionalString(col.label, MAX_LABEL))
          throw new ValidationError(`${colAt}: недопустимий підпис (текст до 200 символів)`, colField);
      });
    }
  });
  return true;
}
export function blocksToHtml(blocks) {
  validateBlocks(blocks);
  return blocks
    .map(b => {
      if (b.type === 'heading') return `<h2>${escapeHtml(b.content || 'Заголовок')}</h2>`;
      if (b.type === 'text') return `<p>${escapeHtml(b.content).replace(/\n/g, '<br>')}</p>`;
      if (b.type === 'variable') {
        return `<p><strong>${escapeHtml(b.label || b.content)}:</strong> {{${b.content}}}</p>`;
      }
      const headers = b.columns.map(h => `<th>${escapeHtml(h.label || h.key)}</th>`).join('');
      const cells = b.columns.map(h => `<td>{{${h.key}}}</td>`).join('');
      return `<table><thead><tr>${headers}</tr></thead><tbody>{{#each rows}}<tr>${cells}</tr>{{/each}}</tbody></table>`;
    })
    .join('\n');
}
export const REPORT_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:; form-action 'none'; base-uri 'none'";
// Позначення таблиць, ширших за область вмісту сторінки, класом rg-fit. Один і той самий код виконується
// у Chrome перед друком PDF (pdf.js) і в попередньому перегляді, тому широкі таблиці виглядають однаково.
export const FIT_TABLES_SCRIPT =
  '(()=>{const b=document.body,s=getComputedStyle(b);' +
  'const limit=b.getBoundingClientRect().right-parseFloat(s.paddingRight)-parseFloat(s.borderRightWidth)+0.5;let n=0;' +
  "for(const t of document.querySelectorAll('table'))if(t.getBoundingClientRect().right>limit){t.classList.add('rg-fit');n++;}return n;})()";
const PREVIEW_SCRIPT = "document.addEventListener('DOMContentLoaded',()=>" + FIT_TABLES_SCRIPT + ');';
// Попередній перегляд дозволяє лише цей скрипт (за хешем); вміст шаблону скриптів не містить і запускати їх не може.
export const PREVIEW_SCRIPT_HASH =
  "'sha256-" + createHash('sha256').update(PREVIEW_SCRIPT).digest('base64') + "'";
export const PREVIEW_CSP = `${REPORT_CSP}; script-src ${PREVIEW_SCRIPT_HASH}`;
// Текст заголовка для порівняння: без тегів, HTML-сутностей, зайвих пробілів і регістру.
const headingText = html =>
  String(html)
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
// Назва шаблону виводиться заголовком <h1>, крім випадку, коли сам шаблон починається заголовком із тим самим
// текстом (інакше назва дублюється, напр. блок «Заголовок» у конструкторі). Заголовки шаблону не змінюються.
function titleHeading(inner, title) {
  const first = /^\s*<h([1-3])\b[^>]*>([\s\S]*?)<\/h\1>/i.exec(inner);
  return first && headingText(first[2]) === headingText(escapeHtml(title))
    ? ''
    : `<h1>${escapeHtml(title)}</h1>`;
}
// Дата ISO (РРРР-ММ-ДД) у вигляді ДД.ММ.РРРР для показу в звіті; інші значення повертаються без змін.
export function formatUaDate(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value ?? '');
  return m ? `${m[3]}.${m[2]}.${m[1]}` : value;
}
// preview:true — HTML для попереднього перегляду в ізольованому iframe (sandbox без allow-same-origin).
export function documentHtml(inner, title = 'Звіт', notice = '', { preview = false } = {}) {
  const noticeHtml = notice ? `<p class="report-notice">${escapeHtml(notice)}</p>` : '';
  // CSP забороняє документу звіту будь-які зовнішні запити (зображення, стилі, шрифти, фрейми, скрипти).
  const csp = preview ? PREVIEW_CSP : REPORT_CSP;
  const script = preview ? `<script>${PREVIEW_SCRIPT}</script>` : '';
  return `<!doctype html><html lang="uk"><head><meta charset="UTF-8"><meta http-equiv="Content-Security-Policy" content="${csp}"><title>${escapeHtml(title)}</title><style>${REPORT_CSS}</style>${script}</head><body>${titleHeading(inner, title)}${noticeHtml}${inner}</body></html>`;
}
// Поля сторінки PDF (мм). Ширина області вмісту A4 використовується і в pdf.js для перевірки ширини таблиць.
export const PAGE_MARGIN_MM = 18;
export const CONTENT_WIDTH_MM = 210 - 2 * PAGE_MARGIN_MM;
export const CONTENT_WIDTH_PX = Math.ceil((CONTENT_WIDTH_MM / 25.4) * 96);
const REPORT_CSS = [
  // Базове оформлення звіту.
  `@page{size:A4;margin:${PAGE_MARGIN_MM}mm}body{font-family:Arial,"Liberation Sans","DejaVu Sans",sans-serif;color:#1d2433;font-size:12px;line-height:1.55}h1,h2{color:#17223b}h1{font-size:25px}h2{font-size:17px}table{border-collapse:collapse;width:100%;margin-top:14px}th,td{border:1px solid #cdd5e2;padding:7px;text-align:left}th{background:#eff2f8}p{white-space:normal}footer{margin-top:20px;color:#74809b}.report-notice{border:1px solid #e3b341;background:#fff8e1;color:#5c4400;padding:8px 10px;border-radius:4px}`,
  // Поля задає лише @page (без додаткових 8px типового відступу body); довгі слова й адреси переносяться, а не обрізаються.
  `body{margin:0;overflow-wrap:break-word}`,
  // Абзаци всередині клітинок (так mammoth передає клітинки DOCX) не додають зайвих зовнішніх відступів.
  `td>p:first-child,th>p:first-child{margin-top:0}td>p:last-child,th>p:last-child{margin-bottom:0}`,
  // Зображення та блоки не виходять за межі сторінки.
  `img{max-width:100%;height:auto;break-inside:avoid}img,div,p,pre,blockquote{max-width:100%;box-sizing:border-box}pre{white-space:pre-wrap}`,
  // Розриви сторінок: рядок таблиці не розрізається, заголовок не відривається від наступного вмісту,
  // шапка таблиці (thead) повторюється на кожній сторінці.
  `tr,li{break-inside:avoid}h1,h2,h3,h4,h5,h6,caption{break-after:avoid}thead{display:table-header-group}tfoot{display:table-footer-group}`,
  // Примусовий розрив наприкінці документа (наприклад, Ctrl+Enter в кінці DOCX) не створює порожню сторінку.
  `body>:last-child{break-after:auto!important;page-break-after:auto!important}body>:empty:last-child{display:none}`,
  // Таблиця, ширша за сторінку (позначається в pdf.js), отримує фіксовану розкладку з перенесенням у клітинках.
  `table.rg-fit{table-layout:fixed}table.rg-fit th,table.rg-fit td{overflow-wrap:anywhere}`,
  // Друк: ширина вмісту рівно 174 мм (A4 мінус поля) — та сама, що й в аркуші попереднього перегляду (для однакових переносів).
  `@media print{body{width:${CONTENT_WIDTH_MM}mm}}`,
  // Попередній перегляд на екрані: аркуш шириною A4 з такими самими полями, як у PDF (клієнт масштабує його під ширину панелі).
  // Вертикальна смуга прокручування довгого документа (Windows) не спричиняє горизонтальну: аркуш лишається
  // шириною A4 (переноси як у PDF), під смугою опиняється лише частина правого поля сторінки (18 мм).
  `@media screen{html{background:#eef1f6;overflow-x:hidden}body{width:210mm;min-height:297mm;margin:0 auto;padding:${PAGE_MARGIN_MM}mm;background:#fff;box-sizing:border-box}` +
    // Примусові розриви сторінок позначаються пунктиром; позначка не змінює розкладку.
    `[style*="break-before:page"],[style*="page-break-before:always"],[style*="break-after:page"],[style*="page-break-after:always"]{position:relative}` +
    `[style*="break-before:page"]::before,[style*="page-break-before:always"]::before,[style*="break-after:page"]::after,[style*="page-break-after:always"]::after{content:"Розрив сторінки";position:absolute;left:0;right:0;border-top:1px dashed #9aa5b5;color:#8a95a8;font:10px Arial,sans-serif;text-align:center;line-height:0;pointer-events:none}` +
    `[style*="break-before:page"]::before,[style*="page-break-before:always"]::before{top:-6px}[style*="break-after:page"]::after,[style*="page-break-after:always"]::after{bottom:-6px}}`,
].join('');
export function normalizeParams(input) {
  const obj = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const allowed = ['date_from', 'date_to', 'department', 'customer', 'title'];
  const params = {};
  for (const key of allowed) {
    const value = obj[key];
    if (value === undefined || value === null) continue;
    if (typeof value !== 'string' && typeof value !== 'number')
      throw new ValidationError('Некоректні параметри звіту');
    if (String(value).trim()) params[key] = String(value).trim().slice(0, 120);
  }
  for (const key of ['date_from', 'date_to'])
    if (params[key]) {
      const value = params[key];
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
        throw new ValidationError('Дата повинна бути у форматі РРРР-ММ-ДД');
      const [year, month, day] = value.split('-').map(Number);
      const normalized = new Date(Date.UTC(year, month - 1, day));
      if (
        normalized.getUTCFullYear() !== year ||
        normalized.getUTCMonth() !== month - 1 ||
        normalized.getUTCDate() !== day
      )
        throw new ValidationError('Дата не існує в календарі');
    }
  if (params.date_from && params.date_to && params.date_from > params.date_to)
    throw new ValidationError('Дата початку пізніше дати кінця');
  return params;
}
// Екранує спецсимволи шаблону LIKE/ILIKE (%, _ і \), щоб пошук був буквальним.
export function escapeLike(value) {
  return String(value).replace(/[\\%_]/g, '\\$&');
}

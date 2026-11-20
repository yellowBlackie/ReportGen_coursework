// Імпорт шаблонів: очищення HTML і перетворення DOCX → HTML зі збереженням форматування,
// яке можна безпечно перенести у звіт. Зовнішні ресурси заборонені (лише вбудовані data:-зображення).
import mammoth from 'mammoth';
import sanitizeHtml from 'sanitize-html';

// --- Дозволені CSS-властивості (лише значення за суворими шаблонами: без url(), expression() тощо) ---
const LEN = '-?\\d+(?:\\.\\d+)?(?:px|pt|em|rem|%|mm|cm|in|ex|ch)?';
const COLOR =
  '#[0-9a-f]{3,8}|rgba?\\(\\s*\\d{1,3}%?\\s*,\\s*\\d{1,3}%?\\s*,\\s*\\d{1,3}%?\\s*(?:,\\s*(?:0|1|0?\\.\\d+))?\\s*\\)|[a-z]{3,20}';
const re = src => new RegExp(`^(?:${src})$`, 'i');
const length = re(LEN),
  lengthOrAuto = re(`${LEN}|auto`),
  boxShorthand = re(`(?:${LEN}|auto)(?:\\s+(?:${LEN}|auto)){0,3}`),
  color = re(COLOR);
const BORDER = re(`none|0|(?:${LEN}\\s+)?(?:solid|dashed|dotted|double)(?:\\s+(?:${COLOR}))?`);
const BREAK = /^(?:auto|always|avoid|page|left|right|avoid-page)$/;
const allowedStyles = {
  'text-align': [/^(?:left|right|center|justify|start|end)$/],
  'font-weight': [/^(?:normal|bold|bolder|lighter|[1-9]00)$/],
  'font-style': [/^(?:normal|italic|oblique)$/],
  'text-decoration': [
    /^(?:none|underline|line-through|overline)(?:\s+(?:underline|line-through|overline))*$/,
  ],
  'text-decoration-line': [
    /^(?:none|underline|line-through|overline)(?:\s+(?:underline|line-through|overline))*$/,
  ],
  'font-size': [length, /^(?:xx-small|x-small|small|medium|large|x-large|xx-large|smaller|larger)$/],
  'font-family': [/^[\p{L}\d\s,'"-]{1,120}$/u],
  'line-height': [/^(?:normal|\d+(?:\.\d+)?)$/, length],
  'letter-spacing': [/^normal$/, length],
  'text-indent': [length],
  'text-transform': [/^(?:none|uppercase|lowercase|capitalize)$/],
  color: [color],
  'background-color': [color],
  margin: [boxShorthand],
  'margin-top': [lengthOrAuto],
  'margin-right': [lengthOrAuto],
  'margin-bottom': [lengthOrAuto],
  'margin-left': [lengthOrAuto],
  padding: [boxShorthand],
  'padding-top': [length],
  'padding-right': [length],
  'padding-bottom': [length],
  'padding-left': [length],
  width: [lengthOrAuto],
  height: [lengthOrAuto],
  'min-width': [length],
  'max-width': [length],
  'vertical-align': [/^(?:top|middle|bottom|baseline|super|sub|text-top|text-bottom)$/],
  border: [BORDER],
  'border-top': [BORDER],
  'border-right': [BORDER],
  'border-bottom': [BORDER],
  'border-left': [BORDER],
  'border-collapse': [/^(?:collapse|separate)$/],
  'white-space': [/^(?:normal|pre-wrap|pre-line)$/],
  'list-style-type': [
    /^(?:none|disc|circle|square|decimal|lower-alpha|upper-alpha|lower-latin|upper-latin|lower-roman|upper-roman)$/,
  ],
  'page-break-before': [BREAK],
  'page-break-after': [BREAK],
  'page-break-inside': [/^(?:auto|avoid)$/],
  'break-before': [BREAK],
  'break-after': [BREAK],
  'break-inside': [/^(?:auto|avoid|avoid-page)$/],
};
// Вбудовані растрові зображення. SVG і зовнішні адреси не допускаються.
const DATA_IMAGE = /^data:image\/(?:png|jpe?g|gif|webp);base64,[a-z0-9+/=\s]+$/i;

const SANITIZE_OPTIONS = {
  allowedTags: [
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'p',
    'div',
    'span',
    'br',
    'hr',
    'blockquote',
    'pre',
    'code',
    'strong',
    'b',
    'em',
    'i',
    'u',
    's',
    'strike',
    'del',
    'ins',
    'sub',
    'sup',
    'small',
    'mark',
    'ul',
    'ol',
    'li',
    'table',
    'caption',
    'colgroup',
    'col',
    'thead',
    'tbody',
    'tfoot',
    'tr',
    'th',
    'td',
    'img',
  ],
  allowedAttributes: {
    '*': ['style'],
    td: ['style', 'colspan', 'rowspan'],
    th: ['style', 'colspan', 'rowspan'],
    col: ['style', 'span'],
    colgroup: ['style', 'span'],
    ol: ['style', 'start', 'type', 'reversed'],
    img: ['style', 'src', 'alt', 'width', 'height'],
  },
  allowedSchemes: [],
  allowedSchemesByTag: { img: ['data'] },
  allowProtocolRelative: false,
  allowedStyles: { '*': allowedStyles },
  // Зображення без коректного вбудованого src видаляються повністю.
  exclusiveFilter: frame => frame.tag === 'img' && !DATA_IMAGE.test(frame.attribs.src || ''),
  transformTags: {
    // Числові атрибути розмірів — лише цілі числа в розумних межах.
    img: (tag, attribs) => {
      const a = { ...attribs };
      for (const k of ['width', 'height']) if (a[k] !== undefined && !/^\d{1,4}$/.test(a[k])) delete a[k];
      return { tagName: tag, attribs: a };
    },
  },
  disallowedTagsMode: 'discard',
  enforceHtmlBoundary: true,
};
export function sanitizeTemplateHtml(html) {
  return sanitizeHtml(String(html || ''), SANITIZE_OPTIONS);
}

// --- DOCX → HTML (mammoth) ---
// Mammoth зберігає структуру (заголовки, списки, таблиці, жирний/курсив, зображення), але не виводить
// вирівнювання і відступи абзаців. Ці властивості є в моделі документа, тому вони передаються через
// службову мітку на початку абзацу й одразу перетворюються на inline-стиль.
const MARK_START = 'rg:',
  MARK_END = '';
const ALIGN = { center: 'center', right: 'right', end: 'right', both: 'justify', distribute: 'justify' };
const twipsToPt = v => {
  const n = Number(v);
  return Number.isFinite(n) && n !== 0 ? Math.round((n / 20) * 10) / 10 : null;
};
const STYLE_MAP = [
  "p[style-name='Title'] => h1:fresh",
  "p[style-name='Subtitle'] => h2:fresh",
  'u => u',
  'strike => s',
  "br[type='page'] => br.rg-page-break",
].join('\n');

function hasContent(paragraph) {
  let found = false;
  (function walk(el) {
    if (found || !el) return;
    if ((el.type === 'text' && el.value.trim()) || el.type === 'image') found = true;
    for (const c of el.children || []) walk(c);
  })(paragraph);
  return found;
}
// Службові символи міток прибираються з тексту документа, щоб текст DOCX не міг імітувати мітку.
function stripMarkerChars(el) {
  if (el.type === 'text') return /[]/.test(el.value) ? { ...el, value: el.value.replace(/[]/g, '') } : el;
  return el.children ? { ...el, children: el.children.map(stripMarkerChars) } : el;
}
function markParagraph(source) {
  const paragraph = stripMarkerChars(source);
  const styles = [];
  const align = ALIGN[paragraph.alignment];
  if (align) styles.push(`text-align:${align}`);
  // Відступи елементів списків задає нумерація Word — їх не переносимо, щоб не подвоїти відступ списку.
  if (!paragraph.numbering) {
    const ind = paragraph.indent || {};
    const left = twipsToPt(ind.start);
    if (left && left > 0) styles.push(`margin-left:${left}pt`);
    const first = twipsToPt(ind.firstLine),
      hanging = twipsToPt(ind.hanging);
    if (first) styles.push(`text-indent:${first}pt`);
    else if (hanging) styles.push(`text-indent:-${hanging}pt`);
  }
  if (!styles.length || !hasContent(paragraph)) return paragraph;
  const marker = {
    type: 'run',
    children: [{ type: 'text', value: MARK_START + styles.join(';') + MARK_END }],
    styleId: null,
    styleName: null,
    isBold: false,
    isItalic: false,
    isUnderline: false,
    isStrikethrough: false,
    isAllCaps: false,
    isSmallCaps: false,
    verticalAlignment: 'baseline',
    font: null,
    fontSize: null,
    highlight: null,
  };
  return { ...paragraph, children: [marker, ...paragraph.children] };
}
const STYLE_VALUE =
  /^(?:text-align:(?:center|right|justify)|margin-left:\d+(?:\.\d+)?pt|text-indent:-?\d+(?:\.\d+)?pt)$/;
function applyMarkers(html) {
  // Мітка стоїть одразу після відкривального тегу блоку (p, h1–h6, li) — переносимо її в атрибут style.
  const withStyles = html.replace(/<(p|h[1-6]|li)>rg:([^<]*)/g, (_, tag, decl) => {
    const safe = decl.split(';').filter(d => STYLE_VALUE.test(d));
    return safe.length ? `<${tag} style="${safe.join(';')}">` : `<${tag}>`;
  });
  // Будь-які інші (неочікувані) службові символи прибираються.
  return withStyles.replace(/rg:[^]*/g, '').replace(/[]/g, '');
}
// Розрив сторінки Word (Ctrl+Enter) → блок із break-before:page перед наступним вмістом.
// Підтримується розрив у звичайному абзаці; у заголовках, списках і таблицях розрив ігнорується,
// щоб не порушити структуру документа.
const PAGE_BREAK = '<br class="rg-page-break" />';
function applyPageBreaks(html) {
  let out = '',
    rest = html,
    i;
  while ((i = rest.indexOf(PAGE_BREAK)) >= 0) {
    const before = rest.slice(0, i);
    const open = /<p( style="[^"]*")?>(?:(?!<\/p>|<p[ >]|<li|<td|<th|<h[1-6])[\s\S])*$/.exec(out + before);
    out += before + (open ? `</p><div style="break-before:page"></div><p${open[1] || ''}>` : '');
    rest = rest.slice(i + PAGE_BREAK.length);
  }
  return (out + rest).replace(/<p(?: style="[^"]*")?><\/p>/g, '');
}

export async function docxToHtml(buffer) {
  const result = await mammoth.convertToHtml(
    { buffer },
    {
      styleMap: STYLE_MAP,
      transformDocument: mammoth.transforms.paragraph(markParagraph),
    },
  );
  return applyPageBreaks(applyMarkers(result.value));
}

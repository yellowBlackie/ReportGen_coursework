// Змінні теги шаблону: класифікація, налаштування адміністратором і перевірка значень, які вводить користувач.
//
// Види тегів:
//  - системні — обчислюються сервером ({{date}}, {{user}}, {{grand_total}}, {{rows}}…), у форму не потрапляють;
//  - фільтри даних — змінюють вибірку з БД ({{date_from}}, {{date_to}}, {{department}}, {{customer}});
//    для шаблонів, що виводять дані з БД, стандартні фільтри (дати й підрозділ) додаються автоматично;
//  - користувацькі — будь-які інші теги поза циклами ({{manager_name}}), значення лише підставляється в текст;
//  - поля циклу — теги всередині {{#each rows}}…{{/each}} (поля рядка даних), у форму не потрапляють;
//  - непідтримувані — складені ({{a.b}}) та службові назви (__proto__ тощо), у форму не потрапляють.
// Налаштування зберігаються в templates.parameter_settings ({fields:{ключ:{label,type,required,hidden,source,options}}}).
// Ключ тегу змінити не можна (він збігається з текстом шаблону); редагуються підпис, тип, обов'язковість і значення.
import { query } from './db.js';
import { ValidationError } from './errors.js';
import { normalizeParams } from './template.js';

const TAG_RE = /{{\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*}}/g;
const EACH_RE = /{{#each\s+([a-zA-Z_][a-zA-Z0-9_.]*)\s*}}([\s\S]*?){{\/each}}/g;
const KEY_RE = /^[a-zA-Z_][a-zA-Z0-9_]{0,63}$/;
const RESERVED = new Set(['__proto__', 'constructor', 'prototype', 'hasOwnProperty', 'toString', 'valueOf']);

export const SYSTEM_TAGS = {
  date: 'Дата формування звіту',
  user: 'Email користувача',
  rows: 'Рядки даних (для циклу {{#each rows}})',
  grand_total: 'Загальна сума за вибіркою',
  row_count: 'Кількість рядків у таблиці',
  total_count: 'Кількість записів за фільтрами',
  row_limit: 'Максимальна кількість рядків у таблиці',
  rows_truncated: 'Ознака неповної таблиці',
  period_start: 'Початок періоду (з фільтра «Дата початку»)',
  period_end: 'Кінець періоду (з фільтра «Дата кінця»)',
};
// Теги, наявність яких означає, що шаблон виводить дані з БД (тоді потрібні фільтри вибірки).
const DATA_TAGS = new Set([
  'rows',
  'grand_total',
  'row_count',
  'total_count',
  'row_limit',
  'rows_truncated',
  'period_start',
  'period_end',
]);
export const FILTERS = {
  date_from: { type: 'date', label: 'Дата початку', standard: true },
  date_to: { type: 'date', label: 'Дата кінця', standard: true },
  department: { type: 'select', source: 'departments', label: 'Підрозділ', standard: true },
  customer: { type: 'text', label: 'Клієнт (частина назви)', standard: false, maxLength: 120 },
};
export const TYPES = { text: 'Текст', number: 'Число', date: 'Дата', select: 'Вибір зі списку' };
// Дозволені джерела значень для списків. SQL — фіксовані константи; значення від користувача передаються лише параметрами.
export const SOURCES = {
  manual: { label: 'Список, заданий адміністратором' },
  departments: {
    label: 'Підрозділи (з бази продажів)',
    list: 'SELECT DISTINCT department AS v FROM sales ORDER BY 1 LIMIT 500',
    exists: 'SELECT 1 FROM sales WHERE department=$1 LIMIT 1',
  },
  customers: {
    label: 'Клієнти (з бази продажів)',
    list: 'SELECT DISTINCT customer AS v FROM sales ORDER BY 1 LIMIT 500',
    exists: 'SELECT 1 FROM sales WHERE customer=$1 LIMIT 1',
  },
};
export const LIMITS = { fields: 40, label: 100, options: 100, option: 100, text: 500 };

export async function sourceValues(source) {
  const s = SOURCES[source];
  if (!s?.list) return [];
  return (await query(s.list)).rows.map(r => r.v);
}
async function sourceHas(source, value) {
  return (await query(SOURCES[source].exists, [value])).rowCount > 0;
}

// Розбір тексту шаблону на види тегів (цикли обробляються так само, як у renderTemplate: до двох рівнів).
export function analyzeTemplate(html) {
  let text = String(html || '');
  const loops = new Set(),
    loopFields = new Set();
  for (let pass = 0; pass < 2; pass++) {
    const prev = text;
    text = text.replace(EACH_RE, (_, name, inner) => {
      loops.add(name);
      for (const m of inner.matchAll(TAG_RE)) loopFields.add(m[1]);
      return '';
    });
    if (text === prev) break;
  }
  const top = [];
  for (const m of text.matchAll(TAG_RE)) if (!top.includes(m[1])) top.push(m[1]);
  const system = [],
    unsupported = [],
    custom = [],
    filters = [];
  for (const key of top) {
    if (Object.hasOwn(SYSTEM_TAGS, key)) system.push(key);
    else if (Object.hasOwn(FILTERS, key)) filters.push(key);
    else if (!KEY_RE.test(key) || RESERVED.has(key)) unsupported.push(key);
    else custom.push(key);
  }
  for (const l of loops) if (Object.hasOwn(SYSTEM_TAGS, l) && !system.includes(l)) system.push(l);
  const usesData = [...system, ...loops].some(k => DATA_TAGS.has(k));
  // Порядок полів форми: фільтри (стандартний порядок), далі користувацькі теги в порядку появи.
  const filterKeys = Object.keys(FILTERS).filter(
    k => filters.includes(k) || (usesData && FILTERS[k].standard),
  );
  return {
    filterKeys,
    custom,
    system,
    loopFields: [...loopFields].filter(k => !top.includes(k)),
    loops: [...loops],
    unsupported,
    usesData,
  };
}

const isPlainObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const storedFields = template => {
  const f = template?.parameter_settings?.fields;
  return isPlainObject(f) ? f : {};
};
const cleanOptions = list =>
  Array.isArray(list)
    ? [
        ...new Set(
          list
            .filter(o => typeof o === 'string')
            .map(o => o.trim())
            .filter(Boolean),
        ),
      ].slice(0, LIMITS.options)
    : [];

// Ефективний перелік полів форми: автоматичне виявлення + збережені налаштування адміністратора.
export function templateFields(template) {
  const a = analyzeTemplate(template?.content_html);
  const stored = storedFields(template);
  const fields = [];
  for (const key of a.filterKeys) {
    const f = FILTERS[key],
      s = isPlainObject(stored[key]) ? stored[key] : {};
    fields.push({
      key,
      kind: 'filter',
      type: f.type,
      source: f.source || null,
      options: [],
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : f.label,
      required: s.required === true,
      hidden: s.hidden === true,
    });
  }
  for (const key of a.custom.slice(0, LIMITS.fields)) {
    const s = isPlainObject(stored[key]) ? stored[key] : {};
    const type = Object.hasOwn(TYPES, s.type) ? s.type : 'text';
    const source =
      type === 'select' && Object.hasOwn(SOURCES, s.source) ? s.source : type === 'select' ? 'manual' : null;
    fields.push({
      key,
      kind: 'custom',
      type,
      source,
      options: source === 'manual' ? cleanOptions(s.options) : [],
      label: typeof s.label === 'string' && s.label.trim() ? s.label.trim() : key,
      required: s.required === true,
      hidden: false,
    });
  }
  return { fields, analysis: a };
}

// Перевірка налаштувань, надісланих адміністратором. Повертає очищений об'єкт для збереження.
export function validateSettings(template, body) {
  if (!isPlainObject(body) || !isPlainObject(body.fields))
    throw new ValidationError("Очікується об'єкт fields з налаштуваннями тегів");
  const { fields } = templateFields(template);
  const known = new Map(fields.map(f => [f.key, f]));
  const entries = Object.entries(body.fields);
  if (entries.length > LIMITS.fields) throw new ValidationError(`Забагато тегів (максимум ${LIMITS.fields})`);
  const result = {};
  for (const [key, raw] of entries) {
    const field = known.get(key);
    if (!field)
      throw new ValidationError(
        `Тег «${String(key).slice(0, 64)}» відсутній у шаблоні або не налаштовується`,
      );
    if (!isPlainObject(raw)) throw new ValidationError(`Некоректні налаштування тегу «${key}»`);
    const allowed =
      field.kind === 'filter'
        ? ['label', 'required', 'hidden', 'type', 'source']
        : ['label', 'required', 'type', 'source', 'options'];
    for (const prop of Object.keys(raw))
      if (!allowed.includes(prop))
        throw new ValidationError(
          `Недопустиме налаштування «${String(prop).slice(0, 40)}» для тегу «${key}»`,
        );
    const out = {};
    if (raw.label !== undefined) {
      if (typeof raw.label !== 'string' || !raw.label.trim() || raw.label.trim().length > LIMITS.label)
        throw new ValidationError(`Підпис тегу «${key}»: текст від 1 до ${LIMITS.label} символів`);
      out.label = raw.label.trim();
    }
    for (const flag of ['required', 'hidden'])
      if (raw[flag] !== undefined) {
        if (typeof raw[flag] !== 'boolean')
          throw new ValidationError(`Тег «${key}»: «${flag}» має бути true або false`);
        out[flag] = raw[flag];
      }
    if (out.required && out.hidden)
      throw new ValidationError(`Тег «${key}»: приховане поле не може бути обов'язковим`);
    if (field.kind === 'filter') {
      // Тип і джерело стандартних фільтрів фіксовані: вони визначають запит до БД.
      if (raw.type !== undefined && raw.type !== FILTERS[key].type)
        throw new ValidationError(`Тип фільтра «${key}» змінити не можна`);
      if (raw.source !== undefined && raw.source !== (FILTERS[key].source || null))
        throw new ValidationError(`Джерело фільтра «${key}» змінити не можна`);
    } else {
      const type = raw.type === undefined ? 'text' : raw.type;
      if (!Object.hasOwn(TYPES, type))
        throw new ValidationError(
          `Тег «${key}»: недопустимий тип (дозволено: ${Object.keys(TYPES).join(', ')})`,
        );
      out.type = type;
      if (type === 'select') {
        const source = raw.source === undefined ? 'manual' : raw.source;
        if (!Object.hasOwn(SOURCES, source))
          throw new ValidationError(`Тег «${key}»: недопустиме джерело значень`);
        out.source = source;
        if (source === 'manual') {
          if (!Array.isArray(raw.options) || raw.options.some(o => typeof o !== 'string'))
            throw new ValidationError(`Тег «${key}»: вкажіть список значень`);
          if (raw.options.some(o => o.trim().length > LIMITS.option))
            throw new ValidationError(`Тег «${key}»: значення списку не довші за ${LIMITS.option} символів`);
          const options = cleanOptions(raw.options);
          if (!options.length) throw new ValidationError(`Тег «${key}»: список значень порожній`);
          if (raw.options.filter(o => o.trim()).length > LIMITS.options)
            throw new ValidationError(`Тег «${key}»: не більше ${LIMITS.options} значень у списку`);
          out.options = options;
        } else if (raw.options !== undefined && !(Array.isArray(raw.options) && !raw.options.length))
          throw new ValidationError(`Тег «${key}»: для джерела з бази список значень не задається`);
      } else if (raw.source !== undefined && raw.source !== null)
        throw new ValidationError(`Тег «${key}»: джерело значень задається лише для списку`);
      else if (raw.options !== undefined && !(Array.isArray(raw.options) && !raw.options.length))
        throw new ValidationError(`Тег «${key}»: список значень задається лише для типу «Вибір зі списку»`);
    }
    result[key] = out;
  }
  // Налаштування тегів, яких зараз немає в шаблоні, зберігаються (шаблон могли тимчасово змінити).
  const stored = storedFields(template);
  for (const [key, value] of Object.entries(stored))
    if (!known.has(key) && KEY_RE.test(key) && !RESERVED.has(key) && !Object.hasOwn(result, key))
      result[key] = value;
  return { version: 1, fields: result };
}

// Опис параметрів для клієнта: поля форми з готовими варіантами списків. Адміністратор бачить і приховані поля.
export async function describeParameters(template, { admin = false } = {}) {
  const { fields, analysis } = templateFields(template);
  const out = [];
  for (const f of fields) {
    if (f.hidden && !admin) continue;
    const field = { ...f };
    if (f.type === 'select') field.options = f.source === 'manual' ? f.options : await sourceValues(f.source);
    if (!admin) delete field.hidden;
    out.push(field);
  }
  const result = { fields: out };
  if (admin)
    Object.assign(result, {
      system: analysis.system.map(key => ({ key, description: SYSTEM_TAGS[key] })),
      loopFields: analysis.loopFields,
      unsupported: analysis.unsupported,
      usesData: analysis.usesData,
      types: Object.entries(TYPES).map(([id, label]) => ({ id, label })),
      sources: Object.entries(SOURCES).map(([id, s]) => ({ id, label: s.label })),
    });
  return result;
}

function checkDate(value, label, key) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value))
    throw new ValidationError(`Поле «${label}»: введіть дату у форматі РРРР-ММ-ДД`, key);
  const [y, m, d] = value.split('-').map(Number),
    dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d)
    throw new ValidationError(`Поле «${label}»: такої дати не існує`, key);
}

// Перевірка значень параметрів відповідно до налаштувань шаблону (незалежно від перевірки на клієнті).
// Невідомі ключі відкидаються. Повертає фільтри для вибірки, значення користувацьких тегів і об'єкт для історії.
// requireValues:false — лише для перегляду чернетки з маркерами: незаповнене обов'язкове поле
// показується маркером, а не блокує перегляд. Типи й формати значень перевіряються завжди.
export async function resolveParameters(template, raw, { requireValues = true } = {}) {
  if (raw === undefined || raw === null) raw = {};
  if (!isPlainObject(raw)) throw new ValidationError('Некоректні параметри звіту');
  const { fields } = templateFields(template);
  const filters = {},
    values = {};
  for (const f of fields) {
    if (f.hidden) continue;
    const v = Object.hasOwn(raw, f.key) ? raw[f.key] : undefined;
    if (v !== undefined && v !== null && typeof v !== 'string' && typeof v !== 'number')
      throw new ValidationError(`Поле «${f.label}» має некоректне значення`, f.key);
    if (typeof v === 'number' && !Number.isFinite(v))
      throw new ValidationError(`Поле «${f.label}» має некоректне значення`, f.key);
    const s = v === undefined || v === null ? '' : String(v).trim();
    if (!s) {
      if (f.required && requireValues) throw new ValidationError(`Заповніть поле «${f.label}»`, f.key);
      continue;
    }
    const maxLength = FILTERS[f.key]?.maxLength || LIMITS.text;
    let value = s;
    if (f.type === 'text') {
      if (s.length > maxLength)
        throw new ValidationError(`Поле «${f.label}»: не довше ${maxLength} символів`, f.key);
    } else if (f.type === 'number') {
      if (!/^-?\d{1,15}(?:[.,]\d{1,6})?$/.test(s))
        throw new ValidationError(`Поле «${f.label}» має бути числом`, f.key);
      value = s.replace(',', '.');
    } else if (f.type === 'date') {
      checkDate(s, f.label, f.key);
    } else if (f.type === 'select') {
      const ok =
        f.source === 'manual'
          ? f.options.includes(s)
          : s.length <= LIMITS.option * 2 && (await sourceHas(f.source, s));
      if (!ok) throw new ValidationError(`Поле «${f.label}»: оберіть значення зі списку`, f.key);
    }
    (f.kind === 'filter' ? filters : values)[f.key] = value;
  }
  if (filters.date_from && filters.date_to && filters.date_from > filters.date_to)
    throw new ValidationError('Дата початку пізніше дати кінця', 'date_from');
  const normalized = normalizeParams(filters);
  return { filters: normalized, values, stored: { ...normalized, ...values } };
}

// Після заміни вмісту шаблону (новий файл або редагування HTML): налаштування зберігаються лише для тегів,
// які лишилися в новому вмісті; нові теги отримають типові налаштування (їх просто немає в збереженому об'єкті).
export function retainSettingsFor(html, settings) {
  const a = analyzeTemplate(html);
  const keep = new Set([...a.filterKeys, ...a.custom]);
  const fields = isPlainObject(settings?.fields) ? settings.fields : {};
  return { version: 1, fields: Object.fromEntries(Object.entries(fields).filter(([key]) => keep.has(key))) };
}

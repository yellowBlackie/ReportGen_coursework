// Змінні теги шаблону (P2-B): класифікація, налаштування й перевірка значень. Без БД
// (джерела значень з бази перевіряються в parameters-api.test.js).
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  analyzeTemplate,
  templateFields,
  validateSettings,
  resolveParameters,
  LIMITS,
} from '../src/parameters.js';
import { blocksToHtml } from '../src/template.js';

const tpl = (html, fields = {}) => ({ content_html: html, parameter_settings: { fields } });
const rejects = async (fn, re, field) =>
  assert.rejects(
    fn,
    err => err.status === 400 && re.test(err.message) && (field === undefined || err.field === field),
  );
const SALES = blocksToHtml([
  { type: 'heading', content: 'Звіт' },
  { type: 'text', content: 'Період: {{period_start}} — {{period_end}}' },
  { type: 'variable', content: 'department', label: 'Відділ' },
  {
    type: 'table',
    columns: [
      { key: 'document_no', label: 'Документ' },
      { key: 'amount', label: 'Сума' },
    ],
  },
  { type: 'variable', content: 'grand_total', label: 'Загалом' },
]);

describe('Виявлення та класифікація тегів', () => {
  test('стандартний шаблон конструктора: фільтри дат і підрозділу, системні теги, поля рядків — не поля форми', () => {
    const a = analyzeTemplate(SALES);
    assert.deepEqual(a.filterKeys, ['date_from', 'date_to', 'department']);
    assert.deepEqual(a.custom, []);
    assert.deepEqual(a.system.sort(), ['grand_total', 'period_end', 'period_start', 'rows']);
    assert.deepEqual(a.loopFields.sort(), ['amount', 'document_no']);
    assert.equal(a.usesData, true);
  });
  test('користувацькі теги у порядку появи, без дублікатів; системні й циклові — окремо', () => {
    const a = analyzeTemplate(
      '<p>{{manager_name}} {{date}} {{ invoice_no }} {{manager_name}}</p>{{#each rows}}<i>{{customer}} {{note}}</i>{{/each}}',
    );
    assert.deepEqual(a.custom, ['manager_name', 'invoice_no']);
    assert.deepEqual(a.loopFields.sort(), ['customer', 'note']);
    assert.deepEqual(
      a.filterKeys,
      ['date_from', 'date_to', 'department'],
      'шаблон з {{#each rows}} отримує стандартні фільтри',
    );
  });
  test('шаблон без даних з БД: лише теги з тексту; фільтр додається, тільки якщо його тег є в шаблоні', () => {
    assert.deepEqual(analyzeTemplate('<p>Акт для {{manager_name}}, {{date}}</p>').filterKeys, []);
    const a = analyzeTemplate('<p>З {{date_from}} для {{customer}}</p>');
    assert.deepEqual(a.filterKeys, ['date_from', 'customer']);
    assert.equal(a.usesData, false);
  });
  test('службові конструкції не стають полями: {{#each}}, {{/each}}, кілька циклів, зайвий {{/each}}', () => {
    // Вкладені цикли шаблонізатор не підтримує (пошук {{/each}} нежадібний), тому аналіз повторює саме його поведінку.
    const a = analyzeTemplate(
      '{{#each rows}}{{document_no}}{{/each}}<p>{{title}}</p>{{#each rows}}{{amount}}{{/each}}{{/each}}{{#each}}',
    );
    assert.deepEqual(a.custom, ['title']);
    assert.deepEqual(a.loopFields.sort(), ['amount', 'document_no']);
    assert.ok(!a.custom.includes('each') && !a.custom.includes('rows'));
  });
  test('некоректні й небезпечні назви тегів не стають полями і не спричиняють помилок', () => {
    const a = analyzeTemplate(
      '{{__proto__}} {{constructor}} {{a.b}} {{1abc}} {{ x-y }} {{' +
        'z'.repeat(80) +
        '}} {{ok_tag}} {{<script>}} {{}}',
    );
    assert.deepEqual(a.custom, ['ok_tag']);
    assert.deepEqual(a.unsupported.sort(), ['__proto__', 'a.b', 'constructor', 'z'.repeat(80)].sort());
  });
  test('порожній або відсутній вміст', () => {
    assert.deepEqual(analyzeTemplate(null).custom, []);
    assert.deepEqual(templateFields({}).fields, []);
  });
});

describe('Налаштування тегів адміністратором', () => {
  const t = tpl(
    '<p>{{manager_name}} {{amount_limit}} {{signed_on}} {{region}}</p>{{#each rows}}{{document_no}}{{/each}}',
  );
  test("збереження підписів, типів, обов'язковості, списку значень і джерел", () => {
    const s = validateSettings(t, {
      fields: {
        manager_name: { label: ' ПІБ керівника ', required: true, type: 'text' },
        amount_limit: { label: 'Ліміт', type: 'number' },
        signed_on: { type: 'date' },
        region: {
          label: 'Регіон',
          type: 'select',
          source: 'manual',
          options: ['Київ', ' Львів ', 'Київ', ''],
        },
        department: { label: 'Відділ продажу', required: true },
        date_from: { hidden: true },
      },
    });
    assert.deepEqual(s.fields.manager_name, { label: 'ПІБ керівника', required: true, type: 'text' });
    assert.deepEqual(s.fields.region, {
      label: 'Регіон',
      type: 'select',
      source: 'manual',
      options: ['Київ', 'Львів'],
    });
    const { fields } = templateFields({ ...t, parameter_settings: s });
    assert.deepEqual(
      fields.map(f => [f.key, f.type, f.required, f.hidden]),
      [
        ['date_from', 'date', false, true],
        ['date_to', 'date', false, false],
        ['department', 'select', true, false],
        ['manager_name', 'text', true, false],
        ['amount_limit', 'number', false, false],
        ['signed_on', 'date', false, false],
        ['region', 'select', false, false],
      ],
    );
    assert.equal(fields.find(f => f.key === 'department').label, 'Відділ продажу');
  });
  test('джерела з бази: лише дозволені (departments, customers)', () => {
    assert.equal(
      validateSettings(t, { fields: { region: { type: 'select', source: 'customers' } } }).fields.region
        .source,
      'customers',
    );
    assert.throws(
      () => validateSettings(t, { fields: { region: { type: 'select', source: 'SELECT * FROM users' } } }),
      /недопустиме джерело/,
    );
    assert.throws(
      () => validateSettings(t, { fields: { region: { type: 'select', source: 'users' } } }),
      /недопустиме джерело/,
    );
    assert.throws(
      () =>
        validateSettings(t, { fields: { region: { type: 'select', source: 'customers', options: ['x'] } } }),
      /не задається/,
    );
  });
  test('некоректні налаштування відхиляються з 400 і зрозумілим повідомленням', () => {
    const bad = [
      [null, /Очікується/],
      [{ fields: [] }, /Очікується/],
      [{ fields: { unknown_tag: {} } }, /відсутній у шаблоні/],
      [{ fields: { document_no: { label: 'x' } } }, /відсутній у шаблоні/],
      [{ fields: { date: { label: 'x' } } }, /відсутній у шаблоні/],
      [{ fields: { manager_name: { type: 'sql' } } }, /недопустимий тип/],
      [{ fields: { manager_name: { label: '' } } }, /Підпис/],
      [{ fields: { manager_name: { label: 'x'.repeat(LIMITS.label + 1) } } }, /Підпис/],
      [{ fields: { manager_name: { required: 'так' } } }, /true або false/],
      [{ fields: { manager_name: { query: 'DROP TABLE users' } } }, /Недопустиме налаштування/],
      [{ fields: { manager_name: { hidden: true } } }, /Недопустиме налаштування/],
      [{ fields: { region: { type: 'select', source: 'manual', options: [] } } }, /порожній/],
      [{ fields: { region: { type: 'select', options: 'Київ' } } }, /вкажіть список/],
      [{ fields: { region: { type: 'select', options: ['x'.repeat(LIMITS.option + 1)] } } }, /не довші/],
      [
        {
          fields: {
            region: {
              type: 'select',
              options: Array.from({ length: LIMITS.options + 1 }, (_, i) => 'v' + i),
            },
          },
        },
        /не більше/,
      ],
      [{ fields: { manager_name: { type: 'text', options: ['a'] } } }, /лише для типу/],
      [{ fields: { manager_name: { type: 'text', source: 'manual' } } }, /лише для списку/],
      [{ fields: { date_from: { type: 'text' } } }, /змінити не можна/],
      [{ fields: { department: { source: 'customers' } } }, /змінити не можна/],
      [{ fields: { date_from: { hidden: true, required: true } } }, /не може бути обов'язковим/],
      [{ fields: { manager_name: 'текст' } }, /Некоректні налаштування/],
    ];
    for (const [body, re] of bad)
      assert.throws(
        () => validateSettings(t, body),
        err => err.status === 400 && re.test(err.message),
        JSON.stringify(body),
      );
  });
  test('налаштування відсутніх зараз тегів зберігаються (шаблон могли змінити)', () => {
    const old = tpl('<p>{{manager_name}}</p>', { old_tag: { label: 'Старий' } });
    assert.deepEqual(validateSettings(old, { fields: { manager_name: { label: 'ПІБ' } } }).fields, {
      manager_name: { label: 'ПІБ', type: 'text' },
      old_tag: { label: 'Старий' },
    });
  });
  test('пошкоджені збережені налаштування не ламають форму (беруться типові значення)', () => {
    const { fields } = templateFields(
      tpl('<p>{{x}} {{y}}</p>', { x: { type: 'evil', label: 42, required: 'yes' }, y: 'рядок' }),
    );
    assert.deepEqual(
      fields.map(f => [f.key, f.type, f.label, f.required]),
      [
        ['x', 'text', 'x', false],
        ['y', 'text', 'y', false],
      ],
    );
  });
});

describe('Перевірка значень параметрів (сервер)', () => {
  const t = tpl(
    '<p>{{manager_name}} {{amount_limit}} {{signed_on}} {{region}}</p>{{#each rows}}{{document_no}}{{/each}}',
    {
      manager_name: { label: 'ПІБ керівника', required: true, type: 'text' },
      amount_limit: { label: 'Ліміт', type: 'number' },
      signed_on: { label: 'Дата підпису', type: 'date' },
      region: { label: 'Регіон', type: 'select', source: 'manual', options: ['Київ', 'Львів'] },
    },
  );
  test('коректні значення: фільтри окремо від користувацьких тегів; невідомі ключі відкидаються', async () => {
    const r = await resolveParameters(t, {
      manager_name: ' Коваленко О.М. ',
      amount_limit: '1500,5',
      signed_on: '2026-11-18',
      region: 'Львів',
      date_from: '2026-10-01',
      date_to: '2026-10-31',
      isAdmin: true,
      document_no: 'X',
      date: 'підміна',
    });
    assert.deepEqual(r.filters, { date_from: '2026-10-01', date_to: '2026-10-31' });
    assert.deepEqual(r.values, {
      manager_name: 'Коваленко О.М.',
      amount_limit: '1500.5',
      signed_on: '2026-11-18',
      region: 'Львів',
    });
    assert.deepEqual(r.stored, {
      date_from: '2026-10-01',
      date_to: '2026-10-31',
      manager_name: 'Коваленко О.М.',
      amount_limit: '1500.5',
      signed_on: '2026-11-18',
      region: 'Львів',
    });
  });
  test("обов'язкове поле: порожнє, пробіли або відсутнє — 400 з назвою поля", async () => {
    for (const v of [undefined, '', '   ', null])
      await rejects(
        () => resolveParameters(t, { manager_name: v }),
        /Заповніть поле «ПІБ керівника»/,
        'manager_name',
      );
  });
  test('типи: число, дата, список, довжина тексту', async () => {
    const ok = { manager_name: 'А' };
    await rejects(
      () => resolveParameters(t, { ...ok, amount_limit: '12abc' }),
      /має бути числом/,
      'amount_limit',
    );
    await rejects(
      () => resolveParameters(t, { ...ok, amount_limit: '1e9' }),
      /має бути числом/,
      'amount_limit',
    );
    await rejects(() => resolveParameters(t, { ...ok, signed_on: '18.11.2026' }), /РРРР-ММ-ДД/, 'signed_on');
    await rejects(() => resolveParameters(t, { ...ok, signed_on: '2026-02-30' }), /не існує/, 'signed_on');
    await rejects(
      () => resolveParameters(t, { ...ok, region: 'Одеса' }),
      /оберіть значення зі списку/,
      'region',
    );
    await rejects(
      () => resolveParameters(t, { ...ok, manager_name: 'x'.repeat(LIMITS.text + 1) }),
      /не довше 500/,
      'manager_name',
    );
    assert.equal((await resolveParameters(t, { ...ok, amount_limit: -42 })).values.amount_limit, '-42');
  });
  test('порядок дат і некоректні дати фільтрів', async () => {
    const ok = { manager_name: 'А' };
    await rejects(
      () => resolveParameters(t, { ...ok, date_from: '2026-11-10', date_to: '2026-11-01' }),
      /Дата початку пізніше дати кінця/,
      'date_from',
    );
    await rejects(
      () => resolveParameters(t, { ...ok, date_from: '2026-13-01' }),
      /РРРР-ММ-ДД|не існує/,
      'date_from',
    );
  });
  test("небезпечні значення: об'єкти, масиви, нескінченність — 400; SQL/HTML як текст приймаються (екрануються при підстановці)", async () => {
    for (const v of [{ $ne: '' }, ['a'], { toString: 'x' }, Infinity, NaN, true])
      await rejects(() => resolveParameters(t, { manager_name: v }), /некоректне значення/, 'manager_name');
    for (const raw of [[], 'рядок', 42])
      await rejects(() => resolveParameters(t, raw), /Некоректні параметри/);
    const r = await resolveParameters(t, {
      manager_name: "'; DROP TABLE users; -- <script>alert(1)</script>",
    });
    assert.equal(r.values.manager_name, "'; DROP TABLE users; -- <script>alert(1)</script>");
  });
  test('приховані фільтри ігноруються навіть якщо значення передано', async () => {
    const hidden = tpl('{{#each rows}}{{document_no}}{{/each}}', { date_from: { hidden: true } });
    assert.deepEqual(
      (await resolveParameters(hidden, { date_from: '2026-10-01', date_to: '2026-10-31' })).filters,
      { date_to: '2026-10-31' },
    );
  });
  test('старий шаблон без налаштувань приймає старий формат параметрів', async () => {
    const r = await resolveParameters(
      { content_html: SALES },
      { date_from: '2026-10-01', date_to: '2026-11-30', department: '' },
    );
    assert.deepEqual(r.filters, { date_from: '2026-10-01', date_to: '2026-11-30' });
    assert.deepEqual(await resolveParameters({ content_html: SALES }, undefined), {
      filters: {},
      values: {},
      stored: {},
    });
  });
});

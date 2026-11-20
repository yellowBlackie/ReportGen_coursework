import test from 'node:test';
import assert from 'node:assert/strict';
import { ValidationError, isUuid } from '../src/errors.js';
import { validateBlocks, blocksToHtml, normalizeParams, documentHtml, escapeLike } from '../src/template.js';
import { resolveTestDatabaseUrl, assertSafeTestDatabase } from './support/testDb.js';

const table = columns => [{ type: 'table', columns }];
const rejects400 = (fn, message) =>
  assert.throws(
    fn,
    err => err instanceof ValidationError && err.status === 400 && (!message || message.test(err.message)),
  );

test('UUID: приймає коректні та відхиляє некоректні значення', () => {
  assert.equal(isUuid('668bab9e-5bf7-4a58-98bd-35fe34cbcbb8'), true);
  assert.equal(isUuid('668BAB9E-5BF7-4A58-98BD-35FE34CBCBB8'), true);
  for (const bad of [
    'not-a-uuid',
    '',
    null,
    undefined,
    123,
    {},
    '668bab9e5bf74a5898bd35fe34cbcbb8',
    '668bab9e-5bf7-4a58-98bd-35fe34cbcbb8x',
  ])
    assert.equal(isUuid(bad), false, String(bad));
});

test('колонки таблиці: null відхиляється з 400, а не TypeError', () =>
  rejects400(() => validateBlocks(table([null])), /колонк/i));
test('колонки таблиці: число замість об’єкта відхиляється', () =>
  rejects400(() => validateBlocks(table([42])), /колонк/i));
test('колонки таблиці: масив замість об’єкта відхиляється', () =>
  rejects400(() => validateBlocks(table([['amount']])), /колонк/i));
test('колонки таблиці: ключ-об’єкт відхиляється', () =>
  rejects400(() => validateBlocks(table([{ key: { x: 1 }, label: 'A' }])), /колонк/i));
test('колонки таблиці: ключ з недопустимими символами відхиляється', () =>
  rejects400(() => validateBlocks(table([{ key: 'a b}}', label: 'A' }])), /колонк/i));
test('колонки таблиці: підпис-об’єкт відхиляється', () =>
  rejects400(() => validateBlocks(table([{ key: 'amount', label: {} }])), /підпис/i));
test('колонки таблиці: задовгий підпис відхиляється', () =>
  rejects400(() => validateBlocks(table([{ key: 'amount', label: 'x'.repeat(201) }])), /підпис/i));
test('колонки таблиці: порожній список відхиляється', () =>
  rejects400(() => validateBlocks(table([])), /12/));
test('колонки таблиці: columns не масив відхиляється', () =>
  rejects400(() => validateBlocks(table('amount')), /12/));
test('блок null відхиляється з 400', () => rejects400(() => validateBlocks([null])));
test('вміст блоку-об’єкт відхиляється', () =>
  rejects400(() => validateBlocks([{ type: 'text', content: { a: 1 } }])));
test('змінна з недопустимою назвою відхиляється на етапі валідації', () =>
  rejects400(() => validateBlocks([{ type: 'variable', content: 'a}}{{b' }]), /змінна/i));
test('blocks не масив відхиляється з 400', () => rejects400(() => validateBlocks({}), /40/));
test('коректна таблиця з підписом і без нього проходить', () => {
  assert.equal(validateBlocks(table([{ key: 'amount', label: 'Сума' }, { key: 'customer' }])), true);
  assert.match(
    blocksToHtml(table([{ key: 'amount', label: 'Сума' }, { key: 'customer' }])),
    /<th>customer<\/th>/,
  );
});

test('параметри: помилки дат мають статус 400', () => {
  rejects400(() => normalizeParams({ date_from: '2026-13-01' }));
  rejects400(() => normalizeParams({ date_from: '01.10.2026' }));
  rejects400(() => normalizeParams({ date_from: '2026-11-10', date_to: '2026-11-01' }));
});
test('параметри: об’єкт замість рядка відхиляється', () =>
  rejects400(() => normalizeParams({ department: { $ne: 1 } })));
test('параметри: числове значення приводиться до рядка', () =>
  assert.deepEqual(normalizeParams({ customer: 42 }), { customer: '42' }));

test('escapeLike екранує спецсимволи LIKE', () => {
  assert.equal(escapeLike('100%'), '100\\%');
  assert.equal(escapeLike('a_b'), 'a\\_b');
  assert.equal(escapeLike('c:\\x'), 'c:\\\\x');
  assert.equal(escapeLike('Весна'), 'Весна');
});

test('documentHtml: повідомлення про неповну вибірку екранується', () => {
  const html = documentHtml('<p>x</p>', 'Звіт', '<b>Увага</b>');
  assert.match(html, /class="report-notice"/);
  assert.match(html, /&lt;b&gt;Увага&lt;\/b&gt;/);
});
test('documentHtml: без повідомлення розмітка не змінюється', () =>
  assert.doesNotMatch(documentHtml('<p>x</p>', 'Звіт'), /<p class="report-notice"/));

test('тестова БД: назва виводиться з робочої з суфіксом _test', () => {
  const url = resolveTestDatabaseUrl({ DATABASE_URL: 'postgresql://u:p@localhost:5432/reportgen' });
  assert.equal(new URL(url).pathname, '/reportgen_test');
});
test('тестова БД: відмова працювати з робочою базою', () => {
  assert.throws(
    () => assertSafeTestDatabase('postgresql://u:p@h/reportgen', 'postgresql://u:p@h/reportgen'),
    /_test/,
  );
  assert.throws(
    () => assertSafeTestDatabase('postgresql://u:p@h/reportgen_test', 'postgresql://u:p@h/reportgen_test'),
    /збігається/,
  );
  assert.equal(
    assertSafeTestDatabase('postgresql://u:p@h/reportgen_test', 'postgresql://u:p@h/reportgen'),
    'reportgen_test',
  );
});

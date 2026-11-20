import test from 'node:test';
import assert from 'node:assert/strict';
import {
  escapeHtml,
  extractVariables,
  renderTemplate,
  blocksToHtml,
  normalizeParams,
  validateBlocks,
} from '../src/template.js';
test('escapes unsafe characters', () => assert.equal(escapeHtml('<script>"'), '&lt;script&gt;&quot;'));
test('substitutes variables safely', () =>
  assert.equal(renderTemplate('<p>{{user}}</p>', { user: '<Bob>' }), '<p>&lt;Bob&gt;</p>'));
test('loops over database rows', () =>
  assert.equal(
    renderTemplate('{{#each rows}}<b>{{customer}}</b>{{/each}}', {
      rows: [{ customer: 'A' }, { customer: 'B' }],
    }),
    '<b>A</b><b>B</b>',
  ));
test('discovers document tags', () =>
  assert.deepEqual(extractVariables('<p>{{date}} {{user}} {{date}}</p>'), ['date', 'user']));
test('builds a table', () =>
  assert.match(
    blocksToHtml([{ type: 'table', columns: [{ key: 'amount', label: 'Сума' }] }]),
    /{{#each rows}}/,
  ));
test('rejects bad blocks', () => assert.throws(() => validateBlocks([{ type: 'script' }])));
test('checks dates', () =>
  assert.throws(() => normalizeParams({ date_from: '2026-11-10', date_to: '2026-11-09' })));
test('strips extraneous params', () =>
  assert.deepEqual(normalizeParams({ title: 'ABC', isAdmin: true }), { title: 'ABC' }));

test('rejects impossible calendar dates', () =>
  assert.throws(() => normalizeParams({ date_from: '2026-02-30' }), /Дата не існує/));
test('accepts a valid leap day', () =>
  assert.deepEqual(normalizeParams({ date_from: '2028-02-29' }), { date_from: '2028-02-29' }));
test('escapes unsafe content in table rows', () =>
  assert.equal(
    renderTemplate('{{#each rows}}<td>{{customer}}</td>{{/each}}', { rows: [{ customer: '<img src=x>' }] }),
    '<td>&lt;img src=x&gt;</td>',
  ));
test('does not execute unknown template syntax', () =>
  assert.equal(renderTemplate('<p>{{constructor.prototype}}</p>', {}), '<p></p>'));
test('rejects tables with too many columns', () =>
  assert.throws(
    () =>
      validateBlocks([
        { type: 'table', columns: Array.from({ length: 13 }, (_, i) => ({ key: 'k' + i, label: 'K' })) },
      ]),
    /12/,
  ));

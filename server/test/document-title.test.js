// Заголовок документа звіту і формат періоду (без БД).
//  - автоматичний <h1> із назвою шаблону не дублює перший заголовок шаблону з тим самим текстом;
//    заголовки, додані користувачем, не видаляються; <title> (метадані PDF) лишається завжди;
//  - period_start/period_end показуються як ДД.ММ.РРРР, а фільтри date_from/date_to лишаються ISO.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { documentHtml, blocksToHtml, formatUaDate } from '../src/template.js';

const body = html => html.split('<body>')[1];

test('перший заголовок шаблону збігається з назвою — автоматичний <h1> не додається', () => {
  const inner = blocksToHtml([
    { type: 'heading', content: 'Звіт про продажі' },
    { type: 'text', content: 'Текст' },
  ]);
  const html = documentHtml(inner, 'Звіт про продажі');
  assert.doesNotMatch(body(html), /<h1>/);
  assert.equal(body(html).match(/Звіт про продажі/g).length, 1, 'назва показана один раз');
  assert.match(html, /<title>Звіт про продажі<\/title>/);
});

test('збіг без урахування регістру, пробілів, вкладених тегів і HTML-сутностей', () => {
  for (const [inner, title] of [
    ['<h1>  звіт   ПРО продажі </h1><p>x</p>', 'Звіт про продажі'],
    ['<h2 style="text-align:center"><strong>Акт</strong> звірки</h2>', 'Акт звірки'],
    ['\n<h3>Звіт &amp; Ко</h3>', 'Звіт & Ко'],
  ])
    assert.ok(
      body(documentHtml(inner, title)).startsWith(inner),
      `документ починається з вмісту шаблону: ${inner}`,
    );
});

test('інший перший заголовок, заголовок не першим або без заголовків — <h1> з назвою лишається', () => {
  for (const inner of [
    '<h2>Продажі за жовтень</h2>',
    '<p>Вступ</p><h2>Звіт про продажі</h2>',
    '<p>Лише текст</p>',
    '<h4>Звіт про продажі</h4>',
  ]) {
    const html = body(documentHtml(inner, 'Звіт про продажі'));
    assert.match(html, /^<h1>Звіт про продажі<\/h1>/, inner);
    assert.ok(html.includes(inner), 'вміст шаблону не змінено');
  }
});

test('кілька заголовків і порожній заголовок: жоден блок шаблону не зникає', () => {
  // Кілька заголовків, перший збігається з назвою: автоматичний <h1> не додається, усі заголовки лишаються.
  const several = '<h1>Звіт</h1><h2>Звіт</h2><p>Текст</p><h2>Підсумки</h2>';
  assert.equal(body(documentHtml(several, 'Звіт')), several + '</body></html>');
  // Порожній перший заголовок не вважається збігом: назва додається, порожній блок зберігається.
  for (const inner of ['<h1></h1><p>Текст</p>', '<h2>   </h2><h2>Звіт</h2>']) {
    const html = body(documentHtml(inner, 'Звіт'));
    assert.match(html, /^<h1>Звіт<\/h1>/, inner);
    assert.ok(html.includes(inner), 'вміст шаблону не змінено');
  }
});

test('повідомлення про неповну вибірку показується й без автоматичного <h1>', () => {
  const html = body(documentHtml('<h2>Звіт</h2><p>x</p>', 'Звіт', 'Показано перші 500 записів'));
  assert.match(html, /^<p class="report-notice">Показано перші 500 записів<\/p><h2>Звіт<\/h2>/);
});

test('formatUaDate: ISO → ДД.ММ.РРРР; інші значення — без змін', () => {
  assert.equal(formatUaDate('2026-10-01'), '01.10.2026');
  assert.equal(formatUaDate('2028-02-29'), '29.02.2028');
  assert.equal(formatUaDate('Усі дати'), 'Усі дати');
  assert.equal(formatUaDate(''), '');
  assert.equal(formatUaDate(undefined), undefined);
});

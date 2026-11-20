// Імпорт шаблонів: що зберігається з HTML і DOCX та що гарантовано вирізається. Без БД і без Chrome.
import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeTemplateHtml, docxToHtml } from '../src/importer.js';
import { buildDocx, solidPng } from './support/docx.js';

const png = solidPng(8, 8).toString('base64');

describe('Очищення HTML-шаблону: форматування зберігається', () => {
  test('теги текстового форматування', () => {
    const html =
      '<p><strong>a</strong><b>b</b><em>c</em><i>d</i><u>e</u><s>f</s><del>g</del><sub>2</sub><sup>3</sup><small>h</small><mark>i</mark></p><h5>x</h5><h6>y</h6><pre>  код</pre>';
    assert.equal(sanitizeTemplateHtml(html), html);
  });
  test('inline-стилі: вирівнювання, шрифт, інтервали, відступи, кольори, розриви сторінок', () => {
    const style =
      'text-align:justify;font-weight:bold;font-style:italic;text-decoration:underline line-through;font-size:1.5em;font-family:"Times New Roman", serif;line-height:2;text-indent:20px;margin:0 0 10pt 40px;padding-left:5mm;color:rgb(200, 0, 0);background-color:#fff8e1;break-before:page;page-break-after:always';
    const out = sanitizeTemplateHtml(`<p style='${style}'>текст</p>`);
    for (const decl of [
      'text-align:justify',
      'font-weight:bold',
      'font-style:italic',
      'text-decoration:underline line-through',
      'font-size:1.5em',
      'line-height:2',
      'text-indent:20px',
      'margin:0 0 10pt 40px',
      'padding-left:5mm',
      'color:rgb(200, 0, 0)',
      'background-color:#fff8e1',
      'break-before:page',
      'page-break-after:always',
    ])
      assert.ok(out.includes(decl), `${decl} у ${out}`);
    assert.match(out, /font-family:/);
  });
  test("таблиці: об'єднані клітинки, caption, colgroup, thead/tfoot, ширина колонок", () => {
    const html =
      '<table><caption>Підпис</caption><colgroup><col span="2" style="width:30%" /></colgroup><thead><tr><th colspan="2" style="text-align:center">Шапка</th></tr></thead><tbody><tr><td rowspan="2" style="vertical-align:top">A</td><td>B</td></tr></tbody><tfoot><tr><td>Σ</td><td>1</td></tr></tfoot></table>';
    assert.equal(sanitizeTemplateHtml(html), html);
  });
  test('списки з нумерацією та вкладеністю', () => {
    const html =
      '<ol start="3" type="a"><li>Перший<ul style="list-style-type:square"><li>вкладений</li></ul></li></ol>';
    assert.equal(sanitizeTemplateHtml(html), html);
  });
  test('вбудоване растрове зображення (data:image/png) зберігається разом із розмірами', () => {
    const out = sanitizeTemplateHtml(
      `<img src="data:image/png;base64,${png}" alt="Логотип" width="120" height="40" style="width:30mm" />`,
    );
    assert.match(
      out,
      /^<img src="data:image\/png;base64,[^"]+" alt="Логотип" width="120" height="40" style="width:30mm" \/>$/,
    );
  });
});

describe('Очищення HTML-шаблону: небезпечне вирізається', () => {
  test('зовнішні та SVG-зображення видаляються повністю', () => {
    for (const src of [
      'http://evil.example/x.png',
      '//evil.example/x.png',
      'file:///C:/secret.png',
      'data:image/svg+xml;base64,PHN2Zz4=',
      'javascript:alert(1)',
      'data:text/html;base64,PHA+',
    ])
      assert.equal(sanitizeTemplateHtml(`<p>a<img src="${src}">b</p>`), '<p>ab</p>', src);
  });
  test('CSS із url(), expression() та невідомими властивостями відкидається', () => {
    const out = sanitizeTemplateHtml(
      '<p style="background:url(http://evil.example);background-image:url(x);color:expression(alert(1));width:calc(100% - 1px);font-family:x;position:fixed;behavior:url(x.htc);color:red">t</p>',
    );
    assert.equal(out, '<p style="font-family:x;color:red">t</p>');
  });
  test('скрипти, обробники подій, посилання, стилі, форми, фрейми та SVG видаляються', () => {
    const out = sanitizeTemplateHtml(
      '<p onclick="x()" class="c" id="i">a</p><script>alert(1)</script><style>body{}</style><a href="http://evil.example">посилання</a><iframe src="x"></iframe><form><input></form><svg><circle/></svg><link rel="stylesheet" href="x"><meta http-equiv="refresh" content="0;url=x">',
    );
    assert.equal(out, '<p>a</p>посилання');
  });
  test('атрибути розмірів зображення — лише числа; некоректні значення стилів відкидаються', () => {
    const out = sanitizeTemplateHtml(
      `<img src="data:image/png;base64,${png}" width="100%;x" height="1e9" style="width:expression(1);height:20px" />`,
    );
    assert.doesNotMatch(out, /width="|height="|expression/);
    assert.match(out, /style="height:20px"/);
  });
});

describe('Перетворення DOCX → HTML', () => {
  test('заголовки, Title, вирівнювання, відступи, жирний/курсив/підкреслення/закреслення, індекси', async () => {
    const html = await docxToHtml(
      await buildDocx([
        { style: 'Title', runs: ['Титул'] },
        { style: 'Heading1', align: 'center', runs: ['Заголовок по центру'] },
        { style: 'Heading2', runs: ['Підзаголовок'] },
        {
          runs: [
            { text: 'Жирний', bold: true },
            ' ',
            { text: 'курсив', italic: true },
            ' ',
            { text: 'підкреслений', underline: true },
            ' ',
            { text: 'закреслений', strike: true },
            ' м',
            { text: '2', vertAlign: 'superscript' },
            ' H',
            { text: '2', vertAlign: 'subscript' },
            'O',
          ],
        },
        { align: 'right', runs: ['Праворуч'] },
        { align: 'both', indentTwips: 720, runs: ['По ширині з відступом'] },
        { indentTwips: 360, runs: ['Відступ 18pt'] },
      ]),
    );
    assert.equal(
      html,
      '<h1>Титул</h1><h1 style="text-align:center">Заголовок по центру</h1><h2>Підзаголовок</h2>' +
        '<p><strong>Жирний</strong> <em>курсив</em> <u>підкреслений</u> <s>закреслений</s> м<sup>2</sup> H<sub>2</sub>O</p>' +
        '<p style="text-align:right">Праворуч</p><p style="text-align:justify;margin-left:36pt">По ширині з відступом</p><p style="margin-left:18pt">Відступ 18pt</p>',
    );
    assert.equal(sanitizeTemplateHtml(html), html, 'санітизатор не прибирає перенесене форматування');
  });
  test('списки: марковані, нумеровані, вкладені', async () => {
    const html = await docxToHtml(
      await buildDocx([
        { list: 'bullet', runs: ['М1'] },
        { list: 'bullet', level: 1, runs: ['М1.1'] },
        { list: 'bullet', runs: ['М2'] },
        { list: 'number', runs: ['Н1'] },
        { list: 'number', runs: ['Н2'] },
      ]),
    );
    assert.equal(
      html,
      '<ul><li>М1<ul><li>М1.1</li></ul></li><li>М2</li></ul><ol><li>Н1</li><li>Н2</li></ol>',
    );
  });
  test("таблиця: рядок заголовка, об'єднані клітинки, вирівнювання в клітинці", async () => {
    const html = sanitizeTemplateHtml(
      await docxToHtml(
        await buildDocx([
          {
            table: {
              header: true,
              rows: [[{ text: 'Шапка', span: 2 }], ['A1', { text: 'B1', align: 'right' }]],
            },
          },
        ]),
      ),
    );
    assert.equal(
      html,
      '<table><thead><tr><th colspan="2"><p>Шапка</p></th></tr></thead><tbody><tr><td><p>A1</p></td><td><p style="text-align:right">B1</p></td></tr></tbody></table>',
    );
  });
  test('зображення PNG вбудовується як data:image/png', async () => {
    const html = sanitizeTemplateHtml(
      await docxToHtml(await buildDocx([{ runs: ['Логотип: ', { image: solidPng(20, 10), alt: 'Лого' }] }])),
    );
    assert.match(html, /^<p>Логотип: <img alt="Лого" src="data:image\/png;base64,[A-Za-z0-9+/=]+" \/><\/p>$/);
  });
  test('розрив сторінки (Ctrl+Enter) переноситься; у списку — ігнорується без порушення структури', async () => {
    const html = await docxToHtml(
      await buildDocx([
        { align: 'center', runs: ['До', { pageBreak: true }, 'Після'] },
        { runs: [{ pageBreak: true }] },
        { runs: ['Окремий абзац'] },
        { list: 'bullet', runs: ['Пункт', { pageBreak: true }, 'далі'] },
      ]),
    );
    assert.equal(
      html,
      '<p style="text-align:center">До</p><div style="break-before:page"></div><p style="text-align:center">Після</p><div style="break-before:page"></div><p>Окремий абзац</p><ul><li>Пунктдалі</li></ul>',
    );
    assert.equal(sanitizeTemplateHtml(html), html);
  });
  test('змінні шаблону зберігаються; службові символи з тексту DOCX не дають підмінити стиль', async () => {
    const html = await docxToHtml(
      await buildDocx([
        { align: 'right', runs: ['Дата: {{date}}'] },
        { runs: ['\uE000rg:color:red;background:url(x)\uE001Текст'] },
        { runs: ['\uE000rg:text-align:center\uE001Ще'] },
      ]),
    );
    assert.equal(
      html,
      '<p style="text-align:right">Дата: {{date}}</p><p>rg:color:red;background:url(x)Текст</p><p>rg:text-align:centerЩе</p>',
    );
  });
  test('порожній абзац з вирівнюванням не зʼявляється; абзац із пробілів — без службових стилів (як у mammoth)', async () => {
    assert.equal(
      await docxToHtml(
        await buildDocx([
          { align: 'center', runs: [] },
          { runs: ['Текст'] },
          { align: 'right', runs: ['  '] },
        ]),
      ),
      '<p>Текст</p><p>  </p>',
    );
  });
});

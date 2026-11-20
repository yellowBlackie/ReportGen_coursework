// Генератор тестових DOCX з різними типами форматування (WordprocessingML вручну, архів через jszip).
// Підтримує: стилі заголовків, вирівнювання, відступи, міжрядковий інтервал, жирний/курсив/підкреслення,
// розмір і колір шрифту, марковані й нумеровані списки, таблиці з об'єднаними клітинками, зображення PNG.
import JSZip from 'jszip';

const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const W =
  'xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"';

function run(r, images) {
  if (typeof r === 'string') r = { text: r };
  if (r.pageBreak) return '<w:r><w:br w:type="page"/></w:r>';
  if (r.image) {
    const id = `rIdImg${images.length + 1}`;
    images.push({ id, data: r.image });
    const cx = Math.round((r.widthMm || 40) * 36000),
      cy = Math.round((r.heightMm || 20) * 36000);
    return `<w:r><w:drawing><wp:inline><wp:extent cx="${cx}" cy="${cy}"/><wp:docPr id="${images.length}" name="img${images.length}" descr="${esc(r.alt || '')}"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:nvPicPr><pic:cNvPr id="${images.length}" name="img"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="${id}"/></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="${cx}" cy="${cy}"/></a:xfrm><a:prstGeom prst="rect"/></pic:spPr></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r>`;
  }
  const props = [
    r.bold && '<w:b/>',
    r.italic && '<w:i/>',
    r.underline && '<w:u w:val="single"/>',
    r.strike && '<w:strike/>',
    r.color && `<w:color w:val="${r.color}"/>`,
    r.sizePt && `<w:sz w:val="${r.sizePt * 2}"/>`,
    r.vertAlign && `<w:vertAlign w:val="${r.vertAlign}"/>`,
  ]
    .filter(Boolean)
    .join('');
  return `<w:r>${props ? `<w:rPr>${props}</w:rPr>` : ''}<w:t xml:space="preserve">${esc(r.text)}</w:t></w:r>`;
}
function paragraph(p, images) {
  if (typeof p === 'string') p = { runs: [p] };
  const ppr = [
    p.style && `<w:pStyle w:val="${p.style}"/>`,
    p.list &&
      `<w:numPr><w:ilvl w:val="${p.level || 0}"/><w:numId w:val="${p.list === 'bullet' ? 1 : 2}"/></w:numPr>`,
    p.lineTwips && `<w:spacing w:line="${p.lineTwips}" w:lineRule="auto"/>`,
    p.indentTwips && `<w:ind w:left="${p.indentTwips}"/>`,
    p.align && `<w:jc w:val="${p.align}"/>`,
    p.pageBreakBefore && '<w:pageBreakBefore/>',
  ]
    .filter(Boolean)
    .join('');
  return `<w:p>${ppr ? `<w:pPr>${ppr}</w:pPr>` : ''}${(p.runs || []).map(r => run(r, images)).join('')}</w:p>`;
}
function table(t, images) {
  const rows = t.rows
    .map(
      (row, ri) =>
        `<w:tr>${t.header && ri === 0 ? '<w:trPr><w:tblHeader/></w:trPr>' : ''}${row
          .map(cell => {
            const c = typeof cell === 'string' ? { text: cell } : cell;
            const tcpr = c.span ? `<w:tcPr><w:gridSpan w:val="${c.span}"/></w:tcPr>` : '';
            return `<w:tc>${tcpr}${paragraph({ runs: [{ text: c.text, bold: c.bold }], align: c.align }, images)}</w:tc>`;
          })
          .join('')}</w:tr>`,
    )
    .join('');
  const cols = Math.max(...t.rows.map(r => r.reduce((n, c) => n + (c.span || 1), 0)));
  return `<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/></w:tblPr><w:tblGrid>${'<w:gridCol w:w="2000"/>'.repeat(cols)}</w:tblGrid>${rows}</w:tbl>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:styles ${W}>
<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
<w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/></w:style>
${[1, 2, 3].map(n => `<w:style w:type="paragraph" w:styleId="Heading${n}"><w:name w:val="heading ${n}"/><w:basedOn w:val="Normal"/></w:style>`).join('')}
<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/></w:style></w:styles>`;
const NUMBERING = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:numbering ${W}>
<w:abstractNum w:abstractNumId="0"><w:lvl w:ilvl="0"><w:numFmt w:val="bullet"/><w:lvlText w:val="•"/></w:lvl><w:lvl w:ilvl="1"><w:numFmt w:val="bullet"/><w:lvlText w:val="o"/></w:lvl></w:abstractNum>
<w:abstractNum w:abstractNumId="1"><w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/></w:lvl><w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="lowerLetter"/><w:lvlText w:val="%2)"/></w:lvl></w:abstractNum>
<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num><w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>`;

// body: масив елементів — рядок, {runs,...} (абзац) або {table:{rows}}.
export async function buildDocx(body) {
  const images = [];
  const xml = body.map(el => (el.table ? table(el.table, images) : paragraph(el, images))).join('');
  const zip = new JSZip();
  zip.file(
    '[Content_Types].xml',
    `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/><Override PartName="/word/numbering.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml"/></Types>`,
  );
  zip.file(
    '_rels/.rels',
    '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
  );
  zip.file(
    'word/_rels/document.xml.rels',
    `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rIdStyles" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/><Relationship Id="rIdNum" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering" Target="numbering.xml"/>${images.map((im, i) => `<Relationship Id="${im.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/image${i + 1}.png"/>`).join('')}</Relationships>`,
  );
  zip.file('word/styles.xml', STYLES);
  zip.file('word/numbering.xml', NUMBERING);
  images.forEach((im, i) => zip.file(`word/media/image${i + 1}.png`, im.data));
  zip.file(
    'word/document.xml',
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?><w:document ${W}><w:body>${xml}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/></w:sectPr></w:body></w:document>`,
  );
  return zip.generateAsync({ type: 'nodebuffer' });
}

// Мінімальний коректний PNG заданого кольору (для тестів зображень), без сторонніх бібліотек.
import { deflateSync, crc32 } from 'node:zlib';
export function solidPng(width, height, [r, g, b] = [220, 40, 40]) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td) >>> 0);
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const rowLen = 1 + width * 3,
    raw = Buffer.alloc(rowLen * height);
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const o = y * rowLen + 1 + x * 3;
      raw[o] = r;
      raw[o + 1] = g;
      raw[o + 2] = b;
    }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

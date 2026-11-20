// Аналіз реального PDF для тестів: розмір сторінок, текст із координатами, шрифти, рендер у PNG.
// Використовується pdfjs-dist (devDependency); координати переведено в міліметри від верхнього лівого кута.
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';

const PT_TO_MM = 25.4 / 72;
export const A4 = { width: 210, height: 297 };

export async function inspectPdf(buffer, { render = false, scale = 1.5 } = {}) {
  const task = getDocument({
    data: new Uint8Array(buffer),
    useSystemFonts: false,
    isEvalSupported: false,
    fontExtraProperties: true,
    verbosity: 0,
  });
  const doc = await task.promise;
  const pages = [];
  for (let n = 1; n <= doc.numPages; n++) {
    const page = await doc.getPage(n);
    const vp = page.getViewport({ scale: 1 });
    const ops = await page.getOperatorList();
    // Справжні назви шрифтів (наприклад, Arial-BoldMT) доступні після завантаження операторів сторінки.
    const fonts = {};
    let images = 0;
    for (let i = 0; i < ops.fnArray.length; i++)
      if (ops.fnArray[i] === OPS.paintImageXObject || ops.fnArray[i] === OPS.paintInlineImageXObject)
        images++;
    for (let i = 0; i < ops.fnArray.length; i++)
      if (ops.fnArray[i] === OPS.setFont) {
        const id = ops.argsArray[i][0];
        try {
          fonts[id] = page.commonObjs.get(id)?.name || id;
        } catch {
          fonts[id] = id;
        }
      }
    const tc = await page.getTextContent();
    const items = tc.items
      .filter(it => it.str.trim())
      .map(it => {
        const [a, b, , d, e, f] = it.transform;
        const size = Math.hypot(a, b) || Math.abs(d);
        return {
          str: it.str,
          x: e * PT_TO_MM,
          y: (vp.height - f) * PT_TO_MM,
          width: it.width * PT_TO_MM,
          height: size * PT_TO_MM,
          size,
          font: fonts[it.fontName] || it.fontName,
        };
      });
    let png = null;
    if (render) {
      const v = page.getViewport({ scale });
      const { canvas, context } = doc.canvasFactory.create(Math.ceil(v.width), Math.ceil(v.height));
      await page.render({ canvasContext: context, viewport: v, canvas }).promise;
      png = canvas.toBuffer('image/png');
    }
    pages.push({
      number: n,
      width: vp.width * PT_TO_MM,
      height: vp.height * PT_TO_MM,
      items,
      images,
      text: items.map(i => i.str).join(' '),
      png,
    });
    page.cleanup();
  }
  await task.destroy();
  return { pageCount: pages.length, pages, text: pages.map(p => p.text).join('\n') };
}

// Межі всього тексту на сторінці (мм) — для перевірки полів і відсутності обрізаного тексту.
export function textBounds(page) {
  if (!page.items.length) return null;
  return {
    left: Math.min(...page.items.map(i => i.x)),
    right: Math.max(...page.items.map(i => i.x + i.width)),
    top: Math.min(...page.items.map(i => i.y - i.height)),
    bottom: Math.max(...page.items.map(i => i.y)),
  };
}
export const isBold = item => /bold|black|heavy|semibold/i.test(item.font);
export const isItalic = item => /italic|oblique/i.test(item.font);
export const allItems = pdf => pdf.pages.flatMap(p => p.items.map(i => ({ ...i, page: p.number })));
export const findItem = (pdf, re) => allItems(pdf).find(i => re.test(i.str));
export const findItems = (pdf, re) => allItems(pdf).filter(i => re.test(i.str));
// Текст без пробілів і переносів — для перевірки, що довге слово відображено повністю.
export const compactText = pdf =>
  pdf.pages
    .map(p => p.items.map(i => i.str).join(''))
    .join('')
    .replace(/\s+/g, '');

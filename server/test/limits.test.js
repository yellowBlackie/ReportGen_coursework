// Ліміти частоти й одночасності генерації звітів через API (знижені значення лише для цього процесу).
// Працює тільки з окремою тестовою БД.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, chromeAvailable } from './support/harness.js';

const h = await createHarness({
  PDF_RATE_LIMIT_PER_MIN: '3',
  PREVIEW_RATE_LIMIT_PER_MIN: '5',
  PDF_MAX_CONCURRENT: '1',
  PDF_MAX_QUEUE: '0',
});
const BAD_DATES = { parameters: { date_from: '2026-11-10', date_to: '2026-11-01' } };

describe('Обмеження частоти та одночасності генерації', { skip: h.skip }, () => {
  let admin,
    template,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    admin = await h.createUser(`admin${n++}@t.test`, { role: 'admin' });
    template = await h.createTemplate(admin, { published: true });
  });

  test('preview: перевищення ліміту дає 429 з Retry-After і зрозумілим повідомленням', async () => {
    for (let i = 0; i < 5; i++)
      assert.equal(
        (await h.api('POST', `/api/templates/${template.id}/preview`, { user: admin, body: {} })).status,
        200,
        `запит ${i + 1}`,
      );
    const r = await h.api('POST', `/api/templates/${template.id}/preview`, { user: admin, body: {} });
    h.assertSafeError(r, 429);
    assert.match(r.json.error, /Забагато запитів/);
    assert.ok(Number(r.headers.get('retry-after')) > 0);
    assert.ok(
      r.headers.get('ratelimit-policy') || r.headers.get('ratelimit'),
      'стандартні заголовки RateLimit',
    );
  });

  test('ліміт рахується окремо для кожного користувача', async () => {
    const user = await h.createUser(`user${n++}@t.test`);
    for (let i = 0; i < 6; i++)
      await h.api('POST', `/api/templates/${template.id}/preview`, { user: admin, body: {} });
    assert.equal(
      (await h.api('POST', `/api/templates/${template.id}/preview`, { user: admin, body: {} })).status,
      429,
    );
    assert.equal(
      (await h.api('POST', `/api/templates/${template.id}/preview`, { user, body: {} })).status,
      200,
      'інший користувач не заблокований',
    );
  });

  test('PDF: після 3 запитів за хвилину — 429, без запуску Chrome', async () => {
    for (let i = 0; i < 3; i++)
      assert.equal(
        (await h.api('POST', `/api/templates/${template.id}/pdf`, { user: admin, body: BAD_DATES })).status,
        400,
      );
    const r = await h.api('POST', `/api/templates/${template.id}/pdf`, { user: admin, body: BAD_DATES });
    h.assertSafeError(r, 429);
    assert.match(r.json.error, /PDF/);
    const other = await h.createUser(`other${n++}@t.test`);
    assert.equal(
      (await h.api('POST', `/api/templates/${template.id}/pdf`, { user: other, body: BAD_DATES })).status,
      400,
      'інший користувач не заблокований',
    );
  });

  test('«Сторінки PDF» мають спільний ліміт з генерацією PDF (не обходять його)', async () => {
    for (let i = 0; i < 2; i++)
      assert.equal(
        (await h.api('POST', `/api/templates/${template.id}/pdf`, { user: admin, body: BAD_DATES })).status,
        400,
      );
    assert.equal(
      (await h.api('POST', `/api/templates/${template.id}/pdf-preview`, { user: admin, body: BAD_DATES }))
        .status,
      400,
    );
    h.assertSafeError(
      await h.api('POST', `/api/templates/${template.id}/pdf-preview`, { user: admin, body: BAD_DATES }),
      429,
    );
    h.assertSafeError(
      await h.api('POST', `/api/templates/${template.id}/pdf`, { user: admin, body: BAD_DATES }),
      429,
    );
  });

  test('неавторизовані запити отримують 401 і не впливають на ліміти', async () => {
    for (let i = 0; i < 10; i++)
      assert.equal((await h.api('POST', `/api/templates/${template.id}/preview`, { body: {} })).status, 401);
    assert.equal(
      (await h.api('POST', `/api/templates/${template.id}/preview`, { user: admin, body: {} })).status,
      200,
    );
  });

  test(
    'одночасні PDF понад ліміт сервера: 503 з Retry-After, історія лише для успішного',
    { skip: chromeAvailable() ? false : 'Chrome недоступний' },
    async () => {
      const other = await h.createUser(`other${n++}@t.test`);
      const [a, b] = await Promise.all([
        h.api('POST', `/api/templates/${template.id}/pdf`, { user: admin, body: { parameters: {} } }),
        h.api('POST', `/api/templates/${template.id}/pdf`, { user: other, body: { parameters: {} } }),
      ]);
      const statuses = [a.status, b.status].sort();
      assert.deepEqual(statuses, [200, 503], `${a.text.slice(0, 80)} | ${b.text.slice(0, 80)}`);
      const busy = a.status === 503 ? a : b,
        ok = a.status === 200 ? a : b;
      h.assertSafeError(busy, 503);
      assert.match(busy.json.error, /зайнятий/);
      assert.ok(Number(busy.headers.get('retry-after')) > 0);
      assert.equal(ok.headers.get('content-type'), 'application/pdf');
      assert.equal(ok.buffer.subarray(0, 5).toString(), '%PDF-');
      assert.equal((await h.query('SELECT count(*)::int n FROM reports')).rows[0].n, 1);
      const next = await h.api('POST', `/api/templates/${template.id}/pdf`, {
        user: other,
        body: { parameters: {} },
      });
      assert.equal(next.status, 200, 'після завершення генерації сервер знову приймає запити');
    },
  );
});

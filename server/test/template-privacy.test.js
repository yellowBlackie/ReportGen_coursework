// Email автора шаблону (owner_email) — персональні дані: у відповіді GET /api/templates/:id його бачать лише
// власник шаблону й адміністратор, а не будь-який користувач, що відкрив опублікований шаблон. Лише тестова БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';

const h = await createHarness();

describe('Приватність автора шаблону', { skip: h.skip }, () => {
  before(() => h.start());
  after(() => h.stop());

  test('owner_email бачать лише власник і адміністратор', async () => {
    await h.resetDb();
    const admin = await h.createUser('pv-admin@t.test', { role: 'admin' });
    const author = await h.createUser('pv-author@t.test');
    const reader = await h.createUser('pv-reader@t.test');
    const draft = await h.createTemplate(author);
    await h.query('UPDATE templates SET is_published=true WHERE id=$1', [draft.id]);
    const forReader = await h.api('GET', '/api/templates/' + draft.id, { user: reader });
    assert.equal(forReader.status, 200);
    assert.equal(forReader.json.template.name, 'Тестовий шаблон', 'шаблон доступний');
    assert.equal(forReader.json.template.owner_email, undefined, 'email автора не розкривається');
    assert.doesNotMatch(forReader.text, /pv-author@t\.test/);
    const forAuthor = await h.api('GET', '/api/templates/' + draft.id, { user: author });
    assert.equal(forAuthor.json.template.owner_email, 'pv-author@t.test');
    const forAdmin = await h.api('GET', '/api/templates/' + draft.id, { user: admin });
    assert.equal(forAdmin.json.template.owner_email, 'pv-author@t.test');
  });
});

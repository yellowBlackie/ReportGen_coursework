// Права доступу до всіх маршрутів API: без сесії, чужі ресурси за ID, адміністративні маршрути.
// Лише тестова БД.
import { describe, test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';

const h = await createHarness();
const PUBLIC_ROUTES = new Set([
  'GET /api/health',
  'POST /api/auth/register',
  'POST /api/auth/login',
  'POST /api/auth/verify-email',
  'POST /api/auth/resend-verification',
]);
const SOME_ID = '00000000-0000-4000-8000-000000000000';
// Маршрути беруться зі стека Express, тож новий маршрут без auth теж потрапить у перевірку.
const routes = () =>
  h.app._router.stack
    .filter(l => l.route)
    .flatMap(l => Object.keys(l.route.methods).map(m => [m.toUpperCase(), l.route.path]));

describe('Права доступу до API', { skip: h.skip }, () => {
  let owner, other, admin, privateTpl, publishedTpl, sub;
  before(async () => {
    await h.start();
    await h.resetDb();
    owner = await h.createUser('ac-owner@t.test');
    other = await h.createUser('ac-other@t.test');
    admin = await h.createUser('ac-admin@t.test', { role: 'admin' });
    privateTpl = await h.createTemplate(owner);
    publishedTpl = await h.createTemplate(admin, { published: true });
    sub = (
      await h.api('POST', '/api/subscriptions', {
        user: owner,
        body: { template_id: publishedTpl.id, frequency: 'daily', send_at: '09:00', parameters: {} },
      })
    ).json.subscription;
    await h.query(
      "INSERT INTO reports(user_id,template_id,filename,parameters) VALUES($1,$2,'ac-report.pdf','{}')",
      [owner.id, publishedTpl.id],
    );
  });
  after(() => h.stop());

  test('без сесії кожен непублічний маршрут відповідає 401', async () => {
    const checked = [];
    for (const [method, path] of routes()) {
      if (PUBLIC_ROUTES.has(`${method} ${path}`)) continue;
      const r = await h.api(method, path.replace(':id', SOME_ID), {
        body: method === 'GET' ? undefined : {},
      });
      assert.equal(r.status, 401, `${method} ${path}: ${r.text}`);
      checked.push(path);
    }
    assert.ok(checked.length > 30, 'перевірено всі захищені маршрути');
  });

  test('чужий приватний шаблон: жоден маршрут не дає ні прочитати, ні змінити його', async () => {
    const id = privateTpl.id;
    const attempts = [
      ['GET', `/api/templates/${id}`],
      ['GET', `/api/templates/${id}/usage`],
      ['GET', `/api/templates/${id}/parameters`],
      ['PUT', `/api/templates/${id}`, { name: 'Чуже' }],
      ['PUT', `/api/templates/${id}/content`, { content_html: '<p>x</p>' }],
      ['DELETE', `/api/templates/${id}`],
      ['POST', `/api/templates/${id}/preview`, {}],
      ['POST', `/api/templates/${id}/pdf`, {}],
      ['POST', `/api/templates/${id}/pdf-preview`, {}],
      ['POST', '/api/templates/draft-preview', { template_id: id, blocks: [] }],
      ['POST', '/api/subscriptions', { template_id: id, frequency: 'daily', send_at: '09:00' }],
    ];
    for (const [method, path, body] of attempts) {
      const r = await h.api(method, path, { user: other, body });
      assert.ok([400, 403, 404].includes(r.status), `${method} ${path}: ${r.status} ${r.text}`);
      assert.doesNotMatch(r.text, /ac-owner@t\.test|Тестовий шаблон/, `${method} ${path}: витік даних`);
    }
    const { rows } = await h.query('SELECT name,deleted_at FROM templates WHERE id=$1', [id]);
    assert.deepEqual(rows[0], { name: 'Тестовий шаблон', deleted_at: null });
    const list = await h.api('GET', '/api/templates', { user: other });
    assert.ok(!list.json.templates.some(t => t.id === id), 'чужий приватний шаблон не в каталозі');
  });

  test('чужа підписка й історія звітів: користувач не бачить і не змінює', async () => {
    for (const [method, path, body] of [
      ['GET', `/api/subscriptions/${sub.id}/logs`],
      ['PATCH', `/api/subscriptions/${sub.id}`, { active: false }],
      ['PATCH', `/api/subscriptions/${sub.id}`, { send_at: '10:00' }],
      ['DELETE', `/api/subscriptions/${sub.id}`],
    ]) {
      const r = await h.api(method, path, { user: other, body });
      assert.equal(r.status, 404, `${method} ${path}: ${r.text}`);
    }
    const { rows } = await h.query('SELECT active,send_at FROM subscriptions WHERE id=$1', [sub.id]);
    assert.deepEqual(rows[0], { active: true, send_at: '09:00' });
    assert.deepEqual((await h.api('GET', '/api/subscriptions', { user: other })).json.subscriptions, []);
    assert.deepEqual((await h.api('GET', '/api/reports', { user: other })).json.reports, []);
    // Адміністратор бачить чужу підписку, але змінити її розклад чи видалити не може.
    const adminList = await h.api('GET', '/api/subscriptions', { user: admin });
    assert.ok(adminList.json.subscriptions.some(s => s.id === sub.id && s.own === false));
    assert.equal(
      (await h.api('PATCH', `/api/subscriptions/${sub.id}`, { user: admin, body: { send_at: '10:00' } }))
        .status,
      403,
    );
    assert.equal((await h.api('DELETE', `/api/subscriptions/${sub.id}`, { user: admin })).status, 404);
  });

  test('адміністративні маршрути недоступні звичайному користувачу', async () => {
    const attempts = [
      ['GET', '/api/users'],
      ['PATCH', `/api/users/${owner.id}`, { role: 'admin' }],
      ['GET', '/api/admin/templates'],
      ['GET', '/api/admin/mail-logs'],
      ['POST', `/api/templates/${privateTpl.id}/restore`],
      ['PUT', `/api/templates/${publishedTpl.id}/parameters`, {}],
      ['POST', '/api/templates/upload'],
      ['POST', `/api/templates/${publishedTpl.id}/upload`],
    ];
    for (const [method, path, body] of attempts) {
      const r = await h.api(method, path, { user: other, body });
      assert.equal(r.status, 403, `${method} ${path}: ${r.text}`);
    }
    assert.equal((await h.query('SELECT role FROM users WHERE id=$1', [owner.id])).rows[0].role, 'user');
  });

  test('користувач не може опублікувати шаблон чи підвищити собі роль через тіло запиту', async () => {
    const own = await h.createTemplate(other);
    const r = await h.api('PUT', `/api/templates/${own.id}`, {
      user: other,
      body: { is_published: true, owner_id: owner.id, role: 'admin' },
    });
    assert.equal(r.status, 200, r.text);
    assert.equal(r.json.template.is_published, false);
    assert.equal(r.json.template.owner_id, other.id);
    assert.equal((await h.api('GET', '/api/me', { user: other })).json.user.role, 'user');
  });
});

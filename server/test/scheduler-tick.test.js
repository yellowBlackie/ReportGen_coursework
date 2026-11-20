// Планувальник для безкоштовного Neon: щохвилинний тик звертається до БД лише перед найближчим запуском
// (зокрема повтором після збою SMTP) або раз на SCHEDULER_RECHECK_MIN (типово 60 хв); зміни підписок через API
// будять планувальник. Лише тестова БД і mock-транспорт.
import { describe, test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './support/harness.js';
import { kyivToUtc } from '../src/schedule.js';

const h = await createHarness();
const { schedulerTick, wakeScheduler, schedulerState } = h.skip ? {} : await import('../src/scheduler.js');
const K = (y, m, d, hh, mi) => kyivToUtc(y, m, d, hh, mi);
const fakePdf = async () => Buffer.from('%PDF-1.4 test');
function transport(fail = () => null) {
  const sent = [];
  let calls = 0;
  return {
    sent,
    get calls() {
      return calls;
    },
    async sendMail(m) {
      calls++;
      const e = fail(calls);
      if (e) throw e;
      sent.push(m);
      return {};
    },
  };
}

describe('Планувальник: звернення до БД лише перед запусками', { skip: h.skip }, () => {
  let user,
    template,
    n = 0;
  before(() => h.start());
  after(() => h.stop());
  beforeEach(async () => {
    await h.resetDb();
    wakeScheduler();
    const admin = await h.createUser(`tk-admin${n}@t.test`, { role: 'admin' });
    user = await h.createUser(`tk-user${n++}@t.test`);
    template = await h.createTemplate(admin, { published: true });
  });
  // Лічильник звернень планувальника до БД (той самий пул, що й у src/db.js).
  function countDb(fn) {
    const q = h.pool.query,
      c = h.pool.connect;
    let calls = 0;
    h.pool.query = function (...a) {
      calls++;
      return q.apply(this, a);
    };
    h.pool.connect = function (...a) {
      calls++;
      return c.apply(this, a);
    };
    return fn()
      .finally(() => {
        h.pool.query = q;
        h.pool.connect = c;
      })
      .then(r => ({ result: r, calls }));
  }
  const subscribe = async body => {
    const r = await h.api('POST', '/api/subscriptions', {
      user,
      body: { template_id: template.id, frequency: 'daily', send_at: '09:00', ...body },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.subscription;
  };

  test('між запусками тик не звертається до БД; у час запуску — надсилає; далі — повторна перевірка не пізніше ніж за 60 хв', async () => {
    await subscribe();
    const t = transport();
    assert.equal(await schedulerTick(K(2026, 11, 18, 8, 0), { transport: t, renderPdf: fakePdf }), true);
    assert.equal(
      schedulerState().nextCheckAt.toISOString(),
      K(2026, 11, 18, 9, 0).toISOString(),
      'наступна перевірка — у час запуску',
    );
    for (const [hh, mi] of [
      [8, 1],
      [8, 30],
      [8, 59],
    ]) {
      const { result, calls } = await countDb(() =>
        schedulerTick(K(2026, 11, 18, hh, mi), { transport: t, renderPdf: fakePdf }),
      );
      assert.equal(result, false);
      assert.equal(calls, 0, `${hh}:${mi} — без звернень до БД`);
    }
    assert.equal(await schedulerTick(K(2026, 11, 18, 9, 0), { transport: t, renderPdf: fakePdf }), true);
    assert.equal(t.sent.length, 1);
    // Наступний запуск завтра о 09:00, але повторна перевірка — не пізніше ніж через 60 хв.
    assert.equal(schedulerState().nextCheckAt.toISOString(), K(2026, 11, 18, 10, 0).toISOString());
    assert.equal(await schedulerTick(K(2026, 11, 18, 9, 1), { transport: t, renderPdf: fakePdf }), false);
    assert.equal(t.sent.length, 1, 'без дублювання');
  });

  test('без активних підписок — одна перевірка на 60 хв', async () => {
    assert.equal(await schedulerTick(K(2026, 11, 18, 12, 0)), true);
    assert.equal(schedulerState().nextCheckAt.toISOString(), K(2026, 11, 18, 13, 0).toISOString());
    const { result, calls } = await countDb(() => schedulerTick(K(2026, 11, 18, 12, 59)));
    assert.equal(result, false);
    assert.equal(calls, 0);
    assert.equal(await schedulerTick(K(2026, 11, 18, 13, 0)), true);
  });

  test('створення, зміна й видалення підписки через API будять планувальник', async () => {
    assert.equal(await schedulerTick(K(2026, 11, 18, 12, 0)), true);
    assert.ok(schedulerState().nextCheckAt);
    const s = await subscribe({ send_at: '12:05' });
    assert.equal(schedulerState().nextCheckAt, null, 'POST скидає кеш');
    const t = transport();
    assert.equal(
      await schedulerTick(K(2026, 11, 18, 12, 1), { transport: t, renderPdf: fakePdf }),
      true,
      'нова підписка перевіряється на наступному тику',
    );
    assert.equal(schedulerState().nextCheckAt.toISOString(), K(2026, 11, 18, 12, 5).toISOString());
    await schedulerTick(K(2026, 11, 18, 12, 5), { transport: t, renderPdf: fakePdf });
    assert.equal(t.sent.length, 1);
    assert.equal(
      (await h.api('PATCH', '/api/subscriptions/' + s.id, { user, body: { active: false } })).status,
      200,
    );
    assert.equal(schedulerState().nextCheckAt, null, 'PATCH скидає кеш');
    await schedulerTick(K(2026, 11, 18, 12, 6));
    assert.equal((await h.api('DELETE', '/api/subscriptions/' + s.id, { user })).status, 200);
    assert.equal(schedulerState().nextCheckAt, null, 'DELETE скидає кеш');
  });

  test('повтор після тимчасового збою SMTP — перевірка саме в час повтору', async () => {
    await subscribe();
    const t = transport(c => (c === 1 ? Object.assign(new Error('421 busy'), { responseCode: 421 }) : null));
    await schedulerTick(K(2026, 11, 18, 8, 0), { transport: t, renderPdf: fakePdf });
    await schedulerTick(K(2026, 11, 18, 9, 0), { transport: t, renderPdf: fakePdf });
    assert.equal(t.calls, 1);
    assert.equal(schedulerState().nextCheckAt.toISOString(), K(2026, 11, 18, 9, 15).toISOString());
    assert.equal(await schedulerTick(K(2026, 11, 18, 9, 10), { transport: t, renderPdf: fakePdf }), false);
    assert.equal(await schedulerTick(K(2026, 11, 18, 9, 15), { transport: t, renderPdf: fakePdf }), true);
    assert.equal(t.sent.length, 1);
  });

  test('зміна підписки під час перевірки не губиться: кеш лишається скинутим', async () => {
    await subscribe();
    const t = transport();
    await schedulerTick(K(2026, 11, 18, 8, 0), { transport: t, renderPdf: fakePdf });
    // Під час формування звіту користувач змінює підписку (wakeScheduler з API).
    await schedulerTick(K(2026, 11, 18, 9, 0), {
      transport: t,
      renderPdf: async () => {
        wakeScheduler();
        return fakePdf();
      },
    });
    assert.equal(schedulerState().nextCheckAt, null);
    assert.equal(await schedulerTick(K(2026, 11, 18, 9, 1), { transport: t, renderPdf: fakePdf }), true);
  });

  test('БД тимчасово недоступна: тик не падає, перевірка повторюється на наступному тику, лист надсилається', async () => {
    await subscribe();
    const t = transport();
    await schedulerTick(K(2026, 11, 18, 8, 0), { transport: t, renderPdf: fakePdf });
    // Як під час «пробудження» БД або обриву мережі: кожне звернення до пулу завершується помилкою.
    const q = h.pool.query,
      c = h.pool.connect;
    const down = () =>
      Promise.reject(Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }));
    h.pool.query = down;
    h.pool.connect = down;
    try {
      assert.equal(await schedulerTick(K(2026, 11, 18, 9, 0), { transport: t, renderPdf: fakePdf }), true);
      assert.equal(schedulerState().nextCheckAt, null, 'наступний тик знову звернеться до БД');
    } finally {
      h.pool.query = q;
      h.pool.connect = c;
    }
    assert.equal(t.sent.length, 0);
    // БД знову доступна: запуск 09:00 виконується з запізненням на хвилину, один раз.
    assert.equal(await schedulerTick(K(2026, 11, 18, 9, 1), { transport: t, renderPdf: fakePdf }), true);
    await schedulerTick(K(2026, 11, 18, 9, 2), { transport: t, renderPdf: fakePdf });
    assert.equal(t.sent.length, 1);
  });
});

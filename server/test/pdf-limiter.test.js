// Модульні тести обмежувача одночасних генерацій PDF (без Chrome і без БД).
import test from 'node:test';
import assert from 'node:assert/strict';
import { createLimiter } from '../src/pdf.js';
import { HttpError } from '../src/errors.js';

const sleep = ms => new Promise(r => setTimeout(r, ms));
const is503 = err =>
  err instanceof HttpError && err.status === 503 && err.retryAfter > 0 && /зайнятий/.test(err.message);

test('одночасно виконується не більше maxConcurrent задач, черга FIFO', async () => {
  const limiter = createLimiter({ maxConcurrent: 2, maxQueue: 10, queueTimeoutMs: 5000 });
  let active = 0,
    peak = 0;
  const order = [];
  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) =>
      limiter.run(async () => {
        active++;
        peak = Math.max(peak, active);
        order.push(i);
        await sleep(20);
        active--;
        return i;
      }),
    ),
  );
  assert.deepEqual(results, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.equal(peak, 2);
  assert.deepEqual(order, [0, 1, 2, 3, 4, 5, 6, 7]);
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0 });
});

test('переповнена черга відхиляє запит одразу з 503, не накопичуючи його', async () => {
  const limiter = createLimiter({ maxConcurrent: 1, maxQueue: 2, queueTimeoutMs: 5000 });
  const settled = await Promise.allSettled(Array.from({ length: 5 }, () => limiter.run(() => sleep(50))));
  assert.equal(settled.filter(s => s.status === 'fulfilled').length, 3);
  const rejected = settled.filter(s => s.status === 'rejected');
  assert.equal(rejected.length, 2);
  for (const r of rejected) assert.ok(is503(r.reason), String(r.reason));
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0 });
});

test('черга довжиною 0: другий одночасний запит отримує 503', async () => {
  const limiter = createLimiter({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 5000 });
  const [a, b] = await Promise.allSettled([limiter.run(() => sleep(30)), limiter.run(() => sleep(30))]);
  assert.equal(a.status, 'fulfilled');
  assert.ok(is503(b.reason));
});

test('тайм-аут очікування в черзі: 503 і запит видаляється з черги', async () => {
  const limiter = createLimiter({ maxConcurrent: 1, maxQueue: 5, queueTimeoutMs: 40 });
  let ranLate = false;
  const first = limiter.run(() => sleep(150));
  const waiting = limiter.run(async () => {
    ranLate = true;
  });
  await assert.rejects(waiting, is503);
  assert.equal(limiter.stats().queued, 0);
  await first;
  assert.equal(ranLate, false, 'задача, що вичерпала час очікування, не повинна виконуватися пізніше');
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0 });
});

test('слот звільняється після помилки задачі, наступні задачі виконуються', async () => {
  const limiter = createLimiter({ maxConcurrent: 1, maxQueue: 5, queueTimeoutMs: 1000 });
  const failing = limiter.run(async () => {
    await sleep(10);
    throw new Error('render failed');
  });
  const next = limiter.run(async () => 'ok');
  await assert.rejects(failing, /render failed/);
  assert.equal(await next, 'ok');
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0 });
});

test('синхронна помилка всередині задачі також звільняє слот', async () => {
  const limiter = createLimiter({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 1000 });
  await assert.rejects(
    limiter.run(() => {
      throw new Error('sync');
    }),
    /sync/,
  );
  assert.equal(await limiter.run(async () => 42), 42);
  assert.deepEqual(limiter.stats(), { running: 0, queued: 0 });
});

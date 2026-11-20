// P2-D: календарні розрахунки розсилок у часовому поясі Europe/Kyiv (без БД).
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  kyivToUtc,
  kyivParts,
  nextOccurrence,
  latestOccurrence,
  initialRun,
  reportPeriod,
  runsOn,
  isTemporarySmtpError,
  slotKey,
  RETRY_DELAYS_MIN,
  CATCH_UP_MS,
} from '../src/schedule.js';

const iso = d => d.toISOString();
const daily = { frequency: 'daily', send_at: '09:00' };

describe('Часовий пояс Europe/Kyiv і переходи часу', () => {
  test('зимовий (UTC+2) і літній (UTC+3) час', () => {
    assert.equal(iso(kyivToUtc(2026, 1, 15, 9, 0)), '2026-01-15T07:00:00.000Z');
    assert.equal(iso(kyivToUtc(2026, 7, 15, 9, 0)), '2026-07-15T06:00:00.000Z');
  });
  test('весняний перехід: неіснуючий час 03:30 зсувається на 04:30', () => {
    const t = kyivToUtc(2027, 3, 28, 3, 30);
    assert.equal(iso(t), '2027-03-28T01:30:00.000Z');
    assert.deepEqual({ h: kyivParts(t).h, mi: kyivParts(t).mi }, { h: 4, mi: 30 });
  });
  test('осінній перехід: неоднозначний час 03:30 — перше настання, один запуск на добу', () => {
    assert.equal(iso(kyivToUtc(2026, 10, 25, 3, 30)), '2026-10-25T00:30:00.000Z');
    const s = { frequency: 'daily', send_at: '03:30' };
    const first = nextOccurrence(s, new Date('2026-10-25T00:00:00Z'));
    assert.equal(iso(first), '2026-10-25T00:30:00.000Z');
    // Наступний після першого — уже 26 жовтня, а не «друге» 03:30 того самого дня (01:30Z).
    assert.equal(iso(nextOccurrence(s, first.getTime() + 60000)), '2026-10-26T01:30:00.000Z');
  });
  test('щоденна розсилка зберігає місцевий час 09:00 через перехід часу', () => {
    const before = nextOccurrence(daily, new Date('2027-03-27T12:00:00Z'));
    const after = nextOccurrence(daily, before.getTime() + 60000);
    assert.equal(iso(before), '2027-03-28T06:00:00.000Z');
    assert.equal(iso(after), '2027-03-29T06:00:00.000Z');
    assert.equal(iso(nextOccurrence(daily, new Date('2026-10-24T12:00:00Z'))), '2026-10-25T07:00:00.000Z');
  });
  test('день запуску визначається за київською, а не UTC-датою', () => {
    // 23:30 UTC неділі = 01:30 понеділка в Києві.
    const monday = { frequency: 'weekly', day_of_week: 1, send_at: '01:30' };
    assert.equal(iso(nextOccurrence(monday, new Date('2026-11-15T20:00:00Z'))), '2026-11-15T23:30:00.000Z');
  });
});

describe('Періодичність', () => {
  test('щотижнева: обраний день тижня; без дня (старі підписки) — понеділок', () => {
    assert.equal(
      iso(
        nextOccurrence(
          { frequency: 'weekly', day_of_week: 5, send_at: '18:15' },
          new Date('2026-11-18T12:00:00Z'),
        ),
      ),
      '2026-11-20T16:15:00.000Z',
    );
    assert.equal(
      iso(nextOccurrence({ frequency: 'weekly', send_at: '09:00' }, new Date('2026-11-18T12:00:00Z'))),
      '2026-11-23T07:00:00.000Z',
    );
    assert.equal(
      iso(
        nextOccurrence(
          { frequency: 'weekly', day_of_week: 7, send_at: '09:00' },
          new Date('2026-11-18T12:00:00Z'),
        ),
      ),
      '2026-11-22T07:00:00.000Z',
    );
  });
  test('щомісячна 29/30/31: у коротших місяцях — останній день місяця', () => {
    const m = d => ({ frequency: 'monthly', day_of_month: d, send_at: '09:00' });
    assert.equal(iso(nextOccurrence(m(31), new Date('2027-02-01T00:00:00Z'))), '2027-02-28T07:00:00.000Z');
    assert.equal(iso(nextOccurrence(m(29), new Date('2027-02-01T00:00:00Z'))), '2027-02-28T07:00:00.000Z');
    assert.equal(
      iso(nextOccurrence(m(29), new Date('2028-02-01T00:00:00Z'))),
      '2028-02-29T07:00:00.000Z',
      'високосний рік',
    );
    assert.equal(iso(nextOccurrence(m(30), new Date('2028-02-01T00:00:00Z'))), '2028-02-29T07:00:00.000Z');
    assert.equal(
      iso(nextOccurrence(m(31), new Date('2026-11-01T00:00:00Z'))),
      '2026-11-30T07:00:00.000Z',
      '30-денний місяць',
    );
    assert.equal(iso(nextOccurrence(m(31), new Date('2026-12-01T00:00:00Z'))), '2026-12-31T07:00:00.000Z');
    // Після запуску 28 лютого наступний — 31 березня, а не 28-го.
    assert.equal(iso(nextOccurrence(m(31), new Date('2027-02-28T07:01:00Z'))), '2027-03-31T06:00:00.000Z');
    // Лише один запуск на місяць: 31-ше число не дає двох запусків у лютому.
    const feb = [...Array(28)].map((_, i) => ({ y: 2027, m: 2, d: i + 1 })).filter(d => runsOn(m(31), d));
    assert.deepEqual(feb, [{ y: 2027, m: 2, d: 28 }]);
  });
  test('запуск у поточну хвилину не пропускається; через хвилину — наступний', () => {
    assert.equal(iso(nextOccurrence(daily, new Date('2026-11-18T07:00:40Z'))), '2026-11-18T07:00:00.000Z');
    assert.equal(iso(nextOccurrence(daily, new Date('2026-11-18T07:01:00Z'))), '2026-11-19T07:00:00.000Z');
  });
  test('latestOccurrence — останній запуск, що вже настав', () => {
    assert.equal(iso(latestOccurrence(daily, new Date('2026-11-18T06:00:00Z'))), '2026-11-17T07:00:00.000Z');
    assert.equal(
      iso(
        latestOccurrence(
          { frequency: 'weekly', day_of_week: 1, send_at: '09:00' },
          new Date('2026-11-18T06:00:00Z'),
        ),
      ),
      '2026-11-16T07:00:00.000Z',
    );
  });
  test('initialRun не повторює вже виконаний слот (last_run_key, зокрема зі старої схеми)', () => {
    const at = new Date('2026-11-18T07:00:30Z');
    assert.equal(slotKey(nextOccurrence(daily, at)), '2026-11-18T09:00');
    assert.equal(
      iso(initialRun({ ...daily, last_run_key: '2026-11-18T09:00' }, at)),
      '2026-11-19T07:00:00.000Z',
    );
    assert.equal(
      iso(initialRun({ ...daily, last_run_key: '2026-11-17T09:00' }, at)),
      '2026-11-18T07:00:00.000Z',
    );
  });
});

describe('Динамічний звітний період (від запланованого часу запуску)', () => {
  test('попередній день, зокрема після півночі та 29 лютого', () => {
    assert.deepEqual(reportPeriod('previous_day', kyivToUtc(2026, 11, 18, 9, 0)), {
      date_from: '2026-11-17',
      date_to: '2026-11-17',
    });
    // 00:30 1 березня за Києвом — це ще 28/29 лютого за UTC; період рахується за київською датою.
    assert.deepEqual(reportPeriod('previous_day', kyivToUtc(2028, 3, 1, 0, 30)), {
      date_from: '2028-02-29',
      date_to: '2028-02-29',
    });
    assert.deepEqual(reportPeriod('previous_day', kyivToUtc(2027, 1, 1, 9, 0)), {
      date_from: '2026-12-31',
      date_to: '2026-12-31',
    });
  });
  test('попередній календарний тиждень (понеділок–неділя) для будь-якого дня запуску', () => {
    const want = { date_from: '2026-11-09', date_to: '2026-11-15' };
    assert.deepEqual(reportPeriod('previous_week', kyivToUtc(2026, 11, 16, 9, 0)), want, 'понеділок');
    assert.deepEqual(reportPeriod('previous_week', kyivToUtc(2026, 11, 22, 23, 59)), want, 'неділя');
    assert.deepEqual(
      reportPeriod('previous_week', kyivToUtc(2027, 1, 4, 9, 0)),
      { date_from: '2026-12-28', date_to: '2027-01-03' },
      'через Новий рік',
    );
  });
  test('попередній календарний місяць, зокрема лютий і січень', () => {
    assert.deepEqual(reportPeriod('previous_month', kyivToUtc(2027, 1, 1, 0, 30)), {
      date_from: '2026-12-01',
      date_to: '2026-12-31',
    });
    assert.deepEqual(reportPeriod('previous_month', kyivToUtc(2028, 3, 31, 9, 0)), {
      date_from: '2028-02-01',
      date_to: '2028-02-29',
    });
    assert.deepEqual(reportPeriod('previous_month', kyivToUtc(2026, 5, 1, 9, 0)), {
      date_from: '2026-04-01',
      date_to: '2026-04-30',
    });
  });
  test('фіксований період — null (використовуються збережені параметри)', () => {
    assert.equal(reportPeriod('fixed', new Date()), null);
  });
});

describe('Повтори SMTP', () => {
  test('тимчасові (4xx, мережеві) повторюються, постійні — ні', () => {
    assert.equal(isTemporarySmtpError({ responseCode: 421 }), true);
    assert.equal(isTemporarySmtpError({ responseCode: 451 }), true);
    assert.equal(isTemporarySmtpError({ code: 'ETIMEDOUT' }), true);
    assert.equal(isTemporarySmtpError({ code: 'ECONNECTION' }), true);
    assert.equal(isTemporarySmtpError({ responseCode: 550 }), false);
    assert.equal(isTemporarySmtpError({ responseCode: 535, code: 'EAUTH' }), false);
    assert.equal(isTemporarySmtpError({ code: 'EENVELOPE' }), false);
    assert.equal(isTemporarySmtpError(new Error('x')), false);
  });
  test('обмеження: не більше 3 спроб, догінний лист — до 24 год', () => {
    assert.deepEqual(RETRY_DELAYS_MIN, [15, 60]);
    assert.equal(CATCH_UP_MS, 24 * 3600000);
  });
});

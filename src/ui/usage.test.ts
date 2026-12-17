import { expect, test } from 'bun:test';
import type { UsageLimit } from '../core/types';
import { countdown } from './strings';
import { elapsed, tightest } from './usage';

const HOUR = 3600_000;
const now = Date.parse('2026-11-10T12:00:00Z');
const limit = (windowMinutes: number | undefined, resetsIn?: number): UsageLimit => ({
  kind: 'session',
  group: 'session',
  percent: 10,
  severity: 'normal',
  ...(windowMinutes === undefined ? {} : { windowMinutes }),
  ...(resetsIn === undefined ? {} : { resetsAt: new Date(now + resetsIn).toISOString() }),
});

test("how much of a limit's window has gone by", () => {
  // an hour of the five-hour session gone: 20 %
  expect(elapsed(limit(300, 4 * HOUR), now)).toBeCloseTo(20);
  // a day and a half of the week left
  expect(elapsed(limit(10_080, 42 * HOUR), now)).toBeCloseTo(75);
  // a window of another length, as Codex may report one: half of an hour gone
  expect(elapsed(limit(60, HOUR / 2), now)).toBeCloseTo(50);
  // a reset already past, or further off than a window: held to the meter's ends
  expect(elapsed(limit(300, -HOUR), now)).toBe(100);
  expect(elapsed(limit(300, 6 * HOUR), now)).toBe(0);
  // no reset, or a window of unknown length: no mark
  expect(elapsed(limit(300), now)).toBeUndefined();
  expect(elapsed(limit(undefined, HOUR), now)).toBeUndefined();
});

test("a plan's column in a narrow bar shows its limit closest to running out", () => {
  const at = (percent: number, severity = 'normal', gone?: number): UsageLimit => ({
    ...limit(gone === undefined ? undefined : 300, gone === undefined ? undefined : ((100 - gone) / 100) * 5 * HOUR),
    percent,
    severity,
  });
  // the fullest, where none runs ahead of its tick
  expect(tightest([at(20, 'normal', 50), at(40, 'normal', 60)], now).percent).toBe(40);
  // one ahead of its tick before a fuller one behind it
  expect(tightest([at(30, 'normal', 20), at(60, 'normal', 90)], now).percent).toBe(30);
  // a warning before one ahead of its tick, critical before a warning
  expect(tightest([at(30, 'normal', 20), at(82, 'warning', 95)], now).percent).toBe(82);
  expect(tightest([at(90, 'warning'), at(100, 'critical')], now).percent).toBe(100);
  // a budget without a tick counts by how full it is
  expect(tightest([at(5), at(12)], now).percent).toBe(12);
});

test('the time until a reset, in its two largest units', () => {
  expect(countdown(6 * 24 * HOUR + 14 * HOUR + 5 * 60_000)).toBe('6 Tage 14 Std.');
  expect(countdown(24 * HOUR)).toBe('1 Tag');
  expect(countdown(3 * HOUR + 12 * 60_000)).toBe('3 Std. 12 Min.');
  expect(countdown(41 * 60_000 + 10_000)).toBe('42 Min.');
  expect(countdown(5_000)).toBe('1 Min.');
});

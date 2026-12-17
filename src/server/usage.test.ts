import { afterEach, beforeEach, expect, jest, spyOn, test } from 'bun:test';
import type { SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk';
import { type PlanLimits, UsageMeter, UsageMeters, type UsageSource, usageOf } from './usage';
import { pass } from './testing';
import type { Harness } from '../core/agents';
import type { UsageLimit } from '../core/types';

// the clock moves only as `pass` moves it: on a busy machine real timers fire late and run into each other
beforeEach(() => void jest.useFakeTimers());
afterEach(() => void jest.useRealTimers());

const AT = new Date('2026-10-28T08:00:00Z');
const answer = (rateLimits: Record<string, unknown> | null, available = true) =>
  ({ session: {}, subscription_type: available ? 'max' : null, rate_limits_available: available, rate_limits: rateLimits, behaviors: null }) as unknown as SDKControlGetUsageResponse;

test('the endpoint’s meters as it sends them, a scoped one with what it is for', () => {
  const usage = usageOf(
    answer({
      five_hour: { utilization: 3, resets_at: '2026-10-28T10:40:00Z' },
      limits: [
        { kind: 'session', group: 'session', percent: 3, severity: 'normal', resets_at: '2026-10-28T10:40:00Z', scope: null, is_active: false },
        { kind: 'weekly_all', group: 'weekly', percent: 81, severity: 'warning', resets_at: '2026-11-02T19:00:00Z', scope: null, is_active: true },
        { kind: 'weekly_scoped', group: 'weekly', percent: 0, severity: 'normal', resets_at: null, scope: { model: { display_name: 'Fable', id: null }, surface: null } },
        { kind: 'broken' },
      ],
    }),
    AT,
  );
  expect(usage).toEqual({
    at: AT.toISOString(),
    limits: [
      { kind: 'session', group: 'session', percent: 3, resetsAt: '2026-10-28T10:40:00Z', windowMinutes: 300, severity: 'normal' },
      { kind: 'weekly_all', group: 'weekly', percent: 81, resetsAt: '2026-11-02T19:00:00Z', windowMinutes: 10_080, severity: 'warning' },
      { kind: 'weekly_scoped', group: 'weekly', scope: 'Fable', percent: 0, windowMinutes: 10_080, severity: 'normal' },
    ],
  });
});

test('from a Claude Code that passes no meters on: its five-hour, weekly and per-model windows', () => {
  const usage = usageOf(
    answer({
      five_hour: { utilization: 12, resets_at: '2026-10-28T10:40:00Z' },
      seven_day: { utilization: 40, resets_at: null },
      seven_day_opus: null,
      model_scoped: [{ display_name: 'Fable', utilization: 5, resets_at: '2026-11-02T19:00:00Z' }],
    }),
    AT,
  );
  expect(usage!.limits).toEqual([
    { kind: 'session', group: 'session', percent: 12, resetsAt: '2026-10-28T10:40:00Z', windowMinutes: 300, severity: 'normal' },
    { kind: 'weekly_all', group: 'weekly', percent: 40, windowMinutes: 10_080, severity: 'normal' },
    { kind: 'weekly_scoped', group: 'weekly', scope: 'Fable', percent: 5, resetsAt: '2026-11-02T19:00:00Z', windowMinutes: 10_080, severity: 'normal' },
  ]);
});

test('a login without plan limits has none to show', () => {
  expect(usageOf(answer(null, false))).toBeNull();
  expect(usageOf(answer({ limits: [] }, false))).toBeNull();
});

/** A source that answers what it is given, counting how often it was opened and closed. */
function fakeSource() {
  const answers: (PlanLimits | null | Error)[] = [];
  const counts = { opened: 0, closed: 0, fetched: 0 };
  const open = (): UsageSource => {
    counts.opened++;
    return {
      fetch: async () => {
        counts.fetched++;
        const a = answers.length > 1 ? answers.shift()! : answers[0]!;
        if (a instanceof Error) throw a;
        return a;
      },
      close: () => void counts.closed++,
    };
  };
  return { answers, counts, open };
}
const usage = (percent: number, at = new Date().toISOString()): PlanLimits => ({ at, limits: [{ kind: 'session', group: 'session', percent, severity: 'normal' }] });

test('fetched only while the bar shows them and a page is open; closed and forgotten once neither holds', async () => {
  const f = fakeSource();
  f.answers.push(usage(4));
  const meter = new UsageMeter(f.open, { on: true, everyMs: 60_000, lingerMs: 0 });
  let changes = 0;
  meter.onChange(() => changes++);
  await pass(0);
  expect(f.counts.opened).toBe(0);
  const page = meter.watch();
  await pass(0);
  expect(meter.current()!.limits[0]!.percent).toBe(4);
  expect(changes).toBe(1);
  // a second page asks the same session, not a new one
  const other = meter.watch();
  await meter.refresh();
  expect(f.counts.opened).toBe(1);
  page();
  page();
  other();
  await pass(0);
  expect(f.counts.closed).toBe(1);
  expect(meter.current()).toBeNull();
  // turned off, an open page fetches nothing
  meter.setOn(false);
  const again = meter.watch();
  await pass(0);
  expect(f.counts.opened).toBe(1);
  expect(meter.current()).toBeNull();
  meter.setOn(true);
  await pass(0);
  expect(meter.current()!.limits[0]!.percent).toBe(4);
  again();
  meter.stop();
});

test('a page that reloads or goes to another canvas finds the session and its numbers still there', async () => {
  const f = fakeSource();
  f.answers.push(usage(4));
  const meter = new UsageMeter(f.open, { on: true, everyMs: 60_000, lingerMs: 30 });
  const page = meter.watch();
  await pass(0);
  page();
  await pass(0);
  expect(meter.current()!.limits[0]!.percent).toBe(4);
  const next = meter.watch();
  await pass(60);
  expect(meter.current()!.limits[0]!.percent).toBe(4);
  expect(f.counts.opened).toBe(1);
  expect(f.counts.closed).toBe(0);
  // with no page left after the while, the session closes and the numbers are forgotten
  next();
  await pass(29);
  expect(f.counts.closed).toBe(0);
  await pass(1);
  expect(f.counts.closed).toBe(1);
  expect(meter.current()).toBeNull();
  meter.stop();
});

test('a source that fails is closed and a new one asked next round; what it fetched stands a few minutes', async () => {
  const f = fakeSource();
  f.answers.push(usage(4), new Error('gone'), usage(6, new Date(Date.now() - 10 * 60_000).toISOString()), new Error('gone again'));
  const meter = new UsageMeter(f.open, { on: true, everyMs: 60_000 });
  const page = meter.watch();
  await pass(0);
  await meter.refresh();
  expect(f.counts.closed).toBe(1);
  expect(meter.current()!.limits[0]!.percent).toBe(4);
  await meter.refresh();
  expect(f.counts.opened).toBe(2);
  expect(meter.current()!.limits[0]!.percent).toBe(6);
  // a failure after numbers this old takes them away
  await meter.refresh();
  expect(meter.current()).toBeNull();
  page();
  meter.stop();
});

test('a source that keeps failing is tried after more and more rounds', async () => {
  const f = fakeSource();
  f.answers.push(new Error('unknown control request'));
  const meter = new UsageMeter(f.open, { on: true, everyMs: 5 });
  const page = meter.watch();
  const tried: number[] = [];
  for (let round = 0; round <= 24; round++) {
    const before = f.counts.fetched;
    // the first as the page opens
    await pass(round ? 5 : 0);
    if (f.counts.fetched > before || !round) tried.push(round);
  }
  page();
  meter.stop();
  expect(tried).toEqual([0, 1, 3, 7, 15]);
});

test("the meters of the harnesses: each runs while its harness has a login, and its plan is shown then", async () => {
  const claude = fakeSource();
  claude.answers.push(usage(30));
  const codex = fakeSource();
  codex.answers.push(usage(60));
  const ready: Record<Harness, boolean> = { claude: true, codex: false, gemini: false, opencode: false };
  const meters = new UsageMeters(
    [
      { harness: 'claude', meter: new UsageMeter(claude.open, { everyMs: 60_000, lingerMs: 0 }) },
      { harness: 'codex', meter: new UsageMeter(codex.open, { everyMs: 60_000, lingerMs: 0 }) },
    ],
    { on: true, ready: (h) => ready[h] },
  );
  const unwatch = meters.watch();
  await pass(0);
  expect(codex.counts.opened).toBe(0);
  expect(meters.current()?.plans.map((p) => [p.harness, p.limits[0]!.percent])).toEqual([['claude', 30]]);
  // Codex logged in: its meter starts
  ready.codex = true;
  meters.update();
  await pass(0);
  // whether agents run on it or not
  expect(meters.current()?.plans.map((p) => [p.harness, p.limits[0]!.percent])).toEqual([
    ['claude', 30],
    ['codex', 60],
  ]);
  // the owner hides them: every meter stops
  meters.setOn(false);
  expect(meters.current()).toBeNull();
  expect([claude.counts.closed, codex.counts.closed]).toEqual([1, 1]);
  unwatch();
  meters.stop();
});

test("each plan shows its session above its weeks, whichever its harness reports first", async () => {
  const gemini = fakeSource();
  const limit = (kind: string, group: string, scope?: string): UsageLimit => ({ kind, group, ...(scope ? { scope } : {}), percent: 10, severity: 'normal' });
  // as agy reports them: the week before the five hours
  gemini.answers.push({ at: AT.toISOString(), limits: [limit('weekly_all', 'weekly'), limit('session', 'session'), limit('weekly_scoped', 'weekly', 'Argon')] });
  const meters = new UsageMeters([{ harness: 'gemini', meter: new UsageMeter(gemini.open, { everyMs: 60_000, lingerMs: 0 }) }], { on: true, ready: () => true });
  const unwatch = meters.watch();
  await pass(0);
  expect(meters.current()?.plans[0]!.limits.map((l) => l.kind)).toEqual(['session', 'weekly_all', 'weekly_scoped']);
  unwatch();
  meters.stop();
});

test('asked for while the bar does not show them, they are fetched once, and that answer stands for a round', async () => {
  const claude = fakeSource();
  claude.answers.push(usage(30), usage(35));
  const codex = fakeSource();
  codex.answers.push(new Error('too old'));
  const gemini = fakeSource();
  const meters = new UsageMeters(
    [
      { harness: 'claude', meter: new UsageMeter(claude.open, { everyMs: 60_000, lingerMs: 0 }) },
      { harness: 'codex', meter: new UsageMeter(codex.open, { everyMs: 60_000, lingerMs: 0 }) },
      { harness: 'gemini', meter: new UsageMeter(gemini.open, { everyMs: 60_000, lingerMs: 0 }) },
    ],
    { on: false, ready: (h) => h !== 'gemini' },
  );
  spyOn(console, 'warn').mockImplementation(() => {});
  // a plan that could not be asked, or has no login, is left out
  const [first, second] = await Promise.all([meters.now(), meters.now()]);
  expect(first?.plans.map((p) => [p.harness, p.limits[0]!.percent])).toEqual([['claude', 30]]);
  expect(second).toEqual(first);
  expect([claude.counts.opened, claude.counts.closed, gemini.counts.opened]).toEqual([1, 1, 0]);
  // the bar stays as it was
  expect(meters.current()).toBeNull();
  await pass(30_000);
  expect((await meters.now())?.plans[0]!.limits[0]!.percent).toBe(30);
  await pass(31_000);
  expect((await meters.now())?.plans[0]!.limits[0]!.percent).toBe(35);
  // with the bar showing them, its numbers
  meters.setOn(true);
  const unwatch = meters.watch();
  await pass(0);
  expect(meters.current()).not.toBeNull();
  expect((await meters.now())?.plans[0]!.limits[0]!.percent).toBe(meters.current()!.plans[0]!.limits[0]!.percent);
  unwatch();
  meters.stop();
});

import { afterEach, expect, setSystemTime, test } from 'bun:test';
import { ago, clock, day, kindLabel, madeOn, setLanguage, snoozeWhen, stamp, stateLabel, t } from './strings';

afterEach(() => setLanguage('de', []));

test('the strings follow the language set, dates and numbers too', () => {
  const d = new Date(2026, 9, 6, 15, 4);
  setLanguage('de', []);
  expect(t.newCard).toBe('Neue Aufgabe');
  expect(clock(d)).toBe('15:04');
  expect(t.archive.when(d)).toContain('15:04');
  expect(t.share.tooLarge(12.34 * 1024 * 1024)).toContain('12,3 MB');

  setLanguage('en', []);
  expect(t.newCard).toBe('New task');
  expect(clock(d)).toMatch(/03:04\sPM/);
  expect(t.archive.day(d, new Date(2026, 9, 6))).toBe('Today');
  expect(t.archive.day(d, new Date(2026, 9, 9))).toBe('Tuesday, October 6');
  expect(t.share.tooLarge(12.34 * 1024 * 1024)).toContain('12.3 MB');
});

test('the browser\'s variant of the language writes dates its way', () => {
  setLanguage('en', ['de-DE', 'en-GB']);
  expect(t.archive.day(new Date(2026, 9, 6), new Date(2026, 9, 9))).toBe('Tuesday 6 October');
  expect(clock(new Date(2026, 9, 6, 15, 4))).toBe('15:04');
});

test('a language tag Intl refuses falls back to the usual variant', () => {
  setLanguage('en', ['en-US@posix']);
  expect(clock(new Date(2026, 9, 6, 15, 4))).toMatch(/03:04\sPM/);
});

test('a card\'s state label: each state, and what goes before it, in order of precedence', () => {
  setLanguage('en', []);
  type Label = Parameters<typeof stateLabel>[0];
  const until = '2030-01-01T08:00:00Z';
  const labels: [string, Label, string][] = [
    ['snoozed on a card', { state: 'working', snoozed: { by: 'agent', on: { card: 'c', title: 'Cart', state: 'done' } } as never }, t.snooze.on('Cart', 'done', undefined)],
    ['snoozed on a contributor', { state: 'waiting', need: 'review', snoozed: { by: 'agent', contributor: { author: 'ana' } } as never }, t.snooze.contributor('ana', undefined)],
    ['snoozed until', { state: 'working', pausing: true, snoozed: { by: 'owner', until } }, t.snooze.until(snoozeWhen(until))],
    ['pausing', { state: 'working', pausing: true, kind: 'question' }, t.pause.pausing],
    ['question paused', { state: 'live', kind: 'question', paused: true }, t.pause.working],
    ['question reading', { state: 'live', kind: 'question', thread: { thinking: true } }, t.question.reading],
    ['question ready', { state: 'live', kind: 'question' }, t.question.ready],
    ['prototype discarded', { state: 'done', prototypeEnd: 'discarded', paused: true }, t.idea.ended.discarded],
    ['prototype built', { state: 'done', prototypeEnd: 'built' }, t.idea.ended.built],
    ['paused idea', { state: 'working', paused: true, idea: { status: 'open' } as never }, t.pause.idea],
    ['paused waiting', { state: 'waiting', need: 'demo', paused: true }, t.pause.waiting(t.need.demo)],
    ['paused finishing done', { state: 'done', paused: true, finishing: true }, t.pause.done],
    ['paused finishing live', { state: 'live', paused: true, finishing: true }, t.pause.live],
    ['paused inPr', { state: 'inPr', paused: true }, t.pause.inPr],
    ['paused working', { state: 'working', paused: true }, t.pause.working],
    ['restart paused waiting', { state: 'waiting', need: 'question', restartPaused: true }, t.restartPause.waiting(t.need.question)],
    ['restart paused live', { state: 'live', restartPaused: true }, t.restartPause.live],
    ['restart paused done', { state: 'done', restartPaused: true }, t.restartPause.done],
    ['restart paused inPr', { state: 'inPr', restartPaused: true }, t.restartPause.inPr],
    ['restart paused working', { state: 'working', restartPaused: true }, t.restartPause.working],
    ['following up done', { state: 'done', finishing: true, followUp: true }, t.followingUpDone],
    ['following up live', { state: 'live', finishing: true, followUp: true }, t.followingUp],
    ['finishing done', { state: 'done', finishing: true }, t.finishingDone],
    ['finishing live', { state: 'live', finishing: true }, t.finishing],
    ['finishing working', { state: 'working', finishing: true }, t.state.working],
    ['idea your turn', { state: 'working', idea: { status: 'open', yourTurn: true, thinking: false } as never }, t.idea.yourTurn],
    ['idea thinking', { state: 'working', idea: { status: 'open', yourTurn: true, thinking: true } as never }, t.idea.status.open],
    ['idea parked', { state: 'working', idea: { status: 'parked' } as never }, t.idea.status.parked],
    ['idea dropped', { state: 'working', idea: { status: 'dropped' } as never }, t.idea.status.dropped],
    ['queue checking', { state: 'planned', queue: { checking: true, since: until } }, t.queue.checking],
    ['queue paused', { state: 'planned', queue: { paused: true, since: until } }, t.queue.paused],
    ['queue slots', { state: 'planned', queue: { workspace: 'slots', since: until } }, t.queue.slot],
    ['queue workspace', { state: 'planned', queue: { workspace: 'none', since: until } as never }, t.queue.workspace],
    ['queue behind', { state: 'planned', queue: { behind: ['x'], reason: 'r', since: until } }, t.queue.waiting],
    ['landing', { state: 'waiting', need: 'demo', landing: true }, t.approving],
    ['landing review', { state: 'waiting', need: 'demo', landing: true, contribution: { held: true } }, t.review.pushingHeld],
    ['answering', { state: 'waiting', need: 'demo', answering: true }, t.answering],
    ['demo with question', { state: 'waiting', need: 'demo', question: {} }, t.demoWithQuestion],
    ['answered', { state: 'waiting', need: 'review', answered: true }, t.agentAnswered],
    ['need', { state: 'waiting', need: 'question' }, t.need.question],
    ['waiting without need', { state: 'waiting' }, t.state.waiting],
    ['review waits', { state: 'inPr', contribution: {} }, t.review.waits],
    ['opening PR', { state: 'inPr' }, t.openingPr],
    ['in PR', { state: 'inPr', pr: {} }, t.state.inPr],
    ['proposal retro', { state: 'proposal', retro: 'x' }, t.proposalByObeya],
    ['proposal setup', { state: 'proposal', proposal: { setup: true } }, t.proposalByObeya],
    ['proposal', { state: 'proposal' }, t.state.proposal],
    ['stopped', { state: 'planned', branch: 'b' }, t.stoppedState],
    ['planned', { state: 'planned' }, t.state.planned],
    ['working', { state: 'working' }, t.state.working],
    ['live', { state: 'live' }, t.state.live],
  ];
  for (const [name, card, label] of labels) expect([name, stateLabel(card)]).toEqual([name, label]);
});

test("a message's time says its day too when it was not today, and its year when that was another", () => {
  setLanguage('de', []);
  setSystemTime(new Date(2026, 5, 10, 18, 0));
  try {
    expect(stamp(new Date(2026, 5, 10, 15, 4))).toBe('15:04');
    const earlier = new Date(2026, 5, 9, 15, 4);
    expect(stamp(earlier)).toBe(`${day(earlier)}, 15:04`);
    const lastYear = new Date(2025, 1, 3, 9, 30);
    expect(stamp(lastYear)).toBe('3. Feb. 2025, 09:30');
    expect(madeOn(lastYear.toISOString())).toBe('Erstellt am Montag, 3. Februar 2025, 09:30');
    // on New Year's Day, the day before was in another year
    setSystemTime(new Date(2026, 0, 1, 10, 0));
    expect(stamp(new Date(2025, 11, 31, 15, 4))).toBe('31. Dez. 2025, 15:04');
  } finally {
    setSystemTime();
  }
});

test('an idea says what it is in its state line, not in a line above its title; a proposal to discuss as an idea still does', () => {
  setLanguage('en', []);
  expect(kindLabel({ kind: 'task', idea: { status: 'open' } as never })).toBe('');
  expect(kindLabel({ kind: 'task', proposal: { idea: true } as never })).toBe('Idea');
  expect(kindLabel({ kind: 'question' })).toBe('Question');
});

test('how long ago something was', () => {
  const now = new Date(2026, 11, 16, 14, 0).getTime();
  const at = (minutes: number) => ago(now - minutes * 60_000, now);
  setLanguage('en', []);
  expect([0, 1, 20, 59, 125].map(at)).toEqual(['now', '1 minute ago', '20 minutes ago', '59 minutes ago', '2 hours ago']);
  // by the calendar's days once it was not today or last night
  expect(at(23 * 60)).toBe('23 hours ago');
  expect(at(26 * 60)).toBe('yesterday');
  expect(at(47 * 60)).toBe('2 days ago');
  expect(at(40 * 24 * 60)).toBe('Nov 6');
  setLanguage('de', []);
  expect(at(20)).toBe('vor 20 Minuten');
});

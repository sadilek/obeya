import { expect, test } from 'bun:test';
import { Kept } from './kept';

/** A value asked for by hand: `answers` settles each ask in turn. */
function asked(o: { forMs?: number; againMs?: number } = {}) {
  let time = 0;
  const answers: { ok: (v: string) => void; fail: () => void }[] = [];
  const kept = new Kept(() => new Promise<string>((ok, no) => answers.push({ ok, fail: () => no(new Error('no')) })), { forMs: 100, failed: () => {}, now: () => time, ...o });
  return { kept, answers, pass: (ms: number) => (time += ms) };
}

test('a value is asked for once, stands a while, and stays there while it is asked again', async () => {
  const { kept, answers, pass } = asked();
  expect([kept.get(), kept.get(), kept.pending, answers.length]).toEqual([undefined, undefined, true, 1]);
  answers[0]!.ok('a');
  expect([await kept.fresh(), kept.pending, kept.get(), answers.length]).toEqual(['a', false, 'a', 1]);
  pass(100);
  expect([kept.get(), kept.pending, answers.length]).toEqual(['a', true, 2]);
});

test('a failed ask is known as one and asked again after its own time', async () => {
  const { kept, answers, pass } = asked({ againMs: 20 });
  kept.get();
  answers[0]!.fail();
  await kept.fresh();
  expect([kept.get(), kept.failed, kept.pending, answers.length]).toEqual([undefined, true, false, 1]);
  pass(20);
  kept.get();
  answers[1]!.ok('a');
  expect([await kept.fresh(), kept.failed, answers.length]).toEqual(['a', false, 2]);
});

test('an answer to an ask from before the value expired does not count', async () => {
  const { kept, answers } = asked();
  kept.get();
  kept.expire();
  kept.get();
  answers[1]!.ok('new');
  await kept.fresh();
  answers[0]!.ok('old');
  await Promise.resolve();
  expect(kept.last).toBe('new');
  kept.forget();
  expect(kept.last).toBeUndefined();
});

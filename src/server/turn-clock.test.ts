import { describe, expect, test } from 'bun:test';
import { TurnClock } from './turn-clock';

describe('the time of an agent’s turn', () => {
  test('runs while the agent works, stands still while it is held, and starts afresh with the next turn', () => {
    const c = new TurnClock();
    const at = (s: number) => s * 1000;
    expect(c.at('a', 'none', at(0))).toBeUndefined();
    expect(c.at('a', 'runs', at(10))).toEqual({ ms: 0, since: new Date(at(10)).toISOString() });
    // nothing changes while it goes on working
    expect(c.at('a', 'runs', at(30))).toEqual({ ms: 0, since: new Date(at(10)).toISOString() });
    // paused after 25 s: the time stands still
    expect(c.at('a', 'held', at(35))).toEqual({ ms: 25_000 });
    expect(c.at('a', 'held', at(500))).toEqual({ ms: 25_000 });
    // going on, it counts on from there
    expect(c.at('a', 'runs', at(600))).toEqual({ ms: 25_000, since: new Date(at(600)).toISOString() });
    // the turn over, the next one starts from nothing
    expect(c.at('a', 'none', at(700))).toBeUndefined();
    expect(c.at('a', 'runs', at(800))).toEqual({ ms: 0, since: new Date(at(800)).toISOString() });
  });

  test('an agent held before it was seen at work shows no time, and cards gone are forgotten', () => {
    const c = new TurnClock();
    expect(c.at('a', 'held', 0)).toBeUndefined();
    c.at('b', 'runs', 0);
    c.keep(new Set(['a']));
    expect(c.at('b', 'held', 5000)).toBeUndefined();
  });
});

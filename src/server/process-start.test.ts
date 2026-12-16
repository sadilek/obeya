import { expect, test } from 'bun:test';
import { tmpdir } from 'node:os';
import { runs } from './process-start';
import { alive } from './spawn';
import { leftBehind, program, until } from './testing';

test('a process is told from an earlier one that had its number, which is not ended in its place', async () => {
  const app = await leftBehind(tmpdir());
  try {
    expect(runs(app.pid, Date.now())).toBe(true);
    // a program known from an hour ago, whose number `app` has by now
    const earlier = program(app.pid, Date.now() - 3600_000);
    expect(earlier.runs()).toBe(false);
    earlier.end();
    expect([alive(app.pid), app.runs()]).toEqual([true, true]);
  } finally {
    app.end();
  }
  await until(() => !app.runs());
  expect(runs(app.pid, Date.now())).toBe(false);
}, 30_000);

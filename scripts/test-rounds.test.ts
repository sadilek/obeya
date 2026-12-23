import { expect, test } from 'bun:test';
import { PASSED, shares, testRounds } from './test-rounds';

const FAIL = (file: string, name: string) => `${file}:\n(fail) ${name} [1.00ms]\n`;

/** Runs the rounds on files that fail as `fails` says of each run; the runs and what was said. */
async function rounds(files: string[], changed: string[], fails: (file: string, run: number, files: string[]) => string | undefined, repeat = 5) {
  const ran: string[][] = [];
  const said: string[] = [];
  const passed = await testRounds({
    files, changed, repeat, timings: {}, log: (t) => said.push(t),
    run: async (f) => {
      ran.push(f);
      const out = f.map((file) => fails(file, ran.length, f)).filter((o) => o !== undefined).join('');
      return { code: out ? 1 : 0, output: `${out}Ran ${f.length} tests across ${f.length} file${f.length === 1 ? '' : 's'}. [1.00s]` };
    },
  });
  return { passed, ran, said };
}

test('each round runs the changed files and a share of the others that takes about as long as the next', () => {
  const others = { 'a.test.ts': 9000, 'b.test.ts': 5000, 'c.test.ts': 4000, 'd.test.ts': 2000, 'e.test.ts': 1000 };
  expect(shares(['new.test.ts', ...Object.keys(others)], ['new.test.ts'], 2, others)).toEqual([
    ['new.test.ts', 'a.test.ts', 'd.test.ts'],
    ['new.test.ts', 'b.test.ts', 'c.test.ts', 'e.test.ts'],
  ]);
  // nothing to repeat, nothing to divide
  expect(shares(['b.test.ts', 'a.test.ts'], [], 5)).toEqual([['b.test.ts', 'a.test.ts']]);
  expect(shares([], ['new.test.ts'], 3)).toEqual([['new.test.ts'], ['new.test.ts'], ['new.test.ts']]);
});

test('says how many files passed, and how often the changed ones ran', async () => {
  const { passed, ran, said } = await rounds(['a.test.ts', 'b.test.ts'], ['new.test.ts'], () => undefined);
  expect(passed).toBe(true);
  expect(ran.filter((f) => f.includes('new.test.ts'))).toHaveLength(5);
  expect(ran.flat().filter((f) => f !== 'new.test.ts').sort()).toEqual(['a.test.ts', 'b.test.ts']);
  expect(said.at(-1)).toBe(`\n${PASSED}3 test files, 1 of them 5 times`);
  expect((await rounds(['a.test.ts'], [], () => undefined)).said).toEqual([`\n${PASSED}1 test file`]);
});

test('a changed file that fails now and then fails the run, which says how often; one that ran once runs again on its own', async () => {
  const { passed, ran, said } = await rounds(['sub/a.test.ts'], ['new.test.ts'], (file, run, files) =>
    file === 'new.test.ts' ? (run === 2 || run === 4 ? FAIL(file, run === 2 ? 'waits' : 'ends') : undefined) : files.length > 1 ? FAIL('sub\\a.test.ts', 'works') : undefined);
  expect(passed).toBe(false);
  expect(ran.at(-1)).toEqual(['sub/a.test.ts']);
  expect(said.at(-1)).toBe(`
2 test files failed:

sub/a.test.ts: passes on its own, fails only under parallel load
  (fail) works

new.test.ts: failed in 2 of its 5 runs
  (fail) waits
  (fail) ends`);
});

test('a round that ends without naming a test fails the run too', async () => {
  const crash = await rounds([], ['new.test.ts'], (_, run) => (run === 3 ? 'panic: segmentation fault\n' : undefined));
  expect(crash.passed).toBe(false);
  expect(crash.said.at(-1)).toContain('names no failing test');
  const both = await rounds([], ['new.test.ts'], (file, run) => (run === 3 ? 'panic\n' : run === 1 ? FAIL(file, 'works') : undefined));
  expect(both.said.at(-1)).toContain('Round 3 failed without naming a test');
});

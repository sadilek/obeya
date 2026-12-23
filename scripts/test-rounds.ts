// Runs test files on one of GitHub's machines before a change lands, those the change adds or edits
// several times, so that a test that passes only most of the time shows before it is on main:
//
//   bun scripts/test-rounds.ts [--changed "<test files…>"] [--repeat <n>] <test files…>
//
// The work goes in rounds (five unless --repeat says otherwise). Each runs every file of --changed
// and a share of the others through `scripts/test.ts`, the shares taking about equally long by
// `test-timings.json`. So each file of --changed runs once a round, in a process of its own and
// beside other files each time, where most unsteady tests fail, while the machine has no more to do
// at a time than in a run of the whole suite; the others run once. Bun's `--rerun-each` would run a
// file again and again in one process, and all of them. Without --changed there is one round.
//
// A failing run ends with the summary of `scripts/test.ts`: of a file that ran several times, in how
// many of its runs it failed; of the others, up to RERUN_AT_MOST, whether they fail on their own too.
// `scripts/ci-tests.ts --changed` starts it through .github/workflows/tests.yml.
import { readFileSync } from 'node:fs';
import { availableParallelism, loadavg } from 'node:os';
import { join } from 'node:path';
import { PATIENCE, patienceAt } from '../src/server/patience';
import { ROOT, script } from './common';
import { type Alone, alone as verdict, failures, printed, summary } from './test-summary';
import { filesIn, rounds as count } from './test-times';

/** How often a test file the change adds or edits runs. */
export const REPEAT = 5;
/** At most this many failing files that ran once run again on their own. */
const RERUN_AT_MOST = 5;
/** What the last line of a passing run starts with: `scripts/ci-tests.ts` finds it by that in a job's log. */
export const PASSED = 'All rounds passed: ';

/** The files of each round: all of `changed`, and a share of the others, the slowest dealt out first to the share that takes the least time so far. */
export function shares(files: string[], changed: string[], repeat: number, timings: Record<string, number> = {}): string[][] {
  if (!changed.length) return [files];
  const shares = Array.from({ length: repeat }, () => ({ files: [...changed], ms: 0 }));
  // a file without a time is new or was renamed: about as long as most
  const ms = (f: string) => timings[f] ?? 1000;
  for (const file of files.filter((f) => !changed.includes(f)).toSorted((a, b) => ms(b) - ms(a))) {
    const least = shares.reduce((a, b) => (b.ms < a.ms ? b : a));
    least.files.push(file);
    least.ms += ms(file);
  }
  return shares.map((s) => s.files);
}

type Ran = { code: number | null; output: string };
type Options = {
  files: string[];
  changed: string[];
  repeat: number;
  timings?: Record<string, number>;
  /** Runs the test files through `scripts/test.ts`; `echo` shows the output as it comes. */
  run: (files: string[], echo: boolean) => Promise<Ran>;
  log: (text: string) => void;
};

/** Runs the rounds, and ends with a line or a summary of the result; whether all passed. */
export async function testRounds({ files, changed, repeat, timings, run, log }: Options): Promise<boolean> {
  const all = shares(files, changed, repeat, timings);
  const failed = new Map<string, string[]>();
  const times = new Map<string, number>();
  /** The rounds that failed without naming a test: a crash, say. */
  const unnamed: number[] = [];
  let passed = true;
  for (const [i, round] of all.entries()) {
    if (all.length > 1) log(`\nRound ${i + 1} of ${all.length}: ${changed.length} changed, ${round.length - changed.length} others`);
    const { code, output } = await run(round, true);
    if (code === 0) continue;
    passed = false;
    const found = failures(output);
    if (!found.size) unnamed.push(i + 1);
    for (const [path, names] of found) {
      // Bun names a file with backslashes on Windows
      const file = path.replaceAll('\\', '/');
      failed.set(file, [...new Set([...(failed.get(file) ?? []), ...names])]);
      times.set(file, (times.get(file) ?? 0) + 1);
    }
  }
  if (passed) {
    const once = new Set([...files, ...changed]).size;
    log(`\n${PASSED}${once} test file${once === 1 ? '' : 's'}${changed.length ? `, ${changed.length} of them ${all.length} times` : ''}`);
    return true;
  }
  const once = [...failed.keys()].filter((f) => f && !changed.includes(f));
  const alone = new Map<string, Alone>();
  const skipped = once.length > RERUN_AT_MOST ? `more than ${RERUN_AT_MOST} files failed that ran once` : undefined;
  if (!skipped) {
    for (const file of once) {
      const { code, output } = await run([file], false);
      alone.set(file, verdict(code, output));
    }
  }
  const runs = new Map(changed.filter((f) => times.has(f)).map((f) => [f, `failed in ${times.get(f)} of its ${all.length} runs`]));
  log(`\n${summary(failed, alone, skipped, runs)}`);
  if (failed.size && unnamed.length) log(`\nRound ${unnamed.join(', ')} failed without naming a test; the cause is in its output above.`);
  return false;
}

if (import.meta.main) {
  const { fail, args } = script('test-rounds');
  const { values, positionals } = args({ changed: { type: 'string' }, repeat: { type: 'string' } });
  // as busy as the machine is now, before the first round: the rounds' own load is no reason for more patience with the next
  const patience = process.env.OBEYA_TEST_PATIENCE ? PATIENCE : Math.max(PATIENCE, patienceAt(loadavg()[0]!, availableParallelism()));
  const run = (files: string[], echo: boolean) =>
    printed([process.execPath, join(ROOT, 'scripts', 'test.ts'), ...files], { cwd: ROOT, env: { ...process.env, OBEYA_TEST_PATIENCE: String(patience) }, echo });
  try {
    const changed = filesIn(ROOT, (values.changed ?? '').split(/\s+/).filter(Boolean));
    const files = filesIn(ROOT, positionals);
    if (!changed.length && !files.length) fail('usage: bun scripts/test-rounds.ts [--changed "<test files…>"] [--repeat <n>] <test files…>');
    const { files: timings } = JSON.parse(readFileSync(join(import.meta.dir, 'test-timings.json'), 'utf8')) as { files: Record<string, number> };
    if (!(await testRounds({ files, changed, repeat: count(values.repeat) ?? REPEAT, timings, run, log: console.log }))) process.exitCode = 1;
  } catch (e) {
    fail((e as Error).message);
  }
}

// What `scripts/test.ts` reads from Bun's test output to end a failing run with a summary: the
// failing test files, each with its failing tests, and, for each file rerun on its own, whether it
// fails there too. Bun's console reporter prints a file's path on a line of its own (`path:`)
// before that file's output, also under `--parallel`, where each file's output comes in one block;
// a failing test is a `(fail) describe > name [time]` line in it, an error outside any test a
// `# Unhandled error between tests` line.

/** A line naming a test file, as Bun's console reporter heads each file's output. */
const FILE = /^(\S.*\.(?:test|spec|_test|_spec)\.[cm]?[jt]sx?):$/;
const FAIL = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/;
const BETWEEN = /^# Unhandled error between tests/;
const COLOUR = /\x1b\[[0-9;]*m/g;

/** The name a summary gives an error outside any test. */
export const BETWEEN_TESTS = 'an error between tests';

/** The failing tests in Bun's output, by test file, in the order the output names them. */
export function failures(output: string): Map<string, string[]> {
  const failed = new Map<string, string[]>();
  let file = '';
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(COLOUR, '');
    const head = FILE.exec(line);
    if (head) {
      file = head[1]!;
      continue;
    }
    const fail = FAIL.exec(line);
    const name = fail ? fail[1]! : BETWEEN.test(line) ? BETWEEN_TESTS : null;
    if (name === null) continue;
    const names = failed.get(file) ?? [];
    if (!names.includes(name)) names.push(name);
    failed.set(file, names);
  }
  return failed;
}

/** `bun test`'s options that take the next arg as their value when not given with `=`. */
const VALUED = new Set([
  '-t', '--test-name-pattern', '--timeout', '--rerun-each', '--retry', '--seed', '--preload', '-r', '--reporter',
  '--reporter-outfile', '--coverage-reporter', '--coverage-dir', '--max-concurrency', '--path-ignore-patterns',
]);

/** Whether the args name test files (or paths to filter them by), as against only options. */
export function namesFiles(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) return true;
    if (VALUED.has(a)) i++;
  }
  return false;
}

/** How a failing file did when run on its own: `undefined` where it was not rerun. */
export type Alone = 'fails' | 'passes' | undefined;

/** The summary that ends a failing run; `skipped` says why the files were not rerun, if they weren't. */
export function summary(failed: Map<string, string[]>, alone: Map<string, Alone>, skipped?: string): string {
  if (failed.size === 0) return 'The run failed, but its output names no failing test; the cause is in the output above.';
  const lines = [`${failed.size} test file${failed.size === 1 ? '' : 's'} failed:`];
  for (const [file, names] of failed) {
    const verdict = alone.get(file);
    const said =
      verdict === 'fails' ? ': fails on its own too' : verdict === 'passes' ? ': passes on its own, fails only under parallel load' : '';
    lines.push('', `${file || '(no file named)'}${said}`, ...names.map((n) => `  (fail) ${n}`));
  }
  if (skipped) lines.push('', `Not rerun on their own: ${skipped}.`);
  return lines.join('\n');
}

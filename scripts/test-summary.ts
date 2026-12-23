// What `scripts/test.ts` reads from Bun's test output to end a failing run with a summary: the
// failing test files, each with its failing tests, and, for each file rerun on its own, whether it
// fails there too. Bun's console reporter prints a file's path on a line of its own (`path:`)
// before that file's output, also under `--parallel`, where each file's output comes in one block
// (or in several, each under its path again); a failing test is a `(fail) describe > name [time]`
// line in it, an error outside any test a `# Unhandled error between tests` line. On GitHub Actions
// the path comes after `::group::` (a workflow command that folds the file's output in the log),
// with backslashes on Windows. Where more than 20 tests passed and Bun does not take the run for an
// AI agent's (by `AGENT`, `CLAUDECODE` and the like), the output ends with a recap (`N tests
// failed:` and the `(fail)` lines again, likewise for skipped and todo tests) that names no file:
// its lines belong to none, not to the file whose output came last.

/** A line naming a test file, as Bun's console reporter heads each file's output. */
const FILE = /^(?:::group::)?(\S.*\.(?:test|spec|_test|_spec)\.[cm]?[jt]sx?):$/;
const FAIL = /^\(fail\) (.*?)(?: \[[\d.]+m?s\])?$/;
const BETWEEN = /^# Unhandled error between tests/;
/** The head of the recap that ends the output. */
const RECAP = /^\d+ tests? (?:failed|skipped|todo):$/;
/** The line that ends a run of `bun test` that ran a single file. */
const RAN_ONE = /^Ran \d+ tests? across 1 file\b/m;
const COLOUR = /\x1b\[[0-9;]*m/g;

/** Runs `cmd`; its exit code (null where a signal ended it) and what it printed, passed on as it comes with `echo`. */
export async function printed(cmd: string[], { cwd, env, echo }: { cwd?: string; env: NodeJS.ProcessEnv; echo: boolean }): Promise<{ code: number | null; output: string }> {
  const child = Bun.spawn(cmd, { cwd, env, stdin: echo ? 'inherit' : 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const read = async (stream: ReadableStream<Uint8Array>, to: NodeJS.WriteStream) => {
    const decoder = new TextDecoder();
    let text = '';
    for await (const chunk of stream) {
      if (echo) to.write(chunk);
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  };
  const [out, err] = await Promise.all([read(child.stdout, process.stdout), read(child.stderr, process.stderr)]);
  return { code: await child.exited, output: `${out}\n${err}` };
}

/** The name a summary gives an error outside any test. */
export const BETWEEN_TESTS = 'an error between tests';

/** The failing tests in Bun's output, by test file, in the order the output names them. */
export function failures(output: string): Map<string, string[]> {
  const failed = new Map<string, string[]>();
  // undefined in the recap, whose lines repeat what the files' output said
  let file: string | undefined = '';
  for (const raw of output.split(/\r?\n/)) {
    const line = raw.replace(COLOUR, '');
    const head = FILE.exec(line);
    if (head) {
      file = head[1]!;
      continue;
    }
    if (RECAP.test(line)) file = undefined;
    if (file === undefined) continue;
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
  '--reporter-outfile', '--coverage-reporter', '--coverage-dir', '--max-concurrency', '--path-ignore-patterns', '--timings',
]);

/** Whether the args give the option `name`, with or without a value. */
export const hasOption = (args: string[], name: string) => args.some((a) => a === name || a.startsWith(`${name}=`));

/** Options about the whole run: a file's rerun on its own would write its report over the run's, and has nothing to run side by side. */
const OF_THE_RUN = ['--parallel', '--timings', '--update-timings', '--reporter', '--reporter-outfile'];

/** The args without the options about the whole run, for the rerun of one file. */
export function forRerun(args: string[]): string[] {
  const kept: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!OF_THE_RUN.some((o) => hasOption([a], o))) kept.push(a);
    else if (VALUED.has(a)) i++;
  }
  return kept;
}

/** Whether the args name test files (or paths to filter them by), as against only options. */
export function namesFiles(args: string[]): boolean {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith('-')) return true;
    if (VALUED.has(a)) i++;
  }
  return false;
}

/**
 * How a failing file did when run on its own: `'not run'` where `bun test` ran no file for it,
 * `undefined` where it was not rerun.
 */
export type Alone = 'fails' | 'passes' | 'not run' | undefined;

/** How a file did on its own, from the exit code and output of `bun test` given just that file. */
export function alone(code: number | null, output: string): Alone {
  if (code === 0) return 'passes';
  return RAN_ONE.test(output.replace(COLOUR, '')) ? 'fails' : 'not run';
}

/**
 * The summary that ends a failing run; `skipped` says why the files were not rerun, if they weren't,
 * and `runs` how often a file failed that ran several times.
 */
export function summary(failed: Map<string, string[]>, alone: Map<string, Alone>, skipped?: string, runs = new Map<string, string>()): string {
  if (failed.size === 0) return 'The run failed, but its output names no failing test; the cause is in the output above.';
  const lines = [`${failed.size} test file${failed.size === 1 ? '' : 's'} failed:`];
  for (const [file, names] of failed) {
    const verdict = alone.get(file);
    const said =
      verdict === 'fails'
        ? ': fails on its own too'
        : verdict === 'passes'
          ? ': passes on its own, fails only under parallel load'
          : verdict === 'not run'
            ? ': did not run on its own (bun test ran no file for it), so whether it fails there is unknown'
            : runs.has(file)
              ? `: ${runs.get(file)}`
              : '';
    lines.push('', `${file || '(no file named)'}${said}`, ...names.map((n) => `  (fail) ${n}`));
  }
  if (skipped) lines.push('', `Not rerun on their own: ${skipped}.`);
  return lines.join('\n');
}

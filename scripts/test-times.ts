// Compares how long test files take at an earlier commit and in this checkout, uncommitted changes
// included, on macOS, Linux and Windows alike:
//
//   bun scripts/test-times.ts --before <commit> [--repeat <n>] <test files…>
//       e.g. `bun scripts/test-times.ts --before HEAD~1 src/server/workers.test.ts`
//
// First every file runs once at both versions as a warm-up, which does not count: on a machine
// where nothing has run yet (GitHub's runners), the first run of a file can take more than twice as
// long as the next. Then each round (three unless --repeat says otherwise) runs every file at both
// versions, one file at a time, so that what else the machine does meanwhile meets both; which
// version goes first changes from round to round. It ends with a table: per file the median before
// and after and the change, the sum over the files both versions have a time for, then every
// failure with its version and its round or the warm-up (the output of a failing run comes as it
// happens). The times are those of Bun's JUnit report for the file, which leave out starting Bun; a
// failing round has no part in the median. A file only one version has is listed as such. The exit
// code is 1 when a file failed in this checkout, in the warm-up too; failures of the earlier commit
// are only reported, since the change may be what mends them.
//
// The earlier commit is checked out into a temporary directory with dependencies of its own, which
// goes again at the end, after a failure and Ctrl-C too. Each version's files run through its own
// `scripts/test.ts`, so its timeouts and git environment apply.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve, sep } from 'node:path';
import { git, interruption, ROOT, script } from './common';
import { failures } from './test-summary';

export type Version = 'before' | 'after';
const VERSIONS: Version[] = ['before', 'after'];
/** One run of a file: its time, or the tests that failed (none named where Bun could not load the file). */
export type Round = { ms: number } | { failed: string[] };
/** A file's rounds at each version, undefined where that version has no such file, and its runs before them, which do not count. */
export type Measured = { file: string; before?: Round[]; after?: Round[]; warmUp: { before?: Round; after?: Round } };

/** The commit `name` stands for in `root`, in full; throws where it stands for none. */
export function commitOf(root: string, name: string): string {
  const commit = git(root, 'rev-parse', '--verify', '--quiet', '--end-of-options', `${name}^{commit}`);
  if (!commit) throw new Error(`${name} is no commit of this repository`);
  return commit;
}

/** Whether `commit` holds `file`. */
export const holds = (root: string, commit: string, file: string) => git(root, 'cat-file', '-e', `${commit}:${file}`) !== null;

/** The files as the repository names them, from `args` as given in the directory `cwd`. */
export function filesIn(root: string, args: string[], cwd = process.cwd()): string[] {
  const files = args.map((arg) => {
    const file = relative(root, resolve(cwd, arg)).split(sep).join('/');
    if (!file || file.startsWith('../') || resolve(root, file) !== resolve(cwd, arg)) throw new Error(`${arg} is not in this checkout`);
    return file;
  });
  return [...new Set(files)];
}

/** `--repeat` as a number of rounds, or undefined where it is not given. */
export function rounds(repeat: string | undefined): number | undefined {
  if (repeat !== undefined && !/^[1-9]\d*$/.test(repeat)) throw new Error(`--repeat takes a number of rounds, not ${repeat}`);
  return repeat === undefined ? undefined : Number(repeat);
}

/** The time of the one file in Bun's JUnit report: its suite is the first, with those of its `describe`s inside. */
export function reportedMs(xml: string): number | undefined {
  const suite = /<testsuite (?:[^>"]|"[^"]*")*>/.exec(xml)?.[0];
  const time = suite && /\stime="([\d.]+)"/.exec(suite)?.[1];
  return time === undefined || time === '' ? undefined : Number(time) * 1000;
}

/** Ends `pid` with the processes it started: the tests' would keep files of the directory open. */
function endTree(pid: number) {
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // gone already
    }
  }
}

/** Runs `cmd` in `cwd`; its exit code and output. Throws once `signal` aborts, with the process and those it started ended. */
function run(cmd: string[], cwd: string, signal: AbortSignal): Promise<{ code: number; output: string }> {
  signal.throwIfAborted();
  return new Promise((done, reject) => {
    // a process group of its own, to be ended as a whole
    const child = spawn(cmd[0]!, cmd.slice(1), { cwd, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
    let output = '';
    for (const stream of [child.stdout, child.stderr]) stream.setEncoding('utf8').on('data', (text: string) => (output += text));
    const end = () => endTree(child.pid!);
    if (child.pid) signal.addEventListener('abort', end, { once: true });
    child.on('error', reject);
    child.on('exit', () => signal.aborted && reject(signal.reason));
    child.on('close', (code) => {
      signal.removeEventListener('abort', end);
      done({ code: code ?? 1, output });
    });
  });
}

async function must(cmd: string[], cwd: string, signal: AbortSignal) {
  const { code, output } = await run(cmd, cwd, signal);
  if (code !== 0) throw new Error(`${cmd.join(' ')}: ${output.trim()}`);
}

type Options = { root: string; before: string; repeat: number; files: string[]; signal: AbortSignal; log: (text: string) => void };

/** Runs `files` (as `filesIn` gives them) at the commit `before` and in the checkout `root`, in turn. */
export async function measure({ root, before, repeat, files, signal, log }: Options): Promise<Measured[]> {
  const has = (version: Version, file: string) => (version === 'before' ? holds(root, before, file) : existsSync(join(root, file)));
  const measured: Measured[] = files.map((file) => ({ file, before: has('before', file) ? [] : undefined, after: has('after', file) ? [] : undefined, warmUp: {} }));
  const nowhere = measured.filter((m) => !m.before && !m.after).map((m) => m.file);
  if (nowhere.length) throw new Error(`neither version has ${nowhere.join(', ')}`);
  // in full: on Windows the temp directory may come with a short name, which git spells out
  const temp = realpathSync.native(mkdtempSync(join(tmpdir(), 'test-times-')));
  try {
    const earlier = join(temp, 'before');
    log(`Checking out ${before.slice(0, 8)} with its dependencies…`);
    // a clone on the checkout's own objects, rather than a worktree, which the repository would
    // keep listing if this were killed
    await must(['git', 'clone', '--quiet', '--shared', '--no-checkout', root, earlier], root, signal);
    await must(['git', '-c', 'advice.detachedHead=false', 'checkout', '--quiet', '--detach', before], earlier, signal);
    if (!existsSync(join(earlier, 'scripts', 'test.ts'))) throw new Error(`${before.slice(0, 8)} has no scripts/test.ts to run its tests with`);
    await must([process.execPath, 'install', '--frozen-lockfile'], earlier, signal);
    const at = { before: earlier, after: root };
    const report = join(temp, 'report.xml');
    // round 0 is the warm-up
    for (let round = 0; round <= repeat; round++) {
      const order = round > 0 && round % 2 === 0 ? VERSIONS.toReversed() : VERSIONS;
      for (const m of measured) {
        for (const version of order.filter((v) => m[v])) {
          rmSync(report, { force: true });
          const test = [process.execPath, join(at[version], 'scripts', 'test.ts'), '--reporter=junit', `--reporter-outfile=${report}`, join(at[version], m.file)];
          const { code, output } = await run(test, at[version], signal);
          const ms = existsSync(report) ? reportedMs(readFileSync(report, 'utf8')) : undefined;
          const result: Round = code === 0 && ms !== undefined ? { ms } : { failed: [...failures(output).values()].flat() };
          if (round) m[version]!.push(result);
          else m.warmUp[version] = result;
          const said = `${round ? `round ${round} of ${repeat}` : WARM_UP}, ${version}: ${m.file}`;
          log('ms' in result ? `${said} ${seconds(result.ms)}` : `${said} failed:\n${output.trim()}`);
        }
      }
    }
    return measured;
  } finally {
    rmSync(temp, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  }
}

export function median(values: number[]): number | undefined {
  const sorted = values.toSorted((a, b) => a - b);
  const middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : sorted.length ? (sorted[middle - 1]! + sorted[middle]!) / 2 : undefined;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
const change = (before: number, after: number) => {
  const percent = before ? Math.round((after / before - 1) * 100) : 0;
  return `${percent > 0 ? '+' : ''}${percent} %`;
};

const WARM_UP = 'warm-up (not counted)';

/** What the report starts with: `scripts/ci-tests.ts` finds it by that in a job's log. */
export const HEADING = 'Test times, median of ';

/** The table, and the failures under it. */
export function report(measured: Measured[], before: string, repeat: number): string {
  const times = (rounds?: Round[]) => median((rounds ?? []).flatMap((r) => ('ms' in r ? [r.ms] : [])));
  const cell = (rounds: Round[] | undefined, ms: number | undefined) => (!rounds ? 'no such file' : ms === undefined ? 'failed' : seconds(ms));
  const rows = [['', 'before', 'after', 'change']];
  const sum = { before: 0, after: 0, files: 0 };
  for (const m of measured) {
    const [b, a] = [times(m.before), times(m.after)];
    const both = b !== undefined && a !== undefined;
    if (both) {
      sum.before += b;
      sum.after += a;
      sum.files++;
    }
    rows.push([m.file, cell(m.before, b), cell(m.after, a), both ? change(b, a) : '']);
  }
  const all = sum.files === measured.length;
  if (sum.files) rows.push([all ? 'sum' : `sum of the ${sum.files} with both times`, seconds(sum.before), seconds(sum.after), change(sum.before, sum.after)]);
  const widths = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const table = rows.map((r) => r.map((c, i) => (i ? c.padStart(widths[i]!) : c.padEnd(widths[i]!))).join('   ').trimEnd());
  const failed = measured.flatMap((m) =>
    VERSIONS.flatMap((version) =>
      [m.warmUp[version], ...(m[version] ?? [])].flatMap((r, i) => (r && 'failed' in r
        ? [`${version}, ${i ? `round ${i}` : WARM_UP}: ${m.file}`, ...(r.failed.length ? r.failed.map((name) => `  (fail) ${name}`) : ['  no failing test named; the cause is in its output above'])]
        : [])),
    ),
  );
  return [
    `${HEADING}${repeat} round${repeat === 1 ? '' : 's'} after a warm-up: ${before.slice(0, 8)} (before) and this checkout (after)`,
    '',
    ...table,
    '',
    ...(failed.length ? ['Failures:', ...failed] : ['No failures.']),
  ].join('\n');
}

if (import.meta.main) {
  const { fail, args } = script('test-times');
  const { values, positionals } = args({ before: { type: 'string' }, repeat: { type: 'string' } });
  if (!values.before || !positionals.length) fail('usage: bun scripts/test-times.ts --before <commit> [--repeat <n>] <test files…>');
  const signal = interruption();
  try {
    const repeat = rounds(values.repeat) ?? 3;
    const before = commitOf(ROOT, values.before!);
    const measured = await measure({ root: ROOT, before, repeat, files: filesIn(ROOT, positionals), signal, log: console.log });
    console.log(`\n${report(measured, before, repeat)}`);
    process.exitCode = measured.some((m) => [m.warmUp.after, ...(m.after ?? [])].some((r) => r && 'failed' in r)) ? 1 : 0;
  } catch (e) {
    if (signal.aborted) process.exit(130);
    fail((e as Error).message);
  }
}

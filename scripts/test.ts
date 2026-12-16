// The test suite as the checks run it (`bun run test`), a file per process, on macOS, Linux and
// Windows alike:
//
//   bun scripts/test.ts [bun test args…]
//       e.g. `bun scripts/test.ts src/server/workers.test.ts`
//
// `bun test --parallel` starts a process per core. On Windows that overloads the machine: the
// suite is bound by starting processes (git, above all), which costs 50 ms to over a second there
// (the virus scanner looks at each), and the machine starts only so many at a time whatever the
// cores: eleven of the slowest test files took 40 minutes in a process each on a 16-core laptop,
// half their tests timing out, and 14 minutes in 4 processes. So on Windows it is a quarter of the
// cores (at least 2); elsewhere one per core, as Bun picks, on GitHub's three-core Macs too: with
// two files at a time the suite took 294 s there on average, with three 239 s, with four 230 s and
// with six 239 s (two to four runs each, all passing, 2026-12-15). A `--parallel` among the args goes
// before either. The slowest files start first, by `test-timings.json`, so the run does not end
// waiting for a single one; `--update-timings` writes it anew (on an idle machine). A test and its
// hooks get Bun's 5 s times `PATIENCE` (five on Windows, two on macOS in CI), or more where the
// machine is busy with other work as the run starts (`patienceAt`), unless the args give a
// `--timeout` of their own. git runs without its automatic maintenance (a git process more after
// each commit and fetch): set here, in the environment the test processes start with, since what a
// test or the preload sets in `process.env` reaches no process they start. Nor does git read the
// machine's system-wide configuration: Git for Windows' installer writes `pull.rebase=false` there,
// which tests of how Obeya pulls where git sets no way of pulling would take for the owner's. On
// Windows the temp folder goes by its long name: a user name longer than eight letters
// (`runneradmin` on GitHub's runners) gives `TEMP` its short one (`C:\Users\RUNNER~1\…`), which git
// spells out in full where it names a path back, so a test comparing the two took the same folder
// for another. And Node's program is read once from end to end before the tests start: nothing has
// read it yet on a fresh machine, and Windows then fetches it piece by piece as Node starts, which
// on GitHub's runners took 4 s on an idle machine and up to over 25 s beside other test files, all
// of it in the first test that starts Node; read in one go, it takes 0.6 s, and Node then starts in
// 0.02 s (2026-12-16). The args and the exit code pass through, the output too, as it comes.
//
// A failing run ends with a summary (`bun run test 2>&1 | tail -30` shows it): each failing test
// file with its failing tests under it, read from Bun's output (`test-summary.ts`). Before it,
// each failing file runs once more on its own (same environment and timeout, without
// `--parallel`), and the summary says whether it fails there too or passes on its own and fails
// only under parallel load, so a failure from a busy machine tells itself apart from one a change
// caused without a second run of the whole suite. Not when the args name files (the run was that
// small already), nor when more than `RERUN_AT_MOST` files failed (a broken tree, where reruns
// would only double the time). A rerun that ran no file (a path Bun found nothing at) says so rather
// than count as failing. A passing run prints nothing more.
import { readFileSync, realpathSync } from 'node:fs';
import { availableParallelism, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PATIENCE, patienceAt } from '../src/server/patience';
import { type Alone, alone as verdict, failures, forRerun, hasOption, namesFiles, summary } from './test-summary';

/** At most this many failing files run again on their own. */
const RERUN_AT_MOST = 5;

const args = process.argv.slice(2);
const parallel = hasOption(args, '--parallel') ? [] : [process.platform === 'win32' ? `--parallel=${Math.max(2, Math.floor(availableParallelism() / 4))}` : '--parallel'];
const timings = hasOption(args, '--timings') ? [] : [`--timings=${join(import.meta.dir, 'test-timings.json')}`];
const patience = process.env.OBEYA_TEST_PATIENCE ? PATIENCE : Math.max(PATIENCE, patienceAt(loadavg()[0]!, availableParallelism()));
const timeout = patience !== 1 && !hasOption(args, '--timeout') ? [`--timeout=${5000 * patience}`] : [];
const env: NodeJS.ProcessEnv = { ...process.env, OBEYA_TEST_PATIENCE: String(patience) };
const count = Number(env.GIT_CONFIG_COUNT) || 0;
for (const [i, [key, value]] of [['maintenance.auto', 'false'], ['gc.auto', '0']].entries()) {
  env[`GIT_CONFIG_KEY_${count + i}`] = key;
  env[`GIT_CONFIG_VALUE_${count + i}`] = value;
}
env.GIT_CONFIG_COUNT = String(count + 2);
env.GIT_CONFIG_NOSYSTEM = '1';
if (process.platform === 'win32') {
  env.TEMP = env.TMP = realpathSync.native(tmpdir());
  try {
    const node = Bun.which('node');
    if (node) readFileSync(node);
  } catch {
    // an alias Windows lets no one read: Node starts as it did
  }
}

/** Runs `bun test` with `argv`; `echo` passes its output on as it comes. Its exit code and output. */
async function bunTest(argv: string[], echo: boolean): Promise<{ code: number | null; output: string }> {
  const child = Bun.spawn([process.execPath, 'test', ...argv], { env, stdin: echo ? 'inherit' : 'ignore', stdout: 'pipe', stderr: 'pipe' });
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

const run = await bunTest([...parallel, ...timings, ...timeout, ...args], true);
if (run.code !== 0 && run.code !== null) {
  const failed = failures(run.output);
  const files = [...failed.keys()].filter(Boolean);
  const alone = new Map<string, Alone>();
  const skipped = namesFiles(args)
    ? 'the args name the files'
    : files.length > RERUN_AT_MOST
      ? `more than ${RERUN_AT_MOST} files failed`
      : undefined;
  if (!skipped && files.length > 0) {
    process.stderr.write(`\nRunning ${files.length === 1 ? 'the failing file again on its own' : `the ${files.length} failing files again, each on its own`}…\n`);
    for (const file of files) {
      const rerun = await bunTest([...timeout, ...forRerun(args), resolve(file)], false);
      alone.set(file, verdict(rerun.code, rerun.output));
    }
  }
  process.stderr.write(`\n${summary(failed, alone, files.length > 0 ? skipped : undefined)}\n`);
}
process.exitCode = run.code ?? 1;

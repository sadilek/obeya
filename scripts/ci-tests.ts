// Runs the tests of the commit checked out here on GitHub's Linux, Windows and macOS, before it
// lands, and prints how each system did:
//
//   bun scripts/ci-tests.ts --changed                what a change can break, before it lands
//   bun scripts/ci-tests.ts                          the type check and the whole suite
//   bun scripts/ci-tests.ts <test files…>            only these files
//   bun scripts/ci-tests.ts --before <commit> [--repeat <n>] <test files…>
//       how long these take there at the earlier commit and now (scripts/test-times.ts)
//
// --changed is for every change to the code. On Linux and Windows it runs the type check, the check
// that a scratch Obeya stages (scripts/check-scratch.ts) and the test files affected by what HEAD
// changes since it left `main` (scripts/affected-tests.ts); the test files the change adds or edits
// run five times there, beside the others (scripts/test-rounds.ts). It leaves out macOS, where the
// suite runs before landing anyway, on the agent's machine, and GitHub is short of Macs. A change to
// docs or the site alone needs no run, and gets none.
//
// It pushes HEAD to a temporary branch of its own (`ci-tests/…`), which starts no build, starts the
// Tests workflow on it (.github/workflows/tests.yml), waits for that run and deletes the branch
// again, after a failure and Ctrl-C too; interrupted, it also cancels the run. Uncommitted changes
// are refused: GitHub would not test them. Per system it prints the table of times, or the summary
// `scripts/test.ts` ends a failing run with, then the run's URL. The exit code is 1 unless every
// system passed. GitHub at times finds no Mac runner, which it notices after 15 to 40 minutes: such
// a job runs again, up to ATTEMPTS attempts in all.
//
// The whole suite takes 7 to 13 minutes on Windows and about 2 on Linux, a change to many test files
// more, so wait for it in the background, with a limit that leaves room for the runners' queue. A branch that stayed because
// this was killed outright goes with a later run of it.
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Affected, affectedBy, changedSince, startOf } from './affected-tests';
import { git, interruption, ROOT, script } from './common';
import { ghEnv } from './gh';
import { withoutRunner } from './libraries-land';
import { PASSED, REPEAT } from './test-rounds';
import { commitOf, filesIn, HEADING, holds, rounds } from './test-times';

const WORKFLOW = 'tests.yml';
/** What the temporary branches' names start with. */
export const PREFIX = 'ci-tests/';
/** How many attempts a run gets in all while GitHub finds no runner for some of its jobs. */
export const ATTEMPTS = 3;
/** After how many calls in a row that failed GitHub counts as out of reach. */
const CALLS = 20;
/** How long after its run a branch counts as left over: before, its script may still be reading the result. */
const LEFT_OVER_MS = 60 * 60_000;

export type Options = {
  root: string;
  env: NodeJS.ProcessEnv;
  /** The earlier commit, to compare times with. */
  before?: string;
  repeat?: number;
  /** As `filesIn` gives them. */
  files: string[];
  /** What a change affects, to be tested before it lands, in place of `files`. */
  affected?: Affected;
  signal: AbortSignal;
  log: (text: string) => void;
  /** Waits `ms`; ends early, throwing, once `signal` aborts. */
  pause?: (ms: number, signal?: AbortSignal) => Promise<unknown>;
};

type Job = { databaseId: number; name: string; status: string; conclusion: string; startedAt: string; completedAt: string; steps: unknown[] };
type TestRun = { status: string; conclusion: string; attempt: number; jobs: Job[] };

const COLOUR = /\x1b\[[0-9;]*m/g;
/** How a line of a log starts in `gh run view --log`: the job, the step, the time. */
const ORIGIN = /^[^\t]*\t[^\t]*\t﻿?\d{4}-\d\d-\d\dT[\d:.]+Z ?/;
/** What the summary of `scripts/test.ts` and the report of `scripts/test-times.ts` start with. */
const RESULT = new RegExp(`^(?:\\d+ test files? failed:|The run failed, but its output names no failing test|${HEADING})`);
const RAN = new RegExp(`^(?:Ran \\d+ tests? across |${PASSED})`);

/**
 * What a job's log (`gh run view --log`) says of the result: the last summary or table of times in
 * it; without one, for a job that passed, how many tests ran, else the lines its failure follows.
 */
export function resultIn(log: string, passed: boolean): string {
  const lines = log.split(/\r?\n/).map((l) => l.replace(ORIGIN, '').replace(COLOUR, ''));
  const start = lines.findLastIndex((l) => RESULT.test(l));
  // a commit that passes may print summaries of its own (a test's output): only a table counts there
  if (start >= 0 && (!passed || lines[start]!.startsWith(HEADING))) {
    const length = lines.slice(start).findIndex((l) => l.startsWith('##[') || l.startsWith('error: script "') || l === 'Post job cleanup.');
    return lines.slice(start, length < 0 ? undefined : start + length).join('\n').trim();
  }
  if (passed) return lines.findLast((l) => RAN.test(l)) ?? '';
  const end = lines.findLastIndex((l) => l.startsWith('##[error]'));
  return lines.slice(Math.max(0, end - 30), end < 0 ? undefined : end + 1).join('\n').trim();
}

/** The system a job ran on, which the matrix adds to its name, and what it checked there, unless the tests. */
function system(job: Job): string {
  const [, what, on] = /^(.+) \((.+)\)$/.exec(job.name) ?? [];
  return !on ? job.name : what === 'test' ? on : `${on}, ${what}`;
}

const unserved = (job: Job) => job.conclusion === 'cancelled' && !job.steps.length;

function outcome(job: Job): string {
  if (unserved(job)) return 'not tested, GitHub found no runner for it';
  const seconds = Math.round((Date.parse(job.completedAt) - Date.parse(job.startedAt)) / 1000);
  const took = seconds >= 0 ? ` after ${seconds >= 60 ? `${Math.floor(seconds / 60)} min ` : ''}${seconds % 60} s` : '';
  return `${job.conclusion === 'success' ? 'passed' : job.conclusion === 'failure' ? 'failed' : job.conclusion.replaceAll('_', ' ')}${took}`;
}

/** Throws unless all of the checkout `root` is committed. */
function committed(root: string) {
  const changed = git(root, 'status', '--porcelain');
  if (changed === null) throw new Error(`${root} is no git checkout`);
  if (changed) throw new Error(`commit first, GitHub tests only what is committed:\n${changed}`);
}

/** What the commits in `root` since `main` affect, said in a line; undefined where they change nothing to test. */
export function sinceMain(root: string, log: (text: string) => void): Affected | undefined {
  committed(root);
  const from = startOf(root);
  const changed = from ? changedSince(root, from) : [];
  if (!changed.length) {
    log(`Nothing to test: ${from ? `docs or the site alone changed since ${from.slice(0, 8)}` : 'no commit that main does not have'}.`);
    return undefined;
  }
  const affected = affectedBy(root, changed);
  const { files, changed: edited, of } = affected;
  log(`Changed since ${from!.slice(0, 8)}: ${changed.length} file${changed.length === 1 ? '' : 's'}, which affect ${files.length} of ${of} test files${edited.length ? `; ${REPEAT} runs of the new and edited: ${edited.join(', ')}` : ''}`);
  return affected;
}

/** Runs the tests of the commit checked out in `root` on GitHub; whether every system passed and the branch is gone. */
export async function ciTests({ root, env, before, repeat, files, affected, signal, log, pause = (ms, s) => sleep(ms, undefined, { signal: s }) }: Options): Promise<boolean> {
  const call = (cmd: string[]) =>
    new Promise<{ code: number; out: string; err: string }>((done) => {
      execFile(cmd[0]!, cmd.slice(1), { cwd: root, env, maxBuffer: 1 << 30, windowsHide: true }, (error, out, err) =>
        done({ code: error ? 1 : 0, out, err: err.trim() || (error?.message ?? '') }));
    });
  const must = async (cmd: string[]) => {
    const { code, out, err } = await call(cmd);
    signal.throwIfAborted();
    if (code !== 0) throw new Error(`${cmd.join(' ')}: ${err}`);
    return out;
  };
  /** Asks GitHub until `answer` finds in the reply what it waits for; throws once GitHub is out of reach. */
  const ask = async <T>(cmd: string[], answer: (out: string) => T | undefined, every: number, tries = Infinity): Promise<T | undefined> => {
    for (let i = 0, failed = 0; i < tries; i++) {
      const { code, out, err } = await call(cmd);
      signal.throwIfAborted();
      const found = code === 0 ? answer(out) : undefined;
      if (found !== undefined) return found;
      failed = code === 0 ? 0 : failed + 1;
      if (failed >= CALLS) throw new Error(`${cmd.join(' ')}: ${err}`);
      await pause(every, signal);
    }
    return undefined;
  };
  /** Deletes a branch on GitHub; why it could not, or undefined. */
  const remove = async (branch: string) => {
    for (let i = 1; ; i++) {
      const { code, err } = await call(['git', 'push', '--quiet', 'origin', '--delete', `refs/heads/${branch}`]);
      if (code === 0 || err.includes('remote ref does not exist')) return undefined;
      if (i === 3) return err;
      await pause(2000);
    }
  };
  const runsOn = (branch: string) => ['gh', 'run', 'list', '--workflow', WORKFLOW, '--branch', branch, '--json', 'databaseId,headBranch,headSha,status,updatedAt,url'];
  type Listed = { databaseId: number; headBranch: string; headSha: string; status: string; updatedAt: string; url: string };
  const listed = (out: string, branch: string) => (JSON.parse(out) as Listed[]).filter((r) => r.headBranch === branch);

  committed(root);
  if (repeat !== undefined && !before) throw new Error('--repeat goes with --before <commit>');
  if (before && !files.length) throw new Error('--before compares the test files named: name some');
  const head = commitOf(root, 'HEAD');
  const earlier = before && commitOf(root, before);
  for (const file of affected?.files ?? files) {
    // the workflow takes them as one line
    if (/\s/.test(file)) throw new Error(`a test file's path may hold no space: ${file}`);
    if (!holds(root, head, file) && !(earlier && holds(root, earlier, file))) throw new Error(`no such file: ${file}`);
  }
  if (earlier && git(root, 'merge-base', '--is-ancestor', earlier, head) === null && !git(root, 'for-each-ref', '--count=1', `--contains=${earlier}`, 'refs/remotes/origin')) {
    throw new Error(`GitHub does not have ${before}: it is on no branch pushed there, nor part of HEAD`);
  }

  const once = affected ? affected.files.filter((f) => !affected.changed.includes(f)) : files;
  const inputs = {
    ...(affected && { landing: 'true' }),
    ...(once.length && { files: once.join(' ') }),
    ...(affected?.changed.length && { changed: affected.changed.join(' '), repeat: String(REPEAT) }),
    ...(earlier && { before: earlier }),
    ...(repeat !== undefined && { repeat: String(repeat) }),
  };

  // what a killed run of this left behind; that it fails hinders nothing
  const refs = await call(['gh', 'api', `repos/{owner}/{repo}/git/matching-refs/heads/${PREFIX}`]);
  for (const { ref } of refs.code === 0 ? (JSON.parse(refs.out) as { ref: string }[]) : []) {
    const old = ref.replace('refs/heads/', '');
    const { code, out } = await call(runsOn(old));
    const runs = code === 0 ? listed(out, old) : [];
    if (runs.length && runs.every((r) => r.status === 'completed' && Date.now() - Date.parse(r.updatedAt) > LEFT_OVER_MS)) await remove(old);
  }
  signal.throwIfAborted();

  const branch = `${PREFIX}${head.slice(0, 8)}-${randomBytes(4).toString('hex')}`;
  let started = false;
  let run: Listed | undefined;
  let ended = false;
  let passedAll = false;
  let stays: string | undefined;
  try {
    log(`Pushing ${head.slice(0, 8)} as ${branch}…`);
    await must(['git', 'push', '--quiet', 'origin', `${head}:refs/heads/${branch}`]);
    started = true;
    await must(['gh', 'workflow', 'run', WORKFLOW, '--ref', branch, ...Object.entries(inputs).flatMap(([k, v]) => ['-f', `${k}=${v}`])]);
    // the branch is this run's alone
    run = await ask(runsOn(branch), (out) => listed(out, branch).find((r) => r.headSha === head), 5000, 24);
    if (!run) throw new Error(`GitHub shows no run of ${WORKFLOW} on ${branch} after two minutes`);
    log(`Waiting for ${run.url}`);
    const id = String(run.databaseId);

    const told = new Set<string>();
    let attempt = 0;
    let result: TestRun;
    for (;;) {
      // right after it was started again, GitHub still shows the attempt before for a moment
      result = (await ask(['gh', 'run', 'view', id, '--json', 'status,conclusion,attempt,jobs'], (out) => {
        const r = JSON.parse(out) as TestRun;
        if (r.attempt <= attempt) return undefined;
        // the jobs only another kind of run has
        r.jobs = r.jobs.filter((j) => j.conclusion !== 'skipped');
        for (const job of r.jobs.filter((j) => j.status === 'completed' && !unserved(j) && !told.has(j.name))) {
          told.add(job.name);
          log(`${system(job)}: ${outcome(job)}`);
        }
        return r.status === 'completed' ? r : undefined;
      }, 15_000))!;
      attempt = result.attempt;
      const none = withoutRunner(result.conclusion, result.jobs) ?? [];
      if (!none.length || attempt >= ATTEMPTS) break;
      log(`GitHub found no runner for ${none.join(', ')}: attempt ${attempt + 1} of ${ATTEMPTS}`);
      await must(['gh', 'run', 'rerun', id, '--failed']);
    }
    ended = true;

    for (const job of result.jobs) {
      const passed = job.conclusion === 'success';
      // a log may take GitHub a moment after the run ended
      const said = unserved(job) ? '' : await ask(['gh', 'run', 'view', '--job', String(job.databaseId), '--log'], (out) => (out.trim() ? resultIn(out, passed) : undefined), 3000, 5);
      log(`\n== ${system(job)}: ${outcome(job)}${said === undefined ? ' (GitHub gives no log)' : ''}${said ? `\n\n${said}` : ''}`);
    }
    log(`\n${run.url}`);
    passedAll = result.conclusion === 'success';
  } finally {
    const cancel = async () => {
      if (!started || ended) return;
      const { code, out } = run ? { code: 0, out: '' } : await call(runsOn(branch));
      const left = run ?? (code === 0 ? listed(out, branch)[0] : undefined);
      if (left) await call(['gh', 'run', 'cancel', String(left.databaseId)]);
    };
    [stays] = await Promise.all([remove(branch), cancel()]);
    if (stays) log(`The branch ${branch} may still be on GitHub, deleting it failed: ${stays}`);
  }
  return passedAll && !stays;
}

if (import.meta.main) {
  const { fail, args } = script('ci-tests');
  const { values, positionals } = args({ changed: { type: 'boolean' }, before: { type: 'string' }, repeat: { type: 'string' } });
  if (values.changed && (values.before || values.repeat || positionals.length)) fail('--changed finds the test files itself: it goes with no other option and no files');
  const signal = interruption();
  try {
    const affected = values.changed ? sinceMain(ROOT, console.log) : undefined;
    if (values.changed && !affected) process.exit(0);
    const { env } = ghEnv(ROOT);
    if (!(await ciTests({ root: ROOT, env, before: values.before, repeat: rounds(values.repeat), files: filesIn(ROOT, positionals), affected, signal, log: console.log }))) process.exitCode = 1;
  } catch (e) {
    if (signal.aborted) process.exit(130);
    fail((e as Error).message);
  }
}

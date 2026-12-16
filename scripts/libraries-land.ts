// Lands an update of the libraries on GitHub's main, for the second job of the workflow that runs
// every night (.github/workflows/libraries.yml). The first job, whose token may write nothing, runs
// scripts/libraries.ts: it installs the updated libraries and hands over the files it changed. This
// one holds the token that may write and installs and runs nothing of theirs: Node runs it, with no
// libraries but Node's own.
//
//   node scripts/libraries-land.ts security|all <dir>
//       takes the files the update changed from <dir> (as `bun scripts/libraries.ts … --out <dir>`
//       leaves them) into the checkout, refusing all of it when <dir> holds anything else, and puts
//       them on GitHub's main: pushes them as the branch `libraries`, runs the build workflow on it
//       (every platform, as for main), and moves main there once that passes. When it fails twice,
//       main stays and an issue is opened, as it is for a vulnerability no update removes; the next
//       run that goes well closes it. A job GitHub found no runner for is no failure: it runs again
//       for as long as the build may take. When main moved meanwhile, it starts over. After an
//       update of `all`, it reports what that could not bring as an issue (scripts/libraries-rest.ts).

import { copyFileSync, lstatSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, sep } from 'node:path';
import { must, ROOT, type Run, runIn, script } from './common.ts';
import { accepted, type Behind, declaredIn, outdatedActions, outdatedFfmpeg, report } from './libraries-rest.ts';

export type Kind = 'security' | 'all';

export const BRANCH = 'libraries';
const MAIN = 'main';
export const BUILD = 'build.yml';
const THIS = 'libraries.yml';
/** What an update may change: the manifests and lockfiles, and the version of Bun. Nothing else lands. */
export const FILES = ['package.json', 'bun.lock', '.bun-version', 'app/Cargo.toml', 'app/Cargo.lock'];
/** Where an update's files lie in what it hands over, by their path in the checkout. */
export const CHANGED = 'files';
/** What `bun audit` said after the update, beside them; empty when it found nothing. */
export const LEFT = 'vulnerabilities.txt';
/** The libraries an update of `all` could not bring to their newest version, beside them too. */
export const REST = 'rest.json';

const ISSUES: Record<Kind | 'open', string> = {
  security: 'Security updates of libraries fail the build',
  all: 'The weekly update of the libraries fails the build',
  open: 'Libraries with known vulnerabilities that no update removes',
};
const COMMITS: Record<Kind, string> = {
  security: 'Libraries: security updates',
  all: 'Libraries: newest versions',
};

/**
 * Takes what the update handed over in `from` into `checkout`; returns the vulnerabilities it left
 * and the libraries it could not bring, each null without any named. Throws, taking nothing, when
 * `from` holds anything but the files an update may change, or a list that says more than it may
 * (`accepted`): whatever wrote it ran the updated libraries' code, so it may be theirs.
 */
export function receive(from: string, checkout: string): { left: string | null; rest: Behind[] | null } {
  const allowed = new Set([LEFT, REST, ...FILES.map((f) => join(CHANGED, f))]);
  const files: string[] = [];
  const foreign: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const path = join(dir, name);
      const rel = relative(from, path);
      const stat = lstatSync(path);
      if (stat.isDirectory()) walk(path);
      // a link could point anywhere on the runner
      else if (stat.isFile() && allowed.has(rel)) files.push(rel);
      else foreign.push(rel.split(sep).join('/'));
    }
  };
  walk(from);
  if (!files.includes(LEFT)) foreign.push(`(no ${LEFT})`);
  if (foreign.length) throw new Error(`the update hands over more than its libraries' files, so nothing of it lands: ${foreign.join(', ')}`);
  // against the manifests of the checkout: those of the update could declare any name
  const rest = files.includes(REST) ? accepted(readFileSync(join(from, REST), 'utf8'), declaredIn(checkout)) : null;
  for (const rel of files.filter((f) => f !== LEFT && f !== REST)) {
    const to = join(checkout, relative(CHANGED, rel));
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(join(from, rel), to);
  }
  return { left: readFileSync(join(from, LEFT), 'utf8').trim() || null, rest };
}

type BuildRun = { databaseId: number; status: string; conclusion: string; attempt: number; url: string };
type Job = { name: string; conclusion: string; steps: unknown[] };

/**
 * The jobs of a build that ended without success because GitHub found no runner for them, or null
 * when anything else went wrong in it. GitHub gives up on such a job after 15 to 40 minutes and
 * shows it as cancelled without a step, and the run as failed; a run someone cancelled, whose queued
 * jobs look the same, is itself cancelled, and a job over its time limit has steps.
 */
export function withoutRunner(conclusion: string, jobs: Job[]): string[] | null {
  const bad = jobs.filter((j) => j.conclusion !== 'success' && j.conclusion !== 'skipped');
  return conclusion === 'failure' && bad.length && bad.every((j) => j.conclusion === 'cancelled' && !j.steps.length) ? bad.map((j) => j.name) : null;
}

/**
 * Waits for the build of `commit`. What failed runs once more; jobs that only found no runner run
 * again without counting as that. Returns the run that passed or failed twice, or, when none ended
 * in time, the jobs that had found no runner last.
 */
async function build(run: Run, commit: string, pause: () => Promise<void>): Promise<BuildRun | { unserved: string[] }> {
  must(run, ['gh', 'workflow', 'run', BUILD, '--ref', BRANCH]);
  let failed = false;
  // the last attempt run again: GitHub shows it for a moment after that
  let done = 0;
  let unserved: string[] = [];
  // three hours of half minutes: two builds, each behind a queue for the Mac runners
  for (let i = 0; i < 360; i++) {
    await pause();
    // a call that fails (GitHub hiccups) is asked again
    const { code, out } = run(['gh', 'run', 'list', '--workflow', BUILD, '--commit', commit, '--json', 'databaseId,status,conclusion,attempt,url']);
    const r: BuildRun | undefined = code === 0 ? JSON.parse(out)[0] : undefined;
    if (r?.status !== 'completed' || r.attempt <= done) continue;
    if (r.conclusion === 'success') return r;
    const id = String(r.databaseId);
    const seen = run(['gh', 'run', 'view', id, '--attempt', String(r.attempt), '--json', 'jobs']);
    if (seen.code !== 0) continue;
    const none = withoutRunner(r.conclusion, JSON.parse(seen.out).jobs);
    if (none) console.log(`no runner for ${none.join(', ')}: again`);
    else if (failed) return r;
    else failed = true;
    unserved = none ?? [];
    must(run, ['gh', 'run', 'rerun', id, '--failed']);
    done = r.attempt;
  }
  return { unserved };
}

const openIssue = (run: Run, title: string): number | undefined =>
  (JSON.parse(must(run, ['gh', 'issue', 'list', '--state', 'open', '--limit', '200', '--json', 'number,title'])) as { number: number; title: string }[]).find((i) => i.title === title)?.number;

function complain(run: Run, title: string, body: string) {
  if (openIssue(run, title) === undefined) must(run, ['gh', 'issue', 'create', '--title', title, '--body', body]);
}

/** The run of the Libraries workflow this is, on GitHub: what closes an issue links it. */
const thisRun = (env = process.env) =>
  env.GITHUB_RUN_ID ? `${env.GITHUB_SERVER_URL ?? 'https://github.com'}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` : undefined;

function settle(run: Run, title: string) {
  const n = openIssue(run, title);
  const url = thisRun();
  // the weekly run settles issues too, and so does one started by hand: the comment names no schedule
  if (n !== undefined) must(run, ['gh', 'issue', 'close', String(n), '--comment', `The Libraries workflow went through${url ? `: ${url}` : '.'}`]);
}

export type Landed = 'unchanged' | 'landed' | 'failed' | 'main moved';

const halfAMinute = () => new Promise<void>((done) => setTimeout(done, 30_000));

/** Puts what the update changed in the checkout `run` runs in on GitHub's main, once the build passes on it. */
export async function land(kind: Kind, left: string | null, run: Run, pause = halfAMinute): Promise<Landed> {
  // the update job wrote it: it stays inside its block, however it is made
  if (left) complain(run, ISSUES.open, `\`bun audit\` after the update:\n\n~~~~~~~~\n${left.replaceAll('~', '-').slice(0, 50_000)}\n~~~~~~~~\n`);
  else settle(run, ISSUES.open);

  must(run, ['git', 'add', '--', ...FILES]);
  if (run(['git', 'diff', '--cached', '--quiet']).code === 0) {
    settle(run, ISSUES[kind]);
    return 'unchanged';
  }
  must(run, ['git', 'commit', '--quiet', '-m', COMMITS[kind]]);
  const commit = must(run, ['git', 'rev-parse', 'HEAD']).trim();
  must(run, ['git', 'push', '--quiet', '--force', 'origin', `${commit}:refs/heads/${BRANCH}`]);

  const built = await build(run, commit, pause);
  if ('unserved' in built || built.conclusion !== 'success') {
    const why = !('unserved' in built) ? `The build failed twice: ${built.url}`
      : built.unserved.length ? `The build did not end within three hours: GitHub found no runner for ${built.unserved.join(', ')}.`
      : 'The build did not end within three hours.';
    complain(run, ISSUES[kind], `${why}\n\nThe update is on the branch \`${BRANCH}\`; \`main\` stays as it is. The workflow tries again every ${kind === 'all' ? 'Monday' : 'night'}.\n`);
    return 'failed';
  }
  // refused unless main still is the commit's parent, so main never gets what the build has not seen
  const pushed = run(['git', 'push', '--quiet', 'origin', `${commit}:refs/heads/${MAIN}`]);
  if (pushed.code !== 0) {
    // any other refusal (a rule, a login) would refuse the next run too
    const now = must(run, ['git', 'ls-remote', 'origin', `refs/heads/${MAIN}`]).split('\t')[0];
    if (now === must(run, ['git', 'rev-parse', `${commit}^`]).trim()) throw new Error(`git push to ${MAIN}: ${pushed.out.trim()}`);
    must(run, ['gh', 'workflow', 'run', THIS, '-f', `kind=${kind}`]);
    return 'main moved';
  }
  run(['git', 'push', '--quiet', 'origin', '--delete', BRANCH]);
  settle(run, ISSUES[kind]);
  return 'landed';
}

if (import.meta.main) {
  const { fail, args } = script('libraries-land');
  const { positionals } = args({});
  const [kind, from] = positionals;
  if (positionals.length !== 2 || (kind !== 'security' && kind !== 'all')) fail('usage: node scripts/libraries-land.ts security|all <dir>');
  try {
    // only now, with this script loaded: Node reads package.json to load it
    // not shown in the log, where the runner would read commands in it: the issue shows it
    const { left, rest } = receive(from!, ROOT);
    if (kind === 'all' ? !rest : rest) throw new Error(`the update hands over ${rest ? 'a' : 'no'} ${REST}`);
    const landed = await land(kind as Kind, left, runIn(ROOT));
    console.log(`libraries: ${landed}`);
    // the run goes red too, and GitHub mails the owner
    if (landed === 'failed') process.exit(1);
    // only of what is on main: what starts over reports then
    if (rest && landed !== 'main moved') {
      const { behind, unversioned } = await outdatedActions(runIn(ROOT), ROOT, halfAMinute);
      const ffmpeg = await outdatedFfmpeg(runIn(ROOT), ROOT, halfAMinute);
      report(runIn(ROOT), [...rest, ...behind, ...ffmpeg], unversioned, thisRun());
    }
  } catch (e) {
    fail((e as Error).message);
  }
}

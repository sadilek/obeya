// Keeps the libraries Obeya is built from up to date, for the workflow that runs it every night
// (.github/workflows/libraries.yml). Dependabot alone does not: it offers no security updates for
// Bun's lockfile, and never touches the libraries our libraries bring along.
//
//   bun scripts/libraries.ts security
//       every library with a known vulnerability, up to the first version without it (`bun audit fix`).
//   bun scripts/libraries.ts all
//       also everything else, to the newest version package.json and Cargo.toml allow: the
//       libraries, the ones they bring along, the Rust crates, and Bun itself (.bun-version). Of
//       npm only versions that have been out for MIN_AGE_DAYS: a hijacked release is usually found
//       within hours. (Cargo has no such option.)
//   … --land
//       puts what changed on GitHub's main: pushes it as the branch `libraries`, runs the build
//       workflow on it (every platform, as for main), and moves main there once that passes. When it
//       fails twice, main stays and an issue is opened, as it is for a vulnerability no update
//       removes; the next run that goes well closes it. When main moved meanwhile, it starts over.
//
// Without --land it only changes the files, in the checkout it runs in. No code of an updated
// library runs here, where the token may write: lifecycle scripts stay off, and the tests run in
// the build workflow, whose token only reads.

import { spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cargoPath, ROOT, script } from './common';

export type Kind = 'security' | 'all';

export const BRANCH = 'libraries';
const MAIN = 'main';
const BUILD = 'build.yml';
const THIS = 'libraries.yml';
const MIN_AGE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;
/** What an update may change; anything else in the checkout stays out of its commit. */
const FILES = ['package.json', 'bun.lock', '.bun-version', 'app/Cargo.lock'];

const ISSUES: Record<Kind | 'open', string> = {
  security: 'Security updates of libraries fail the build',
  all: 'The weekly update of the libraries fails the build',
  open: 'Libraries with known vulnerabilities that no update removes',
};
const COMMITS: Record<Kind, string> = {
  security: 'Libraries: security updates',
  all: 'Libraries: newest versions',
};

/** Runs a command and returns its exit code and what it printed. */
export type Run = (cmd: string[]) => { code: number; out: string };

export const runIn = (cwd: string): Run => (cmd) => {
  console.log(`$ ${cmd.join(' ')}`);
  const r = spawnSync(cmd[0]!, cmd.slice(1), { cwd, env: { ...process.env, PATH: cargoPath() }, encoding: 'utf8', maxBuffer: 1 << 28 });
  return { code: r.status ?? 1, out: `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}` };
};

const must = (run: Run, cmd: string[]): string => {
  const { code, out } = run(cmd);
  if (code !== 0) throw new Error(`${cmd.join(' ')}: ${out.trim()}`);
  return out;
};

/** The newest stable version among `times` (npm's release dates by version) that is at least MIN_AGE_DAYS old. */
export function newestAged(times: Record<string, string>, now = Date.now()): string | null {
  const aged = Object.entries(times)
    .filter(([v, at]) => /^\d+\.\d+\.\d+$/.test(v) && now - Date.parse(at) >= MIN_AGE_DAYS * DAY_MS)
    .map(([v]) => v);
  return aged.sort(Bun.semver.order).at(-1) ?? null;
}

/** What `bun audit` says is wrong with the libraries in `cwd`'s lockfile, or null when nothing is. */
export function vulnerabilities(run: Run): string | null {
  const { code, out } = run(['bun', 'audit']);
  if (code === 0) return null;
  // it also fails when the registry cannot be asked, which must not pass for a vulnerability
  if (!/\d+ vulnerabilit/.test(out)) throw new Error(`bun audit: ${out.trim()}`);
  return out.trim();
}

/** Updates the files in `cwd`; returns the vulnerabilities left, or null. */
export async function update(cwd: string, kind: Kind, run = runIn(cwd)): Promise<string | null> {
  if (kind === 'all') {
    must(run, ['bun', 'update', '--ignore-scripts', `--minimum-release-age=${(MIN_AGE_DAYS * DAY_MS) / 1000}`]);
    must(run, ['cargo', 'update', '--manifest-path', 'app/Cargo.toml']);
    const { time } = (await (await fetch('https://registry.npmjs.org/bun')).json()) as { time: Record<string, string> };
    const file = join(cwd, '.bun-version');
    const bun = newestAged(time);
    if (bun && Bun.semver.order(bun, readFileSync(file, 'utf8').trim()) > 0) writeFileSync(file, `${bun}\n`);
  }
  // A fix is taken however new it is: the vulnerability is public by then. `bun audit fix` fails
  // when it leaves one, though it fixed the others; what it left shows in the audit after it.
  if (vulnerabilities(run)) run(['bun', 'audit', 'fix', '--ignore-scripts']);
  return vulnerabilities(run);
}

type BuildRun = { databaseId: number; status: string; conclusion: string; attempt: number; url: string };

/** Waits for the build of `commit`, its failed jobs run once more; its run, or null when none ended in time. */
async function build(run: Run, commit: string, pause: () => Promise<void>): Promise<BuildRun | null> {
  must(run, ['gh', 'workflow', 'run', BUILD, '--ref', BRANCH]);
  let rerun = false;
  // three hours of half minutes: two builds, each behind a queue for the Mac runners
  for (let i = 0; i < 360; i++) {
    await pause();
    // a call that fails (GitHub hiccups) is asked again
    const { code, out } = run(['gh', 'run', 'list', '--workflow', BUILD, '--commit', commit, '--json', 'databaseId,status,conclusion,attempt,url']);
    const r: BuildRun | undefined = code === 0 ? JSON.parse(out)[0] : undefined;
    if (r?.status !== 'completed') continue;
    if (r.conclusion === 'success' || r.attempt > 1) return r;
    if (!rerun) {
      must(run, ['gh', 'run', 'rerun', String(r.databaseId), '--failed']);
      rerun = true;
    }
  }
  return null;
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

/** Puts what `update` changed in the checkout `run` runs in on GitHub's main, once the build passes on it. */
export async function land(kind: Kind, left: string | null, run: Run, pause = () => Bun.sleep(30_000)): Promise<Landed> {
  if (left) complain(run, ISSUES.open, `\`bun audit\` after the update:\n\n\`\`\`\n${left}\n\`\`\`\n`);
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
  if (built?.conclusion !== 'success') {
    complain(run, ISSUES[kind], `${built ? `The build failed twice: ${built.url}` : 'The build did not end within three hours.'}\n\nThe update is on the branch \`${BRANCH}\`; \`main\` stays as it is. The workflow tries again every ${kind === 'all' ? 'Monday' : 'night'}.\n`);
    return 'failed';
  }
  // refused unless main still is the commit's parent, so main never gets what the build has not seen
  if (run(['git', 'push', '--quiet', 'origin', `${commit}:refs/heads/${MAIN}`]).code !== 0) {
    must(run, ['gh', 'workflow', 'run', THIS, '-f', `kind=${kind}`]);
    return 'main moved';
  }
  run(['git', 'push', '--quiet', 'origin', '--delete', BRANCH]);
  settle(run, ISSUES[kind]);
  return 'landed';
}

if (import.meta.main) {
  const { fail, args } = script('libraries');
  const { values, positionals } = args({ land: { type: 'boolean' } });
  const kind = positionals[0];
  if (positionals.length !== 1 || (kind !== 'security' && kind !== 'all')) fail('usage: bun scripts/libraries.ts security|all [--land]');
  try {
    const left = await update(ROOT, kind as Kind);
    if (left) console.log(`\n${left}\n`);
    if (values.land) {
      const landed = await land(kind as Kind, left, runIn(ROOT));
      console.log(`libraries: ${landed}`);
      // the run goes red too, and GitHub mails the owner
      if (landed === 'failed') process.exit(1);
    }
  } catch (e) {
    fail((e as Error).message);
  }
}

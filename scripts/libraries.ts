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
//   … --out <dir>
//       hands what changed over to the job that lands it (scripts/libraries-land.ts): the changed
//       files under <dir>/files, and what `bun audit` still finds in <dir>/vulnerabilities.txt.
//
// Without --out it only changes the files, in the checkout it runs in. This is where the updated
// libraries are installed, so their code may run here (lifecycle scripts stay off, but a bad
// package has other ways): the workflow gives this job a token that may write nothing, and the job
// that may write takes only the manifests and lockfiles from it.

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { cargoPath, git, ROOT, script, writeFiles } from './common';
import { CHANGED, FILES, type Kind, LEFT, must, type Run, runIn as plainRunIn } from './libraries-land';

export type { Kind, Run };

const MIN_AGE_DAYS = 3;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Runs commands in `cwd`, with Rust's tools on the PATH. */
export const runIn = (cwd: string): Run => plainRunIn(cwd, { PATH: cargoPath() });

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

/**
 * Hands what `update` changed in `checkout` over to the job that lands it (scripts/libraries-land.ts):
 * the changed files, by their path, under `to`/files, and the vulnerabilities left beside them.
 */
export function handOver(checkout: string, left: string | null, to: string) {
  const changed = git(checkout, 'diff', '--name-only', 'HEAD', '--', ...FILES);
  if (changed === null) throw new Error(`git diff in ${checkout} failed`);
  writeFiles(to, {
    [LEFT]: left ? `${left}\n` : '',
    ...Object.fromEntries(changed.split('\n').filter(Boolean).map((f) => [join(CHANGED, f), { from: join(checkout, f) }])),
  });
}

if (import.meta.main) {
  const { fail, args } = script('libraries');
  const { values, positionals } = args({ out: { type: 'string' } });
  const kind = positionals[0];
  if (positionals.length !== 1 || (kind !== 'security' && kind !== 'all')) fail('usage: bun scripts/libraries.ts security|all [--out <dir>]');
  try {
    const left = await update(ROOT, kind as Kind);
    if (left) console.log(`\n${left}\n`);
    if (values.out) handOver(ROOT, left, values.out);
  } catch (e) {
    fail((e as Error).message);
  }
}

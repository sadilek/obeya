// Keeps the libraries Obeya is built from up to date, for the workflow that runs it every night
// (.github/workflows/libraries.yml).
//
//   bun scripts/libraries.ts security
//       every library with a known vulnerability, up to the first version without it (`bun audit fix`).
//   bun scripts/libraries.ts all
//       also everything else, to the newest version package.json and Cargo.toml allow: the
//       libraries, the ones they bring along, the Rust crates, and Bun itself (.bun-version). Of
//       npm only versions that have been out for three days (Cargo has no such option). Then it
//       lists what that could not bring, and why (scripts/libraries-rest.ts).
//   … --out <dir>
//       hands what changed over to the job that lands it (scripts/libraries-land.ts): the changed
//       files under <dir>/files, what `bun audit` still finds in <dir>/vulnerabilities.txt, and that
//       list in <dir>/rest.json.
//
// Without --out it only changes the files and prints the rest, in the checkout it runs in. This is where the updated
// libraries are installed, so their code may run here (lifecycle scripts stay off, but a bad
// package has other ways): the workflow gives this job a token that may write nothing, and the job
// that may write takes only the manifests and lockfiles from it.

import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cargoPath, git, must, ROOT, type Run, runIn as plainRunIn, script, writeFiles } from './common';
import { CHANGED, FILES, type Kind, LEFT, REST } from './libraries-land';
import { type Behind, isInUse, line, MIN_AGE_MS, newestAged, order } from './libraries-rest';

/** Runs commands in `cwd`, with Rust's tools on the PATH. */
export const runIn = (cwd: string): Run => plainRunIn(cwd, { PATH: cargoPath() });

/** When each version of a library came out, without those taken back since. */
export type Published = (source: 'npm' | 'crate', name: string) => Promise<Record<string, string>>;

/** The text at `url`, asked up to three times. */
async function text(url: string): Promise<string> {
  for (let left = 2; ; left--) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(60_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.text();
    } catch (e) {
      if (!left) throw new Error(`${url}: ${(e as Error).message}`);
      await Bun.sleep(5_000);
    }
  }
}

/** As the registries say. Of npm nothing above the version its makers call the latest. */
const published: Published = async (source, name) => {
  if (source === 'npm') {
    type Doc = { 'dist-tags': { latest: string }; versions: Record<string, { deprecated?: string }>; time: Record<string, string> };
    const { 'dist-tags': { latest }, versions, time } = JSON.parse(await text(`https://registry.npmjs.org/${name.replace('/', '%2F')}`)) as Doc;
    return Object.fromEntries(Object.keys(versions).filter((v) => !versions[v]!.deprecated && Bun.semver.order(v, latest) <= 0).map((v) => [v, time[v]!]));
  }
  const n = name.toLowerCase();
  const path = n.length < 3 ? `${n.length}/${n}` : n.length === 3 ? `3/${n[0]}/${n}` : `${n.slice(0, 2)}/${n.slice(2, 4)}/${n}`;
  const lines = (await text(`https://index.crates.io/${path}`)).trim().split('\n').map((l) => JSON.parse(l) as { vers: string; yanked: boolean; pubtime?: string });
  // one without a date is from before the index had them
  return Object.fromEntries(lines.filter((l) => !l.yanked).map((l) => [l.vers, l.pubtime ?? '1970-01-01T00:00:00Z']));
};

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
    must(run, ['bun', 'update', '--ignore-scripts', `--minimum-release-age=${MIN_AGE_MS / 1000}`]);
    must(run, ['cargo', 'update', '--manifest-path', 'app/Cargo.toml']);
    const file = join(cwd, '.bun-version');
    const bun = newestAged(await published('npm', 'bun'));
    if (bun && Bun.semver.order(bun, readFileSync(file, 'utf8').trim()) > 0) writeFileSync(file, `${bun}\n`);
  }
  // A fix is taken however new it is: the vulnerability is public by then. `bun audit fix` fails
  // when it leaves one, though it fixed the others; what it left shows in the audit after it.
  if (vulnerabilities(run)) run(['bun', 'audit', 'fix', '--ignore-scripts']);
  return vulnerabilities(run);
}

type Library = { name: string; range: string; current: string };

/** The npm libraries package.json declares, at the versions bun.lock has (none that comes from elsewhere than npm). */
function npmLibraries(cwd: string): Library[] {
  const { dependencies, devDependencies } = JSON.parse(readFileSync(join(cwd, 'package.json'), 'utf8')) as Record<string, Record<string, string> | undefined>;
  const { packages } = Bun.JSONC.parse(readFileSync(join(cwd, 'bun.lock'), 'utf8')) as { packages: Record<string, [string]> };
  return Object.entries({ ...dependencies, ...devDependencies })
    .map(([name, range]) => ({ name, range, current: packages[name]?.[0].slice(name.length + 1) ?? '' }))
    .filter((l) => isInUse(l.current));
}

/** The version of each crate the package `name` uses itself, by a Cargo.lock's text. */
function lockedCrates(lock: string, name: string): Map<string, string> {
  const { package: packages } = Bun.TOML.parse(lock) as { package: { name: string; version: string; dependencies?: string[] }[] };
  // "tauri", or "syn 2.0.1" where the lockfile has several of that name
  return new Map(packages.find((p) => p.name === name)?.dependencies?.map((d) => {
    const [crate, version] = d.split(' ');
    return [crate!, version ?? packages.find((p) => p.name === crate)!.version];
  }));
}

/**
 * For each crate of `open` (with a newer version than its declared range allows), the versions Cargo
 * would choose if that range were open, tried in a copy: where another crate gets to its newest
 * version that way, this is the one that holds it back.
 */
function ifOpened(cwd: string, run: Run, root: string, open: Library[]): { name: string; crates: Map<string, string> }[] {
  return open.flatMap(({ name, current }) => {
    const dir = mkdtempSync(join(tmpdir(), 'obeya-crates-'));
    try {
      const toml = readFileSync(join(cwd, 'app/Cargo.toml'), 'utf8')
        .replace(new RegExp(`^(${name}\\s*=\\s*(?:\\{[^}\\n]*?\\bversion\\s*=\\s*)?")[^"]*"`, 'gm'), `$1>=${current}"`);
      writeFiles(dir, { 'Cargo.toml': toml, 'src/main.rs': 'fn main() {}\n', 'build.rs': 'fn main() {}\n' });
      copyFileSync(join(cwd, 'app/Cargo.lock'), join(dir, 'Cargo.lock'));
      const { code } = run(['cargo', 'update', '--manifest-path', join(dir, 'Cargo.toml')]);
      return code === 0 ? [{ name, crates: lockedCrates(readFileSync(join(dir, 'Cargo.lock'), 'utf8'), root) }] : [];
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
}

/**
 * The declared libraries in `cwd` that `update` left behind their newest version, and why. `now` is
 * a time before that update, so that none counts as left that only came of age since.
 */
export async function behind(cwd: string, now: number, run = runIn(cwd), times = published): Promise<Behind[]> {
  const meta = must(run, ['cargo', 'metadata', '--no-deps', '--format-version', '1', '--manifest-path', 'app/Cargo.toml']);
  const [app] = (JSON.parse(meta.split('\n').find((l) => l.startsWith('{'))!) as { packages: { name: string; dependencies: { name: string; req: string; source: string | null }[] }[] }).packages;
  const locked = lockedCrates(readFileSync(join(cwd, 'app/Cargo.lock'), 'utf8'), app!.name);
  const crates = new Map(app!.dependencies.filter((d) => d.source && isInUse(locked.get(d.name) ?? ''))
    .map((d) => [d.name, { name: d.name, range: d.req.replaceAll(',', ' '), current: locked.get(d.name)! }]));

  const check = (source: 'npm' | 'crate', libraries: Library[]) => Promise.all(libraries.map(async (l): Promise<(Behind & Library)[]> => {
    const newest = newestAged(await times(source, l.name), now);
    if (!newest || order(newest, l.current) <= 0) return [];
    // npm's exact version stands alone, Cargo's behind a "="; a word ("latest") is no range
    const pinned = source === 'npm' ? isInUse(l.range.replace(/^=/, '')) : l.range.startsWith('=');
    const allowed = /^[a-z]/i.test(l.range) || Bun.semver.satisfies(newest, l.range);
    return [{ ...l, source, newest, why: pinned ? 'pinned' : allowed ? 'held' : 'major' }];
  })).then((found) => found.flat());
  const [npm, rust] = await Promise.all([check('npm', npmLibraries(cwd)), check('crate', [...crates.values()])]);

  const held = rust.filter((b) => b.why === 'held');
  const opened = held.length ? ifOpened(cwd, run, app!.name, rust.filter((b) => b.why !== 'held')) : [];
  for (const b of held) b.by = opened.find((o) => order(o.crates.get(b.name) ?? '0.0.0', b.newest) >= 0)?.name;
  // what holds others back stands before them
  return [...npm, ...rust.filter((b) => b.why !== 'held'), ...held].map(({ range: _, ...b }) => b);
}

/**
 * Hands what `update` changed in `checkout` over to the job that lands it (scripts/libraries-land.ts):
 * the changed files, by their path, under `to`/files, and beside them the vulnerabilities left and,
 * where it was looked for, what is `behind`.
 */
export function handOver(checkout: string, left: string | null, rest: Behind[] | null, to: string) {
  const changed = git(checkout, 'diff', '--name-only', 'HEAD', '--', ...FILES);
  if (changed === null) throw new Error(`git diff in ${checkout} failed`);
  writeFiles(to, {
    [LEFT]: left ? `${left}\n` : '',
    ...(rest ? { [REST]: `${JSON.stringify(rest, null, 2)}\n` } : {}),
    ...Object.fromEntries(changed.split('\n').filter(Boolean).map((f) => [join(CHANGED, f), { from: join(checkout, f) }])),
  });
}

if (import.meta.main) {
  const { fail, args } = script('libraries');
  const { values, positionals } = args({ out: { type: 'string' } });
  const kind = positionals[0];
  if (positionals.length !== 1 || (kind !== 'security' && kind !== 'all')) fail('usage: bun scripts/libraries.ts security|all [--out <dir>]');
  try {
    const start = Date.now();
    const left = await update(ROOT, kind as Kind);
    if (left) console.log(`\n${left}\n`);
    const rest = kind === 'all' ? await behind(ROOT, start) : null;
    if (rest?.length) console.log(`\nNot at their newest version:\n${rest.map(line).join('\n')}\n`);
    if (values.out) handOver(ROOT, left, rest, values.out);
  } catch (e) {
    fail((e as Error).message);
  }
}

// What the weekly update of the libraries could not bring, as an issue on GitHub: new major
// versions, pinned libraries, libraries another one holds back, and newer versions of the
// workflows' actions and of the ffmpeg they download on Windows, which the workflow's token may not
// change. The update job finds the libraries (`behind` in scripts/libraries.ts); the job that lands
// the update (scripts/libraries-land.ts) finds the actions and ffmpeg and opens the issue, under
// Node and with no libraries but Node's own.
//
// The issues are the only record of what was reported. A library named in an open one is not
// reported again. Closing one means "not now": a library in it comes back with its next major
// version, or with its next version when it is pinned or held back. One whose libraries are all up
// to date is closed here.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { must, type Run } from './common.ts';

type Source = 'npm' | 'crate' | 'action' | 'windows';
/** A library that is not at its newest version, and why the update could not take it there. */
export type Behind = { source: Source; name: string; current: string; newest: string; why: 'major' | 'pinned' | 'held'; by?: string };

export const TITLE = "Libraries the weekly update can't bring";
const SOURCES: Record<Source, string> = { npm: 'npm', crate: 'Rust', action: 'action', windows: 'Windows' };

/** The action that downloads ffmpeg on Windows, at a version and SHA-256 of its own. */
export const FFMPEG = '.github/actions/ffmpeg/action.yml';

const MIN_AGE_DAYS = 3;
/** How long a version has to be out: a hijacked release is usually found within hours. */
export const MIN_AGE_MS = MIN_AGE_DAYS * 24 * 60 * 60 * 1000;

export const isVersion = (v: string) => /^\d{1,9}\.\d{1,9}\.\d{1,9}$/.test(v);
/** What may be in use: also a prerelease, of the usual names only, so that it holds no other words. */
export const isInUse = (v: string) => isVersion(v.replace(/-(alpha|beta|canary|dev|next|pre|preview|rc)[.\d]*$/, ''));

/** Orders versions; a prerelease comes before its version, and all of one version count the same. */
export function order(a: string, b: string): number {
  const [x, y] = [a, b].map((v) => [...v.split('-')[0]!.split('.').map(Number), v.includes('-') ? 0 : 1]);
  return x![0]! - y![0]! || x![1]! - y![1]! || x![2]! - y![2]! || x![3]! - y![3]!;
}

/** The part of a version whose change may break what uses it, as a version: 2.13.1 → 2.0.0, 0.3.2 → 0.3.0. */
function major(v: string): string {
  const [a, b, c] = v.split('.');
  return a !== '0' ? `${a}.0.0` : b !== '0' ? `0.${b}.0` : `0.0.${c}`;
}

/** The newest stable version among `times` (release dates by version) that has been out for long enough. */
export function newestAged(times: Record<string, string>, now = Date.now()): string | null {
  const aged = Object.entries(times).filter(([v, at]) => isVersion(v) && now - Date.parse(at) >= MIN_AGE_MS).map(([v]) => v);
  return aged.sort(order).at(-1) ?? null;
}

type Declared = { npm: Set<string>; crate: Set<string> };

/** The names `checkout` declares libraries by. Of Cargo.toml, for which Node has no parser: the keys of its dependency tables, and the crates those rename. */
export function declaredIn(checkout: string): Declared {
  const { dependencies, devDependencies } = JSON.parse(readFileSync(join(checkout, 'package.json'), 'utf8'));
  const crate = new Set<string>();
  let within = false;
  for (const l of readFileSync(join(checkout, 'app', 'Cargo.toml'), 'utf8').split('\n')) {
    const table = /^\[(?:.*\.)?(?:dev-|build-)?dependencies(?:\.([\w-]+))?\]/.exec(l);
    if (l.startsWith('[')) within = !!table;
    const name = table?.[1] ?? (within ? /^([\w-]+)\s*[.=]/.exec(l)?.[1] : undefined);
    if (name) crate.add(name);
    const renamed = within && /\bpackage\s*=\s*"([\w-]+)"/.exec(l);
    if (renamed) crate.add(renamed[1]!);
  }
  return { npm: new Set(Object.keys({ ...dependencies, ...devDependencies })), crate };
}

/**
 * The update job's list, once it says nothing but names that are declared, versions and the reasons
 * there are; throws otherwise. An agent may work from the issue it ends up in, and the updated
 * libraries' code ran where it was written: any free text in it could be an instruction of theirs.
 */
export function accepted(json: string, declared: Declared): Behind[] {
  // what it says instead stays out of the log, where the runner would read commands in it
  const refuse = () => new Error('the list of libraries the update could not bring holds more than declared names, versions and known reasons, so nothing of the update lands');
  let list: Behind[];
  try {
    list = JSON.parse(json);
  } catch {
    throw refuse();
  }
  if (!Array.isArray(list)) throw refuse();
  return list.map((b) => {
    const names = b?.source === 'npm' || b?.source === 'crate' ? declared[b.source] : undefined;
    const good = names?.has(b.name) && typeof b.current === 'string' && isInUse(b.current) && typeof b.newest === 'string' && isVersion(b.newest)
      && ['major', 'pinned', 'held'].includes(b.why) && (b.by === undefined || names.has(b.by));
    if (!good) throw refuse();
    return { source: b.source, name: b.name, current: b.current, newest: b.newest, why: b.why, ...(b.by === undefined ? {} : { by: b.by }) };
  });
}

/** `v7`, `7.1` and `v7.0.1` as a version, or undefined for anything else. */
function tagged(tag: string): string | undefined {
  const m = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(tag);
  const v = m && `${m[1]}.${m[2] ?? 0}.${m[3] ?? 0}`;
  return v && isVersion(v) ? v : undefined;
}

/** The newest release of the repository `name` that has been out for long enough, or null without any. GitHub is asked up to three times, with `pause` between. */
async function newestRelease(run: Run, name: string, pause: () => Promise<void>, now: number): Promise<string | null> {
  // every page: builds between the versions (codexffmpeg has two a week) can fill the first
  const ask = ['gh', 'api', '--paginate', `repos/${name}/releases?per_page=100`, '--jq', '.[] | select(.draft or .prerelease | not) | [.tag_name, .published_at]'];
  let answer = run(ask);
  for (let i = 0; i < 2 && answer.code !== 0; i++) {
    await pause();
    answer = run(ask);
  }
  if (answer.code !== 0) throw new Error(`the releases of ${name}: ${answer.out.trim()}`);
  const releases = answer.out.split('\n').filter(Boolean).flatMap((l) => {
    const [tag, at] = JSON.parse(l) as [string, string];
    const v = tagged(tag);
    return v ? [[v, at]] : [];
  });
  return newestAged(Object.fromEntries(releases), now);
}

/**
 * The actions `checkout`'s workflows use that have a newer release, and the names of those without
 * a version to compare (named by a commit of a branch, or without releases).
 */
export async function outdatedActions(run: Run, checkout: string, pause: () => Promise<void>, now = Date.now()): Promise<{ behind: Behind[]; unversioned: string[] }> {
  const github = join(checkout, '.github');
  const used = new Map<string, string | undefined>();
  for (const file of readdirSync(github, { recursive: true, encoding: 'utf8' }).filter((f) => /\.ya?ml$/.test(f)).sort()) {
    for (const [, name, version] of readFileSync(join(github, file), 'utf8').matchAll(/^\s*(?:- )?uses:\s*([\w.-]+\/[\w.-]+)[\w./-]*@[0-9a-f]{40} # (\S+)/gm)) {
      const v = tagged(version!);
      const before = used.get(name!);
      // the oldest, where places differ
      if (!used.has(name!) || (v && before && order(v, before) < 0)) used.set(name!, v);
    }
  }
  const behind: Behind[] = [];
  const unversioned: string[] = [];
  for (const [name, current] of [...used].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const newest = current ? await newestRelease(run, name, pause, now) : null;
    if (!current || !newest) unversioned.push(name);
    else if (order(newest, current) > 0) behind.push({ source: 'action', name, current, newest, why: 'pinned' });
  }
  return { behind, unversioned };
}

/** The ffmpeg `checkout`'s action downloads on Windows, when the repository it comes from has a newer release. */
export async function outdatedFfmpeg(run: Run, checkout: string, pause: () => Promise<void>, now = Date.now()): Promise<Behind[]> {
  const action = readFileSync(join(checkout, FFMPEG), 'utf8');
  const current = tagged(/^\s*version=(\S+)$/m.exec(action)?.[1] ?? '');
  const from = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/\$version\//.exec(action)?.[1];
  // the action changed its form: without this, newer versions would silently go unreported
  if (!current || !from) throw new Error(`${FFMPEG} names no version of ffmpeg, or no GitHub release it comes from`);
  const newest = await newestRelease(run, from, pause, now);
  return newest && order(newest, current) > 0 ? [{ source: 'windows', name: 'ffmpeg', current, newest, why: 'pinned' }] : [];
}

const reason = ({ why, by }: Behind) =>
  why === 'major' ? 'new major version' : why === 'pinned' ? 'pinned' : `held back by ${by ? `\`${by}\`` : 'another library'}`;

// a name stands in code marks: a bare @scope would notify whoever has that login
export const line = (b: Behind) => {
  // as ffmpeg names its releases, and so the files to download: 9.1, not 9.1.0
  const [current, newest] = [b.current, b.newest].map((v) => (b.source === 'windows' ? v.replace(/^(\d+\.\d+)\.0$/, '$1') : v));
  return `- \`${b.name}\` (${SOURCES[b.source]}) ${current} → ${newest}: ${reason(b)}`;
};

/** What an issue names, read back from its lines. */
const named = (body: string) =>
  [...body.matchAll(/^- `([^`\s]+)` \((\w+)\) \S+ → (\d+\.\d+(?:\.\d+)?):/gm)].map(([, name, source, newest]) => ({ key: `${source} ${name}`, newest: tagged(newest!)! }));
const keyOf = (b: Behind) => `${SOURCES[b.source]} ${b.name}`;

export function issueBody(behind: Behind[], unversioned: string[]): string {
  const actions = behind.some((b) => b.source === 'action');
  return [
    'The weekly update takes whatever the declared versions allow. These need a change to what is declared (`package.json`, `app/Cargo.toml`, `.github/`), and maybe to the code:',
    behind.map(line).join('\n'),
    ...(actions ? [`An action stays named by its full commit, with its version as a comment.${unversioned.length ? ` Without a version to compare, and due for their newest commit along with these: ${unversioned.map((n) => `\`${n}\``).join(', ')}.` : ''}`] : []),
    ...(behind.some((b) => b.source === 'windows') ? [`ffmpeg for Windows is the build the tests and the voice check run with on GitHub: \`version\` and \`sha256\` in \`${FFMPEG}\` change together, to those of the release's \`essentials_build.zip\`; the Intel Macs' build from evermeet.cx, with its version and checksums, goes along.`] : []),
    'Closing this issue without the update means "not now": a library comes back with its next major version, or with its next version if it is pinned or held back. Once everything here is up to date, the Libraries workflow closes it.',
  ].join('\n\n') + '\n';
}

/** Closes the issues whose libraries are all up to date, and opens one for what of `behind` none has named yet. `url` is this run's. */
export function report(run: Run, behind: Behind[], unversioned: string[], url?: string) {
  // by their author: anyone may open an issue with this title
  const out = must(run, ['gh', 'api', '--paginate', 'repos/{owner}/{repo}/issues?creator=github-actions%5Bbot%5D&state=all&per_page=100', '--jq', '.[] | select(.pull_request == null) | {number, title, state, body}']);
  const issues = out.split('\n').filter(Boolean).map((l) => JSON.parse(l) as { number: number; title: string; state: string; body: string | null })
    .filter((i) => i.title === TITLE).map((i) => ({ ...i, items: named(i.body ?? '') }));
  const now = new Map(behind.map((b) => [keyOf(b), b]));
  const open = new Set<string>();
  /** The newest version of each that an issue closed by now has named. */
  const dismissed = new Map<string, string>();
  for (const { number, state, items } of issues) {
    const done = items.length > 0 && items.every(({ key, newest }) => !now.has(key) || order(now.get(key)!.current, newest) >= 0);
    if (state === 'open' && done) must(run, ['gh', 'issue', 'close', String(number), '--comment', `Everything here is up to date${url ? `: ${url}` : '.'}`]);
    for (const { key, newest } of items) {
      if (state === 'open' && !done) open.add(key);
      else if (order(newest, dismissed.get(key) ?? '0.0.0') > 0) dismissed.set(key, newest);
    }
  }
  const fresh = behind.filter((b) => {
    const before = dismissed.get(keyOf(b));
    if (open.has(keyOf(b))) return false;
    return !before || (b.why === 'major' ? order(major(b.newest), major(before)) : order(b.newest, before)) > 0;
  });
  if (fresh.length) must(run, ['gh', 'issue', 'create', '--title', TITLE, '--body', issueBody(fresh, unversioned)]);
}

// What a release holds, for the build workflow (.github/workflows/build.yml): each platform's build
// collects its installers, and the release job adds the checksums and the updater's latest.json.
//
//   bun scripts/release.ts collect <target> <dir>
//       copies the installers of <target> (darwin-arm64, …, as in scripts/targets.ts) from
//       app/target/release/bundle/ (scripts/build-app.ts) into <dir> under the release's fixed names.
//   node scripts/release.ts gather <from> <dir> [--signatures]
//       copies a release's files into <dir> from the build run's uploads in <from>, each upload in a
//       directory of its name: from each only the files it is to hold, so that no build can slip in
//       another's, and all of them, with --signatures also those of scripts/sign-packages.ts.
//   node scripts/release.ts notes <tag> <file>
//       writes the release's notes: the subjects of the commits since the version tag before, those
//       that change what runs (not only docs or the site); the first release says that it is one.
//   node scripts/release.ts manifest <dir> <tag> <owner/repo> [<notes>]
//       writes latest.json (the version, what changed for the bar's hover, and per platform the
//       update's URL in the tag's release and its signature) and SHA256SUMS over everything in <dir>.
//
// The names carry no version: the README and the site link the newest release's installers through
// `releases/latest/download/<name>`. The signatures come from scripts/sign-packages.ts and the Macs'
// updates from scripts/sign-mac.ts; without a platform's, latest.json does not name it. Plain Node,
// so that the job with the token that writes the release runs no other project's setup action.

import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { INERT } from '../src/core/inert.ts';
import { git, ROOT } from './common.ts';
import { toSign } from './sign-packages.ts';
import { bundled, isTarget, TARGETS, unknownTarget } from './targets.ts';

/** Copies the installers of `target` in `bundle` (Tauri's bundle directory) into `dir`; returns their names. */
export function collect(target: string, bundle: string, dir: string): string[] {
  if (!isTarget(target)) throw new Error(unknownTarget(target));
  mkdirSync(dir, { recursive: true });
  return TARGETS[target].installers.map((a) => {
    const from = bundled(bundle, a);
    if (!from) throw new Error(`no ${a.ends} in ${join(bundle, a.from)}`);
    copyFileSync(from, join(dir, a.name));
    return a.name;
  });
}

/** Copies the release's files in the uploads in `from` into `dir`, which is to be empty; returns their names. */
export function gather(from: string, dir: string, signatures: boolean): string[] {
  const uploads = Object.entries(TARGETS).map(([target, { installers, update }]): [string, string[]] => [
    `${target.startsWith('darwin') ? 'signed' : 'obeya'}-${target}`,
    [...new Set([...installers, update].map((a) => a.name))],
  ]);
  if (signatures) uploads.push(['signatures', toSign().flatMap((f) => [...(f.minisig ? [`${f.name}.minisig`] : []), ...(f.sig ? [`${f.name}.sig`] : [])])]);
  const files = uploads.flatMap(([upload, names]) => names.map((name) => ({ name, path: join(from, upload, name) })));
  // a link could name a file of the machine it is unpacked on
  const missing = files.filter((f) => !lstatSync(f.path, { throwIfNoEntry: false })?.isFile());
  if (missing.length) throw new Error(`not in ${from}: ${missing.map((f) => f.name).join(', ')}`);
  mkdirSync(dir, { recursive: true });
  if (readdirSync(dir).length) throw new Error(`${dir} is not empty`);
  for (const f of files) copyFileSync(f.path, join(dir, f.name));
  return files.map((f) => f.name);
}

export type Latest = { version: string; notes?: string; pub_date: string; platforms: Record<string, { url: string; signature: string }> };

/** What the bar's hover shows of the notes at most, in lines. */
const NOTES_SHOWN = 12;

/** The paths of the commits that change what runs, as `git log -- <these>` takes them: all but the inert ones. */
export const RUNS = ['.', ...INERT.dirs.map((d) => `:!${d}`), `:!*${INERT.ending}`];

/**
 * The release's notes: one line per commit since the version tag before `tag` that changes what
 * runs. Other tags (`site-media`, which holds the site's video) do not count; the first release
 * would list the whole history, so it says that it is the first instead.
 */
export function notes(cwd: string, tag: string): string {
  const before = git(cwd, 'describe', '--tags', '--abbrev=0', '--match', 'v[0-9]*', `${tag}^`);
  if (!before) return '- The first release.\n';
  const subjects = git(cwd, 'log', '--no-merges', '--format=%s', `${before}..${tag}`, '--', ...RUNS) ?? '';
  const lines = subjects.split('\n').filter(Boolean);
  return lines.length ? lines.map((l) => `- ${l}`).join('\n') + '\n' : '- Small fixes.\n';
}

/** latest.json for Tauri's updater, from the signed update artifacts in `dir`, with the start of `changes` (the notes) for the bar. */
export function latest(dir: string, tag: string, repo: string, now = new Date(), changes?: string): Latest {
  const platforms: Latest['platforms'] = {};
  for (const { platform, update } of Object.values(TARGETS)) {
    const sig = join(dir, `${update.name}.sig`);
    if (!existsSync(join(dir, update.name)) || !existsSync(sig)) continue;
    platforms[platform] = {
      url: `https://github.com/${repo}/releases/download/${tag}/${update.name}`,
      signature: readFileSync(sig, 'utf8').trim(),
    };
  }
  const lines = changes?.trim().split('\n').filter(Boolean) ?? [];
  const shown = lines.length > NOTES_SHOWN ? [...lines.slice(0, NOTES_SHOWN - 1), `- … and ${lines.length - NOTES_SHOWN + 1} more`] : lines;
  return { version: tag.replace(/^v/, ''), ...(shown.length ? { notes: shown.join('\n') } : {}), pub_date: now.toISOString().replace(/\.\d+Z$/, 'Z'), platforms };
}

/** SHA256SUMS as `sha256sum` writes it, over the files in `dir` (but itself). */
export function sums(dir: string): string {
  return readdirSync(dir)
    .filter((f) => f !== 'SHA256SUMS')
    .sort()
    .map((f) => `${createHash('sha256').update(readFileSync(join(dir, f))).digest('hex')}  ${f}\n`)
    .join('');
}

if (import.meta.main) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === 'collect' && rest[1]) {
    const copied = collect(rest[0]!, join(ROOT, 'app', 'target', 'release', 'bundle'), resolve(rest[1]));
    for (const f of copied) console.log(f);
  } else if (command === 'gather' && rest[1]) {
    for (const f of gather(resolve(rest[0]!), resolve(rest[1]), rest[2] === '--signatures')) console.log(f);
  } else if (command === 'notes' && rest[1]) {
    writeFileSync(rest[1], notes(process.cwd(), rest[0]!));
  } else if (command === 'manifest' && rest[2]) {
    const [dirArg, tag, repo, notesFile] = rest as [string, string, string, string?];
    const dir = resolve(dirArg);
    const manifest = latest(dir, tag, repo, new Date(), notesFile ? readFileSync(notesFile, 'utf8') : undefined);
    writeFileSync(join(dir, 'latest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
    writeFileSync(join(dir, 'SHA256SUMS'), sums(dir));
    const named = Object.keys(manifest.platforms);
    console.log(`latest.json: ${named.length ? named.join(', ') : 'no platform (no signed update)'}`);
  } else {
    console.error('usage: release.ts collect <target> <dir> | gather <from> <dir> [--signatures] | notes <tag> <file> | manifest <dir> <tag> <owner/repo> [<notes>]');
    process.exit(2);
  }
}

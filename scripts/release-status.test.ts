import { afterAll, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { assetName, MODELS } from './model-copy';
import { draft, expectedAssets, type Gh, nextVersion, report, SECRETS, status } from './release-status';

// a repository with GitHub as a bare remote beside it; gh is a function that answers from a table
const tmp = mkdtempSync(join(tmpdir(), 'obeya-release-status-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const git = (args: string[], input?: string) => {
  const r = spawnSync('git', args, { encoding: 'utf8', input });
  if (r.status !== 0) throw new Error(r.stderr);
};
/** A commit on main of one file, or a tag of the commit before it. */
type Step = { at: string; file: string; subject: string; text?: string } | { tag: string };
/** The steps for `git fast-import`, which makes a whole history in one process: the same steps make the same commits in any repository. */
const history = (steps: Step[]) => {
  const data = (text: string) => `data ${Buffer.byteLength(text)}\n${text}\n`;
  return steps
    .map((s) => ('tag' in s ? `reset refs/tags/${s.tag}\nfrom refs/heads/main\n\n` : `commit refs/heads/main\ncommitter T <t@example.com> ${Date.parse(s.at) / 1000} +0000\n${data(s.subject)}M 100644 inline ${s.file}\n${data(s.text ?? s.subject)}\n`))
    .join('');
};

/** A checkout whose main has the commits `shared` with GitHub's and then `here`, GitHub's then those of `elsewhere`; a tag of `shared` is here alone. */
function repo(name: string, { shared, here = [], elsewhere = [] }: { shared: Step[]; here?: Step[]; elsewhere?: Step[] }) {
  const dir = join(tmp, name);
  const origin = join(tmp, `${name}.git`);
  git(['init', '-q', '-b', 'main', dir]);
  git(['init', '-q', '--bare', '-b', 'main', origin]);
  git(['-C', dir, 'remote', 'add', 'origin', origin]);
  git(['-C', dir, 'fast-import', '--quiet'], history([...shared, ...here]));
  git(['-C', origin, 'fast-import', '--quiet'], history([...shared.filter((s) => !('tag' in s)), ...elsewhere]));
  // the one file it reads from the checkout
  const version = [...shared, ...here].findLast((s) => 'file' in s && s.file === 'package.json');
  writeFileSync(join(dir, 'package.json'), (version as { text: string }).text);
  return dir;
}
const version = (at: string, version: string): Step => ({ at, file: 'package.json', subject: `Version ${version}`, text: JSON.stringify({ version }) });
/** The last release. */
const RELEASED: Step[] = [version('2026-10-08T10:00:00Z', '0.1.0'), { tag: 'v0.1.0' }];

/** Obeya's copy of its models, whole. */
const COPY = { prerelease: true, body: '', assets: MODELS.flatMap((m) => m.files.map((f) => ({ name: assetName(m, f.path), size: f.size, state: 'uploaded', digest: `sha256:${f.sha256}` }))) };
/** What a copy without its first file, the vocabulary of Parakeet Ultra, stands in the way with. */
const LACKS = "Obeya's copy lacks 1 of the files of Parakeet Ultra: `bun scripts/model-copy.ts` uploads them.";

type Release = { tag_name: string; draft?: boolean; prerelease?: boolean; body?: string; assets?: { name: string; updated_at?: string }[] };

function gh(releases: Release[], { latest = 'v0.1.0', secrets = SECRETS, everywhere = [] as string[], rules = 'tag v*', ruleset = 'true', files = {} as Record<string, string>, copy = COPY } = {}): Gh {
  return (args) => {
    const call = args.join(' ');
    if (call === 'api repos/{owner}/{repo}/releases') return JSON.stringify(releases.map((r) => ({ draft: false, prerelease: false, assets: [], ...r })));
    if (call === 'api repos/{owner}/{repo}/releases/latest --jq .tag_name') return latest;
    if (call === 'api repos/{owner}/{repo}/releases/tags/models') return JSON.stringify(copy);
    if (call.startsWith('secret list --env signing')) return secrets.join('\n');
    if (call.startsWith('secret list')) return everywhere.join('\n');
    if (call.startsWith('api repos/{owner}/{repo}/environments/signing')) return rules;
    if (call.startsWith('api --paginate repos/{owner}/{repo}/rulesets?targets=tag')) return '7';
    if (call.startsWith('api repos/{owner}/{repo}/rulesets/7')) return ruleset;
    if (args[1] === 'download') return files[args[args.indexOf('--pattern') + 1]!] ?? null;
    return null;
  };
}

const siteMedia = (prerelease = true): Release => ({ tag_name: 'site-media', prerelease, assets: [{ name: 'hero.mp4', updated_at: '2026-10-12T09:00:00Z' }] });

test('the next version is a minor bump', () => {
  expect(nextVersion('v0.1.0')).toBe('0.2.0');
  expect(nextVersion('0.9.3')).toBe('0.10.0');
});

test('says what the release holds, how far GitHub is behind and how old the video is; nothing in the way', () => {
  const dir = repo('ready', {
    shared: [...RELEASED, { at: '2026-10-10T10:00:00Z', file: 'src/ui/canvas.tsx', subject: 'Pin the cards to a wall' }, { tag: 'site-media' }],
    here: [
      { at: '2026-10-12T12:00:00Z', file: 'docs/design.md', subject: 'Record the wall' },
      { at: '2026-10-12T13:00:00Z', file: 'src/ui/bar.tsx', subject: 'Fit the bar' },
      { at: '2026-10-12T14:00:00Z', file: 'src/server/land.ts', subject: 'Land faster' },
    ],
  });

  const s = status(dir, gh([{ tag_name: 'v0.1.0' }, siteMedia()]));
  expect(s.problems).toEqual([]);
  expect(s.version).toBe('0.1.0');
  expect(s.tag?.name).toBe('v0.1.0');
  expect(s.propose).toBe('0.2.0');
  // the commits since the tag that change what runs, newest first; the docs commit counts only in all
  expect(s.changes.map((c) => c.subject)).toEqual(['Land faster', 'Fit the bar', 'Pin the cards to a wall']);
  expect(s.commits).toBe(4);
  expect(s.github).toEqual({ behind: 3, ahead: 0 });
  expect(s.latest).toBe('v0.1.0');
  expect(s.siteMedia).toEqual({ prerelease: true, latest: false, video: '2026-10-12T09:00:00Z' });
  // the video went up after the first UI commit and before the second
  expect(s.ui?.subject).toBe('Fit the bar');
  expect(s.uiSinceVideo).toBe(1);
  expect(s.missing).toEqual([]);

  const text = report(s);
  expect(text).toContain('Propose 0.2.0.');
  expect(text).toContain('Since then: 4 commits on main, 3 of them change what runs');
  expect(text).toContain('GitHub: its main lacks 3 of ours.');
  expect(text).toContain('1 UI commits since the video went up');
  expect(text).toEndWith('Nothing in the way.');
});

test('names what stands in the way: site-media as the latest, a missing secret, GitHub ahead, a tag taken, a draft left over', () => {
  const dir = repo('blocked', {
    shared: [...RELEASED, { at: '2026-10-09T10:00:00Z', file: 'src/a.ts', subject: 'A' }],
    // the version is bumped already
    here: [{ at: '2026-10-09T11:00:00Z', file: 'src/b.ts', subject: 'B' }, version('2026-10-09T12:00:00Z', '0.3.0')],
    // GitHub's main moved on elsewhere, with a commit this repository never fetched, and someone tagged it there already
    elsewhere: [{ at: '2026-10-09T10:30:00Z', file: 'src/c.ts', subject: 'Elsewhere' }, { tag: 'v0.3.0' }],
  });

  const s = status(dir, gh([{ tag_name: 'v0.1.0' }, { tag_name: 'v0.2.0', draft: true }, siteMedia(false)], { latest: 'site-media', secrets: SECRETS.filter((n) => n !== 'APPLE_NOTARY_KEY') }));
  expect(s.propose).toBe('0.3.0');
  expect(s.github).toEqual({ behind: null, ahead: null });
  expect(s.missing).toEqual(['APPLE_NOTARY_KEY']);
  expect(s.drafts).toEqual(['v0.2.0']);
  expect(s.problems).toEqual([
    'The tag v0.3.0 exists already.',
    "GitHub's main has commits that main here lacks: fetch and see where they come from before pushing.",
    'site-media is not a pre-release: tick "Set as a pre-release" on it, else it can become the latest release.',
    'site-media is the latest release: the download links would find no installers there. Mark the last version as the latest.',
    'Drafts left over: v0.2.0.',
    'Secrets missing in the environment signing: APPLE_NOTARY_KEY (docs/release.md, The keys).',
  ]);
  expect(report(s)).toContain("GitHub: its main has commits never fetched here.");
});

test('a key any job can read, or an environment open to every branch, stands in the way', () => {
  const dir = repo('open', { shared: [...RELEASED, { at: '2026-10-09T10:00:00Z', file: 'src/a.ts', subject: 'A' }] });
  const s = status(dir, gh([{ tag_name: 'v0.1.0' }, siteMedia()], { everywhere: ['TAURI_SIGNING_PRIVATE_KEY', 'SOMETHING_ELSE'], rules: 'branch main\ntag v*', ruleset: 'false' }));
  expect(s.problems).toEqual([
    'The environment signing is not limited to the tags v* (docs/release.md, The keys).',
    'No active tag ruleset keeps everyone but the admins from setting, moving or deleting tags v* (docs/release.md, The keys).',
    "Every job can read TAURI_SIGNING_PRIVATE_KEY: remove from the repository's secrets what the environment signing holds (docs/release.md, The keys).",
  ]);
});

test("a file missing in Obeya's copy of the models stands in the way, of the draft too", () => {
  const dir = repo('uncopied', { shared: [...RELEASED, { at: '2026-10-09T10:00:00Z', file: 'src/a.ts', subject: 'A' }] });
  const copy = { ...COPY, assets: COPY.assets.slice(1) };
  expect(status(dir, gh([{ tag_name: 'v0.1.0' }, siteMedia()], { copy })).problems).toEqual([LACKS]);
  const assets = expectedAssets().map((name) => ({ name }));
  expect(draft('v0.2.0', gh([{ tag_name: 'v0.2.0', draft: true, assets }], { files: { 'latest.json': manifest('0.2.0') }, copy })).problems).toEqual([LACKS]);
});

test('without gh it says that GitHub could not be read', () => {
  const dir = repo('offline', { shared: RELEASED });
  const s = status(dir, () => null);
  expect(s.problems).toEqual([
    'Nothing that runs changed since v0.1.0.',
    "GitHub's releases could not be read (gh login of the repository's owner?).",
    'The secrets of the environment signing could not be read (docs/release.md, The keys).',
    'The environment signing is not limited to the tags v* (docs/release.md, The keys).',
    'No active tag ruleset keeps everyone but the admins from setting, moving or deleting tags v* (docs/release.md, The keys).',
    "The repository's secrets could not be read.",
  ]);
});

const platforms = ['darwin-aarch64', 'darwin-x86_64', 'windows-x86_64', 'linux-x86_64', 'linux-aarch64'];
const manifest = (version: string, names = platforms) =>
  JSON.stringify({ version, pub_date: '2026-10-13T10:00:00Z', platforms: Object.fromEntries(names.map((p) => [p, { url: `https://x/${p}`, signature: 's' }])) });

test('a draft holding every file, and a latest.json of its version for every platform, is ready', () => {
  const assets = expectedAssets().map((name) => ({ name }));
  const d = draft('v0.2.0', gh([{ tag_name: 'v0.2.0', draft: true, body: '- Fit the bar', assets }], { files: { 'latest.json': manifest('0.2.0') } }));
  expect(d.problems).toEqual([]);
  expect(d.notes).toBe('- Fit the bar');
});

test('a draft with a file missing, or a latest.json without updates, is not', () => {
  const assets = expectedAssets().filter((n) => n !== 'Obeya-macOS-x64.dmg').map((name) => ({ name }));
  const d = draft('v0.2.0', gh([{ tag_name: 'v0.2.0', draft: true, assets }], { files: { 'latest.json': manifest('0.1.0', ['darwin-aarch64']) } }));
  expect(d.problems).toEqual([
    'Missing: Obeya-macOS-x64.dmg.',
    'latest.json says version 0.1.0, not v0.2.0.',
    'latest.json names no update for darwin-x86_64, windows-x86_64, linux-x86_64, linux-aarch64 (TAURI_SIGNING_PRIVATE_KEY?).',
  ]);
  expect(draft('v0.3.0', gh([])).problems).toEqual(['No release v0.3.0 (yet): has the build run finished?']);
});

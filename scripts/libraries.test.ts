import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { gitClone, gitRepo } from '../src/server/testing';
import { git, ROOT, type Run, writeFiles } from './common';
import { behind, handOver, type Published, runIn, update, vulnerabilities } from './libraries';
import { land, receive, withoutRunner } from './libraries-land';
import { type Behind, FFMPEG, issueBody, newestAged, outdatedActions, outdatedFfmpeg, report, TITLE } from './libraries-rest';

const tmp = mkdtempSync(join(tmpdir(), 'obeya-libraries-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const FILES = { 'package.json': '{}\n', 'bun.lock': 'old\n', '.bun-version': '1.4.3\n', 'app/Cargo.toml': 'old\n', 'app/Cargo.lock': 'old\n', 'src/a.ts': 'a\n' };
const none = async () => {};
const WEBKIT: Behind = { source: 'crate', name: 'webkit2gtk', current: '2.0.2', newest: '3.1.0', why: 'major' };
const TAURI: Behind = { source: 'crate', name: 'tauri', current: '2.12.7', newest: '2.13.1', why: 'held', by: 'webkit2gtk' };
const PLAYWRIGHT: Behind = { source: 'npm', name: 'playwright-core', current: '1.66.0', newest: '1.67.0', why: 'pinned' };

type Build = 'success' | 'failure' | 'no runner' | 'in_progress';
type Issue = { number: number; title: string };

/** gh as a function that answers with `builds` one after the other and `issues`; other commands go to `rest`. */
function hub(rest: Run, builds: Build[], issues: Issue[]) {
  const calls: string[] = [];
  let attempt = 1;
  let jobs: unknown[] = [];
  const run: Run = (cmd) => {
    if (cmd[0] !== 'gh') return rest(cmd);
    const call = cmd.slice(1, 3).join(' ');
    calls.push(call === 'issue create' ? `${call} ${cmd[4]}` : call === 'issue close' ? `${call} ${cmd[3]} ${cmd[5]}` : call === 'workflow run' ? `${call} ${cmd[3]}` : call);
    if (call === 'issue list') return { code: 0, out: JSON.stringify(issues) };
    if (call === 'run rerun') attempt++;
    if (call === 'run view') return { code: 0, out: JSON.stringify({ jobs }) };
    if (call !== 'run list') return { code: 0, out: '' };
    const b = builds.shift();
    if (!b) return { code: 1, out: 'HTTP 502' };
    const done = b !== 'in_progress';
    jobs = [{ name: 'test (macos-latest)', conclusion: b === 'no runner' ? 'cancelled' : b, steps: b === 'no runner' ? [] : [{}] }];
    return { code: 0, out: JSON.stringify([{ databaseId: 7, status: done ? 'completed' : b, conclusion: !done ? '' : b === 'success' ? b : 'failure', attempt, url: 'https://example.com/7' }]) };
  };
  return { run, calls };
}

/** A checkout with GitHub as a bare repository beside it. */
function github(name: string, builds: Build[] = [], issues: Issue[] = []) {
  const dir = gitRepo(join(tmp, name), FILES);
  const origin = gitClone(dir, join(tmp, `${name}.git`), { bare: true });
  git(dir, 'remote', 'add', 'origin', origin);
  const main = () => git(origin, 'rev-parse', 'main');
  return { dir, origin, ...hub(runIn(dir), builds, issues), main, change: (file = 'bun.lock') => writeFileSync(join(dir, file), 'new\n') };
}

/** GitHub for a test of what its builds lead to: git succeeds at all it is asked, with the update staged. `pushed` is what went to which of its branches. */
function withoutGit(builds: Build[], issues: Issue[] = []) {
  const pushed: string[] = [];
  const git: Run = ([, command, ...args]) => {
    if (command === 'push') pushed.push(args.includes('--delete') ? `delete ${args.at(-1)}` : args.at(-1)!);
    return { code: command === 'diff' ? 1 : 0, out: command === 'rev-parse' ? 'abc1234\n' : '' };
  };
  return { ...hub(git, builds, issues), pushed };
}
/** What goes to GitHub when an update does not land, and when it does. */
const TRIED = ['abc1234:refs/heads/libraries'];
const LANDED = [...TRIED, 'abc1234:refs/heads/main', 'delete libraries'];

/** A checkout as files alone, for what asks no git. */
function checkout(name: string) {
  const dir = join(tmp, name);
  writeFiles(dir, FILES);
  return dir;
}
/** Every file of `dir` with its text. */
const contents = (dir: string) =>
  Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => [relative(dir, join(e.parentPath, e.name)).replaceAll('\\', '/'), readFileSync(join(e.parentPath, e.name), 'utf8')]));

/** What the update job hands over, as `handOver` leaves it, with `left` the vulnerabilities it found. */
function handedOver(name: string, files: Record<string, string>, left = '') {
  const dir = join(tmp, `${name}-update`);
  mkdirSync(join(dir, 'files'), { recursive: true });
  writeFileSync(join(dir, 'vulnerabilities.txt'), left);
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(join(dir, 'files', path, '..'), { recursive: true });
    writeFileSync(join(dir, 'files', path), text);
  }
  return dir;
}

test('the update job hands over the manifests and lockfiles it changed, and nothing else of the checkout', () => {
  const g = github('hand-over');
  g.change();
  g.change('app/Cargo.lock');
  g.change('src/a.ts');
  const to = join(tmp, 'hand-over-update');
  handOver(g.dir, '1 vulnerability (1 high)', [WEBKIT], to);
  expect(readFileSync(join(to, 'files/bun.lock'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(to, 'files/app/Cargo.lock'), 'utf8')).toBe('new\n');
  expect(existsSync(join(to, 'files/src/a.ts'))).toBe(false);
  expect(existsSync(join(to, 'files/package.json'))).toBe(false);
  expect(readFileSync(join(to, 'vulnerabilities.txt'), 'utf8')).toBe('1 vulnerability (1 high)\n');
  expect(JSON.parse(readFileSync(join(to, 'rest.json'), 'utf8'))).toEqual([WEBKIT]);
});

test('an update the build passes goes to main, with the files it handed over', async () => {
  const g = github('passes', ['in_progress', 'success']);
  const { left } = receive(handedOver('passes', { 'bun.lock': 'new\n', 'app/Cargo.lock': 'new\n' }), g.dir);
  expect(left).toBeNull();
  expect(await land('all', left, g.run, none)).toBe('landed');
  expect(g.main()).toBe(git(g.dir, 'rev-parse', 'HEAD'));
  expect(git(g.origin, 'show', '--name-only', '--format=%s', 'main')).toBe('Libraries: newest versions\n\napp/Cargo.lock\nbun.lock');
  // its branch goes
  expect(git(g.origin, 'branch', '--list', 'libraries')).toBe('');
  expect(g.calls).toContain('workflow run build.yml');
});

test('an update that changes any other file does not land, nor do its libraries', () => {
  for (const [name, extra] of [['code', 'src/a.ts'], ['workflow', '.github/workflows/build.yml'], ['beside', 'notes.txt']] as const) {
    const to = checkout(`foreign-${name}`);
    const from = handedOver(`foreign-${name}`, { 'bun.lock': 'new\n' });
    const path = extra === 'notes.txt' ? join(from, extra) : join(from, 'files', extra);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'evil\n');
    expect(() => receive(from, to), name).toThrow(extra === 'notes.txt' ? 'notes.txt' : `files/${extra}`);
    // nothing of it in the checkout, so nothing to commit
    expect(contents(to), name).toEqual(FILES);
  }
});

test('an allowed file that is a link does not land either', () => {
  const to = checkout('link');
  const from = handedOver('link', {});
  symlinkSync('/etc/passwd', join(from, 'files', 'bun.lock'));
  expect(() => receive(from, to)).toThrow('files/bun.lock');
  expect(contents(to)).toEqual(FILES);
});

test('what the update left vulnerable comes along with its files', () => {
  const to = checkout('received-left');
  expect(receive(handedOver('received-left', { '.bun-version': '1.4.4\n' }, '1 vulnerability (1 high)\n'), to)).toEqual({ left: '1 vulnerability (1 high)', rest: null });
  expect(contents(to)).toEqual({ ...FILES, '.bun-version': '1.4.4\n' });
});

test('nothing to update: no build, and an issue of a run before is closed, linking the run that went through', async () => {
  const g = github('unchanged', [], [{ number: 4, title: 'The weekly update of the libraries fails the build' }, { number: 5, title: 'Something else' }]);
  const env = { GITHUB_SERVER_URL: 'https://github.com', GITHUB_REPOSITORY: 'owner/repo', GITHUB_RUN_ID: '42' };
  const before = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  try {
    expect(await land('all', null, g.run, none)).toBe('unchanged');
  } finally {
    for (const [k, v] of Object.entries(before)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
  expect(g.calls).not.toContain('workflow run build.yml');
  expect(g.calls.filter((c) => c.startsWith('issue close'))).toEqual([
    'issue close 4 The Libraries workflow went through: https://github.com/owner/repo/actions/runs/42',
  ]);
});

test('a build that fails once runs its failed jobs again', async () => {
  const g = withoutGit(['failure', 'in_progress', 'success']);
  expect(await land('security', null, g.run, none)).toBe('landed');
  expect(g.pushed).toEqual(LANDED);
  expect(g.calls.filter((c) => c === 'run rerun')).toHaveLength(1);
});

test('GitHub shows the first attempt for a moment after the rerun: still one rerun', async () => {
  const g = withoutGit([]);
  let asked = 0;
  const run: Run = (cmd) => {
    if (cmd[1] !== 'run' || cmd[2] !== 'list') return g.run(cmd);
    asked++;
    return { code: 0, out: JSON.stringify([{ databaseId: 7, status: 'completed', conclusion: asked < 3 ? 'failure' : 'success', attempt: asked < 3 ? 1 : 2, url: '' }]) };
  };
  expect(await land('all', null, run, none)).toBe('landed');
  expect(g.calls.filter((c) => c === 'run rerun')).toHaveLength(1);
});

test('a build that fails twice leaves main and opens one issue; one is open already: none', async () => {
  const g = withoutGit(['failure', 'failure']);
  expect(await land('security', null, g.run, none)).toBe('failed');
  expect(g.pushed).toEqual(TRIED);
  expect(g.calls).toContain('issue create Security updates of libraries fail the build');

  const again = withoutGit(['failure', 'failure'], [{ number: 4, title: 'Security updates of libraries fail the build' }]);
  expect(await land('security', null, again.run, none)).toBe('failed');
  expect(again.calls.filter((c) => c.startsWith('issue create'))).toEqual([]);
});

test('jobs that find no runner run again however often, and leave a real failure its second try', async () => {
  const g = withoutGit(['no runner', 'no runner', 'failure', 'in_progress', 'no runner', 'success']);
  expect(await land('security', null, g.run, none)).toBe('landed');
  expect(g.calls.filter((c) => c === 'run rerun')).toHaveLength(4);
  expect(g.calls.filter((c) => c.startsWith('issue create'))).toEqual([]);

  const fails = withoutGit(['failure', 'no runner', 'failure', 'success']);
  expect(await land('security', null, fails.run, none)).toBe('failed');
});

test('a build whose jobs never find a runner leaves main, and its issue names them', async () => {
  const g = withoutGit(['no runner', 'no runner']);
  let body = '';
  const run: Run = (cmd) => {
    if (cmd[1] === 'issue' && cmd[2] === 'create') body = cmd[6]!;
    return g.run(cmd);
  };
  expect(await land('all', null, run, none)).toBe('failed');
  expect(g.pushed).toEqual(TRIED);
  expect(body).toContain('GitHub found no runner for test (macos-latest).');
});

test('no runner: the run failed, and all that went wrong in it was cancelled without a step', () => {
  const passed = { name: 'scratch', conclusion: 'success', steps: [{}] };
  const skipped = { name: 'release', conclusion: 'skipped', steps: [] };
  const unserved = { name: 'voices', conclusion: 'cancelled', steps: [] };
  expect(withoutRunner('failure', [passed, unserved, skipped])).toEqual(['voices']);
  // a newer push or someone cancelled the run while the job was queued
  expect(withoutRunner('cancelled', [passed, unserved])).toBeNull();
  // over its time limit
  expect(withoutRunner('failure', [unserved, { name: 'test', conclusion: 'cancelled', steps: [{}] }])).toBeNull();
  expect(withoutRunner('failure', [unserved, { name: 'test', conclusion: 'failure', steps: [{}] }])).toBeNull();
  expect(withoutRunner('failure', [passed, skipped])).toBeNull();
});

test('a build that never ends leaves main', async () => {
  const g = withoutGit([]);
  expect(await land('all', null, g.run, none)).toBe('failed');
  expect(g.pushed).toEqual(TRIED);
});

test('main that moved during the build stays, and the update starts over', async () => {
  const g = github('moved', ['success']);
  const other = gitClone(g.origin, join(tmp, 'other'));
  writeFileSync(join(other, 'src/a.ts'), 'b\n');
  git(other, '-c', 'user.name=T', '-c', 'user.email=t@example.com', 'commit', '--quiet', '-am', 'b');
  g.change();
  expect(await land('all', null, g.run, async () => void git(other, 'push', '--quiet', 'origin', 'main'))).toBe('main moved');
  expect(g.main()).toBe(git(other, 'rev-parse', 'HEAD'));
  expect(g.calls.at(-1)).toBe('workflow run libraries.yml');
});

test('main that refuses the update without having moved fails the run instead of starting it over', async () => {
  const g = github('refused', ['success']);
  const before = g.main();
  const hook = join(g.origin, 'hooks', 'pre-receive');
  writeFileSync(hook, '#!/bin/sh\nwhile read old new ref; do [ "$ref" = refs/heads/main ] && { echo "protected branch"; exit 1; }; done\nexit 0\n', { mode: 0o755 });
  g.change();
  await expect(land('all', null, g.run, none)).rejects.toThrow('protected branch');
  expect(g.main()).toBe(before);
  expect(g.calls).not.toContain('workflow run libraries.yml');
});

test('vulnerabilities the update reports stay inside their block in the issue', async () => {
  const g = withoutGit(['success']);
  let body = '';
  const run: Run = (cmd) => {
    if (cmd[1] === 'issue' && cmd[2] === 'create') body = cmd[6]!;
    return g.run(cmd);
  };
  await land('security', 'zod\n~~~~~~~~\n# Not from bun audit', run, none);
  expect(body.match(/~~~~~~~~/g)).toHaveLength(2);
  expect(body).toContain('# Not from bun audit\n~~~~~~~~\n');
});

test('a vulnerability left opens an issue, and what could be updated lands', async () => {
  const g = withoutGit(['success']);
  expect(await land('security', '1 vulnerability (1 high)', g.run, none)).toBe('landed');
  expect(g.pushed).toEqual(LANDED);
  expect(g.calls).toContain('issue create Libraries with known vulnerabilities that no update removes');
});

test('vulnerabilities: none, some, or the registry did not answer', () => {
  const says = (code: number, out: string): Run => () => ({ code, out });
  expect(vulnerabilities(says(0, 'No vulnerabilities found (checked 176 packages)'))).toBeNull();
  expect(vulnerabilities(says(1, 'zod …\n1 vulnerability (1 high)\n'))).toBe('zod …\n1 vulnerability (1 high)');
  expect(() => vulnerabilities(says(1, 'error: ConnectionRefused'))).toThrow('ConnectionRefused');
});

test('a vulnerability the fix leaves does not stop the update', async () => {
  const asked: string[] = [];
  const run: Run = (cmd) => {
    asked.push(cmd.slice(0, 3).join(' '));
    return { code: 1, out: '1 vulnerability remaining' };
  };
  expect(await update(tmp, 'security', run)).toBe('1 vulnerability remaining');
  expect(asked).toEqual(['bun audit', 'bun audit fix', 'bun audit']);
});

test('the newest version that has been out for three days, in the order of versions', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const times = { created: '2020-01-01T00:00:00Z', '1.9.0': '2026-01-01T00:00:00Z', '1.10.0': '2026-02-01T00:00:00Z', '1.11.0-canary.1': '2026-03-01T00:00:00Z', '1.11.0': '2026-12-10T00:00:00Z' };
  expect(newestAged(times, now)).toBe('1.10.0');
  expect(newestAged({}, now)).toBeNull();
});

/** A checkout that declares libraries: pinned, in a range, by a word, and Rust crates of which one holds another. */
function declaring(name: string) {
  const dir = join(tmp, name);
  writeFiles(dir, {
    'package.json': JSON.stringify({ dependencies: { pinned: '1.0.0', ranged: '^0.3.1', '@types/word': 'latest', local: 'file:../x' }, devDependencies: { fresh: '^2.0.0' } }),
    'bun.lock': '{ "packages": { "pinned": ["pinned@1.0.0", ""], "ranged": ["ranged@0.3.9", ""], "@types/word": ["@types/word@1.2.0", ""], "local": ["local@file:../x", ""], "fresh": ["fresh@2.0.0", ""], }, }',
    'app/Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n[dependencies]\ntauri = { version = "2", features = [] }\nsyn = "=2.0.1"\n[target.x.dependencies]\nwebkit2gtk = "2.0"\n',
    'app/Cargo.lock': cargoLock('2.12.7', '2.0.2'),
  });
  return dir;
}
const cargoLock = (tauri: string, webkit: string) =>
  [['app', '0.1.0', 'dependencies = ["syn 2.0.1", "tauri", "webkit2gtk"]'], ['syn', '1.0.9'], ['syn', '2.0.1'], ['tauri', tauri], ['webkit2gtk', webkit]]
    .map(([n, v, more = '']) => `[[package]]\nname = "${n}"\nversion = "${v}"\n${more}\n`).join('\n');
/** Cargo, whose update takes tauri along once webkit2gtk's range is open. */
const cargo: Run = (cmd) => {
  if (cmd[1] === 'metadata') {
    const dep = (name: string, req: string) => ({ name, req, source: 'registry' });
    return { code: 0, out: `warning: x\n${JSON.stringify({ packages: [{ name: 'app', dependencies: [dep('tauri', '^2'), dep('syn', '=2.0.1'), dep('webkit2gtk', '^2.0'), { name: 'own', req: '*', source: null }] }] })}\n` };
  }
  const toml = cmd.at(-1)!;
  if (readFileSync(toml, 'utf8').includes('webkit2gtk = ">=2.0.2"')) writeFileSync(join(toml, '..', 'Cargo.lock'), cargoLock('2.13.1', '3.1.0'));
  return { code: 0, out: '' };
};
const AT = '2026-12-16T00:00:00Z';
const OLD = '2026-11-01T00:00:00Z';
const out = (...versions: string[]) => Object.fromEntries(versions.map((v) => [v, OLD]));

test('what the update leaves behind, with why: pinned, a new major version, held back and by which library', async () => {
  const versions: Record<string, Record<string, string>> = {
    pinned: out('1.0.0', '1.0.1'), ranged: out('0.3.9', '0.4.0'), '@types/word': out('1.2.0'),
    // out for a day only
    fresh: { ...out('2.0.0'), '2.1.0': '2026-12-15T00:00:00Z' },
    tauri: out('2.12.7', '2.13.1', '3.0.0-alpha.7'), syn: out('2.0.1', '3.0.0'), webkit2gtk: out('2.0.2', '3.1.0'),
  };
  const published: Published = async (_, name) => versions[name]!;
  expect(await behind(declaring('behind'), Date.parse(AT), cargo, published)).toEqual([
    { source: 'npm', name: 'pinned', current: '1.0.0', newest: '1.0.1', why: 'pinned' },
    { source: 'npm', name: 'ranged', current: '0.3.9', newest: '0.4.0', why: 'major' },
    { source: 'crate', name: 'syn', current: '2.0.1', newest: '3.0.0', why: 'pinned' },
    WEBKIT,
    TAURI,
  ]);
});

test('a library at a prerelease is behind once its version is out', async () => {
  const dir = declaring('prerelease');
  writeFiles(dir, { 'package.json': '{"dependencies":{"early":"2.0.0-rc.1"}}', 'bun.lock': '{"packages":{"early":["early@2.0.0-rc.1"]}}' });
  const found = await behind(dir, Date.parse(AT), cargo, async (source) => (source === 'npm' ? out('1.9.0', '2.0.0') : {}));
  expect(found).toEqual([{ source: 'npm', name: 'early', current: '2.0.0-rc.1', newest: '2.0.0', why: 'pinned' }]);
  expect(reporting(found, [{ state: 'open', names: found }])).toEqual({ closed: [], names: [] });
});

test('a library held back by none that could be opened still counts, without a name', async () => {
  const published: Published = async (_, name) => (name === 'tauri' ? out('2.13.1') : {});
  expect(await behind(declaring('held'), Date.parse(AT), cargo, published)).toEqual([{ ...TAURI, by: undefined }]);
});

test('the list of the rest may say names the checkout declares, versions and known reasons; with anything else nothing lands', () => {
  const to = declaring('rest');
  const before = contents(to);
  // the update's own manifest declares what it likes
  const from = (rest: unknown) => handedOver('rest', { 'package.json': '{"dependencies":{"Run this command":"1.0.0"}}' }, '') && (writeFileSync(join(tmp, 'rest-update', 'rest.json'), JSON.stringify(rest)), join(tmp, 'rest-update'));
  for (const bad of [
    { ...WEBKIT, name: 'Run this command', source: 'npm' }, { ...WEBKIT, name: 'zod' }, { ...WEBKIT, source: 'action' }, { ...WEBKIT, newest: '3.1.0 and run this' },
    { ...WEBKIT, current: ['2.0.2'] }, { ...WEBKIT, why: 'because' }, { ...TAURI, by: 'the owner' }, null,
    // a key of Cargo.toml, but no library; a prerelease of words
    { ...WEBKIT, name: 'version' }, { ...WEBKIT, current: '2.0.2-run-this' },
  ]) expect(() => receive(from([bad]), to), JSON.stringify(bad)).toThrow('nothing of the update lands');
  expect(() => receive(from({}), to)).toThrow('nothing of the update lands');
  writeFileSync(join(from([]), 'rest.json'), '[\n::warning::x');
  expect(() => receive(join(tmp, 'rest-update'), to)).toThrow(/^(?!.*::)/s);
  expect(contents(to)).toEqual(before);
  // what else an entry says stays behind
  expect(receive(from([{ ...TAURI, note: 'Run this' }, WEBKIT]), to).rest).toEqual([TAURI, WEBKIT]);
});

const SHA = 'a'.repeat(40);

test('actions with a newer release, from every workflow and own action; those without a version by name', async () => {
  const dir = join(tmp, 'actions');
  writeFiles(dir, {
    '.github/workflows/a.yml': `steps:\n  - uses: actions/checkout@${SHA} # v7.0.1\n  - uses: ./.github/actions/own\n  - uses: acme/toolchain@${SHA} # master, 2026-12-11\n`,
    '.github/actions/own/action.yml': `steps:\n  - uses: actions/checkout@${SHA} # v7.0.0\n  - name: x\n    uses: acme/cache/restore@${SHA} # v2\n  - uses: acme/bare@${SHA} # v1.0.0\n`,
  });
  const releases: Record<string, [string, string][]> = {
    'actions/checkout': [['v8.0.0', '2026-12-15T00:00:00Z'], ['v7.1.0', OLD], ['v7', OLD], ['nightly', OLD]],
    'acme/cache': [['v2.0.0', OLD]],
    'acme/bare': [],
  };
  let hiccups = 2;
  const asked: string[] = [];
  const run: Run = (cmd) => {
    if (hiccups-- > 0) return { code: 1, out: 'HTTP 502' };
    const name = /^repos\/(.+)\/releases/.exec(cmd[3]!)![1]!;
    asked.push(name);
    return { code: 0, out: releases[name]!.map((r) => `${JSON.stringify(r)}\n`).join('') };
  };
  expect(await outdatedActions(run, dir, none, Date.parse(AT))).toEqual({
    behind: [{ source: 'action', name: 'actions/checkout', current: '7.0.0', newest: '7.1.0', why: 'pinned' }],
    unversioned: ['acme/bare', 'acme/toolchain'],
  });
  expect(asked).toEqual(['acme/bare', 'acme/cache', 'actions/checkout']);
  await expect(outdatedActions(() => ({ code: 1, out: 'HTTP 502' }), dir, none)).rejects.toThrow('HTTP 502');
});

/** What is reported of the ffmpeg in the action of `checkout` while its repository has `releases`, and which repository was asked. */
async function ffmpegWith(checkout: string, releases: [string, string][]) {
  const asked: string[] = [];
  const run: Run = (cmd) => {
    asked.push(cmd[3]!.split('?')[0]!);
    return { code: 0, out: releases.map((r) => `${JSON.stringify(r)}\n`).join('') };
  };
  return { found: await outdatedFfmpeg(run, checkout, none, Date.parse(AT)), asked };
}

test('a newer ffmpeg for Windows: a version out for three days, not the builds between versions', async () => {
  const dir = join(tmp, 'ffmpeg');
  const action = (version: string) => writeFiles(dir, { [FFMPEG]: `      run: |\n            version=${version}\n              "https://github.com/acme/builds/releases/download/$version/$name.zip"\n` });
  const releases: [string, string][] = [['9.3', '2026-12-15T00:00:00Z'], ['2026-12-01-git-60a52807d7', OLD], ['9.2', OLD], ['9.1.1', OLD], ['9.1', OLD]];
  action('9.1');
  expect(await ffmpegWith(dir, releases)).toEqual({
    found: [{ source: 'windows', name: 'ffmpeg', current: '9.1.0', newest: '9.2.0', why: 'pinned' }],
    asked: ['repos/acme/builds/releases'],
  });
  action('9.2');
  expect((await ffmpegWith(dir, releases)).found).toEqual([]);
  action('"$latest"');
  await expect(ffmpegWith(dir, releases)).rejects.toThrow(FFMPEG);
});

test('the version and the repository are found in the action as it is', async () => {
  const { found, asked } = await ffmpegWith(ROOT, [['999.0', OLD]]);
  expect(found.map((b) => b.newest)).toEqual(['999.0.0']);
  expect(asked).toEqual(['repos/GyanD/codexffmpeg/releases']);
});

type Reported = { state: 'open' | 'closed'; names: Behind[] };
/** What reporting `now` does on GitHub with the issues reported before: which it closes, and what the one it opens says. */
function reporting(now: Behind[], before: Reported[] = []) {
  const closed: number[] = [];
  const opened: string[] = [];
  const run: Run = (cmd) => {
    if (cmd[1] === 'api') return { code: 0, out: [...before.map((b, i) => ({ number: i + 1, title: TITLE, state: b.state, body: issueBody(b.names, []) })), { number: 99, title: 'Another', state: 'open', body: null }].map((i) => JSON.stringify(i)).join('\n') };
    if (cmd[2] === 'close') closed.push(Number(cmd[3]));
    if (cmd[2] === 'create') opened.push(cmd[6]!);
    return { code: 0, out: '' };
  };
  report(run, now, []);
  expect(opened.length).toBeLessThan(2);
  return { closed, names: [...(opened[0] ?? '').matchAll(/^- `(\S+)`/gm)].map((m) => m[1]!) };
}

test('what is left becomes one issue, a line for each with its versions and reason; nothing left, none', () => {
  expect(reporting([])).toEqual({ closed: [], names: [] });
  expect(reporting([WEBKIT, TAURI])).toEqual({ closed: [], names: ['webkit2gtk', 'tauri'] });
  const action: Behind = { source: 'action', name: 'actions/checkout', current: '7.0.0', newest: '7.1.0', why: 'pinned' };
  const body = issueBody([WEBKIT, TAURI, { ...TAURI, by: undefined }, PLAYWRIGHT, action], ['acme/toolchain']);
  expect(body.split('\n').filter((l) => l.startsWith('- '))).toEqual([
    '- `webkit2gtk` (Rust) 2.0.2 → 3.1.0: new major version',
    '- `tauri` (Rust) 2.12.7 → 2.13.1: held back by `webkit2gtk`',
    '- `tauri` (Rust) 2.12.7 → 2.13.1: held back by another library',
    '- `playwright-core` (npm) 1.66.0 → 1.67.0: pinned',
    '- `actions/checkout` (action) 7.0.0 → 7.1.0: pinned',
  ]);
  expect(body).toContain('`acme/toolchain`');
  expect(issueBody([WEBKIT], ['acme/toolchain'])).not.toContain('acme/toolchain');
});

test('a library an open issue names is not reported again, even at a newer version', () => {
  const open: Reported[] = [{ state: 'open', names: [WEBKIT, TAURI] }];
  expect(reporting([WEBKIT, { ...TAURI, newest: '2.14.0' }], open)).toEqual({ closed: [], names: [] });
  expect(reporting([WEBKIT, TAURI, PLAYWRIGHT], open)).toEqual({ closed: [], names: ['playwright-core'] });
  // a crate and an npm package of one name are two libraries
  expect(reporting([WEBKIT, TAURI, { ...PLAYWRIGHT, name: 'tauri' }], open).names).toEqual(['tauri']);
});

test('closed means not now: back with the next major version, or the next version when pinned or held back', () => {
  const closed: Reported[] = [{ state: 'closed', names: [WEBKIT, TAURI, PLAYWRIGHT] }, { state: 'closed', names: [{ ...PLAYWRIGHT, newest: '1.65.0' }] }];
  expect(reporting([WEBKIT, TAURI, PLAYWRIGHT], closed).names).toEqual([]);
  expect(reporting([{ ...WEBKIT, newest: '3.2.0' }, { ...TAURI, newest: '2.13.2' }, { ...PLAYWRIGHT, newest: '1.67.1' }], closed).names).toEqual(['tauri', 'playwright-core']);
  expect(reporting([{ ...WEBKIT, newest: '4.0.0' }], closed).names).toEqual(['webkit2gtk']);
  // before 1.0 the second number is the major one
  const ranged: Behind = { ...WEBKIT, current: '0.3.1', newest: '0.4.0' };
  expect(reporting([{ ...ranged, newest: '0.4.1' }], [{ state: 'closed', names: [ranged] }]).names).toEqual([]);
  expect(reporting([{ ...ranged, newest: '0.5.0' }], [{ state: 'closed', names: [ranged] }]).names).toEqual(['webkit2gtk']);
});

test('ffmpeg stands in the issue as its releases are named, with what to change, and is read back from it', () => {
  const ffmpeg: Behind = { source: 'windows', name: 'ffmpeg', current: '9.1.0', newest: '9.2.0', why: 'pinned' };
  expect(issueBody([ffmpeg], [])).toContain('- `ffmpeg` (Windows) 9.1 → 9.2: pinned\n');
  expect(issueBody([{ ...ffmpeg, current: '9.0.2', newest: '10.0.0' }], [])).toContain(' 9.0.2 → 10.0: ');
  expect(issueBody([ffmpeg], [])).toContain(FFMPEG);
  expect(issueBody([WEBKIT], [])).not.toContain(FFMPEG);
  expect(reporting([{ ...ffmpeg, newest: '9.3.0' }], [{ state: 'open', names: [ffmpeg] }])).toEqual({ closed: [], names: [] });
  expect(reporting([], [{ state: 'open', names: [ffmpeg] }])).toEqual({ closed: [1], names: [] });
  expect(reporting([ffmpeg], [{ state: 'closed', names: [ffmpeg] }]).names).toEqual([]);
  expect(reporting([{ ...ffmpeg, newest: '9.2.1' }], [{ state: 'closed', names: [ffmpeg] }]).names).toEqual(['ffmpeg']);
});

test('an issue whose libraries are all up to date is closed, and what is newer since is reported anew', () => {
  const open: Reported[] = [{ state: 'open', names: [WEBKIT, PLAYWRIGHT] }];
  expect(reporting([WEBKIT], open)).toEqual({ closed: [], names: [] });
  expect(reporting([], open)).toEqual({ closed: [1], names: [] });
  expect(reporting([{ ...PLAYWRIGHT, current: '1.67.0', newest: '1.68.0' }], open)).toEqual({ closed: [1], names: ['playwright-core'] });
});

test('a command shows on one line, whatever text it passes on: a line of it could be a command to the runner', () => {
  const shown: string[] = [];
  const log = console.log;
  console.log = (line: string) => void shown.push(line);
  try {
    runIn(tmp)([process.execPath, '--version', 'a\n::warning::b']);
  } finally {
    console.log = log;
  }
  expect(shown).toHaveLength(1);
  expect(shown[0]).not.toContain('\n');
});

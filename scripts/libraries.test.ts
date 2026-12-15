import { afterAll, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitRepo } from '../src/server/testing';
import { git } from './common';
import { handOver, newestAged, type Run, runIn, update, vulnerabilities } from './libraries';
import { land, receive, withoutRunner } from './libraries-land';

const tmp = mkdtempSync(join(tmpdir(), 'obeya-libraries-'));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

const FILES = { 'package.json': '{}\n', 'bun.lock': 'old\n', '.bun-version': '1.4.3\n', 'app/Cargo.toml': 'old\n', 'app/Cargo.lock': 'old\n', 'src/a.ts': 'a\n' };
const none = async () => {};

/** A checkout with GitHub as a bare repository beside it; gh answers with `builds` one after the other and `issues`. */
function github(name: string, builds: ('success' | 'failure' | 'no runner' | 'in_progress')[] = [], issues: { number: number; title: string }[] = []) {
  const dir = gitRepo(join(tmp, name), FILES);
  const origin = join(tmp, `${name}.git`);
  mkdirSync(origin);
  git(origin, 'init', '--quiet', '--bare', '-b', 'main');
  git(dir, 'remote', 'add', 'origin', origin);
  git(dir, 'push', '--quiet', 'origin', 'main');
  const calls: string[] = [];
  let attempt = 1;
  let jobs: unknown[] = [];
  const real = runIn(dir);
  const run: Run = (cmd) => {
    if (cmd[0] !== 'gh') return real(cmd);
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
  const main = () => git(origin, 'rev-parse', 'main');
  return { dir, origin, run, calls, main, change: (file = 'bun.lock') => writeFileSync(join(dir, file), 'new\n') };
}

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
  handOver(g.dir, '1 vulnerability (1 high)', to);
  expect(readFileSync(join(to, 'files/bun.lock'), 'utf8')).toBe('new\n');
  expect(readFileSync(join(to, 'files/app/Cargo.lock'), 'utf8')).toBe('new\n');
  expect(existsSync(join(to, 'files/src/a.ts'))).toBe(false);
  expect(existsSync(join(to, 'files/package.json'))).toBe(false);
  expect(readFileSync(join(to, 'vulnerabilities.txt'), 'utf8')).toBe('1 vulnerability (1 high)\n');
});

test('an update the build passes goes to main, with the files it handed over', async () => {
  const g = github('passes', ['in_progress', 'success']);
  const left = receive(handedOver('passes', { 'bun.lock': 'new\n', 'app/Cargo.lock': 'new\n' }), g.dir);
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
    const g = github(`foreign-${name}`);
    const before = g.main();
    const from = handedOver(`foreign-${name}`, { 'bun.lock': 'new\n' });
    const path = extra === 'notes.txt' ? join(from, extra) : join(from, 'files', extra);
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, 'evil\n');
    expect(() => receive(from, g.dir), name).toThrow(extra === 'notes.txt' ? 'notes.txt' : `files/${extra}`);
    // nothing of it in the checkout, so nothing to commit
    expect(git(g.dir, 'status', '--porcelain'), name).toBe('');
    expect(g.main(), name).toBe(before);
  }
});

test('an allowed file that is a link does not land either', () => {
  const g = github('link');
  const from = handedOver('link', {});
  symlinkSync('/etc/passwd', join(from, 'files', 'bun.lock'));
  expect(() => receive(from, g.dir)).toThrow('files/bun.lock');
  expect(git(g.dir, 'status', '--porcelain')).toBe('');
});

test('what the update left vulnerable comes along with its files', () => {
  const g = github('received-left');
  expect(receive(handedOver('received-left', { '.bun-version': '1.4.4\n' }, '1 vulnerability (1 high)\n'), g.dir)).toBe('1 vulnerability (1 high)');
  expect(readFileSync(join(g.dir, '.bun-version'), 'utf8')).toBe('1.4.4\n');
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
  const g = github('flaky', ['failure', 'in_progress', 'success']);
  g.change();
  expect(await land('security', null, g.run, none)).toBe('landed');
  expect(g.calls.filter((c) => c === 'run rerun')).toHaveLength(1);
});

test('GitHub shows the first attempt for a moment after the rerun: still one rerun', async () => {
  const g = github('late', ['failure']);
  g.change();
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
  const g = github('fails', ['failure', 'failure']);
  const before = g.main();
  g.change();
  expect(await land('security', null, g.run, none)).toBe('failed');
  expect(g.main()).toBe(before);
  expect(g.calls).toContain('issue create Security updates of libraries fail the build');

  const again = github('fails-again', ['failure', 'failure'], [{ number: 4, title: 'Security updates of libraries fail the build' }]);
  again.change();
  expect(await land('security', null, again.run, none)).toBe('failed');
  expect(again.calls.filter((c) => c.startsWith('issue create'))).toEqual([]);
});

test('jobs that find no runner run again however often, and leave a real failure its second try', async () => {
  const g = github('no-runner', ['no runner', 'no runner', 'failure', 'in_progress', 'no runner', 'success']);
  g.change();
  expect(await land('security', null, g.run, none)).toBe('landed');
  expect(g.calls.filter((c) => c === 'run rerun')).toHaveLength(4);
  expect(g.calls.filter((c) => c.startsWith('issue create'))).toEqual([]);

  const fails = github('no-runner-fails', ['failure', 'no runner', 'failure', 'success']);
  fails.change();
  expect(await land('security', null, fails.run, none)).toBe('failed');
});

test('a build whose jobs never find a runner leaves main, and its issue names them', async () => {
  const g = github('never-a-runner', ['no runner', 'no runner']);
  const before = g.main();
  g.change();
  let body = '';
  const run: Run = (cmd) => {
    if (cmd[1] === 'issue' && cmd[2] === 'create') body = cmd[6]!;
    return g.run(cmd);
  };
  expect(await land('all', null, run, none)).toBe('failed');
  expect(g.main()).toBe(before);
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
  const g = github('endless');
  const before = g.main();
  g.change();
  expect(await land('all', null, g.run, none)).toBe('failed');
  expect(g.main()).toBe(before);
});

test('main that moved during the build stays, and the update starts over', async () => {
  const g = github('moved', ['success']);
  const other = join(tmp, 'other');
  git(tmp, 'clone', '--quiet', g.origin, other);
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
  const g = github('fenced', []);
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
  const g = github('left', ['success']);
  g.change();
  expect(await land('security', '1 vulnerability (1 high)', g.run, none)).toBe('landed');
  expect(g.calls).toContain('issue create Libraries with known vulnerabilities that no update removes');
});

test('vulnerabilities: none, some, or the registry did not answer', () => {
  const says = (code: number, out: string): Run => () => ({ code, out });
  expect(vulnerabilities(says(0, 'No vulnerabilities found (checked 176 packages)'))).toBeNull();
  expect(vulnerabilities(says(1, 'zod …\n1 vulnerability (1 high)\n'))).toBe('zod …\n1 vulnerability (1 high)');
  expect(() => vulnerabilities(says(1, 'error: ConnectionRefused'))).toThrow('ConnectionRefused');
});

test('a vulnerability the fix leaves does not stop the update', async () => {
  const g = github('some-left');
  const run: Run = (cmd) => {
    if (cmd.includes('fix')) g.change();
    return { code: 1, out: '1 vulnerability remaining' };
  };
  expect(await update(g.dir, 'security', run)).toBe('1 vulnerability remaining');
});

test('the newest version that has been out for three days, in the order of versions', () => {
  const now = Date.parse('2026-12-11T00:00:00Z');
  const times = { created: '2020-01-01T00:00:00Z', '1.9.0': '2026-01-01T00:00:00Z', '1.10.0': '2026-02-01T00:00:00Z', '1.11.0-canary.1': '2026-03-01T00:00:00Z', '1.11.0': '2026-12-10T00:00:00Z' };
  expect(newestAged(times, now)).toBe('1.10.0');
  expect(newestAged({}, now)).toBeNull();
});

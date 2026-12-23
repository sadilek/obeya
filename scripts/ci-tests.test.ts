import { afterAll, beforeEach, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { bunProgram, gitClone, gitRepo, until } from '../src/server/testing';
import { ATTEMPTS, ciTests, type Options, PREFIX, resultIn, sinceMain } from './ci-tests';
import { git, ROOT } from './common';
import { PASSED as ROUNDS_PASSED } from './test-rounds';
import { HEADING } from './test-times';

// Real repositories (GitHub is a bare one beside the checkout) and a fake gh, which shows GitHub's
// runs and plays the states of a run one after the other, as the test sets them in `plan`.
const dir = mkdtempSync(join(tmpdir(), 'ci-tests-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const bin = join(dir, 'bin');
mkdirSync(bin);
const at = (name: string) => JSON.stringify(join(dir, name));
bunProgram(bin, 'gh', `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const read = (file: string) => JSON.parse(readFileSync(file, 'utf8'));
appendFileSync(${at('calls')}, JSON.stringify({ args, token: process.env.GH_TOKEN }) + '\\n');
const opt = (name: string) => args[args.indexOf(name) + 1]!;
const refs = (under: string) => Bun.spawnSync(['git', '-C', ${at('github.git')}, 'for-each-ref', '--format=%(objectname) %(refname)', under]).stdout.toString().trim().split('\\n').filter(Boolean).map((l) => l.split(' '));
const plan = read(${at('plan')});
const [what, how] = args;
if (what === 'auth') console.log('token-of-' + opt('--user'));
else if (what === 'api') console.log(JSON.stringify(refs('refs/heads/ci-tests').map(([, ref]) => ({ ref }))));
else if (what === 'workflow') {
  if (plan.refuses) { console.error(plan.refuses); process.exit(1); }
  const branch = opt('--ref');
  const [sha] = refs('refs/heads/' + branch)[0] ?? [];
  if (!sha) { console.error('no branch ' + branch); process.exit(1); }
  const runs = read(${at('runs')});
  // ours is neither the first nor the last
  runs.splice(1, 0, { databaseId: 7, headBranch: branch, headSha: sha, status: 'queued', updatedAt: new Date().toISOString(), url: 'https://github.test/runs/7' });
  writeFileSync(${at('runs')}, JSON.stringify(runs));
}
else if (how === 'list') console.log(readFileSync(${at('runs')}, 'utf8'));
else if (how === 'view' && args.includes('--log')) console.log(plan.logs[opt('--job')]);
else if (how === 'view') {
  if (args[2] !== '7') process.exit(1);
  const state = plan.states.length > 1 ? plan.states.shift() : plan.states[0];
  writeFileSync(${at('plan')}, JSON.stringify(plan));
  if (!state) { console.error('HTTP 502'); process.exit(1); }
  console.log(JSON.stringify(state));
}
`);
const PATH = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH')!;
const env = { ...process.env, [PATH]: `${bin}${delimiter}${process.env[PATH]}`, GH_TOKEN: 'the-token' };

const SYSTEMS = ['ubuntu-latest', 'windows-latest', 'macos-latest'];
/** A run in which the systems ended as `conclusions` say; '' for one still going, 'none' for one without a runner. */
const state = (conclusions: string[], attempt = 1) => ({
  attempt,
  status: conclusions.includes('') ? 'in_progress' : 'completed',
  conclusion: conclusions.includes('') ? '' : conclusions.every((c) => c === 'success') ? 'success' : 'failure',
  jobs: conclusions.map((c, i) => ({
    databaseId: 70 + i, name: `test (${SYSTEMS[i]})`, status: c ? 'completed' : 'in_progress', conclusion: c === 'none' ? 'cancelled' : c, steps: c === 'none' ? [] : [{}],
    startedAt: '2026-12-16T10:00:00Z', completedAt: c ? '2026-12-16T10:01:05Z' : '0001-01-01T00:00:00Z',
  })),
});
const logOf = (name: string, text: string) =>
  text.split('\n').map((l, i) => `test (${name})\tTests\t${i ? '' : '﻿'}2026-12-16T10:00:0${i % 10}.1234567Z ${l}`).join('\n');
const PASSED = 'Ran 12 tests across 2 files. [3.20s]';
const FAILED = `1 test file failed:

a.test.ts: fails on its own too
  (fail) works`;
const ended = (result: string) => `##[group]a.test.ts:\n(fail) works\n##[endgroup]\n${result}\nerror: script "test" exited with code 1\n##[error]Process completed with exit code 1.\nPost job cleanup.`;

let n = 0;
let root: string;
const said: string[] = [];
const others = [1, 2].map((databaseId) => ({ databaseId, headBranch: `${PREFIX}other-${databaseId}`, headSha: 'f'.repeat(40), status: 'completed', updatedAt: new Date().toISOString(), url: `https://github.test/runs/${databaseId}` }));
const write = (name: string, what: unknown) => writeFileSync(join(dir, name), JSON.stringify(what));
const plan = (states: unknown[], logs: Record<number, string> = {}, more = {}) =>
  write('plan', { states, logs: { 70: logOf(SYSTEMS[0]!, PASSED), 71: logOf(SYSTEMS[1]!, PASSED), 72: logOf(SYSTEMS[2]!, PASSED), ...logs }, ...more });
/** The calls of gh so far. One still being written, whose line has no end yet, counts only once it is complete. */
const calls = () => (existsSync(join(dir, 'calls')) ? readFileSync(join(dir, 'calls'), 'utf8').split('\n').slice(0, -1).map((l) => JSON.parse(l) as { args: string[]; token: string }) : []);
const called = (...start: string[]) => calls().filter(({ args }) => start.every((a, i) => args[i] === a)).map(({ args }) => args);
const branches = () => git(join(dir, 'github.git'), 'for-each-ref', '--format=%(refname:short)')!.split('\n');
const commit = (files: Record<string, string>) => {
  for (const [file, text] of Object.entries(files)) writeFileSync(join(root, file), text);
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'more');
  return git(root, 'rev-parse', 'HEAD')!;
};

beforeEach(() => {
  for (const name of ['calls', 'github.git']) rmSync(join(dir, name), { recursive: true, force: true });
  const source = gitRepo(join(dir, `source-${++n}`), { 'a.test.ts': '1\n', 'b.test.ts': '1\n' });
  gitClone(source, join(dir, 'github.git'), { bare: true });
  root = gitClone(join(dir, 'github.git'), join(dir, `repo-${n}`));
  git(root, 'config', 'user.name', 'T');
  git(root, 'config', 'user.email', 't@example.com');
  said.length = 0;
  write('runs', others);
});

const run = (more: Partial<Options> = {}) =>
  ciTests({ root, env, files: [], signal: new AbortController().signal, log: (t) => said.push(t), pause: async () => {}, ...more });

test('pushes HEAD to a branch of its own, waits for its run among others, and deletes the branch', async () => {
  plan([state(['', '', '']), state(['success', '', '']), state(['success', 'success', 'success'])]);
  const head = commit({ 'a.test.ts': '2\n' });
  expect(await run()).toBe(true);
  const [started] = called('workflow', 'run');
  const branch = started![4]!;
  expect(branch).toMatch(new RegExp(`^${PREFIX}${head.slice(0, 8)}-[0-9a-f]{8}$`));
  // the whole suite: no inputs
  expect(started).toEqual(['workflow', 'run', 'tests.yml', '--ref', branch]);
  expect(called('run', 'view').map((a) => a[2])).toEqual(['7', '7', '7', '--job', '--job', '--job']);
  expect(calls().every((c) => c.token === 'the-token')).toBe(true);
  expect(branches()).toEqual(['main']);
  expect(git(root, 'for-each-ref', '--format=%(refname)', `refs/remotes/origin/${PREFIX}`)).toBe('');
  expect(called('run', 'cancel')).toEqual([]);
  // each system as it ends, then the results
  expect(said.filter((s) => s === 'ubuntu-latest: passed after 1 min 5 s')).toHaveLength(1);
  expect(said.slice(-4)).toEqual([...SYSTEMS.map((s) => `\n== ${s}: passed after 1 min 5 s\n\n${PASSED}`), '\nhttps://github.test/runs/7']);
});

test('prints the summary of a system that failed, and fails itself', async () => {
  plan([state(['success', 'failure', 'success'])], { 71: logOf('windows-latest', ended(FAILED)) });
  expect(await run()).toBe(false);
  expect(said).toContain(`\n== windows-latest: failed after 1 min 5 s\n\n${FAILED}`);
  expect(branches()).toEqual(['main']);
});

test('hands files, the earlier commit and the repeats to the workflow, and prints the tables', async () => {
  const table = `${HEADING}2 rounds: …\n\n     before   after\na   1.00 s   2.00 s\n\nNo failures.`;
  plan([state(['success', 'success', 'success'])], { 70: logOf('ubuntu-latest', `${FAILED}\n${table}\n##[group]Run next`) });
  const earlier = git(root, 'rev-parse', 'HEAD')!;
  commit({ 'c.test.ts': '1\n' });
  expect(await run({ before: 'HEAD~1', repeat: 2, files: ['a.test.ts', 'c.test.ts'] })).toBe(true);
  expect(called('workflow', 'run')[0]!.slice(5)).toEqual(['-f', 'files=a.test.ts c.test.ts', '-f', `before=${earlier}`, '-f', 'repeat=2']);
  expect(said).toContain(`\n== ubuntu-latest: passed after 1 min 5 s\n\n${table}`);
});

test('before landing, what the change affects runs on Linux and Windows, the test files it edits five times, and the scratch check', async () => {
  const both = state(['success', 'success']);
  const scratch = { ...both.jobs[0]!, databaseId: 80, name: 'scratch check (windows-latest)' };
  // a job only another kind of run has is none of this one's
  const skipped = { ...both.jobs[0]!, databaseId: 81, name: 'elsewhere', conclusion: 'skipped' };
  const rounds = `${ROUNDS_PASSED}2 test files, 1 of them 5 times`;
  plan([{ ...both, jobs: [...both.jobs, scratch, skipped] }], { 71: logOf('windows-latest', `${PASSED}\n${rounds}`), 80: logOf('windows-latest', 'ok   it stages') });
  commit({ 'lib.ts': 'export const x = 1;\n', 'a.test.ts': "import './lib';\n", 'b.test.ts': "import './lib';\n", 'c.test.ts': '1\n' });
  git(root, 'push', '-q', 'origin', 'main');
  expect(sinceMain(root, (t) => said.push(t))).toBeUndefined();
  expect(said.pop()).toBe('Nothing to test: no commit that main does not have.');
  git(root, 'checkout', '-qb', 'work');
  commit({ 'README.md': 'More.\n' });
  expect(sinceMain(root, (t) => said.push(t))).toBeUndefined();
  expect(said.pop()).toStartWith('Nothing to test: docs or the site alone changed since ');
  commit({ 'lib.ts': 'export const x = 2;\n', 'a.test.ts': "import './lib';\n2\n" });
  const affected = sinceMain(root, (t) => said.push(t));
  expect(affected).toEqual({ files: ['a.test.ts', 'b.test.ts'], changed: ['a.test.ts'], of: 3 });
  expect(said.pop()).toMatch(/^Changed since [0-9a-f]{8}: 2 files, which affect 2 of 3 test files; 5 runs of the new and edited: a\.test\.ts$/);
  expect(await run({ affected })).toBe(true);
  expect(called('workflow', 'run')[0]!.slice(5)).toEqual(['-f', 'landing=true', '-f', 'files=b.test.ts', '-f', 'changed=a.test.ts', '-f', 'repeat=5']);
  expect(said.slice(-4)).toEqual([
    `\n== ubuntu-latest: passed after 1 min 5 s\n\n${PASSED}`,
    `\n== windows-latest: passed after 1 min 5 s\n\n${rounds}`,
    '\n== windows-latest, scratch check: passed after 1 min 5 s',
    '\nhttps://github.test/runs/7',
  ]);
  // what is not committed yet is no reason to say there is nothing to test
  writeFileSync(join(root, 'lib.ts'), '');
  expect(() => sinceMain(root, () => {})).toThrow('commit first');
});

test('refuses what GitHub could not test, and pushes nothing then', async () => {
  plan([state(['success', 'success', 'success'])]);
  writeFileSync(join(root, 'new.test.ts'), '');
  await expect(run()).rejects.toThrow(/commit first.*\n\?\? new\.test\.ts/);
  rmSync(join(root, 'new.test.ts'));
  writeFileSync(join(root, 'a.test.ts'), '3\n');
  await expect(run()).rejects.toThrow('commit first');
  git(root, 'checkout', '-q', '.');
  await expect(run({ files: ['no.test.ts'] })).rejects.toThrow('no such file: no.test.ts');
  await expect(run({ files: ['a b.test.ts'] })).rejects.toThrow('may hold no space');
  await expect(run({ before: 'HEAD' })).rejects.toThrow('name some');
  await expect(run({ repeat: 2 })).rejects.toThrow('--repeat goes with --before');
  // a commit of another branch that was never pushed
  git(root, 'checkout', '-qb', 'aside');
  commit({ 'a.test.ts': '4\n' });
  git(root, 'checkout', '-q', 'main');
  await expect(run({ before: 'aside', files: ['a.test.ts'] })).rejects.toThrow('GitHub does not have aside');
  expect(calls()).toEqual([]);
  expect(branches()).toEqual(['main']);
});

test('deletes the branch when GitHub refuses to start the workflow or is out of reach', async () => {
  plan([], {}, { refuses: 'HTTP 422: no such workflow' });
  await expect(run()).rejects.toThrow('HTTP 422: no such workflow');
  expect(branches()).toEqual(['main']);
  plan([null]);
  await expect(run()).rejects.toThrow('HTTP 502');
  expect(branches()).toEqual(['main']);
  // nobody waits for it any more
  expect(called('run', 'cancel')).toEqual([['run', 'cancel', '7']]);
});

test('rides out single calls that fail', async () => {
  plan([null, null, state(['', '', '']), null, state(['success', 'success', 'success'])]);
  expect(await run()).toBe(true);
});

test('runs the jobs again GitHub found no runner for, and says so when none comes', async () => {
  plan([state(['success', 'success', 'none']), state(['success', 'success', 'none']), state(['success', 'success', 'success'], 2)]);
  expect(await run()).toBe(true);
  expect(called('run', 'rerun')).toEqual([['run', 'rerun', '7', '--failed']]);
  write('runs', others);
  plan(Array.from({ length: ATTEMPTS }, (_, i) => state(['success', 'success', 'none'], i + 1)));
  expect(await run()).toBe(false);
  expect(called('run', 'rerun')).toHaveLength(ATTEMPTS);
  expect(said).toContain('\n== macos-latest: not tested, GitHub found no runner for it');
});

test('deletes what a killed run left behind, but no branch another still waits on', async () => {
  plan([state(['success', 'success', 'success'])]);
  const old = new Date(Date.now() - 3 * 60 * 60_000).toISOString();
  const left = { done: ['completed', old], going: ['in_progress', old], fresh: ['completed', new Date().toISOString()] };
  for (const name of [...Object.keys(left), 'unstarted']) git(root, 'push', '-q', 'origin', `HEAD:refs/heads/${PREFIX}${name}`);
  write('runs', Object.entries(left).map(([name, [status, updatedAt]], i) => ({ ...others[0], databaseId: 20 + i, headBranch: `${PREFIX}${name}`, status, updatedAt })));
  expect(await run()).toBe(true);
  expect(branches()).toEqual([`${PREFIX}fresh`, `${PREFIX}going`, `${PREFIX}unstarted`, 'main']);
});

test('says so when the branch stays', async () => {
  plan([state(['success', 'success', 'success'])]);
  git(join(dir, 'github.git'), 'config', 'receive.denyDeletes', 'true');
  expect(await run()).toBe(false);
  expect(said.at(-1)).toMatch(/^The branch ci-tests\/\S+ may still be on GitHub, deleting it failed: /);
});

// Windows ends a process on a signal from another outright; Ctrl-C in its console does reach the script
test.skipIf(process.platform === 'win32')('interrupted, the script deletes the branch and cancels the run', async () => {
  plan([state(['', '', ''])]);
  for (const file of ['scripts/affected-tests.ts', 'scripts/ci-tests.ts', 'scripts/common.ts', 'scripts/gh.ts', 'scripts/libraries-land.ts', 'scripts/libraries-rest.ts', 'scripts/test-rounds.ts', 'scripts/test-summary.ts', 'scripts/test-times.ts', 'src/core/inert.ts', 'src/server/patience.ts', 'plugin/lib/process.ts']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(root, file));
  }
  commit({});
  git(root, 'remote', 'set-url', 'origin', 'git@github.com:alice/obeya.git');
  git(root, 'config', `url.${join(dir, 'github.git')}.pushInsteadOf`, 'git@github.com:alice/obeya.git');
  const child = Bun.spawn([process.execPath, join(root, 'scripts', 'ci-tests.ts')], { cwd: root, env, stdout: 'pipe', stderr: 'pipe' });
  await until(() => called('run', 'view').length > 0);
  expect(branches()).toHaveLength(2);
  child.kill('SIGINT');
  expect(await child.exited).toBe(130);
  expect(branches()).toEqual(['main']);
  expect(called('run', 'cancel')).toEqual([['run', 'cancel', '7']]);
  // as the account that owns the repository
  expect(calls().filter((c) => c.args[0] !== 'auth').every((c) => c.token === 'token-of-alice')).toBe(true);
});

test('finds the last result in a log, or the lines before what failed', () => {
  expect(resultIn(logOf('x', ended(`${FAILED.replace('works', 'of an inner run')}\n##[group]b\n${FAILED}`)), false)).toBe(FAILED);
  expect(resultIn(logOf('x', `\x1b[31msrc/a.ts(1,1): error TS1\x1b[0m\n##[error]Process completed with exit code 2.\nPost job cleanup.`), false))
    .toBe('src/a.ts(1,1): error TS1\n##[error]Process completed with exit code 2.');
  expect(resultIn(logOf('x', `${FAILED}\n${PASSED}`), true)).toBe(PASSED);
});

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { alive, gitRepo, until } from '../src/server/testing';
import { git, ROOT } from './common';
import { commitOf, filesIn, type Measured, measure, median, report, reportedMs, rounds } from './test-times';

// a repository with Obeya's own scripts/test.ts and small test files, changed between two commits
const dir = mkdtempSync(join(tmpdir(), 'times-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const root = join(dir, 'repo');
const ran = join(dir, 'ran');
let before: string;

const put = (file: string, text: string) => {
  mkdirSync(dirname(join(root, file)), { recursive: true });
  writeFileSync(join(root, file), text);
};
/** A test file that notes each run as `name`, then does `body`. */
const noting = (name: string, body = '') => `import { expect, test } from 'bun:test';
import { appendFileSync, readFileSync } from 'node:fs';
appendFileSync(${JSON.stringify(ran)}, ${JSON.stringify(`${name}\n`)});
const runs = readFileSync(${JSON.stringify(ran)}, 'utf8').split('\\n').filter((l) => l === ${JSON.stringify(name)}).length;
test('works', async () => { ${body} });
`;

beforeAll(() => {
  gitRepo(root, { 'package.json': '{ "name": "small", "private": true }\n', '.gitignore': 'node_modules\n' });
  for (const file of ['scripts/test.ts', 'scripts/test-summary.ts', 'scripts/test-timings.json', 'src/server/patience.ts']) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(root, file));
  }
  put('a.test.ts', noting('a before'));
  put('gone.test.ts', noting('gone before'));
  put('hang.test.ts', noting('hang before'));
  git(root, 'add', '.');
  git(root, 'commit', '-qm', 'earlier');
  before = commitOf(root, 'HEAD');
  git(root, 'rm', '-q', 'gone.test.ts');
  git(root, 'commit', '-qm', 'later');
  // what is not committed counts too
  put('a.test.ts', noting('a after', 'expect(runs).not.toBe(2);'));
  put('new.test.ts', noting('new after'));
  put('broken.test.ts', "import './nowhere';\n");
  put('hang.test.ts', noting('hang after', `appendFileSync(${JSON.stringify(join(dir, 'pid'))}, String(process.pid)); await new Promise(() => {});`));
});

const left = () => readdirSync(tmpdir()).filter((f) => f.startsWith('test-times-'));
const passed = (rounds?: object[]) => rounds?.map((r) => 'ms' in r);

test('runs the files at both versions in turn, each round, with their own scripts/test.ts', async () => {
  rmSync(ran, { force: true });
  const said: string[] = [];
  const measured = await measure({ root, before, repeat: 2, files: ['a.test.ts', 'gone.test.ts', 'new.test.ts', 'broken.test.ts'], signal: new AbortController().signal, log: (t) => said.push(t) });
  expect(readFileSync(ran, 'utf8').trim().split('\n')).toEqual(['a before', 'a after', 'gone before', 'new after', 'a before', 'a after', 'gone before', 'new after']);
  const [a, gone, fresh, broken] = measured;
  expect(passed(a!.before)).toEqual([true, true]);
  expect(passed(a!.after)).toEqual([true, false]);
  expect(a!.after![1]).toEqual({ failed: ['works'] });
  expect([passed(gone!.before), gone!.after]).toEqual([[true, true], undefined]);
  expect([fresh!.before, passed(fresh!.after)]).toEqual([undefined, [true, true]]);
  // a file Bun cannot load fails, though no test of it does
  expect(passed(broken!.after)).toEqual([false, false]);
  expect(said.join('\n')).toContain('round 2 of 2, after: a.test.ts failed:\n');
  expect(left()).toEqual([]);
});

test('interrupted, it ends the tests it runs and removes the earlier checkout', async () => {
  const controller = new AbortController();
  const running = measure({ root, before, repeat: 1, files: ['hang.test.ts'], signal: controller.signal, log: () => {} });
  running.catch(() => {});
  const pid = join(dir, 'pid');
  await until(() => existsSync(pid));
  expect(left()).toHaveLength(1);
  controller.abort(new Error('interrupted'));
  await expect(running).rejects.toThrow('interrupted');
  expect(left()).toEqual([]);
  await until(() => !alive(Number(readFileSync(pid, 'utf8'))));
});

test('refuses a file neither version has, a commit there is none of, and one without the tests\' script', async () => {
  const signal = new AbortController().signal;
  await expect(measure({ root, before, repeat: 1, files: ['no.test.ts'], signal, log: () => {} })).rejects.toThrow('neither version has no.test.ts');
  expect(() => commitOf(root, 'nothing')).toThrow('nothing is no commit');
  expect(() => commitOf(root, '--all')).toThrow('--all is no commit');
  await expect(measure({ root, before: commitOf(root, 'HEAD~2'), repeat: 1, files: ['a.test.ts'], signal, log: () => {} })).rejects.toThrow('has no scripts/test.ts');
  expect(left()).toEqual([]);
});

test('takes files by any path to them, and only whole rounds', () => {
  expect(filesIn(root, ['./a.test.ts', join(root, 'x', 'b.test.ts'), 'a.test.ts'], root)).toEqual(['a.test.ts', 'x/b.test.ts']);
  expect(filesIn(root, ['b.test.ts'], join(root, 'x'))).toEqual(['x/b.test.ts']);
  expect(() => filesIn(root, ['../a.test.ts'], root)).toThrow('is not in this checkout');
  expect([rounds('4'), rounds(undefined)]).toEqual([4, undefined]);
  for (const wrong of ['0', '-1', '1.5', 'two']) expect(() => rounds(wrong)).toThrow('--repeat takes a number');
});

test('reads a file\'s time from the JUnit report, not that of a describe in it', () => {
  const xml = `<testsuites name="bun test" tests="1" time="0.9">
  <testsuite name="a > b.test.ts" file="a.test.ts" time="0.25" hostname="x">
    <testsuite name="inner" time="0.1"></testsuite>`;
  expect(reportedMs(xml)).toBe(250);
  expect(reportedMs('<testsuites name="bun test" time="0.9"></testsuites>')).toBeUndefined();
  expect([median([3, 1, 2]), median([4, 1]), median([])]).toEqual([2, 2.5, undefined]);
});

test('reports the medians, their sum, and each failure with its version and round', () => {
  const ms = (...times: number[]) => times.map((t) => ({ ms: t }));
  const measured: Measured[] = [
    { file: 'src/a.test.ts', before: ms(2000, 9000, 1000), after: ms(1000, 1000, 1000) },
    { file: 'src/long-name.test.ts', before: ms(1000, 1000, 1000), after: [{ ms: 1500 }, { failed: ['x > y'] }, { ms: 1500 }] },
  ];
  expect(report(measured, '0123456789abcdef', 3)).toBe(`Test times, median of 3 rounds: 01234567 (before) and this checkout (after)

                        before    after   change
src/a.test.ts           2.00 s   1.00 s    -50 %
src/long-name.test.ts   1.00 s   1.50 s    +50 %
sum                     3.00 s   2.50 s    -17 %

Failures:
after, round 2: src/long-name.test.ts
  (fail) x > y`);
  measured.push({ file: 'old.test.ts', before: ms(5000) }, { file: 'bad.test.ts', before: [{ failed: [] }], after: ms(1) });
  const said = report(measured, '0123456789abcdef', 1);
  expect(said).toMatch(/^old\.test\.ts +5\.00 s +no such file$/m);
  expect(said).toMatch(/^bad\.test\.ts +failed +0\.00 s$/m);
  expect(said).toMatch(/^sum of the 2 with both times +3\.00 s +2\.50 s +-17 %$/m);
  expect(said).toContain('before, round 1: bad.test.ts\n  no failing test named');
  expect(report(measured.slice(0, 1), 'abc', 1)).toEndWith('\n\nNo failures.');
});

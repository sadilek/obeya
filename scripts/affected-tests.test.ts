import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitClone, gitRepo } from '../src/server/testing';
import { affectedBy, changedSince, startOf } from './affected-tests';
import { git, writeFiles } from './common';

const dir = mkdtempSync(join(tmpdir(), 'affected-tests-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const root = gitRepo(join(dir, 'repo'), {
  'package.json': '{}',
  'src/lib.ts': 'export const x = 1;',
  'src/uses.ts': "export { x } from './lib';",
  'src/voice.ts': "export const program = ['python', 'voice.py'];",
  'src/voice.py': 'print(1)',
  'src/main.ts': "import './uses';",
  'src/types.ts': 'export type T = 1;',
  'src/uses.test.ts': "import { x } from './uses'; x;",
  'src/later.test.tsx': "const m = await import('./uses'); m;",
  'src/voice.test.ts': "import { program } from './voice'; program;",
  // starts the program, which imports what changed
  'src/main.test.ts': "Bun.spawnSync(['bun', 'main.ts']);",
  'src/typed.test.ts': "import type { T } from './types'; const t = 1 as T; t;",
  // names files only where nothing runs, or as part of another name
  'src/apart.test.ts': "// as in lib.ts and voice.py\nconst other = ['my-main.ts', 'main.tsx', 'voice.py3']; other;",
  'tool/run.ts': '#!/usr/bin/env bun\nimport "../src/lib";',
  'tool/run.test.ts': "import './run';",
  '.github/workflows/build.yml': 'on: push',
  'tool/workflows.test.ts': "const file = 'workflows/build.yml'; file;",
});
const ALL = ['src/apart.test.ts', 'src/later.test.tsx', 'src/main.test.ts', 'src/typed.test.ts', 'src/uses.test.ts', 'src/voice.test.ts', 'tool/run.test.ts', 'tool/workflows.test.ts'];
const affected = (...changed: string[]) => affectedBy(root, changed).files;

test('a change affects the tests that import it, through others too, and those that start a program that does', () => {
  expect(affected('src/lib.ts')).toEqual(['src/later.test.tsx', 'src/main.test.ts', 'src/uses.test.ts', 'tool/run.test.ts']);
  expect(affected('src/main.ts')).toEqual(['src/main.test.ts']);
  // a type is gone once it runs
  expect(affected('src/types.ts')).toEqual([]);
});

test('a file no module imports affects the tests of what reads it by its name', () => {
  expect(affected('src/voice.py')).toEqual(['src/voice.test.ts']);
  expect(affected('.github/workflows/build.yml')).toEqual(['tool/workflows.test.ts']);
  // gone since: whoever still names it
  expect(affected('old/voice.py')).toEqual(['src/voice.test.ts']);
});

test('what every test runs with affects them all', () => {
  for (const file of ['package.json', '.bun-version', 'src/server/test-setup.ts', '.github/actions/test-setup/action.yml']) expect(affected(file), file).toEqual(ALL);
});

test('names the test files the change adds or edits, not one it removes', () => {
  expect(affectedBy(root, ['src/lib.ts', 'src/apart.test.ts', 'src/gone.test.ts'])).toEqual({
    files: ['src/apart.test.ts', 'src/later.test.tsx', 'src/main.test.ts', 'src/uses.test.ts', 'tool/run.test.ts'],
    changed: ['src/apart.test.ts'],
    of: ALL.length,
  });
});

test('the work starts where it left main, here or on GitHub, whichever is nearer', () => {
  const work = gitClone(root, join(dir, 'work'));
  git(work, 'config', 'user.name', 'T');
  git(work, 'config', 'user.email', 't@example.com');
  const commit = (files: Record<string, string>) => {
    writeFiles(work, files);
    git(work, 'add', '-A');
    git(work, 'commit', '-qm', 'more');
    return git(work, 'rev-parse', 'HEAD')!;
  };
  const pushed = git(work, 'rev-parse', 'HEAD')!;
  expect(startOf(work)).toBeUndefined();
  // on main itself: what GitHub does not have yet
  const landed = commit({ 'src/lib.ts': 'export const x = 2;' });
  expect(startOf(work)).toBe(pushed);
  // on a branch: what main does not have, though GitHub lags behind
  git(work, 'checkout', '-qb', 'card');
  git(work, 'mv', 'src/voice.py', 'src/speech.py');
  commit({ 'src/uses.ts': "export { x } from './lib'; 1;", 'docs/design.md': 'More', 'src/notes.md': 'More', '.github/workflows/build.yml': 'on: create' });
  expect(startOf(work)).toBe(landed);
  expect(changedSince(work, landed)).toEqual(['.github/workflows/build.yml', 'src/speech.py', 'src/uses.ts', 'src/voice.py']);
  // main went on meanwhile
  git(work, 'checkout', '-q', 'main');
  commit({ 'src/main.ts': '2' });
  git(work, 'checkout', '-q', 'card');
  expect(startOf(work)).toBe(landed);
});

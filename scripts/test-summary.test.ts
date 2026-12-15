import { expect, test } from 'bun:test';
import { patienceAt } from '../src/server/patience';
import { alone, BETWEEN_TESTS, failures, forRerun, hasOption, namesFiles, summary } from './test-summary';

// as `bun test --parallel` prints it: each file's output in a block under its path
const OUTPUT = `bun test v1.4.4 (38afee6c8) 14x PARALLEL

b.test.ts:
error: expect(received).toBeUndefined()

Received: "1"

(fail) env fail [0.92ms]

d.test.ts:
noise from d
(pass) fine d [0.01ms]

e.test.ts:

# Unhandled error between tests
-------------------------------
error: load error
-------------------------------

\x1b[0m\x1b[1msub/a.test.ts:\x1b[0m
error: expect(received).toBe(expected)

\x1b[31m(fail)\x1b[0m outer > fails always [0.39ms]
(fail) also fails
(fail) also fails [5001.00ms]

 3 pass
 4 fail
 1 error
Ran 8 tests across 4 files. [19.00ms]
`;

test('reads the failing tests by file, an error between tests among them, in the order the output names them', () => {
  expect([...failures(OUTPUT)]).toEqual([
    ['b.test.ts', ['env fail']],
    ['e.test.ts', [BETWEEN_TESTS]],
    ['sub/a.test.ts', ['outer > fails always', 'also fails']],
  ]);
  expect(failures('bun test v1.4.4\n\n 12 pass\n 0 fail\n').size).toBe(0);
});

// as `bun test --parallel` prints it on GitHub's Windows runners (run on 2026-12-01 for v0.17.0):
// each block under `::group::` and its path with backslashes, a file's output in several blocks,
// an annotation per error, and the recap at the end, after the output of a file with no failure
const GITHUB_WINDOWS = `bun test v1.4.3 (c6da4a4d3) 2x PARALLEL

::group::src\\server\\narration.test.ts:
(pass) the voice Obeya holds > starts once for the clips of several renders [39.86ms]

::endgroup::

::group::src\\server\\workers-landing.test.ts:
(pass) a card whose own branch changes how work lands > lands as the branch says [2081.86ms]

::endgroup::

::group::src\\server\\narration.test.ts:
189 |   test('is not taken for stuck while it reports each sentence of a long clip', async () => {
error: expect(received).toEqual(expected)

      at <anonymous> (D:\\a\\obeya\\obeya\\src\\server\\narration.test.ts:192:62)

::error file=src\\server\\narration.test.ts,line=192,col=62,title=error: expect(received).toEqual(expected)::%0A
\x1b[31m(fail)\x1b[0m a voice that stops answering > is not taken for stuck while it reports each sentence of a long clip [4542.92ms]
(pass) a clip over HTTP > refuses what the voice would not take [0.87ms]

::endgroup::

::group::scripts\\hero-video\\load.test.ts:

# Unhandled error between tests
-------------------------------
error: load error
-------------------------------


::endgroup::

::group::src\\server\\workers-worktrees.test.ts:
(pass) a workspace its card will not work in again goes back to the pool [903.20ms]
(skip) clones on a host > are made there

::endgroup::


\x1b[2m112 tests skipped:\x1b[0m
(skip) clones on a host > are made there


\x1b[2m1 tests failed:\x1b[0m
\x1b[31m(fail)\x1b[0m a voice that stops answering > is not taken for stuck while it reports each sentence of a long clip [4542.92ms]

 2557 pass
 112 skip
 1 fail
 1 error
Ran 2670 tests across 189 files. [663.68s]
`;

test('on GitHub Actions, reads each failing test under its own file, with the Windows path Bun names it by, and nothing from the recap', () => {
  expect([...failures(GITHUB_WINDOWS)]).toEqual([
    ['src\\server\\narration.test.ts', ['a voice that stops answering > is not taken for stuck while it reports each sentence of a long clip']],
    ['scripts\\hero-video\\load.test.ts', [BETWEEN_TESTS]],
  ]);
});

test('a file rerun on its own fails there only where bun test ran it', () => {
  expect(alone(0, '\n 3 pass\n 0 fail\nRan 3 tests across 1 file. [2.00ms]\n')).toBe('passes');
  expect(alone(1, '(fail) a\n\n 2 pass\n 1 fail\n\x1b[0mRan 3 tests across 1 file. [2.00ms]\n')).toBe('fails');
  // a file that throws as it loads
  expect(alone(1, '# Unhandled error between tests\n\n 0 pass\n 1 fail\n 1 error\nRan 1 test across 1 file. [2.00ms]\n')).toBe('fails');
  // a path Bun found no file at
  expect(alone(1, 'bun test v1.4.3\nTest filter "D:\\\\a\\\\obeya\\\\obeya\\\\::group::src\\\\x.test.ts" had no matches\n')).toBe('not run');
});

test('tells args naming files from args that are only options', () => {
  expect(namesFiles([])).toBe(false);
  expect(namesFiles(['--timeout', '20000', '-t', 'some name', '--bail'])).toBe(false);
  expect(namesFiles(['--timeout=20000', 'src/server/workers.test.ts'])).toBe(true);
  expect(namesFiles(['src/server'])).toBe(true);
});

test('the summary gives each failing file its verdict on its own, or why there is none', () => {
  const failed = failures(OUTPUT);
  expect(summary(failed, new Map([['b.test.ts', 'passes'], ['e.test.ts', 'fails'], ['sub/a.test.ts', 'fails']]))).toBe(
    `3 test files failed:

b.test.ts: passes on its own, fails only under parallel load
  (fail) env fail

e.test.ts: fails on its own too
  (fail) ${BETWEEN_TESTS}

sub/a.test.ts: fails on its own too
  (fail) outer > fails always
  (fail) also fails`,
  );
  expect(summary(new Map([['b.test.ts', ['env fail']]]), new Map(), 'the args name the files')).toBe(
    '1 test file failed:\n\nb.test.ts\n  (fail) env fail\n\nNot rerun on their own: the args name the files.',
  );
  expect(summary(new Map([['b.test.ts', ['env fail']]]), new Map([['b.test.ts', 'not run']]))).toContain(
    'b.test.ts: did not run on its own (bun test ran no file for it), so whether it fails there is unknown',
  );
  expect(summary(new Map(), new Map())).toContain('names no failing test');
});

test('a file rerun on its own keeps the args but for those about the whole run', () => {
  expect(forRerun(['--parallel=2', '--timings', 't.json', '--update-timings', '--reporter=junit', '--reporter-outfile', 'r.xml', '-t', 'lands', '--bail'])).toEqual(['-t', 'lands', '--bail']);
  expect([hasOption(['--timeout=9'], '--timeout'), hasOption(['--timeout', '9'], '--timeout'), hasOption(['--timeouts'], '--timeout')]).toEqual([true, true, false]);
});

test('a run on a machine busy with other work is given more time, at most five times as much', () => {
  expect([0, 14, 15, 40, 260].map((load) => patienceAt(load, 14))).toEqual([1, 1, 2, 3, 5]);
});

import { expect, test } from 'bun:test';
import { BETWEEN_TESTS, failures, namesFiles, summary } from './test-summary';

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
  expect(summary(new Map(), new Map())).toContain('names no failing test');
});

import { describe, expect, test } from 'bun:test';
import { commandsIn, compareProgram, entriesOf, readProgram } from './app-program';

const files = (of: Record<string, string>) => async (path: string) => of[path] ?? null;

describe('what an app command runs of the repository', () => {
  test('is told by its words: scripts, package scripts, a Makefile, wherever in the line they stand', () => {
    expect(entriesOf('node .obeya/app.mjs stop')).toEqual({ files: ['.obeya/app.mjs'], scripts: [], any: [], certain: true });
    expect(entriesOf('.obeya\\stop.cmd').files).toEqual(['.obeya/stop.cmd']);
    expect(entriesOf('cd server && PORT=1 exec node stop.mjs; . ./env.sh').files).toEqual(['server/stop.mjs', 'server/env.sh']);
    expect(entriesOf('docker compose down || ./stop.sh')).toMatchObject({ files: ['stop.sh'], certain: true });
    expect(entriesOf('bun run stop')).toMatchObject({ scripts: [{ dir: '', name: 'stop' }], certain: true });
    expect(entriesOf('cd /d web && node stop.mjs')).toMatchObject({ files: ['web/stop.mjs'], certain: true });
    expect(entriesOf('cd web && npm stop').scripts).toEqual([{ dir: 'web', name: 'stop' }]);
    expect(entriesOf('bun scripts/stop.ts').files).toEqual(['scripts/stop.ts']);
    expect(entriesOf('node --require ./setup.cjs --import=./more.mjs stop.mjs').files).toEqual(['setup.cjs', 'more.mjs', 'stop.mjs']);
    expect(entriesOf('make stop').any).toContain('Makefile');
    expect(entriesOf('[ -f .run/pid ] && kill "$(bun scripts/pid.ts)"').files).toEqual(['scripts/pid.ts']);
  });

  test('is none of it for a program of the system', () => {
    for (const c of ['kill $(cat .run/app.pid)', 'docker compose -f deploy/compose.yml down', 'curl -s localhost:3000/stop >/dev/null 2>&1', 'lsof -ti:3000 | xargs -r kill']) expect([c, entriesOf(c)]).toEqual([c, { files: [], scripts: [], any: [], certain: true }]);
  });

  test('is not certain where its words do not tell', () => {
    for (const c of ['npx pm2 stop all', 'node -e "require(\'./x\')"', 'sh -c "./stop.sh"', 'python -m app.stop', 'PATH=bin:$PATH node stop.mjs', '$STOP', 'make -C deploy stop', 'kill `./pid.sh`', 'cd "$DIR" && ./stop.sh', './gradlew stop && gradle stop', '../stop.sh', 'kill "1'])
      expect([c, entriesOf(c).certain]).toEqual([c, false]);
  });

  test('a shell line comes apart into its commands, quotes grouping', () => {
    expect(commandsIn(`echo "a; b" 2>&1 | cat; kill "$(cat 'x y')" || true`)).toEqual([['echo', 'a; b', '2>&1'], ['cat'], ['kill'], ['cat', 'x y'], [':'], ['true']]);
    expect(commandsIn('node a\\;b.mjs')).toEqual([['node', 'a;b.mjs']]);
    expect(commandsIn('node "a\\" b.mjs')).toBeNull();
  });

  test('is read with what the scripts import, and the lines of package scripts with what they run', async () => {
    const read = files({
      'package.json': JSON.stringify({ name: 'shop', scripts: { prestop: 'echo bye', stop: 'node scripts/stop.mjs', test: 'x' } }),
      'scripts/stop.mjs': "import { pids } from './lib/pids';\nimport fs from 'node:fs';\n",
      'scripts/lib/pids.ts': "export { x } from '../../shared';\r\n",
      'shared/index.ts': 'export const x = 1;\n',
      'other.ts': '',
    });
    expect(await readProgram(['bun run stop'], read)).toEqual({
      parts: {
        'package.json#stop': 'prestop: echo bye\nstop: node scripts/stop.mjs',
        'scripts/stop.mjs': "import { pids } from './lib/pids';\nimport fs from 'node:fs';",
        'scripts/lib/pids.ts': "export { x } from '../../shared';",
        'shared/index.ts': 'export const x = 1;',
      },
      certain: true,
    });
    expect(await readProgram(['node gone.mjs'], read)).toEqual({ parts: {}, certain: false });
  });

  test('compares with what was trusted: the same, changed, or something that did not come with it', async () => {
    const at = { 'stop.mjs': "import './lib.mjs';\n", 'lib.mjs': '1\n' };
    const { parts } = await readProgram(['node stop.mjs'], files(at));
    const is = (there: Record<string, string>, command = 'node stop.mjs') => compareProgram(command, parts, files(there));
    expect(await is({ ...at, 'lib.mjs': '1\r\n', 'else.ts': 'x' })).toBe('same');
    expect(await is({ ...at, 'lib.mjs': '2' })).toBe('changed');
    expect(await is({ 'stop.mjs': at['stop.mjs'] })).toBe('changed');
    expect(await is(at, 'node stop.mjs && node built.mjs')).toBe('unknown');
    // of what two commands run, one's change leaves the other as it was
    const both = { ...parts, 'keep.mjs': '1' };
    expect(await compareProgram('node stop.mjs', both, files({ ...at, 'keep.mjs': '2' }))).toBe('same');
    expect(await compareProgram('node keep.mjs', both, files({ ...at, 'keep.mjs': '2' }))).toBe('changed');
    // trusted before Obeya kept what it runs, or not trusted: nothing it runs is known
    expect(await compareProgram('node stop.mjs', {}, files(at))).toBe('unknown');
    expect(await compareProgram('kill 1', {}, files(at))).toBe('same');
  });
});

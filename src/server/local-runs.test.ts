import { afterAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localRun, type RunPlace } from './local-runs';
import { removeDir } from './testing';

const home = mkdtempSync(join(tmpdir(), 'obeya-local-runs-'));
afterAll(() => removeDir(home));
const plugin = join(home, 'plugin');
mkdirSync(join(plugin, 'skills', 'browser', 'lib'), { recursive: true });
writeFileSync(join(plugin, 'skills', 'browser', 'lib', 'browser.ts'), '');
mkdirSync(join(plugin, 'skills', 'demo', 'lib'), { recursive: true });
writeFileSync(join(plugin, 'skills', 'demo', 'lib', 'setup.ts'), '');
const work = join(home, 'work');
const demos = join(home, 'demos');
const place: RunPlace = { cwd: work, checks: ['bun run test', 'bun run typecheck'], plugins: [plugin], demos: [demos] };
const local = (command: string, p: Partial<RunPlace> = {}) => localRun(command, { ...place, ...p });
// read as bash reads them, which Gemini agents run in Obeya's sandbox on macOS and Linux only
const posix = test.skipIf(process.platform === 'win32');

posix('the checks, with arguments of their own, and what only sets the scene for them or filters their output', async () => {
  for (const c of [
    'bun run test',
    'bun run test 2>&1 | tail -40',
    'bun run test src/server/share.test.ts',
    'bun run test && bun run typecheck',
    'GIT_EDITOR=true bun run test',
    'env -u FORCE_COLOR -u CLICOLOR_FORCE -u GIT_EDITOR -u EDITOR bun run test && bun run typecheck',
    'unset FORCE_COLOR CLICOLOR_FORCE GIT_EDITOR EDITOR && export NO_COLOR=1 && bun run test && bun run typecheck',
    'set -o pipefail; bun run test | grep -E "fail|pass" | head -20',
    'bun run test > /tmp/test.log 2>&1',
  ])
    expect([c, await local(c)]).toEqual([c, true]);
  // a check of the settings' own, as they write it, with its variables
  expect(await local('CI=1 ./scripts/test.ts --app sales --filter X', { checks: ['CI=1 ./scripts/test.ts --app sales'] })).toBe(true);
  expect(await local('./scripts/test.ts --app sales', { checks: [] })).toBe(false);
});

posix("the repository's tests through its package manager", async () => {
  for (const c of ['bun test', 'bun test src/server/claude.test.ts', 'GIT_EDITOR=true bun test scripts/scratch-obeya.test.ts -t "a staging that fails"', 'npm test', 'pnpm run test:unit', 'yarn test --watch=false'])
    expect([c, await local(c, { checks: [] })]).toEqual([c, true]);
  for (const c of ['npm run build', 'bun run testing', 'bun install', 'npx jest']) expect([c, await local(c, { checks: [] })]).toEqual([c, false]);
});

posix("a script of a skill of the session's plugins, also as a copy of the plugin has it, and a demo's", async () => {
  for (const c of [
    `node ${plugin}/skills/browser/lib/browser.ts start --window-size 1440,900`,
    'node plugin/skills/browser/lib/browser.ts start && node plugin/skills/browser/lib/browser.ts open "http://127.0.0.1:4480/login?token=x"',
    'node plugin/skills/browser/lib/browser.ts eval "document.querySelector(\'#panel\')?.innerText"',
    'node plugin/skills/demo/lib/setup.ts',
    `node ${demos}/obeya-x/demo.ts --dry`,
    `cd ${demos}/obeya-x && node demo.ts --narration && node demo.ts --dry`,
    `bun ${demos}/obeya-x/explore.ts`,
    `node --experimental-strip-types ${demos}/obeya-x/demo.ts`,
  ])
    expect([c, await local(c)]).toEqual([c, true]);
});

posix('anything else, or anything not read to the end, is not', async () => {
  for (const c of [
    '',
    'ls -lt /tmp',
    'curl -s https://example.com',
    'bun scripts/gh.ts run list',
    'bun run test && curl -s https://example.com',
    'bun run test | cat /etc/passwd',
    'bun run test | tail -n 5 /etc/passwd',
    'bun run test; git push',
    'bun run test &',
    'bun run test $(rm -rf ~)',
    'bun run test ~/x',
    'B=plugin/skills/browser/lib/browser.ts node $B start',
    'node plugin/skills/browser/lib/other.ts',
    `node ${home}/elsewhere/demo.ts`,
    `node ${demos}`,
    `node -e "require('x')" ${demos}/obeya-x/demo.ts`,
    'bun -e "console.log(1)"',
    'env -S "bun run test"',
    'cd - && bun run test',
    'export PATH=$PATH:/x && bun run test',
    'bash -c "bun run test"',
    'sh scripts/test.sh',
  ])
    expect([c, await local(c)]).toEqual([c, false]);
});

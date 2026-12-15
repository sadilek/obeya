import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gitRepo } from '../../../../src/server/testing';
import { checkSettings } from './check';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-check-'));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** Checks a repository with these settings (and files). */
const check = (settings: Record<string, unknown>, files: Record<string, string> = {}) => checkSettings(gitRepo(join(dir, 'shop'), { '.obeya/settings.json': JSON.stringify(settings), ...files }));

const SITE = { title: 'Demos', url: 'https://demos.example.dev', deploy: 'git {dir}' };

describe('check.ts', () => {
  test('shows the settings and finds nothing wrong with them', async () => {
    const { ok, text } = await check({ setup: 'bun install', app: { run: 'Start it with `bun dev`.', stop: 'pkill -F .pid' }, demo: { site: SITE } });
    expect(text).toContain('setup: "bun install"');
    expect(text).toContain('app.run: Start it with `bun dev`.');
    expect(text).toContain('app.stop: "pkill -F .pid", app.keep: (none)');
    expect(text).toContain('demo site: Demos at https://demos.example.dev, deploy "git {dir}"');
    expect(text).toContain('No problems.');
    expect(ok).toBe(true);
  });

  test('reports what is wrong in them', async () => {
    const { ok, text } = await check({ checks: ['bun test'], land: 'main', chekcs: [] });
    expect(text).toContain('checks: ["bun test"]');
    expect(text).toContain('land: main');
    expect(text).toContain('- .obeya/settings.json, chekcs: no such field (did you mean checks?)');
    expect(ok).toBe(false);
  });

  test("reports a site's deploy program that is not there", async () => {
    const { ok, text } = await check({ demo: { site: { ...SITE, deploy: 'scripts/no-such-deploy.sh {dir}' } } });
    expect(text).toContain(`- demo.site.deploy: the deploy command's program ${join(dir, 'shop', 'scripts/no-such-deploy.sh')} does not exist`);
    expect(ok).toBe(false);
  });

  test('reports an adapter module that is still there', async () => {
    const { ok, text } = await check({}, { '.obeya/adapter/index.ts': "export default { name: 'shop' };\n" });
    expect(text).toContain('- .obeya/adapter/ is no longer read: take over what it says into .obeya/settings.json and delete it');
    expect(ok).toBe(false);
  });

  test('says which docs in the plan directory are projects and why the others are not', async () => {
    expect((await check({})).text).toContain('plan docs: docs/plan/ does not exist yet');
    rmSync(join(dir, 'shop'), { recursive: true, force: true });
    const { ok, text } = await check({}, {
      'docs/plan/shop.md': '# Shop\n\n## Workstreams\n\n- [ ] **W1:** Cart.\n',
      'docs/plan/search.md': '# Search\n\n## Workstreams\n\n- [x] **W1:** Index.\n',
      'docs/plan/rollout.md': '# Rollout\n\n## Phases\n\n- [ ] Vienna\n',
    });
    expect(text).toContain('plan docs in docs/plan/: 2 are projects (search.md, done: archived; shop.md), 1 is not\n- rollout.md: no `## Workstreams` (or `## Arbeitspakete`) section');
    expect(ok).toBe(true);
  });

  test('without settings, says to write them', async () => {
    const repo = gitRepo(join(dir, 'plain'), { 'README.md': 'hi\n' });
    // as a worker runs it
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, 'check.ts')], { cwd: repo });
    expect(r.stdout.toString()).toContain("write the repository's settings first");
    expect(r.exitCode).toBe(1);
  });
});

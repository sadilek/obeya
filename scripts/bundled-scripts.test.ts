import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { gitRepo } from '../src/server/testing';
import { BUNDLED_SCRIPTS, bundleCommand } from './bundled-scripts';
import { ROOT } from './common';

let dir: string;
let repo: string;
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-bundled-'));
  repo = gitRepo(join(dir, 'shop'), {
    '.obeya/settings.json': JSON.stringify({ app: { run: 'Start it with `bun dev`.' } }),
    '.obeya/theme.css': ':root { --accent: #5b3fd1; }\n',
  });
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** What a command prints and how it ends, run in the repository with a home that has no settings. */
async function ran(...cmd: string[]) {
  const env = { ...process.env, OBEYA_HOME: join(dir, 'home'), DEMO_LANGUAGE: 'en', DEMO_VOICE: undefined };
  const p = Bun.spawn(cmd, { cwd: repo, env, stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

/** The line each script's own output starts with. */
const FIRST_LINE: Record<(typeof BUNDLED_SCRIPTS)[number], RegExp> = {
  'plugin/skills/demo/lib/recipe.ts': /^Start it with `bun dev`\.\n$/,
  'plugin/skills/settings/lib/check.ts': /^settings from /,
  'plugin/skills/theme/lib/preview.ts': /^With the theme /,
};

test.each([...BUNDLED_SCRIPTS])('%s prints bundled, as a released Obeya has it, what it prints in a checkout', async (file) => {
  const bundle = join(dir, basename(file));
  const built = Bun.spawnSync(bundleCommand(file, bundle), { cwd: ROOT, stdout: 'pipe', stderr: 'pipe' });
  expect(built.exitCode, built.stderr.toString()).toBe(0);
  const args = file.endsWith('preview.ts') ? [join(dir, 'out')] : [];
  // one after the other: the preview writes into the same directory
  const bundled = await ran(process.execPath, bundle, ...args);
  expect(bundled.out).toMatch(FIRST_LINE[file]);
  expect(bundled).toEqual(await ran(process.execPath, join(ROOT, file), ...args));
  expect(bundled.code).toBe(0);
});

test.each([
  ['settings.ts', /^language: en/],
  ['voices.ts', /^kokoro: (ready|missing)/],
  ['setup.ts', /^Demo setup on /],
] as const)("the demo skill's %s, started by itself with Node or Bun, prints only its own part", async (name, first) => {
  const file = join(ROOT, 'plugin/skills/demo/lib', name);
  for (const r of await Promise.all([ran('node', file), ran(process.execPath, file)])) {
    expect(r.out).toMatch(first);
    // none of the modules it imports starts its own part as well
    expect(r.out.match(/^(language: |kokoro: |Demo setup on )/gm)).toHaveLength(1);
  }
});

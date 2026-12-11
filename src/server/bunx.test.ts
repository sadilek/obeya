import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brokenBunxDir, bunxTemp, healingBunx, isBunx } from './bunx';

let dir: string;
let copy: string;

beforeEach(() => {
  // a user's directory with a space in its name, as on Windows
  dir = mkdtempSync(join(tmpdir(), 'obeya bunx-'));
  copy = join(dir, 'bunx-1467024316-wrangler@4');
  mkdirSync(join(copy, 'node_modules/wrangler'), { recursive: true });
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** What Node says when wrangler's bundle misses a dependency, as on 2026-12-06. */
const nodeSays = (at: string) => {
  const cli = join(at, 'node_modules', 'wrangler', 'wrangler-dist', 'cli.js');
  return [
    "Error: Cannot find module 'cloudflare/shims/web'",
    'Require stack:',
    `- ${cli}`,
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1369:15)',
    `    at Module.<anonymous> (${cli}:47:1)`,
    '    at Module._compile (node:internal/modules/cjs/loader:1692:14) {',
    "  code: 'MODULE_NOT_FOUND',",
    `  requireStack: [ '${cli.replaceAll('\\', '\\\\')}' ]`,
    '}',
  ].join('\n');
};

describe('a bunx copy that lost part of itself', () => {
  test('is the directory the missing module is blamed on', async () => {
    expect(await brokenBunxDir(nodeSays(copy))).toBe(copy);
    // the doubled backslashes of the quoted require stack alone
    const quoted = await brokenBunxDir(`Cannot find module 'x'\n  requireStack: [ '${join(copy, 'node_modules/w.js').replaceAll('\\', '\\\\')}' ]`);
    expect(quoted?.replaceAll('\\', '/')).toBe(copy.replaceAll('\\', '/'));
  });

  test('is none for another failure, a directory that is not bunx’s, or one that is gone', async () => {
    expect(await brokenBunxDir('upload refused: token expired')).toBeNull();
    expect(await brokenBunxDir(nodeSays(join(dir, 'project')))).toBeNull();
    rmSync(copy, { recursive: true });
    expect(await brokenBunxDir(nodeSays(copy))).toBeNull();
  });

  test('is removed and the command runs once more; a failure of another kind runs once', async () => {
    const runs: number[] = [];
    const heard: string[] = [];
    const run = async () => {
      runs.push(runs.length);
      return existsSync(copy) ? { code: 1, out: nodeSays(copy) } : { code: 0, out: 'Deployed' };
    };
    expect(await healingBunx(run, (r) => r.out, (pkg) => heard.push(pkg))).toEqual({ code: 0, out: 'Deployed' });
    expect(runs).toHaveLength(2);
    expect(existsSync(copy)).toBe(false);
    expect(heard).toEqual(['wrangler@4']);

    let tries = 0;
    const refused = async () => (tries++, { code: 3, out: 'upload refused: token expired' });
    expect((await healingBunx(refused, (r) => r.out)).code).toBe(3);
    expect(tries).toBe(1);
  });
});

describe("Obeya's runs through bunx", () => {
  test('are told apart from other commands by Bun with `x`', () => {
    expect(isBunx([process.execPath, 'x', 'wrangler@4', 'pages', 'deploy'])).toBe(true);
    expect(isBunx([process.execPath, 'deploy.ts'])).toBe(false);
    expect(isBunx(['rsync', '-a', 'x'])).toBe(false);
  });

  test("keep their copies in a directory of Obeya's own, named as the temp directory on every platform", async () => {
    const tools = join(dir, 'sites', 'demos', 'bunx');
    expect(await bunxTemp(tools)).toEqual({ TEMP: tools, TMP: tools, TMPDIR: tools });
    expect(existsSync(tools)).toBe(true);
  });
});

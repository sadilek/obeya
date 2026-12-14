import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { brokenBunxDir, bunxTemp, healingBunx, isBunx } from './bunx';

let dir: string;
/** Where bunx keeps its copies on Windows (the temp directory) and elsewhere (Bun's install cache). */
let temp: string;
let cache: string;
const windows = () => ({ TEMP: temp, TMP: temp, TMPDIR: temp });
const unix = () => ({ BUN_INSTALL_CACHE_DIR: cache, TMPDIR: temp });
const onUnix = process.platform !== 'win32';
/** bunx's directory in the install cache, the user's own. */
const own = `.bunx-${process.getuid?.() ?? 501}`;

beforeEach(() => {
  // a user's directory with a space in its name, as on Windows
  dir = mkdtempSync(join(tmpdir(), 'obeya bunx-'));
  temp = join(dir, 'Temp');
  cache = join(dir, 'cache');
  mkdirSync(temp);
  mkdirSync(cache);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A copy as bunx lays it out, with the package's own directory in it. */
const copyAt = (...parts: string[]) => {
  const at = join(...parts);
  mkdirSync(join(at, 'node_modules', 'wrangler'), { recursive: true });
  return at;
};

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
/** What Bun says for the same. */
const bunSays = (at: string) => `error: Cannot find module 'cloudflare/shims/web' from '${join(at, 'node_modules', 'wrangler', 'cli.js')}'`;

describe('a bunx copy that lost part of itself, on Windows: bunx-<uid>-<package> in the temp directory', () => {
  test('is the directory the missing module is blamed on', async () => {
    const copy = copyAt(temp, 'bunx-1467024316-wrangler@4');
    expect(await brokenBunxDir(nodeSays(copy), windows(), 'win32')).toBe(copy);
    expect(await brokenBunxDir(bunSays(copy), windows(), 'win32')).toBe(copy);
    // the doubled backslashes of the quoted require stack alone
    const quoted = await brokenBunxDir(`Cannot find module 'x'\n  requireStack: [ '${join(copy, 'node_modules/w.js').replaceAll('\\', '\\\\')}' ]`, windows(), 'win32');
    expect(quoted).toBe(copy);
    // printed with backslashes, as on Windows
    expect(await brokenBunxDir(nodeSays(copy).replaceAll('/', '\\'), windows(), 'win32')).toBe(copy);
    // a scoped package keeps its scope as a directory
    const scoped = copyAt(temp, 'bunx-1467024316-@acme', 'tool@1');
    expect(await brokenBunxDir(nodeSays(scoped), windows(), 'win32')).toBe(scoped);
  });

  test('is none for another failure, a copy outside the temp directory, one that is gone, or a link', async () => {
    const copy = copyAt(temp, 'bunx-1467024316-wrangler@4');
    expect(await brokenBunxDir('upload refused: token expired', windows(), 'win32')).toBeNull();
    // a directory laid out as a copy, but not where this run's bunx keeps them
    const elsewhere = copyAt(dir, 'project', 'bunx-7-tool@4');
    expect(await brokenBunxDir(nodeSays(elsewhere), windows(), 'win32')).toBeNull();
    expect(await brokenBunxDir(nodeSays(join(temp, 'project')), windows(), 'win32')).toBeNull();
    rmSync(copy, { recursive: true });
    expect(await brokenBunxDir(nodeSays(copy), windows(), 'win32')).toBeNull();
  });

  test.skipIf(!onUnix)('is none where the copy, or its scope on the way to it, is a link out of the temp directory', async () => {
    const link = join(temp, 'bunx-1-wrangler@4');
    symlinkSync(copyAt(dir, 'project'), link);
    expect(await brokenBunxDir(nodeSays(link), windows(), 'win32')).toBeNull();
    symlinkSync(join(dir, 'other'), join(temp, 'bunx-1-@acme'));
    copyAt(dir, 'other', 'tool@1');
    expect(await brokenBunxDir(nodeSays(join(temp, 'bunx-1-@acme', 'tool@1')), windows(), 'win32')).toBeNull();
  });
});

describe.skipIf(!onUnix)('a bunx copy that lost part of itself, on macOS and Linux: .bunx-<uid>/<package> in Bun’s install cache', () => {
  test('is the directory the missing module is blamed on, in the install cache or the temp directory', async () => {
    const copy = copyAt(cache, own, 'wrangler@4');
    expect(await brokenBunxDir(nodeSays(copy), unix(), 'darwin')).toBe(copy);
    expect(await brokenBunxDir(bunSays(copy), unix(), 'linux')).toBe(copy);
    const scoped = copyAt(cache, own, '@acme', 'tool@1');
    expect(await brokenBunxDir(nodeSays(scoped), unix(), 'darwin')).toBe(scoped);
    // where the install cache is unusable, bunx keeps them under the temp directory, laid out the same
    const inTemp = copyAt(temp, own, 'wrangler@4');
    expect(await brokenBunxDir(nodeSays(inTemp), unix(), 'darwin')).toBe(inTemp);
  });

  test('is found in the install cache Bun’s environment names', async () => {
    const copy = copyAt(dir, 'bun', 'install', 'cache', own, 'wrangler@4');
    expect(await brokenBunxDir(nodeSays(copy), { BUN_INSTALL: join(dir, 'bun'), TMPDIR: temp }, 'darwin')).toBe(copy);
    expect(await brokenBunxDir(nodeSays(copy), unix(), 'darwin')).toBeNull();
  });

  test('is none for Windows’ layout, a copy elsewhere, the cache itself, or a link', async () => {
    expect(await brokenBunxDir(nodeSays(copyAt(cache, 'bunx-501-wrangler@4')), unix(), 'darwin')).toBeNull();
    expect(await brokenBunxDir(nodeSays(copyAt(dir, 'other', own, 'wrangler@4')), unix(), 'darwin')).toBeNull();
    expect(await brokenBunxDir(`Cannot find module 'x' from '${cache}/.bunx-501/../node_modules/x.js'`, unix(), 'darwin')).toBeNull();
    mkdirSync(join(cache, own));
    symlinkSync(copyAt(dir, 'project'), join(cache, own, 'tool@1'));
    expect(await brokenBunxDir(nodeSays(join(cache, own, 'tool@1')), unix(), 'darwin')).toBeNull();
    expect(existsSync(join(dir, 'project'))).toBe(true);
  });

  test('is none for a path that climbs out of the cache, or another user’s directory', async () => {
    // a backslash is no separator here: `a\..\..\server` is one odd name, not a way out
    copyAt(cache, 'server');
    expect(await brokenBunxDir(`Cannot find module 'x' from '${cache}/${own}/a\\..\\..\\server/node_modules/cli.js'`, unix(), 'darwin')).toBeNull();
    expect(await brokenBunxDir(nodeSays(copyAt(cache, '.bunx-99999', 'wrangler@4')), unix(), 'darwin')).toBeNull();
  });

  test('is none where the user’s bunx directory is a link out of the cache', async () => {
    copyAt(dir, 'elsewhere', 'wrangler@4');
    symlinkSync(join(dir, 'elsewhere'), join(cache, own));
    expect(await brokenBunxDir(nodeSays(join(cache, own, 'wrangler@4')), unix(), 'darwin')).toBeNull();
  });
});

describe('a run through bunx', () => {
  test('whose copy lost part of itself removes it and runs once more; a failure of another kind runs once', async () => {
    const copy = copyAt(temp, 'bunx-1467024316-wrangler@4');
    const runs: number[] = [];
    const heard: string[] = [];
    const run = async () => {
      runs.push(runs.length);
      return existsSync(copy) ? { code: 1, out: nodeSays(copy) } : { code: 0, out: 'Deployed' };
    };
    expect(await healingBunx(run, (r) => r.out, windows(), (pkg) => heard.push(pkg), 'win32')).toEqual({ code: 0, out: 'Deployed' });
    expect(runs).toHaveLength(2);
    expect(existsSync(copy)).toBe(false);
    expect(heard).toEqual(['wrangler@4']);

    let tries = 0;
    const refused = async () => (tries++, { code: 3, out: 'upload refused: token expired' });
    expect((await healingBunx(refused, (r) => r.out, windows(), undefined, 'win32')).code).toBe(3);
    expect(tries).toBe(1);
  });

  test('leaves a copy alone that its bunx does not keep, and runs once', async () => {
    const elsewhere = copyAt(dir, 'project', 'bunx-7-tool@4');
    let tries = 0;
    const r = await healingBunx(async () => (tries++, { code: 1, out: nodeSays(elsewhere) }), (r) => r.out, windows(), undefined, 'win32');
    expect(r.code).toBe(1);
    expect(tries).toBe(1);
    expect(existsSync(elsewhere)).toBe(true);
  });

  test('names a scoped package with its scope', async () => {
    const copy = copyAt(temp, 'bunx-1-@acme', 'tool@1');
    const heard: string[] = [];
    await healingBunx(async () => (existsSync(copy) ? { code: 1, out: nodeSays(copy) } : { code: 0 }), (r) => ('out' in r ? String(r.out) : ''), windows(), (pkg) => heard.push(pkg), 'win32');
    expect(heard).toEqual(['@acme/tool@1']);
  });
});

describe("Obeya's runs through bunx", () => {
  test('are told apart from other commands by Bun with `x`', () => {
    expect(isBunx([process.execPath, 'x', 'wrangler@4', 'pages', 'deploy'])).toBe(true);
    expect(isBunx([process.execPath, 'deploy.ts'])).toBe(false);
    expect(isBunx(['rsync', '-a', 'x'])).toBe(false);
  });

  test("on Windows keep their copies in a directory of Obeya's own, named as the temp directory", async () => {
    const tools = join(dir, 'home', 'bunx');
    expect(await bunxTemp(tools, 'win32')).toEqual({ TEMP: tools, TMP: tools, TMPDIR: tools });
    expect(existsSync(tools)).toBe(true);
  });

  test('on macOS and Linux leave the temp directory alone: bunx keeps its copies in the install cache there', async () => {
    const tools = join(dir, 'home', 'bunx');
    expect(await bunxTemp(tools, 'darwin')).toEqual({});
    expect(await bunxTemp(tools, 'linux')).toEqual({});
    expect(existsSync(tools)).toBe(false);
  });

  test('clear what the tools left in that directory once it is a day old, and keep the copies', async () => {
    const tools = join(dir, 'home', 'bunx');
    const copy = copyAt(tools, 'bunx-1-wrangler@4');
    writeFileSync(join(tools, 'bunx-1-wrangler@4.lock'), '');
    mkdirSync(join(tools, 'wrangler-old'));
    writeFileSync(join(tools, 'fresh.tmp'), '');
    const twoDays = (Date.now() - 2 * 24 * 60 * 60_000) / 1000;
    for (const f of ['bunx-1-wrangler@4', 'bunx-1-wrangler@4.lock', 'wrangler-old']) utimesSync(join(tools, f), twoDays, twoDays);
    await bunxTemp(tools, 'win32');
    expect(readdirSync(tools).sort()).toEqual(['bunx-1-wrangler@4', 'bunx-1-wrangler@4.lock', 'fresh.tmp']);
    expect(existsSync(copy)).toBe(true);
  });
});

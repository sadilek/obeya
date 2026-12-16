import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanvasConfig } from '../core/config';
import { readRepos } from './canvas-config';
import { Config, readConfigFile } from './config';
import { configSummary } from './config-changes';
import { Store } from './db';
import { git } from './git';
import { gitRepo, removeDir } from './testing';

let dir: string;
let web: string;
let api: string;
let docs: string;
let file: string;
let store: Store;

const open = (saved: CanvasConfig[]) => {
  writeFileSync(file, JSON.stringify(saved));
  return new Config({ file, source: 'file', started: saved, store, running: () => [], server: { port: 4417, home: dir, permissionMode: 'auto' }, apply: () => {} });
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-changes-'));
  mkdirSync(join(dir, 'home'));
  file = join(dir, 'home', 'canvases.json');
  store = new Store(':memory:');
  web = gitRepo(join(dir, 'web'));
  api = gitRepo(join(dir, 'api'));
  docs = gitRepo(join(dir, 'docs'));
});
afterEach(() => removeDir(dir));

describe('changes to the saved canvases without the whole list', () => {
  test('a repository joins a canvas, named by its id or its name; everything else stays as it was', async () => {
    const saved: CanvasConfig[] = [{ name: 'Shop', repos: [{ path: web, clones: 2, settings: { checks: ['bun test'] } }] }, { name: 'Notes', repos: [{ path: docs }] }];
    const c = open(saved);
    await c.change([{ canvas: 'shop', add: [{ path: api, settings: { branch: 'main' } }] }]);
    expect(readConfigFile(file)).toEqual([{ ...saved[0]!, repos: [saved[0]!.repos[0]!, { path: api, settings: { branch: 'main' } }] }, saved[1]!]);
    expect(await c.changed([{ canvas: 'Notes', add: [{ path: web }] }])).toMatchObject([{}, { repos: [{ path: docs }, { path: web }] }]);
  });

  test("a repository's fields are set one by one: nested ones merged, null takes one out, a list replaces the whole", async () => {
    const c = open([{ name: 'Shop', repos: [{ path: web, clones: 2, settings: { checks: ['a', 'b'], setup: 'bun i', app: { run: 'bun dev', stop: 'make stop' } } }] }]);
    await c.change([{ canvas: 'shop', change: [{ repo: 'web', set: { clones: null, settings: { checks: ['c'], setup: null, app: { run: 'bun start' } } } }] }]);
    expect(readConfigFile(file)).toEqual([{ name: 'Shop', repos: [{ path: web, settings: { checks: ['c'], app: { run: 'bun start', stop: 'make stop' } } }] }]);
    // a field there is none of is refused as in the dialog
    expect((await c.check(await c.changed([{ canvas: 'shop', change: [{ repo: web, set: { klones: 3 } }] }]))).problems.map((p) => p.code)).toEqual(['invalid']);
  });

  test('a canvas is renamed with its cards, added, deleted; a repository moves to another', async () => {
    const c = open([{ name: 'Shop', repos: [{ path: web }, { path: api }] }, { name: 'Notes', repos: [{ path: docs }] }]);
    expect(await c.changed([{ canvas: 'shop', name: 'Store', remove: ['api'] }, { canvas: 'notes', add: [{ path: api }] }])).toEqual([
      { name: 'Store', id: 'shop', repos: [{ path: web }] },
      { name: 'Notes', repos: [{ path: docs }, { path: api }] },
    ]);
    expect(await c.changed([{ name: 'Api', add: [{ path: api }] }], ['notes'])).toEqual([{ name: 'Shop', repos: [{ path: web }, { path: api }] }, { name: 'Api', repos: [{ path: api }] }]);
  });

  test('a canvas or repository that is not there is refused with those that are', async () => {
    const c = open([{ name: 'Shop', repos: [{ path: web }] }]);
    await expect(c.changed([{ canvas: 'store', add: [{ path: api }] }])).rejects.toThrow('no canvas store (there are: shop)');
    await expect(c.changed([{ canvas: 'shop', remove: [api] }])).rejects.toThrow(`no repository ${api} on shop (there are: ${web})`);
    await expect(c.changed([{ canvas: 'shop', name: 'x' }], ['shop'])).rejects.toThrow('both changed and deleted');
  });

  test('two changes, the second worked out before the first is saved, are both saved', async () => {
    const c = open([{ name: 'Shop', repos: [{ path: web }] }]);
    await Promise.all([c.change([{ canvas: 'shop', add: [{ path: api }] }]), c.change([{ canvas: 'shop', add: [{ path: docs }] }])]);
    expect(readConfigFile(file)[0]!.repos.map((r) => r.path)).toEqual([web, api, docs]);
  });
});

describe('the configuration as the Coordinator reads it', () => {
  const script = `console.log(${JSON.stringify('x'.repeat(50_000))});\n`;

  test("leaves the text of the repositories' scripts out, and names their files", async () => {
    web = gitRepo(join(dir, 'shop-web'), { '.obeya/settings.json': JSON.stringify({ app: { stop: 'node .obeya/app.mjs stop' } }), '.obeya/app.mjs': script, '.claude/hooks/check.sh': script });
    const c = open([{ name: 'Shop', repos: [{ path: web }] }, { name: 'Api', repos: [{ path: api }] }]);
    const summary = configSummary(c.view(), await c.checkSaved());
    expect(JSON.stringify(summary).length).toBeLessThan(5000);
    const bytes = script.trimEnd().length;
    expect(summary.resolved[0]!.repos[0]!).toMatchObject({
      path: web,
      trust: [
        { group: 'app', commands: ['app.stop: node .obeya/app.mjs stop'], files: [{ file: '.obeya/app.mjs', change: 'new', bytes, hash: expect.any(String) }] },
        { group: 'claude', files: [{ file: '.claude/hooks/check.sh', change: 'new', bytes, hash: expect.any(String) }] },
      ],
    });
    expect(summary.problems).toEqual([{ code: 'untrusted', canvas: 'shop', repo: web, detail: expect.stringContaining(`.obeya/app.mjs (new, ${bytes} bytes)`) }]);
    // the dialog still gets the text to show
    expect((await c.checkSaved()).resolved[0]!.repos[0]!.trust!.now.app!.program!['.obeya/app.mjs']).toHaveLength(bytes);
  });

  test('for one canvas or repository: that alone, with its values', async () => {
    const c = open([{ name: 'Shop', repos: [{ path: web }, { path: api }] }, { name: 'Notes', repos: [{ path: docs }] }]);
    const checked = await c.checkSaved();
    expect(configSummary(c.view(), checked).resolved[0]!.repos[0]).not.toHaveProperty('values');
    const shop = configSummary(c.view(), checked, { canvas: 'shop' });
    expect(shop.canvases).toEqual([{ name: 'Shop', repos: [{ path: web }, { path: api }] }]);
    expect(shop.resolved.map((r) => r!.repos.map((x) => [x.id, 'values' in x]))).toEqual([[['web', true], ['api', true]]]);
    expect(configSummary(c.view(), checked, { repo: api }).canvases).toEqual([{ name: 'Shop', repos: [{ path: api }] }]);
    expect(() => configSummary(c.view(), checked, { canvas: 'store' })).toThrow('no canvas store');
    expect(() => configSummary(c.view(), checked, { repo: 'nowhere' })).toThrow('no repository nowhere');
  });
});

describe('what git read of a repository stands until it changes', () => {
  const read = async () => (await readRepos([{ path: web }])).repos.get(web)!.read!;

  test('a commit, a remote and another branch checked out are seen; what a caller does with its own is not', async () => {
    (await read()).info.branch = 'changed by a caller';
    expect((await read()).info).toMatchObject({ branch: 'main', remote: null });
    mkdirSync(join(web, '.obeya'));
    writeFileSync(join(web, '.obeya/settings.json'), '{"checks":["bun test"]}');
    git(web, 'add', '.');
    git(web, 'commit', '--quiet', '-m', 'settings');
    expect((await read()).shared.settings).toEqual({ checks: ['bun test'] });
    git(web, 'remote', 'add', 'origin', 'https://github.com/example/web.git');
    expect((await read()).info.remote).toBe('https://github.com/example/web.git');
    git(web, 'remote', 'add', 'upstream', api);
    git(web, 'fetch', '--quiet', 'upstream');
    expect((await read()).info.upstream).toBe('upstream/main');
    git(web, 'branch', '-m', 'main', 'trunk');
    expect((await read()).info.branch).toBe('trunk');
  });

  test("a change in a file that the owner's or the repository's git configuration includes is seen", async () => {
    const [global, included, nested] = [join(dir, 'gitconfig'), join(dir, 'work.inc'), join(dir, 'nested.inc')];
    const at = (host: string) => `[url "https://${host}/"]\n\tinsteadOf = forge:\n`;
    writeFileSync(global, `[user]\n\tname = path\n[includeIf "gitdir:${dir.replaceAll('\\', '/')}/"] ; the work repositories\n\tpath = "work.inc" # beside this file\n`);
    writeFileSync(included, '[include]\n\tpath = nested.inc\n');
    writeFileSync(nested, at('one.example.com'));
    const before = process.env.GIT_CONFIG_GLOBAL;
    process.env.GIT_CONFIG_GLOBAL = global;
    try {
      git(web, 'remote', 'add', 'origin', 'forge:acme/web.git');
      const remote = async () => (await read()).info.remote;
      expect(await remote()).toBe(git(web, 'remote', 'get-url', 'origin').trim());
      writeFileSync(nested, at('two.example.com'));
      expect(await remote()).toBe(git(web, 'remote', 'get-url', 'origin').trim());
      writeFileSync(included, '');
      expect(await remote()).toBe('forge:acme/web.git');
      // relative to the repository's own configuration, in .git
      git(web, 'config', 'include.path', '../own.inc');
      writeFileSync(join(web, 'own.inc'), at('three.example.com'));
      expect(await remote()).toBe('https://three.example.com/acme/web.git');
      writeFileSync(join(web, 'own.inc'), at('four.example.com'));
      expect(await remote()).toBe('https://four.example.com/acme/web.git');
    } finally {
      if (before === undefined) delete process.env.GIT_CONFIG_GLOBAL;
      else process.env.GIT_CONFIG_GLOBAL = before;
    }
  });
});

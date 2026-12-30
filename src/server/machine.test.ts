import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import type { MachineView } from '../core/types';
import { CLONES } from '../core/config';
import { Board } from './board';
import type { CanvasRuntime } from './canvas';
import { Config } from './config';
import { Store } from './db';
import { claudeToken, sh } from './hosts';
import { Harnesses } from './harnesses';
import { cloneName, machineHint, MachineSetup, openCommand, runnable, updateCodex, WELCOME_FILE, welcome } from './machine';
import { claudeExecutable, runClaudeHere } from './claude';
import { fakeProgram, gitRepo, gitSh, hearing, ownGlobalGitConfig, removeDir } from './testing';
import { VoiceSetup } from './voice-setup';
import { git } from './git';

let dir: string;
let home: string;
let bin: string;
let store: Store;
/** The configurations the running canvases took over, as the test's Config handed them on. */
let applied: string[][];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-machine-'));
  home = join(dir, 'home');
  bin = join(dir, 'bin');
  mkdirSync(home);
  mkdirSync(bin);
  store = new Store(':memory:');
  applied = [];
});
afterEach(() => removeDir(dir));

/** A program on the test's PATH that answers as the script says; its path. */
const fake = (name: string, script: string) => fakeProgram(bin, name, script);

/** A program's path as a POSIX shell's word, the way the Linux machine of these tests shows it: in single quotes where it holds what the shell would read otherwise (a Windows temp path's backslashes). */
const word = (path: string) => (/^[\w@%+=:,./~-]+$/.test(path) ? path : sh(path));

const config = () =>
  new Config({
    file: join(home, 'canvases.json'),
    source: 'file',
    started: [],
    store,
    running: () => [],
    server: { port: 4417, home, permissionMode: 'auto' },
    apply: (_, ids) => void applied.push(ids.map((id) => id ?? '?')),
  });

const setup = (o: { compiled?: boolean; env?: Record<string, string> } = {}) =>
  new MachineSetup({ home, config: config(), env: { PATH: bin, ...o.env }, platform: 'linux', arch: 'x64', compiled: o.compiled ?? true });

const section = (v: MachineView, id: string) => v.sections.find((s) => s.id === id)!;

describe('what Obeya needs on this machine', () => {
  test('reauthenticates even when auth status still reports a login', async () => {
    const claude = fake('claude', 'case "$1" in --version) echo "2.1.300 (Claude Code)";; auth) echo \'{"loggedIn":true,"email":"ada@example.com"}\';; esac');
    const machine = setup();
    expect(section(await machine.view(), 'needed').items.find((i) => i.id === 'claudeLogin')).toMatchObject({ state: 'ok' });
    // No terminal on this PATH: a valid login action returns the manual-command fallback.
    expect(await machine.login({ section: 'needed', id: 'claudeLogin' })).toEqual({ opened: false, command: `${word(claude)} auth login` });
    await expect(machine.login({ section: 'needed', id: 'git' })).rejects.toThrow();
  });

  test('a session on a token gets a new one: claude setup-token, its token kept for the sessions from then on', async () => {
    const claude = fake('claude', 'case "$1" in --version) echo "2.1.300 (Claude Code)";; auth) echo \'{"loggedIn":true,"authMethod":"oauth_token"}\';; esac');
    const env: Record<string, string> = { PATH: bin, CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-old' };
    const machine = new MachineSetup({ home, config: config(), env, platform: 'linux', arch: 'x64', compiled: true });
    expect(await machine.login({ section: 'needed', id: 'claudeLogin', token: true })).toEqual({ opened: false, command: `${word(claude)} setup-token` });
    await expect(machine.login({ section: 'needed', id: 'gh', token: true })).rejects.toThrow();
    expect(() => machine.saveToken({ token: 'two words' })).toThrow();
    expect(() => machine.saveToken({ token: ' ' })).toThrow();
    expect(machine.saveToken({ token: ' sk-ant-oat01-new\n' })).toEqual({ saved: true });
    expect(readFileSync(join(home, 'claude-token'), 'utf8')).toBe('sk-ant-oat01-new\n');
    // Windows has no such modes: a file in the user's profile is the user's
    if (process.platform !== 'win32') expect(statSync(join(home, 'claude-token')).mode & 0o777).toBe(0o600);
    expect(claudeToken(home, {})).toBe('sk-ant-oat01-new');
    // this machine runs on the token: its sessions from now on take the new one
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('sk-ant-oat01-new');
  });

  test('a token kept for the hosts leaves a machine on its own login on that login', () => {
    const env: Record<string, string> = { PATH: bin };
    new MachineSetup({ home, config: config(), env, platform: 'linux', arch: 'x64' }).saveToken({ token: 'sk-ant-oat01-new' });
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
  });

  test('finds Claude Code, its login, git and gh, and says what is missing with how to get it', async () => {
    fake('claude', 'case "$1" in --version) echo "2.1.300 (Claude Code)";; auth) echo \'{"loggedIn": false}\'; exit 1;; esac');
    fake('git', 'case "$1" in --version) echo "git version 2.45.0";; config) exit 1;; esac');
    const v = await setup().view();
    expect(section(v, 'needed').items).toEqual([
      { id: 'claude', state: 'ok', found: '2.1.300' },
      { id: 'claudeLogin', state: 'missing', install: { commands: ['claude auth login'] }, act: 'login' },
      // Codex could stand in for Claude Code: neither is ready, so Claude Code is the one asked for
      { id: 'codex', state: 'missing', install: { commands: ['npm install -g @openai/codex'], url: 'https://developers.openai.com/codex/cli' }, or: true },
      { id: 'codexLogin', state: 'missing', or: true },
      // Gemini likewise, by Antigravity's installer
      { id: 'gemini', state: 'missing', install: { commands: ['curl -fsSL https://antigravity.google/cli/install.sh | bash'], url: 'https://antigravity.google/docs/install' }, act: 'install', or: true },
      { id: 'geminiLogin', state: 'missing', or: true },
      // OpenCode too, which needs no login of its own
      { id: 'opencode', state: 'missing', install: { commands: ['npm install -g @opencode/cli'], url: 'https://opencode.ai/docs' }, or: true },
      { id: 'git', state: 'ok', found: '2.45.0' },
      expect.objectContaining({ id: 'gitUser', state: 'missing', act: 'identity' }),
    ]);
    // gh is not there: its command for this Linux, run by hand; the login waits for it
    const pr = section(v, 'pr').items;
    expect(pr[0]).toMatchObject({ id: 'gh', state: 'missing', install: { url: 'https://cli.github.com' } });
    expect(pr[0]!.act).toBeUndefined();
    expect(pr[1]).toEqual({ id: 'ghLogin', state: 'missing' });
    expect(v.checkedClaude).toMatch(/^\d+\.\d+\.\d+$/);
    // what demos need is checked too; without a voice check there is no voice section
    expect(v.sections.map((s) => s.id)).toEqual(['needed', 'pr', 'demos']);
  });

  test('offers the official installer for a missing Claude Code, and the logins once logged in', async () => {
    fake('git', 'case "$1" in --version) echo "git version 2.45.0";; config) echo "Ada";; esac');
    fake('gh', 'case "$1" in --version) echo "gh version 2.60.0 (2024-10-01)";; auth) echo "  ✓ Logged in to github.com account ada (keyring)";; esac');
    // not where the official installer puts it either
    const v = await setup({ env: { OBEYA_CLAUDE: join(dir, 'none', 'claude') } }).view();
    const needed = section(v, 'needed').items;
    expect(needed[0]).toMatchObject({ id: 'claude', state: 'missing', install: { commands: ['curl -fsSL https://claude.ai/install.sh | bash'] }, act: 'install' });
    expect(needed[1]).toEqual({ id: 'claudeLogin', state: 'missing' });
    expect(needed[8]).toEqual({ id: 'gitUser', state: 'ok', found: 'Ada <Ada>' });
    expect(section(v, 'pr').items).toEqual([
      { id: 'gh', state: 'ok', found: '2.60.0' },
      { id: 'ghLogin', state: 'ok', found: 'ada' },
    ]);
  });

  test("Codex with its login is enough without Claude Code; its login opens a terminal like Claude's", async () => {
    fake('codex', 'case "$1" in --version) echo "codex-cli 0.159.2";; login) echo "Logged in using ChatGPT" >&2;; esac');
    fake('git', 'case "$1" in --version) echo "git version 2.45.0";; config) echo "Ada";; esac');
    const harnesses = new Harnesses({ cwd: home, codexModels: async () => [] });
    const machine = new MachineSetup({ home, config: config(), env: { PATH: bin, OBEYA_CLAUDE: join(dir, 'none', 'claude') }, platform: 'linux', arch: 'x64', compiled: true, harnesses });
    const needed = section(await machine.view(), 'needed').items;
    expect(needed.slice(0, 4)).toEqual([
      expect.objectContaining({ id: 'claude', state: 'missing', or: true }),
      { id: 'claudeLogin', state: 'missing', or: true },
      { id: 'codex', state: 'ok', found: '0.159.2' },
      { id: 'codexLogin', state: 'ok', found: 'ChatGPT' },
    ]);
    // what the agents run on when the owner chose nothing
    expect(harnesses.ready('codex')).toBe(true);
    expect(harnesses.ready('claude')).toBe(false);
    expect(harnesses.preferred()).toBe('codex');
    const codex = fake('codex', 'case "$1" in --version) echo "codex-cli 0.159.2";; login) echo "Not logged in" >&2; exit 1;; esac');
    const out = section(await machine.view(), 'needed').items;
    expect(out.find((i) => i.id === 'codexLogin')).toEqual({ id: 'codexLogin', state: 'missing', install: { commands: ['codex login'] }, act: 'login', or: true });
    expect(await machine.login({ section: 'needed', id: 'codexLogin' })).toEqual({ opened: false, command: `${word(codex)} login` });
    expect(harnesses.preferred()).toBe('claude');
  });

  test("from the checkout, the agents' Claude Code is the Agent SDK's, unless the machine's own is newer", async () => {
    const machine = setup({ compiled: false });
    try {
      const v = await machine.view();
      expect(section(v, 'needed').items[0]).toEqual({ id: 'claude', state: 'ok', found: `${v.checkedClaude} (Agent SDK)` });
      expect(claudeExecutable({ PATH: bin }, false)).toBeUndefined();
      const [major, minor, patch] = v.checkedClaude.split('.').map(Number);
      const own = (version: string) => fake('claude', `case "$1" in --version) echo "${version} (Claude Code)";; auth) echo '{"loggedIn":true}';; esac`);
      const claude = own(`${major}.${minor}.${patch! + 1}`);
      expect(section(await machine.view(), 'needed').items[0]).toEqual({ id: 'claude', state: 'ok', found: `${major}.${minor}.${patch! + 1}` });
      expect(claudeExecutable({ PATH: bin }, false)).toBe(claude);
      // one older than the SDK's: the SDK's again
      own(`${major}.${minor}.${patch! - 1}`);
      expect(section(await machine.view(), 'needed').items[0]).toEqual({ id: 'claude', state: 'ok', found: `${v.checkedClaude} (Agent SDK)` });
      expect(claudeExecutable({ PATH: bin }, false)).toBeUndefined();
    } finally {
      runClaudeHere(undefined);
    }
  });

  test('installs at a click only what needs no password', () => {
    const brew = fake('brew', 'exit 0');
    const env = { PATH: bin };
    expect(runnable('curl -LsSf https://astral.sh/uv/install.sh | sh', env, 'linux')).toEqual(['sh', '-c', 'curl -LsSf https://astral.sh/uv/install.sh | sh']);
    expect(runnable('irm https://claude.ai/install.ps1 | iex', env, 'win32')).toEqual(['powershell', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', 'irm https://claude.ai/install.ps1 | iex']);
    expect(runnable('brew install gh', env, 'darwin')).toEqual([brew, 'install', 'gh']);
    expect(runnable('sudo apt install gh', env, 'linux')).toBeNull();
    // winget is not on this PATH
    expect(runnable('winget install --id GitHub.cli -e', env, 'win32')).toBeNull();
  });

  test('says how to install git and gh on each platform', () => {
    expect(machineHint('git', 'darwin', null, false).commands).toEqual(['xcode-select --install']);
    expect(machineHint('git', 'darwin', null, true).commands).toEqual(['brew install git']);
    expect(machineHint('gh', 'win32', null, false).commands).toEqual(['winget install --id GitHub.cli -e']);
    expect(machineHint('gh', 'linux', 'pacman', false).commands).toEqual(['sudo pacman -S github-cli']);
    expect(machineHint('git', 'linux', null, false).commands).toEqual([]);
    expect(machineHint('claude', 'win32', null, false).commands).toEqual(['irm https://claude.ai/install.ps1 | iex']);
  });

  test('on Windows, every check reads the PATH from the registry again: git installed by hand is found at once', async () => {
    const later = join(dir, 'Git', 'cmd');
    // the registry's PATH, as PowerShell reads it
    fake('powershell', `echo "C:\\Windows;${later}"`);
    const machine = new MachineSetup({ home, config: config(), env: { PATH: bin }, platform: 'win32', arch: 'x64', compiled: true });
    expect(section(await machine.view(), 'needed').items.find((i) => i.id === 'git')).toMatchObject({ state: 'missing' });
    // the owner installs git by hand and comes back to the window
    mkdirSync(later, { recursive: true });
    fakeProgram(later, 'git', 'case "$1" in --version) echo "git version 2.51.0.windows.1";; config) echo Ada;; esac');
    expect(section(await machine.view(), 'needed').items.find((i) => i.id === 'git')).toEqual({ id: 'git', state: 'ok', found: '2.51.0.windows.1' });
  });

  test('lists uv above the speech recognition, whose installation waits for it', async () => {
    const voice = new VoiceSetup({ home, local: hearing(''), env: { PATH: bin } });
    const machine = new MachineSetup({ home, config: config(), voice, env: { PATH: bin }, platform: 'linux', arch: 'x64', compiled: true });
    const items = section(await machine.view(), 'voice').items;
    expect(items.map((i) => i.id)).toEqual(['uv', 'recognition', 'ffmpeg']);
    expect(items[0]).toMatchObject({ state: 'missing', act: 'install' });
    expect(items[1]).toMatchObject({ state: 'later', waits: 'uv', found: 'Parakeet Ultra' });
    expect(items[1]!.act).toBeUndefined();
    await expect(machine.install({ section: 'voice', id: 'recognition' })).rejects.toThrow('does not install recognition');
    await expect(voice.install()).rejects.toThrow('uv');
    // with uv there, the recognition installs at a click
    fake('uv', 'case "$1" in --version) echo "uv 0.9.2";; *) exit 1;; esac');
    const recognition = section(await machine.view(), 'voice').items.find((i) => i.id === 'recognition')!;
    expect(recognition).toMatchObject({ state: 'later', act: 'install' });
    expect(recognition.waits).toBeUndefined();
  }, 30_000);

  test("sets git's name and e-mail as the owner gives them", async () => {
    const log = join(dir, 'git.log');
    fake('git', `echo "$@" >> '${log}'; case "$1" in --version) echo "git version 2.45.0";; config) [ $# -gt 3 ] || exit 1;; esac`);
    await setup().identity({ name: ' Ada Lovelace ', email: 'ada@example.com' });
    expect(readFileSync(log, 'utf8')).toContain('config --global user.name Ada Lovelace\nconfig --global user.email ada@example.com\n');
  });
});

describe('the first canvas', () => {
  const globalGit = ownGlobalGitConfig();

  test('a repository folder becomes a canvas whose workers use worktrees, and Obeya runs it at once', async () => {
    const repo = gitRepo(join(dir, 'shop'));
    git(repo, 'branch', '-m', 'master');
    const out = await setup().canvas({ path: repo });
    expect(out).toEqual({ canvas: 'shop', branch: 'master', opens: true });
    expect(applied).toEqual([['shop']]);
    expect(JSON.parse(readFileSync(join(home, 'canvases.json'), 'utf8'))).toEqual([{ repos: [{ path: repo }] }]);
    expect(readFileSync(join(home, WELCOME_FILE), 'utf8')).toBe('shop');
  });

  test('a repository whose settings say clones gets clones', async () => {
    const repo = gitRepo(join(dir, 'shop'), { 'README.md': 'hi\n', '.obeya/settings.json': '{ "workspaces": "clones" }\n' });
    await setup().canvas({ path: repo });
    expect(JSON.parse(readFileSync(join(home, 'canvases.json'), 'utf8'))).toEqual([{ repos: [{ path: repo, clones: CLONES }] }]);
  });

  test('says of a folder before it is saved whether it holds a repository, and its main branch', async () => {
    const repo = gitRepo(join(dir, 'shop'));
    git(repo, 'branch', '-m', 'master');
    mkdirSync(join(dir, 'empty'));
    expect(await setup().folder({ path: `${repo}/` })).toEqual({ branch: 'master' });
    expect(await setup().folder({ path: join(dir, 'empty') })).toEqual({ folder: true });
    expect(await setup().folder({ path: join(dir, 'nirgends') })).toEqual({});
  });

  test('a folder without a repository is refused', async () => {
    mkdirSync(join(dir, 'empty'));
    await expect(setup().canvas({ path: join(dir, 'empty') })).rejects.toMatchObject({ code: 'notRepo' });
    expect(existsSync(join(home, 'canvases.json'))).toBe(false);
  });

  test('a folder without git becomes a canvas of its own kind, where the owner keeps it without git', async () => {
    const docs = join(dir, 'Dokumente');
    mkdirSync(docs);
    writeFileSync(join(docs, 'Scan.pdf'), '%PDF');
    expect(await setup().canvas({ path: docs, git: false })).toEqual({ canvas: 'dokumente', branch: '', opens: true });
    expect(JSON.parse(readFileSync(join(home, 'canvases.json'), 'utf8'))).toEqual([{ repos: [{ path: docs, git: false }] }]);
    expect(existsSync(join(docs, '.git'))).toBe(false);
  });

  test('a folder without git becomes a canvas once git is set up there', async () => {
    const shop = join(dir, 'shop');
    mkdirSync(join(shop, 'node_modules'), { recursive: true });
    writeFileSync(join(shop, 'node_modules', 'x.js'), '');
    writeFileSync(join(shop, 'app.ts'), '');
    // the name and e-mail the assistant's step for them set
    globalGit('[user]\n\tname = Ada\n\temail = ada@example.com\n[init]\n\tdefaultBranch = main\n');
    const s = setup();
    expect(s.gitPreview({ path: shop })).toMatchObject({ files: 2, ignored: ['node_modules/'] });
    expect(s.gitSetup({ path: shop })).toEqual({ branch: 'main' });
    expect(await s.canvas({ path: shop })).toMatchObject({ canvas: 'shop', branch: 'main' });
  });

  test('a clone goes into a folder of its name and becomes the canvas', async () => {
    const origin = gitRepo(join(dir, 'origin', 'shop'));
    // git for the clone, and none of the runner's other programs: each view looks at the whole
    // machine, whose Claude Code (the Agent SDK's, where none is installed) once took a busy runner
    // past the test's limit. On Windows also git's sh, which a local clone starts git-upload-pack
    // with: git puts it on the PATH by itself only where MSYSTEM is unset, and the runner's Git Bash
    // sets it
    const machine = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k))) as Record<string, string>;
    const tools = [dirname(Bun.which('git')!), ...(process.platform === 'win32' ? [dirname(gitSh())] : [])];
    const s = setup({ env: { ...machine, PATH: [bin, ...tools].join(delimiter), OBEYA_CLAUDE: join(dir, 'none', 'claude') } });
    await s.canvas({ clone: origin, into: join(dir, 'code') });
    await s.done();
    const v = await s.view();
    expect(v.job).toMatchObject({ kind: 'clone', running: false, canvas: 'shop', branch: 'main', opens: true });
    expect(existsSync(join(dir, 'code', 'shop', '.git'))).toBe(true);
    // the folder is there now: a second clone into it is refused
    await expect(setup().canvas({ clone: origin, into: join(dir, 'code') })).rejects.toMatchObject({ code: 'cloneTarget' });
  });

  test('a repository without a commit gets its first one before it becomes a canvas', async () => {
    const shop = join(dir, 'shop');
    mkdirSync(shop);
    git(shop, 'init', '--quiet', '--initial-branch=trunk');
    writeFileSync(join(shop, 'app.ts'), '');
    globalGit('[user]\n\tname = Ada\n\temail = ada@example.com\n');
    const s = setup();
    expect(await s.folder({ path: shop })).toEqual({ branch: 'trunk', empty: true });
    await expect(s.canvas({ path: shop })).rejects.toMatchObject({ code: 'noCommit' });
    expect(existsSync(join(home, 'canvases.json'))).toBe(false);
    expect(s.gitPreview({ path: shop })).toMatchObject({ repo: true, branch: 'trunk', files: 2 });
    expect(s.gitSetup({ path: shop })).toEqual({ branch: 'trunk' });
    expect(await s.canvas({ path: shop })).toMatchObject({ canvas: 'shop', branch: 'trunk' });
  });

  test('a clone of an empty repository gets its first commit on the branch the clone names', async () => {
    const origin = join(dir, 'origin', 'shop.git');
    mkdirSync(origin, { recursive: true });
    git(origin, 'init', '--quiet', '--bare', '--initial-branch=trunk');
    globalGit('[user]\n\tname = Ada\n\temail = ada@example.com\n');
    const machine = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^path$/i.test(k))) as Record<string, string>;
    const tools = [dirname(Bun.which('git')!), ...(process.platform === 'win32' ? [dirname(gitSh())] : [])];
    const s = setup({ env: { ...machine, PATH: [bin, ...tools].join(delimiter), OBEYA_CLAUDE: join(dir, 'none', 'claude') } });
    await s.canvas({ clone: origin, into: join(dir, 'code') });
    await s.done();
    const clone = join(dir, 'code', 'shop');
    expect((await s.view()).job).toMatchObject({ kind: 'clone', running: false, canvas: 'shop', branch: 'trunk' });
    expect(git(clone, 'ls-tree', '--name-only', 'trunk')).toBe('.gitignore');
  });

  test('names a clone after its repository', () => {
    expect(cloneName('owner/shop')).toBe('shop');
    expect(cloneName('https://github.com/owner/shop.git')).toBe('shop');
    expect(cloneName('git@github.com:owner/shop.git')).toBe('shop');
    expect(cloneName('/srv/git/shop/')).toBe('shop');
  });

  test('the canvas the assistant created gets one first card that says what to try; in an empty repository, to describe what to build', async () => {
    const first = async (path: string) => {
      const id = `c${Math.random().toString(36).slice(2, 8)}`;
      const board = new Board(store, { id, name: 'Shop', repos: [{ id: 'shop', name: 'Shop', path, branch: 'main' }] }, () => ({ docs: [], dirs: [] }));
      const canvas = { id, board } as unknown as CanvasRuntime;
      writeFileSync(join(home, WELCOME_FILE), id);
      await Promise.all([welcome(home, [canvas]), welcome(home, [canvas])]);
      expect(existsSync(join(home, WELCOME_FILE))).toBe(false);
      return { titles: board.snapshot().items.filter((i) => i.kind === 'task').map((c) => c.title), t: board.t };
    };
    const shop = await first(gitRepo(join(dir, 'shop'), { 'README.md': 'Shop\n', 'src/shop.ts': 'export {};\n' }));
    expect(shop.titles).toEqual([shop.t.welcome.title]);
    // a folder counts as work whatever its name
    const agents = await first(gitRepo(join(dir, 'agents'), { 'README.md': 'Agents\n', 'agents/main.py': 'print(1)\n' }));
    expect(agents.titles).toEqual([agents.t.welcome.title]);
    // a README, a licence and git's own files are not yet anything to change
    const fresh = await first(gitRepo(join(dir, 'fresh'), { 'README.md': '# Fresh\n', LICENSE: 'MIT\n', '.gitignore': 'dist/\n' }));
    expect(fresh.titles).toEqual([fresh.t.welcomeEmpty.title]);
    // nor is a repository without a single commit
    const unborn = join(dir, 'unborn');
    mkdirSync(unborn);
    git(unborn, 'init', '--quiet', '-b', 'main');
    expect((await first(unborn)).titles).toEqual([fresh.t.welcomeEmpty.title]);
  });
});

describe("updating this machine's Codex", () => {
  test('runs `codex update` where Codex has it, and tells its output', async () => {
    fake('codex', `case "$1 $2" in "update --help") echo "Update Codex to the latest version";; "update ") echo "Updating Codex via npm"; echo updated > ${JSON.stringify(join(dir, 'updated'))};; esac`);
    const lines: string[] = [];
    await updateCodex((l) => lines.push(l), { PATH: [bin, '/usr/bin', '/bin'].join(delimiter) });
    expect([readFileSync(join(dir, 'updated'), 'utf8').trim(), lines]).toEqual(['updated', ['Updating Codex via npm']]);
    fake('codex', 'case "$1 $2" in "update --help") echo "Update Codex to the latest version";; *) echo "Error: no network" >&2; exit 1;; esac');
    await expect(updateCodex(() => {}, { PATH: [bin, '/usr/bin', '/bin'].join(delimiter) })).rejects.toThrow('exited with 1: Error: no network');
  });
});

describe('opening a file on this machine', () => {
  test('Explorer gets the path in quotes and `/select,` outside them, so a path with spaces or commas shows its own folder', () => {
    const file = 'C:\\Club\\00 Outbox\\Report, 2025.pdf';
    expect(openCommand(file, true, 'win32')).toEqual({ argv: ['explorer.exe', `/select,"${file}"`], verbatim: true });
    expect(openCommand(file, false, 'win32')).toEqual({ argv: ['explorer.exe', `"${file}"`], verbatim: true });
  });

  test('Finder selects the file, Linux opens its folder, both with the path as an argument of its own', () => {
    expect(openCommand('/club/00 Outbox/report.pdf', true, 'darwin')).toEqual({ argv: ['open', '-R', '/club/00 Outbox/report.pdf'], verbatim: false });
    expect(openCommand('/club/00 Outbox/report.pdf', false, 'darwin')).toEqual({ argv: ['open', '/club/00 Outbox/report.pdf'], verbatim: false });
    if (process.platform !== 'win32') expect(openCommand('/club/00 Outbox/report.pdf', true, 'linux')).toEqual({ argv: ['xdg-open', '/club/00 Outbox'], verbatim: false });
  });
});

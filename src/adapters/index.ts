import { defaultBranchCommit, isFolder } from '../server/branches';
import { onGitHub } from '../server/repo';
import { type AppProgram, type ClaudeFile, isNested, SHARED_FIELDS, type NESTED_SETTINGS, type NestedSetting, type RepoSettings, type RepoValues, type SharedSettings } from '../core/config';
import { gitTry } from '../server/git';
import { type ReadFile, readProgram } from '../server/app-program';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { generic } from './generic';
import { checkShared } from './schema';
import type { RepoAdapter, RepoInfo } from './types';
import { messageOf } from '../core/text';

/** Where a repository kept an adapter module before its settings said it all (`hasAdapterModule`). */
export const REPO_ADAPTER_DIR = '.obeya/adapter';

/** Obeya's defaults for the repository: what it runs on where its settings say nothing. */
export const defaultsFor = (repo: RepoInfo): RepoAdapter => ({ ...generic, land: detectedLand(repo), ...(repo.upstream ? { upstream: repo.upstream } : {}) });

/**
 * How work lands where the settings do not say: through pull requests where `origin` is on GitHub
 * (`onGitHub`), else on the main branch of the checkout, since a pull request needs somewhere to go.
 */
export const detectedLand = (repo: RepoInfo): RepoAdapter['land'] => (repo.remote && onGitHub(repo.remote) ? 'pr' : 'main');

/** The fields of the settings read each time they are asked for: all but `workspaces`. */
const LIVE = SHARED_FIELDS.filter((f) => f !== 'workspaces');

/**
 * The repository's settings (`RepoSettings`: its `.obeya/settings.json` with this machine's in
 * front) in front of the defaults, each read from `settings` whenever it is asked for, so that a
 * changed value applies without a restart. `workspaces` is read once: clones or worktrees are set
 * up when the canvas starts. Clones the configuration names (`clones`) go before the setting.
 */
export function withSettings(a: RepoAdapter, settings: () => RepoSettings | undefined, clones = false): RepoAdapter {
  const set = settings()?.workspaces;
  const b: RepoAdapter = { ...a, workspaces: clones ? 'clones' : (set ?? a.workspaces) };
  for (const field of LIVE)
    Object.defineProperty(b, field, {
      enumerable: true,
      get: () => {
        const s = settings();
        if (isNested(field)) return s?.[field] || a[field] ? { ...a[field], ...s?.[field] } : undefined;
        return s?.[field] ?? a[field];
      },
    });
  return b;
}

/**
 * The repository's settings as they stand without this machine's, with where each comes from: its
 * `.obeya/settings.json` (`shared`), the clones the configuration names, detection, the defaults.
 */
export function repoValues(repo: RepoInfo, detected: string, clones = false, shared: SharedSettings = {}): RepoValues {
  const a = defaultsFor(repo);
  const value = <K extends Exclude<keyof SharedSettings, NestedSetting>, T>(v: T, field: K) =>
    shared[field] !== undefined
      ? { value: shared[field] as T, source: 'repository' as const }
      : { value: v, source: field === 'land' || (field === 'upstream' && !!v) ? ('detected' as const) : ('default' as const) };
  // a field of `app` or `demo` from the repository, else none
  const nested = <K extends NestedSetting, F extends (typeof NESTED_SETTINGS)[K][number], T>(k: K, f: F, none: T) => {
    const v = (shared[k] as Record<string, unknown> | undefined)?.[f];
    return v !== undefined ? { value: v as T, source: 'repository' as const } : { value: none, source: 'default' as const };
  };
  return {
    branch: { value: detected, source: 'detected' },
    land: value(a.land, 'land'),
    push: value(!!a.push, 'push'),
    upstream: value(a.upstream ?? '', 'upstream'),
    direct: value(!!a.direct, 'direct'),
    autoMerge: value(a.autoMerge, 'autoMerge'),
    checks: value(a.checks, 'checks'),
    askBefore: value(a.askBefore, 'askBefore'),
    setup: value(a.setup, 'setup'),
    planDocs: value(a.planDocs, 'planDocs'),
    softPaths: value(a.softPaths, 'softPaths'),
    workspaces: clones ? { value: 'clones', source: 'clones' } : value(a.workspaces, 'workspaces'),
    prNoise: value(a.prNoise, 'prNoise'),
    language: value(a.language, 'language'),
    app: { run: nested('app', 'run', ''), stop: nested('app', 'stop', ''), keep: nested('app', 'keep', '') },
    demo: { site: nested('demo', 'site', null), language: nested('demo', 'language', null) },
  };
}

/** Where a repository keeps its settings for everyone (`SharedSettings`), like `.vscode/settings.json`. */
export const REPO_SETTINGS_FILE = '.obeya/settings.json';

/** A repository's `.obeya/settings.json` as read: its settings that count, the file's own object, and what does not count. */
export interface SharedRead {
  settings?: SharedSettings;
  /** The object the file holds, every field as it is; none where there is no file or it is no JSON object. */
  raw?: Record<string, unknown>;
  problems: string[];
  /** The repository's own Claude Code configuration on the default branch, by file (`CLAUDE_PATHS`); none where it has none. */
  claude?: Record<string, ClaudeFile>;
  /** What of the repository its app commands (`app.stop`, `app.keep`) run, on the default branch; none where they run nothing of it, or in a folder without git, whose files are the agents' own. */
  program?: AppProgram;
  /** The git tree of `.obeya/` on the default branch, which its theme is read from (theme.ts); none where it has none, or the repository is a folder without git. */
  obeyaTree?: string;
}

/**
 * Where a repository keeps its own configuration of the agents' harnesses: an agent's session working
 * in it reads it and runs what it names outside the permission checks. Claude Code's (the hooks, MCP
 * servers and helpers of `.claude/settings.json`; the hooks and MCP servers of its skills, commands
 * and subagents; `.mcp.json`) and Antigravity's, which Gemini's sessions read (the hooks, MCP servers
 * and plugins of `.agents/` and the other names agy takes for it).
 */
export const CLAUDE_PATHS = ['.claude', '.mcp.json', '.agents', '.agent', '_agents', '_agent'];

/** Reads the text of a `.obeya/settings.json`: a field that is unknown or of the wrong type does not count, the rest does. */
export function parseShared(text: string): SharedRead {
  let made: unknown;
  try {
    made = JSON.parse(text);
  } catch (e) {
    return { problems: [`${REPO_SETTINGS_FILE} is no JSON: ${messageOf(e)}`] };
  }
  if (!made || typeof made !== 'object' || Array.isArray(made)) return { problems: [`${REPO_SETTINGS_FILE} holds no JSON object`] };
  const raw = made as Record<string, unknown>;
  const { settings, problems } = checkShared(raw);
  return { settings, raw, problems: problems.map((p) => `${REPO_SETTINGS_FILE}, ${p}`) };
}

/**
 * The repository's `.obeya/settings.json` as its default branch has it (`defaultBranchCommit`),
 * not as the checkout has it, which is on a card's branch most of the time; nothing where the
 * default branch has no such file.
 */
export async function readShared(repoPath: string): Promise<SharedRead> {
  if (isFolder(repoPath)) return readSharedFiles(repoPath);
  return readSharedAt(repoPath, (await defaultBranchCommit(repoPath)).commit);
}

/** `readShared` of a folder without git: its `.obeya/settings.json` and Claude Code configuration as the folder has them. */
export function readSharedFiles(dir: string): SharedRead {
  const file = join(dir, REPO_SETTINGS_FILE);
  const read: SharedRead = existsSync(file) ? parseShared(readFileSync(file, 'utf8')) : { problems: [] };
  const files: string[] = [];
  const add = (rel: string) => {
    const abs = join(dir, rel);
    try {
      if (statSync(abs).isDirectory()) for (const name of readdirSync(abs)) add(`${rel}/${name}`);
      else files.push(rel);
    } catch {}
  };
  for (const p of CLAUDE_PATHS) add(p);
  if (!files.length) return read;
  const claude = Object.fromEntries(
    files.sort().map((f) => {
      const text = readFileSync(join(dir, f), 'utf8');
      return [f, { id: Bun.hash(text).toString(16), text }];
    }),
  );
  return { ...read, claude };
}

/** `readShared` of the repository at `cwd` at `commit`, with its Claude Code configuration beside it. */
export async function readSharedAt(cwd: string, commit: string): Promise<SharedRead> {
  const [text, listed, tree] = await Promise.all([
    gitTry(cwd, 'cat-file', 'blob', `${commit}:${REPO_SETTINGS_FILE}`),
    gitTry(cwd, 'ls-tree', '-r', '-z', commit, '--', ...CLAUDE_PATHS),
    gitTry(cwd, 'rev-parse', '--verify', '-q', `${commit}:.obeya`),
  ]);
  const read = await withProgram({ ...(text != null ? parseShared(text) : { problems: [] }), ...(tree ? { obeyaTree: tree } : {}) }, filesAt(cwd, commit));
  // `<mode> <type> <object>\t<path>`: a blob's text is read (trimmed, for reading: its object tells
  // contents apart), a submodule's commit stands for what it holds
  const entries = (listed ?? '')
    .split('\0')
    .flatMap((e) => {
      const m = e.match(/^\S+ (\S+) (\S+)\t(.+)$/s);
      return m ? [{ type: m[1]!, id: m[2]!, file: m[3]! }] : [];
    })
    .sort((a, b) => (a.file < b.file ? -1 : 1));
  if (!entries.length) return read;
  const blobs = entries.filter((e) => e.type === 'blob');
  const texts = await Promise.all(blobs.map((e) => gitTry(cwd, 'cat-file', 'blob', e.id)));
  const claude = Object.fromEntries(
    entries.map((e) => [e.file, { id: e.id, text: e.type === 'blob' ? (texts[blobs.indexOf(e)] ?? '') : `(${e.type} ${e.id})` }]),
  );
  return { ...read, claude };
}

/** Reads the files of the repository at `cwd` as `commit` has them; a symlink is none, as in a workspace (`filesIn`). */
export const filesAt =
  (cwd: string, commit: string): ReadFile =>
  async (path) => {
    const [mode, , object] = ((await gitTry(cwd, 'ls-tree', '--full-tree', commit, '--', `:(literal)${path}`)) ?? '').split(/\s/);
    return mode?.startsWith('100') ? gitTry(cwd, 'cat-file', 'blob', object!) : null;
  };

/** `read` with what its app commands run of the repository, whose files `files` reads. */
async function withProgram(read: SharedRead, files: ReadFile): Promise<SharedRead> {
  const commands = [read.settings?.app?.stop, read.settings?.app?.keep].filter((c): c is string => !!c?.trim());
  if (!commands.length) return read;
  const { parts } = await readProgram(commands, files);
  return Object.keys(parts).length ? { ...read, program: parts } : read;
}

/** The `.obeya/settings.json` alone of the repository at `cwd` at `commit`, read as `readSharedAt` reads it. */
export async function readSettingsAt(cwd: string, commit: string): Promise<SharedRead> {
  const text = await gitTry(cwd, 'cat-file', 'blob', `${commit}:${REPO_SETTINGS_FILE}`);
  return text != null ? parseShared(text) : { problems: [] };
}

/**
 * Whether the repository at `cwd` still has a `.obeya/adapter/index.ts` at `commit`: a module that
 * said what its settings say now, which Obeya no longer reads (problem `adapterGone`).
 */
export async function hasAdapterModule(cwd: string, commit: string): Promise<boolean> {
  return (await gitTry(cwd, 'cat-file', '-e', `${commit}:${REPO_ADAPTER_DIR}/index.ts`)) != null;
}

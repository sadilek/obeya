// The Coordinator's view of the configuration and the changes it makes to it: what its `config`
// tool answers (the configuration without the text of the repositories' scripts, whole or for one
// canvas or repository) and what its `configure` changes of the saved canvases, without the list of
// all of them (design: Saving in docs/design/repositories-and-configuration.md).

import { resolve } from 'node:path';
import { type CanvasConfig, type ConfigChecked, type ConfigProblem, type ConfigView, type RepoConfig, type ResolvedCanvas } from '../core/config';
import { expandHome } from '../../plugin/skills/demo/lib/settings.ts';
import { BadRequest } from './board';
import { trustSummary } from './trust';

/** A change to the saved canvases: one of them, or a new one where `canvas` is left out. */
export interface CanvasChange {
  /** The canvas's id, or its name. */
  canvas?: string;
  /** A new name: the canvas keeps its id, and its cards with it. */
  name?: string;
  add?: RepoConfig[];
  /** `set` goes over the repository's entry as a JSON merge patch (`patched`). */
  change?: { repo: string; set: Record<string, unknown> }[];
  remove?: string[];
}

const isObject = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x);

/** `value` with `patch` over it, as JSON Merge Patch (RFC 7396) has it: objects field by field, null takes a field out, all else in place of what was there. */
function patched(value: unknown, patch: unknown): unknown {
  if (!isObject(patch)) return patch;
  const out: Record<string, unknown> = isObject(value) ? { ...value } : {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null) delete out[k];
    else out[k] = patched(out[k], v);
  }
  return out;
}

/** Whether `asked` names the repository: by its path, or by the id it has on its canvas. */
function names(asked: string, path: string, id: string | undefined): boolean {
  const at = (p: string) => (process.platform === 'win32' ? resolve(expandHome(p)).toLowerCase() : resolve(expandHome(p)));
  return asked === id || at(asked) === at(path);
}

/** The place of the canvas `asked` names, by its id, else by its name; -1 where none has it. */
function canvasAt(asked: string, canvases: CanvasConfig[], resolved: (ResolvedCanvas | null)[]): number {
  const byId = canvases.findIndex((c, i) => (resolved[i]?.id ?? c.id) === asked);
  return byId >= 0 ? byId : canvases.findIndex((c, i) => (resolved[i]?.name ?? c.name) === asked);
}

/** The canvases as an error lists them, for the Coordinator to pick from. */
const listed = (canvases: CanvasConfig[], resolved: (ResolvedCanvas | null)[]) => canvases.map((c, i) => resolved[i]?.id ?? c.id ?? c.name ?? c.repos[0]?.path ?? `canvas ${i + 1}`).join(', ');

/**
 * The saved canvases (`now`, as checked) with `changes` made to them, one after the other, and
 * without those of `deletes` (ids). Everything the changes do not name stays as it is. Throws where a
 * change names a canvas or repository that is not there.
 */
export function changedCanvases(now: Pick<ConfigChecked, 'canvases' | 'resolved'>, changes: CanvasChange[], deletes: string[] = []): CanvasConfig[] {
  const { canvases, resolved } = now;
  const next: (CanvasConfig | null)[] = [...canvases];
  const added: CanvasConfig[] = [];
  const find = (asked: string) => {
    const i = canvasAt(asked, canvases, resolved);
    if (i < 0) throw new BadRequest('config', `no canvas ${asked} (there are: ${listed(canvases, resolved)})`);
    return i;
  };
  for (const id of deletes) next[find(id)] = null;
  for (const c of changes) {
    if (c.canvas === undefined) {
      if (c.change?.length || c.remove?.length) throw new BadRequest('config', 'change and remove need canvas, the id of the canvas the repository is on');
      added.push({ ...(c.name ? { name: c.name } : {}), repos: c.add ?? [] });
      continue;
    }
    const i = find(c.canvas);
    const canvas = next[i];
    if (!canvas) throw new BadRequest('config', `${c.canvas} is both changed and deleted`);
    const ids = new Map(canvases[i]!.repos.map((r, k) => [r.path, resolved[i]?.repos[k]?.id]));
    let repos = canvas.repos;
    const repoAt = (asked: string) => {
      const k = repos.findIndex((r) => names(asked, r.path, ids.get(r.path)));
      if (k < 0) throw new BadRequest('config', `no repository ${asked} on ${c.canvas} (there are: ${repos.map((r) => r.path).join(', ')})`);
      return k;
    };
    for (const { repo, set } of c.change ?? []) {
      const k = repoAt(repo);
      repos = repos.with(k, patched(repos[k], set) as RepoConfig);
    }
    for (const repo of c.remove ?? []) repos = repos.toSpliced(repoAt(repo), 1);
    repos = [...repos, ...(c.add ?? [])];
    // a new name gives a new id, and with it an empty canvas, unless the one it has is kept
    const id = c.name !== undefined ? (canvas.id ?? resolved[i]?.id) : canvas.id;
    next[i] = { ...canvas, ...(c.name !== undefined ? { name: c.name } : {}), ...(id ? { id } : {}), repos };
  }
  return [...next.filter((c) => c !== null), ...added];
}

/**
 * The configuration as the Coordinator reads it: short enough to read whole, however many
 * repositories it has and whatever scripts they bring. Commands that wait for the owner's trust come
 * without their scripts' text (`trustSummary`; the dialog shows it), and the repositories' settings
 * without this machine's (`values`) only for the canvas or repository `only` names, or where there
 * is one canvas. Problems name their canvas and repository. Throws where `only` names none.
 */
export function configSummary(view: ConfigView, checked: ConfigChecked, only: { canvas?: string; repo?: string } = {}) {
  const { canvases, resolved } = checked;
  const at = only.canvas ? canvasAt(only.canvas, canvases, resolved) : undefined;
  if (at === -1) throw new BadRequest('config', `no canvas ${only.canvas} (there are: ${listed(canvases, resolved)})`);
  /** Whether the repository `k` of the canvas `i` is asked for; without `k`, whether one of it is. */
  const asked = (i: number, k?: number): boolean => {
    if (at !== undefined && i !== at) return false;
    const { repo } = only;
    if (!repo) return true;
    const { repos } = canvases[i]!;
    return k === undefined ? repos.some((_, j) => asked(i, j)) : names(repo, repos[k]!.path, resolved[i]?.repos[k]?.id);
  };
  if (!canvases.some((_, i) => asked(i)) && only.repo) throw new BadRequest('config', `no repository ${only.repo}${only.canvas ? ` on ${only.canvas}` : ''}`);
  const full = !!only.canvas || !!only.repo || canvases.length === 1;
  const canvasName = (i: number) => resolved[i]?.id ?? canvases[i]?.id ?? canvases[i]?.name ?? `canvas ${i + 1}`;
  const { canvases: _, ...rest } = view;
  return {
    ...rest,
    canvases: canvases.flatMap((c, i) => (asked(i) ? [{ ...c, repos: c.repos.filter((_, k) => asked(i, k)) }] : [])),
    resolved: canvases.flatMap((c, i) => {
      if (!asked(i)) return [];
      const r = resolved[i];
      if (!r) return [null];
      return [
        {
          ...r,
          repos: r.repos.flatMap(({ values, trust, ...repo }, k) =>
            asked(i, k) ? [{ path: c.repos[k]!.path, ...repo, ...(trust ? { trust: trustSummary(trust) } : {}), ...(full ? { values } : {}) }] : [],
          ),
        },
      ];
    }),
    problems: checked.problems.flatMap(({ canvas, repo, ...p }): (Pick<ConfigProblem, 'code' | 'detail'> & { canvas?: string; repo?: string })[] => {
      if (canvas === undefined) return [p];
      if (!asked(canvas, repo)) return [];
      return [{ ...p, canvas: canvasName(canvas), ...(repo !== undefined ? { repo: canvases[canvas]!.repos[repo]!.path } : {}) }];
    }),
  };
}

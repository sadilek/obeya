// The agents Obeya runs: their roles, harnesses, models and efforts, and how a model family (Codex's,
// Gemini's) resolves to a model.

/** The agents Obeya runs, grouped as the owner sets their harness, model and effort (`src/server/settings.ts`). */
export const AGENT_ROLES = ['coordinator', 'worker', 'explorer', 'chores'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];
/** The coding agents Obeya runs its agents on, each on the machine's own installation and login. */
export const HARNESSES = ['claude', 'codex', 'gemini', 'opencode'] as const;
export type Harness = (typeof HARNESSES)[number];
/** Claude Code's models a setting may name: its default, or one of its aliases, each the newest of its family; the menus offer the aliases. */
export const AGENT_MODELS = ['default', 'fable', 'opus', 'sonnet', 'haiku'] as const;
export type AgentModel = (typeof AGENT_MODELS)[number];
export const AGENT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type AgentEffort = (typeof AGENT_EFFORTS)[number];
/**
 * The harness, model and effort a group of agents runs with. `model`: for Claude Code one of
 * `AGENT_MODELS` (`default` for its own default); for Codex and Gemini a model family
 * (`modelFamily`), which each start resolves to the newest model of that family the machine the
 * agent runs on lists.
 */
export interface AgentSetting {
  harness: Harness;
  model: string;
  effort: AgentEffort;
  /**
   * What the group runs on while its harness is at its usage limit (or cannot be reached): a model
   * of another harness, with the group's effort. Absent: its agents wait for the limit to lift.
   */
  fallback?: AgentFallback;
}
/** A group's fallback (`AgentSetting.fallback`): always on another harness than the group's; its effort, else the group's. */
export interface AgentFallback {
  harness: Harness;
  model: string;
  effort?: AgentEffort;
}
/**
 * What the owner chose for one card's agent, over the workers' group's (`Item.agent`): a harness with
 * a model (`model` as in `AgentSetting`), an effort, or both; what is left out is the group's.
 */
export interface CardAgent {
  harness?: Harness;
  model?: string;
  effort?: AgentEffort;
}
/** A Codex model as a setting may name it: a family (`gpt-#-sol`, one `#` where the version was), or a model id Codex lists (`gpt-6.1-sol`), read as its family. */
const CODEX_MODEL = /^(?=[^#]*#?[^#]*$)(?!#$)[A-Za-z0-9#][\w.:#-]{0,79}$/;
/** The Codex family a group runs on until the owner chooses another: Sol. */
export const CODEX_PRESET = 'gpt-#-sol';
/**
 * A Gemini model as a setting may name it: a family of Gemini's own models (`gemini-#-neon`) or a
 * model id Antigravity lists (`gemini-4-neon`), read as its family. Other models Antigravity offers
 * (Claude, GPT-OSS) are no Gemini model: they only repeat what the other harnesses run directly.
 */
export const GEMINI_MODEL = /^gemini-(?=[^#]*#?[^#]*$)[\w.#-]{1,72}$/;
/** The Gemini family a group runs on until the owner chooses another: Neon. */
export const GEMINI_PRESET = 'gemini-#-neon';
/** The harnesses whose models are chosen by family (`modelFamily`), each start resolving it to the newest of the family. */
export const byFamily = (h: Harness): boolean => h !== 'claude' && h !== 'opencode';
/**
 * An OpenCode model as a setting names it: `<provider>/<model>` as OpenCode lists it
 * (`ollama/qwen3-coder:30b`, `openrouter/deepseek/deepseek-v4.1-flash`), each a model of its own:
 * OpenCode's models are not chosen by family.
 */
const OPENCODE_MODEL = /^[\w.-]+\/\S{1,160}$/;
/** The OpenCode model a group runs on until the owner chooses another: OpenCode's own default (`default`), whatever it picks on the machine. */
export const OPENCODE_PRESET = 'default';
/** A Codex model id's family and version: `gpt-6.1-sol` is `gpt-#-sol` 6.1; none for an id without a number. */
function codexVersion(id: string): { family: string; version: number[] } | null {
  const m = /^(\D*?)(\d+(?:\.\d+)*)(.*)$/.exec(id);
  return m ? { family: `${m[1]}#${m[3]}`, version: m[2]!.split('.').map(Number) } : null;
}
/**
 * The family a setting names: a family as it is, a model id's family (`gpt-6.1-sol` is `gpt-#-sol`,
 * `gemini-4-neon` `gemini-#-neon`; an id without a number is a family of its own), `default` Codex's
 * preset.
 */
export function modelFamily(model: string): string {
  if (model === 'default') return CODEX_PRESET;
  if (model.includes('#')) return model;
  return codexVersion(model)?.family ?? model;
}
const newer = (a: number[], b: number[]) => {
  for (let i = 0; i < Math.max(a.length, b.length); i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0);
  return false;
};
/** Of each family a harness lists, the newest model (`gpt-6.1-sol`, not `gpt-5.6-sol` beside it), in the harness's order. */
export function newestOfFamilies<M extends { id: string }>(models: M[]): M[] {
  const newest = new Map<string, { id: string; version: number[] }>();
  for (const m of models) {
    const f = codexVersion(m.id);
    const known = f && newest.get(f.family);
    if (f && (!known || newer(f.version, known.version))) newest.set(f.family, { id: m.id, version: f.version });
  }
  return models.filter((m) => {
    const f = codexVersion(m.id);
    return !f || newest.get(f.family)?.id === m.id;
  });
}
/** The model a setting stores for a harness: for Codex and Gemini its family (Gemini's `default` its preset), for Claude Code the alias as it is. */
export const storedModel = (harness: Harness, model: string): string => (harness === 'gemini' && model === 'default' ? GEMINI_PRESET : byFamily(harness) ? modelFamily(model) : model);
/** A card's own choice as stored with it, a Codex or Gemini model as its family (an id or `default` stored before reads so). */
export function cardAgentOf(stored: string): CardAgent {
  const agent = JSON.parse(stored) as CardAgent;
  return agent.harness && agent.model ? { ...agent, model: storedModel(agent.harness, agent.model) } : agent;
}
/** Whether `model` is one a group on `harness` may run with: Claude Code's aliases are no Codex model, but for the default; a Gemini model is one of Gemini's own. */
export const modelFits = (harness: Harness, model: string): boolean => {
  if (harness === 'claude') return AGENT_MODELS.some((m) => m === model);
  if (harness === 'gemini') return model === 'default' || GEMINI_MODEL.test(model);
  if (harness === 'opencode') return model === 'default' || OPENCODE_MODEL.test(model);
  return CODEX_MODEL.test(model) && (model === 'default' || !AGENT_MODELS.some((m) => m === model));
};
/** What applies until the owner chooses otherwise: Opus throughout, high effort for workers and exploration agents. */
export const AGENT_DEFAULTS: Record<AgentRole, AgentSetting> = {
  coordinator: { harness: 'claude', model: 'opus', effort: 'medium' },
  worker: { harness: 'claude', model: 'opus', effort: 'high' },
  explorer: { harness: 'claude', model: 'opus', effort: 'high' },
  chores: { harness: 'claude', model: 'opus', effort: 'medium' },
};
/**
 * What an agent of a group runs on instead while harness `on` is at its limit: the group's fallback
 * (with its own effort, else `effort`) where it runs on the group's harness, the group's own setting
 * where it runs on the fallback's (a card chosen for that harness), with `effort`; none where the
 * group has no fallback, or the agent runs on a third harness.
 */
export function replacement(group: AgentSetting, on: Harness, effort: AgentEffort = group.effort): AgentSetting | undefined {
  const f = group.fallback;
  if (!f || f.harness === group.harness) return undefined;
  if (on === group.harness) return { harness: f.harness, model: f.model, effort: f.effort ?? effort };
  if (on === f.harness) return { harness: group.harness, model: group.model, effort };
  return undefined;
}

/** The harnesses by their names, the same in every language. */
export const HARNESS_NAMES: Record<Harness, string> = { claude: 'Claude Code', codex: 'Codex', gemini: 'Gemini', opencode: 'OpenCode' };

/** A Claude Code model by its name: an alias with a capital, a model id (a card switched to one) by family and version. */
export const claudeName = (model: string): string => (modelName(model) !== model ? modelName(model) : `${model[0]!.toUpperCase()}${model.slice(1)}`);

/** An agent's harness and model as the card's conversation names them: Codex · Sol, Gemini · Neon, Claude Code · Opus. */
export function agentName(s: { harness: Harness; model: string }): string {
  const model = s.harness === 'opencode' ? s.model : byFamily(s.harness) ? familyName(storedModel(s.harness, s.model)) : claudeName(s.model);
  return `${HARNESS_NAMES[s.harness]} · ${model}`;
}

/** The family a harness's agents run on until the owner chooses another: Codex's Sol, Gemini's Neon; none for Claude Code, whose presets name an alias. */
const PRESET_FAMILY: Partial<Record<Harness, string>> = { codex: CODEX_PRESET, gemini: GEMINI_PRESET, opencode: OPENCODE_PRESET };

/** The default of a group on a harness: the preset's effort, with the harness's preset model (Codex's Sol family, Gemini's Neon). */
export function agentDefault(role: AgentRole, harness: Harness): AgentSetting {
  const preset = AGENT_DEFAULTS[role];
  return harness === preset.harness ? preset : { harness, model: PRESET_FAMILY[harness] ?? 'opus', effort: preset.effort };
}

/**
 * A model by the name people know it by: Claude's ids by family and version (`claude-opus-5-5` is
 * Opus 5.5, `claude-3-5-haiku-20241022` Haiku 3.5), any other as its harness names it. The minor
 * version has one or two digits, which tells it from a date (`claude-opus-4-20250514` is Opus 4).
 */
export function modelName(model: string): string {
  const m = /^claude-(?:(\d+)-(?:(\d{1,2})-)?)?([a-z]+)(?:-(\d+)(?:-(\d{1,2}))?)?(?:-\d{8})?(?:\[\w+\])?$/.exec(model);
  if (!m || (!m[1] && !m[4])) return model;
  const [major, minor] = m[1] ? [m[1], m[2]] : [m[4], m[5]];
  return `${m[3]![0]!.toUpperCase()}${m[3]!.slice(1)} ${major}${minor ? `.${minor}` : ''}`;
}

/**
 * A model id's version as people know it: `claude-opus-5-5` 5.5, `gpt-6.1-sol` 6.1, `gemini-4-neon`
 * 4; none for an id without a number.
 */
export function modelVersion(id: string): string | undefined {
  const name = modelName(id);
  if (name !== id) return name.slice(name.lastIndexOf(' ') + 1);
  return codexVersion(id)?.version.join('.');
}

/** A model a harness offers, as the Configuration lists it. */
export interface HarnessModel {
  id: string;
  /** Its name as the harness gives it; absent for Claude Code's aliases, which the page names itself. */
  name?: string;
  /** The model a Claude Code alias stands for here (`opus`: `claude-opus-5-5`), the newest of its family Claude Code lists, once it has said. */
  resolved?: string;
  /** The efforts it takes, where the harness says (Codex, Gemini); absent: all of `AGENT_EFFORTS`. */
  efforts?: AgentEffort[];
  /** The one the harness takes by default (Codex's), which a family no longer listed runs on. */
  isDefault?: true;
  /** The provider it is reached through, where a harness reaches models of several (OpenCode). */
  provider?: ModelProvider;
  /** It costs nothing to run: a free model of a cloud provider (OpenCode's). */
  free?: true;
}

/**
 * A provider of models (OpenCode's): its id and name, and where it serves from the machine it is on,
 * its address (`localhost:11434`); `host`: that machine, where it is a host (a local server there).
 */
export interface ModelProvider {
  id: string;
  name: string;
  local?: string;
  host?: string;
}

/**
 * A model as the pickers offer it (the Configuration's and a card's): `value` is what a setting stores
 * (Claude Code's alias, a Codex or Gemini family), `name` the family's name (`familyName`; absent
 * for Claude Code, whose aliases the page names itself), the efforts its newest model here takes.
 */
export interface ModelChoice {
  value: string;
  name?: string;
  /** The version it runs on here (`5.5`), shown after the name; absent where unknown or the name holds it. */
  version?: string;
  /** The efforts it takes; none for a model that takes no effort (an OpenCode model without variants). */
  efforts: readonly AgentEffort[];
  /** Its provider and whether it is free, where the harness says (OpenCode). */
  provider?: ModelProvider;
  free?: true;
}

/**
 * The models a picker offers on a harness, with the one chosen (`chosen`, as stored) among them even
 * where the harness no longer lists it. Codex's and Gemini's are their families, each named without
 * a version, which `version` carries.
 */
export function modelChoices(harness: HarnessView | undefined, chosen?: string): ModelChoice[] {
  if (harness?.id === 'opencode') return opencodeChoices(harness.models, chosen);
  const families = !!harness && byFamily(harness.id);
  const listed: ModelChoice[] = newestOfFamilies(harness?.models ?? []).map((m) => {
    const name = families ? familyName(modelFamily(m.id), m.name ?? m.id) : undefined;
    // a family named by its newest model (`o3`) has its version in the name already
    const version = modelVersion(families ? m.id : (m.resolved ?? ''));
    return {
      value: families ? modelFamily(m.id) : m.id,
      ...(name !== undefined ? { name } : {}),
      ...(version && !name?.includes(version) ? { version } : {}),
      efforts: m.efforts ?? AGENT_EFFORTS,
    };
  });
  if (chosen === undefined || listed.some((c) => c.value === chosen)) return listed;
  return [...listed, { value: chosen, ...(families ? { name: familyName(chosen) } : {}), efforts: AGENT_EFFORTS }];
}

/**
 * OpenCode's models as a picker offers them: every model it lists, each by its own id and name, with
 * its provider, whether it is free, and the efforts its variants take (none where it has none); the
 * one chosen among them where no longer listed (OpenCode's own default, `default`, among them).
 */
function opencodeChoices(models: HarnessModel[], chosen?: string): ModelChoice[] {
  const listed: ModelChoice[] = models.map((m) => ({
    value: m.id,
    ...(m.name ? { name: m.name } : {}),
    efforts: m.efforts ?? [],
    ...(m.provider ? { provider: m.provider } : {}),
    ...(m.free ? { free: true as const } : {}),
  }));
  // OpenCode's own default, first, with the efforts and name of the model it stands for here
  const stands = models.find((m) => m.isDefault);
  const fallback: ModelChoice = { value: OPENCODE_PRESET, efforts: stands ? (stands.efforts ?? []) : AGENT_EFFORTS, ...(stands ? { version: stands.name ?? stands.id.slice(stands.id.indexOf('/') + 1) } : {}) };
  const unlisted = chosen !== undefined && chosen !== OPENCODE_PRESET && !listed.some((c) => c.value === chosen) ? [{ value: chosen, efforts: AGENT_EFFORTS }] : [];
  return [fallback, ...listed, ...unlisted];
}

/**
 * OpenCode's models grouped as its menu shows them: the providers serving from this machine first,
 * then those serving from a host (by host), then those with free models, then the others, each by name; in a group the free models first,
 * then by name. A model without a provider goes with the others.
 */
export function providerGroups(choices: ModelChoice[]): { provider: ModelProvider; models: ModelChoice[] }[] {
  const groups = new Map<string, { provider: ModelProvider; models: ModelChoice[] }>();
  for (const c of choices) {
    const p = c.provider ?? { id: c.value.split('/')[0] ?? '', name: c.value.split('/')[0] ?? '' };
    const key = providerKey(p);
    let g = groups.get(key);
    if (!g) groups.set(key, (g = { provider: p, models: [] }));
    g.models.push(c);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, 'en', { sensitivity: 'base', numeric: true });
  const rank = (g: { provider: ModelProvider; models: ModelChoice[] }) => (g.provider.local ? (g.provider.host ? 1 : 0) : g.models.some((m) => m.free) ? 2 : 3);
  for (const g of groups.values()) g.models.sort((a, b) => Number(!a.free) - Number(!b.free) || byName(a.name ?? a.value, b.name ?? b.value));
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || byName(a.provider.host ?? '', b.provider.host ?? '') || byName(a.provider.name, b.provider.name));
}

/** A provider's group in OpenCode's menu: its id, on the host it serves from where that is one (the same server program on another machine is another group). */
export const providerKey = (p: ModelProvider) => (p.host ? `${p.host}/${p.id}` : p.id);

/**
 * A family by the name people know it by, without a version, as Claude Code's aliases are named:
 * what follows the version (`gpt-#-sol` is Sol, `gpt-#-codex-max` Codex Max, `gemini-#-neon` Neon); a
 * family named only by its version (`gpt-#`, `o#`) by its newest model's name here (`newest`), else
 * its key without the version.
 */
export function familyName(family: string, newest?: string): string {
  const after = /#[-.]?([A-Za-z].*)$/.exec(family)?.[1];
  if (after) return after.split(/[-_.]/).filter(Boolean).map((w) => `${w[0]!.toUpperCase()}${w.slice(1)}`).join(' ');
  return newest ?? family.replace(/[-.]?#/, '');
}

/** A harness as this machine has it: installed, logged in, and the models it offers. */
export interface HarnessView {
  id: Harness;
  /** Installed and logged in: agents can run on it. */
  ready: boolean;
  /** Its version, once found. */
  version?: string;
  /** The models it offers to choose from: Claude Code's aliases; Codex's and Gemini's, of each family the newest; every model OpenCode lists, here and on the hosts. */
  models: HarnessModel[];
  /** Nothing to offer yet: Obeya still looks whether it is here, or has asked it for its models and never heard them. */
  loading?: true;
  /** It did not list its models when asked, and never did before. */
  failed?: true;
  /** It is being asked for its models, here or on a host (its first list, or a newer one): the next view may have others. */
  pending?: true;
  /** Its update on this machine. */
  update?: HarnessUpdate;
  /** It on each other machine of the configuration (hosts) that answered with its version. */
  hosts?: HarnessHost[];
  /** Its agents run in this machine's sandbox (OpenCode, which has none of its own). */
  sandboxed?: boolean;
}

/**
 * A harness's update: the newer version that is out (`version`), the update under way
 * (`running`), or why the last one failed (`error`); absent while it is the newest.
 */
export interface HarnessUpdate {
  version: string;
  running?: true;
  error?: string;
}

/**
 * A harness on a host: the version it is at there, its update, `loggedIn: false` where it is not
 * logged in there (Gemini, whose login there Obeya looks at), and whether its agents run in that
 * machine's sandbox (OpenCode, which has none of its own).
 */
export interface HarnessHost {
  name: string;
  version: string;
  update?: HarnessUpdate;
  loggedIn?: false;
  sandboxed?: boolean;
  /** It has been asked for the models it lists there (OpenCode), which are not here yet. */
  loading?: true;
}

/** The machines whose OpenCode agents run without a sandbox, which have none: this one (null), and hosts by name. */
export function unsandboxed(harnesses: HarnessView[]): (string | null)[] {
  const opencode = harnesses.find((h) => h.id === 'opencode');
  return opencode ? [...(opencode.ready && !opencode.sandboxed ? [null] : []), ...(opencode.hosts ?? []).filter((on) => !on.sandboxed).map((on) => on.name)] : [];
}

/** The harness, model and effort of each group of agents, as they apply (`settings.json` over `AGENT_DEFAULTS`). */
export interface AgentsView {
  file: string;
  agents: Record<AgentRole, AgentSetting>;
  harnesses: HarnessView[];
  /** What a group the owner chose nothing for runs on here: Claude Code, unless it is not ready and Codex (else Gemini) is. */
  preset: Harness;
  /** The machines the owner lets agents on OpenCode run on without a sandbox, where there is none: this one (null), and hosts by name. */
  withoutSandbox: (string | null)[];
}

/**
 * Whether a message says an agent on OpenCode did not start for want of a sandbox the owner has not
 * let it do without, as Obeya words that failure (`noSandbox` in the server's OpenCode runtime), and
 * where: the host's name, or null for the machine Obeya runs on.
 */
export function opencodeSandboxMissing(message: string): { host: string | null } | null {
  const m = /^OpenCode has no sandbox on (this machine|\S+)\. \(/.exec(message);
  return m ? { host: m[1] === 'this machine' ? null : m[1]! } : null;
}

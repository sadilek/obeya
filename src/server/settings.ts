// Obeya's own settings, in `settings.json` under its home beside `canvases.json` and `demo.json`:
// the language of Obeya's interface and the one its agents talk to the owner in, light or dark, the harness, model and effort of each group of
// agents, how other devices reach Obeya (remote.ts), whether the bar shows the plan's usage limits (usage.ts), and whether the page shows what the agents cost. The owner chooses them in the settings sheet;
// until then the system's language and look apply, the agents run as `AGENT_DEFAULTS` says, and
// no other device reaches Obeya. Saving restarts nothing: the page loads again in the new
// language, takes the new look at once, and the server reads the file whenever it needs the
// language or starts an agent.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { chosenConversationLanguage, chosenLanguage, conversationLanguageIn, OWNER_SETTINGS_FILE as SETTINGS_FILE, ownerLanguageIn, ownerSettingsWritten, systemLanguage } from '../../plugin/skills/demo/lib/language.ts';
import { type Language, LANGUAGES } from '../core/locale';
import { type CostsView, type LanguageView, type RemoteSetting, type Theme, THEMES, type ThemeView, type UsageMeterView } from '../core/types';
import { AGENT_DEFAULTS, AGENT_EFFORTS, AGENT_MODELS, AGENT_ROLES, agentDefault, type AgentEffort, type AgentFallback, type AgentRole, type AgentSetting, type AgentsView, type Harness, HARNESS_NAMES, HARNESSES, type HarnessView, modelFits, storedModel } from '../core/agents';
import { BadRequest } from './board';

interface Settings {
  /** The interface's: Obeya's own words. */
  language?: Language;
  /** The agents' to the owner until the owner's words say otherwise; absent, the interface's. */
  conversationLanguage?: Language;
  /** Light or dark; absent follows the system. */
  theme?: Theme;
  /** Only what differs from `AGENT_DEFAULTS`, so a changed default reaches what the owner left. */
  agents?: Partial<Record<AgentRole, Chosen>>;
  /** How other devices reach Obeya; absent, they do not. */
  remote?: RemoteSetting;
  /** The machines without a sandbox where the owner lets agents on OpenCode run all the same: this one (`here`), hosts by name. */
  withoutSandbox?: { here?: true; hosts?: string[] };
  /** The on/off choices (`SWITCHES`), each only where it differs from its default. */
  usageMeter?: boolean;
  costs?: boolean;
}

/**
 * The owner's on/off choices: each is on or off by default (`byDefault`), and the file holds it only
 * where the owner chose otherwise, so anything else there counts as the default. `usageMeter`: whether
 * the bar shows the plan's usage limits; `costs`: whether the page shows what the agents cost (they
 * are counted either way).
 */
const SWITCHES = {
  usageMeter: { byDefault: true, said: (on: boolean) => `usage limits ${on ? 'shown' : 'not shown'} in the bar,` },
  costs: { byDefault: false, said: (on: boolean) => `costs ${on ? 'shown' : 'not shown'},` },
};
export type Switch = keyof typeof SWITCHES;

/** The switches the file holds: those that differ from their default, as `true` or `false`. */
const switchesOf = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(SWITCHES).map(([key, { byDefault }]) => [key, o[key] === !byDefault ? !byDefault : undefined])) as Pick<Settings, Switch>;

function read(home: string): Settings {
  try {
    const o = JSON.parse(readFileSync(join(home, SETTINGS_FILE), 'utf8')) as Record<string, unknown>;
    const language = LANGUAGES.find((l) => l === o.language);
    const conversationLanguage = LANGUAGES.find((l) => l === o.conversationLanguage);
    const theme = THEMES.find((x) => x === o.theme);
    return { ...o, language, conversationLanguage, theme, agents: agentsOf(o.agents), remote: remoteOf(o.remote) ?? undefined, withoutSandbox: withoutSandboxOf(o.withoutSandbox), ...switchesOf(o) };
  } catch {
    return {};
  }
}

export function languageView(home: string, system = systemLanguage()): LanguageView {
  const chosen = chosenLanguage(home) ?? null;
  const language = chosen ?? system;
  const conversationChosen = chosenConversationLanguage(home) ?? null;
  return { file: join(home, SETTINGS_FILE), chosen, system, language, conversationChosen, conversation: conversationChosen ?? language };
}

/** The interface language that applies: the owner's choice, else the system's. */
export const ownerLanguage = ownerLanguageIn;

/** The conversation language that applies: the owner's choice, else the interface language. */
export const conversationLanguage = conversationLanguageIn;

/**
 * Saves the owner's choice of the interface language (`language`) or the conversation language
 * (`conversation`), whichever the input names; `null` follows the system, or the interface, again.
 * Other settings in the file stay.
 */
export function saveLanguage(home: string, input: unknown): LanguageView {
  const given = (input && typeof input === 'object' ? input : {}) as { language?: unknown; conversation?: unknown };
  const valid = (v: unknown) => v === null || LANGUAGES.some((l) => l === v);
  if (!('language' in given) && !('conversation' in given)) throw new BadRequest('invalid', 'name language or conversation');
  for (const key of ['language', 'conversation'] as const)
    if (key in given && !valid(given[key])) throw new BadRequest('invalid', `${key} must be one of ${LANGUAGES.join(', ')} or null`);
  if ('language' in given) save(home, 'language', given.language as Language | null, `language ${given.language ?? 'of the system'}`);
  if ('conversation' in given) save(home, 'conversationLanguage', given.conversation as Language | null, `conversation language ${given.conversation ?? 'of the interface'}`);
  return languageView(home);
}

export const themeView = (home: string): ThemeView => ({ file: join(home, SETTINGS_FILE), chosen: read(home).theme ?? null });

/** Saves light or dark; `null` follows the system again. Other settings in the file stay. */
export function saveTheme(home: string, input: unknown): ThemeView {
  const theme = (input as { theme?: unknown } | null)?.theme;
  if (theme !== null && !THEMES.some((x) => x === theme)) throw new BadRequest('invalid', `theme must be one of ${THEMES.join(', ')} or null`);
  save(home, 'theme', theme as Theme | null, `${theme ?? "the system's"} look`);
  return themeView(home);
}

export const switchView = (home: string, key: Switch): UsageMeterView & CostsView => ({ file: join(home, SETTINGS_FILE), on: read(home)[key] ?? SWITCHES[key].byDefault });

/** Saves one of the owner's on/off choices (`{ on }`). Other settings in the file stay. */
export function saveSwitch(home: string, key: Switch, input: unknown): UsageMeterView & CostsView {
  const on = (input as { on?: unknown } | null)?.on;
  if (typeof on !== 'boolean') throw new BadRequest('invalid', 'on must be true or false');
  save(home, key, on === SWITCHES[key].byDefault ? null : on, SWITCHES[key].said(on));
  return switchView(home, key);
}

/** Saves one of the owner's choices, or with `null` takes it out; the other settings in the file stay. */
function save<K extends 'language' | 'conversationLanguage' | 'theme' | 'remote' | 'usageMeter' | 'costs' | 'withoutSandbox'>(home: string, key: K, value: Settings[K] | null, what: string) {
  write(home, { ...read(home), [key]: value ?? undefined });
  console.log(`Obeya: ${what} saved to ${join(home, SETTINGS_FILE)}`);
}

function write(home: string, settings: Settings) {
  const { agents, ...rest } = settings;
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, SETTINGS_FILE), `${JSON.stringify(agents && Object.keys(agents).length ? { ...rest, agents } : rest, null, 2)}\n`);
  ownerSettingsWritten(home);
}

/** What the file says of a group: what differs from the preset. */
type Chosen = Partial<AgentSetting>;

/**
 * The known choices in a file's `agents`: a harness chosen, and a model and effort that differ from
 * the defaults; anything else in it is left out. A model differs from its harness's preset (the
 * harness named, else Claude Code's), and only one that harness takes; a Codex or Gemini model is
 * its family (a model id or `default` written before reads as one).
 */
function agentsOf(input: unknown): Partial<Record<AgentRole, Chosen>> {
  const o = { ...((input && typeof input === 'object' ? input : {}) as Record<string, { harness?: unknown; model?: unknown; effort?: unknown; fallback?: unknown } | undefined>) };
  // the Coordinator's choice, written as `koordinator` (its German name) before it was renamed
  o.coordinator ??= o.koordinator;
  const agents: Partial<Record<AgentRole, Chosen>> = {};
  for (const role of AGENT_ROLES) {
    // a harness chosen stays, Claude Code too: otherwise the fallback would take its place on a machine with only Codex ready
    const harness = HARNESSES.find((h) => h === o[role]?.harness);
    const on = harness ?? AGENT_DEFAULTS[role].harness;
    const given = o[role]?.model;
    const fits = typeof given === 'string' && modelFits(on, given) ? storedModel(on, given) : undefined;
    const model = fits !== agentDefault(role, on).model ? fits : undefined;
    const effort = AGENT_EFFORTS.find((e) => e === o[role]?.effort && e !== AGENT_DEFAULTS[role].effort);
    const fallback = fallbackOf(o[role]?.fallback);
    if (harness || model || effort || fallback)
      agents[role] = { ...(harness ? { harness } : {}), ...(model ? { model } : {}), ...(effort ? { effort } : {}), ...(fallback ? { fallback } : {}) };
  }
  return agents;
}

/** A fallback as the file holds it: a harness with a model it takes (a Codex or Gemini model as its family); none for anything else. */
function fallbackOf(input: unknown): AgentFallback | undefined {
  const f = (input && typeof input === 'object' ? input : {}) as { harness?: unknown; model?: unknown; effort?: unknown };
  const harness = HARNESSES.find((h) => h === f.harness);
  if (!harness || typeof f.model !== 'string' || !modelFits(harness, f.model)) return undefined;
  const effort = AGENT_EFFORTS.find((e) => e === f.effort);
  return { harness, model: storedModel(harness, f.model), ...(effort ? { effort } : {}) };
}

/**
 * The harness, model and effort a group of agents runs with: the owner's choice, else the default;
 * read whenever one starts. `fallback`: the harness of a group the owner chose none for (Claude Code,
 * unless it is not ready and Codex or Gemini is). A model the harness does not take is its default.
 */
export function agentSetting(home: string, role: AgentRole, fallback: Harness = AGENT_DEFAULTS[role].harness): AgentSetting {
  const chosen = read(home).agents?.[role] ?? {};
  const harness = chosen.harness ?? fallback;
  const preset = agentDefault(role, harness);
  // a model chosen is one of the harness chosen with it, Claude Code's where none was
  const model = chosen.model && (chosen.harness ?? AGENT_DEFAULTS[role].harness) === harness && modelFits(harness, chosen.model) ? storedModel(harness, chosen.model) : preset.model;
  // a fallback on the group's own harness would be none
  const instead = chosen.fallback && chosen.fallback.harness !== harness ? chosen.fallback : undefined;
  return { harness, model, effort: chosen.effort ?? preset.effort, ...(instead ? { fallback: instead } : {}) };
}

/** Each group's setting, with the harnesses this machine has (`Harnesses.view`). */
export function agentsView(home: string, harnesses: HarnessView[] = [], fallback?: Harness): AgentsView {
  const agents = Object.fromEntries(AGENT_ROLES.map((r) => [r, agentSetting(home, r, fallback)])) as Record<AgentRole, AgentSetting>;
  return { file: join(home, SETTINGS_FILE), agents, harnesses, preset: fallback ?? 'claude', withoutSandbox: machinesWithoutSandbox(home) };
}

/** The machines without a sandbox as the file names them; anything else there is left out. */
function withoutSandboxOf(input: unknown): Settings['withoutSandbox'] {
  const o = (input && typeof input === 'object' ? input : {}) as { here?: unknown; hosts?: unknown };
  const hosts = Array.isArray(o.hosts) ? [...new Set(o.hosts.filter((h): h is string => typeof h === 'string' && h.trim() !== ''))] : [];
  return o.here === true || hosts.length ? { ...(o.here === true ? { here: true as const } : {}), ...(hosts.length ? { hosts } : {}) } : undefined;
}

/** The machines the owner lets agents on OpenCode run on without a sandbox: this one (null), and hosts by name. */
function machinesWithoutSandbox(home: string): (string | null)[] {
  const w = read(home).withoutSandbox;
  return [...(w?.here ? [null] : []), ...(w?.hosts ?? [])];
}

/** Whether the owner lets agents on OpenCode run without a sandbox on this machine (null) or the host named; read at each start. */
export const withoutSandbox = (home: string, host: string | null): boolean => machinesWithoutSandbox(home).includes(host);

/**
 * Saves whether agents on OpenCode may run without a sandbox on a machine that has none
 * (`{ host, allowed }`, host null for this one). Other machines and settings in the file stay.
 */
export function saveWithoutSandbox(home: string, input: unknown): (string | null)[] {
  const { host, allowed } = (input && typeof input === 'object' ? input : {}) as { host?: unknown; allowed?: unknown };
  if (host !== null && (typeof host !== 'string' || !host.trim())) throw new BadRequest('invalid', 'host must be a host name or null for this machine');
  if (typeof allowed !== 'boolean') throw new BadRequest('invalid', 'allowed must be true or false');
  const machines = machinesWithoutSandbox(home).filter((m) => m !== host);
  if (allowed) machines.push(host);
  const hosts = machines.filter((m): m is string => m !== null);
  save(home, 'withoutSandbox', withoutSandboxOf({ here: machines.includes(null), hosts }) ?? null, `agents on OpenCode ${allowed ? 'run' : 'do not run'} without a sandbox on ${host ?? 'this machine'},`);
  return machinesWithoutSandbox(home);
}

/**
 * Saves the choices for the groups given (`{ worker: { harness: 'codex' } }`). A harness chosen
 * without a model takes that harness's preset model; a Codex or Gemini model is saved as its family
 * (a model id given saves the family it belongs to). `fallback` (`{ harness, model, effort? }` on
 * another harness, `null` for none) is what the group runs on while its harness is at its limit. Other groups and
 * settings in the file stay.
 */
export function saveAgents(home: string, input: unknown, harnesses: HarnessView[] = [], fallback?: Harness): AgentsView {
  const given = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const settings = read(home);
  const agents: Partial<Record<AgentRole, Chosen>> = { ...settings.agents };
  for (const [role, choice] of Object.entries(given)) {
    if (!AGENT_ROLES.some((r) => r === role)) throw new BadRequest('invalid', `agents are one of ${AGENT_ROLES.join(', ')}`);
    const r = role as AgentRole;
    const { harness, model, effort, fallback: instead, ...other } = (choice && typeof choice === 'object' ? choice : {}) as Record<string, unknown>;
    if (Object.keys(other).length) throw new BadRequest('invalid', 'a choice has a harness, a model, an effort and a fallback');
    if (harness !== undefined && !HARNESSES.some((h) => h === harness)) throw new BadRequest('invalid', `harness must be one of ${HARNESSES.join(', ')}`);
    const before = agentSetting(home, r, fallback);
    const on = (harness as Harness | undefined) ?? before.harness;
    if (model !== undefined && (typeof model !== 'string' || !modelFits(on, model))) throw new BadRequest('invalid', on === 'claude' ? `model must be one of ${AGENT_MODELS.join(', ')}` : `model must be a ${HARNESS_NAMES[on]} model family or id`);
    if (effort !== undefined && !AGENT_EFFORTS.some((e) => e === effort)) throw new BadRequest('invalid', `effort must be one of ${AGENT_EFFORTS.join(', ')}`);
    // another harness starts from its own default model
    const next = model !== undefined ? storedModel(on, model as string) : on === before.harness ? before.model : agentDefault(r, on).model;
    // the harness is kept once chosen, or where the group runs on another than the preset's
    const keep = harness !== undefined || settings.agents?.[r]?.harness !== undefined || on !== AGENT_DEFAULTS[r].harness;
    // `null` takes the fallback away; a harness without a model falls back on that harness's preset model
    let nextFallback = settings.agents?.[r]?.fallback;
    if (instead === null) nextFallback = undefined;
    else if (instead !== undefined) {
      const f = (typeof instead === 'object' ? instead : {}) as { harness?: unknown; model?: unknown; effort?: unknown };
      const fh = HARNESSES.find((h) => h === f.harness);
      if (!fh) throw new BadRequest('invalid', `a fallback's harness must be one of ${HARNESSES.join(', ')}`);
      if (fh === on) throw new BadRequest('invalid', "a fallback runs on another harness than the group's");
      if (f.model !== undefined && (typeof f.model !== 'string' || !modelFits(fh, f.model))) throw new BadRequest('invalid', "the fallback's model is not one its harness takes");
      if (f.effort !== undefined && !AGENT_EFFORTS.some((e) => e === f.effort)) throw new BadRequest('invalid', `the fallback's effort must be one of ${AGENT_EFFORTS.join(', ')}`);
      nextFallback = { harness: fh, model: storedModel(fh, (f.model as string | undefined) ?? agentDefault(r, fh).model), ...(f.effort ? { effort: f.effort as AgentEffort } : {}) };
    }
    // a group moved onto its fallback's harness has none any more
    if (nextFallback?.harness === on) nextFallback = undefined;
    agents[r] = { ...(keep ? { harness: on } : {}), model: next as string, effort: (effort as AgentEffort | undefined) ?? before.effort, ...(nextFallback ? { fallback: nextFallback } : {}) };
  }
  write(home, { ...settings, agents: agentsOf(agents) });
  console.log(`Obeya: harness, model, effort and fallback of the agents saved to ${join(home, SETTINGS_FILE)}`);
  return agentsView(home, harnesses, fallback);
}

/** A setting for other devices as the file or the page gives it; `null` for none or one Obeya cannot use. */
export function remoteOf(input: unknown): RemoteSetting | null {
  const o = (input && typeof input === 'object' ? input : {}) as { via?: unknown; address?: unknown; awake?: unknown };
  const awake = o.awake === 'always' ? { awake: 'always' as const } : {};
  if (o.via === 'tailscale') return { via: 'tailscale', ...awake };
  if (o.via === 'address' && typeof o.address === 'string' && o.address.trim()) return { via: 'address', address: o.address.trim(), ...awake };
  return null;
}

/** How other devices reach Obeya, as the owner set it; `null`: they do not. */
export const remoteSetting = (home: string): RemoteSetting | null => read(home).remote ?? null;

/** Saves how other devices reach Obeya (`{ remote }`); `null` turns it off. Other settings in the file stay. */
export function saveRemote(home: string, input: unknown): RemoteSetting | null {
  const given = (input as { remote?: unknown } | null)?.remote;
  const remote = given === null ? null : remoteOf(given);
  if (given !== null && !remote) throw new BadRequest('invalid', 'remote must be null, { via: "tailscale" } or { via: "address", address }, each with an optional awake: "always"');
  save(home, 'remote', remote, `other devices ${remote ? `reach it ${remote.via === 'tailscale' ? 'through Tailscale' : `at ${remote.address}`}` : 'do not reach it'},`);
  return remote;
}

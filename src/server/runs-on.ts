// Where and on what a card's agents run, as the owner says it to the Coordinator ("on the gpu-box,
// with Fable", "mit Codex, Effort hoch"): the machine among the repository's, the model among those
// the harnesses here offer, the effort among those the model takes.

import { AGENT_EFFORTS, type AgentEffort, type AgentSetting, type CardAgent, type Harness, HARNESS_NAMES, type HarnessView, claudeName, modelChoices, type ModelChoice } from '../core/agents';
import type { CardMachine, RepoMachine } from '../core/types';

/** What an action chooses for a card: `null` goes back to what applies without a choice; what is left out stays as it is. */
export interface RunsOn {
  agent?: CardAgent | null;
  machine?: CardMachine | null;
}

/** The words of an action that choose: a machine, a model and an effort as the Coordinator names them. */
export interface RunsOnArgs {
  machine?: string | undefined;
  model?: string | undefined;
  effort?: AgentEffort | undefined;
}

/** What tells that the machine or the model is to be as without a choice. */
const ANY_MACHINE = 'any';
const SETTINGS = 'settings';

interface Offer {
  harness: Harness;
  choice: ModelChoice;
}

/** The words of a name, loosely: „Codex Sol“, `gpt-#-sol`, "Opus 5.5". */
const wordsOf = (s: string) => (s.toLowerCase().match(/[\p{L}\d.]+/gu) ?? []).map((w) => w.replace(/^\.+|\.+$/g, '')).filter(Boolean);

/** A model's name as the owner knows it, without its harness: Opus, Sol. */
const nameOf = (o: Offer) => (o.harness === 'claude' ? claudeName(o.choice.value) : (o.choice.name ?? o.choice.value));

/** A model as the Coordinator reads it in a list: its id, and its name with the version. */
const listed = (o: Offer) => `${o.choice.value} (${[nameOf(o), o.choice.version].filter(Boolean).join(' ')})`;

const offersOf = (harnesses: HarnessView[]): Offer[] => harnesses.filter((h) => h.ready).flatMap((h) => modelChoices(h).map((choice) => ({ harness: h.id, choice })));

/** The harness words name, and the words left for its model: "codex sol" is Codex, sol. */
function harnessNamed(words: string[]): { harness?: Harness; rest: string[] } {
  const without = (...own: string[]) => words.filter((w) => !own.includes(w));
  if (words.includes('opencode')) return { harness: 'opencode', rest: without('opencode') };
  if (words.includes('open') && words.includes('code')) return { harness: 'opencode', rest: without('open', 'code') };
  if (words.includes('codex')) return { harness: 'codex', rest: without('codex') };
  if (words.includes('gemini')) return { harness: 'gemini', rest: without('gemini') };
  if (words.includes('claude')) return { harness: 'claude', rest: without('claude', 'code') };
  return { rest: words };
}

/** How many models a refusal lists at most. */
const LISTED = 15;

/**
 * The model `said` names among those the harnesses offer, or why there is none (or not one): by its
 * id, by its name with or without the version, the harness before it or alone, which is then its
 * model in `setting` where that is on it, else its preset's (`presetOf`).
 */
export function findModel(harnesses: HarnessView[], said: string, presetOf: (h: Harness) => string): Offer | string {
  const offers = offersOf(harnesses);
  const id = said.trim().toLowerCase();
  const exact = offers.filter((o) => o.choice.value !== 'default' && o.choice.value.toLowerCase() === id);
  if (exact.length === 1) return exact[0]!;
  const words = wordsOf(said);
  const { harness, rest } = harnessNamed(words);
  if (harness && !harnesses.some((h) => h.id === harness && h.ready)) return `${HARNESS_NAMES[harness]} is not set up on this machine`;
  if (harness && !rest.length) {
    const model = presetOf(harness);
    const own = offers.filter((o) => o.harness === harness);
    return own.find((o) => o.choice.value === model) ?? own[0] ?? `${HARNESS_NAMES[harness]} lists no models right now`;
  }
  const wordsIn = (o: Offer) => new Set(wordsOf([nameOf(o), o.choice.value, o.choice.version, o.choice.provider?.name, o.choice.provider?.host].filter(Boolean).join(' ')));
  const matching = (of: Offer[], all: string[]) => (all.length ? of.filter((o) => all.every((w) => wordsIn(o).has(w))) : []);
  let hits = matching(harness ? offers.filter((o) => o.harness === harness) : offers, rest);
  // a harness's word may be part of a model's name elsewhere ("claude-3.5-haiku" through OpenCode)
  if (!hits.length && harness) hits = matching(offers, words);
  // a harness's own models go before the same ones through OpenCode, and a model of just that name before longer ones
  const direct = hits.filter((o) => o.harness !== 'opencode');
  if (direct.length) hits = direct;
  const named = hits.filter((o) => wordsOf(nameOf(o)).join(' ') === rest.join(' '));
  if (named.length) hits = named;
  if (hits.length === 1) return hits[0]!;
  if (hits.length) return `${said} may be several models: ${hits.slice(0, LISTED).map((o) => `${HARNESS_NAMES[o.harness]} ${listed(o)}`).join(', ')}${hits.length > LISTED ? ` and ${hits.length - LISTED} more` : ''}; give the id of the one the owner means, or ask them with reply`;
  return `no model ${said}; ${modelsLine(harnesses)}`;
}

/** The models to choose from, as the Coordinator reads them; OpenCode's many by their number. */
export function modelsLine(harnesses: HarnessView[]): string {
  const offers = offersOf(harnesses);
  const of = harnesses.flatMap((h) => {
    const own = offers.filter((o) => o.harness === h.id);
    if (!own.length) return [];
    if (h.id === 'opencode' && own.length > LISTED) return [`OpenCode: ${own.length} models, by the name or id the owner says`];
    return [`${HARNESS_NAMES[h.id]}: ${own.map(listed).join(', ')}`];
  });
  return of.length ? `the models are: ${of.join('; ')}` : 'no harness is set up on this machine';
}

/** The machine `said` names among the repository's, or why there is none. */
function findMachine(machines: RepoMachine[] | undefined, said: string): CardMachine | null | string {
  const name = wordsOf(said).join('');
  if (name === ANY_MACHINE) return null;
  const m = machines?.find((x) => wordsOf(x.name).join('') === name) ?? (['here', 'local', 'thismachine'].includes(name) ? machines?.find((x) => x.host === null) : undefined);
  if (m) return { host: m.host };
  return machines?.length
    ? `no machine ${said} for this repository: its agents work on ${machines.map((x) => x.name).join(', ')} (any: whichever has room first)`
    : `no machine ${said} for this repository: its agents work only on the machine Obeya runs on; other machines are added under hosts in the configuration`;
}

/**
 * What an action's words choose for a card, over what it has chosen already (`own`) and what its
 * agents run on without a choice (`setting`); or why they cannot. A model or effort that is the
 * setting's is no choice of the card's, as in the card's menu.
 */
export function runsOn(args: RunsOnArgs, o: { harnesses: HarnessView[]; setting: AgentSetting; presetOf: (h: Harness) => string; own?: CardAgent | undefined; machines?: RepoMachine[] | undefined }): RunsOn | string {
  const out: RunsOn = {};
  if (args.machine?.trim()) {
    const machine = findMachine(o.machines, args.machine);
    if (typeof machine === 'string') return machine;
    out.machine = machine;
  }
  const model = args.model?.trim();
  if (!model && !args.effort) return out;
  const own = model?.toLowerCase() === SETTINGS ? {} : (o.own ?? {});
  let on = own.harness && own.model ? { harness: own.harness, model: own.model } : { harness: o.setting.harness, model: o.setting.model };
  if (model && model.toLowerCase() !== SETTINGS) {
    const found = findModel(o.harnesses, model, (h) => (o.setting.harness === h ? o.setting.model : o.presetOf(h)));
    if (typeof found === 'string') return found;
    on = { harness: found.harness, model: found.choice.value };
  }
  const takes = modelChoices(o.harnesses.find((h) => h.id === on.harness), on.model).find((c) => c.value === on.model)?.efforts ?? AGENT_EFFORTS;
  if (args.effort && !takes.includes(args.effort)) return takes.length ? `${on.model} takes no effort ${args.effort}, only ${takes.join(', ')}` : `${on.model} takes no effort`;
  // an effort chosen before that the new model does not take goes back to the setting's
  const effort = args.effort ?? (own.effort && takes.includes(own.effort) ? own.effort : undefined);
  const agent: CardAgent = {
    ...(on.harness !== o.setting.harness || on.model !== o.setting.model ? on : {}),
    ...(effort && effort !== o.setting.effort ? { effort } : {}),
  };
  out.agent = Object.keys(agent).length ? agent : null;
  return out;
}

/** What a card chose, as its line for the Coordinator says it; empty without a choice. */
export function chosenLine(agent: CardAgent | undefined, machine: RepoMachine | undefined): string {
  const model = agent?.harness && agent.model ? `${HARNESS_NAMES[agent.harness]} ${agent.model}` : '';
  return [machine ? `on ${machine.name}` : '', model ? `with ${model}` : '', agent?.effort ? `effort ${agent.effort}` : ''].filter(Boolean).join(', ');
}

// The harness, model and effort a card's agents run on (its worker, an idea's exploration agent):
// each role's setting until the owner picks another for this card, which then goes with every
// session of each of them. One picker under the card's buttons names it, whichever button starts the
// agent, and changes it in one place. One component for every card that starts an agent.

import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { type CardAction, hostOf, type Item } from '../core/types';
import { AGENT_EFFORTS, type AgentEffort, type AgentModel, type AgentsView, byFamily, type HarnessUpdate as HarnessUpdateState, type CardAgent, type Harness, HARNESSES, modelChoices, type ModelChoice, modelName, OPENCODE_PRESET, providerGroups, providerKey, type ModelProvider } from '../core/agents';
import { useMenuClose, usePlaced } from './menu';
import { api, failText } from './api';
import { usePoll } from './act';
import { useAsked } from './asked';
import { phoneView } from './phone';
import { onThisMachine } from './reauthenticate';
import { local, read, write } from './stored';
import { t } from './strings';

/** The harnesses and the workers' group as last heard, shown at once by the next card while it asks again. */
let last: AgentsView | null = null;
const agentsView = () => api.agents().then((v) => (last = v));

/** A model as a picker names it, without its version: Claude's by Obeya's names for them, Codex's and Gemini's by their family's name, OpenCode's by the name OpenCode gives it, else its id. */
export const modelLabel = (harness: Harness, m: Pick<ModelChoice, 'value' | 'name'>) =>
  harness === 'claude'
    ? (t.config.agents.models[m.value as AgentModel] ?? modelName(m.value))
    : harness === 'opencode'
      ? m.value === 'default'
        ? t.config.agents.opencodeDefault
        : // a local server's model OpenCode names by its id alone, without its provider in front
          (m.name ?? m.value.slice(m.value.indexOf('/') + 1))
      : (m.name ?? m.value);

/** Harnesses whose models a picker names by what the harness lists (a family's name, OpenCode's model names), not by their id. */
const named = (h: Harness) => byFamily(h) || h === 'opencode';

/** The efforts a model of `choices` takes; every effort for one that does not say. */
export const effortsOf = (choices: ModelChoice[], model: string) => choices.find((m) => m.value === model)?.efforts ?? AGENT_EFFORTS;

/** A harness and model as the owner knows them: "Claude Code · Opus", "Codex · Sol", "Gemini · Neon" (a family by its name, without a version). */
export function agentLabel(view: AgentsView | null, harness: Harness, model: string): string {
  if (harness === 'claude' && model === 'default') return t.config.agents.models.default;
  const choice = named(harness) ? modelChoices(view?.harnesses.find((h) => h.id === harness), model).find((c) => c.value === model) : undefined;
  return `${t.harnesses[harness]} · ${modelLabel(harness, choice ?? { value: model })}`;
}

/** The card's choice without what is empty; nothing left: the groups' again. */
const choice = (c: CardAgent): CardAgent | null => (c.harness || c.effort ? c : null);

/** The agent of a card a menu is for: its worker, or an idea's exploration agent, each with its group's setting where the card chose nothing. */
export type CardRole = 'worker' | 'explorer';

/** What the card chose of its own, as its line names it ("Codex · Sol · effort very high"); empty without a choice. */
export const chosenLabel = (view: AgentsView | null, agent: CardAgent | undefined): string =>
  [agent?.harness && agent.model ? agentLabel(view, agent.harness, agent.model) : '', agent?.effort ? t.agentPick.chosenEffort(t.config.agents.efforts[agent.effort]) : ''].filter(Boolean).join(' · ');

/**
 * The card's choice as a menu of `role` shows and changes it: what it runs on (the card's choice over
 * the group's setting), and picks that save the card's choice through `act`. What equals the group's
 * setting is no choice of the card's: it follows that setting. `saving` while a pick is on its way.
 * Without a view yet there is nothing to pick from.
 */
function useCardChoice(item: Item, role: CardRole, act: (a: CardAction) => Promise<void>) {
  const [view, setView] = useAgentsView();
  // a start while the choice is still on its way would run on the one before
  const [saving, setSaving] = useState(false);
  if (!view) return { view, setView, saving };
  const group = view.agents[role];
  const own = item.agent ?? {};
  const listed = (h: Harness) => view.harnesses.find((x) => x.id === h);
  // the card's own choice, where it names a harness and model
  const mine = own.harness && own.model ? { harness: own.harness, model: own.model } : null;
  const { harness, model } = mine ?? group;
  // each harness's models as the Configuration lists them, the one checked among them even where no longer listed
  const choices = (h: Harness) => modelChoices(listed(h), harness === h ? model : undefined);
  const save = (next: CardAgent | null) => {
    if (JSON.stringify(next) === JSON.stringify(item.agent ?? null)) return;
    setSaving(true);
    act({ action: 'agent', agent: next })
      .catch(() => {})
      .finally(() => setSaving(false));
  };
  const pickModel = (h: Harness, m: string) => {
    const mine = h !== group.harness || m !== group.model;
    // an effort the new model does not take goes back to the group's
    const kept = own.effort && effortsOf(choices(h), m).includes(own.effort) ? own.effort : undefined;
    save(choice({ ...(mine ? { harness: h, model: m } : {}), ...(kept ? { effort: kept } : {}) }));
  };
  const pickEffort = (e: AgentEffort) => save(choice({ ...mine, ...(e !== group.effort ? { effort: e } : {}) }));
  const on: OnModel = { harness, model, effort: own.effort ?? group.effort };
  return { view, setView, on, pickModel, pickEffort, saving };
}

/** The agent a card's buttons start first: an idea's (or a proposed idea's) exploration agent, else its worker. */
const firstRole = (item: Item): CardRole => (item.state === 'idea' || (item.state === 'proposal' && item.proposal?.idea) ? 'explorer' : 'worker');

/**
 * Among a card's buttons, on every card whose buttons start an agent: a small button with an icon
 * that names on hover what the agent runs on, whichever of them starts it ("Start agent", "Discuss as
 * an idea", "Plan as a project", "Build it like this"; where the other role's setting differs, that
 * too), and opens the menu of harnesses, models and efforts that changes the card's choice in this
 * one place. Only while the card has a choice of its own does it name it, with a × back to the
 * settings. It is there from the start: what is still loading shows in the menu.
 */
export function AgentChoice({ item, act }: { item: Item; act: (a: CardAction) => Promise<void> }) {
  const role = firstRole(item);
  const pick = useCardChoice(item, role, act);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  usePlaced(open, menu, () => box.current!.getBoundingClientRect(), true);
  useMenuClose(open, [box, menu], () => setOpen(false), true);
  if (item.kind === 'project') return null;
  const { setView, saving } = pick;
  const p = t.agentPick;
  const own = item.agent ?? {};
  const chosen = !!item.agent;
  // before the first answer only the card's own choice is known
  let label = chosenLabel(null, item.agent);
  let says = label && `${p.runsOn} ${label}`;
  if (pick.view) {
    const { view, on } = pick;
    // the other role runs on its own setting where the card chose no harness and model, with the card's effort where it chose one
    const other: CardRole = role === 'explorer' ? 'worker' : 'explorer';
    const group = view.agents[other];
    const second: OnModel = own.harness && own.model ? on : { harness: group.harness, model: group.model, effort: own.effort ?? group.effort };
    const differs = second.harness !== on.harness || second.model !== on.model || second.effort !== on.effort;
    label = onModelLabel(view, on);
    says = [`${p.runsOn} ${label}`, differs ? p.other[other](onModelLabel(view, second)) : ''].filter(Boolean).join(', ');
  }
  return (
    <span className={['agent-choice', chosen && 'chosen', saving && 'saving'].filter(Boolean).join(' ')} ref={box}>
      <button
        className="btn agent-choice-btn"
        title={says ? `${says}. ${p.hint}` : p.hint}
        aria-label={says || p.hint}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => {
          if (!open) agentsView().then(setView, () => {});
          setOpen(!open);
        }}
      >
        <ChipIcon />
        {/* Claude Code goes without saying beside its models' names; Codex is named */}
        {chosen && <span className="agent-choice-label">{label.replace(`${t.harnesses.claude} · `, '')}</span>}
      </button>
      {chosen && (
        <button className="btn agent-choice-reset" title={p.reset} aria-label={p.reset} onClick={() => void act({ action: 'agent', agent: null }).catch(() => {})}>
          ×
        </button>
      )}
      {open &&
        createPortal(
          <div className="snooze-menu agent-menu" role="menu" ref={menu}>
            {says && <div className="snooze-h agent-runs-on">{says}</div>}
            {pick.view ? <ModelMenu view={pick.view} onView={setView} harnesses={HARNESSES} on={pick.on} onModel={pick.pickModel} onEffort={pick.pickEffort} /> : <Loading text={p.loading} />}
          </div>,
          document.body,
        )}
    </span>
  );
}

/** A chip, for what an agent runs on. */
const ChipIcon = () => (
  <svg className="agent-chip" viewBox="0 0 16 16" width="15" height="15" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round">
    <rect x="4" y="4" width="8" height="8" rx="1.5" />
    <rect x="6.3" y="6.3" width="3.4" height="3.4" rx=".5" />
    <path d="M6.5 1.8v2.2M9.5 1.8v2.2M6.5 12v2.2M9.5 12v2.2M1.8 6.5h2.2M1.8 9.5h2.2M12 6.5h2.2M12 9.5h2.2" />
  </svg>
);

/** A line in a menu for what is still on its way. */
const Loading = ({ text }: { text: string }) => (
  <div className="agent-loading" role="status">
    {text}
  </div>
);

/** How long after an answer the harnesses are asked again while more of them is on its way. */
const PENDING_MS = 1000;

/** Whether the harnesses are to be asked again soon: none heard yet, or one is being asked for its models. */
export const viewPending = (view: AgentsView | null) => !view || view.harnesses.some((h) => h.pending);

/** Follows the harnesses of `view` while some are being asked for their models. The groups' settings stay as `view` has them, which the owner may be changing. */
export const usePendingModels = (view: AgentsView | null, onView: (update: (v: AgentsView | null) => AgentsView | null) => void) =>
  usePoll(!!view && viewPending(view), () => agentsView().then(({ harnesses }) => onView((v) => v && { ...v, harnesses }), () => {}), PENDING_MS);

/** The harnesses and the groups' settings, as last heard until asked again: until there are any, and while one is being asked for its models. */
export function useAgentsView(): [AgentsView | null, (v: AgentsView) => void] {
  const [view, setView] = useState<AgentsView | null>(last);
  useEffect(() => {
    let live = true;
    agentsView().then((v) => live && setView(v), () => {});
    return () => void (live = false);
  }, []);
  usePoll(viewPending(view), () => agentsView().then(setView, () => {}), PENDING_MS);
  return [view, setView];
}

/**
 * "Continue with Codex" (or another harness) on a card whose worker waits for the limit of its
 * harness (`from`), and beside it the chip button of a card's buttons, here naming what the new
 * agent runs on (`to` until the owner picks another), which opens the other harnesses' models and
 * efforts. `onGo` gets the pick.
 */
export function ContinueOn({ from, to, onGo }: { from: Harness; to: OnModel; onGo: (on: OnModel) => void }) {
  const [view, setView] = useAgentsView();
  const [on, setOn] = useState<OnModel>(to);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  usePlaced(open, menu, () => box.current!.getBoundingClientRect(), true);
  useMenuClose(open, [box, menu], () => setOpen(false), true);
  const pickModel = (harness: Harness, model: string) => {
    const takes = view ? effortsOf(modelChoices(view.harnesses.find((h) => h.id === harness), model), model) : AGENT_EFFORTS;
    setOn({ harness, model, effort: takes.includes(on.effort) ? on.effort : (takes.at(-1) ?? on.effort) });
  };
  return (
    <span className="agent-split" ref={box}>
      <button className="btn primary" onClick={() => onGo(on)}>
        {t.moveTo.button(t.harnesses[on.harness])}
      </button>
      <span className="agent-choice chosen alone">
        <button className="btn agent-choice-btn" title={t.moveTo.pickHint} aria-label={`${t.moveTo.pickHint}: ${onModelLabel(view, on)}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
          <ChipIcon />
          {/* the button beside it names the harness */}
          <span className="agent-choice-label">{onModelLabel(view, on).replace(`${t.harnesses[on.harness]} · `, '')}</span>
        </button>
      </span>
      {open &&
        createPortal(
          <div className="snooze-menu agent-menu" role="menu" ref={menu}>
            {view ? <ModelMenu view={view} onView={setView} harnesses={HARNESSES.filter((h) => h !== from)} on={on} onModel={pickModel} onEffort={(effort) => setOn({ ...on, effort })} /> : <Loading text={t.agentPick.loading} />}
          </div>,
          document.body,
        )}
    </span>
  );
}

/** What a picker shows as chosen: a harness's model and the effort it runs with. */
export interface OnModel {
  harness: Harness;
  model: string;
  effort: AgentEffort;
}

/**
 * The content of a menu of models (a card's start button, the Configuration's pickers, "Continue
 * with …"): each harness of `harnesses` with its models as the Configuration lists them (one not set
 * up named as such, one whose models are still loading with a line that says so), "Wait" first where `none` is given, then the efforts the chosen model takes.
 * `on`: what is checked; none while "Wait" is.
 */
export function ModelMenu({
  view,
  onView,
  harnesses,
  on,
  onModel,
  onEffort,
  none,
}: {
  view: AgentsView;
  onView: (v: AgentsView) => void;
  harnesses: readonly Harness[];
  on: OnModel | null;
  onModel: (h: Harness, model: string) => void;
  onEffort: (e: AgentEffort) => void;
  none?: { label: string; onPick: () => void };
}) {
  const listed = (h: Harness) => view.harnesses.find((x) => x.id === h);
  // the one checked among them even where no longer listed
  const choices = (h: Harness) => modelChoices(listed(h), on?.harness === h ? on.model : undefined);
  const efforts = t.config.agents.efforts;
  // the efforts the model takes (Codex lists them), the one chosen among them
  const takes = on ? effortsOf(choices(on.harness), on.model) : [];
  return (
    <>
      {none && (
        <button className="snooze-opt" role="menuitemradio" aria-checked={!on} onClick={none.onPick}>
          <Check on={!on} />
          {none.label}
        </button>
      )}
      {harnesses.map((h: Harness) => {
        const found = listed(h);
        // under the harness's name, whatever of it can be chosen already above it
        const state = found?.loading ? <Loading text={t.agentPick.loading} /> : found?.failed ? <div className="agent-none">{t.agentPick.failed}</div> : null;
        if (!found?.ready && !found?.loading)
          return (
            <div key={h} className="snooze-h agent-h">
              {t.config.agents.notReady(t.harnesses[h])}
            </div>
          );
        if (h === 'opencode')
          return (
            <div key={h} className="agent-group" role="group" aria-label={t.harnesses[h]}>
              <div className="snooze-h agent-h">{t.harnesses[h]}</div>
              <OpencodeModels choices={choices(h)} partial={!!state} checked={on?.harness === h ? on.model : undefined} onModel={(m) => onModel(h, m)} />
              {state}
              {(found.hosts ?? []).filter((on) => on.loading).map((on) => <Loading key={on.name} text={t.agentPick.loadingOn(on.name)} />)}
            </div>
          );
        return (
          <div key={h} className="agent-group" role="group" aria-label={t.harnesses[h]}>
            <div className="snooze-h agent-h">{t.harnesses[h]}</div>
            {choices(h).map((m) => {
              const checked = on?.harness === h && on.model === m.value;
              return (
                <button key={m.value} className="snooze-opt" role="menuitemradio" aria-checked={checked} onClick={() => onModel(h, m.value)}>
                  <Check on={checked} />
                  {modelLabel(h, m)}
                  {m.version && <span className="agent-version">{m.version}</span>}
                </button>
              );
            })}
            {state}
            <HarnessUpdate harness={h} view={view} onView={onView} />
          </div>
        );
      })}
      {/* a model that takes no effort (an OpenCode model without variants) offers none */}
      {on && takes.length > 0 && (
        <>
          <div className="snooze-h agent-h agent-effort-h">{t.agentPick.effort}</div>
          <div className="agent-efforts" role="group" aria-label={t.agentPick.effort}>
            {(takes.includes(on.effort) ? takes : [...takes, on.effort]).map((e) => (
              <button key={e} className={on.effort === e ? 'agent-effort on' : 'agent-effort'} role="menuitemradio" aria-checked={on.effort === e} onClick={() => onEffort(e)}>
                {efforts[e]}
              </button>
            ))}
          </div>
        </>
      )}
    </>
  );
}

/** A harness, model and effort as a picker's button names them: "Codex · Sol 6.1 · effort high"; without the effort for a model that takes none. */
export function onModelLabel(view: AgentsView | null, on: OnModel): string {
  const choice = modelChoices(view?.harnesses.find((h) => h.id === on.harness), on.model).find((c) => c.value === on.model);
  const model = `${modelLabel(on.harness, choice ?? { value: on.model })}${choice?.version ? ` ${choice.version}` : ''}`;
  const effort = !choice || choice.efforts.length ? t.agentPick.chosenEffort(t.config.agents.efforts[on.effort]) : '';
  return [t.harnesses[on.harness], model, effort].filter(Boolean).join(' · ');
}

/** How many models of a provider OpenCode's menu shows before "N more", unless one more or two would be all. */
const SHOWN = 5;

/** A model's name in OpenCode's menu, where "free" stands beside it: without the "(free)" or "Free" its name may end with. */
const shortName = (m: ModelChoice) => {
  const name = modelLabel('opencode', m);
  return m.free ? name.replace(/\s*\(free\)$|\s+free$/i, '') || name : name;
};

/**
 * OpenCode's part of a menu of models: a search field over every model it lists, and the models by
 * provider (`providerGroups`: those on this machine first, then the free ones before the others),
 * each provider's first few with "N more" for the rest, all of them while a search narrows them. The
 * one checked shows in its group in any case. `partial`: a line under it says that they are still
 * loading, or could not be.
 */
function OpencodeModels({ choices, partial, checked, onModel }: { choices: ModelChoice[]; partial: boolean; checked: string | undefined; onModel: (model: string) => void }) {
  const [query, setQuery] = useState('');
  const [all, setAll] = useState<ReadonlySet<string>>(new Set());
  const field = useRef<HTMLInputElement>(null);
  // the menu keeps the width it opened with while a search narrows it to shorter names
  useLayoutEffect(() => {
    const menu = field.current?.closest<HTMLElement>('.agent-menu');
    if (menu) menu.style.minWidth = `${menu.offsetWidth}px`;
  }, []);
  const p = t.agentPick;
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  // OpenCode's own default stands above the providers, while no search narrows them
  const fallback = choices.find((c) => c.value === OPENCODE_PRESET);
  const models = choices.filter((c) => c !== fallback);
  const hits = words.length ? models.filter((c) => words.every((w) => `${c.name ?? ''} ${c.value} ${c.provider?.name ?? ''} ${c.provider?.host ?? ''}`.toLowerCase().includes(w))) : models;
  // a local server by where it serves from: this machine, or a host
  const heading = (provider: ModelProvider) => (provider.local ? (provider.host ? p.onHost(provider.host, provider.local) : p.local(provider.local)) : undefined);
  const groups = providerGroups(hits);
  return (
    <>
      <input
        ref={field}
        className="agent-search"
        type="search"
        placeholder={p.search}
        aria-label={p.search}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
        // the menu's own keys (Escape aside) are the field's while it has the focus
        onKeyDown={(e) => e.key !== 'Escape' && e.stopPropagation()}
      />
      {fallback && !words.length && (
        <button className="snooze-opt" role="menuitemradio" aria-checked={checked === fallback.value} onClick={() => onModel(fallback.value)}>
          <Check on={checked === fallback.value} />
          {modelLabel('opencode', fallback)}
          {fallback.version && <span className="agent-version">{fallback.version}</span>}
        </button>
      )}
      {!groups.length && !partial && <div className="agent-none">{p.none}</div>}
      {groups.map(({ provider, models }) => {
        const key = providerKey(provider);
        const whole = words.length > 0 || all.has(key) || models.length <= SHOWN + 2;
        const first = whole ? models : models.slice(0, SHOWN);
        // the one checked, where it is not among the first
        const shown = first.some((m) => m.value === checked) ? first : [...first, ...models.filter((m) => m.value === checked)];
        return (
          <div key={key} className="agent-group" role="group" aria-label={heading(provider) ?? provider.name}>
            <div className="snooze-h agent-provider">{heading(provider) ?? `${provider.name} · ${models.length}`}</div>
            {shown.map((m) => (
              <button key={m.value} className="snooze-opt" role="menuitemradio" aria-checked={m.value === checked} title={m.value} onClick={() => onModel(m.value)}>
                <Check on={m.value === checked} />
                {shortName(m)}
                {m.free && <span className="agent-version">{p.free}</span>}
              </button>
            ))}
            {shown.length < models.length && (
              <button className="snooze-opt agent-more" onClick={() => setAll(new Set([...all, key]))}>
                <Check on={false} />
                {p.more(models.length - shown.length)}
              </button>
            )}
          </div>
        );
      })}
    </>
  );
}

/**
 * A button that names what is chosen and opens a menu of models (`ModelMenu`) under it: the
 * Configuration's pickers. `name`: what it picks, for its accessible name.
 */
export function ModelPicker({ label, name, className, disabled, menu }: { label: string; name?: string; className?: string; disabled?: boolean; menu: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const list = useRef<HTMLDivElement>(null);
  usePlaced(open, list, () => box.current!.getBoundingClientRect(), true);
  useMenuClose(open, [box, list], () => setOpen(false), true);
  return (
    <span className={['model-picker', className].filter(Boolean).join(' ')} ref={box}>
      <button className="model-picker-btn" aria-label={name ? `${name}: ${label}` : label} aria-haspopup="menu" aria-expanded={open} disabled={disabled} onClick={() => setOpen(!open)}>
        <span className="model-picker-label">{label}</span>
        <svg className="agent-caret" viewBox="0 0 10 10" width="9" height="9" aria-hidden>
          <path d="M1.5 3.2h7L5 7.2z" fill="currentColor" />
        </svg>
      </button>
      {open &&
        createPortal(
          <div className="snooze-menu agent-menu" role="menu" ref={list}>
            {menu(() => setOpen(false))}
          </div>,
          document.body,
        )}
    </span>
  );
}

/**
 * A newer version of a harness (Claude Code, Codex) that is out, with the button that updates it, in
 * a card's menu of models and in the Configuration: a line for this machine and one for each host
 * whose installation is behind; while an update runs, the view is asked again until it is done, and
 * then has the new version's models.
 */
export function HarnessUpdate({ harness, view, onView }: { harness: Harness; view: AgentsView; onView: (view: AgentsView) => void }) {
  const found = view.harnesses.find((h) => h.id === harness);
  const hosts = (found?.hosts ?? []).filter((h) => h.update);
  const logins = (found?.hosts ?? []).filter((h) => h.loggedIn === false);
  const running = !!found?.update?.running || hosts.some((h) => h.update?.running);
  const [asked, setAsked] = useState<string | null>(null);
  usePoll(running, () => agentsView().then(onView, () => {}), 1500);
  const start = (host?: string) => {
    setAsked(host ?? '');
    api
      .updateHarness(harness, host)
      .then((v) => ((last = v), onView(v)))
      .catch(() => {})
      .finally(() => setAsked(null));
  };
  const name = t.harnesses[harness];
  const line = (update: HarnessUpdateState, now: string | undefined, host?: string) => {
    const u = t.harnessUpdate;
    return (
      <div key={host ?? ''} className={update.error ? 'harness-update failed' : 'harness-update'} title={now ? u.hint(now, host) : undefined}>
        <span className="harness-update-text">{update.running ? u.running(name, host) : update.error ? u.failed(update.error, host) : u.out(name, update.version, host, now)}</span>
        {!update.running && (
          <button className="btn" disabled={asked === (host ?? '')} onClick={() => start(host)}>
            {update.error ? u.again : u.button}
          </button>
        )}
      </div>
    );
  };
  if (!found?.update && !hosts.length && !logins.length) return null;
  return (
    <>
      {found?.update && line(found.update, found.version)}
      {hosts.map((h) => line(h.update!, h.version, h.name))}
      {logins.map((h) => (
        <HostLogin key={`login ${h.name}`} harness={harness} host={h.name} onView={onView} />
      ))}
    </>
  );
}

/**
 * A host whose Gemini is not logged in there, with a button that logs it in: a terminal here runs
 * agy's login there over SSH, where the owner signs in with Google and pastes the code. The view is
 * then asked again until the host's next look finds it logged in, and the line goes.
 */
function HostLogin({ harness, host, onView }: { harness: Harness; host: string; onView: (view: AgentsView) => void }) {
  // the terminal opens on the machine Obeya runs on: another device gets the line without the button
  const here = useAsked(!phoneView() && onThisMachine, !phoneView());
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState('');
  const [opened, setOpened] = useState(false);
  usePoll(opened, () => agentsView().then(onView, () => {}), 5000);
  const u = t.harnessUpdate;
  const name = t.harnesses[harness];
  const login = async () => {
    setBusy(true);
    setStatus('');
    try {
      const r = await api.setupLogin('needed', 'geminiLogin', false, host);
      setOpened(true);
      setStatus(r.opened ? t.setup.terminalOpen : `${t.setup.noTerminal} ${r.command}`);
    } catch (e) {
      setStatus(failText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="harness-update">
      <span className="harness-update-text">
        {u.notLoggedIn(name, host)}
        {status && <span className="harness-update-status" role="status">{status}</span>}
      </span>
      {here && (
        <button className="btn" disabled={busy} title={u.logInHint(name, host)} onClick={() => void login()}>
          {u.logIn}
        </button>
      )}
    </div>
  );
}

/** The mark before a menu's entry that is chosen; its room where it is not. */
export const Check = ({ on }: { on: boolean }) => (
  <span className="agent-check" aria-hidden>
    {on ? '✓' : ''}
  </span>
);

/**
 * Where this browser keeps the name a harness gave a model: the server asks the harnesses for theirs
 * anew every ten minutes and after a restart, which takes seconds, and a card opened meanwhile names
 * its model all the same.
 */
const nameKey = (harness: Harness, model: string) => `obeya-model-name/${harness}/${model}`;

/**
 * Beside the conversation's heading (on the phone in `AgentLine`): the harness, model and effort the card's agent session runs on;
 * once the card is started and before that session is there (Obeya checks it, it waits in the queue,
 * its workspace is made ready), what it will run on: the card's choice over the workers' setting. Not on a card whose buttons start its
 * agent, which names that among them, unless it is an idea whose exploration agent has a session already: that one's model shows.
 */
export function RunsOn({ item }: { item: Item }) {
  // a card whose buttons start its agent names that among them, once (`AgentChoice`); an idea's exploration agent at work is no
  // agent those buttons start, and the chip names only what the next message runs on
  const among = (item.state === 'planned' && !item.queue) || item.state === 'proposal' || (item.state === 'idea' && !item.archivedAt && !item.runsOn);
  const starting = !item.runsOn && (item.state === 'working' || (item.state === 'planned' && !!item.queue));
  // Codex's, Gemini's and OpenCode's models go by the names their harness gives them, as in the menu and before the session started
  const codex = !!item.runsOn && named(item.runsOn.harness);
  const [view, setView] = useState<AgentsView | null>(last);
  useEffect(() => {
    if (!starting && !codex) return;
    let live = true;
    agentsView().then((v) => live && setView(v), () => {});
    return () => void (live = false);
  }, [starting, codex]);
  const ran = item.runsOn;
  const listedName = ran && view?.harnesses.find((h) => h.id === ran.harness)?.models.find((m) => m.id === ran.model)?.name;
  useEffect(() => {
    if (ran && codex && listedName) write(local, nameKey(ran.harness, ran.model), listedName);
  }, [listedName, codex]);
  if (among) return null;
  // on another machine than Obeya's: its name; until it has a workspace, the one the owner chose
  const on = item.workspace ?? item.keptIn;
  const host = on ? hostOf(on) : (item.machine?.host ?? undefined);
  const where = (says: string) => (host ? `${says}. ${t.machinePick.says(host, false)}` : says);
  const there = host && ` · ${host}`;
  const efforts = t.config.agents.efforts;
  // holds the line's place until the names are there, so nothing below it moves
  const comes = <span className="runs-on">{'\u00a0'}</span>;
  if (item.runsOn) {
    const { harness, model, effort } = item.runsOn;
    const kept = codex ? read(local, nameKey(harness, model)) : null;
    // not the id first and the name a moment later
    if (codex && !view && !kept) return comes;
    const given = listedName ?? kept;
    const name = harness === 'opencode' ? modelLabel(harness, { value: model, ...(given ? { name: given } : {}) }) : codex ? (given ?? model) : modelName(model);
    return (
      <span className="runs-on" title={where(t.talk.runsOn(t.harnesses[harness], model, effort && efforts[effort]))}>
        {/* Gemini's models carry their harness's name already (Gemini 4 Neon) */}
        {name.startsWith(t.harnesses[harness]) ? name : `${t.harnesses[harness]} · ${name}`}
        {effort && ` · ${t.agentPick.chosenEffort(efforts[effort])}`}
        {there}
      </span>
    );
  }
  if (!starting) return null;
  if (!view) return comes;
  const group = view.agents.worker;
  const own = item.agent ?? {};
  const runs = own.harness && own.model ? { harness: own.harness, model: own.model } : group;
  const label = [agentLabel(view, runs.harness, runs.model), t.agentPick.chosenEffort(efforts[own.effort ?? group.effort])].join(' · ');
  return (
    <span className="runs-on" title={where(t.talk.startsOn(label))}>
      {label}
      {there}
    </span>
  );
}

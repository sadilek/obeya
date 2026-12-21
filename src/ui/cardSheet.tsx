// What the views of an open card share: how an action on it goes, its head and state line, and the
// boxes and buttons several kinds of card have.

import { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import type { CardAction, CardPatch, ClonePool, Item, RepoRef } from '../core/types';
import { archiveRefusal, finishingUp, snoozable, stoppable } from '../core/card';
import { api, type Field } from './api';
import { CreatedCardLink, Naming } from './cardLink';
import { CardIdRoom } from './cardNumber';
import { Body, Inline, plain } from './markdown';
import { Cards } from './message';
import { shownTitle } from './parts';
import { AgentChoice, ContinueOn } from './agentPick';
import { AgentLine, TalkElsewhere } from './conversation';
import { MachineChoice } from './machinePick';
import { useFitHeight } from './fitHeight';
import { contributorChoice, SnoozeMenu } from './snooze';
import { clock as time, snoozeWhen, stateLabel, t } from './strings';

/**
 * What the panel does after an action: fold the card and confirm (with undo, when it has one), or stay open.
 * With `pending`, the card folds at once, before the server has answered, and says so until it has.
 * `ack` is empty where the server's own line confirms it. `ackFor`: with `pending`, the confirmation as the server's answer has it, where that differs from `ack`.
 */
export type ActDone =
  | { close: true; ack: string; ackFor?: (result: unknown) => string | undefined; undo?: () => unknown; pending?: string }
  /** `rejects`: the call rejects once Obeya's refusal shows, so a field that sent words with it keeps them. */
  | { close: false; rejects?: true };

/** An action the server is still at, after its card has folded: the answer confirms it or tells why not. */
export type Pending = { card: string; title: string; answered: Promise<unknown> };

/** An action on the open card, after its edits are saved; a failure shows on the card. */
export type Act = (a: CardAction, done: ActDone) => Promise<void>;

/** Any call for the open card, as `Act` goes: after its edits are saved, a failure shown on the card. */
export type Run = (fn: () => Promise<unknown>, done: ActDone) => Promise<void>;

/** Words typed (or, `spoken`, dictated) into a field of the card: straight to its agent where one listens, else the Coordinator reads them like spoken ones; the panel does not wait. */
export type Tell = (text: string, images: string[] | undefined, field: Field, replyTo?: number, spoken?: boolean) => void | Promise<void>;

/** The head of an open card: what kind it is (a plain task says nothing of its kind), and its title, a field to type it into where `onEdit`. */
export function CardHead({ item, kind, onEdit }: { item: Item; kind: string; onEdit?: false | ((p: CardPatch) => void) }) {
  return (
    <>
      <CardIdRoom n={item.number} createdAt={item.createdAt} />
      {kind && <div className="p-kind">{kind}</div>}
      {onEdit ? <ManualTitle item={item} onEdit={onEdit} /> : <div className="p-title">{shownTitle(item)}</div>}
    </>
  );
}

/**
 * An open card's state line: its state (or `label`), what its kind adds (`children`), the usage
 * limit its agent waits for, and when it went into the archive; on the phone, under it, what its
 * agent runs on. `paused`: it stands still.
 */
export function StateLine({ item, label, paused, children }: { item: Item; label?: string; paused?: boolean; children?: ReactNode }) {
  const onPhone = useContext(TalkElsewhere);
  return (
    <div className={['p-state', finishingUp(item) && 'finishing', paused && 'paused'].filter(Boolean).join(' ')}>
      ● {label ?? stateLabel(item)}
      {children}
      {/* its agent (not its worker, which says so in its status line) waits for the usage limit or an outage, until when */}
      {item.limitedUntil && <span className="p-status"> · {(item.limitedByOutage ? t.unreachableUntil : t.limitedUntil)(time(item.limitedUntil))}</span>}
      {item.archivedAt && <span className="p-status"> · {t.archive.when(new Date(item.archivedAt))}</span>}
      {onPhone && <AgentLine item={item} />}
    </div>
  );
}

/**
 * On an accepted proposal its agent withdrew or replaced since: who did, why, and the choice to
 * remove the card (as "Delete" does, its worker stopped, with an undo) or keep it.
 */
export function SupersededBox({ item, all, act, onDelete }: { item: Item; all: Item[]; act: Act; onDelete: () => void }) {
  const s = item.superseded;
  if (!s) return null;
  // the replacement under its title now, if it is still on the canvas
  const replacement = s.by ? all.find((x) => x.id === s.by) : undefined;
  return (
    <div className="question superseded">
      <h4>{s.by ? <Naming text={t.superseded.by} cards={[{ card: replacement, title: replacement?.title ?? s.title ?? '' }]} /> : t.superseded.withdrawn}</h4>
      {s.why && <div className="q-text">{s.why}</div>}
      <div className="actions">
        <button className="btn danger" title={t.superseded.removeHint} onClick={onDelete}>
          {t.remove}
        </button>
        <button className="btn" title={t.superseded.keepHint} onClick={() => act({ action: 'keep' }, { close: false })}>
          {t.superseded.keep}
        </button>
      </div>
    </div>
  );
}

/**
 * Below the card's text: the cards whose agents reported the same matter, each with what it adds. What
 * came in while the card's agent was at work stands in its conversation instead (`Addendum.noted`).
 */
export function Addenda({ item }: { item: Item }) {
  const { items } = useContext(Cards);
  const addenda = item.addenda?.filter((a) => !a.noted);
  if (!addenda?.length) return null;
  return (
    <div className="addenda">
      {/* reports of agents outside Obeya are no cards: the heading counts none, each names its agent */}
      <b>{addenda.some((a) => a.outside) ? t.addenda.byAny : t.addenda.by(new Set(addenda.map((a) => a.from.id)).size)}</b>
      {addenda.map((a) => (
        <div key={a.id}>
          {a.outside ? `${plain(a.from.title)} ${t.addenda.outside}` : <CreatedCardLink entry={a.from} card={items.find((x) => x.id === a.from.id)} />}
          {/* a list, a heading or a code block starts on a line of its own */}
          {a.text && <Body md={`${t.addenda.text}${/^(?:[-*+#>|]|\d+[.)]|```)/.test(a.text) ? '\n\n' : ' '}${a.text}`} />}
        </div>
      ))}
    </div>
  );
}

/** On an agent's proposal, and the card it became while nobody works on it: the card there already it shares a part with. */
export function OverlapHint({ item }: { item: Item }) {
  const { items } = useContext(Cards);
  const o = item.overlaps;
  if (!o) return null;
  const [before, after] = (o.objected ? t.addenda.objected : t.addenda.overlaps)('\u0000').split('\u0000');
  return (
    <p className="overlap-hint">
      {before}
      <CreatedCardLink entry={o.card} card={items.find((x) => x.id === o.card.id)} />
      {after} <Inline md={o.why} />
    </p>
  );
}

/** On a card whose repository does not run on the canvas: no agent works on it until that is back. */
export function RepoDownBox({ item }: { item: Item }) {
  if (!item.repoDown) return null;
  // Stop, then Archive or Delete: on the owner's own tasks, not on a workstream or a prototype, which neither takes
  const stops = stoppable(item) && item.kind === 'task' && item.source === 'manual' && !item.prototypeOf;
  return (
    <div className="question repo-down">
      <div className="q-text">
        {t.repoDown.long(item.repo)}
        {stops && ` ${t.repoDown.stopHint}`}
      </div>
    </div>
  );
}

/**
 * A card whose worker waits for its harness's limit while another harness could take over: says so,
 * with "Continue with …", which has an agent there go on now instead of waiting.
 */
export function MoveToBox({ item, act }: { item: Item; act: Act }) {
  const m = item.moveTo;
  if (!m) return null;
  const say = m.outage ? t.moveTo.outage : t.moveTo.limit;
  return (
    <div className="question move-to">
      <div className="q-text">{say(t.harnesses[m.from], snoozeWhen(m.until), t.harnesses[m.to.harness])}</div>
      <div className="actions">
        <ContinueOn from={m.from} to={m.to} onGo={(agent) => act({ action: 'continueElsewhere', agent }, { close: false })} />
      </div>
    </div>
  );
}

/**
 * "Later …" in a card's action row, on any card the owner can snooze that is not snoozed yet (a
 * snoozed one changes its time on its line in the conversation).
 */
export function Later({ item, act }: { item: Item; act: Act }) {
  if (!snoozable(item) || item.snoozed) return null;
  return (
    <SnoozeMenu
      label={t.snooze.button}
      also={contributorChoice(item, () => void act({ action: 'awaitContributor' }, { close: false }))}
      onSnooze={(until) => void act({ action: 'snooze', until }, { close: false })}
    />
  );
}

/**
 * Among a card's buttons, after those that start an agent: what that agent runs on, whichever of them
 * starts it, on which machine where the repository has several, and where to change both for this card.
 */
export function CardAgentPick({ item, repo, pools, act }: { item: Item; repo: RepoRef | undefined; pools: ClonePool[] | undefined; act: Act }) {
  return (
    <>
      <AgentChoice item={item} act={(a) => act(a, { close: false })} />
      <CardMachinePick item={item} repo={repo} pools={pools} act={act} />
    </>
  );
}

/** The machine alone: on a card in the queue that waits for room on one. */
export const CardMachinePick = ({ item, repo, pools, act }: { item: Item; repo: RepoRef | undefined; pools: ClonePool[] | undefined; act: Act }) => (
  <MachineChoice item={item} repo={repo} pool={pools?.find((p) => p.repo === item.repo)} act={(a) => act(a, { close: false })} />
);

/** "Start" in its variants (`label`, `hint`): starts the card. */
export function StartButton({ act, label, hint, disabled }: { act: Act; label: string; hint: string; disabled?: boolean }) {
  return (
    <button className="btn primary" disabled={disabled} title={hint} onClick={() => act({ action: 'start' }, { close: false })}>
      {label}
    </button>
  );
}

/** A go clicked while an agent works on the card ("Build it like this", "Accept and start"): it waits armed until the agent is done, its take-back beside it. */
export function Armed({ label, undo, onUndo }: { label: string; undo: string; onUndo?: () => void }) {
  return (
    <>
      <button className="btn primary armed" disabled aria-pressed>
        {label}
      </button>
      {/* without onUndo it is past taking back */}
      {onUndo && (
        <button className="btn" onClick={onUndo}>
          {undo}
        </button>
      )}
    </>
  );
}

/** Deletes the card (its host gives the undo). */
export const DeleteButton = ({ onDelete }: { onDelete: () => void }) => (
  <button className="btn danger" onClick={onDelete}>
    {t.delete}
  </button>
);

/**
 * Takes a finished card or a parked or dropped idea into the archive, or an archived one back onto
 * the canvas; `className`, `label` and `hint` dress the button that archives.
 */
export function ArchiveButton({ item, run, className = 'btn', label = t.archive.archive, hint }: { item: Item; run: Run; className?: string; label?: string; hint?: string }) {
  const title = plain(item.title);
  // a stopped task whose workspace holds work stays on the canvas, as does one marked to check; the button says why
  const refusal = archiveRefusal(item);
  const held = refusal === 'holdsWork' || refusal === 'marked';
  return item.archivedAt ? (
    <button className="btn" onClick={() => run(() => api.unarchive(item.id), { close: true, ack: t.archive.unarchived(title) })}>
      {t.archive.unarchive}
    </button>
  ) : (
    <button className={className} disabled={held} title={refusal === 'marked' ? t.check.archiveHeld : held ? t.archive.holdsWork : hint} onClick={() => run(() => api.archive(item.id), { close: true, ack: t.archive.archived(title), undo: () => api.unarchive(item.id) })}>
      {label}
    </button>
  );
}

function ManualTitle({ item, onEdit }: { item: Item; onEdit: (p: CardPatch) => void }) {
  // a local draft: the server echo must not overwrite what is being typed
  const [title, setTitle] = useState(item.title);
  // one line of text that wraps: a long title shows in full instead of running out of the box
  const ref = useRef<HTMLTextAreaElement>(null);
  useFitHeight(ref, title);
  // a title given while the card is open shows (Obeya named it, an issue's author renamed it), unless the owner has typed in the field
  const typed = useRef(false);
  useEffect(() => {
    if (!typed.current && item.title && (!title || item.entry)) setTitle(item.title);
  }, [item.title]);
  return (
    <textarea
      ref={ref}
      className="p-title"
      rows={1}
      value={title}
      placeholder={t.titleOptional}
      maxLength={200}
      onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
      onChange={(e) => {
        const v = e.target.value.replace(/\s*\n\s*/g, ' ');
        typed.current = true;
        setTitle(v);
        onEdit({ title: v });
      }}
    />
  );
}

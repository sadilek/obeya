// The machine a card's agent works on, where its repository has several: the first with room until the
// owner picks one for this card. A button beside the one for the model (`AgentChoice`), on every
// card whose buttons start an agent, and on one in the queue that waits for room on a machine.

import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { poolHost, roomOn, takenUp, unreachable } from '../core/pool';
import { type CardAction, type ClonePool, type Item, machineOf, type PoolHost, type RepoMachine, type RepoRef } from '../core/types';
import { Check } from './agentPick';
import { useMenuClose, usePlaced } from './menu';
import { t } from './strings';

/** How a machine stands, beside its name in the menu. */
export function standing(h: PoolHost): string {
  const m = t.machinePick;
  if (unreachable(h)) return m.unreachable;
  if (h.unlimited) return m.noLimit;
  const room = roomOn(h);
  // a worktree can always be made: it is the slots that are taken
  return room ? m.room(room) : takenUp(h) && !h.worktrees ? m.noWorkspace : m.noSlot;
}

/** The machines the owner may choose from for the card: none where there is but one, where a new repository is made for it, or where its work lies on one already. */
export const machinesFor = (item: Item, repo: RepoRef | undefined): RepoMachine[] =>
  repo?.machines && repo.machines.length > 1 && item.kind !== 'project' && !item.newRepo && !item.workspace && !item.keptIn ? repo.machines : [];

/**
 * A small button with a computer that names on hover where the card's agent will work, and opens the
 * menu of the repository's machines, each with the room it has (`pool`). Only while the card has a
 * machine of its own does it name it, with a × back to the first with room.
 */
export function MachineChoice({ item, repo, pool, act }: { item: Item; repo: RepoRef | undefined; pool: ClonePool | undefined; act: (a: CardAction) => Promise<void> }) {
  // a start while the choice is still on its way would go by the one before
  const [saving, setSaving] = useState(false);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLSpanElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  usePlaced(open, menu, () => box.current!.getBoundingClientRect());
  useMenuClose(open, [box, menu], () => setOpen(false), true);
  const machines = machinesFor(item, repo);
  if (!machines.length) return null;
  const m = t.machinePick;
  const chosen = machineOf(repo, item);
  // an idea's own agent thinks it through where Obeya runs: the machine is its task's
  const idea = item.state === 'idea' || (item.state === 'proposal' && !!item.proposal?.idea);
  const says = chosen ? m.says(chosen.name, idea) : m.saysAny(idea);
  const pick = (machine: RepoMachine | null) => {
    setOpen(false);
    if (machine?.host === chosen?.host && !machine === !chosen) return;
    setSaving(true);
    act({ action: 'machine', machine: machine && { host: machine.host } })
      .catch(() => {})
      .finally(() => setSaving(false));
  };
  return (
    <span className={['agent-choice', chosen && 'chosen', saving && 'saving'].filter(Boolean).join(' ')} ref={box}>
      <button className="btn agent-choice-btn machine-choice-btn" title={`${says}. ${m.hint}`} aria-label={says} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ComputerIcon />
        {chosen && <span className="agent-choice-label">{chosen.name}</span>}
      </button>
      {chosen && (
        <button className="btn agent-choice-reset" title={m.reset} aria-label={m.reset} onClick={() => pick(null)}>
          ×
        </button>
      )}
      {open &&
        createPortal(
          <div className="snooze-menu agent-menu machine-menu" role="menu" ref={menu}>
            <div className="snooze-h agent-runs-on">{m.head(idea)}</div>
            <button className="snooze-opt" role="menuitemradio" aria-checked={!chosen} onClick={() => pick(null)}>
              <Check on={!chosen} />
              {m.any}
            </button>
            {machines.map((x) => {
              const host = poolHost(pool?.hosts, x.host);
              const on = !!chosen && chosen.host === x.host;
              return (
                <button key={x.host ?? ''} className="snooze-opt" role="menuitemradio" aria-checked={on} onClick={() => pick(x)}>
                  <Check on={on} />
                  <span className="machine-name">{x.name}</span>
                  {host && <span className="agent-version">{standing(host)}</span>}
                </button>
              );
            })}
            <div className="machine-waits">{m.waits}</div>
          </div>,
          document.body,
        )}
    </span>
  );
}

/** A computer, for where an agent works. */
const ComputerIcon = () => (
  <svg className="agent-chip" viewBox="0 0 16 16" width="15" height="15" aria-hidden fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round">
    <rect x="1.8" y="2.8" width="12.4" height="8.2" rx="1.3" />
    <path d="M8 11v2.4M5.2 13.6h5.6" />
  </svg>
);

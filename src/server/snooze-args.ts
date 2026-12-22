// What an agent's `snooze` names, checked the same for a worker and an idea's exploration agent: a
// time within the coming year, another card of the canvas to wait on (by its title) and the state
// it is to reach, or both; else why it cannot snooze so.

import { AWAITED_STATES, type Item, type Snooze } from '../core/types';
import { awaited, finished, laterTime } from '../core/card';
import { type Board, titleKey } from './board';
import { unaccepted } from './duplicates';

export interface SnoozeArgs {
  until?: unknown;
  /** The title of the card to wait on. */
  card?: unknown;
  /** What that card is to reach: 'done' (the default) or 'waits_for_owner'. */
  state?: unknown;
}

/** The time and the card the agent of `cardId` snoozes until, as its snooze keeps them; or why not, as the refusal says it. */
export function snoozeTarget(board: Board, cardId: string, { until, card: title, state }: SnoozeArgs): Pick<Snooze, 'until' | 'on'> | string {
  const named = typeof until === 'string' && until.trim() !== '';
  const at = named ? Date.parse(String(until)) : NaN;
  const when = named ? laterTime(at) : 'ok';
  if (when === 'none') return 'Not snoozed: give the time as ISO 8601 with your timezone offset (2026-10-31T08:00:00+01:00).';
  if (when === 'past') return `Not snoozed: that time has passed (it is ${new Date().toISOString()} now).`;
  if (when === 'far') return 'Not snoozed: snooze for a year at most.';
  let on: Snooze['on'];
  if (typeof title === 'string' && title.trim()) {
    const found = cardTitled(board, cardId, title.trim());
    if (typeof found === 'string') return `Not snoozed: ${found}`;
    const awaits = state === 'waits_for_owner' ? 'waitsForOwner' : AWAITED_STATES[0];
    const now = awaited(found, awaits);
    if (now === 'reached') return `Not snoozed: the card “${found.title}” ${awaits === 'done' ? 'is done already' : 'waits for the owner already'}.`;
    if (now) return `Not snoozed: the card “${found.title}” cannot get there now (${now}).`;
    on = { card: found.id, title: found.title, state: awaits };
  } else if (!named) return 'Not snoozed: give until, card, or both.';
  return { ...(named ? { until: new Date(at).toISOString() } : {}), ...(on ? { on } : {}) };
}

/**
 * The card of the canvas an agent means by `title`, to wait on: the one by that title (the open
 * one, of several), else the one whose title holds it, if only one does; else why there is none. A
 * proposal from outside Obeya the owner has not accepted is none: the agent reads nothing of it.
 */
function cardTitled(board: Board, cardId: string, title: string): Item | string {
  const items = board.items().filter((i) => i.id !== cardId && i.kind !== 'project' && !unaccepted(i));
  const key = titleKey(title);
  const exact = items.filter((i) => titleKey(i.title) === key);
  const pick = (of: Item[]) => of.findLast((i) => !i.archivedAt && !finished(i.state)) ?? of.at(-1)!;
  if (exact.length) return pick(exact);
  const near = items.filter((i) => !i.archivedAt && !finished(i.state) && titleKey(i.title).includes(key));
  if (near.length === 1) return near[0]!;
  if (near.length > 1) return `several cards have “${title}” in their title (${near.map((i) => `“${i.title}”`).join(', ')}); give one's full title.`;
  return `no card on the canvas is called “${title}”.`;
}

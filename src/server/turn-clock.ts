// How long each card's agent has been at its turn, for the bubble of the agent at work ("working …
// 3 min"): the time runs while the agent works, stands still while it is paused or held by the
// usage limit, and starts afresh with the next turn once one has ended.

import type { Item } from '../core/types';

/** Where a card's agent stands: at work, held in its turn (paused, at the usage limit, for a restart), or in no turn. */
export type TurnState = 'runs' | 'held' | 'none';

export class TurnClock {
  private clocks = new Map<string, { ms: number; since?: number }>();

  /** Notes where the card's agent stands now; returns the card's `turnTime`, none outside a turn. */
  at(cardId: string, state: TurnState, now = Date.now()): Item['turnTime'] {
    let c = this.clocks.get(cardId);
    if (state === 'none') {
      this.clocks.delete(cardId);
      return undefined;
    }
    // an agent paused before this Obeya run saw it work has no time to show
    if (!c && state === 'held') return undefined;
    if (!c) this.clocks.set(cardId, (c = { ms: 0 }));
    if (state === 'runs' && c.since === undefined) c.since = now;
    if (state === 'held' && c.since !== undefined) {
      c.ms += now - c.since;
      c.since = undefined;
    }
    return { ms: c.ms, ...(c.since !== undefined ? { since: new Date(c.since).toISOString() } : {}) };
  }

  /** Forgets the cards no longer on the canvas. */
  keep(ids: Set<string>) {
    for (const id of this.clocks.keys()) if (!ids.has(id)) this.clocks.delete(id);
  }
}

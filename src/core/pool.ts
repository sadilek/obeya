// How much room a machine of a repository's pool has (`PoolHost`), as the page and the Coordinator say it.

import type { PoolHost } from './types';

/** How many free clones of a machine no new card gets now. */
export const blockedOn = (h: PoolHost) => h.blocked?.length ?? 0;

/** How many new cards could start on a machine now: each takes a free clone that is not blocked, and a slot its busy workers leave; any number (`Infinity`) in worktrees without a cap. */
export const roomOn = (h: PoolHost) => h.unlimited ? Infinity : Math.max(0, Math.min(h.slots - h.busy.length, h.total - h.cards.length - blockedOn(h)));

/** Every clone of a machine is taken or blocked. */
export const takenUp = (h: PoolHost) => !h.unlimited && h.cards.length + blockedOn(h) >= h.total;

/** A machine whose clones cannot be reached now. */
export const unreachable = (h: PoolHost) => !!h.blocked?.length && h.blocked.every((b) => b.why === 'unreachable');

/** The machine a card's work lies on, by where its branch is kept (`Item.keptIn`: `host:/path`, or a path here); null: the one Obeya runs on. */
export const keptOn = (hosts: PoolHost[], keptIn: string) => hosts.find((h) => !h.here && keptIn.startsWith(`${h.name}:`)) ?? poolHost(hosts, null);

/** The part of the pool on a repository's machine (`RepoMachine.host`; null: the one Obeya runs on). */
export const poolHost = (hosts: PoolHost[] | undefined, host: string | null) => hosts?.find((h) => (host === null ? h.here : !h.here && h.name === host));

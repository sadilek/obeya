// Which harness is at its usage limit (or cannot be reached) on this machine right now, as the
// agents' turns found out: one stopped by the limit says until when, one that works again says it
// lifted. Shared by all canvases, so a group's fallback (`AgentSetting.fallback`) takes over for
// every agent that starts while the limit holds, not only for the one that ran into it; and a limit
// that lifts before its time (the owner reset it) lets every agent waiting for it go on at once.

import type { Harness } from '../core/agents';
import { Listeners } from '../core/watched';

/** A harness's limit as last heard of: until when it holds (milliseconds), and whether it is an outage rather than the usage limit. */
export interface HarnessLimit {
  until: number;
  outage?: true;
}

/** Hears that the limit of `harness` (on `host`, else here) lifted before its time: an agent waiting for it tries again now. */
export type OnLift = (harness: Harness, host: string | null) => void;

/** Who hears of a limit lifted early (`HarnessLimits.onLift`), for the agents that wait for it. */
export interface LiftNews {
  onLift(fn: OnLift): () => void;
}

/**
 * How often at most the agents waiting for one harness hear that its limit lifted early. A limit of
 * one model only (a weekly one, say) holds for the agents on it while those on another model work
 * on: each turn of theirs would otherwise send the waiting ones into the limit again and again.
 */
export const LIFT_GAP_MS = 5 * 60_000;

export class HarnessLimits extends Listeners implements LiftNews {
  /** By harness on this machine, or on a host (`<host> <harness>`), whose logins are its own. */
  private held = new Map<string, HarnessLimit>();
  private timers = new Map<string, ReturnType<typeof setTimeout>>();
  private lifts = new Set<OnLift>();
  /** When the waiting agents last heard of a lift, by key; and the news held back until `LIFT_GAP_MS` has passed. */
  private told = new Map<string, number>();
  private later = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(private gapMs = LIFT_GAP_MS) {
    super();
  }

  /** A turn on `harness` (on `host`, else here) stopped at its limit, which holds until `until`. */
  hit(harness: Harness, until: number, outage = false, host?: string | null) {
    const key = keyOf(harness, host);
    const before = this.held.get(key);
    this.held.set(key, { until, ...(outage ? { outage: true as const } : {}) });
    // news of a lift held back for the gap is stale now: the limit holds again
    clearTimeout(this.later.get(key));
    this.later.delete(key);
    clearTimeout(this.timers.get(key));
    // a timer runs at most about 24 days
    const timer = setTimeout(() => this.drop(key), Math.min(Math.max(0, until - Date.now()), 2 ** 31 - 1));
    timer.unref?.();
    this.timers.set(key, timer);
    if (!before || before.until !== until || !!before.outage !== outage) this.emit();
  }

  /**
   * An agent on `harness` (on `host`, else here) works: whatever held it has lifted. Before its
   * time, the agents waiting for it hear so and try again now.
   */
  lifted(harness: Harness, host?: string | null) {
    const key = keyOf(harness, host);
    const was = this.held.get(key);
    if (!this.drop(key) || !was || was.until <= Date.now()) return;
    this.tell(key, harness, host ?? null);
  }

  /** Hears of each limit that lifted before its time; returns what stops it. */
  onLift(fn: OnLift): () => void {
    this.lifts.add(fn);
    return () => this.lifts.delete(fn);
  }

  /** The limit `harness` is at now on this machine, if any. */
  of(harness: Harness): HarnessLimit | undefined {
    const l = this.held.get(keyOf(harness));
    return l && l.until > Date.now() ? l : undefined;
  }

  /** Something that decides what runs where changed (the owner saved a fallback): who waits looks again. */
  changed() {
    this.emit();
  }

  /** The limit under `key` is gone (it lifted, or its time came); whether one was held. */
  private drop(key: string): boolean {
    clearTimeout(this.timers.get(key));
    this.timers.delete(key);
    if (!this.held.delete(key)) return false;
    this.emit();
    return true;
  }

  /** The agents waiting for `key` hear that it lifted: now, or once `gapMs` has passed since they last did. */
  private tell(key: string, harness: Harness, host: string | null) {
    if (this.later.has(key)) return;
    const wait = (this.told.get(key) ?? -Infinity) + this.gapMs - Date.now();
    const go = () => {
      this.later.delete(key);
      this.told.set(key, Date.now());
      for (const fn of [...this.lifts]) fn(harness, host);
    };
    if (wait <= 0) return go();
    const timer = setTimeout(go, wait);
    timer.unref?.();
    this.later.set(key, timer);
  }
}

const keyOf = (harness: Harness, host?: string | null) => (host ? `${host} ${harness}` : harness);

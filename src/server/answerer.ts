// The fast answerer of the conversation mode: one session of a small model on a harness's login
// (Claude Haiku first), started with the mode and asked one message at a time, whose reply comes
// piece by piece as it is written (`AgentSpec.talker`). Where that harness is not set up, not logged
// in or at its limit, a small model of another answers instead (`FallbackAnswerer`).

import { tmpdir } from 'node:os';
import { type Harness, modelName } from '../core/agents';
import type { AnsweredBy } from '../core/converse';
import type { AgentRuntime, AgentSession } from './runtime';

/** Named in full: the short name "haiku" still gave Haiku 4.5, which claimed to have done what it had no tool for. */
export const ANSWERER_MODEL = 'claude-haiku-5-5';
/** It, as the answerer names itself to the owner. */
export const ANSWERER_NAME = `Claude ${modelName(ANSWERER_MODEL)}`;

/**
 * What an answerer is told of itself, so that it does not make it up when asked: the model it runs
 * on, the one that answers in its place while it is at its rate limit, or the one it stands in for.
 */
export interface AnswererSelf {
  model: string;
  standIn?: string;
  standsInFor?: string;
}

/** A small, fast model on a harness that answers in the conversation mode. */
export interface TalkerModel {
  harness: Harness;
  /** As the harness takes it: Claude Code's model id, a Codex or Gemini family (its newest model on the machine), an OpenCode model. */
  model: string;
  /** Short name for the latency log. */
  label: string;
}

/**
 * The harnesses' small models, in the order they answer: each the fastest of its harness to its
 * first word, measured on 2026-12-17 (`scripts/measure-talkers.ts`; median after the first message):
 * Claude Haiku 0.90 s, Codex Luna 0.75 s, Gemini Hydrogen 1.79 s (Neon 2.46 s, Carbon 8 s).
 * OpenCode has no model every login reaches; it answers with the owner's own small model where
 * OpenCode's configuration names one (`small_model`).
 */
export const TALKER_MODELS: readonly TalkerModel[] = [
  { harness: 'claude', model: ANSWERER_MODEL, label: 'Haiku' },
  { harness: 'codex', model: 'gpt-#-luna', label: 'Codex Luna' },
  { harness: 'gemini', model: 'gemini-#-hydrogen', label: 'Gemini Hydrogen' },
];

/**
 * Why an answer did not come: the usage limit, or what went wrong (`status`: a cloud service's HTTP
 * status; `wait`: how long until it may be asked again, where the service told).
 */
export type Unanswered = ({ limit: true } | { error: string }) & { status?: number; wait?: number };

/** What answers the owner in the conversation mode: a harness's small model (`Answerer`), a fast cloud service (`converse-cloud.ts`), or a chain of them (`FallbackAnswerer`). */
export interface Talker {
  /** Characters read since start: when large, a fresh instance takes over. */
  readonly read: number;
  /** Short name for the latency log ("Haiku", "Cerebras", …). */
  readonly label?: string;
  ask(by: object, text: () => string | undefined, delta?: (text: string) => void): Promise<Unanswered | undefined>;
  /** How many more messages it may send now before a rate limit; left out where it knows none. */
  room?(): number;
  /** How long until its rate limit lets it send the next message (ms): 0 where it may now; left out where it knows none. */
  wait?(): number;
  /** The model that writes the answer being written (or wrote the last one), and what it stands in for. */
  by?(): AnsweredBy | undefined;
  interrupt(by: object): void;
  close(): void;
}

interface Asked {
  by: object;
  delta: (text: string) => void;
  end: (failed?: Unanswered) => void;
}

export class Answerer implements Talker {
  readonly label: string;
  private session: AgentSession | undefined;
  private asked: Asked | undefined;
  private failed: Unanswered | undefined;
  /** One message at a time. */
  private last: Promise<unknown> = Promise.resolve();
  private closed = false;
  /** Characters it has read since it started: what it knows of the conversation. */
  read = 0;

  constructor(
    private runtime: AgentRuntime,
    private system: string,
    private on: TalkerModel = TALKER_MODELS[0]!,
  ) {
    this.label = on.label;
    this.start();
  }

  private start() {
    this.read = 0;
    const session = this.runtime.start({
      cwd: tmpdir(),
      system: this.system,
      harness: this.on.harness,
      model: this.on.model,
      tools: [],
      talker: true,
      // there is no repository here whose settings anyone would have to trust
      untrusted: true,
      onEvent: (e) => {
        if (this.session && this.session !== session) return;
        if (e.type === 'delta') this.asked?.delta(e.text);
        else if (e.type === 'error') this.failed = e.limit && !e.limit.outage ? { limit: true } : { error: e.message };
        else if (e.type === 'idle') this.end();
      },
    });
    this.session = session;
    void session.done.then(() => {
      if (this.session !== session) return;
      // the next question starts a new one
      this.session = undefined;
      this.failed ??= { error: 'the session ended' };
      this.end();
    });
  }

  private end() {
    const { asked, failed } = this;
    this.asked = this.failed = undefined;
    asked?.end(failed);
  }

  /**
   * Asks for `by`, once what was asked before is answered: `text` is written then, from what is known
   * then, or nothing where it is no longer wanted. Settles with why there was no answer, if so.
   */
  ask(by: object, text: () => string | undefined, delta: (text: string) => void = () => {}): Promise<Unanswered | undefined> {
    const run = this.last.then(() => {
      if (this.closed) return undefined;
      const message = text();
      if (message === undefined) return undefined;
      if (!this.session) this.start();
      this.read += message.length;
      return new Promise<Unanswered | undefined>((end) => {
        this.asked = { by, delta: (d) => ((this.read += d.length), delta(d)), end };
        this.session!.send(message);
      });
    });
    this.last = run;
    return run;
  }

  /** Cuts off the answer to `by`, if that is being written. */
  interrupt(by: object) {
    if (this.asked?.by === by) this.session?.interrupt?.();
  }

  close() {
    this.closed = true;
    const s = this.session;
    this.session = undefined;
    s?.close();
    this.end();
  }
}

/** One that may answer in a chain (`FallbackAnswerer`). */
export interface Backend {
  label: string;
  make(): Talker;
  /** Whether it may answer now: its harness set up, logged in and not at its limit. Asked before each message. */
  usable?(): boolean;
  /** Its model as the owner sees it named; else its label. */
  by?: { model: string; via?: string };
  /** How long until its rate limit lets one of it, not made yet, send (ms): 0 where it may now. Once made, its talker's `wait` says. */
  wait?(): number;
}

type PassedOver = NonNullable<AnsweredBy['standsIn']>['why'];

/** How long a backend that hit its usage limit is left alone, unless it says it is usable again earlier than that is asked. */
const LIMIT_COOLDOWN_MS = 10 * 60_000;
/** How long a cloud service is left alone after a rate limit (429), where it says nothing of how long. */
const RATE_LIMIT_COOLDOWN_MS = 60_000;
/** How long one is left alone after an error (a network failure, a 5xx, a session that failed). */
const ERROR_COOLDOWN_MS = 15_000;

/**
 * Answers with the first of `backends` that may answer now, and goes on with the next, for the same
 * message, where one fails before it said a word (its usage limit, a rate limit, a timeout, an
 * error): the owner hears the answer of the next, not the failure. One that failed is left alone for
 * a while, then tried again first. One that takes over without having heard what was said since it
 * last answered hears it first (`seed`: the cards, the open card's text, the last exchanges).
 */
export class FallbackAnswerer implements Talker {
  private talkers: (Talker | undefined)[];
  private cooldownUntil: number[];
  /** Why each was left alone last. */
  private failedWhy: PassedOver[];
  private answeredBy: AnsweredBy | undefined;
  /** Exchanges answered, and up to which each backend's talker heard them. */
  private answered = 0;
  private heard: number[];
  private lastLabel: string;
  private closed = false;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    private backends: Backend[],
    /** Current cards and recent exchanges, prepended for a backend that takes over mid-conversation. */
    private seed: () => string = () => '',
    private now: () => number = Date.now,
    private cooldowns: { limit?: number; rateLimit?: number; error?: number } = {},
  ) {
    this.talkers = backends.map(() => undefined);
    this.cooldownUntil = backends.map(() => 0);
    this.failedWhy = backends.map(() => 'error');
    this.heard = backends.map(() => 0);
    this.lastLabel = backends[0]?.label ?? '';
  }

  get read() {
    return Math.max(0, ...this.talkers.map((t) => t?.read ?? 0));
  }

  get label() {
    return this.lastLabel;
  }

  by(): AnsweredBy | undefined {
    return this.answeredBy;
  }

  /** Why backend `i` may not answer now, and in how many ms it may again, where known; nothing where it may. */
  private passedOver(i: number): { why: PassedOver; back?: number } | undefined {
    const now = this.now();
    const until = this.cooldownUntil[i]!;
    if (now < until) return { why: this.failedWhy[i]!, ...(Number.isFinite(until) ? { back: until - now } : {}) };
    // its rate limit, as far as the service told, lets it send nothing now
    const talker = this.talkers[i];
    const wait = (talker ? talker.wait?.() : this.backends[i]!.wait?.()) ?? 0;
    if (wait > 0) return { why: 'rate', back: wait };
    if (!(this.backends[i]!.usable?.() ?? true)) return { why: 'unavailable' };
    return undefined;
  }

  /**
   * The backends to try now, in their order: those that may answer; where none may, the first not
   * left alone, else the first, whose failure then says why there is no answer.
   */
  private candidates(): number[] {
    const now = this.now();
    const all = this.backends.map((_, i) => i);
    const open = all.filter((i) => !this.passedOver(i));
    const rested = all.filter((i) => now >= this.cooldownUntil[i]!);
    return open.length ? open : rested.length ? [rested[0]!] : this.backends.length ? [0] : [];
  }

  private cooldown(failed: Unanswered): { ms: number; why: PassedOver } {
    if ('limit' in failed) return { ms: this.cooldowns.limit ?? LIMIT_COOLDOWN_MS, why: 'limit' };
    if (failed.status === 401 || failed.status === 403) return { ms: Infinity, why: 'key' };
    // as long as the service said, else a while
    if (failed.status === 429) return { ms: failed.wait ?? this.cooldowns.rateLimit ?? RATE_LIMIT_COOLDOWN_MS, why: 'rate' };
    return { ms: this.cooldowns.error ?? ERROR_COOLDOWN_MS, why: 'error' };
  }

  /** The model of backend `i`, and what it stands in for, if it is not the first: why the first was passed over. */
  private byOf(i: number, first: { why: PassedOver; back?: number } | undefined): AnsweredBy {
    const b = this.backends[i]!;
    const by: AnsweredBy = { ...(b.by ?? { model: b.label }) };
    if (i === 0 || !this.backends[0]) return by;
    return { ...by, standsIn: { for: this.backends[0].label, ...(first ?? { why: this.failedWhy[0]! }) } };
  }

  ask(by: object, text: () => string | undefined, delta: (text: string) => void = () => {}): Promise<Unanswered | undefined> {
    const run = this.last.then(async (): Promise<Unanswered | undefined> => {
      if (this.closed) return undefined;
      const message = text();
      if (message === undefined) return undefined;
      let failed: Unanswered | undefined;
      // why the first does not answer, as it was when the others were chosen
      let first = this.passedOver(0);
      for (const i of this.candidates()) {
        const backend = this.backends[i]!;
        let talker = this.talkers[i];
        if (!talker) {
          talker = this.talkers[i] = backend.make();
          // a new one has heard nothing; what was said before, the seed tells it
          this.heard[i] = 0;
        }
        const prefix = this.heard[i]! < this.answered ? this.seed() : '';
        let emitted = false;
        failed = await talker.ask(by, () => `${prefix}${message}`, (d) => {
          if (!emitted) {
            this.lastLabel = talker.label ?? backend.label;
            this.answeredBy = this.byOf(i, first);
          }
          emitted = true;
          delta(d);
        });
        if (this.closed) return failed;
        if (!failed) {
          this.answered++;
          this.heard[i] = this.answered;
          this.lastLabel = talker.label ?? backend.label;
          return undefined;
        }
        if (emitted) return failed;
        const rest = this.cooldown(failed);
        this.cooldownUntil[i] = this.now() + rest.ms;
        this.failedWhy[i] = rest.why;
        if (i === 0) first = { why: rest.why, ...(Number.isFinite(rest.ms) ? { back: rest.ms } : {}) };
        // its session may be broken: a new one takes over once it is tried again
        talker.close();
        this.talkers[i] = undefined;
        console.warn(`conversation: ${backend.label}: ${'error' in failed ? failed.error : 'usage limit'}; another answers`);
      }
      return failed;
    });
    this.last = run;
    return run;
  }

  /** The room of the one that would answer now. */
  room(): number {
    const i = this.candidates()[0];
    return (i === undefined ? undefined : this.talkers[i]?.room?.()) ?? Infinity;
  }

  interrupt(by: object) {
    for (const t of this.talkers) t?.interrupt(by);
  }

  close() {
    this.closed = true;
    for (const t of this.talkers) t?.close();
  }
}

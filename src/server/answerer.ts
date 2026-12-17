// The fast answerer of the conversation mode: one session of a small model on the Claude login,
// started with the mode and asked one message at a time, whose reply comes piece by piece as it is
// written (`AgentSpec.talker`).

import { tmpdir } from 'node:os';
import type { AgentRuntime, AgentSession } from './runtime';

/** Named in full: the short name "haiku" still gave Haiku 4.5, which claimed to have done what it had no tool for. */
export const ANSWERER_MODEL = 'claude-haiku-5-5';

/** Why an answer did not come: the usage limit, or what went wrong. */
export type Unanswered = { limit: true } | { error: string };

/** What answers the owner in the conversation mode: Claude Haiku (`Answerer`) or a fast cloud service (`converse-cloud.ts`). */
export interface Talker {
  /** Characters read since start: when large, a fresh instance takes over. */
  readonly read: number;
  /** Short name for the latency log ("Haiku", "Cerebras", …). */
  readonly label?: string;
  ask(by: object, text: () => string | undefined, delta?: (text: string) => void): Promise<Unanswered | undefined>;
  interrupt(by: object): void;
  close(): void;
}

interface Asked {
  by: object;
  delta: (text: string) => void;
  end: (failed?: Unanswered) => void;
}

export class Answerer implements Talker {
  readonly label = 'Haiku';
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
  ) {
    this.start();
  }

  private start() {
    this.read = 0;
    const session = this.runtime.start({
      cwd: tmpdir(),
      system: this.system,
      model: ANSWERER_MODEL,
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

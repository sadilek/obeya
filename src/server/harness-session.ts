// What the sessions of Codex, Gemini and OpenCode share, each a process Obeya speaks JSON-RPC with:
// the machine it runs on, the owner's messages reaching it in the order they came (the files they
// name copied to a host first), a folder's watch hearing of its calls, and how a start that fails
// is told.

import { join } from 'node:path';
import { messageOf } from '../core/text';
import { HostError, remote, type SshHost } from './hosts';
import type { RpcConnection } from './json-rpc';
import { type AgentEvent, type AgentSession, type AgentSpec, carryTo, lostEvent, withStderr } from './runtime';

/** A message for the agent, with images (files on the machine that reads them). */
export interface Message {
  text: string;
  images?: string[];
}

export abstract class HarnessSession implements AgentSession {
  abstract readonly done: Promise<void>;
  /** The connection to the harness's process, once started. */
  protected rpc: RpcConnection | undefined;
  /** Where the harness's hooks reach the session. */
  protected hooks: { close(): void } | undefined;
  protected closed = false;
  /** The host the session runs on, if not here; and whether its connection failed. */
  protected there: ReturnType<typeof remote> = null;
  protected lost = false;
  private unknownHost: unknown;
  /** Whether a message's images go to the agent as read here, rather than by their paths on its machine. */
  protected readonly imagesInline: boolean = true;
  /** For a session on a host: copies the files a message names there, once the host is ready. */
  private carry?: (text: string, images: string[]) => Promise<Message>;
  /** Lets messages to a host be carried, once the host is ready (or the session failed). */
  private carryable!: () => void;
  /** The messages carried to a host so far, one after the other. */
  private carrying: Promise<void> = new Promise((r) => (this.carryable = r));
  /** Messages on their way to the agent and not in its queue: a turn that ends meanwhile has more to come. */
  protected underway = 0;
  /** A folder's watch hears of calls one after the other. */
  private watching: Promise<void> = Promise.resolve();

  constructor(protected spec: AgentSpec) {
    try {
      this.there = remote(spec.cwd);
    } catch (e) {
      this.unknownHost = e;
    }
  }

  /** Runs the session to its end. */
  protected abstract run(): Promise<void>;
  /** Takes a message whose files are where the agent reads them. */
  protected abstract take(message: Message): void;
  abstract close(): void;

  /** Starts the session with its first message; what settles once it has ended, `done`. For the end of a constructor: `run` needs the session's own fields. */
  protected begin(firstMessage: string | undefined, images: string[] | undefined): Promise<void> {
    if (firstMessage !== undefined) this.send(firstMessage, images);
    return (this.unknownHost ? Promise.reject(this.unknownHost) : this.run())
      .catch((e) => {
        if (this.closed) return;
        if (this.there && (this.lost || e instanceof HostError)) this.emit(lostEvent(this.there.host.name));
        else this.emit({ type: 'error', message: this.failedWith(e) });
        // a start that failed leaves no process behind (nor a host's session with it)
        this.rpc?.close();
      })
      .finally(() => {
        this.carryable();
        this.hooks?.close();
        return this.cleanUp();
      });
  }

  /** What a session that failed says. */
  protected failedWith(e: unknown): string {
    return withStderr(messageOf(e), this.rpc?.stderr ?? '');
  }

  /** What else goes with the session once it has ended. */
  protected cleanUp(): void | Promise<void> {}

  send(text: string, images?: string[]) {
    if (this.closed) return;
    if (!this.there) return this.take({ text, images });
    // copied there first, keeping the order: the session takes a message once its files are there
    this.underway++;
    this.carrying = this.carrying.then(async () => {
      try {
        const carried = this.carry ? await this.carry(text, images ?? []) : { text, images };
        if (this.closed) return;
        this.take({ text: carried.text, images: this.imagesInline ? images : carried.images });
      } finally {
        this.underway--;
      }
    });
  }

  /** The host is ready: messages go there from now on, what they name into Obeya's directory `dir` there. */
  protected carryInto(host: SshHost, dir: string) {
    this.carry = (text, images) => carryTo(host, dir, text, images, join(host.o.home, 'files'));
    this.carryable();
  }

  protected emit(e: AgentEvent) {
    this.spec.onEvent(e);
  }

  /** Tells the folder's watch of a step, after those before it; settles once it is done. */
  protected watch(step: (w: NonNullable<AgentSpec['watch']>) => Promise<void>): Promise<void> {
    const w = this.spec.watch!;
    this.watching = this.watching.then(() => step(w)).catch((e) => console.error(`Obeya: a folder's watch failed: ${messageOf(e)}`));
    return this.watching;
  }
}

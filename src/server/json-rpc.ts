// JSON-RPC over the stdio of a harness's process, one JSON message per line: the connection Codex's
// app server (codex.ts) and an ACP agent (acp.ts) are both driven through.

import type { ChildProcess } from 'node:child_process';
import { messageOf } from '../core/text';
import { startHere, stderrTail, withStderr } from './runtime';
import { endTree, OWN_GROUP, spawnOptions, startArgv } from './spawn';

type Env = Record<string, string | undefined>;

/** A failure the other side reported for a request, or one an answer to its own request ends in: a JSON-RPC error. */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: number,
  ) {
    super(message);
  }
}

/** A process that speaks JSON-RPC: one started here, or one over `ssh` (`SshHost.session`). */
export type RpcProcess = Pick<ChildProcess, 'stdin' | 'stdout' | 'kill'> & { stderr?: ChildProcess['stderr']; once(event: string, listener: (...a: any[]) => void): unknown };

/** The program a connection starts here, or the process given that it speaks to (one on another machine, say). */
export type RpcEnd = { bin: string; args: string[]; cwd: string; env: Env } | { process: RpcProcess };

/**
 * A process and the JSON-RPC connection over its stdio: requests out and their answers,
 * notifications in, and the other side's own requests (a tool call, a permission to ask for),
 * answered by `onRequest`.
 */
export abstract class RpcConnection {
  private proc: RpcProcess;
  private next = 0;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; read?: (result: unknown) => void }>();
  private buffer = '';
  /** The process has ended: a request gets no answer any more. */
  private dead = false;
  /** Started here, rather than given (one over `ssh`, say). */
  private here: boolean;
  stderr = '';
  onNotification: (method: string, params: Record<string, unknown>) => void = () => {};
  onRequest: (method: string, params: Record<string, unknown>) => Promise<unknown> = async (method) => {
    throw new RpcError(`${method} is not handled`, -32601);
  };
  /** Settles with the exit code once the process has ended. */
  readonly exited: Promise<number | null>;
  /** What every message carries beside its content. */
  protected readonly envelope: Record<string, unknown> = { jsonrpc: '2.0' };

  /** `ended`: the message a request fails with once the process has ended. */
  constructor(
    o: RpcEnd,
    private ended: string,
  ) {
    this.here = !('process' in o);
    if ('process' in o) this.proc = o.process;
    else {
      const argv = startArgv(o.bin, o.args);
      this.proc = startHere(argv, { cwd: o.cwd, env: o.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: OWN_GROUP, ...spawnOptions(argv) });
    }
    const p = this.proc;
    this.exited = new Promise((resolve) => {
      p.once('error', (e: Error) => ((this.stderr += e.message), resolve(null)));
      // a process here has closed its pipes too once it is done; one given may have none of its own
      p.once(this.here ? 'close' : 'exit', (code: number | null) => resolve(code));
    });
    void this.exited.then(() => {
      this.dead = true;
      for (const q of this.pending.values()) q.reject(new RpcError(withStderr(ended, this.stderr)));
      this.pending.clear();
    });
    p.stdout!.setEncoding('utf8').on('data', (d: string) => this.take(d));
    p.stderr?.setEncoding('utf8').on('data', (d: string) => (this.stderr = stderrTail(this.stderr, d)));
    // a closed pipe as the process ends is no error of Obeya's
    p.stdin!.on('error', () => {});
  }

  /**
   * Sends a request; its answer settles the promise. `read` runs as the answer is read, in the order
   * of the other side's messages, before any message after it (the promise settles a moment later,
   * when those may have been read too).
   */
  request<T = Record<string, unknown>>(method: string, params: unknown = {}, read?: (result: unknown) => void): Promise<T> {
    if (this.dead) return Promise.reject(new RpcError(withStderr(this.ended, this.stderr)));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, ...(read ? { read } : {}) });
      this.write({ id, method, params });
    });
  }

  notify(method: string, params?: unknown) {
    this.write({ method, ...(params === undefined ? {} : { params }) });
  }

  /** Ends the process, and what it runs. */
  close() {
    if (this.here) endTree(this.proc as ChildProcess);
    else this.proc.kill();
  }

  /** The words of an error the other side reports. */
  protected wordsOf(e: { message?: string; data?: unknown }): string {
    return e.message ?? 'error';
  }

  private write(m: Record<string, unknown>) {
    if (this.proc.stdin!.writable) this.proc.stdin!.write(`${JSON.stringify({ ...this.envelope, ...m })}\n`);
  }

  private take(data: string) {
    this.buffer += data;
    let n: number;
    while ((n = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, n).trim();
      this.buffer = this.buffer.slice(n + 1);
      if (!line) continue;
      let m: { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string; code?: number; data?: unknown } };
      try {
        m = JSON.parse(line);
      } catch {
        continue;
      }
      if (m.method && m.id !== undefined) void this.answer(m.id, m.method, m.params ?? {});
      else if (m.method) this.onNotification(m.method, m.params ?? {});
      else if (typeof m.id === 'number') {
        const p = this.pending.get(m.id);
        this.pending.delete(m.id);
        p?.read?.(m.error ? undefined : m.result);
        if (m.error) p?.reject(new RpcError(this.wordsOf(m.error), m.error.code));
        else p?.resolve(m.result);
      }
    }
  }

  private async answer(id: number | string, method: string, params: Record<string, unknown>) {
    try {
      this.write({ id, result: (await this.onRequest(method, params)) ?? null });
    } catch (e) {
      this.write({ id, error: { code: (e instanceof RpcError && e.code) || -32603, message: messageOf(e) } });
    }
  }
}

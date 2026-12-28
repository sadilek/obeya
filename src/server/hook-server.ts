// Where a harness's hooks (its plugin, for OpenCode) reach the session they run for: a server on
// the loopback that only this session's token opens, hearing of each call the harness asks about.

import { randomBytes } from 'node:crypto';
import { messageOf } from '../core/text';

export class HookServer<Call> {
  private server: ReturnType<typeof Bun.serve>;
  private token = randomBytes(18).toString('base64url');

  /**
   * `named`: what a failure is logged as (`a Codex hook`). `on` answers a call, `failed` one that
   * `on` failed at. `respond`: an answer as the harness reads it, `undefined` where there is none
   * (as JSON, `{}` for none, unless given).
   */
  constructor(o: { named: string; on: (h: Call) => Promise<unknown>; failed?: (h: Call) => unknown; respond?: (answer: unknown) => Response }) {
    const respond = o.respond ?? ((answer: unknown) => Response.json(answer ?? {}));
    this.server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      // an answer may be the owner's, hours later
      idleTimeout: 0,
      fetch: async (req) => {
        if (new URL(req.url).pathname !== `/${this.token}` || req.method !== 'POST') return new Response('', { status: 404 });
        let h: Call;
        try {
          h = (await req.json()) as Call;
        } catch {
          return respond(undefined);
        }
        return respond(
          await o.on(h).catch((e) => {
            console.error(`Obeya: ${o.named} failed: ${messageOf(e)}`);
            return o.failed?.(h);
          }),
        );
      },
    });
  }

  get port(): number {
    return this.server.port!;
  }

  /** Where the hooks post to reach this server: here, or at the port forwarded to it from a host (`port`). */
  url(port = this.port): string {
    return `http://127.0.0.1:${port}/${this.token}`;
  }

  close() {
    void this.server.stop(true);
  }
}

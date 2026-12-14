// A card's app as the owner opens it: never at its own address, but through a proxy of Obeya's at
// an address of its own, so the app neither gets nor changes what their browser keeps for Obeya.
//
// On this machine that is `http://card-<code>.localhost:<port>`, a host no other page has: a browser
// keeps cookies per host whatever the port, so at `localhost` every app shares them with whatever
// else runs there. From another device, the app (`localhost:5173`, say) is out of reach: the proxy
// stands at the address other devices reach Obeya under, with a port of its own: through Tailscale
// `https://<machine>.<tailnet>.ts.net:<port>` (a `tailscale serve` entry to the proxy on 127.0.0.1),
// on another address `http://<address>:<port>`. The port is the app's own number where it is free,
// so the address reads like the app's. A machine has only the one name there, so Obeya's device
// cookie reaches this proxy, which lets in only paired devices by it, as Obeya does, and keeps it
// from the app.
//
// The proxy passes requests and WebSockets on to the app as if they came from this machine: under
// the app's own host, without what is Obeya's; what the app answers changes nothing of Obeya's in
// the browser either. It asks again and again where the card's app is (`Ask`), so it leads to
// nothing but a listener of the card's own (listeners.ts). For other devices it stays while the app
// answers, and goes once it no longer does, when the network changes, and when Obeya stops. On this
// machine it stays while the card offers the app, and comes back with Obeya at the same address, so
// an open tab goes on.

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SESSION_HEADER, WS_SESSION } from '../core/browser-session';
import { hostname, isLoopback } from './access';
import { KEY_HEADER } from './owner';
import type { NamedEntry, Tailscale } from './tailscale';

/** The `tailscale serve` entries Obeya made for cards' apps, in its home, so a restart removes those of a run that ended without it. */
const APPS_FILE = 'tailscale-serve-apps.json';
/** The proxies on this machine, in Obeya's home, so the next start has them back. */
const HERE_FILE = 'app-proxies.json';
/** How often Obeya looks whether the apps it makes reachable still answer. */
const SWEEP_MS = 60_000;
/** How long a look waits for the app to answer. */
const PROBE_MS = 1500;
/** Looks in a row an app may miss before its proxy goes: a dev server restarting answers again soon. */
const MISSES = 3;

/** Where other devices reach Obeya, and so the proxies in front of its cards' apps for them. */
export type Where = { via: 'tailscale'; name: string } | { via: 'address'; address: string };

/** Where the card's app answers now (a URL on this machine); `null` once none of the card's does. */
export type Ask = () => Promise<string | null>;

/** Where the card's app is, and whether the card still offers it. */
export interface App {
  at: Ask;
  offered: () => boolean;
}

/** Headers that belong to one connection and do not pass a proxy, and those a proxy before this one added. */
const HOP = ['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'host', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded'];
/** Headers by which a request names the owner to Obeya: this one's go no further. An app that is an Obeya itself (a scratch one) has its own. */
const OURS = [KEY_HEADER, SESSION_HEADER];
/** What an app may not tell the browser through the proxy: it would hold for the whole host, on another device Obeya's too (its cookies cleared, HTTPS or another server wanted for it). */
const HOST_WIDE = ['clear-site-data', 'strict-transport-security', 'public-key-pins', 'alt-svc'];
/** What the WebSocket handshake sets itself. */
const HANDSHAKE = /^sec-websocket-/;

/** An address as it stands in a URL: IPv6 in brackets. */
const inUrl = (address: string) => (address.includes(':') ? `[${address}]` : address);

/** How old what the proxy knows of where the app is may be: from the first on it asks beside passing a request on, from the second on before it. */
const ASK_MS = 5_000;
const STALE_MS = 30_000;
/** The ports the proxies on this machine take, one per card by its id, so the app's address stays the same (what the browser keeps for it, an open tab). */
const LOCAL_PORTS = { from: 20_000, count: 10_000, tries: 5 };

/** The name of a cookie as a `Cookie` or `Set-Cookie` header gives it. */
const cookieName = (cookie: string) => cookie.split('=')[0]!.trim();

/** Where a redirect of the app at `target` leads for a browser that reaches the app at `origin`: one within the app, stated by any name of this machine, stays there. */
function redirected(location: string, target: string, origin: string): string {
  let to: URL;
  try {
    to = new URL(location);
  } catch {
    // relative
    return location;
  }
  const app = new URL(target);
  const same = to.host === app.host || (to.port === app.port && isLoopback(to.hostname) && isLoopback(app.hostname));
  return same && to.protocol === app.protocol ? `${origin}${to.pathname}${to.search}${to.hash}` : location;
}

interface Exposure {
  /** For this machine's browser rather than for other devices. */
  here: boolean;
  ask: Ask;
  /** On this machine: whether the card still offers the app. */
  offered?: () => boolean;
  /** The app's origin on this machine, as asked last; `null`: there was none. */
  target: string | null;
  asked: number;
  asking?: Promise<string | null>;
  /** The names a browser on this machine opens it under. */
  names: Set<string>;
  /** Where other devices open it. */
  origin: string;
  server: Bun.Server<Socket>;
  entry?: NamedEntry;
  misses: number;
}

interface Socket {
  up: WebSocket;
  /** The paired device it came from, if from one: removed, its sockets close. */
  device?: string;
  /** What the app sent before the device's side was open. */
  early: (string | ArrayBuffer)[];
  down?: Bun.ServerWebSocket<Socket>;
}

export interface AppReachOptions {
  tailscale: Tailscale;
  /** Obeya's home, for the entries it made; none in a test. */
  home?: string;
  /** The paired device a request comes from, by its id; `null` for none. */
  paired: (req: Request) => string | null;
  /** The page a device that is not paired gets. */
  notPaired: () => Response;
  /** Whether a cookie of that name is Obeya's. */
  ours: (cookie: string) => boolean;
  /** Whether a request names the owner to this Obeya (its key, a browser's session). */
  owner: (req: Request) => boolean;
  sweepMs?: number;
}

export class AppReach {
  /** The proxies by whose they are: `here <card>` for this machine's browser, `away <card>` for other devices. */
  private exposures = new Map<string, Promise<Exposure>>();
  private where: string | null = null;
  private sweeper: ReturnType<typeof setInterval> | null = null;
  /** The WebSockets open through the proxies. */
  private sockets = new Set<Bun.ServerWebSocket<Socket>>();

  constructor(private o: AppReachOptions) {}

  /**
   * The address under which another device reaches the app of `card`, its proxy made at the first
   * call; throws with what went wrong, Tailscale's words, say.
   */
  async reach(card: string, ask: Ask, where: Where): Promise<string> {
    const key = JSON.stringify(where);
    if (this.where !== key) {
      await this.close();
      this.where = key;
    }
    const { e, url } = await this.exposure(`away ${card}`, ask, (e, url) => this.expose(e, url, where));
    return `${e.origin}${url.pathname}${url.search}${url.hash}`;
  }

  /** The address under which this machine's browser opens the app of `card`: on the host `name`, which leads to this machine. */
  async open(card: string, app: App, name: string): Promise<string> {
    const { e, url } = await this.exposure(`here ${card}`, app.at, (e) => {
      const handler = this.handler(e);
      const first = LOCAL_PORTS.from + Number(BigInt(Bun.hash(card)) % BigInt(LOCAL_PORTS.count));
      for (let i = 0; ; i++)
        try {
          e.server = Bun.serve<Socket>({ ...handler, hostname: '127.0.0.1', port: i < LOCAL_PORTS.tries ? first + i : 0 });
          return;
        } catch (err) {
          if (i >= LOCAL_PORTS.tries) throw err;
        }
    });
    e.offered = app.offered;
    e.names.add(name);
    this.noteHere(card, e);
    return `http://${name}:${e.server.port}${url.pathname}${url.search}${url.hash}`;
  }

  /** Obeya starts: the proxies on this machine stand again where they did, so a tab open on one goes on; `appOf` finds a card's app. */
  restore(appOf: (card: string) => App) {
    for (const { card, port, names } of this.notedHere()) {
      const app = appOf(card);
      const e = { here: true, ask: app.at, offered: app.offered, target: null, asked: 0, names: new Set(names), origin: '', misses: 0 } as unknown as Exposure;
      try {
        e.server = Bun.serve<Socket>({ ...this.handler(e), hostname: '127.0.0.1', port });
      } catch {
        // something else took the port meanwhile: the app opens at another
        continue;
      }
      this.exposures.set(`here ${card}`, Promise.resolve(e));
    }
    this.sweepLater();
  }

  /** The proxy `key`, made by `make` at the first call, and the app's address now. */
  private async exposure(key: string, ask: Ask, make: (e: Exposure, url: URL) => Promise<void> | void): Promise<{ e: Exposure; url: URL }> {
    const at = await ask();
    if (!at) throw new Error('the app does not run');
    const url = new URL(at);
    let made = this.exposures.get(key);
    if (!made) {
      const e = { here: key.startsWith('here '), ask, target: url.origin, asked: Date.now(), names: new Set<string>(), origin: '', misses: 0 } as unknown as Exposure;
      made = Promise.resolve(make(e, url)).then(() => e);
      this.exposures.set(key, made);
      made.catch(() => this.exposures.delete(key));
    }
    const e = await made;
    Object.assign(e, { ask, target: url.origin, asked: Date.now() });
    this.sweepLater();
    return { e, url };
  }

  /** Makes the proxy of `e` for other devices. */
  private async expose(e: Exposure, app: URL, where: Where): Promise<void> {
    const wanted = Number(app.port) || (app.protocol === 'https:' ? 443 : 80);
    const handler = this.handler(e);
    if (where.via === 'address') {
      // the app's own number, unless that is taken on this address (the app itself listening on all of them, say)
      try {
        e.server = Bun.serve<Socket>({ ...handler, hostname: where.address, port: wanted });
      } catch {
        e.server = Bun.serve<Socket>({ ...handler, hostname: where.address, port: 0 });
      }
      e.origin = new URL(`http://${inUrl(where.address)}:${e.server.port}`).origin;
      return;
    }
    e.server = Bun.serve<Socket>({ ...handler, hostname: '127.0.0.1', port: 0 });
    const r = await this.o.tailscale.serveApp(where.name, [wanted, e.server.port!], `http://127.0.0.1:${e.server.port}`);
    if ('problem' in r) {
      void e.server.stop(true);
      throw new Error(r.problem.code === 'failed' || r.problem.code === 'listen' ? r.problem.detail : r.problem.code);
    }
    this.note([...this.noted(), r.entry]);
    e.origin = `https://${where.name}:${r.entry.https}`;
    e.entry = r.entry;
  }

  /** Where the app of `e` is now: as last asked, while that is recent. */
  private async appOf(e: Exposure): Promise<string | null> {
    const age = Date.now() - e.asked;
    if (age < ASK_MS && e.target) return e.target;
    const asking = (e.asking ??= e
      .ask()
      .then((url) => url && new URL(url).origin, () => null)
      .then((target) => {
        e.asking = undefined;
        e.asked = Date.now();
        return (e.target = target);
      }));
    return age < STALE_MS && e.target ? e.target : asking;
  }

  /** What the proxy `e` answers. */
  private handler(e: Exposure) {
    const o = this.o;
    const text = (body: string, status: number) => new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8' } });
    // the path joined to the app's origin as text: as a URL relative to it, `//host/…` would name another host
    const toApp = (req: Request, target: string) => {
      const from = new URL(req.url);
      return new URL(target + from.pathname + from.search);
    };
    const headers = (req: Request, origin: string, target: string) => {
      const h = new Headers();
      const owner = o.owner(req);
      for (const [k, v] of req.headers) if (!HOP.includes(k) && !(owner && OURS.includes(k))) h.set(k, v);
      h.set('host', new URL(target).host);
      const cookies = (req.headers.get('cookie') ?? '')
        .split(';')
        .map((c) => c.trim())
        .filter((c) => c && !o.ours(cookieName(c)));
      if (cookies.length) h.set('cookie', cookies.join('; '));
      else h.delete('cookie');
      // the page's own origin as the app knows it, for its checks of where a request comes from
      if (h.get('origin') === origin) h.set('origin', target);
      const referer = h.get('referer');
      if (referer?.startsWith(`${origin}/`)) h.set('referer', target + referer.slice(origin.length));
      return h;
    };
    const originOf = (req: Request) => {
      const proto = req.headers.get('x-forwarded-proto') ?? new URL(req.url).protocol.slice(0, -1);
      const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
      return `${proto}://${host}`;
    };
    return {
      idleTimeout: 0,
      // an upload is the app's to refuse
      maxRequestBodySize: Number.MAX_SAFE_INTEGER,
      fetch: async (req: Request, server: Bun.Server<Socket>): Promise<Response | undefined> => {
        let origin: string;
        let device: string | undefined;
        if (e.here) {
          // any program here reaches the app itself too; a DNS name rebound to this machine gets to it neither way
          const host = req.headers.get('host') ?? '';
          if (!e.names.has(hostname(host))) return text('Not an address of this app', 421);
          origin = `http://${host.toLowerCase()}`;
        } else {
          const paired = o.paired(req);
          if (!paired) return o.notPaired();
          device = paired;
          origin = originOf(req);
          // the device's cookie goes with what other sites' pages send too: from them only opening a
          // page of the app passes (a link), as at Obeya's own gate; a form they post, a fetch or a WebSocket does not
          const given = req.headers.get('origin');
          const foreign = req.headers.get('sec-fetch-site') === 'cross-site' || (!!given && given !== origin);
          const opening = (req.method === 'GET' || req.method === 'HEAD') && req.headers.get('sec-fetch-mode') === 'navigate' && req.headers.get('upgrade') === null;
          if (foreign && !opening) return text('Only the app itself may call it', 403);
        }
        const target = await this.appOf(e);
        if (!target) return text('The app does not run', 502);
        const h = headers(req, origin, target);
        if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
          const protocols = (req.headers.get('sec-websocket-protocol') ?? '')
            .split(',')
            .map((p) => p.trim())
            .filter((p) => p && !(p.startsWith(WS_SESSION) && o.owner(req)));
          for (const k of [...h.keys()]) if (HANDSHAKE.test(k)) h.delete(k);
          const to = toApp(req, target);
          to.protocol = to.protocol === 'https:' ? 'wss:' : 'ws:';
          const up = new WebSocket(to.href, { headers: Object.fromEntries(h), protocols, tls: { rejectUnauthorized: false } } as unknown as string[]);
          up.binaryType = 'arraybuffer';
          const data: Socket = { up, device, early: [] };
          up.onmessage = (e) => (data.down ? data.down.send(e.data as string | ArrayBuffer) : data.early.push(e.data as string | ArrayBuffer));
          up.onclose = (e) => data.down?.close(e.code === 1005 || e.code === 1006 ? 1000 : e.code, e.reason);
          const open = await new Promise<boolean>((done) => {
            up.onopen = () => done(true);
            up.onerror = () => done(false);
          });
          if (!open) return new Response('The app refused the WebSocket', { status: 502 });
          return server.upgrade(req, { data, headers: up.protocol ? { 'sec-websocket-protocol': up.protocol } : {} }) ? undefined : new Response('Upgrade failed', { status: 400 });
        }
        let res: Response;
        try {
          res = await fetch(toApp(req, target), {
            method: req.method,
            headers: h,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : req.body,
            redirect: 'manual',
            decompress: false,
            tls: { rejectUnauthorized: false },
          } as RequestInit);
        } catch {
          // it may run elsewhere by now
          e.asked = Math.min(e.asked, Date.now() - ASK_MS);
          return text('The app does not answer', 502);
        }
        const out = new Headers(res.headers);
        out.delete('transfer-encoding');
        out.delete('connection');
        for (const k of HOST_WIDE) out.delete(k);
        // a redirect within the app stays at the address the browser reaches it under
        const location = out.get('location');
        if (location) out.set('location', redirected(location, target, origin));
        // the app sets no cookie of Obeya's: it would sign the device out; nor one for more than its own host
        out.delete('set-cookie');
        for (const c of res.headers.getSetCookie()) if (!o.ours(cookieName(c))) out.append('set-cookie', c.replace(/;\s*domain=[^;]*/gi, ''));
        return new Response(res.body, { status: res.status, statusText: res.statusText, headers: out });
      },
      websocket: {
        open: (ws: Bun.ServerWebSocket<Socket>) => {
          ws.data.down = ws;
          this.sockets.add(ws);
          for (const m of ws.data.early.splice(0)) ws.send(m);
        },
        message(ws: Bun.ServerWebSocket<Socket>, m: string | Buffer) {
          if (ws.data.up.readyState === WebSocket.OPEN) ws.data.up.send(m as string | Uint8Array<ArrayBuffer>);
        },
        close: (ws: Bun.ServerWebSocket<Socket>) => {
          this.sockets.delete(ws);
          ws.data.up.close();
        },
      },
    };
  }

  /** Looks every while whether the apps still answer, as long as there are any. */
  private sweepLater() {
    if (this.sweeper || !this.exposures.size) return;
    this.sweeper = setInterval(() => void this.sweep(), this.o.sweepMs ?? SWEEP_MS);
    this.sweeper.unref?.();
  }

  /** An app that no longer answers loses its proxy. */
  async sweep() {
    for (const [key, made] of this.exposures) {
      const e = await made.catch(() => null);
      if (!e) continue;
      const at = await e.ask().catch(() => null);
      const up =
        !!at &&
        (await fetch(at, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(PROBE_MS), tls: { rejectUnauthorized: false } } as RequestInit).then(
          () => true,
          () => false,
        ));
      e.misses = up ? 0 : e.misses + 1;
      // a tab on this machine waits for the app to come back as long as the card offers it
      if (e.misses >= MISSES && !e.offered?.() && this.exposures.get(key) === made) await this.drop([key]);
    }
    if (!this.exposures.size && this.sweeper) {
      clearInterval(this.sweeper);
      this.sweeper = null;
    }
  }

  private async drop(keys: string[]) {
    const gone = (await Promise.all(keys.map((k) => this.exposures.get(k)?.catch(() => null)))).filter((e): e is Exposure => !!e);
    for (const k of keys) {
      this.exposures.delete(k);
      if (k.startsWith('here ')) this.noteHere(k.slice('here '.length), null);
    }
    for (const e of gone) void e.server.stop(true);
    const entries = gone.flatMap((e) => (e.entry ? [e.entry] : []));
    if (!entries.length) return;
    // an entry Tailscale did not let go stays noted, so the next start takes it back
    if (!(await this.o.tailscale.unserve(entries).catch(() => false))) return;
    const left = this.noted().filter((n) => !entries.some((e) => e.https === n.https && e.name === n.name && e.target === n.target));
    this.note(left);
  }

  /** A device was removed: its WebSockets to the apps close, as its pages' to Obeya do. */
  revoke(device: string) {
    for (const ws of this.sockets) if (ws.data.device === device) ws.close(1008, 'device removed');
  }

  /** Where the proxies for other devices are now, as `reach` was last given it; `null` while there are none. */
  at(): Where | null {
    return this.where && this.away().length ? (JSON.parse(this.where) as Where) : null;
  }

  /** The proxies for other devices. */
  private away = () => [...this.exposures.keys()].filter((k) => k.startsWith('away '));

  /** The proxies for other devices go: the network changed or was turned off. */
  async close() {
    await this.drop(this.away());
    this.where = null;
  }

  /**
   * Obeya stops: the proxies go with it, their entries too, waiting for that, and those a run before
   * left behind (ended without removing them).
   */
  release() {
    for (const made of this.exposures.values()) void made.then((e) => e.server.stop(true), () => {});
    this.exposures.clear();
    const entries = this.noted();
    if (!entries.length || this.o.tailscale.unserveSync(entries)) this.note([]);
  }

  /** Obeya starts: entries a run before left behind go, so their ports serve nothing that is not behind the gate. */
  async tidy() {
    const left = this.noted();
    if (!left.length) return;
    if (await this.o.tailscale.unserve(left).catch(() => false)) this.note([]);
  }

  /** The proxies on this machine, as noted. */
  private notedHere = () =>
    this.read<{ card: string; port: number; names: string[] }>(HERE_FILE, (e) => typeof e?.card === 'string' && typeof e.port === 'number' && Array.isArray(e.names));

  /** Notes where the proxy of `card` on this machine stands; `null`: it has gone. */
  private noteHere(card: string, e: Exposure | null) {
    const others = this.notedHere().filter((n) => n.card !== card);
    this.write(HERE_FILE, e ? [...others, { card, port: e.server.port!, names: [...e.names] }] : others);
  }

  /** The `tailscale serve` entries noted. */
  private noted = () => this.read<NamedEntry>(APPS_FILE, (e) => typeof e?.https === 'number' && typeof e.name === 'string' && typeof e.target === 'string');

  private note(entries: NamedEntry[]) {
    this.write(APPS_FILE, entries);
  }

  /** What is noted in a test without a home. */
  private memory = new Map<string, unknown[]>();

  /** The list noted in `file` of the home, its entries that are `valid`. */
  private read<T>(file: string, valid: (e: T) => boolean): T[] {
    const { home } = this.o;
    if (!home) return (this.memory.get(file) ?? []) as T[];
    if (!existsSync(join(home, file))) return [];
    try {
      const list = JSON.parse(readFileSync(join(home, file), 'utf8')) as T[];
      return Array.isArray(list) ? list.filter(valid) : [];
    } catch {
      return [];
    }
  }

  private write(file: string, list: unknown[]) {
    const { home } = this.o;
    if (!home) this.memory.set(file, list);
    else if (list.length) writeFileSync(join(home, file), `${JSON.stringify(list, null, 2)}\n`);
    else rmSync(join(home, file), { force: true });
  }
}

// Only the owner talks to Obeya from this machine (design: Who may talk to it). Every request names
// one of two things. The app's shell and Obeya's own scripts send the owner's key, a secret in
// `owner.key` in Obeya's home that only the owner's account may read (0600), in the header
// `X-Obeya-Key`. A browser has a session of its own instead (browsers.ts), which it gets from a link
// with a token (`/login?token=…`), as Jupyter's: Obeya prints it when it starts, and gives it to
// whoever holds the key (`POST /api/login-link`: the app's shell, a second start of Obeya,
// scripts/scratch-obeya.ts). It signs in any number of browsers until the server stops; a link
// that goes through the system's `open` (the app's "Open in browser"), where other accounts see
// it in the process list, has a token of its own that signs in one browser.
// Another program or account on the machine reaches the port but holds neither.

import { chmodSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { timingSafeEqual } from 'node:crypto';
import { type BrowserSession, LINK_PARAM, SESSION_STORED } from '../core/browser-session.ts';
import { VAD_BASE } from '../core/converse.ts';
import { jsonInScript } from '../core/frame.ts';
import type { Language } from '../core/locale';
import { MESSAGES } from '../core/messages.ts';
import { linkable } from './access.ts';
import type { Browsers } from './browsers.ts';

export const KEY_FILE = 'owner.key';
export const KEY_HEADER = 'x-obeya-key';
/** How a key begins that never left the home: those before lay in browsers' cookies, which went to every port of this machine. */
const KEY_PREFIX = 'obeya2-';
/** One-time tokens that wait to be used; the oldest goes when another comes. */
const OUTSTANDING = 32;

const random = () => Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');

/** The owner's key in `home`, made on first use. */
export function ownerKey(home: string): string {
  const file = join(home, KEY_FILE);
  for (let tries = 0; ; tries++) {
    try {
      const key = readFileSync(file, 'utf8').trim();
      if (key) {
        if (process.platform !== 'win32' && (statSync(file).mode & 0o077) !== 0) chmodSync(file, 0o600);
        return key;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      const key = `${KEY_PREFIX}${random()}`;
      try {
        // `wx`: of two starts at once, one writes it and the other reads it
        writeFileSync(file, `${key}\n`, { mode: 0o600, flag: 'wx' });
        return key;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      }
    }
    // the other start opened the file and writes it now
    if (tries > 100) throw new Error(`${file} stays empty`);
    Bun.sleepSync(10);
  }
}

/**
 * The key of `home` for the server there: one from before browsers had sessions of their own lay in
 * their cookies, so it is replaced, and what may have read it there holds nothing any more.
 */
function serverKey(home: string): string {
  const key = ownerKey(home);
  if (key.startsWith(KEY_PREFIX)) return key;
  const next = `${KEY_PREFIX}${random()}`;
  const file = join(home, KEY_FILE);
  writeFileSync(`${file}.new`, `${next}\n`, { mode: 0o600 });
  renameSync(`${file}.new`, file);
  return next;
}

/** The header that carries the owner's key of `home`, for a script's requests. */
export const ownerHeaders = (home: string) => ({ [KEY_HEADER]: ownerKey(home) });

/**
 * Obeya's API at `base` (`http://127.0.0.1:<port>`) for a script, as the owner of `home`: a request to
 * `path`, with `json` sent as the body (POST unless `method` says otherwise); throws on a status that
 * is not ok.
 */
export const ownerApi =
  (base: string, home: string) =>
  async (path: string, { json, ...init }: RequestInit & { json?: unknown } = {}): Promise<Response> => {
    const method = init.method ?? (json !== undefined ? 'POST' : 'GET');
    const res = await fetch(`${base}${path}`, {
      ...init,
      method,
      headers: { ...ownerHeaders(home), ...(json !== undefined ? { 'content-type': 'application/json' } : {}), ...(init.headers as Record<string, string> | undefined) },
      ...(json !== undefined ? { body: JSON.stringify(json) } : {}),
    });
    if (!res.ok) throw new Error(`${method} ${path}: ${res.status} ${await res.text()}`);
    return res;
  };

/** A link for `base` (`http://127.0.0.1:4417`) to open signed in, from the Obeya there that holds the key of `home`; `null` when none answers. */
export async function loginLink(base: string, home: string, next = '/'): Promise<string | null> {
  try {
    const r = await fetch(`${base.replace(/\/$/, '')}/api/login-link`, {
      method: 'POST',
      headers: { ...ownerHeaders(home), 'content-type': 'application/json' },
      body: JSON.stringify({ next }),
      signal: AbortSignal.timeout(5000),
    });
    return r.ok ? ((await r.json()) as { url: string }).url : null;
  } catch {
    return null;
  }
}

const keys = new WeakMap<object, string>();

/** Notes the key `server` wants: for a test, which holds no home to read it from. */
export const serving = (server: object, owner: Owner) => void keys.set(server, owner.key);

/** The key a server `serving` noted wants. */
export const keyOf = (server: object) => keys.get(server)!;

/** The values of the cookies `name` the request brings: a page on another port of the host may have set one of that name beside Obeya's. */
export const cookies = (req: Request, name: string): string[] =>
  (req.headers.get('cookie') ?? '')
    .split(';')
    .map((c) => c.trim())
    .filter((c) => c.startsWith(`${name}=`))
    .map((c) => c.slice(name.length + 1));

/** The cookie in which the Obeya on `port` kept the owner's key in browsers, before they had sessions (browsers.ts). */
export const ownerCookie = (port: number) => `obeya-${port}`;

const same = (a: string, b: string) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

/** A path of Obeya's to go to after signing in, without a link key of another session; anything else is `/`. */
function localPath(next: string | null): string {
  if (!next?.startsWith('/')) return '/';
  const url = new URL(next, 'http://obeya');
  if (url.origin !== 'http://obeya') return '/';
  if (!url.searchParams.has(LINK_PARAM)) return next;
  url.searchParams.delete(LINK_PARAM);
  return `${url.pathname}${url.search}${url.hash}`;
}

/** What the page at `/login` sends to sign its browser in: the link's token, the session it has already, and whether it is the app's window. */
interface SignIn {
  token?: unknown;
  held?: unknown;
  app?: unknown;
}

/**
 * The script of the page at `/login`, which runs in the browser: it signs the browser in with the
 * link's `token` (or finds the session it has still holds), keeps the session in localStorage and
 * goes on to `next`; else the page stays, until another page of Obeya's signs the browser in.
 * Synchronous, so the browser is signed in once the page has loaded (a script that opens the link
 * goes on from there).
 */
function signIn(token: string, next: string, stored: string, param: string) {
  const held = () => {
    try {
      return JSON.parse(localStorage.getItem(stored) ?? 'null') as BrowserSession | null;
    } catch {
      return null;
    }
  };
  const onward = (session: BrowserSession) => {
    const to = new URL(next, location.origin);
    // a file of Obeya's opens by its address alone, which then carries the link key
    if (to.pathname.startsWith('/api/')) to.searchParams.set(param, session.link);
    location.replace(to.href);
  };
  const req = new XMLHttpRequest();
  req.open('POST', '/login', false);
  req.setRequestHeader('content-type', 'application/json');
  req.send(JSON.stringify({ token, held: held()?.token, app: 'obeyaApp' in window }));
  if (req.status === 200) {
    const session = JSON.parse(req.responseText) as BrowserSession;
    localStorage.setItem(stored, JSON.stringify(session));
    return onward(session);
  }
  window.addEventListener('storage', (e) => {
    const session = e.key === stored ? held() : null;
    if (session) onward(session);
  });
}

/** What anyone on this machine may load: the page without anything of the owner's in it, and what it is made of. */
const PAGE = new Set(['/', '/c/*', '/pdfjs/*', `${VAD_BASE}*`, '/api/mock-frame']);

export class Owner {
  readonly key: string;
  private readonly language: () => Language;
  private readonly browsers: Browsers;
  /** The token of this server's run: signs in any number of browsers until the server stops. */
  private readonly run = random();
  /** One-time tokens, each spent by the browser it signs in. */
  private readonly tokens = new Set<string>();

  /** Without `home` (a test) the key is made up and kept in memory. */
  constructor(o: { home?: string; language?: () => Language; browsers: Browsers }) {
    this.key = o.home ? serverKey(o.home) : random();
    this.language = o.language ?? (() => 'de');
    this.browsers = o.browsers;
  }

  /**
   * Whether `req` to `route` comes from the owner: it names the key or a browser's session, or asks
   * for a file with a session's link key. `browser`: the browser whose session it is.
   */
  admits(req: Request, route: string): { browser?: string } | null {
    const given = req.headers.get(KEY_HEADER);
    if (given && same(given, this.key)) return {};
    const browser = this.browsers.of(req) ?? (linkable(req, route) ? this.browsers.ofLink(req) : null);
    return browser && { browser: browser.id };
  }

  /** What a request from this machine that `admits` does not let in gets instead of its route's answer; `null` for the page itself. */
  refusal(route: string): Response | null {
    if (PAGE.has(route)) return null;
    if (route.startsWith('/api/')) return Response.json({ code: 'notOwner', error: 'only the owner talks to Obeya: this request names no owner key and no session' }, { status: 401 });
    return this.page(401, '', '/', false);
  }

  /**
   * A link at `base` that signs a browser in and opens `next`, a path of Obeya's: with the run's
   * token, or with `once` one of its own that signs in one browser.
   */
  link(base: string, next = '/', once = false): string {
    let token = this.run;
    if (once) {
      token = random();
      this.tokens.add(token);
      if (this.tokens.size > OUTSTANDING) this.tokens.delete(this.tokens.values().next().value!);
    }
    const path = localPath(next);
    return `${base.replace(/\/$/, '')}/login?token=${token}${path === '/' ? '' : `&next=${encodeURIComponent(path)}`}`;
  }

  /**
   * `GET /login?token=…&next=…`: the page that signs its browser in and goes on to `next`, or says
   * how to sign in. The token is spent only by the page's own request (`signIn`), not by a look at the link.
   */
  login(req: Request, port: number): Response {
    const url = new URL(req.url);
    const token = url.searchParams.get('token') ?? '';
    const holds = same(token, this.run) || this.tokens.has(token);
    const res = this.page(holds ? 200 : 401, token, localPath(url.searchParams.get('next')), !!token);
    // the cookie Obeya kept the key in before: nothing it holds lets anything in any more
    const old = ownerCookie(port);
    if (cookies(req, old).length) res.headers.append('set-cookie', `${old}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`);
    return res;
  }

  /** `POST /login`, by the page at `/login`: the browser's session, the one it has already where that still holds. */
  signIn({ token, held, app }: SignIn, browserName: (app: boolean) => string): Response {
    const has = typeof held === 'string' ? this.browsers.session(held) : null;
    const given = typeof token === 'string' && (same(token, this.run) || this.tokens.delete(token));
    const session = has ?? (given ? this.browsers.signIn(browserName(app === true)) : null);
    return session
      ? Response.json(session, { headers: { 'cache-control': 'no-store' } })
      : Response.json({ code: 'notOwner', error: 'this link no longer signs in' }, { status: 401 });
  }

  /** The page at `/login`: blank while its link's token holds, else (`used`: there was one) with how to sign in. */
  private page(status: 200 | 401, token: string, next: string, used: boolean): Response {
    const m = MESSAGES[this.language()].notOwner;
    const args = [token, next, SESSION_STORED, LINK_PARAM].map((a) => jsonInScript(a)).join(', ');
    const html = `<!doctype html>
<html lang="${this.language()}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${status === 200 ? 'Obeya' : m.title}</title>
<style>
:root { color-scheme: light dark; font: 17px/1.45 -apple-system, system-ui, sans-serif; }
body { margin: 0; padding: 12vh 24px; max-width: 34rem; margin-inline: auto; }
h1 { font-size: 1.3rem; margin: 0 0 1rem; }
.used { color: #d33; }
</style></head>
<body><script>(${signIn.toString()})(${args})</script>
${status === 200 ? '' : `<h1>${m.heading}</h1>\n${used ? `<p class="used">${m.used}</p>` : ''}<p>${m.how}</p>\n`}</body></html>`;
    return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  }
}

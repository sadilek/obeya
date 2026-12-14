// The browsers on this machine that are signed in to Obeya (design: Who may talk to it). Each has a
// session of its own, apart from the owner's key: a token it keeps in its localStorage, which a
// browser holds per origin, port included, and which the page sends itself (`X-Obeya-Session`, or a
// protocol of its WebSocket). No cookie carries it: a browser sends cookies to every port of a
// host, so to any app a worker starts on this machine. What the page has the browser load by an
// address alone (an image, a video, a link) carries the session's link key instead, which reads
// only such files. A session holds only at the port it was made at: what listens there once Obeya
// answers elsewhere finds it in the browser. Obeya keeps the hashes; signing a browser out ends its session at once.

import { type BrowserSession, LINK_PARAM, SESSION_HEADER, WS_SESSION } from '../core/browser-session';
import type { BrowserView } from '../core/types';
import type { Store } from './db';

/** How often a browser's "last seen" is written. */
const SEEN_EVERY_MS = 60_000;

const sha256 = (text: string) => new Bun.CryptoHasher('sha256').update(text).digest('hex');

/** The key in the links of the session `token`: from it, so it needs no keeping beside it, and the token cannot be told from it. */
const linkOf = (token: string) => sha256(`obeya link ${token}`).slice(0, 32);

export class Browsers {
  private readonly removedFns = new Set<(id: string) => void>();

  constructor(
    private readonly store: Store,
    private readonly now: () => number,
    /** A browser unused this long is signed out. */
    private readonly unusedMs: number,
    /** The port Obeya answers on. */
    private readonly port: () => number,
  ) {}

  /** A session for a browser named `name`. */
  signIn(name: string): BrowserSession {
    const token = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString('base64url');
    const at = new Date(this.now()).toISOString();
    // those unused for too long go now
    this.list();
    this.store.addBrowser({ id: crypto.randomUUID(), name, signedInAt: at, lastSeen: at, port: this.port(), tokenHash: sha256(token), linkHash: sha256(linkOf(token)) });
    return { token, link: linkOf(token) };
  }

  /** The session `token`, while it holds. */
  session(token: string): BrowserSession | null {
    return this.byToken(token) ? { token, link: linkOf(token) } : null;
  }

  /** The browser whose session `req` names, in its header or as its WebSocket's protocol. */
  of(req: Request): BrowserView | null {
    const offered = req.headers
      .get('sec-websocket-protocol')
      ?.split(',')
      .map((p) => p.trim())
      .find((p) => p.startsWith(WS_SESSION));
    const token = req.headers.get(SESSION_HEADER) ?? offered?.slice(WS_SESSION.length);
    return token ? this.byToken(token) : null;
  }

  /** The browser whose link key the address of `req` carries. */
  ofLink(req: Request): BrowserView | null {
    const key = new URL(req.url).searchParams.get(LINK_PARAM);
    return key ? this.seen(this.store.browserByLink(sha256(key), this.port())) : null;
  }

  private byToken(token: string): BrowserView | null {
    return this.seen(this.store.browserByToken(sha256(token), this.port()));
  }

  private seen(b: BrowserView | null): BrowserView | null {
    if (!b) return null;
    const now = this.now();
    const seen = Date.parse(b.lastSeen);
    if (now - seen > this.unusedMs) {
      this.remove(b.id);
      return null;
    }
    if (now - seen > SEEN_EVERY_MS) this.store.browserSeen(b.id, new Date(now).toISOString());
    return b;
  }

  /** The browsers signed in. */
  list(): BrowserView[] {
    const now = this.now();
    return this.store.browsers().filter((b) => now - Date.parse(b.lastSeen) <= this.unusedMs || (this.remove(b.id), false));
  }

  /** Signs a browser out: its session lets nothing in any more, and its open pages lose their connection. */
  remove(id: string): boolean {
    const gone = this.store.removeBrowser(id);
    if (gone) for (const fn of this.removedFns) fn(id);
    return gone;
  }

  onRemoved(fn: (id: string) => void) {
    this.removedFns.add(fn);
    return () => this.removedFns.delete(fn);
  }
}

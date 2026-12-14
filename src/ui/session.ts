// This browser's session with Obeya on the machine Obeya runs on (src/server/browsers.ts), which
// the page at `/login` put into localStorage: no cookie, which the browser would send to an app on
// another port too. The page names it in what it asks for itself; what the browser loads by an
// address alone (an image, a video, a link) carries the session's link key. On another device
// there is none: it is let in by its own cookie.

import { type BrowserSession, LINK_PARAM, SESSION_HEADER, SESSION_STORED, WS_PROTOCOL, WS_SESSION } from '../core/browser-session';
import { local, readJson } from './stored';

const held = () => readJson<BrowserSession>(local, SESSION_STORED);

/** `fetch` from Obeya, as this browser. */
export function ownFetch(path: string, init: RequestInit = {}): Promise<Response> {
  const session = held();
  if (!session) return fetch(path, init);
  const headers = new Headers(init.headers);
  headers.set(SESSION_HEADER, session.token);
  return fetch(path, { ...init, headers });
}

/** The address of a file of Obeya's as the browser loads or opens it by itself. */
export function linked(path: string): string {
  const session = held();
  return session ? `${path}${path.includes('?') ? '&' : '?'}${LINK_PARAM}=${session.link}` : path;
}

/** The protocols a WebSocket to Obeya offers. */
export function ownProtocols(): string[] {
  const session = held();
  return session ? [WS_PROTOCOL, `${WS_SESSION}${session.token}`] : [];
}

/** This browser is not signed in (any more): the page that says how, which comes back here once it is. */
export function toSignIn() {
  const here = `${location.pathname}${location.search}${location.hash}`;
  location.replace(here === '/' ? '/login' : `/login?next=${encodeURIComponent(here)}`);
}

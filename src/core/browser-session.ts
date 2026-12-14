// What the page and the server agree on for a browser's session on the machine Obeya runs on
// (src/server/browsers.ts): where the browser keeps it and how its requests name it.

/** The localStorage key of the session (`BrowserSession` as JSON). */
export const SESSION_STORED = 'obeya-session';
/** The header a request names its session in. */
export const SESSION_HEADER = 'x-obeya-session';
/** The query parameter that carries a session's link key. */
export const LINK_PARAM = 'key';
/** The protocol Obeya's WebSockets speak. */
export const WS_PROTOCOL = 'obeya';
/** How the protocol begins that names a WebSocket's session, followed by its token. */
export const WS_SESSION = 'obeya-session.';

/** A session as its browser keeps it: its token, and the key its links carry. */
export interface BrowserSession {
  token: string;
  link: string;
}

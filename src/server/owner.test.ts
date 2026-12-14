import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Browsers } from './browsers';
import { Store } from './db';
import { KEY_FILE, KEY_HEADER, Owner, ownerKey } from './owner';

const DAY = 24 * 60 * 60_000;
let home: string;
let store: Store;
let clock: number;
let browsers: Browsers;
let port: number;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'obeya-owner-'));
  store = new Store(':memory:');
  clock = Date.parse('2026-12-11T10:00:00Z');
  port = 4417;
  browsers = new Browsers(store, () => clock, 90 * DAY, () => port);
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

const key = () => readFileSync(join(home, KEY_FILE), 'utf8').trim();
const asks = (headers: Record<string, string>, path = '/api/c/main/canvas') => new Request(`http://127.0.0.1:4417${path}`, { headers });

describe("the owner's key", () => {
  test('one that lay in browsers’ cookies is replaced once, and lets nothing in any more', () => {
    writeFileSync(join(home, KEY_FILE), 'from-before\n', { mode: 0o600 });
    const owner = new Owner({ home, browsers });
    expect(key()).not.toBe('from-before');
    expect(owner.key).toBe(key());
    if (process.platform !== 'win32') expect(statSync(join(home, KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(owner.admits(asks({ [KEY_HEADER]: 'from-before' }), '/api/c/:canvas/canvas')).toBeNull();
    expect(owner.admits(asks({ [KEY_HEADER]: key() }), '/api/c/:canvas/canvas')).toEqual({});
    // not again at the next start, and not for a script that reads it
    expect(new Owner({ home, browsers }).key).toBe(owner.key);
    expect(ownerKey(home)).toBe(owner.key);
  });
});

describe('the browsers signed in', () => {
  test('a session outlasts a restart, and ends when it goes unused for too long', () => {
    const { token, link } = browsers.signIn('Chrome');
    const later = new Browsers(store, () => clock, 90 * DAY, () => port);
    clock += 89 * DAY;
    expect(later.of(asks({ 'x-obeya-session': token }))?.name).toBe('Chrome');
    // used meanwhile
    clock += 89 * DAY;
    expect(later.ofLink(asks({}, `/x?key=${link}`))?.name).toBe('Chrome');
    clock += 91 * DAY;
    expect(later.session(token)).toBeNull();
    expect(later.list()).toEqual([]);
  });

  test('a session holds only at the port it was made at', () => {
    const { token, link } = browsers.signIn('Chrome');
    // Obeya answers elsewhere now: what listens at the port before finds the session in the browser
    port = 4418;
    expect(browsers.session(token)).toBeNull();
    expect(browsers.of(asks({ 'x-obeya-session': token }))).toBeNull();
    expect(browsers.ofLink(asks({}, `/x?key=${link}`))).toBeNull();
    port = 4417;
    expect(browsers.session(token)).toEqual({ token, link });
  });

  test('what Obeya keeps of a session does not sign in', () => {
    const { token, link } = browsers.signIn('Chrome');
    const kept = JSON.stringify(store.browsers()) + JSON.stringify(browsers.list());
    expect(kept).not.toContain(token);
    expect(kept).not.toContain(link);
    expect(browsers.of(asks({ 'x-obeya-session': link }))).toBeNull();
    expect(browsers.ofLink(asks({}, `/x?key=${token}`))).toBeNull();
  });
});

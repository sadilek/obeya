import { afterEach, beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AccessView, Pairing } from '../core/types';
import { canvas, dir, eachTest, store } from './canvas-fixture';
import { Config } from './config';
import type { Listener } from './listeners';
import { MachineSetup } from './machine';
import { AppReach } from './app-reach';
import { Access, previewHost, deviceName, machineAddresses, PAIRING_MS, UNUSED_MS } from './remote';
import { serve } from './server';
import { Tailscale, type TailscaleCli, tailscaleCli } from './tailscale';
import { Push } from './push';
import { asOwner, fakeProgram, fakeTailscale, tailscaleHere, tailscaleStatus, until, silent } from './testing';
import { b64u } from './webpush';

const NAME = 'mac.tail1234.ts.net';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1';

let ts: string;
let access: Access;
let server: ReturnType<typeof serve>;
let clock: number;
let push: Push;
/** Whose what listens where a card's app runs is. */
let listener: Listener;
/** What went to the push service: to where. */
let pushed: string[];

eachTest({ files: { 'README.md': 'hi\n', '.obeya/settings.json': '{ "workspaces": "clones" }\n' }, repo: { clones: 0 }, deps: () => ({ listener: async () => listener }) });
beforeEach(() => {
  ts = join(dir, 'ts');
  clock = Date.now();
  listener = { state: 'own' };
  pushed = [];
  push = new Push({
    store,
    post: async (url) => {
      pushed.push(url);
      return { status: 201, text: async () => '' };
    },
  });
  start(tailscaleHere(ts));
});
afterEach(() => {
  access.stop();
  server.stop(true);
});
/** Obeya's server, with Tailscale's CLI as given. */
function start(cli: TailscaleCli | string) {
  access = new Access({ store, home: dir, tailscale: new Tailscale(cli), now: () => clock });
  server = serve([canvas], 0, { transcriber: silent, access, push });
}
/** The server anew, calling a CLI that is a process per call, as Tailscale's own is. */
function startWithProgram() {
  access.stop();
  server.stop(true);
  start(fakeTailscale(ts));
}

// on this machine: with the owner's key
const local = (path: string, init: RequestInit = {}) => asOwner(() => server).fetch(new URL(path, server.url), init);
/** What `tailscale serve` sends on: from 127.0.0.1, under the tailnet name, forwarded. */
const viaTailnet = (path: string, headers: Record<string, string> = {}, init: RequestInit = {}) =>
  fetch(new URL(path, server.url), { redirect: 'manual', ...init, headers: { host: NAME, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-host': NAME, 'x-forwarded-proto': 'https', 'user-agent': IPHONE, ...headers } });
const view = async () => (await (await local('/api/access')).json()) as AccessView;
const turnOn = async (remote: unknown = { via: 'tailscale' }) =>
  (await (await local('/api/access', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ remote }) })).json()) as AccessView;
const pairing = async () => (await (await local('/api/access/pair', { method: 'POST' })).json()) as Pairing;
const cookieOf = (res: Response) => res.headers.get('set-cookie')!.split(';')[0]!;
const opens = (headers: Record<string, string>, path = '/api/c/main/ws') =>
  new Promise<WebSocket | null>((done) => {
    const ws = new WebSocket(new URL(path, server.url.href.replace('http', 'ws')), { headers } as unknown as string[]);
    ws.onopen = () => done(ws);
    ws.onerror = () => done(null);
  });

describe('keeping the machine awake', () => {
  test('off while other devices may not reach Obeya; while a worker works by default, or always as the owner sets it', async () => {
    expect(access.awake()).toBe('off');
    await turnOn({ via: 'tailscale' });
    expect(access.awake()).toBe('works');
    expect((await turnOn({ via: 'tailscale', awake: 'always' })).remote).toEqual({ via: 'tailscale', awake: 'always' });
    expect(access.awake()).toBe('always');
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).remote).toEqual({ via: 'tailscale', awake: 'always' });
    await turnOn({ via: 'tailscale', awake: 'sometimes' });
    expect(access.awake()).toBe('works');
    await turnOn(null);
    expect(access.awake()).toBe('off');
  });
});

describe('through Tailscale', () => {
  test('off by default: the tailnet name is not one of Obeya’s', async () => {
    expect((await view()).remote).toBeNull();
    expect((await viaTailnet('/')).status).toBe(421);
    expect(existsSync(join(ts, 'calls')) && readFileSync(join(ts, 'calls'), 'utf8')).not.toContain('serve --bg');
  });

  test('turned on, Obeya serves its port over HTTPS at the tailnet name, and off removes only that entry', async () => {
    startWithProgram();
    // something else serves on 443 already: Obeya takes the next port and leaves it be
    writeFileSync(join(ts, 'serve.json'), JSON.stringify({ TCP: { 443: { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } }));
    const on = await turnOn();
    expect(on.tailscale).toEqual({ state: 'ready', name: NAME, account: 'owner@example.com', others: 1 });
    expect(on.address).toBe(`https://${NAME}:8443`);
    const config = () => JSON.parse(readFileSync(join(ts, 'serve.json'), 'utf8'));
    expect(config().Web[`${NAME}:8443`].Handlers['/'].Proxy).toBe(`http://127.0.0.1:${server.port}`);
    expect(JSON.parse(readFileSync(join(dir, 'settings.json'), 'utf8')).remote).toEqual({ via: 'tailscale' });
    const off = await turnOn(null);
    expect(off.address).toBeNull();
    expect(config().Web[`${NAME}:8443`]).toBeUndefined();
    expect(config().Web[`${NAME}:443`].Handlers['/'].Proxy).toBe('http://127.0.0.1:3000');
  });

  test('stopping, Obeya removes its entry: what takes the port next is not served to the tailnet', async () => {
    startWithProgram();
    await turnOn();
    access.release();
    expect(JSON.parse(readFileSync(join(ts, 'serve.json'), 'utf8')).Web[`${NAME}:443`]).toBeUndefined();
    expect(existsSync(join(dir, 'tailscale-serve.json'))).toBe(false);
  });

  test('the machine renamed in the tailnet, Obeya moves its entry with its port to the new name and leaves others be', async () => {
    const renamed = 'macbook.tail1234.ts.net';
    await turnOn();
    const config = () => JSON.parse(readFileSync(join(ts, 'serve.json'), 'utf8'));
    // something else serves under the old name: it stays, as does the port it holds
    const others = { ...config(), Web: { ...config().Web, [`${NAME}:10000`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } };
    writeFileSync(join(ts, 'serve.json'), JSON.stringify({ ...others, TCP: { ...others.TCP, 10000: { HTTPS: true } } }));
    tailscaleStatus(ts, { state: 'Running', name: renamed, https: true });
    expect((await view()).address).toBe(`https://${renamed}`);
    expect(config().Web).toEqual({
      [`${NAME}:10000`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } },
      [`${renamed}:443`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${server.port}` } } },
    });
    expect(Object.keys(config().TCP).sort()).toEqual(['10000', '443']);
    expect(JSON.parse(readFileSync(join(dir, 'tailscale-serve.json'), 'utf8')).name).toBe(renamed);
    expect((await viaTailnet('/', { host: renamed, 'x-forwarded-host': renamed })).status).not.toBe(421);
  });

  test('an entry under an old name that proxies to Obeya is Obeya’s, though it noted another since: Obeya takes its port back', async () => {
    // renamed before Obeya moved its entry: it served the new name on the next port and noted only that one
    const renamed = 'macbook.tail1234.ts.net';
    const target = 'http://127.0.0.1:4417';
    const handler = (proxy: string) => ({ Handlers: { '/': { Proxy: proxy } } });
    writeFileSync(
      join(ts, 'serve.json'),
      JSON.stringify({ TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { [`${NAME}:443`]: handler(target), [`${renamed}:8443`]: handler(target) } }),
    );
    tailscaleStatus(ts, { state: 'Running', name: renamed, https: true });
    const home = mkdtempSync(join(tmpdir(), 'obeya-remote-home-'));
    writeFileSync(join(home, 'tailscale-serve.json'), JSON.stringify({ https: 8443, target, name: renamed }));
    const other = new Access({ store, home, tailscale: new Tailscale(tailscaleHere(ts, { state: 'Running', name: renamed, https: true })) });
    try {
      await other.start(4417, () => {});
      expect((await other.save({ remote: { via: 'tailscale' } })).address).toBe(`https://${renamed}`);
      expect(JSON.parse(readFileSync(join(ts, 'serve.json'), 'utf8'))).toEqual({ TCP: { 443: { HTTPS: true } }, Web: { [`${renamed}:443`]: handler(target) } });
    } finally {
      other.stop();
      rmSync(home, { recursive: true, force: true });
    }
  });

  test('says what the network lacks: Tailscale logged out, HTTPS off in the tailnet, missing', async () => {
    tailscaleStatus(ts, { state: 'NeedsLogin', name: NAME, https: false });
    expect((await turnOn()).tailscale).toEqual({ state: 'loggedOut' });
    tailscaleStatus(ts, { state: 'Running', name: NAME, https: false });
    const v = await view();
    expect(v.tailscale).toEqual({ state: 'noHttps', name: NAME });
    expect(v.address).toBeNull();
    expect(readFileSync(join(ts, 'calls'), 'utf8')).not.toContain('serve --bg');
    // once HTTPS is on, the section's next look serves Obeya
    tailscaleStatus(ts, { state: 'Running', name: NAME, https: true });
    expect((await view()).address).toBe(`https://${NAME}`);
    const missing = new Access({ store, tailscale: new Tailscale(null) });
    expect((await missing.view()).tailscale).toEqual({ state: 'missing' });
  });

  test('says the account and that no other device is in the tailnet yet, until the phone joins it', async () => {
    tailscaleStatus(ts, { state: 'Running', name: NAME, https: true, account: 'me@example.com', others: 0 });
    const alone = await turnOn();
    expect(alone.tailscale).toEqual({ state: 'ready', name: NAME, account: 'me@example.com', others: 0 });
    expect(alone.address).toBe(`https://${NAME}`);
    tailscaleStatus(ts, { state: 'Running', name: NAME, https: true, account: 'me@example.com', others: 1 });
    const joined = await view();
    expect(joined.tailscale).toMatchObject({ others: 1 });
    expect(joined.address).toBe(`https://${NAME}`);
  });

  test('a Tailscale slow to answer under load keeps the state it had; one that never answered is stopped', async () => {
    let late = true;
    const cli = tailscaleHere(ts);
    const tailscale = new Tailscale({ ...cli, run: async (...a) => (late ? { ok: false, out: '', late } : cli.run(...a)) });
    expect(await tailscale.state()).toEqual({ state: 'stopped' });
    late = false;
    expect(await tailscale.state()).toMatchObject({ state: 'ready', name: 'mac.tail1234.ts.net' });
    late = true;
    expect(await tailscale.state()).toMatchObject({ state: 'ready', name: 'mac.tail1234.ts.net' });
  });

  test('a call of the CLI that takes longer than it may is ended, and said to be late', async () => {
    const cli = tailscaleCli(fakeTailscale(ts));
    writeFileSync(join(ts, 'slow'), '');
    expect(await cli.run(['status', '--json'], 100)).toMatchObject({ ok: false, late: true });
  });

  test('on Linux without the operator right, the section says so', async () => {
    writeFileSync(join(ts, 'fail'), 'sending serve config: Access denied: serve config denied');
    const linux = new Access({ store, tailscale: new Tailscale(fakeTailscale(ts), 'linux') });
    linux.start(4417, () => {});
    expect((await linux.save({ remote: { via: 'tailscale' } })).problem).toEqual({ code: 'operator' });
  });
});

describe("a card's app on the phone", () => {
  /** A card's app on this machine: it answers with what it was sent, and echoes over its WebSocket. */
  const startApp = () =>
    Bun.serve<undefined>({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, srv) =>
        srv.upgrade(req, { headers: { 'sec-websocket-protocol': 'vite-hmr' } })
          ? undefined
          : req.url.endsWith('/go')
            ? Response.redirect(`http://localhost:${srv.port}/there`, 302)
            : Response.json(
                { path: new URL(req.url).pathname, host: req.headers.get('host'), cookie: req.headers.get('cookie'), origin: req.headers.get('origin') },
                { headers: { 'set-cookie': 'obeya-device=taken; Path=/', 'clear-site-data': '"*"', 'strict-transport-security': 'max-age=1' } },
              ),
      websocket: { message: (ws, m) => void ws.send(`echo ${m}`) },
    });
  const pairPhone = async () => cookieOf(await viaTailnet(`/pair?code=${(await pairing()).code}`));
  const openApp = (cardId: string, cookie: string) => viaTailnet(`/api/c/main/cards/${cardId}/app/open`, { cookie });
  const config = () => JSON.parse(readFileSync(join(ts, 'serve.json'), 'utf8'));

  test('opens at the tailnet name with the app’s port, through a proxy that lets in paired devices only and hides Obeya from the app', async () => {
    const app = startApp();
    try {
      await turnOn();
      const cookie = await pairPhone();
      const card = canvas.board.create({ title: 'Shop', x: 0, y: 0 });
      canvas.board.work(card.id, { state: 'waiting', need: 'review', workspace: join(dir, 'ws'), app: `http://localhost:${app.port}/shop?x=1` });
      const there = await openApp(card.id, `${cookie}; other=1`);
      expect(there.status).toBe(302);
      expect(there.headers.get('location')).toBe(`https://${NAME}:${app.port}/shop?x=1`);
      // the tailnet serves that port from Obeya's proxy, which `tailscale serve` reaches on 127.0.0.1
      const proxy = config().Web[`${NAME}:${app.port}`].Handlers['/'].Proxy as string;
      expect(proxy).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      expect(JSON.parse(readFileSync(join(dir, 'tailscale-serve-apps.json'), 'utf8'))).toEqual([{ name: NAME, https: app.port, target: proxy }]);
      const origin = `https://${NAME}:${app.port}`;
      const through = (path: string, headers: Record<string, string> = {}) =>
        fetch(proxy + path, { redirect: 'manual', headers: { host: `${NAME}:${app.port}`, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-host': `${NAME}:${app.port}`, 'x-forwarded-proto': 'https', ...headers } });
      expect((await through('/shop')).status).toBe(401);
      const res = await through('/shop?x=1', { cookie: `${cookie}; other=1`, origin });
      expect(await res.json()).toEqual({ path: '/shop', host: `localhost:${app.port}`, cookie: 'other=1', origin: `http://localhost:${app.port}` });
      // the app sets no cookie of Obeya's on the phone, and its redirects stay at the address the phone has
      expect(res.headers.getSetCookie()).toEqual([]);
      // nor does it clear what the phone keeps for the host, or want HTTPS of all of it
      expect(res.headers.get('clear-site-data')).toBeNull();
      expect(res.headers.get('strict-transport-security')).toBeNull();
      expect((await through('/go', { cookie })).headers.get('location')).toBe(`${origin}/there`);
      // its WebSocket too, with the protocol the app picks
      const ws = new WebSocket(proxy.replace('http', 'ws') + '/', { headers: { host: `${NAME}:${app.port}`, 'x-forwarded-proto': 'https', cookie, origin }, protocols: ['vite-hmr'] } as unknown as string[]);
      const echoed = await new Promise<string>((done, fail) => {
        ws.onopen = () => ws.send('hi');
        ws.onmessage = (e) => done(`${ws.protocol}: ${e.data}`);
        ws.onerror = fail;
      });
      expect(echoed).toBe('vite-hmr: echo hi');
      // what another site's page sends with the device's cookie does not reach the app; a link from there opens it
      expect((await through('/shop', { cookie, origin: 'https://elsewhere.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'cors' })).status).toBe(403);
      const posted = await fetch(proxy + '/shop', { method: 'POST', body: 'x=1', headers: { host: `${NAME}:${app.port}`, 'x-forwarded-proto': 'https', cookie, origin: 'https://elsewhere.example', 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' } });
      expect(posted.status).toBe(403);
      expect((await through('/shop', { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status).toBe(200);
      const foreign = new WebSocket(proxy.replace('http', 'ws') + '/', { headers: { host: `${NAME}:${app.port}`, 'x-forwarded-proto': 'https', cookie, origin: 'https://elsewhere.example' } } as unknown as string[]);
      expect(await new Promise<string>((done) => ((foreign.onopen = () => done('open')), (foreign.onerror = () => done('refused'))))).toBe('refused');
      // a path that reads like another host stays a path of the app
      expect(((await (await through('//127.0.0.1:1/x', { cookie })).json()) as { path: string }).path).toEndWith('/127.0.0.1:1/x');
      // the device removed, its WebSocket to the app closes too
      const closed = new Promise<number>((r) => (ws.onclose = (e) => r(e.code)));
      const devices = (await view()).devices;
      await local(`/api/access/devices/${devices[0]!.id}`, { method: 'DELETE' });
      expect(await closed).toBe(1008);
      expect((await through('/shop', { cookie })).status).toBe(401);
      const again = await pairPhone();
      // a second open reuses the proxy; turned off, the entry goes with it
      expect((await openApp(card.id, again)).headers.get('location')).toBe(`https://${NAME}:${app.port}/shop?x=1`);
      expect(Object.keys(config().Web)).toHaveLength(2);
      await turnOn(null);
      expect(config().Web[`${NAME}:${app.port}`]).toBeUndefined();
      expect(existsSync(join(dir, 'tailscale-serve-apps.json'))).toBe(false);
      expect(await fetch(proxy).then(() => 'answered', () => 'gone')).toBe('gone');
    } finally {
      await app.stop(true);
    }
  });

  test('takes another port where the app’s is served already; Obeya stopping removes the entry, and one a run before left behind goes at the start', async () => {
    const app = startApp();
    try {
      writeFileSync(join(ts, 'serve.json'), JSON.stringify({ TCP: { [app.port!]: { HTTPS: true } }, Web: { [`${NAME}:${app.port}`]: { Handlers: { '/': { Proxy: 'http://127.0.0.1:3000' } } } } }));
      await turnOn();
      const cookie = await pairPhone();
      const card = canvas.board.create({ title: 'Shop', x: 0, y: 0 });
      canvas.board.work(card.id, { state: 'waiting', need: 'review', workspace: join(dir, 'ws'), app: `http://127.0.0.1:${app.port}/` });
      const at = new URL((await openApp(card.id, cookie)).headers.get('location')!);
      expect(at.hostname).toBe(NAME);
      expect(at.port).not.toBe(String(app.port));
      expect(config().Web[`${NAME}:${at.port}`].Handlers['/'].Proxy).toBe(`http://127.0.0.1:${at.port}`);
      const noted = readFileSync(join(dir, 'tailscale-serve-apps.json'), 'utf8');
      access.release();
      expect(config().Web[`${NAME}:${at.port}`]).toBeUndefined();
      expect(config().Web[`${NAME}:${app.port}`].Handlers['/'].Proxy).toBe('http://127.0.0.1:3000');
      // a run that ended without removing it: the next start does
      const left = { ...config(), TCP: { ...config().TCP, [at.port]: { HTTPS: true } }, Web: { ...config().Web, [`${NAME}:${at.port}`]: { Handlers: { '/': { Proxy: `http://127.0.0.1:${at.port}` } } } } };
      writeFileSync(join(ts, 'serve.json'), JSON.stringify(left));
      writeFileSync(join(dir, 'tailscale-serve-apps.json'), noted);
      const again = new Access({ store, home: dir, tailscale: new Tailscale(tailscaleHere(ts)) });
      await again.start(server.port!, () => {});
      await until(() => !existsSync(join(dir, 'tailscale-serve-apps.json')));
      expect(config().Web[`${NAME}:${at.port}`]).toBeUndefined();
      again.release();
    } finally {
      await app.stop(true);
    }
  });
});

describe("a card's app on this machine", () => {
  let app: Bun.Server<undefined>;
  let cardId: string;
  beforeEach(() => {
    app = Bun.serve<undefined>({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (req, srv) => {
        if (srv.upgrade(req)) return;
        if (req.url.endsWith('/go')) return Response.redirect(`http://127.0.0.1:${srv.port}/there`, 302);
        const headers = new Headers({ 'clear-site-data': '"cookies"' });
        for (const c of ['mine=1; Domain=localhost; Path=/', `obeya-${server.port}=taken; Path=/`, 'obeya-device=taken']) headers.append('set-cookie', c);
        return Response.json({ path: new URL(req.url).pathname, host: req.headers.get('host'), origin: req.headers.get('origin'), cookie: req.headers.get('cookie'), key: req.headers.get('x-obeya-key'), session: req.headers.get('x-obeya-session') }, { headers });
      },
      websocket: { message: (ws, m) => void ws.send(`echo ${m}`) },
    });
    const card = canvas.board.create({ title: 'Shop', x: 0, y: 0 });
    canvas.board.work(card.id, { state: 'waiting', need: 'review', workspace: join(dir, 'ws'), app: `http://localhost:${app.port}/shop?x=1#top` });
    cardId = card.id;
  });
  afterEach(async () => {
    access.release();
    await app.stop(true);
  });
  const CHROME = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
  const opened = async () => {
    const res = await local(`/api/c/main/cards/${cardId}/app/open`, { redirect: 'manual', headers: { 'user-agent': CHROME } });
    return { status: res.status, url: new URL(res.headers.get('location') ?? 'http://none/'), text: await res.text() };
  };
  /** What the browser asks of the app at `at`, which it finds on this machine. */
  const ask = (at: URL, path: string, headers: Record<string, string> = {}, init: RequestInit = {}) => fetch(`http://127.0.0.1:${at.port}${path}`, { redirect: 'manual', ...init, headers: { host: at.host, ...headers } });

  test('opens at a host of its own, where neither it nor Obeya sees the other’s cookies', async () => {
    const { status, url } = await opened();
    expect(status).toBe(302);
    expect(url.hostname).toBe(`card-${canvas.board.item(cardId)!.short}.localhost`);
    expect(url.port).not.toBe(String(app.port));
    expect(url.pathname + url.search + url.hash).toBe('/shop?x=1#top');
    const res = await ask(url, '/shop', { origin: url.origin, cookie: `mine=1; obeya-${server.port}=x; obeya-device=y; obeya-other=2`, 'x-obeya-key': access.owner.key, 'x-obeya-session': access.browsers.signIn('Chrome').token });
    expect(await res.json()).toEqual({ path: '/shop', host: `localhost:${app.port}`, origin: `http://localhost:${app.port}`, cookie: 'mine=1; obeya-other=2', key: null, session: null });
    expect(res.headers.getSetCookie()).toEqual(['mine=1; Path=/']);
    expect(res.headers.get('clear-site-data')).toBeNull();
    // an app that is an Obeya itself (a scratch one) gets what its own page names
    expect(await (await ask(url, '/', { 'x-obeya-key': 'k', 'x-obeya-session': 's' })).json()).toMatchObject({ key: 'k', session: 's' });
    // its redirect by another name of this machine stays at its address here
    expect((await ask(url, '/go')).headers.get('location')).toBe(`${url.origin}/there`);
    const ws = new WebSocket(`ws://127.0.0.1:${url.port}/`, { headers: { host: url.host, origin: url.origin } } as unknown as string[]);
    expect(
      await new Promise<string>((done, fail) => {
        ws.onopen = () => ws.send('hi');
        ws.onmessage = (e) => done(String(e.data));
        ws.onerror = fail;
      }),
    ).toBe('echo hi');
    ws.close();
    // under no other name: one rebound to this machine, say
    expect((await ask(new URL(`http://evil.example:${url.port}`), '/shop')).status).toBe(421);
    expect((await ask(new URL(`http://127.0.0.1:${url.port}`), '/shop')).status).toBe(421);
    // the same address again, and another card's app at another host
    expect((await opened()).url.href).toBe(url.href);
  });

  test('opens only what is the card’s own, and leads nowhere else once something other listens there', async () => {
    listener = { state: 'other' };
    expect(await opened()).toMatchObject({ status: 404 });
    listener = { state: 'own' };
    const { url } = await opened();
    expect((await ask(url, '/shop')).status).toBe(200);
    listener = { state: 'other' };
    const then = Date.now() + 31_000;
    setSystemTime(new Date(then));
    try {
      expect((await ask(url, '/shop')).status).toBe(502);
      // the card's app runs again
      listener = { state: 'own' };
      setSystemTime(new Date(then + 31_000));
      expect((await ask(url, '/shop')).status).toBe(200);
    } finally {
      setSystemTime();
    }
  });

  test('follows the app to another port', async () => {
    const { url } = await opened();
    const other = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('anew') });
    try {
      canvas.board.work(cardId, { app: `http://localhost:${other.port}/` });
      const again = (await opened()).url;
      expect(again.host).toBe(url.host);
      expect(await (await ask(url, '/')).text()).toBe('anew');
    } finally {
      await other.stop(true);
    }
  });

  test('stands again at the same address after Obeya starts anew, for a tab still open', async () => {
    const { url } = await opened();
    access.release();
    await server.stop(true);
    expect(await ask(url, '/shop').then((r) => r.status, () => 'gone')).toBe('gone');
    start(tailscaleHere(ts));
    expect((await ask(url, '/shop')).status).toBe(200);
    expect((await opened()).url.port).toBe(url.port);
    // it waits for the app to run again as long as the card offers it
    await app.stop(true);
    expect((await ask(url, '/shop')).status).toBe(502);
  });

  test('takes a host the browser finds', async () => {
    const at = (host: string, ua: string) => new Request('http://x/', { headers: { host, 'user-agent': ua } });
    const SAFARI = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15';
    const no = async () => false;
    expect(await previewHost('card-1', at('127.0.0.1:4417', CHROME), no)).toBe('card-1.localhost');
    expect(await previewHost('card-1', at('127.0.0.1:4417', SAFARI), async () => true)).toBe('card-1.localhost');
    expect(await previewHost('card-1', at('127.0.0.1:4417', SAFARI), no)).toBe('localhost');
    expect(await previewHost('card-1', at('localhost:4417', SAFARI), no)).toBe('127.0.0.1');
  });
});

test("the proxy in front of a card's app goes once the app has stopped answering for a while", async () => {
  const app = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('app') });
  const reach = new AppReach({ tailscale: new Tailscale(tailscaleHere(ts)), paired: () => 'phone', notPaired: () => new Response(null, { status: 401 }), ours: () => false, owner: () => false });
  const at = await reach.reach('card', async () => `http://localhost:${app.port}/`, { via: 'tailscale', name: NAME });
  const served = () => !!JSON.parse(readFileSync(join(ts, 'serve.json'), 'utf8')).Web[new URL(at).host];
  expect(served()).toBe(true);
  await reach.sweep();
  await app.stop(true);
  // a dev server restarting misses a look or two
  await reach.sweep();
  await reach.sweep();
  expect(served()).toBe(true);
  await reach.sweep();
  expect(served()).toBe(false);
});

describe('pairing', () => {
  test('a device without a cookie gets the page that says how to connect, and no API', async () => {
    await turnOn();
    const page = await viaTailnet('/');
    expect(page.status).toBe(401);
    expect(await page.text()).toContain('Dieses Gerät ist nicht mit Obeya verbunden');
    expect(await (await viaTailnet('/api/canvases')).json()).toMatchObject({ code: 'notPaired' });
    expect(await opens({ host: NAME, 'x-forwarded-for': '100.64.0.7', origin: `https://${NAME}` })).toBeNull();
    // this machine itself needs none
    expect((await local('/api/canvases')).status).toBe(200);
  });

  test('the code from the QR code pairs the phone once; it then opens the canvas, until it is removed', async () => {
    expect((await local('/api/access/pair', { method: 'POST' })).status).toBe(400);
    await turnOn();
    const p = await pairing();
    expect(p.code).toMatch(/^\d{6}$/);
    expect(p.url).toBe(`https://${NAME}/pair?code=${p.code}`);
    // the scanner app opens the address from a page of its own: a navigation from another site
    const paired = await viaTailnet(`/pair?code=${p.code}`, { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' });
    expect(paired.status).toBe(303);
    expect(paired.headers.get('location')).toBe('/');
    expect(paired.headers.get('set-cookie')).toContain('HttpOnly');
    expect(paired.headers.get('set-cookie')).toContain('Secure');
    const cookie = cookieOf(paired);
    // a second device with the same code gets nothing
    expect((await viaTailnet(`/pair?code=${p.code}`)).status).toBe(401);
    const v = await view();
    expect(v.devices.map((d) => d.name)).toEqual(['iPhone · Safari']);
    expect(v.pairing?.paired?.name).toBe('iPhone · Safari');

    const page = await viaTailnet('/', { cookie });
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('<html');
    // a card from the phone's page
    const card = await viaTailnet('/api/c/main/cards', { cookie, origin: `https://${NAME}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' }, { method: 'POST', body: JSON.stringify({ title: 'Vom Telefon', x: 0, y: 0 }) });
    expect(card.status).toBe(200);
    const ws = await opens({ host: NAME, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', origin: `https://${NAME}`, cookie });
    expect(ws).not.toBeNull();
    const closed = new Promise((r) => (ws!.onclose = r));

    // "Remove" takes effect at once
    expect(await (await local(`/api/access/devices/${v.devices[0]!.id}`, { method: 'DELETE' })).json()).toEqual({ removed: true });
    await closed;
    expect((await viaTailnet('/', { cookie })).status).toBe(401);
    expect((await view()).devices).toEqual([]);
  });

  test('a code typed into the page pairs too; a wrong one says so, and five spend it', async () => {
    await turnOn();
    const p = await pairing();
    const typed = (code: string) =>
      viaTailnet('/pair', { origin: `https://${NAME}`, 'content-type': 'application/x-www-form-urlencoded' }, { method: 'POST', body: `code=${encodeURIComponent(code)}` });
    const wrong = await typed('000000' === p.code ? '111111' : '000000');
    expect(wrong.status).toBe(401);
    expect(await wrong.text()).toContain('Dieser Code stimmt nicht');
    expect((await typed(`${p.code.slice(0, 3)} ${p.code.slice(3)}`)).status).toBe(303);
    const q = await pairing();
    const other = q.code === '999999' ? '888888' : '999999';
    // another site sending the browser here with wrong codes spends none of the tries
    const link = { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' };
    for (let i = 0; i < 5; i++) expect((await viaTailnet(`/pair?code=${other}`, link)).status).toBe(401);
    for (let i = 0; i < 4; i++) await typed(other);
    expect((await typed(q.code)).status).toBe(303);
    const s = await pairing();
    for (let i = 0; i < 5; i++) await typed(s.code === '999999' ? '888888' : '999999');
    expect((await typed(s.code)).status).toBe(401);
  });

  test('a code holds five minutes; a device unused for 90 days is no longer paired', async () => {
    await turnOn();
    const p = await pairing();
    clock += PAIRING_MS + 1;
    expect((await viaTailnet(`/pair?code=${p.code}`)).status).toBe(401);
    expect((await view()).pairing).toBeNull();
    const cookie = cookieOf(await viaTailnet(`/pair?code=${(await pairing()).code}`));
    clock += UNUSED_MS - 1000;
    expect((await viaTailnet('/', { cookie })).status).toBe(200);
    // used just now: the 90 days count from here
    clock += UNUSED_MS - 1000;
    expect((await viaTailnet('/', { cookie })).status).toBe(200);
    clock += UNUSED_MS + 1;
    expect((await viaTailnet('/', { cookie })).status).toBe(401);
  });

  test("the app on the home screen keeps its address: once Obeya's changes, the section shows the old one, and the phone pairing anew replaces its entry", async () => {
    await turnOn();
    const cookie = cookieOf(await viaTailnet(`/pair?code=${(await pairing()).code}`));
    const at = (name: string) => ({ host: name, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-host': name, 'x-forwarded-proto': 'https', origin: `https://${name}` });
    // in the browser the device keeps no address; its app on the home screen says so as it connects
    (await opens({ ...at(NAME), cookie }))!.close();
    // a page another site sends the browser to says nothing of the app
    expect((await viaTailnet('/?app', { cookie, 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate', 'sec-fetch-dest': 'document' })).status).toBe(200);
    expect((await view()).devices[0]!.app).toBeUndefined();
    (await opens({ ...at(NAME), cookie }, '/api/c/main/ws?app'))!.close();
    let v = await view();
    expect(v.devices[0]!.app).toBe(`https://${NAME}`);
    expect(v.address).toBe(v.devices[0]!.app!);

    // the machine renamed in the tailnet: Obeya is served at the new name, the app still opens the old one
    const RENAMED = 'studio.tail1234.ts.net';
    tailscaleStatus(ts, { state: 'Running', name: RENAMED, https: true });
    v = await view();
    // (Obeya moves its entry to the new name with its port, so the address differs in the name alone)
    expect(v.address).toBe(`https://${RENAMED}`);
    expect(v.devices[0]!.app).toBe(`https://${NAME}`);
    // the code the phone paired with at the old address no longer says it is connected
    expect(v.pairing).toBeNull();

    // its browser has no cookie for the new name: it pairs anew, and that entry replaces the old one
    const p = await pairing();
    expect(p.url).toBe(`https://${RENAMED}/pair?code=${p.code}`);
    const again = await viaTailnet(`/pair?code=${p.code}`, at(RENAMED));
    expect(again.status).toBe(303);
    v = await view();
    expect(v.devices.map((d) => [d.name, d.app])).toEqual([['iPhone · Safari', undefined]]);
    expect(v.pairing?.replaced).toBe(`https://${NAME}`);
    (await opens({ ...at(RENAMED), cookie: cookieOf(again) }, '/api/c/main/ws?app'))!.close();
    expect((await view()).devices[0]!.app).toBe(`https://${RENAMED}`);
    // a phone that only shares the name, its app at the current address, is left alone
    const other = await viaTailnet(`/pair?code=${(await pairing()).code}`, at(RENAMED));
    v = await view();
    expect(v.devices).toHaveLength(2);
    expect(v.pairing?.replaced).toBeUndefined();
    expect(other.status).toBe(303);
  });

    test('a paired phone may not pair others, remove devices or change the setting', async () => {
    await turnOn();
    const cookie = cookieOf(await viaTailnet(`/pair?code=${(await pairing()).code}`));
    const own = { cookie, origin: `https://${NAME}`, 'content-type': 'application/json' };
    // it learns that it reaches Obeya through Tailscale, for when it no longer does
    expect(await (await viaTailnet('/api/access', { cookie })).json()).toEqual({ local: false, tailnet: true });
    expect((await viaTailnet('/api/access/pair', own, { method: 'POST' })).status).toBe(403);
    expect((await viaTailnet('/api/access', own, { method: 'PUT', body: JSON.stringify({ remote: null }) })).status).toBe(403);
    const id = (await view()).devices[0]!.id;
    expect((await viaTailnet(`/api/access/devices/${id}`, own, { method: 'DELETE' })).status).toBe(403);
    // another site in the phone's browser gets nothing either
    expect((await viaTailnet('/api/c/main/cards', { ...own, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' }, { method: 'POST', body: '{}' })).status).toBe(403);
    // nor does the page over plain HTTP under the same name
    expect((await viaTailnet('/api/c/main/cards', { ...own, origin: `http://${NAME}` }, { method: 'POST', body: '{}' })).status).toBe(403);
  });
});

describe("the system's folder dialog", () => {
  test('opens only for a browser on this machine, and is offered to no other device', async () => {
    // a machine whose folder dialog (zenity; on Windows PowerShell's) answers with a folder at once
    const bin = join(dir, 'bin');
    const windows = process.platform === 'win32';
    fakeProgram(bin, windows ? 'powershell' : 'zenity', 'echo /home/ada/dev/quizzle/');
    const config = new Config({ file: join(dir, 'canvases.json'), source: 'file', started: [], store, running: () => [], server: { port: 4417, home: dir, permissionMode: 'auto' }, apply: () => {} });
    const machine = new MachineSetup({ home: dir, config, env: { PATH: bin }, platform: windows ? 'win32' : 'linux', arch: 'x64', compiled: true });
    server.stop(true);
    server = serve([canvas], 0, { transcriber: silent, config, machine, access, push });
    const post = { method: 'POST', body: JSON.stringify({ prompt: 'Folder' }) };

    // this machine: offered, and the folder comes back
    expect(await (await local('/api/setup/pick')).json()).toEqual({ picker: true });
    expect(await (await local('/api/setup/pick', { ...post, headers: { 'content-type': 'application/json' } })).json()).toEqual({ path: '/home/ada/dev/quizzle' });

    // a paired phone: not offered, and refused
    await turnOn();
    const p = await pairing();
    const cookie = cookieOf(await viaTailnet(`/pair?code=${p.code}`));
    const phone = { cookie, origin: `https://${NAME}`, 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' };
    expect(await (await viaTailnet('/api/setup/pick', phone)).json()).toEqual({ picker: false });
    // nor by the setup assistant's view, which any of its actions sends back
    expect(await (await viaTailnet('/api/setup', phone)).json()).not.toHaveProperty('picker');
    const refused = await viaTailnet('/api/setup/pick', phone, post);
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({ code: 'onlyHere' });
  });
});

describe('push', () => {
  /** A subscription as a phone's browser makes it. */
  const subscription = async () => {
    const keys = (await crypto.subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits'])) as CryptoKeyPair;
    return { endpoint: 'https://web.push.apple.com/QGx', keys: { p256dh: b64u(await crypto.subtle.exportKey('raw', keys.publicKey)), auth: b64u(crypto.getRandomValues(new Uint8Array(16))) } };
  };

  test("the manifest's icons and the service worker need no pairing and no key", async () => {
    await turnOn();
    for (const path of ['/icons/180.png', '/icons/512.png', '/sw.js']) {
      expect((await viaTailnet(path)).status).toBe(200);
      expect((await fetch(new URL(path, server.url))).status).toBe(200);
    }
    expect(await (await viaTailnet('/sw.js')).text()).toContain("addEventListener(\"push\"");
    // the rest still does
    expect((await viaTailnet('/api/push')).status).toBe(401);
  });

  test('a paired phone turns notifications on; a card that starts waiting is pushed to it, but not while the owner uses a page here', async () => {
    await turnOn();
    const cookie = cookieOf(await viaTailnet(`/pair?code=${(await pairing()).code}`));
    const own = { cookie, origin: `https://${NAME}`, 'content-type': 'application/json' };
    const before = (await (await viaTailnet('/api/push', { cookie })).json()) as { key: string; on: boolean };
    expect(before.on).toBe(false);
    expect(Buffer.from(before.key, 'base64url')).toHaveLength(65);
    expect((await viaTailnet('/api/push', own, { method: 'PUT', body: JSON.stringify(await subscription()) })).status).toBe(204);
    expect(await (await viaTailnet('/api/push', { cookie })).json()).toEqual({ key: before.key, on: true });
    expect((await view()).devices[0]!.push).toBe(true);
    // this machine gets none
    expect(await (await local('/api/push', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(await subscription()) })).json()).toMatchObject({ code: 'onlyDevices' });

    const card = (title: string) => canvas.board.create({ title, body: '', x: 0, y: 0 }).id;
    const a = card('Login');
    canvas.board.work(a, { state: 'waiting', need: 'demo' });
    await until(async () => (await push.settled(), pushed.length === 1));
    expect(pushed).toEqual(['https://web.push.apple.com/QGx']);

    // the owner at a page here: what starts waiting meanwhile stays on the canvas
    const page = new (asOwner(() => server).WebSocket)(new URL('/api/c/main/ws', server.url.href.replace('http', 'ws')));
    await new Promise((r) => (page.onopen = r));
    page.send(JSON.stringify({ type: 'here' }));
    await until(() => push.atDesk());
    canvas.board.work(card('Export'), { state: 'waiting', need: 'question', detail: JSON.stringify({ question: { text: 'CSV?', options: [] } }) });
    await push.settled();
    expect(pushed).toHaveLength(1);
    page.close();

    // "Remove" takes the subscription with it
    expect(push.subscribed((await view()).devices[0]!.id)).toBe(true);
    await local(`/api/access/devices/${(await view()).devices[0]!.id}`, { method: 'DELETE' });
    expect(store.pushes()).toEqual([]);
  });

  test("the phone's page in view holds pushes off until it goes out of view or closes, without counting as the machine", async () => {
    await turnOn();
    const cookie = cookieOf(await viaTailnet(`/pair?code=${(await pairing()).code}`));
    const phone = () => opens({ host: NAME, 'x-forwarded-for': '100.64.0.7', 'x-forwarded-proto': 'https', origin: `https://${NAME}`, cookie }).then((ws) => ws!);
    const ws = await phone();
    ws.send(JSON.stringify({ type: 'here' }));
    await until(() => push.onADevice());
    expect(push.atDesk()).toBe(false);
    ws.send(JSON.stringify({ type: 'away' }));
    await until(() => !push.onADevice());
    ws.send(JSON.stringify({ type: 'back' }));
    await until(() => push.onADevice());
    // a second page of the phone closing leaves the first holding them off; the last one closing lets go
    const other = await phone();
    other.close();
    await Bun.sleep(50);
    expect(push.onADevice()).toBe(true);
    ws.close();
    await until(() => !push.onADevice());
  });
});

describe('on another address', () => {
  const lan = machineAddresses().find((a) => !a.includes(':'));

  test.skipIf(!lan)("Obeya listens there too, in plain HTTP, and a phone there pairs as through Tailscale", async () => {
    const on = await turnOn({ via: 'address', address: lan });
    expect(on.address).toBe(`http://${lan}:${server.port}`);
    const there = (path: string, headers: Record<string, string> = {}) => fetch(`http://${lan}:${server.port}${path}`, { redirect: 'manual', headers: { 'user-agent': IPHONE, ...headers } });
    expect((await there('/')).status).toBe(401);
    const paired = await there(`/pair?code=${(await pairing()).code}`);
    expect(paired.headers.get('set-cookie')).toContain('SameSite=Lax');
    expect(paired.headers.get('set-cookie')).not.toContain('Secure');
    expect((await there('/', { cookie: cookieOf(paired) })).status).toBe(200);
    // another VPN's address is no tailnet; one of Tailscale's own is, whatever its range
    expect(await (await there('/api/access', { cookie: cookieOf(paired) })).json()).toEqual({ local: false, tailnet: false });
    tailscaleStatus(ts, { state: 'Running', name: NAME, https: true, ips: [lan!] });
    expect(await (await there('/api/access', { cookie: cookieOf(paired) })).json()).toEqual({ local: false, tailnet: true });
    tailscaleStatus(ts, { state: 'Stopped', name: NAME, https: true, ips: [lan!] });
    expect(await (await there('/api/access', { cookie: cookieOf(paired) })).json()).toEqual({ local: false, tailnet: false });
    expect((await turnOn(null)).address).toBeNull();
    expect(await there('/').then(() => 'answered', () => 'gone')).toBe('gone');
  });

  test.skipIf(!lan)("a card's app opens there at the app's port, through the proxy for paired devices", async () => {
    const app = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: (req) => new Response(`app at ${req.headers.get('host')}`) });
    try {
      await turnOn({ via: 'address', address: lan });
      const there = (url: string, headers: Record<string, string> = {}) => fetch(url, { redirect: 'manual', headers: { 'user-agent': IPHONE, ...headers } });
      const cookie = cookieOf(await there(`http://${lan}:${server.port}/pair?code=${(await pairing()).code}`));
      const card = canvas.board.create({ title: 'Shop', x: 0, y: 0 });
      canvas.board.work(card.id, { state: 'waiting', need: 'review', workspace: join(dir, 'ws'), app: `http://localhost:${app.port}/` });
      const at = (await there(`http://${lan}:${server.port}/api/c/main/cards/${card.id}/app/open`, { cookie })).headers.get('location')!;
      expect(new URL(at).hostname).toBe(lan!);
      expect((await there(at)).status).toBe(401);
      expect(await (await there(at, { cookie })).text()).toBe(`app at localhost:${app.port}`);
      await turnOn(null);
      expect(await there(at, { cookie }).then(() => 'answered', () => 'gone')).toBe('gone');
    } finally {
      await app.stop(true);
    }
  });

  test('an address that is not this machine’s is refused with a reason', async () => {
    expect((await turnOn({ via: 'address', address: '203.0.113.9' })).problem).toMatchObject({ code: 'listen' });
  });
});

test('a device is named by its browser', () => {
  expect(deviceName(IPHONE)).toBe('iPhone · Safari');
  expect(deviceName('Mozilla/5.0 (Linux; Android 14; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Mobile Safari/537.36')).toBe('Android · Chrome');
  expect(deviceName('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/129.0 Mobile/15E148 Safari/604.1')).toBe('iPhone · Chrome');
});

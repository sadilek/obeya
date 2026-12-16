import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { CARD_VAR } from './card-mark';
import { type Running, startersOf } from './folder-processes';
import { containerOfCard, listenerOf, listenerOn, type Machine, notOwn, ofCard, parseListeners, parseNetstat, untold } from './listeners';
import { fakeProgram, removeDir } from './testing';

const running = (pid: number, ppid: number, p: Partial<Running> = {}): Running => ({ pid, ppid, exe: '/usr/bin/node', cmd: 'node', cwd: '/', card: '', ...p });

describe('whose a listening process is', () => {
  const own = (all: Running[], pid: number, spared: number[] = []) => ofCard(all, pid, 'card', ['/ws/a1'], false, new Set(spared));

  test('the card’s: one it started, one that runs from its workspace, and what those started', () => {
    expect(own([running(5, 1, { card: 'card' })], 5)).toBe(true);
    expect(own([running(5, 1, { cwd: '/ws/a1/web' })], 5)).toBe(true);
    expect(own([running(4, 1, { card: 'card' }), running(5, 4), running(6, 5)], 6)).toBe(true);
    // macOS does not tell what its own shell runs for, but what that started
    expect(own([running(4, 1, { card: null }), running(5, 4), running(6, 4, { card: 'card' })], 5)).toBe(true);
  });

  test('not the card’s: another card’s, the owner’s, Obeya itself', () => {
    expect(own([running(5, 1, { card: 'other' })], 5)).toBe(false);
    expect(own([running(5, 1, { cwd: '/ws/a12' })], 5)).toBe(false);
    expect(own([running(5, 1, { card: null })], 5)).toBe(false);
    expect(own([], 5)).toBe(false);
    // Obeya runs from the workspace (a scratch one), and what it started is no card's for that
    expect(own([running(4, 1, { cwd: '/ws/a1' }), running(5, 4)], 4, [4])).toBe(false);
    expect(own([running(4, 1, { cwd: '/ws/a1' }), running(5, 4)], 5, [4])).toBe(false);
  });

  test('Windows gave it the ID of a process long gone: whose that one was, or what it started, says nothing of it', () => {
    // what started Obeya (4) has ended, and the card's app got its ID
    const app = [running(4, 3, { started: 200 }), running(3, 4, { card: 'card', started: 300 })];
    expect([...startersOf(app, 4)]).toEqual([4]);
    expect(own(app, 3, [...startersOf(app, 4)])).toBe(true);
    // what started the owner's program (5) has ended, and one of the card's got its ID
    expect(own([running(3, 1, { card: 'card', started: 300 }), running(5, 3, { started: 200 })], 5)).toBe(false);
    expect(own([running(3, 1, { card: 'card', started: 300 }), running(5, 3, { started: 400 })], 5)).toBe(true);
  });

  test('untold where the listing does not say the card of it or of one that started it, Obeya aside', () => {
    expect(untold([running(5, 1, { card: null })], 5, new Set())).toBe(true);
    expect(untold([running(4, 1, { card: null }), running(5, 4)], 5, new Set())).toBe(true);
    expect(untold([running(4, 1, { card: null }), running(5, 4)], 5, new Set([4]))).toBe(false);
    expect(untold([running(5, 1), running(6, 5, { card: null })], 5, new Set())).toBe(false);
  });

  test('a container: by its label, its mounts, the folder Compose or a dev container started it from', () => {
    const c = (Labels: Record<string, string>, source?: string, Type = 'bind') => containerOfCard({ Labels, Mounts: source ? [{ Type, Source: source }] : null }, 'card', ['/ws/a1']);
    expect(c({ 'obeya.card': 'card' })).toBe(true);
    expect(c({ 'com.docker.compose.project.working_dir': '/ws/a1/deploy' })).toBe(true);
    expect(c({ 'devcontainer.local_folder': '/ws/a1' })).toBe(true);
    expect(c({}, '/ws/a1/src')).toBe(true);
    expect(c({ 'obeya.card': 'other' }, '/ws/a12')).toBe(false);
    // the whole disk mounted does not make it the workspace's
    expect(c({}, '/')).toBe(false);
    expect(c({}, '/ws/a1', 'volume')).toBe(false);
    expect(containerOfCard({}, 'card', ['/ws/a1'])).toBe(false);
    expect(containerOfCard({ Mounts: [{ Type: 'bind', Source: 'c:/WS/a1/src' }] }, 'card', ['C:\\ws\\a1'], true)).toBe(true);
  });
});

describe('what listens on a port', () => {
  test('as lsof tells of it: on an address localhost leads to', () => {
    expect(parseListeners('p10\nf3\nn127.0.0.1:5173\np11\nf3\nn*:5173\np12\nf3\nn[::1]:5173\np13\nf4\nn192.168.0.5:5173\n')).toEqual({ pids: [10, 11, 12], unnamed: false });
    expect(parseListeners('')).toEqual({ pids: [], unnamed: false });
  });

  test('as Linux tells of it: a process may listen on several sockets, and some belong to one it does not name', () => {
    expect(parseListeners('socket 71\nsocket 72\npid 10 71\npid 10 72\n')).toEqual({ pids: [10], unnamed: false });
    expect(parseListeners('socket 71\nsocket 72\npid 10 71\n')).toEqual({ pids: [10], unnamed: true });
    expect(parseListeners('socket 71\n')).toEqual({ pids: [], unnamed: true });
  });

  test('as Windows tells of it, in any language', () => {
    const out = ['Aktive Verbindungen', '', '  Proto  Lokale Adresse         Remoteadresse          Status           PID', '  TCP    0.0.0.0:5173           0.0.0.0:0              ABHÖREN         10', '  TCP    [::1]:5173             [::]:0                 ABHÖREN         11', '  TCP    192.168.0.5:5173       0.0.0.0:0              ABHÖREN         12', '  TCP    127.0.0.1:5173         127.0.0.1:60000        HERGESTELLT     13', '  TCP    127.0.0.1:51730        0.0.0.0:0              ABHÖREN         14'].join('\r\n');
    expect(parseNetstat(out, 5173)).toEqual({ pids: [10, 11], unnamed: false });
  });
});

test('a program whose card Windows does not tell is looked at again before it counts as another’s', async () => {
  /** A machine whose listings say these cards of the program on the port, one after the other, the last from then on. */
  const machine = (windows: boolean, ...cards: (string | null)[]) => {
    const m: Machine & { listings: number } = {
      listings: 0,
      windows,
      listeners: async () => ({ pids: [5], unnamed: false }),
      processes: async () => ({ all: [running(5, 1, { card: cards[Math.min(m.listings++, cards.length - 1)]! })], dirs: ['/ws/a1'], spared: new Set<number>() }),
      containers: async () => [],
    };
    return m;
  };
  const whose = async (m: ReturnType<typeof machine>, port: number) => [(await listenerOn(m, '/ws/a1', 'card', port)).state, m.listings];
  expect(await whose(machine(true, null, 'card'), 1)).toEqual(['own', 2]);
  expect(await whose(machine(true, null, 'other'), 2)).toEqual(['other', 2]);
  expect(await whose(machine(true, null), 3)).toEqual(['other', 3]);
  expect(await whose(machine(true, ''), 4)).toEqual(['other', 1]);
  // macOS never tells it of its own programs
  expect(await whose(machine(false, null), 5)).toEqual(['other', 1]);
});

describe('on this machine', () => {
  let dir: string;
  let spawned: Bun.Subprocess[] = [];
  const path = process.env.PATH;
  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'obeya-listeners-')));
    for (const d of ['ws', 'other']) mkdirSync(join(dir, d));
    // a Docker without containers: the machine's own may take seconds to answer, or not run
    fakeProgram(join(dir, 'bin'), 'docker', 'exit 0');
    process.env.PATH = `${join(dir, 'bin')}${delimiter}${path}`;
  });
  afterEach(async () => {
    process.env.PATH = path;
    for (const p of spawned) p.kill('SIGKILL');
    await Promise.all(spawned.map((p) => p.exited));
    spawned = [];
    await removeDir(dir);
  });

  /** A program listening on a port of its own, which it says. */
  async function listening(cwd: string, card: string): Promise<number> {
    const p = Bun.spawn([process.execPath, '-e', "const s = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') }); console.log(s.port); setInterval(() => {}, 1000)"], {
      cwd,
      env: { ...process.env, [CARD_VAR]: card },
      stdout: 'pipe',
      stderr: 'ignore',
    });
    spawned.push(p);
    const { value } = await p.stdout.getReader().read();
    return Number(new TextDecoder().decode(value).trim());
  }

  test('a program the card started, or that runs from its workspace, is its own; any other is not', async () => {
    const ws = join(dir, 'ws');
    const [started, from, other] = await Promise.all([listening(join(dir, 'other'), 'card'), listening(ws, ''), listening(join(dir, 'other'), 'another')]);
    // the server of this very test: what runs the check is Obeya
    const own = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response('') });
    // Bun reports port 0 once the server is stopped
    const port = own.port!;
    try {
      const [byStart, byFolder, l, ofObeya] = await Promise.all([listenerOf(ws, 'card', started), listenerOf(ws, 'card', from), listenerOf(ws, 'card', other), listenerOf(process.cwd(), 'card', port)]);
      expect([byStart, byFolder]).toEqual([{ state: 'own' }, { state: 'own' }]);
      expect(l).toMatchObject({ state: 'other' });
      if (l.state === 'other') expect(notOwn(l, other)).toContain(`what listens on port ${other}`);
      expect(ofObeya.state).toBe('other');
    } finally {
      await own.stop(true);
    }
    expect(await listenerOf(ws, 'card', port)).toEqual({ state: 'none' });
  }, 60_000);
});

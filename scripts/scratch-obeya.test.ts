// The script with real servers: one staged with a card in each state, one restaged and left idle, one
// driven with real buttons and a restart. What it does to processes and ports, against stand-ins for
// the servers: scripts/scratch/process.test.ts.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanvasSnapshot } from '../src/core/types';
import { ownerHeaders } from '../src/server/owner';
import { runs } from '../src/server/process-start';
import { PATIENCE, removeDir, until } from '../src/server/testing';
import { worked } from '../src/ui/cardState';
import { ROOT, scratchPortIn } from './common';
import { serverIn } from './scratch/process';

const script = join(import.meta.dir, 'scratch-obeya.ts');
const tmp = mkdtempSync(join(tmpdir(), 'obeya-stage-'));
const base = join(tmp, 'scratches');
mkdirSync(base);
// the machine's Obeya, whose demo settings name a demo directory of their own
const machine = join(tmp, 'machine');
const machineDemos = join(tmp, 'machine-demos');
mkdirSync(machine);
writeFileSync(join(machine, 'demo.json'), JSON.stringify({ voice: 'none', directory: machineDemos }));
// idle workers are in a turn that never ends, so a stop always waits out its grace; the sweep looks at every process of the machine
const env = { ...process.env, OBEYA_HOME: machine, OBEYA_SCRATCH_BASE: base, OBEYA_NO_SWEEP: '1', OBEYA_STOP_GRACE_MS: '100' };

/** The script with `args`, in a process of its own. */
async function run(args: string[], more: Record<string, string> = {}) {
  const p = Bun.spawn([process.execPath, script, ...args], { stdout: 'pipe', stderr: 'pipe', env: { ...env, ...more } });
  const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out: out.trim(), err: err.trim(), exit };
}

type Staged = { url: string; port: number; dir: string; canvas: string; pid: number; checkout: string; from: { stage: string }; endsItself: boolean; cards: Record<string, string>; canvasOf: Record<string, string> };

/** Empty stderr, or bringUp's notice when a busy machine takes more than 15 s to start the server. */
const slowNotice = /^(?:|scratch-obeya: the server takes long to start(?: \([^)]+\))?; waiting up to 5 min)$/;

/** Stages `stage`, written to `<name>.json`. */
async function staged(name: string, stage: object, more?: Record<string, string>): Promise<Staged> {
  const file = join(tmp, `${name}.json`);
  writeFileSync(file, JSON.stringify(stage));
  const r = await run([file], more);
  expect(r).toMatchObject({ err: expect.stringMatching(slowNotice), exit: 0 });
  return JSON.parse(r.out);
}

const artifact = join(tmp, 'artifact');
// with the machine's voice
const other = { voice: true, cards: [{ key: 'A', title: 'Export' }] };
// two stagings at the same time, neither with a port
let shop: Staged;
let idle: Staged;
beforeAll(async () => {
  mkdirSync(artifact);
  writeFileSync(join(artifact, 'index.html'), '<h1>First draft</h1>');
  // wait for both before throwing so afterAll does not run while the other staging is still starting its server
  const [shopped, idled] = await Promise.allSettled([
    staged('shop', {
      plans: { 'docs/plan/werkzeug.md': '# Werkzeug\n\nG.\n\n## Workstreams\n\n- [ ] **W1:** Konfiguration.\n' },
      canvases: ['Website'],
      cards: [
        { key: 'P', project: 'docs/plan/werkzeug.md', x: 520, y: 10 },
        { key: 'W1', workstream: 'W1', state: 'working', statusLine: 'Liest ein' },
        { key: 'A', title: 'Einlesen', x: 500, y: 40, state: 'working', statusLine: 'Tests laufen', createdAgo: '2h' },
        { key: 'B', title: 'Optionen', queue: { behind: ['A'], reason: 'Beide ändern src/config.ts.' }, events: [{ kind: 'state', author: 'obeya', text: 'wartet', ago: '10m' }] },
        { key: 'C', title: 'Frage', state: 'waiting', need: 'question', question: { text: 'Lang oder kurz?', options: ['Lang', 'Kurz'] } },
        { key: 'D', title: 'Folge', from: 'C' },
        { key: 'H', title: 'Entwürfe', state: 'waiting', need: 'demo', summary: 'Zwei Entwürfe.', demo: { kind: 'html', dir: artifact, chapters: [] } },
        { key: 'S', title: 'Startseite', canvas: 'Website', state: 'working' },
        { key: 'T', title: 'Footer', canvas: 'Website', state: 'working', workspace: true },
      ],
    }),
    staged('idle', other),
  ]);
  if (shopped.status === 'fulfilled') shop = shopped.value;
  if (idled.status === 'fulfilled') idle = idled.value;
  if (shopped.status === 'rejected') throw shopped.reason;
  if (idled.status === 'rejected') throw idled.reason;
}, 60_000 * PATIENCE);
afterAll(async () => {
  // stop every scratch dir staged in `base`, also after a failed beforeAll where `shop` or `idle` stayed unset
  const ports = new Set([
    ...[shop, idle].filter(Boolean).map((s) => s.port),
    ...readdirSync(base).map(scratchPortIn).filter((p): p is number => p !== undefined),
  ]);
  await Promise.all([...ports].map((p) => run(['--stop', String(p), '--force'])));
  await removeDir(tmp);
}, 30_000 * PATIENCE);

test('without a port, stagings at the same time each pick a free one, and --list shows them', async () => {
  expect(shop.port).not.toBe(idle.port);
  for (const [s, name] of [[shop, 'shop'], [idle, 'idle']] as const) {
    expect(s.port).not.toBe(4417);
    expect(s).toMatchObject({ dir: join(base, `obeya-scratch-${s.port}`), checkout: realpathSync(ROOT), from: { stage: realpathSync(join(tmp, `${name}.json`)) }, endsItself: true });
    expect(JSON.parse(readFileSync(join(s.dir, 'staged.json'), 'utf8'))).toEqual(s);
    expect((await fetch(s.url, { redirect: 'manual' })).status).toBe(200);
  }
  const listed = (await run(['--list', '--mine'])).out.split('\n').map((l) => JSON.parse(l) as object);
  expect(listed).toEqual([shop, idle].sort((a, b) => a.port - b.port).map((s) => ({ port: s.port, pid: s.pid, stage: s.from.stage, checkout: s.checkout, mine: true, from: s.from, url: s.url })));
});

test('cards are in the states the stage file gives', async () => {
  const { port, dir, canvasOf } = shop;
  // a link that signs a browser in and opens the canvas
  expect(shop.url).toStartWith(`http://127.0.0.1:${port}/login?token=`);
  const signed = await fetch(shop.url, { redirect: 'manual' });
  expect(await signed.text()).toContain('"/c/repo"');
  // again, in another browser
  expect((await fetch(shop.url, { redirect: 'manual' })).status).toBe(200);
  // the same from --login
  expect((await run(['--login', String(port)])).out).toBe(shop.url);
  // the API with the owner's key of its home
  const headers = ownerHeaders(join(dir, 'home'));
  const { items } = (await (await fetch(`http://127.0.0.1:${port}/api/c/${shop.canvas}/canvas`, { headers })).json()) as CanvasSnapshot;
  const card = (key: string) => items.find((i) => i.id === shop.cards[key])!;
  expect(card('P')).toMatchObject({ kind: 'project', x: 520, y: 10 });
  expect(card('W1')).toMatchObject({ label: 'W1', state: 'working', statusLine: 'Liest ein' });
  expect(card('A')).toMatchObject({ title: 'Einlesen', state: 'working', statusLine: 'Tests laufen' });
  expect(card('B').queue).toMatchObject({ behind: [shop.cards.A], reason: 'Beide ändern src/config.ts.' });
  expect(card('C')).toMatchObject({ state: 'waiting', need: 'question', question: { text: 'Lang oder kurz?', options: ['Lang', 'Kurz'] } });
  // cards at work or waiting have the branch their start gave them: only then does the card show the
  // conversation with the question and the field to answer it, on the canvas and on the phone
  expect(card('C').branch).toBe(`obeya/frage-${shop.cards.C!.slice(0, 6)}`);
  expect(card('W1').branch).toStartWith('obeya/konfiguration-');
  for (const key of ['A', 'C', 'H', 'W1']) expect(worked(card(key))).toBe(true);
  expect(card('B').branch).toBeUndefined();
  expect(card('D').from).toBe(shop.cards.C!);
  // a card the stage puts on another canvas is there, and staged.json says so
  expect(canvasOf.S).not.toBe(shop.canvas);
  expect(canvasOf.A).toBe(shop.canvas);
  expect(items.some((i) => i.id === shop.cards.S)).toBe(false);
  const website = (await (await fetch(`http://127.0.0.1:${port}/api/c/${canvasOf.S}/canvas`, { headers })).json()) as CanvasSnapshot;
  expect(website.items.find((i) => i.id === shop.cards.S)).toMatchObject({ title: 'Startseite', state: 'working' });
  const db = new Database(join(dir, 'home/obeya.db'), { readonly: true });
  // a card on another canvas with a workspace works in a worktree of that canvas's repository, registered under it
  const space = db.query<{ path: string; canvas_id: string; repo: string | null }, [string]>('SELECT path, canvas_id, repo FROM workspaces WHERE card_id = ?').get(shop.cards.T!)!;
  expect(space).toMatchObject({ canvas_id: canvasOf.T, repo: null });
  expect(canvasOf.T).toBe(canvasOf.S!);
  expect(website.items.find((i) => i.id === shop.cards.T)!.workspace).toBe(space.path);
  const common = Bun.spawnSync(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: space.path }).stdout.toString().trim();
  expect(realpathSync(common)).toBe(realpathSync(join(dir, 'repo-2', '.git')));
  const created = db.query<{ created_at: string }, [string]>('SELECT created_at FROM cards WHERE id = ?').get(shop.cards.A!)!.created_at;
  db.close();
  expect(Date.now() - Date.parse(created)).toBeGreaterThan(7000_000);
  const events = (await (await fetch(`http://127.0.0.1:${port}/api/c/${shop.canvas}/cards/${shop.cards.B}/events`, { headers })).json()) as { text: string }[];
  expect(events.map((e) => e.text)).toContain('wartet');
});

test("--say and --artifact act as a staged card's agent, through the server", async () => {
  const { dir, port } = shop;
  const headers = ownerHeaders(join(dir, 'home'));
  const api = async <T,>(path: string) => (await (await fetch(`http://127.0.0.1:${port}/api/c/${shop.canvas}${path}`, { headers })).json()) as T;
  const card = async (key: string) => (await api<CanvasSnapshot>('/canvas')).items.find((i) => i.id === shop.cards[key])!;
  const says = async (key: string, ...a: string[]) => {
    const r = await run(['--say', String(port), key, ...a]);
    expect(r).toMatchObject({ exit: 0, err: '' });
    return r.out;
  };
  await says('A', 'say', 'Reading the parser first.');
  expect(await says('A', 'report', 'Writing tests')).toContain('Shown on the card.');
  expect(await says('A', 'talk', 'Done with the parser.')).toContain('Shown to the owner.');
  // words of the text that look like options are the text's, given one by one or as one
  await says('A', 'say', 'Ran', 'it', 'with', '--dry', 'first.');
  await says('A', 'say', '--force is gone.');
  const events = await api<{ kind: string; author: string; text: string }[]>(`/cards/${shop.cards.A}/events`);
  expect(events.filter((e) => e.author === 'worker').map((e) => [e.kind, e.text])).toEqual([
    ['say', 'Reading the parser first.'],
    ['report', 'Writing tests'],
    ['talk', 'Done with the parser.'],
    ['say', 'Ran it with --dry first.'],
    ['say', '--force is gone.'],
  ]);
  // the reply after the status line is the agent's latest word on the card
  expect((await card('A')).statusLine).toBe('Done with the parser.');
  expect((await run(['--say', String(port), 'A', 'shout', 'x'])).err).toContain('usage');
  // the artifact handed over again, its file rewritten in the scratch Obeya's copy, not in the stage's
  const before = (await card('H')).demo!;
  const next = join(tmp, 'index.html');
  writeFileSync(next, '<h1>Second draft</h1>');
  expect(await run(['--artifact', String(port), 'H', next, 'The', 'second', 'draft,', 'without', '--force.'])).toMatchObject({ exit: 0, err: '' });
  const after = await card('H');
  expect(after.demo).toMatchObject({ kind: 'html' });
  expect(after.demo!.handover).toBeGreaterThan(before.handover ?? 0);
  expect(after).toMatchObject({ state: 'waiting', need: 'demo' });
  expect(readFileSync(join(dir, 'artifacts/H/index.html'), 'utf8')).toBe('<h1>Second draft</h1>');
  expect(readFileSync(join(artifact, 'index.html'), 'utf8')).toBe('<h1>First draft</h1>');
  const review = (await api<{ kind: string; text: string }[]>(`/cards/${shop.cards.H}/events`)).at(-1)!;
  expect(review).toMatchObject({ kind: 'review', text: 'The second draft, without --force.' });
  // a card on the second canvas: --say reaches it there
  expect(await says('S', 'report', 'Drawing the hero')).toContain('Shown on the card.');
  const website = (await (await fetch(`http://127.0.0.1:${port}/api/c/${shop.canvasOf.S}/canvas`, { headers })).json()) as CanvasSnapshot;
  expect(website.items.find((i) => i.id === shop.cards.S)!.statusLine).toBe('Drawing the hero');
}, 10_000 * PATIENCE);

test("a scratch Obeya's agents put their demos into its scratch dir, not the machine's demo directory, unless the stage names one", async () => {
  /** The demo directory and voice the scratch Obeya on `port` works with, as its workers are told. */
  const demos = async (s: Pick<Staged, 'port' | 'dir'>) => {
    const { settings, check } = (await (await fetch(`http://127.0.0.1:${s.port}/api/demo-settings`, { headers: ownerHeaders(join(s.dir, 'home')) })).json()) as { settings: { voice: string }; check: { directory: string } };
    return { voice: settings.voice, directory: check.directory };
  };
  // the default settings, or the machine's voice: either way a directory that goes with the scratch dir
  expect(await demos(shop)).toEqual({ voice: 'kokoro', directory: join(shop.dir, 'demos') });
  expect(await demos(idle)).toEqual({ voice: 'none', directory: join(idle.dir, 'demos') });
  // a stage that asks for another directory gets it
  const own = join(tmp, 'own-demos');
  const named = await staged('named', { voice: { directory: own }, cards: [{ key: 'A', title: 'Export' }] });
  try {
    expect(await demos(named)).toEqual({ voice: 'none', directory: own });
  } finally {
    await run(['--stop', String(named.port), '--force']);
  }
  expect(existsSync(machineDemos)).toBe(false);
}, 60_000 * PATIENCE);

test('--act presses a card\'s buttons, --wait waits for its agent, --restart brings the server back on its port', async () => {
  const dir = join(tmp, 'act');
  const placeholder = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
  const free = placeholder.port!;
  await placeholder.stop(true);
  const port = String(free);
  const act = (...a: string[]) => run([...a, '--dir', dir]);
  try {
    // the Coordinator on Claude, whose usage limit is reached: nothing of it runs (it estimates a started card's files)
    const own = await staged('act', { port: free, dir, agents: { coordinator: { harness: 'claude' } }, cards: [{ key: 'A', title: 'Export' }] }, { OBEYA_FAKE_LIMIT: 'claude' });
    const up = Date.now();
    expect(own).toMatchObject({ port: free, dir });
    // nobody has started it
    const early = await act('--wait', port, 'A', '--timeout', '0.1');
    expect(early).toMatchObject({ exit: 2, out: expect.stringContaining('timeout: 0.1 s passed, and the card is planned') });
    expect(await act('--act', port, 'A', 'fly')).toMatchObject({ exit: 1, err: expect.stringContaining('unknown action') });
    const started = await act('--act', port, 'A', 'start');
    expect(started).toMatchObject({ exit: 0, err: '', out: expect.stringMatching(/^card A: (working|planned, in the queue)/) });
    // the wait began before the agent asks; the card by its id
    const asks = act('--wait', port, own.cards.A!, '--timeout', '60');
    const said = async (...a: string[]) => expect(await act('--say', port, 'A', ...a)).toMatchObject({ exit: 0, err: '' });
    await said('say', 'Reading the exporter.');
    await said('question', 'CSV or JSON?');
    expect(await asks).toEqual({ exit: 0, err: '', out: 'question: CSV or JSON?' });
    // the answer sets it to work again, so the question is no longer what it waits with
    expect(await act('--act', port, 'A', 'answer', 'Both,', '--please.')).toMatchObject({ exit: 0, out: expect.stringContaining('card A: working') });
    const events = (await (await fetch(`http://127.0.0.1:${port}/api/c/${own.canvas}/cards/${own.cards.A}/events`, { headers: ownerHeaders(join(dir, 'home')) })).json()) as { kind: string; text: string }[];
    expect(events.find((e) => e.kind === 'answer')!.text).toBe('Both, --please.');
    expect((await act('--wait', port, 'A', '--timeout', '0.1')).exit).toBe(2);
    // a wait goes on through a restart
    const handsOver = act('--wait', port, 'A', '--timeout', '60');
    // another checkout's is restarted only with --force, and stays that one's
    const elsewhere = join(tmp, 'elsewhere');
    writeFileSync(join(dir, 'staged.json'), JSON.stringify({ ...own, checkout: elsewhere }));
    expect(await act('--restart', port)).toMatchObject({ exit: 1, err: expect.stringContaining(`port ${port} is the scratch Obeya of ${elsewhere}`) });
    expect(runs(own.pid, up)).toBe(true);
    const restarted = await act('--restart', port, '--force');
    expect(restarted).toMatchObject({ exit: 0, err: expect.stringMatching(slowNotice) });
    const upAgain = Date.now();
    const again = JSON.parse(restarted.out) as Staged;
    expect(again).toMatchObject({ port: own.port, cards: own.cards, checkout: elsewhere });
    expect(runs(own.pid, up)).toBe(false);
    expect((await fetch(again.url, { redirect: 'manual' })).status).toBe(200);
    expect(JSON.parse(readFileSync(join(dir, 'staged.json'), 'utf8'))).toEqual(again);
    const page = join(tmp, 'index.html');
    writeFileSync(page, '<h1>Export</h1>');
    expect(await act('--artifact', port, 'A', page, 'It exports both.')).toMatchObject({ exit: 0, err: '' });
    expect(await handsOver).toEqual({ exit: 0, err: '', out: 'handover: It exports both.' });
    expect(await act('--stop', port, '--force')).toEqual({ exit: 0, err: '', out: '' });
    expect(runs(again.pid, upAgain)).toBe(false);
  } finally {
    await act('--stop', port, '--force');
  }
  expect(await act('--restart', port)).toMatchObject({ exit: 1, err: expect.stringContaining('no scratch Obeya') });
}, 60_000 * PATIENCE);

test('staging afresh from the same file replaces the scratch Obeya and takes its port; one nothing uses ends by itself, and --login says so', async () => {
  const before = Date.now();
  const again = await staged('idle', other, { OBEYA_SCRATCH_IDLE: '2' });
  const up = Date.now();
  expect(again.port).toBe(idle.port);
  expect(runs(idle.pid, before)).toBe(false);
  await until(() => !runs(again.pid, up), 15_000 * PATIENCE);
  const login = await run(['--login', String(again.port)]);
  expect(login.exit).toBe(1);
  expect(login.err).toMatch(/it ended by itself \(nothing used it for \d+ seconds\); stage it afresh/);
}, 30_000 * PATIENCE);

test('a staging that fails after starting the server stops it and leaves its folder free to remove', async () => {
  const dir = join(tmp, 'broken');
  const file = join(tmp, 'broken.json');
  writeFileSync(file, JSON.stringify({ dir, cards: [{ key: 'A', title: 'Broken', from: 'missing' }] }));
  const r = await run([file]);
  expect(r.exit).toBe(1);
  expect(r.err).toContain('"from" names missing');
  expect(serverIn(dir)).toBeUndefined();
  await removeDir(dir);
}, 30_000 * PATIENCE);

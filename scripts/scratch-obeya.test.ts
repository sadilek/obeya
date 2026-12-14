import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { spawn } from 'node:child_process';
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanvasSnapshot } from '../src/core/types';
import { ownerHeaders } from '../src/server/owner';
import { alive, PATIENCE, removeDir, until } from '../src/server/testing';
import { worked } from '../src/ui/cardState';
import { ROOT, scratchBase, scratchDir } from './common';

const script = join(import.meta.dir, 'scratch-obeya.ts');
const tmp = mkdtempSync(join(tmpdir(), 'obeya-stage-'));
const free = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch: () => new Response() });
const port = free.port!;
free.stop(true);
const dir = join(tmp, 'scratch');

afterAll(() => {
  Bun.spawnSync([process.execPath, script, '--stop', String(port), '--dir', dir]);
  rmSync(tmp, { recursive: true, force: true });
});

const artifact = join(tmp, 'artifact');

test('scratch dirs and port claims go under /tmp on macOS and Linux, under the system temp folder on Windows', () => {
  expect(scratchBase('darwin', '/var/folders/xy/T')).toBe('/tmp');
  expect(scratchBase('linux', '/tmp')).toBe('/tmp');
  expect(scratchBase('win32', 'C:\\Users\\dev\\AppData\\Local\\Temp')).toBe('C:\\Users\\dev\\AppData\\Local\\Temp');
});

test('stages a scratch Obeya with its cards in the states the stage file gives', async () => {
  const stage = join(tmp, 'stage.json');
  mkdirSync(artifact);
  writeFileSync(join(artifact, 'index.html'), '<h1>First draft</h1>');
  writeFileSync(
    stage,
    JSON.stringify({
      port,
      dir,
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
  );
  const r = Bun.spawnSync([process.execPath, script, stage]);
  expect(r.stderr.toString()).toBe('');
  const staged = JSON.parse(r.stdout.toString()) as { url: string; canvas: string; cards: Record<string, string> };
  // a link that signs a browser in and opens the canvas
  expect(staged.url).toStartWith(`http://127.0.0.1:${port}/login?token=`);
  const signed = await fetch(staged.url, { redirect: 'manual' });
  expect(await signed.text()).toContain('"/c/repo"');
  // again, in another browser
  expect((await fetch(staged.url, { redirect: 'manual' })).status).toBe(200);
  // the same from --login
  expect(Bun.spawnSync([process.execPath, script, '--login', String(port), '--dir', dir]).stdout.toString().trim()).toBe(staged.url);
  // the API with the owner's key of its home
  const headers = ownerHeaders(join(dir, 'home'));
  const { items } = (await (await fetch(`http://127.0.0.1:${port}/api/c/${staged.canvas}/canvas`, { headers })).json()) as CanvasSnapshot;
  const card = (key: string) => items.find((i) => i.id === staged.cards[key])!;
  expect(card('P')).toMatchObject({ kind: 'project', x: 520, y: 10 });
  expect(card('W1')).toMatchObject({ label: 'W1', state: 'working', statusLine: 'Liest ein' });
  expect(card('A')).toMatchObject({ title: 'Einlesen', state: 'working', statusLine: 'Tests laufen' });
  expect(card('B').queue).toMatchObject({ behind: [staged.cards.A], reason: 'Beide ändern src/config.ts.' });
  expect(card('C')).toMatchObject({ state: 'waiting', need: 'question', question: { text: 'Lang oder kurz?', options: ['Lang', 'Kurz'] } });
  // cards at work or waiting have the branch their start gave them: only then does the card show the
  // conversation with the question and the field to answer it, on the canvas and on the phone
  expect(card('C').branch).toBe(`obeya/frage-${staged.cards.C!.slice(0, 6)}`);
  expect(card('W1').branch).toStartWith('obeya/konfiguration-');
  for (const key of ['A', 'C', 'H', 'W1']) expect(worked(card(key))).toBe(true);
  expect(card('B').branch).toBeUndefined();
  expect(card('D').from).toBe(staged.cards.C!);
  // a card the stage puts on another canvas is there, and staged.json says so
  const { canvasOf } = staged as unknown as { canvasOf: Record<string, string> };
  expect(canvasOf.S).not.toBe(staged.canvas);
  expect(canvasOf.A).toBe(staged.canvas);
  expect(items.some((i) => i.id === staged.cards.S)).toBe(false);
  const website = (await (await fetch(`http://127.0.0.1:${port}/api/c/${canvasOf.S}/canvas`, { headers })).json()) as CanvasSnapshot;
  expect(website.items.find((i) => i.id === staged.cards.S)).toMatchObject({ title: 'Startseite', state: 'working' });
  const db = new Database(join(dir, 'home/obeya.db'), { readonly: true });
  // a card on another canvas with a workspace works in a worktree of that canvas's repository, registered under it
  const space = db.query<{ path: string; canvas_id: string; repo: string | null }, [string]>('SELECT path, canvas_id, repo FROM workspaces WHERE card_id = ?').get(staged.cards.T!)!;
  expect(space).toMatchObject({ canvas_id: canvasOf.T, repo: null });
  expect(canvasOf.T).toBe(canvasOf.S!);
  expect(website.items.find((i) => i.id === staged.cards.T)!.workspace).toBe(space.path);
  const common = Bun.spawnSync(['git', 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: space.path }).stdout.toString().trim();
  expect(realpathSync(common)).toBe(realpathSync(join(dir, 'repo-2', '.git')));
  const created = db.query<{ created_at: string }, [string]>('SELECT created_at FROM cards WHERE id = ?').get(staged.cards.A!)!.created_at;
  db.close();
  expect(Date.now() - Date.parse(created)).toBeGreaterThan(7000_000);
  const events = (await (await fetch(`http://127.0.0.1:${port}/api/c/${staged.canvas}/cards/${staged.cards.B}/events`, { headers })).json()) as { text: string }[];
  expect(events.map((e) => e.text)).toContain('wartet');
}, 20_000);

test("--say and --artifact act as a staged card's agent, through the server", async () => {
  const staged = JSON.parse(readFileSync(join(dir, 'staged.json'), 'utf8')) as { canvas: string; cards: Record<string, string> };
  const headers = ownerHeaders(join(dir, 'home'));
  const api = async <T,>(path: string) => (await (await fetch(`http://127.0.0.1:${port}/api/c/${staged.canvas}${path}`, { headers })).json()) as T;
  const card = async (key: string) => (await api<CanvasSnapshot>('/canvas')).items.find((i) => i.id === staged.cards[key])!;
  const run = (...a: string[]) => Bun.spawnSync([process.execPath, script, ...a, '--dir', dir]);
  const say = run('--say', String(port), 'A', 'say', 'Reading the parser first.');
  expect(say.stderr.toString()).toBe('');
  expect(run('--say', String(port), 'A', 'report', 'Writing tests').stdout.toString()).toContain('Shown on the card.');
  expect(run('--say', String(port), 'A', 'talk', 'Done with the parser.').stdout.toString()).toContain('Shown to the owner.');
  // words of the text that look like options are the text's, given one by one or as one
  expect(run('--say', String(port), 'A', 'say', 'Ran', 'it', 'with', '--dry', 'first.').stderr.toString()).toBe('');
  expect(run('--say', String(port), 'A', 'say', '--force is gone.').stderr.toString()).toBe('');
  const events = await api<{ kind: string; author: string; text: string }[]>(`/cards/${staged.cards.A}/events`);
  expect(events.filter((e) => e.author === 'worker').map((e) => [e.kind, e.text])).toEqual([
    ['say', 'Reading the parser first.'],
    ['report', 'Writing tests'],
    ['talk', 'Done with the parser.'],
    ['say', 'Ran it with --dry first.'],
    ['say', '--force is gone.'],
  ]);
  // the reply after the status line is the agent's latest word on the card
  expect((await card('A')).statusLine).toBe('Done with the parser.');
  expect(run('--say', String(port), 'A', 'shout', 'x').stderr.toString()).toContain('usage');
  // the artifact handed over again, its file rewritten in the scratch Obeya's copy, not in the stage's
  const before = (await card('H')).demo!;
  const next = join(tmp, 'index.html');
  writeFileSync(next, '<h1>Second draft</h1>');
  const handed = run('--artifact', String(port), 'H', next, 'The', 'second', 'draft,', 'without', '--force.');
  expect(handed.stderr.toString()).toBe('');
  const after = await card('H');
  expect(after.demo).toMatchObject({ kind: 'html' });
  expect(after.demo!.handover).toBeGreaterThan(before.handover ?? 0);
  expect(after).toMatchObject({ state: 'waiting', need: 'demo' });
  expect(readFileSync(join(dir, 'artifacts/H/index.html'), 'utf8')).toBe('<h1>Second draft</h1>');
  expect(readFileSync(join(artifact, 'index.html'), 'utf8')).toBe('<h1>First draft</h1>');
  const review = (await api<{ kind: string; text: string }[]>(`/cards/${staged.cards.H}/events`)).at(-1)!;
  expect(review).toMatchObject({ kind: 'review', text: 'The second draft, without --force.' });
  // a card on the second canvas: --say reaches it there
  const other = run('--say', String(port), 'S', 'report', 'Drawing the hero');
  expect(other.stderr.toString()).toBe('');
  expect(other.stdout.toString()).toContain('Shown on the card.');
  const on = (JSON.parse(readFileSync(join(dir, 'staged.json'), 'utf8')) as { canvasOf: Record<string, string> }).canvasOf.S;
  const website = (await (await fetch(`http://127.0.0.1:${port}/api/c/${on}/canvas`, { headers })).json()) as CanvasSnapshot;
  expect(website.items.find((i) => i.id === staged.cards.S)!.statusLine).toBe('Drawing the hero');
}, 20_000);

test('without a port, stagings at the same time each pick a free one, and staging afresh takes the same again', async () => {
  const stages = ['one', 'two'].map((n) => {
    const f = join(tmp, `${n}.json`);
    writeFileSync(f, JSON.stringify({ cards: [{ key: 'A', title: n }] }));
    return f;
  });
  const stageAt = async (f: string) => {
    // with the run's temp directory (`test-setup.ts`), which a process started without `env` lacks on Windows
    const p = Bun.spawn([process.execPath, script, f], { stdout: 'pipe', stderr: 'pipe', env: process.env });
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    expect(err).toBe('');
    return JSON.parse(out) as { url: string; port: number; dir: string; pid: number };
  };
  const [one, two] = await Promise.all(stages.map(stageAt));
  try {
    expect(one!.port).not.toBe(two!.port);
    for (const s of [one!, two!]) {
      expect(s.port).not.toBe(4417);
      expect(s.dir).toBe(join(scratchBase(), `obeya-scratch-${s.port}`));
      expect((await fetch(s.url, { redirect: 'manual' })).status).toBe(200);
    }
    const again = await stageAt(stages[0]!);
    expect(again.port).toBe(one!.port);
    expect(again.pid).not.toBe(one!.pid);
    expect(() => process.kill(one!.pid, 0)).toThrow();
  } finally {
    for (const s of [one!, two!]) Bun.spawnSync([process.execPath, script, '--stop', String(s.port)], { env: process.env });
    for (const s of [one!, two!]) await removeDir(s.dir);
  }
}, 30_000 * PATIENCE);

test('--act presses a card\'s buttons, --wait waits for its agent, --restart brings the server back on its port', async () => {
  const stage = join(tmp, 'act.json');
  const actDir = join(tmp, 'act');
  // the Coordinator on Claude, whose usage limit is reached: nothing of it runs (it estimates a started card's files)
  writeFileSync(stage, JSON.stringify({ dir: actDir, agents: { coordinator: { harness: 'claude' } }, cards: [{ key: 'A', title: 'Export' }] }));
  const run = async (...a: string[]) => {
    const p = Bun.spawn([process.execPath, script, ...a, '--dir', actDir], { stdout: 'pipe', stderr: 'pipe', env: { ...process.env, OBEYA_FAKE_LIMIT: 'claude' } });
    const [out, err, exit] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out: out.trim(), err: err.trim(), exit };
  };
  const staging = await run(stage);
  expect(staging.err).toBe('');
  const staged = JSON.parse(staging.out) as { port: number; pid: number; canvas: string; cards: { A: string } };
  const port = String(staged.port);
  try {
    // nobody has started it
    const early = await run('--wait', port, 'A', '--timeout', '0.5');
    expect(early).toMatchObject({ exit: 2, out: expect.stringContaining('timeout: 0.5 s passed, and the card is planned') });
    expect(await run('--act', port, 'A', 'fly')).toMatchObject({ exit: 1, err: expect.stringContaining('unknown action') });
    const started = await run('--act', port, 'A', 'start');
    expect(started).toMatchObject({ exit: 0, err: '', out: expect.stringMatching(/^card A: (working|planned, in the queue)/) });
    // the wait began before the agent asks; the card by its id
    const asks = run('--wait', port, staged.cards.A, '--timeout', '60');
    const said = async (...a: string[]) => expect(await run('--say', port, 'A', ...a)).toMatchObject({ exit: 0, err: '' });
    await said('say', 'Reading the exporter.');
    await said('question', 'CSV or JSON?');
    expect(await asks).toEqual({ exit: 0, err: '', out: 'question: CSV or JSON?' });
    // the answer sets it to work again, so the question is no longer what it waits with
    expect(await run('--act', port, 'A', 'answer', 'Both,', '--please.')).toMatchObject({ exit: 0, out: expect.stringContaining('card A: working') });
    const events = (await (await fetch(`http://127.0.0.1:${port}/api/c/${staged.canvas}/cards/${staged.cards.A}/events`, { headers: ownerHeaders(join(actDir, 'home')) })).json()) as { kind: string; text: string }[];
    expect(events.find((e) => e.kind === 'answer')!.text).toBe('Both, --please.');
    expect((await run('--wait', port, 'A', '--timeout', '0.5')).exit).toBe(2);
    // a wait goes on through a restart
    const handsOver = run('--wait', port, 'A', '--timeout', '60');
    const restarted = await run('--restart', port);
    expect(restarted).toMatchObject({ exit: 0, err: '' });
    const again = JSON.parse(restarted.out) as { url: string; port: number; pid: number; cards: object };
    expect(again).toMatchObject({ port: staged.port, cards: staged.cards });
    expect(again.pid).not.toBe(staged.pid);
    expect(alive(staged.pid)).toBe(false);
    expect((await fetch(again.url, { redirect: 'manual' })).status).toBe(200);
    expect(JSON.parse(readFileSync(join(actDir, 'staged.json'), 'utf8'))).toEqual(again);
    const page = join(tmp, 'index.html');
    writeFileSync(page, '<h1>Export</h1>');
    expect(await run('--artifact', port, 'A', page, 'It exports both.')).toMatchObject({ exit: 0, err: '' });
    expect(await handsOver).toEqual({ exit: 0, err: '', out: 'handover: It exports both.' });
  } finally {
    await run('--stop', port);
  }
  expect(await run('--restart', port)).toMatchObject({ exit: 1, err: expect.stringContaining('no scratch Obeya') });
}, 60_000 * PATIENCE);

test('--stop ends the server it staged, but not another process that has its number by now', async () => {
  const staged = JSON.parse(readFileSync(join(dir, 'staged.json'), 'utf8')) as { pid: number };
  const stopped = Bun.spawnSync([process.execPath, script, '--stop', String(port), '--dir', dir]);
  expect(stopped.stderr.toString()).toBe('');
  expect(stopped.exitCode).toBe(0);
  expect(() => process.kill(staged.pid, 0)).toThrow();
  // a server.pid from before a reboot, its number now another program's that leads a process group of its own
  const stale = join(tmp, 'stale');
  mkdirSync(stale);
  const hourAgo = new Date(Date.now() - 3600_000);
  const other = spawn('sleep', ['60'], { detached: true, stdio: 'ignore' });
  try {
    writeFileSync(join(stale, 'server.pid'), String(other.pid));
    utimesSync(join(stale, 'server.pid'), hourAgo, hourAgo);
    const r = Bun.spawnSync([process.execPath, script, '--stop', '4999', '--dir', stale]);
    expect(r.stderr.toString()).toBe('');
    expect(r.exitCode).toBe(0);
    expect(() => process.kill(other.pid!, 0)).not.toThrow();
  } finally {
    other.kill('SIGKILL');
  }
}, 20_000);

test('a scratch Obeya nothing uses ends by itself, and --login says so', async () => {
  const stage = join(tmp, 'idle.json');
  const idleDir = join(tmp, 'idle');
  writeFileSync(stage, JSON.stringify({ dir: idleDir, cards: [{ key: 'A', title: 'Export' }] }));
  const r = Bun.spawnSync([process.execPath, script, stage], { env: { ...process.env, OBEYA_SCRATCH_IDLE: '2' } });
  expect(r.stderr.toString()).toBe('');
  const staged = JSON.parse(r.stdout.toString()) as { port: number; pid: number; endsItself: boolean };
  expect(staged.endsItself).toBe(true);
  try {
    await until(() => !alive(staged.pid), 15_000 * PATIENCE);
    const login = Bun.spawnSync([process.execPath, script, '--login', String(staged.port), '--dir', idleDir]);
    expect(login.exitCode).toBe(1);
    expect(login.stderr.toString()).toMatch(/it ended by itself \(nothing used it for \d+ seconds\); stage it afresh/);
  } finally {
    Bun.spawnSync([process.execPath, script, '--stop', String(staged.port), '--dir', idleDir]);
  }
}, 30_000 * PATIENCE);

test.skipIf(process.platform === 'win32')('--sweep stops a scratch Obeya of older code once the folder it ran from is gone, and leaves a young one whose folder is there', async () => {
  // servers as such code runs them: `bun src/server/main.ts` on a scratch dir, without OBEYA_SCRATCH
  const server = (name: string) => {
    const from = join(tmp, name);
    mkdirSync(join(from, 'src/server'), { recursive: true });
    writeFileSync(join(from, 'src/server/main.ts'), 'setInterval(() => {}, 1000);');
    return { from, p: spawn(process.execPath, ['src/server/main.ts', '--config', '/tmp/obeya-scratch-49998/canvases.json'], { cwd: from, stdio: 'ignore' }) };
  };
  const gone = server('gone-workspace');
  const kept = server('kept-workspace');
  try {
    await Bun.sleep(300);
    rmSync(gone.from, { recursive: true, force: true });
    const r = Bun.spawnSync([process.execPath, script, '--sweep']);
    expect(r.stderr.toString()).toBe('');
    const ended = await Promise.race([new Promise((done) => (gone.p.exitCode !== null || gone.p.signalCode ? done(true) : gone.p.once('exit', () => done(true)))), Bun.sleep(3000).then(() => false)]);
    expect(ended).toBe(true);
    expect(() => process.kill(kept.p.pid!, 0)).not.toThrow();
  } finally {
    gone.p.kill('SIGKILL');
    kept.p.kill('SIGKILL');
  }
}, 30_000 * PATIENCE);

test('--list shows running scratch Obeyas with mine per worktree, skips stale dirs, and --stop/--restart refuse foreign worktrees unless --force', async () => {
  const git = (cwd: string, ...a: string[]) => {
    const r = Bun.spawnSync(['git', ...a], { cwd });
    expect(r.exitCode).toBe(0);
  };
  // two real git worktrees running this checkout's scratch-obeya script
  const wtA = join(tmp, 'wt-a');
  const wtB = join(tmp, 'wt-b');
  mkdirSync(wtA, { recursive: true });
  git(wtA, 'init', '-q', '-b', 'main');
  writeFileSync(join(wtA, 'README.md'), '# A\n');
  git(wtA, 'add', '-A');
  git(wtA, '-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-qm', 'init');
  git(wtA, 'worktree', 'add', '-q', '-b', 'other', wtB);
  for (const wt of [wtA, wtB]) {
    cpSync(join(ROOT, 'scripts'), join(wt, 'scripts'), { recursive: true });
    symlinkSync(join(ROOT, 'src'), join(wt, 'src'), 'junction');
    symlinkSync(join(ROOT, 'plugin'), join(wt, 'plugin'), 'junction');
    symlinkSync(join(ROOT, 'node_modules'), join(wt, 'node_modules'), 'junction');
    copyFileSync(join(ROOT, 'package.json'), join(wt, 'package.json'));
    copyFileSync(join(ROOT, 'tsconfig.json'), join(wt, 'tsconfig.json'));
  }
  const realA = realpathSync(wtA);
  const realB = realpathSync(wtB);
  const runIn = (wt: string, ...a: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(wt, 'scripts', 'scratch-obeya.ts'), ...a], { cwd: wt, env: process.env });
    return { exit: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString().trim() };
  };
  type Listed = { port: number; pid: number; stage: string; checkout: string; mine: boolean; from: { stage: string; code?: string }; url: string };
  const listIn = (wt: string, ...a: string[]) => {
    const r = runIn(wt, '--list', ...a);
    expect(r.exit).toBe(0);
    expect(r.err).toBe('');
    return r.out ? r.out.split('\n').map((l) => JSON.parse(l) as Listed) : [];
  };

  // stage files (same stage file tested too: staging from B must not stop A's instance)
  const stageA = join(tmp, 'stage-a.json');
  const stageB = join(tmp, 'stage-b.json');
  writeFileSync(stageA, JSON.stringify({ cards: [{ key: 'A', title: 'Worktree A' }] }));
  writeFileSync(stageB, JSON.stringify({ cards: [{ key: 'B', title: 'Worktree B' }] }));

  // stale leftover dirs in scratchBase: dead pid + corrupt staged.json
  const deadPort = 49980 + (process.pid % 15);
  const corruptPort = deadPort + 1;
  const deadDir = scratchDir(deadPort);
  const corruptDir = scratchDir(corruptPort);
  mkdirSync(deadDir, { recursive: true });
  writeFileSync(join(deadDir, 'server.pid'), '99999999');
  writeFileSync(join(deadDir, 'staged.json'), JSON.stringify({ port: deadPort, pid: 99999999, url: `http://127.0.0.1:${deadPort}`, dir: deadDir, checkout: realA, from: { stage: stageA }, endsItself: true, cards: {} }));
  mkdirSync(corruptDir, { recursive: true });
  writeFileSync(join(corruptDir, 'staged.json'), '{not json');

  let a: { port: number; pid: number; dir: string; url: string; checkout: string; from: { stage: string } } | undefined;
  let b: { port: number; pid: number; dir: string; url: string; checkout: string; from: { stage: string } } | undefined;
  let bShared: { port: number; pid: number; dir: string; url: string; checkout: string; from: { stage: string } } | undefined;
  try {
    const resA = runIn(wtA, stageA);
    expect(resA.exit).toBe(0);
    expect(resA.err).toBe('');
    a = JSON.parse(resA.out);

    const resB = runIn(wtB, stageB);
    expect(resB.exit).toBe(0);
    expect(resB.err).toBe('');
    b = JSON.parse(resB.out);

    // staging the same stage file from another worktree picks a fresh port instead of stopping A
    const resBShared = runIn(wtB, stageA);
    expect(resBShared.exit).toBe(0);
    expect(resBShared.err).toBe('');
    bShared = JSON.parse(resBShared.out);
    expect(bShared!.port).not.toBe(a!.port);
    expect(alive(a!.pid)).toBe(true);
    expect(runIn(wtB, '--stop', String(bShared!.port)).exit).toBe(0);
    await removeDir(bShared!.dir);
    bShared = undefined;

    expect(a!.port).not.toBe(b!.port);
    expect(a!.checkout).toBe(realA);
    expect(a!.from.stage).toBe(realpathSync(stageA));
    expect(b!.checkout).toBe(realB);
    expect(b!.from.stage).toBe(realpathSync(stageB));
    expect(JSON.parse(readFileSync(join(a!.dir, 'staged.json'), 'utf8'))).toMatchObject({ checkout: realA, from: { stage: realpathSync(stageA) } });

    // --list from wtA shows both with mine set correctly, and skips dead/corrupt dirs
    const fromA = listIn(wtA);
    expect(fromA.find((e) => e.port === deadPort)).toBeUndefined();
    expect(fromA.find((e) => e.port === corruptPort)).toBeUndefined();
    expect(fromA.find((e) => e.port === a!.port)).toEqual({
      port: a!.port,
      pid: a!.pid,
      stage: realpathSync(stageA),
      checkout: realA,
      mine: true,
      from: { stage: realpathSync(stageA) },
      url: a!.url,
    });
    expect(fromA.find((e) => e.port === b!.port)).toEqual({
      port: b!.port,
      pid: b!.pid,
      stage: realpathSync(stageB),
      checkout: realB,
      mine: false,
      from: { stage: realpathSync(stageB) },
      url: b!.url,
    });
    // --list --mine from wtA returns only A
    expect(listIn(wtA, '--mine').map((e) => e.port)).toEqual([a!.port]);

    // --list from wtB shows both with mine inverted
    const fromB = listIn(wtB);
    expect(fromB.find((e) => e.port === a!.port)?.mine).toBe(false);
    expect(fromB.find((e) => e.port === b!.port)?.mine).toBe(true);
    expect(listIn(wtB, '--mine').map((e) => e.port)).toEqual([b!.port]);

    // --stop from wtA on B's port refuses and leaves B running
    const refusedStop = runIn(wtA, '--stop', String(b!.port));
    expect(refusedStop.exit).toBe(1);
    expect(refusedStop.err).toContain(`port ${b!.port} is the scratch Obeya of ${realB}`);
    expect(refusedStop.err).toContain(realpathSync(stageB));
    expect(refusedStop.err).toContain('not stopped');
    expect(alive(b!.pid)).toBe(true);

    // --restart from wtA on B's port refuses and leaves B untouched
    const refusedRestart = runIn(wtA, '--restart', String(b!.port));
    expect(refusedRestart.exit).toBe(1);
    expect(refusedRestart.err).toContain(`port ${b!.port} is the scratch Obeya of ${realB}`);
    expect(refusedRestart.err).toContain('not restarted');
    expect(alive(b!.pid)).toBe(true);

    // --stop on A's own port stops A
    const stoppedA = runIn(wtA, '--stop', String(a!.port));
    expect(stoppedA.exit).toBe(0);
    expect(stoppedA.err).toBe('');
    expect(alive(a!.pid)).toBe(false);
    expect(listIn(wtA, '--mine')).toEqual([]);

    // --restart --force from wtA restarts B and keeps B's checkout
    const forcedRestart = runIn(wtA, '--restart', String(b!.port), '--force');
    expect(forcedRestart.exit).toBe(0);
    expect(forcedRestart.err).toBe('');
    const restartedB = JSON.parse(forcedRestart.out) as { pid: number; checkout: string };
    expect(restartedB.pid).not.toBe(b!.pid);
    expect(restartedB.checkout).toBe(realB);
    b!.pid = restartedB.pid;

    // --stop --force from wtA stops B
    const forcedStop = runIn(wtA, '--stop', String(b!.port), '--force');
    expect(forcedStop.exit).toBe(0);
    expect(forcedStop.err).toBe('');
    expect(alive(b!.pid)).toBe(false);
    expect(listIn(wtB, '--mine')).toEqual([]);
  } finally {
    if (a) runIn(wtA, '--stop', String(a.port), '--force');
    if (b) runIn(wtB, '--stop', String(b.port), '--force');
    if (bShared) runIn(wtB, '--stop', String(bShared.port), '--force');
    for (const d of [a?.dir, b?.dir, bShared?.dir, deadDir, corruptDir]) if (d) await removeDir(d);
  }
}, 60_000 * PATIENCE);

test('staging with --code still records the checkout that ran the script', async () => {
  const stage = join(tmp, 'code-stage.json');
  const codeDir = join(tmp, 'code-scratch');
  writeFileSync(stage, JSON.stringify({ dir: codeDir, cards: [{ key: 'A', title: 'From commit' }] }));
  const r = Bun.spawnSync([process.execPath, script, stage, '--code', 'HEAD'], { env: process.env });
  expect(r.exitCode).toBe(0);
  expect(r.stderr.toString()).toBe('');
  const staged = JSON.parse(r.stdout.toString()) as { port: number; pid: number; checkout: string; from: { stage: string; code?: string } };
  try {
    expect(staged.checkout).toBe(realpathSync(ROOT));
    expect(staged.from).toEqual({ stage: realpathSync(stage), code: 'HEAD' });
    const listed = Bun.spawnSync([process.execPath, script, '--list', '--dir', codeDir], { env: process.env });
    expect(listed.exitCode).toBe(0);
    const entry = JSON.parse(listed.stdout.toString().trim()) as { checkout: string; mine: boolean; from: { stage: string; code?: string } };
    expect(entry).toMatchObject({ checkout: realpathSync(ROOT), mine: true, from: { stage: realpathSync(stage), code: 'HEAD' } });
  } finally {
    Bun.spawnSync([process.execPath, script, '--stop', String(staged.port), '--dir', codeDir], { env: process.env });
  }
}, 60_000 * PATIENCE);

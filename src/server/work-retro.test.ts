import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generic } from '../adapters/generic';
import type { Board } from './board';
import { Store } from './db';
import { artifact, FakeRuntime, type FakeSession, FakeWorkspaces, removeDir, settle, tag, testBoard } from './testing';
import { WorkRetro } from './work-retro';
import { Workers } from './workers';

const SAMPLE = join(import.meta.dir, 'fixtures', 'transcript.jsonl');

let dir: string;
let main: string;
let board: Board;
let runtime: FakeRuntime;
let retro: WorkRetro;
let store: Store;
/** The transcript file of each session id; the others have none. */
let files: Record<string, string>;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-wr-'));
  main = join(dir, 'main');
  mkdirSync(main);
  store = new Store(':memory:');
  board = testBoard({ store, path: main });
  runtime = new FakeRuntime();
  files = {};
  retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: (id) => files[id] ?? null, every: 3, ramp: [] });
});
afterEach(() => removeDir(dir));

const noteSessions = () => runtime.withTool('note');
const retroSessions = () => runtime.withTool('card');

/** A card that ran in the given sessions and whose work ended. */
function ran(title: string, ...sessions: string[]) {
  const c = board.create({ title, x: 0, y: 0 });
  sessions.slice(0, -1).forEach((s) => board.log(c.id, 'state', 'obeya', `Von vorn gestartet. Der frühere Lauf (Sitzung ${s}) bleibt für die Arbeitsrückschau erhalten.`));
  if (sessions.length) board.work(c.id, { session_id: sessions.at(-1)! });
  retro.ended(c.id);
  return c;
}

/** Answers the open notes session with these notes; `settle` keeps them out of the millisecond in which a retrospective before them read its own. */
async function note(...notes: { what: string; cost?: string; fix?: string; setting?: string }[]) {
  await settle();
  const s = noteSessions().at(-1)! as FakeSession;
  for (const n of notes) s.call('note', { cost: 'a few steps', fix: 'a script', ...n });
  s.call('done', {});
  s.emit({ type: 'idle' });
  await settle();
}

describe('work retrospective', () => {
  test('a finished card’s runs become friction notes, written as a small job from the excerpt', async () => {
    files = { s1: SAMPLE };
    const a = ran('A', 's1', 's2');
    await settle();
    const s = noteSessions()[0]!;
    expect(s.spec).toMatchObject({ readOnly: true, role: 'chores', cwd: main });
    // the earlier run's transcript is read too; the later one has none
    expect(s.inbox[0]).toContain('The card: "A"');
    expect(s.inbox[0]).toContain("unknown option '--port=4500'");
    await note({ what: 'bun run dev has no --port flag' }, { what: 'the demo script failed and was rewritten' });
    expect(board.friction('home', null)).toMatchObject([
      { cardId: a.id, title: 'A', what: 'bun run dev has no --port flag', cost: 'a few steps', fix: 'a script' },
      { cardId: a.id, what: 'the demo script failed and was rewritten' },
    ]);
    expect(board.events(a.id).at(-1)).toMatchObject({ author: 'coordinator', text: 'Arbeitsrückschau, Reibung notiert:\n– bun run dev has no --port flag Kosten: a few steps Verhindert hätte es: a script\n– the demo script failed and was rewritten Kosten: a few steps Verhindert hätte es: a script' });
  });

  test("a card whose earlier run was on Codex has that thread's excerpt read too", async () => {
    files = { 'codex:01a1a634-1526-77c0-b3ba-30c136b024f5': join(import.meta.dir, 'fixtures', 'codex-thread.jsonl') };
    ran('On Codex', 'codex:01a1a634-1526-77c0-b3ba-30c136b024f5', 's2');
    await settle();
    expect(noteSessions()[0]!.inbox[0]).toContain('The script fails; I write it anew.');
  });

  test('a run without a transcript, or without anything gone wrong, gets no session; a card that never ran does not count', async () => {
    ran('Never ran');
    ran('No transcript', 's9');
    await settle();
    expect(noteSessions()).toHaveLength(0);
    expect(board.setting('work_retro_cards:home')).toBe('1');
  });

  test('every few finished cards a retrospective in the repository proposes cards and CLAUDE.md lines for friction on two cards or more', async () => {
    files = { a: SAMPLE, b: SAMPLE };
    const a = ran('A', 'a');
    await note({ what: 'wrong flag for the dev server' });
    const b = ran('B', 'b');
    await note({ what: 'wrong flag for the dev server again' });
    expect(retroSessions()).toHaveLength(0);
    ran('C', 'c');
    await settle();
    const s = retroSessions()[0]! as FakeSession;
    expect(s.spec).toMatchObject({ readOnly: true, cwd: main });
    expect(s.spec.model).toBeUndefined();
    expect(s.inbox[0]).toContain(`${tag(a)} "A":\n- wrong flag for the dev server`);
    expect(s.inbox[0]).toContain(`${tag(b)} "B":`);
    expect(board.setting('work_retro_cards:home')).toBe('0');

    expect(s.call('card', { title: 'Skript für den Dev-Server', body: 'Baue es.', basis: 'Nur A.', cards: [tag(a)] })).toContain('at least two cards');
    expect(s.call('card', { title: 'Skript `scripts/dev.ts` für den Dev-Server', body: 'Ein Skript, das den Server startet.', basis: 'Auf „A“ und „B“ falsche Flags.', cards: [tag(a), tag(b), 'K7'] })).toBe('Proposed.');
    expect(s.call('rule', { rule: 'Der Dev-Server startet mit -p <port>.', basis: 'Auf „A“ und „B“ falsche Flags.', cards: [tag(a), tag(b)] })).toBe('Proposed.');
    s.call('card', { title: 'Noch eins', body: '…', basis: '…', cards: [tag(a), tag(b)] });
    expect(s.call('card', { title: 'Zu viel', body: '…', basis: '…', cards: [tag(a), tag(b)] })).toContain('At most 3');
    s.emit({ type: 'idle' });

    const card = board.snapshot().items.find((i) => i.title === 'Skript `scripts/dev.ts` für den Dev-Server')!;
    expect(card).toMatchObject({ state: 'proposal', retro: 'Auf „A“ und „B“ falsche Flags.', repo: 'home' });
    expect(card.from).toBeUndefined();
    expect(card.body).toContain('Ein Skript, das den Server startet.');
    expect(board.events(card.id).at(-1)!.text).toContain(`Karten: „A“, „B“.`);
    expect(board.preferences('proposed')).toMatchObject([{ text: 'Der Dev-Server startet mit -p <port>.', target: 'home', review: true }]);
  });

  test('the next retrospective reads only the newer notes, and hears of proposals dismissed before', async () => {
    files = { a: SAMPLE, b: SAMPLE, c: SAMPLE };
    const a = ran('A', 'a');
    await note({ what: 'old friction' });
    retro.now('home');
    await settle();
    const first = retroSessions()[0]! as FakeSession;
    first.call('card', { title: 'Skill für Demos', body: '…', basis: 'Demos scheitern.', cards: [tag(a), tag(a)] });
    first.emit({ type: 'idle' });
    await settle();
    // a proposal needs two different cards
    expect(board.snapshot().items.filter((i) => i.retro)).toHaveLength(0);
    const p = board.proposeRetro('home', { title: 'Skill für Demos', body: '…', basis: 'Demos scheitern auf A und B.' });
    board.remove(p.id);
    const q = board.proposeRetro('home', { title: 'Skript für Starts', body: '…', basis: 'Starts dauern.' });
    board.accept(q.id);

    ran('B', 'b');
    await note({ what: 'new friction' });
    retro.now('home');
    await settle();
    const second = retroSessions()[1]!;
    expect(second.inbox[0]).toContain('new friction');
    expect(second.inbox[0]).not.toContain('old friction');
    expect(second.inbox[0]).toContain('dismissed (do not propose them again, in other words either):\n- card "Skill für Demos" (Demos scheitern auf A und B.)');
    expect(second.inbox[0]).toContain('- card "Skript für Starts" (taken)');
  });

  test('workers who each worked out how to run the app: the retrospective proposes the recipe for "How to run the app"', async () => {
    const now = { checks: ['bun test'], setup: '', softPaths: ['docs/'], run: '' };
    retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: (id) => files[id] ?? null, every: 2, ramp: [], settingsFor: () => now });
    board.showSettings(() => now);
    files = { a: SAMPLE, b: SAMPLE };
    const a = ran('Login-Seite', 'a');
    await settle();
    // the notes see what the repository's settings say, so a recipe worked out shows as friction with its value
    expect(noteSessions()[0]!.inbox[0]).toContain('- run ("How to run the app": the recipe every worker reads, in prose: how to start the app, what to do after which kind of change, where it gives its address, the login and test data for a demo): (empty)');
    await note({ what: 'searched how to start the app', fix: 'set run: bun run dev -p 4500' });
    const b = ran('Warenkorb', 'b');
    await note({ what: 'tried three ways to start the app', fix: 'set run: bun run dev -p 4500, log in as demo' });
    await settle();
    const s = retroSessions()[0]! as FakeSession;
    expect(s.inbox[0]).toContain("The repository's settings in Obeya now");
    expect(s.inbox[0]).toContain('- checks (the commands a worker runs before it hands its work over): "bun test"');
    expect(s.inbox[0]).toContain('- run ("How to run the app": the recipe every worker reads, in prose: how to start the app, what to do after which kind of change, where it gives its address, the login and test data for a demo): (empty)');

    expect(s.call('setting', { field: 'run', value: 'bun run dev -p 4500', basis: 'Nur einer.', cards: [tag(a)] })).toContain('at least two cards');
    expect(s.call('setting', { field: 'run', value: '  ', basis: '…', cards: [tag(a), tag(b)] })).toContain('value is missing');
    const recipe = 'bun run dev -p 4500\nAnmelden als demo@example.com';
    expect(s.call('setting', { field: 'run', value: recipe, basis: 'Auf „Login-Seite“ und „Warenkorb“ suchten die Agenten, wie die App startet.', cards: [tag(a), tag(b)] })).toBe('Proposed.');
    expect(s.call('setting', { field: 'run', value: 'anders', basis: '…', cards: [tag(a), tag(b)] })).toContain('you proposed a value for run already');
    expect(s.call('setting', { field: 'checks', value: 'bun test\nbun run typecheck\n', basis: '…', cards: [tag(a), tag(b)] })).toBe('Proposed.');
    s.emit({ type: 'idle' });

    expect(board.snapshot().settingProposals).toEqual([
      {
        id: expect.any(Number),
        repo: 'home',
        field: 'run',
        value: recipe,
        basis: 'Auf „Login-Seite“ und „Warenkorb“ suchten die Agenten, wie die App startet.',
        cards: [
          { id: a.id, title: 'Login-Seite' },
          { id: b.id, title: 'Warenkorb' },
        ],
        now: '',
      },
      expect.objectContaining({ field: 'checks', value: ['bun test', 'bun run typecheck'], now: ['bun test'] }),
    ]);
    // no card on the canvas: it waits with Obeya beside the rules
    expect(board.snapshot().items.filter((i) => i.state === 'proposal')).toHaveLength(0);

    // the next retrospective hears what became of them
    const [run, checks] = board.snapshot().settingProposals!;
    board.decideSetting(run!.id, 'rejected');
    board.decideSetting(checks!.id, 'repository');
    ran('Suche', 'a');
    await note({ what: 'again' });
    retro.now('home');
    await settle();
    const next = retroSessions()[1]!;
    expect(next.inbox[0]).toContain(`- setting run = ${JSON.stringify(recipe)} (Auf „Login-Seite“ und „Warenkorb“ suchten die Agenten, wie die App startet.)`);
    expect(next.inbox[0]).toContain('- setting checks = ["bun test","bun run typecheck"] (taken)');
  });

  test('notes of two cards naming the same setting bring the retrospective forward, before the count; the count starts again', async () => {
    retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: (id) => files[id] ?? null, every: 10, ramp: [] });
    files = { a: SAMPLE, b: SAMPLE };
    const a = ran('Studio', 'a');
    await note({ what: 'Studio started against an unreachable host', fix: 'run: start a fake box first', setting: 'run' }, { what: 'a flaky test', setting: 'none' });
    expect(board.friction('home', null).map((n) => n.setting)).toEqual(['run', undefined]);
    // the card's log says which setting a note concerns
    expect(board.events(a.id).at(-1)!.text).toContain('Verhindert hätte es: run: start a fake box first (Einstellung „So läuft die App“)\n– a flaky test');
    expect(retroSessions()).toHaveLength(0);
    const b = ran('Devices', 'b');
    await note({ what: 'set up a simulated box by hand', setting: 'run' });
    const s = retroSessions()[0]!;
    expect(s).toBeDefined();
    expect(s.inbox[0]).toContain(`${tag(a)} "Studio":\n- Studio started against an unreachable host Cost: a few steps What would have prevented it: run: start a fake box first (setting run)`);
    expect(s.inbox[0]).toContain(`${tag(b)} "Devices":`);
    expect([board.setting('work_retro_cards:home'), board.setting('work_retro_runs:home')]).toEqual(['0', '1']);
  });

  test('cards that ended while the notes before them were made count after a retrospective brought forward', async () => {
    retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: (id) => files[id] ?? null, every: 10, ramp: [] });
    files = { a: SAMPLE, b: SAMPLE, c: SAMPLE, d: SAMPLE };
    for (const [title, s] of [['A', 'a'], ['B', 'b'], ['C', 'c'], ['D', 'd']]) ran(title!, s!);
    await note({ what: 'started the app the wrong way', setting: 'run' });
    await note({ what: 'again', setting: 'run' });
    const s = retroSessions()[0]! as FakeSession;
    s.call('done', {});
    s.emit({ type: 'idle' });
    await note();
    await note();
    await retro.idle();
    expect(board.setting('work_retro_cards:home')).toBe('2');
  });

  test('notes naming different settings, or one card naming a setting twice, keep to the count', async () => {
    retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: (id) => files[id] ?? null, every: 10, ramp: [] });
    files = { a: SAMPLE, b: SAMPLE };
    ran('A', 'a');
    await note({ what: 'started the app the wrong way', setting: 'run' }, { what: 'and again', setting: 'run' });
    ran('B', 'b');
    await note({ what: 'did not know which checks to run', setting: 'checks' });
    expect(retroSessions()).toHaveLength(0);
    expect(board.setting('work_retro_cards:home')).toBe('2');
  });

  test('a value that waits for the owner is replaced by a new whole value built on the owner’s edit, resting on the cards of both rounds', async () => {
    const now = { checks: [], setup: '', softPaths: [], run: '' };
    retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: (id) => files[id] ?? null, every: 10, ramp: [], settingsFor: () => now });
    board.showSettings(() => now);
    files = { a: SAMPLE, b: SAMPLE, c: SAMPLE };
    const a = ran('Login', 'a');
    await note({ what: 'searched how to start the app', setting: 'run' });
    const b = ran('Cart', 'b');
    await note({ what: 'searched again', setting: 'run' });
    const first = retroSessions()[0]! as FakeSession;
    expect(first.call('setting', { field: 'run', value: 'bun run dev', basis: 'Login and Cart searched how to start the app.', cards: [tag(a), tag(b)] })).toBe('Proposed.');
    first.emit({ type: 'idle' });
    await settle();
    const waiting = board.snapshot().settingProposals![0]!;
    // the owner edits it in the sheet; the retrospective sees the edit, the snapshot does not carry it
    board.draftSetting(waiting.id, 'bun run dev -p 4500');
    expect(board.snapshot().settingProposals![0]).not.toHaveProperty('draft');

    const c = ran('Search', 'c');
    await note({ what: 'the app needs a fake box to talk to', fix: 'start dev/fake_box.py first', setting: 'run' });
    retro.now('home');
    await settle();
    const second = retroSessions()[1]! as FakeSession;
    expect(second.inbox[0]).toContain(
      'Setting values waiting for the owner (a new value for one of these settings replaces the waiting one: build on it, keep what the owner edited in it):\n- setting run = "bun run dev -p 4500" (as the owner has edited it in the sheet). Basis: Login and Cart searched how to start the app. Cards: "Login", "Cart"',
    );
    expect(second.inbox[0]).not.toContain('Proposed before and waiting or taken');
    expect(second.call('setting', { field: 'run', value: 'bun run dev -p 4500', basis: '…', cards: [tag(c)] })).toContain('waits already');
    // an edit while the retrospective runs is not lost: it has to build on that one
    board.draftSetting(waiting.id, 'bun run dev -p 4600');
    expect(second.call('setting', { field: 'run', value: 'python dev/fake_box.py &\nbun run dev -p 4500', basis: '…', cards: [tag(c)] })).toBe(
      'Not recorded: the owner has edited the waiting value for run meanwhile; it is now "bun run dev -p 4600". Build on that and propose again.',
    );
    board.draftSetting(waiting.id, 'bun run dev -p 4500');
    // nor while the owner is taking it
    board.takingSettings.add(waiting.id);
    expect(second.call('setting', { field: 'run', value: 'python dev/fake_box.py &\nbun run dev -p 4500', basis: '…', cards: [tag(c)] })).toContain('has just decided');
    board.takingSettings.delete(waiting.id);
    const recipe = 'python dev/fake_box.py &\nbun run dev -p 4500';
    expect(second.call('setting', { field: 'run', value: recipe, basis: 'Login, Cart and Search each worked out how to start the app.', cards: [tag(c)] })).toBe('Proposed.');
    second.emit({ type: 'idle' });

    const proposals = board.snapshot().settingProposals!;
    expect(proposals).toEqual([
      {
        id: expect.any(Number),
        repo: 'home',
        field: 'run',
        value: recipe,
        basis: 'Login, Cart and Search each worked out how to start the app.',
        cards: [
          { id: a.id, title: 'Login' },
          { id: b.id, title: 'Cart' },
          { id: c.id, title: 'Search' },
        ],
        now: '',
      },
    ]);
    // under a new id, so the sheet shows it as new, without the old one's edit
    expect(proposals[0]!.id).not.toBe(waiting.id);
    expect(board.settingProposals().map((p) => [p.id, p.draft])).toEqual([[proposals[0]!.id, null]]);
  });

  test('a new repository’s first retrospectives come after its first finished card, 2 more and 4 more, then at the usual beat', async () => {
    retro = new WorkRetro({ board, runtime, pathFor: () => main, transcript: () => null, every: 3 });
    const runs: number[] = [];
    for (let i = 1; i <= 13; i++) {
      ran(`Karte ${i}`, `s${i}`);
      await retro.idle();
      if (board.setting('work_retro_runs:home') !== String(runs.length)) runs.push(i);
    }
    expect(runs).toEqual([1, 3, 7, 10, 13]);
    // the owner's own retrospective counts as one, and the count starts again
    retro.now('home');
    await retro.idle();
    expect([board.setting('work_retro_runs:home'), board.setting('work_retro_cards:home')]).toEqual(['6', '0']);
  });

  test('asked for with nothing noted, the owner hears so', async () => {
    const notices: string[] = [];
    board.onNotice((n) => notices.push(n.text));
    board.setSetting('work_retro_cards:home', '2');
    retro.now('home');
    await retro.idle();
    expect(retroSessions()).toHaveLength(0);
    expect(notices).toEqual(['Arbeitsrückschau für Home: Seit der letzten gibt es keine Reibung zu lesen.']);
    expect(board.setting('work_retro_cards:home')).toBe('0');
  });

  test('a card started again from scratch keeps its earlier run, and its work ending reads both', async () => {
    files = { s1: SAMPLE, s2: SAMPLE };
    const workspaces = new FakeWorkspaces(store, { dir: join(dir, 'ws'), mode: 'worktrees' });
    const workers = new Workers({ board, runtime, workspaces, adapter: { ...generic, land: 'main', workspaces: 'worktrees' }, onWorkEnded: (id, ws) => retro.ended(id, ws) });
    try {
      const c = board.create({ title: 'Neu gestartet', x: 0, y: 0 });
      await workers.start(c.id);
      runtime.last.emit({ type: 'session', id: 's1' });
      await workers.stop(c.id);
      await workers.start(c.id);
      expect(board.events(c.id).some((e) => e.text.includes('(Sitzung s1) bleibt für die Arbeitsrückschau erhalten'))).toBe(true);
      const worker = runtime.last;
      worker.emit({ type: 'session', id: 's2' });
      await worker.call('ready_for_review', { summary: 'Fertig.', demo: artifact() });
      worker.emit({ type: 'idle' });
      // approved without a change: nothing lands, and the card is done once its worker's turn ends
      await workers.approve(c.id);
      worker.emit({ type: 'idle' });
      await settle();
      const s = noteSessions()[0]!;
      expect(s.inbox[0]).toContain("The excerpt of its worker's 2 runs");
      expect(s.inbox[0]).toContain('Run 1 of 2');
    } finally {
      workers.shutdown();
      await workers.freed();
    }
  });
});

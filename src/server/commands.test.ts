import { beforeEach, describe, expect, setSystemTime, test } from 'bun:test';
import type { Notice } from '../core/types';
import { waitingOn } from '../core/card';
import { AGENT_DEFAULTS, type AgentSetting, type HarnessView } from '../core/agents';
import type { CanvasConfig, ConfigProblem, ConfigView } from '../core/config';
import { type CanvasChange, changedCanvases } from './config-changes';
import { Board } from './board';
import { type Command, Commander } from './commands';
import { Store } from './db';
import { FakeRuntime, heard as delivered, type FakeSession, settle, stillClock, tag, testBoard, until } from './testing';

let store: Store;
let board: Board;
let runtime: FakeRuntime;
let executed: Command[];

/** What the commander's armed commands do has run: their undo window is over. */
const ran = (k: Commander) => until(() => !k.holding());
/** A commander that leaves no time to take an armed command back; `delayMs` gives it an undo window. */
const commander = (o: { sessionCommands?: number; delayMs?: number } = {}) =>
  new Commander({ board, runtime, cwd: '/r', execute: (c) => void executed.push(c), delayMs: 0, ...o });

/** Says `text`, lets the Coordinator answer with `tool`, and ends its turn. */
async function say(k: Commander, text: string, tool: string, args: Record<string, unknown>) {
  const heard = k.hear(text, {});
  await delivered();
  const s = runtime.last;
  s.call(tool, args);
  s.emit({ type: 'idle' });
  return { heard: await heard, session: s, brief: s.inbox.at(-1)! };
}

beforeEach(() => {
  store = new Store(':memory:');
  board = testBoard({ store });
  runtime = new FakeRuntime();
  executed = [];
});

describe("the owner's language", () => {
  test("the Coordinator confirms in the language of the owner's words, else the conversation language; Obeya's own words follow the interface; either changed takes a new session", async () => {
    let language: 'de' | 'en' = 'en';
    let conversation: 'de' | 'en' = 'en';
    board = testBoard({ store, language: () => language, conversation: () => conversation });
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    const first = await say(k, 'start the export', 'act', { actions: [{ do: 'start', card: tag(a) }], confirm: 'Starting “Export”.' });
    expect(first.session.spec.system).toContain("one short sentence in the owner's language");
    expect(first.session.spec.system).toContain('until they have said anything, English.');
    expect(first.session.spec.system).toContain('"New task “Meter readings as CSV”');
    // it knows the owner's words for its cards in either language
    expect(first.session.spec.system).toContain('a card is a “task”');
    expect(first.session.spec.system).toContain('a card is an „Aufgabe“');
    expect(first.session.spec.system).toContain('the repository\'s card “Add to CLAUDE.md”');
    // a turn without a decision is not understood, in English
    const heard = k.hear('hm', {});
    await delivered();
    runtime.last.emit({ type: 'idle' });
    expect((await heard).confirm).toBe('I did not understand that.');
    conversation = 'de';
    const second = await say(k, 'starte Export', 'reply', { confirm: 'Schon gestartet.' });
    expect(second.session).not.toBe(first.session);
    expect(second.session.spec.system).toContain('until they have said anything, German.');
    expect(second.session.spec.system).toContain('"Neue Aufgabe „Zählerstände als CSV“');
    // the interface stays English: Obeya's own words and the names of its cards
    expect(second.session.spec.system).toContain('the repository\'s card “Add to CLAUDE.md”');
    expect(k.vocabulary()).toStartWith('Obeya, task');
    language = 'de';
    const third = await say(k, 'starte Export', 'reply', { confirm: 'Schon gestartet.' });
    expect(third.session).not.toBe(second.session);
    expect(third.session.spec.system).toContain('the repository\'s card „CLAUDE.md ergänzen“');
    expect(k.vocabulary()).toStartWith('Obeya, Aufgabe');
  });
});

describe("the owner's choice of model and effort", () => {
  test('the Coordinator reads the next command in a new session once the owner chose another model or effort for it', async () => {
    let choice: AgentSetting = { harness: 'claude', model: 'default', effort: 'medium' };
    board.create({ title: 'Export', x: 0, y: 0 });
    const k = new Commander({ board, runtime, cwd: '/r', execute: (c) => void executed.push(c), delayMs: 0, agentSetting: () => choice });
    const first = await say(k, 'starte Export', 'reply', { confirm: 'Gleich.' });
    const same = await say(k, 'und?', 'reply', { confirm: 'Läuft.' });
    expect(same.session).toBe(first.session);
    choice = { harness: 'claude', model: 'haiku', effort: 'medium' };
    const second = await say(k, 'und jetzt?', 'reply', { confirm: 'Läuft.' });
    expect(second.session).not.toBe(first.session);
    expect(first.session.closed).toBe(true);
    expect(second.session.spec.role).toBe('coordinator');
  });
});

describe('the machine and model the owner names with a command', () => {
  const harnesses: HarnessView[] = [
    { id: 'claude', ready: true, models: [{ id: 'fable', resolved: 'claude-fable-5-2' }, { id: 'opus', resolved: 'claude-opus-5-5' }] },
    { id: 'codex', ready: true, models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', efforts: ['low', 'medium', 'high'] }] },
  ];
  let k: Commander;
  let listed: Promise<HarnessView[]>;
  beforeEach(async () => {
    listed = Promise.resolve(harnesses);
    board.canvas.repos[0]!.machines = [{ name: 'desk', host: null }, { name: 'gpu-box', host: 'gpu-box' }];
    board.showPools(() => [{ repo: 'home', hosts: [{ name: 'desk', here: true, slots: 1, total: 2, cards: ['x'], busy: ['x'], workspaces: [] }, { name: 'gpu-box', slots: 2, total: 2, cards: [], busy: [], workspaces: [] }] }]);
    k = new Commander({
      board,
      runtime,
      cwd: '/r',
      execute: (c) => void executed.push(c),
      delayMs: 20,
      agents: { harnesses: () => listed, setting: (role) => AGENT_DEFAULTS[role] },
      canvases: () => [{ id: 'other', name: 'Other', machines: [{ name: 'attic', host: 'attic' }, { name: 'cellar', host: 'cellar' }] }, { id: 'plain', name: 'Plain' }],
    });
    await settle();
  });
  const act = async (...actions: Record<string, unknown>[]) => {
    const r = await say(k, 'los', 'act', { actions, confirm: 'Los.' });
    k.arm(r.heard.token!);
    await ran(k);
    return r;
  };
  /** What the tool answered, where it refused. */
  const refused = async (action: Record<string, unknown>) => {
    const heard = k.hear('los', {});
    await settle();
    const s = runtime.last;
    const r = await s.call('act', { actions: [action], confirm: 'Los.' });
    s.emit({ type: 'idle' });
    await heard;
    expect(executed).toEqual([]);
    return JSON.stringify(r);
  };

  test('a new card is created and started on them; the Coordinator reads which machines and models there are', async () => {
    const { brief } = await act({ do: 'new_card', title: 'Export', body: 'CSV', start: true, machine: 'gpu-box', model: 'Fable', effort: 'max' });
    expect(executed).toMatchObject([{ do: 'newCard', title: 'Export', start: true, on: { machine: { host: 'gpu-box' }, agent: { harness: 'claude', model: 'fable', effort: 'max' } } }]);
    expect(brief).toContain('its agents work on the first with room of desk (this machine, no room now), gpu-box (room for 2 now)');
    expect(brief).toContain('Claude Code: fable (Fable 5.2), opus (Opus 5.5); Codex: gpt-#-sol (');
    expect(brief).toContain('A card nothing was chosen for runs on Claude Code · Opus, effort high.');
  });

  test('a card there is started on them, or keeps them for later with run_on; its line says what was chosen', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    await act({ do: 'start', card: tag(a), model: 'Codex' });
    await act({ do: 'run_on', card: tag(a), machine: 'desk' });
    expect(executed).toEqual([
      { do: 'start', card: a.id, on: { agent: { harness: 'codex', model: 'gpt-#-sol' } } },
      { do: 'runOn', card: a.id, on: { machine: { host: null } } },
    ] as Command[]);
    board.chooseMachine(a.id, { host: 'gpu-box' });
    board.chooseAgent(a.id, { harness: 'claude', model: 'fable' });
    expect((await act({ do: 'run_on', card: tag(a), machine: 'any', model: 'settings' })).brief).toContain('(chosen for it: on gpu-box, with Claude Code fable)');
    expect(executed.at(-1)).toEqual({ do: 'runOn', card: a.id, on: { machine: null, agent: null } } as Command);
  });

  test('a card waiting for room on a machine changes it, rather than being refused as started', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.chooseMachine(a.id, { host: 'gpu-box' });
    board.work(a.id, { queue: JSON.stringify({ workspace: 'slots', since: new Date().toISOString() }) as never });
    const { brief } = await act({ do: 'start', card: tag(a), machine: 'desk' });
    expect(brief).toContain('waits for a free slot on gpu-box, the machine chosen for it');
    expect(executed).toEqual([{ do: 'runOn', card: a.id, on: { machine: { host: null } } }] as Command[]);
  });

  test('the first command after a start waits until the models are known', async () => {
    let list!: (h: HarnessView[]) => void;
    listed = new Promise((r) => (list = r));
    const first = new Commander({ board, runtime, cwd: '/r', execute: () => {}, delayMs: 20, agents: { harnesses: () => listed, setting: (role) => AGENT_DEFAULTS[role] } });
    const heard = first.hear('los', {});
    await settle();
    expect(runtime.sessions).toHaveLength(0);
    list(harnesses);
    await settle();
    expect(runtime.last.inbox.at(-1)).toContain('fable (Fable 5.2)');
    runtime.last.call('reply', { confirm: 'Ja.' });
    runtime.last.emit({ type: 'idle' });
    await heard;
  });

  test('a card on another canvas is checked against the machines there', async () => {
    await act({ do: 'new_card', title: 'Export', body: '', canvas: 'Other', machine: 'cellar' });
    expect(executed).toMatchObject([{ do: 'newCard', canvas: 'other', on: { machine: { host: 'cellar' } } }]);
    executed = [];
    expect(await refused({ do: 'new_card', title: 'Export', body: '', canvas: 'Plain', machine: 'gpu-box' })).toContain('only on the machine Obeya runs on');
  });

  test('is refused where it cannot be had, and nothing is done', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    expect(await refused({ do: 'start', card: tag(a), machine: 'attic' })).toContain('no machine attic');
    expect(await refused({ do: 'start', card: tag(a), model: 'Llama' })).toContain('no model Llama');
    expect(await refused({ do: 'run_on', card: tag(a) })).toContain('name what changes');
    expect(await refused({ do: 'delete', card: tag(a), machine: 'desk' })).toContain('machine, model and effort go with');
    board.work(a.id, { state: 'working' });
    expect(await refused({ do: 'run_on', card: tag(a), machine: 'desk' })).toContain('stays on the machine and model it began on');
  });
});

describe('the Coordinator remembers', () => {
  test('the conversation goes on in one session; card tags stay, and each command brings what happened since', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    const first = await say(k, 'starte Export', 'act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    expect(first.brief).toContain(`${tag(a)} [planned] "Export"`);
    expect(first.brief).toContain('You have not talked with the owner before.');

    const b = board.create({ title: 'Login', x: 0, y: 0 });
    board.log(a.id, 'question', 'worker', 'CSV oder Excel?');
    const second = await say(k, 'und die andere auch', 'act', { actions: [{ do: 'start', card: tag(b) }], confirm: '„Login“ startet.' });
    expect(second.session).toBe(first.session);
    expect(runtime.sessions).toHaveLength(1);
    // Export keeps its number, the new card has its own
    expect(second.brief).toContain(`${tag(a)} [planned] "Export"`);
    expect(second.brief).toContain(`${tag(b)} [planned] "Login"`);
    expect(second.brief).toContain("What happened on the canvas since the owner's last command:");
    expect(second.brief).toContain(`${tag(a)} "Export": the agent asked: CSV oder Excel?`);
    expect(second.brief).toContain(`${tag(b)} "Login": new card`);
    expect(second.brief).not.toContain('You have not talked');
  });

  test('a finished card marked to check by hand stands among the cards with its note; other finished ones stand short after them', async () => {
    const a = board.create({ title: 'Server move', x: 0, y: 0 });
    const b = board.create({ title: 'Footer links', x: 0, y: 0 });
    for (const c of [a, b]) board.patch(c.id, { state: 'live' });
    board.patch(a.id, { check: 'the old webhooks are quiet' });
    board.work(b.id, { status_line: 'Landed on main' });
    const k = commander();
    const said = await say(k, 'which cards are left to check?', 'reply', { confirm: 'Server move.' });
    const cards = said.brief.split('Cards on the canvas now:')[1]!.split('\n\n')[0]!;
    expect(cards).toContain(`${tag(a)} [live] "Server move" — marked by the owner to check by hand: the old webhooks are quiet`);
    const [, finishedOnes] = cards.split('Finished, still on the canvas until the owner archives them');
    expect(finishedOnes).toContain(`\n${tag(b)} [live] "Footer links"`);
    expect(finishedOnes).not.toContain('Server move');
    expect(finishedOnes).not.toContain('Landed on main');
  });

  test('the conversation mode reads the finished cards on the canvas too, those landed today among them', () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const b = board.create({ title: 'Footer links', x: 0, y: 0 });
    const c = board.create({ title: 'Old analysis', x: 0, y: 0 });
    board.patch(b.id, { state: 'live' });
    board.patch(c.id, { state: 'done' });
    board.archive([c.id]);
    const lines = commander().digest();
    expect(lines[0]).toStartWith(`${tag(a)} [planned] "Export"`);
    expect(lines).toHaveLength(3);
    expect(lines[1]).toStartWith('Finished, still on the canvas');
    expect(lines[2]).toBe(`${tag(b)} [live] "Footer links"`);
  });

  test('what happens in the millisecond of a command, or after the clock went back, comes with the next one', async () => {
    const at = new Date('2026-10-21T12:40:07.650Z');
    setSystemTime(at);
    try {
      const a = board.create({ title: 'Export', x: 0, y: 0 });
      const k = commander();
      await say(k, 'starte Export', 'reply', { confirm: 'Gleich.' });
      // in the same millisecond as the brief
      board.log(a.id, 'question', 'worker', 'CSV oder Excel?');
      const second = await say(k, 'und?', 'reply', { confirm: 'Es fragt.' });
      expect(second.brief).toContain(`${tag(a)} "Export": the agent asked: CSV oder Excel?`);
      // the clock steps back, as a machine's may when it is set
      setSystemTime(new Date(at.getTime() - 50));
      const b = board.create({ title: 'Login', x: 0, y: 0 });
      const third = await say(k, 'und jetzt?', 'reply', { confirm: 'Neue Karte.' });
      expect(third.brief).toContain(`${tag(b)} "Login": new card`);
      expect(third.brief).not.toContain('CSV oder Excel?');
    } finally {
      setSystemTime();
    }
  });

  test('a command the owner takes back is told with the next one, and marked in the conversation', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const k = commander();
    const { heard } = await say(k, 'stopp Export', 'act', { actions: [{ do: 'stop', card: tag(a) }], confirm: '„Export“ angehalten.' });
    expect(k.undo(heard.token!)).toBe(true);
    const next = await say(k, 'was ist los?', 'reply', { confirm: 'Nichts.' });
    expect(next.brief).toContain('The owner took back what you confirmed with “„Export“ angehalten.”');
    expect(board.snapshot().talk.map((t) => [t.said, t.reply, !!t.undone])).toEqual([
      ['stopp Export', '„Export“ angehalten.', true],
      ['was ist los?', 'Nichts.', false],
    ]);
  });

  test('one sentence may hold several actions: one confirmation, one undo, run in order', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'waiting', need: 'review' });
    const k = commander();
    const { heard } = await say(k, 'gib das frei und mach ein Folge-Feature fürs Archiv', 'act', {
      actions: [
        { do: 'approve', card: tag(a) },
        { do: 'new_card', title: 'Archiv', body: 'Folge von Export', start: false },
      ],
      confirm: '„Export“ freigegeben, „Archiv“ angelegt.',
    });
    expect(heard.confirm).toBe('„Export“ freigegeben, „Archiv“ angelegt.');
    k.arm(heard.token!);
    await ran(k);
    expect(executed).toEqual([
      { do: 'approve', card: a.id },
      { do: 'newCard', title: 'Archiv', body: 'Folge von Export', start: false, spoken: true },
    ]);
  });

  test('a command in its undo window outlives a restart: the next server runs it once the window is over', async () => {
    const k = new Commander({ board, runtime, cwd: '/r', execute: () => {}, delayMs: 2000 });
    const { heard } = await say(k, 'Spracheinstellung: „unten“ stimmt nicht mehr', 'act', {
      actions: [{ do: 'new_card', title: 'Hinweis „unten“ korrigieren', body: 'Die Demo-Einstellungen stehen links.' }],
      confirm: 'Neue Aufgabe „Hinweis „unten“ korrigieren“, der Agent fängt an.',
    });
    expect(k.holding()).toBe(false);
    k.arm(heard.token!);
    // a restart waits for it, and a page that opens offers "Undo" again for what is left of the window
    expect(k.holding()).toBe(true);
    expect(k.undoable()).toEqual([{ text: heard.confirm, token: heard.token!, undoMs: expect.any(Number) }]);
    expect(k.undoable()[0]!.undoMs).toBeGreaterThan(1000);
    // Obeya stops before the window is over; the next server finds the command on the same database
    const later = testBoard({ store });
    const ran: Command[] = [];
    const next = new Commander({ board: later, runtime, cwd: '/r', execute: (c) => void ran.push(c), delayMs: 0 });
    store.db.query("UPDATE commands SET due = '2000-01-01T00:00:00.000Z'").run();
    next.resume();
    expect(next.holding()).toBe(true);
    await settle();
    expect(ran).toEqual([{ do: 'newCard', title: 'Hinweis „unten“ korrigieren', body: 'Die Demo-Einstellungen stehen links.', start: true, spoken: true }]);
    expect(next.holding()).toBe(false);
    expect(later.sheet.heldCommands()).toEqual([]);
    // it runs once: a third start finds nothing
    const third = new Commander({ board: later, runtime, cwd: '/r', execute: (c) => void ran.push(c), delayMs: 0 });
    third.resume();
    await settle();
    expect(ran).toHaveLength(1);
  });

  test('a command taken back is gone for the next server too, and one that runs cannot be taken back', async () => {
    const k = commander({ delayMs: 20 });
    const { heard } = await say(k, 'neue Aufgabe Archiv', 'act', { actions: [{ do: 'new_card', title: 'Archiv', body: 'Archiv.' }], confirm: 'Neue Aufgabe „Archiv“.' });
    k.arm(heard.token!);
    expect(board.sheet.heldCommands()).toHaveLength(1);
    expect(k.undo(heard.token!)).toBe(true);
    expect(board.sheet.heldCommands()).toEqual([]);
    expect(k.holding()).toBe(false);

    let release: (() => void) | undefined;
    const slow = new Commander({ board, runtime, cwd: '/r', execute: () => new Promise<void>((r) => (release = r)), delayMs: 0 });
    const again = await say(slow, 'neue Aufgabe Export', 'act', { actions: [{ do: 'new_card', title: 'Export', body: 'Export.' }], confirm: 'Neue Aufgabe „Export“.' });
    slow.arm(again.heard.token!);
    await until(() => release);
    // running: too late to take back, and a restart still waits for it
    expect(slow.undo(again.heard.token!)).toBe(false);
    expect(slow.holding()).toBe(true);
    expect(slow.undoable()).toEqual([]);
    release!();
    await delivered();
    expect(slow.holding()).toBe(false);
  });

  test('a card created in one turn is known in the next, also while its undo window still runs: more for it reaches it as a note', async () => {
    // the conversation mode holds the undo window open while the owner goes on speaking
    const k = new Commander({ board, runtime, cwd: '/r', delayMs: 60_000, execute: (c) => (executed.push(c), c.do === 'newCard' ? board.create({ title: c.title, body: c.body, x: 0, y: 0 }).id : undefined) });
    const title = 'Live mode says “one moment” and then another filler right after';
    const first = await say(k, 'Create a card for this.', 'act', { actions: [{ do: 'new_card', title, body: 'Only one filler.' }], confirm: 'New task: one filler only. The agent starts.' });
    k.arm(first.heard.token!);
    expect(board.items().some((i) => i.title === title)).toBe(false);
    // the owner heard the confirmation and goes on: what it confirmed happens before their next words are read
    const [sessions, messages] = [runtime.sessions.length, runtime.last.inbox.length];
    const next = k.hear('Tell that new task that it shall analyze the conversations we had so far.', {});
    await until(() => runtime.sessions.length > sessions || runtime.last.inbox.length > messages);
    const card = board.items().find((i) => i.title === title)!;
    expect(card).toBeDefined();
    const brief = runtime.last.inbox.at(-1)!;
    expect(brief.slice(brief.indexOf('Cards on the canvas now'))).toContain(`${tag(card)} [planned] "${title}"`);
    runtime.last.call('act', { actions: [{ do: 'note', card: tag(card), text: 'Analyze the conversations we had so far.' }], confirm: 'I passed that on to the new task.' });
    runtime.last.emit({ type: 'idle' });
    const heard = await next;
    expect(k.undo(first.heard.token!)).toBe(false);
    k.arm(heard.token!, 0);
    await ran(k);
    expect(executed.map((c) => c.do)).toEqual(['newCard', 'note']);
    expect(executed[1]).toMatchObject({ do: 'note', card: card.id });
    expect(board.items().filter((i) => i.title === title)).toHaveLength(1);
  });

  test('what the owner has not heard confirmed yet waits, and the Coordinator reads that its cards are still to come', async () => {
    const k = new Commander({ board, runtime, cwd: '/r', delayMs: 60_000, execute: (c) => void executed.push(c) });
    const first = await say(k, 'neue Aufgabe Archiv', 'act', { actions: [{ do: 'new_card', title: 'Archiv', body: 'Archiv.' }], confirm: 'Neue Aufgabe „Archiv“.' });
    // not armed: the confirmation has not reached the owner yet
    const { brief } = await say(k, 'und was läuft gerade?', 'reply', { text: 'Nichts.' });
    expect(executed).toEqual([]);
    expect(brief).toContain('What you confirmed that has not happened yet');
    expect(brief).toContain('- "Neue Aufgabe „Archiv“.": new_card "Archiv" (started)');
    expect(k.undo(first.heard.token!)).toBe(true);
  });

  test('a new task starts at once, like "Start agent", unless the owner says it should wait', async () => {
    const k = commander();
    const { heard, session } = await say(k, 'Tipjar soll die Rechnung aufteilen', 'act', {
      actions: [{ do: 'new_card', title: 'Rechnung aufteilen', body: 'Tipjar soll die Rechnung aufteilen.', start: true }],
      confirm: 'Neue Aufgabe „Rechnung aufteilen“, der Agent fängt an.',
    });
    // the field says what the Coordinator would otherwise decide either way
    expect(session.spec.tools.find((t) => t.name === 'act')!.description).toContain('start false only when the owner says it should wait („nur notieren“, „für später“, „noch nicht starten“), else true');
    k.arm(heard.token!);
    // left out, it starts too
    const { heard: bare } = await say(k, 'und eine für das Trinkgeld in Prozent', 'act', { actions: [{ do: 'new_card', title: 'Trinkgeld in Prozent', body: 'Trinkgeld frei in Prozent.' }], confirm: '…' });
    k.arm(bare.token!);
    const { heard: later } = await say(k, 'für später: Export als PDF', 'act', {
      actions: [{ do: 'new_card', title: 'Export als PDF', body: 'Export als PDF.', start: false }],
      confirm: 'Neue Aufgabe „Export als PDF“, sie startet noch nicht.',
    });
    k.arm(later.token!);
    await ran(k);
    expect(executed.map((c) => (c.do === 'newCard' ? [c.title, c.start] : c.do))).toEqual([
      ['Rechnung aufteilen', true],
      ['Trinkgeld in Prozent', true],
      ['Export als PDF', false],
    ]);
  });

  test('a new card for a named later time is planned to start then („Folgekarte für Anfang Dezember“); a time passed or no time is refused', async () => {
    const k = commander();
    const p = (n: number) => String(n).padStart(2, '0');
    const local = (days: number) => {
      const d = new Date(Date.now() + days * 86_400_000);
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T08:00`;
    };
    const { heard, session } = await say(k, 'Leg eine Folgekarte an, dass ich mich Anfang Dezember um die Depots kümmere', 'act', {
      actions: [{ do: 'new_card', title: 'Depots einrichten', body: 'Anfang Dezember die Depots einrichten.', until: local(40) }],
      confirm: 'Neue Aufgabe „Depots einrichten“, sie startet am 1. Dezember um 8 Uhr.',
    });
    expect(session.spec.tools.find((t) => t.name === 'act')!.description).toContain('until when the owner names a time for the work');
    k.arm(heard.token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'newCard', title: 'Depots einrichten', body: 'Anfang Dezember die Depots einrichten.', start: true, until: new Date(local(40)).toISOString(), spoken: true }]);
    // a day without an hour is 08:00 that day, local
    const day = local(40).slice(0, 10);
    const { heard: dated } = await say(k, 'und eine fürs Trinkgeld, auch Anfang Dezember', 'act', { actions: [{ do: 'new_card', title: 'Trinkgeld', body: 'Trinkgeld.', until: day }], confirm: '…' });
    k.arm(dated.token!);
    await ran(k);
    expect(executed[1]).toMatchObject({ do: 'newCard', until: new Date(`${day}T08:00`).toISOString() });
    for (const [until, why] of [
      [local(-1), 'that time has passed'],
      [local(400), 'more than a year ahead'],
      ['Anfang Dezember', 'until is no time'],
    ])
      expect(String(runtime.last.call('act', { actions: [{ do: 'new_card', title: 'X', body: 'Y', until }], confirm: 'x' }))).toContain(why!);
  });

  test('approval by word goes the way the repository sets: "ohne PR" gets a reply, never a push past the pull request', async () => {
    board = new Board(
      store,
      {
        id: 'c',
        name: 'C',
        repos: [
          { id: 'shop', name: 'Shop', path: '/r', branch: 'main', pullRequests: true, direct: true },
          { id: 'app', name: 'App', path: '/a', branch: 'main', pullRequests: true },
          { id: 'self', name: 'Self', path: '/s', branch: 'main' },
        ],
      },
      () => ({ docs: [], dirs: [] }),
    );
    const a = board.create({ title: 'Export', x: 0, y: 0, repo: 'shop' });
    const b = board.create({ title: 'Login', x: 0, y: 0, repo: 'app' });
    const c = board.create({ title: 'Logo', x: 0, y: 0, repo: 'self' });
    for (const card of [a, b, c]) board.work(card.id, { state: 'waiting', need: 'review' });
    const k = commander();
    const heard = k.hear('gib Export frei, direkt auf main ohne PR', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain("shop (Shop; approved work goes out as a pull request, or directly onto main by the card's button)");
    expect(s.inbox[0]).toContain('app (App; approved work goes out as a pull request)');
    // where the repository allows a direct push, the words still approve nothing: the button does it
    const refused = await s.call('act', { actions: [{ do: 'approve', card: tag(a), direct: true }], confirm: '…' });
    expect(refused).toContain('nothing was approved');
    expect(refused).toContain('„Direkt auf main“');
    const notAllowed = await s.call('act', { actions: [{ do: 'approve', card: tag(b), direct: true }], confirm: '…' });
    expect(notAllowed).toContain('the repository app lands approved work only through a pull request');
    // a plain approval goes out as the repository sets; where work lands on main anyway, "direkt" is a plain approval
    s.call('act', {
      actions: [
        { do: 'approve', card: tag(a) },
        { do: 'approve', card: tag(c), direct: true },
      ],
      confirm: '„Export“ geht als Pull Request raus, „Logo“ ist freigegeben.',
    });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([
      { do: 'approve', card: a.id },
      { do: 'approve', card: c.id },
    ]);
  });

  test("the open card brings its whole summary, so a follow-up carries what it is about", async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const finding = 'Der `ambient`-Ton läuft nach dem Stopp weiter.';
    const summary = `Export schreibt jetzt CSV. ${'Viel Kontext. '.repeat(40)}${finding} Ende der Zusammenfassung.`;
    board.work(a.id, {
      state: 'waiting',
      need: 'demo',
      detail: JSON.stringify({ summary }),
      demo: JSON.stringify({ kind: 'video', dir: '/d', chapters: [] }),
    });
    const k = commander();
    const heard = k.hear('Freigegeben und lege eine Folgekarte für den ambient-Ton an', { card: a.id });
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain(`Its worker's summary:\n${summary}`);
    expect(await s.call('act', { actions: [{ do: 'new_card', card: 'K9', title: 'x' }], confirm: '…' })).toContain('no card K9');
    s.call('act', {
      actions: [
        { do: 'approve', card: tag(a) },
        { do: 'new_card', card: tag(a), title: 'ambient-Ton stoppen', body: finding, start: false },
      ],
      confirm: '„Export“ freigegeben, Folgekarte „ambient-Ton stoppen“ angelegt.',
    });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed[1]).toEqual({ do: 'newCard', title: 'ambient-Ton stoppen', body: finding, start: false, from: a.id, spoken: true });
  });

  test('an action that does not fit the card is refused in the turn, so the Coordinator can answer instead', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'live' });
    const k = commander();
    const heard = k.hear('Was heißt abgeschlossen? Auf main sehe ich es nicht.', { card: a.id });
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain('The owner has this card open');
    const refused = await s.call('act', { actions: [{ do: 'note', card: tag(a), text: 'Was heißt abgeschlossen?' }], confirm: 'Weitergegeben.' });
    expect(refused).toContain(`Nothing recorded: action 1 (note on ${tag(a)}): no agent works on this card (it is live)`);
    s.call('reply', { confirm: '„Export“ ist seit gestern auf main.' });
    s.emit({ type: 'idle' });
    expect(await heard).toEqual({ confirm: '„Export“ ist seit gestern auf main.' });
  });

  test('a question on a live card an agent worked on is a note: it resumes that agent', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'live', branch: 'obeya/export-1' });
    const k = commander();
    const heard = k.hear('Wie lade ich das hoch?', { card: a.id });
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain("[live, its agent's session has ended; a note resumes it to answer] \"Export\"");
    expect(await s.call('act', { actions: [{ do: 'note', card: tag(a), text: 'Wie lade ich das hoch?' }], confirm: 'Weitergegeben.' })).toContain('Done');
    s.emit({ type: 'idle' });
    await heard;
  });

  test("the question in a demo report is the card's open question: „ja“ to it answers it", async () => {
    const a = board.create({ title: 'Archiv', x: 0, y: 0 });
    board.work(a.id, { state: 'waiting', need: 'demo', demo: JSON.stringify({ kind: 'video', dir: '/d', chapters: [], question: 'Alte Projekte nachtragen?' }) });
    const k = commander();
    const heard = k.hear('ja zum Archiv', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain('[waiting: demo] "Archiv" — open question in its demo report: "Alte Projekte nachtragen?"');
    expect(await s.call('act', { actions: [{ do: 'answer', card: tag(a), text: 'ja' }], confirm: 'Antwort an „Archiv“.' })).toContain('Done');
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'answer', card: a.id, text: 'ja', spoken: true }]);
  });

  test('„plane das als Projekt“ on a planned task of the owner’s plans its doc; on one with work, it is refused', async () => {
    const a = board.create({ title: 'Mandanten', x: 0, y: 0 });
    const k = commander();
    const heard = k.hear('plane das als Projekt', { card: a.id });
    await delivered();
    const s = runtime.last;
    expect(s.spec.tools.find((t) => t.name === 'act')!.description).toContain('plan_doc also on a planned task');
    expect(await s.call('act', { actions: [{ do: 'plan_doc', card: tag(a) }], confirm: 'Plan-Doc für „Mandanten“.' })).toContain('Done');
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'planDoc', card: a.id }]);

    board.work(a.id, { branch: 'obeya/mandanten' });
    const again = k.hear('plane das als Projekt', { card: a.id });
    await delivered();
    expect(await runtime.last.call('act', { actions: [{ do: 'plan_doc', card: tag(a) }], confirm: '…' })).toContain('only an idea, or a planned task of the owner');
    runtime.last.emit({ type: 'idle' });
    await again;
  });

    test("an idea's suggested next step, and its open questions with its agent's picks, are in its line: „mach, was du vorschlägst“ takes it", async () => {
    const a = board.create({ idea: true, title: 'Export', x: 0, y: 0 });
    board.setIdea(a.id, {
      yourTurn: true,
      questions: [{ text: 'Welches Format?', options: ['CSV', 'PDF'], pick: { options: ['CSV'], why: 'Excel.' } }],
      next: { step: 'answer', why: 'Das Format entscheidet den Rest.' },
    });
    const k = commander();
    const { brief } = await say(k, 'mach, was du vorschlägst', 'act', { actions: [{ do: 'discuss', card: tag(a), text: 'CSV' }], confirm: 'An „Export“: CSV.' });
    expect(brief).toContain(
      '"Export" — open question: "Welches Format?" (its agent would pick: CSV) — its agent would have the owner answer its open questions (discuss) next: Das Format entscheidet den Rest.',
    );
    board.setIdea(a.id, { questions: [], next: { step: 'prototype', why: 'Erst sehen.' } });
    const second = await say(k, 'und?', 'reply', { confirm: '…' });
    expect(second.brief).toContain('"Export" — its agent would prototype next: Erst sehen.');
  });

  test('a landed card whose agent finishes what remains still takes notes', async () => {
    const a = board.create({ title: 'Archiv', x: 0, y: 0 });
    board.work(a.id, { state: 'live', workspace: '/w', landed: '{}' });
    const k = commander();
    const { brief, heard } = await say(k, 'sag Archiv, es soll auch die alten Karten nachtragen', 'act', {
      actions: [{ do: 'note', card: tag(a), text: 'Auch die alten Karten nachtragen.' }],
      confirm: 'Weitergegeben.',
    });
    expect(brief).toContain(`${tag(a)} [live, its agent finishes what remains after the landing] "Archiv"`);
    expect(heard.token).toBeDefined();
  });

  test('starting a queued card starts it now despite the likely conflict, one still being checked without waiting for the check', async () => {
    const running = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(running.id, { state: 'working' });
    const behind = board.create({ title: 'Archiv', x: 0, y: 0 });
    board.work(behind.id, { queue: JSON.stringify({ behind: [running.id], reason: 'beide ändern export.ts' }) });
    const checking = board.create({ title: 'Login', x: 0, y: 0 });
    board.work(checking.id, { queue: JSON.stringify({ checking: true }) });
    const k = commander();
    const heard = k.hear('starte alle wartenden Karten', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain(`${tag(behind)} [queued behind "Export"] "Archiv"`);
    expect(s.inbox[0]).toContain(`${tag(checking)} [queued: Obeya checks it for merge conflicts] "Login"`);
    s.call('act', { actions: [{ do: 'start', card: tag(behind) }, { do: 'start', card: tag(checking) }], confirm: 'Beide starten.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([
      { do: 'force', card: behind.id },
      { do: 'force', card: checking.id },
    ]);
  });

  test('a queued card is taken out of the queue; one that waits for nothing is not', async () => {
    const running = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(running.id, { state: 'working' });
    const behind = board.create({ title: 'Archiv', x: 0, y: 0 });
    board.work(behind.id, { queue: JSON.stringify({ behind: [running.id], reason: 'beide ändern export.ts' }) });
    const k = commander();
    const heard = k.hear('nimm Archiv und Export aus der Warteschlange', {});
    await delivered();
    const s = runtime.last;
    const refused = await s.call('act', { actions: [{ do: 'dequeue', card: tag(behind) }, { do: 'dequeue', card: tag(running) }], confirm: 'Beide raus.' });
    expect(refused).toContain(`action 2 (dequeue on ${tag(running)}): the card is not in the queue (it is working)`);
    s.call('act', { actions: [{ do: 'dequeue', card: tag(behind) }], confirm: '„Archiv“ ist aus der Warteschlange.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'dequeue', card: behind.id }]);
  });

  test('starting a project hands its planned workstreams to the Coordinator together', async () => {
    const ws = (key: string, done = false) => ({ key, label: key, title: `Titel ${key}`, body: '', done, inReview: false });
    board = testBoard({
      store,
      docs: () => [
        { file: 'docs/plan/p.md', title: 'Export', goal: 'Ziel', workstreams: [ws('W1', true), ws('W2'), ws('W3')], markdown: '' },
        { file: 'docs/plan/q.md', title: 'Fertig', goal: 'Ziel', workstreams: [ws('W1', true)], markdown: '' },
      ],
    });
    const [project] = board.snapshot().items;
    const k = commander();
    const heard = k.hear('starte alle Workstreams', { project: project!.id });
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain(`The owner is looking at the project ${tag(project!)} "Export".`);
    expect(s.inbox[0]).toContain(`Projects with workstreams to start:\n${tag(project!)} [project] "Export" — planned workstreams not yet started: W2, W3`);
    expect(s.inbox[0]).not.toContain('"Fertig"');
    s.call('act', { actions: [{ do: 'start', card: tag(project!) }], confirm: 'Obeya plant alle Workstreams von „Export“ ein.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'start', card: project!.id }]);
  });

  test("the exchange goes into the open card's log; without an open card into the sheet", async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const k = commander();
    const heard = k.hear('halt ihn an', { card: a.id });
    await delivered();
    runtime.last.call('act', { actions: [{ do: 'stop', card: tag(a) }], confirm: '„Export“ wird angehalten.' });
    runtime.last.emit({ type: 'idle' });
    k.undo((await heard).token!);
    expect(board.events(a.id).map((e) => [e.kind, e.author, e.text])).toEqual([
      ['say', 'owner', 'halt ihn an'],
      ['say', 'coordinator', '„Export“ wird angehalten.'],
      ['state', 'owner', 'Zurückgenommen.'],
    ]);
    expect(board.snapshot().talk).toEqual([]);
    await say(k, 'was läuft?', 'reply', { confirm: '„Export“.' });
    expect(board.snapshot().talk.map((t) => t.said)).toEqual(['was läuft?']);
    // the memory holds both, and knows which card was open
    const { brief } = await say(commander(), 'und?', 'reply', { confirm: 'Nichts.' });
    expect(brief).toContain('(with "Export" open) the owner: "halt ihn an" → you: "„Export“ wird angehalten." (the owner took it back)');
  });

  test("on a card, a reply that only answers is marked to stand in its conversation, a confirmation of actions is not; so is one to a request its agent passed on", async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    const asked = k.hear('überlappt die mit Login?', { card: a.id }, [], { typed: true });
    await delivered();
    runtime.last.call('reply', { confirm: 'Nein, Login ändert nur die Anmeldung.' });
    runtime.last.emit({ type: 'idle' });
    await asked;
    const started = k.hear('starte sie', { card: a.id }, [], { typed: true });
    await delivered();
    runtime.last.call('act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    runtime.last.emit({ type: 'idle' });
    await started;
    const forwarded = k.forward(a.id, 'Does this overlap with Login?', { text: 'überlappt die mit Login?', spoken: false });
    await delivered();
    runtime.last.call('reply', { confirm: 'Nein.' });
    runtime.last.emit({ type: 'idle' });
    await forwarded;
    // the reply to what the card's agent passed on is marked, to stand under the agent's message
    expect(board.events(a.id).filter((e) => e.author === 'coordinator').map((e) => [e.text, !!e.reply, !!e.forwarded])).toEqual([
      ['Nein, Login ändert nur die Anmeldung.', true, false],
      ['„Export“ startet.', false, false],
      ['Nein.', true, true],
    ]);
  });

  test('a long reply stands whole in the sheet and on the card', async () => {
    const long = `${'Der Chatverlauf steht jetzt in einem eigenen Bereich. '.repeat(12)}Sag mir Bescheid, dann lege ich eine Aufgabe dafür an.`;
    const k = commander();
    expect((await say(k, 'wo ist der Chatverlauf?', 'reply', { confirm: long })).heard.confirm).toBe(long);
    expect(board.snapshot().talk.at(-1)!.reply).toBe(long);
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const heard = k.hear('und hier?', { card: a.id });
    await delivered();
    runtime.last.call('reply', { confirm: long });
    runtime.last.emit({ type: 'idle' });
    await heard;
    expect(board.events(a.id).at(-1)!.text).toBe(long);
  });

  test('a reply that only answers waits in the sheet until the owner sees it; a confirmation of actions and a reply on a card do not', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    // it may come once the owner has closed the sheet: Obeya's button counts it until they see it
    await say(k, 'wie zerlegt Obeya Anforderungen?', 'reply', { confirm: 'In Stufen: Idee, Plan-Doc, Projekt.' });
    expect(board.snapshot().talk.at(-1)).toMatchObject({ reply: 'In Stufen: Idee, Plan-Doc, Projekt.', unread: true });
    expect(waitingOn(board.snapshot())).toBe(1);
    board.sheet.read();
    expect(board.snapshot().talk.at(-1)!.unread).toBeUndefined();
    await say(k, 'starte Export', 'act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    expect(board.snapshot().talk.at(-1)!.unread).toBeUndefined();
    const heard = k.hear('was macht er?', { card: a.id });
    await delivered();
    runtime.last.call('reply', { confirm: 'Er wartet.' });
    runtime.last.emit({ type: 'idle' });
    await heard;
    expect(board.sheet.latest().at(-1)!.unread).toBeUndefined();
  });

  test('words in reply to a message of the sheet stand with its quote, and the Coordinator reads the message whole', async () => {
    const k = commander();
    await say(k, 'wie viele Karten laufen?', 'reply', { confirm: 'Zwei: „Export“ und „Login“.' });
    const [first] = board.snapshot().talk;
    const reply = async (text: string, replyTo: unknown) => {
      const heard = k.hear(text, {}, [], { typed: true, replyTo: replyTo as never });
      await delivered();
      const brief = runtime.last.inbox.at(-1)!;
      runtime.last.call('reply', { confirm: 'Ok.' });
      runtime.last.emit({ type: 'idle' });
      await heard;
      return brief;
    };
    expect(await reply('und welche davon wartet?', { talk: first!.id, part: 'reply' })).toContain(
      'The owner typed (as written, no recognition errors): "und welche davon wartet?"\n\n[In reply to your reply: “Zwei: „Export“ und „Login“.”]',
    );
    expect(board.snapshot().talk.at(-1)!.replyTo).toEqual({ talk: first!.id, part: 'reply', by: 'coordinator', text: 'Zwei: „Export“ und „Login“.' });
    expect(await reply('nochmal', { talk: first!.id, part: 'said' })).toContain('[In reply to their own earlier message: “wie viele Karten laufen?”]');
    // a looked-up answer goes by its tag, to follow up on it
    board.sheet.answer(first!.id, 'Export wartet auf dich.', 'project');
    expect(await reply('warum?', { talk: first!.id, part: 'answer' })).toContain(`[In reply to the answer A${first!.id} the project's agent looked up: “Export wartet auf dich.”]`);
    // what is no message of the sheet is dropped, and the words go alone
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    await say(k, 'hallo', 'reply', { confirm: 'Hallo.' });
    const onCard = board.sheet.add('starte ihn', 'Startet.', { card: a.id });
    for (const ref of [{ talk: first!.id + 99, part: 'reply' }, { talk: onCard, part: 'reply' }, { talk: first!.id, part: 'nothing' }, 7]) {
      expect(await reply('so?', ref)).not.toContain('In reply to');
      expect(board.snapshot().talk.at(-1)!.replyTo).toBeUndefined();
    }
  });

  test("the owner's words stand in the conversation at once; the reply follows once the Coordinator has read them", async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    const heard = k.hear('hallo nochmal', {});
    const onCard = k.hear('starte ihn', { card: a.id });
    await delivered();
    // both wait: the first is being read, the second waits for its turn
    expect(board.snapshot().talk.map((t) => [t.said, t.reply])).toEqual([['hallo nochmal', undefined]]);
    expect(board.events(a.id).map((e) => [e.kind, e.author, e.text])).toEqual([['say', 'owner', 'starte ihn']]);
    // the words being read are not part of what the Coordinator remembers
    expect(runtime.last.inbox.at(-1)).toContain('You have not talked with the owner before.');
    runtime.last.call('reply', { confirm: 'Hallo!' });
    runtime.last.emit({ type: 'idle' });
    await heard;
    expect(board.snapshot().talk.map((t) => [t.said, t.reply])).toEqual([['hallo nochmal', 'Hallo!']]);
    await delivered();
    runtime.last.call('act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    runtime.last.emit({ type: 'idle' });
    await onCard;
    expect(board.events(a.id).map((e) => [e.kind, e.author, e.text])).toEqual([
      ['say', 'owner', 'starte ihn'],
      ['say', 'coordinator', '„Export“ startet.'],
    ]);
  });

  test('words being read when Obeya stopped get a reply that says so, in the sheet and on the card', () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.sheet.add('hallo', '');
    board.sheet.add('starte ihn', '', { card: a.id });
    board.log(a.id, 'say', 'owner', 'starte ihn');
    board.interruptTalk();
    expect(board.snapshot().talk.map((t) => t.reply)).toEqual(['Obeya startete neu, bevor ich das gelesen hatte. Bitte noch einmal.']);
    expect(board.events(a.id).at(-1)).toMatchObject({ kind: 'say', author: 'coordinator', text: 'Obeya startete neu, bevor ich das gelesen hatte. Bitte noch einmal.' });
  });

  test('a new session, after a restart, starts from the stored conversation and the canvas history', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    await say(commander(), 'starte Export', 'act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    board.log(a.id, 'state', 'obeya', 'Agent gestartet auf obeya/export.');
    board.log(a.id, 'activity', 'worker', 'Read src/app.ts');

    // Obeya restarts: a new Commander on the same store
    const { brief } = await say(commander(), 'was habe ich vorhin gestartet?', 'reply', { confirm: '„Export“.' });
    expect(runtime.sessions).toHaveLength(2);
    expect(brief).toContain('Your conversation with the owner before this session');
    expect(brief).toContain('the owner: "starte Export" → you: "„Export“ startet."');
    expect(brief).toContain(`${tag(a)} "Export": new card`);
    expect(brief).toContain(`${tag(a)} "Export": Agent gestartet auf obeya/export.`);
    // the worker's steps are no history the Coordinator needs
    expect(brief).not.toContain('Read src/app.ts');
  });

  test('review cards stand out from tasks titled like reviews, in the card list and the history', async () => {
    const contribution = { url: 'https://github.com/acme/shop/pull/4', number: 4, author: 'alice', title: 'Round totals', canModify: true };
    const review = board.create({ title: 'PR #4: Round totals', x: 0, y: 0 });
    board.work(review.id, { contribution: JSON.stringify(contribution) });
    const task = board.create({ title: 'Review PR #3', x: 0, y: 0 });
    const { brief } = await say(commander(), 'was liegt an?', 'reply', { confirm: 'Zwei Karten.' });
    expect(brief).toContain('"PR #4: Round totals" (review card for PR #4 by alice)');
    expect(brief).toContain(`${tag(review)} "PR #4: Round totals": new review card for PR #4`);
    expect(brief).toContain(`${tag(task)} "Review PR #3": new card`);
    expect(brief).not.toMatch(/"Review PR #3" \(review card/);
  });

  test('a long session makes way for a fresh one that starts from memory', async () => {
    board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander({ sessionCommands: 2 });
    const one = await say(k, 'eins', 'reply', { confirm: 'Eins.' });
    await say(k, 'zwei', 'reply', { confirm: 'Zwei.' });
    await delivered();
    expect(one.session.closed).toBe(true);
    const three = await say(k, 'drei', 'reply', { confirm: 'Drei.' });
    expect(three.session).not.toBe(one.session);
    expect(three.brief).toContain('the owner: "zwei" → you: "Zwei."');
  });

  test('commands are read one at a time: the next waits until the turn has ended', async () => {
    const k = commander();
    const first = k.hear('eins', {});
    const second = k.hear('zwei', {});
    await delivered();
    const s: FakeSession = runtime.last;
    expect(s.inbox).toHaveLength(1);
    s.call('reply', { confirm: 'Eins.' });
    expect(await first).toEqual({ confirm: 'Eins.', talk: 1 });
    await delivered();
    // the turn is still running: the idle that ends it must not answer the next command
    expect(s.inbox).toHaveLength(1);
    s.emit({ type: 'idle' });
    await delivered();
    expect(s.inbox).toHaveLength(2);
    expect(s.inbox[1]).toContain('"zwei"');
    s.call('reply', { confirm: 'Zwei.' });
    s.emit({ type: 'idle' });
    expect(await second).toEqual({ confirm: 'Zwei.', talk: 2 });
  });
});

describe('the usage limit', () => {
  const hit = "You've hit your session limit · resets 7:20pm (Europe/Berlin)";
  const limited = () => new Commander({ board, runtime, cwd: '/r', execute: (c) => void executed.push(c), delayMs: 20, limitMargin: 10 });
  const lifts = (ms: number) => runtime.last.emit({ type: 'error', message: hit, limit: { resetsAt: Date.now() + ms } });

  test('words an outage kept the Coordinator from reading say so, and are read by themselves when it tries again', async () => {
    board.create({ title: 'Export', x: 0, y: 0 });
    const k = limited();
    const heard = k.hear('starte Export', {});
    await delivered();
    runtime.last.emit({ type: 'error', message: 'Failed to authenticate. API Error: 403 Attention Required! | Cloudflare', limit: { resetsAt: Date.now() + 60, outage: true } });
    const { confirm } = await heard;
    expect(confirm).toStartWith('Claude ist gerade nicht erreichbar, meist eine Störung bei Anthropic (status.claude.com). Ich lese das um ');
    const [x] = board.snapshot().talk;
    expect(x!.heldByOutage).toBe(true);
    // its first try comes after a minute, whatever the session said: each read is a new session
    expect(Date.parse(x!.heldUntil!) - Date.now()).toBeGreaterThan(50_000);
    k.shutdown();
  });

  test('words the limit kept the Coordinator from reading wait and are read by themselves once it lifts; the reply comes with "Undo"', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const notices: Notice[] = [];
    board.onNotice((n) => void notices.push(n));
    const k = limited();
    const heard = k.hear('starte Export', {});
    await delivered();
    const { confirm } = await stillClock(() => (lifts(60), heard));
    expect(confirm).toStartWith('Das Nutzungslimit ist erreicht. Ich lese das um ');
    const [x] = board.snapshot().talk;
    // the sheet says when it reads them, not that it reads them now
    expect(x).toMatchObject({ said: 'starte Export' });
    expect(x!.reply).toBeUndefined();
    expect(x!.heldUntil).toBeString();
    expect(runtime.sessions).toHaveLength(1);

    await until(() => runtime.sessions.length === 2);
    // read now: "is reading …" under them again
    expect(board.snapshot().talk[0]!.heldUntil).toBeUndefined();
    expect(runtime.last.inbox.at(-1)).toContain("the account's usage limit kept you from reading it until now");
    runtime.last.call('act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => notices.length);
    expect(notices[0]).toMatchObject({ text: '„Export“ startet.', undoMs: 20, talk: x!.id });
    expect(notices[0]!.token).toBeString();
    expect(board.snapshot().talk[0]!.reply).toBe('„Export“ startet.');
    await until(() => executed.length);
    expect(executed).toEqual([{ do: 'start', card: board.snapshot().items[0]!.id }]);
  });

  test('held words are read at once when the limit of the Coordinator’s harness here lifts early, not that of another harness or machine', async () => {
    board.create({ title: 'Export', x: 0, y: 0 });
    const k = limited();
    const heard = k.hear('starte Export', {});
    await delivered();
    lifts(3_600_000);
    await heard;
    expect(runtime.sessions).toHaveLength(1);
    k.limitLifted('codex', null);
    k.limitLifted('claude', 'Workhorse');
    await delivered();
    expect(runtime.sessions).toHaveLength(1);
    k.limitLifted('claude', null);
    await until(() => runtime.sessions.length === 2);
    expect(runtime.last.inbox.at(-1)).toContain("the account's usage limit kept you from reading it until now");
    k.shutdown();
  });

  test('later words try the held ones first and, while the limit holds, wait behind them; on a card the wait is said once', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = limited();
    const first = k.hear('hallo', {});
    await delivered();
    lifts(10_000);
    await first;
    // the owner says more before the limit lifts: the held words are tried at once, and the limit still holds
    const second = k.hear('starte ihn', { card: a.id });
    await delivered();
    expect(runtime.sessions).toHaveLength(2);
    expect(runtime.last.inbox.at(-1)).toContain('"hallo"');
    expect((await stillClock(() => (lifts(80), second))).confirm).toStartWith('Das Nutzungslimit ist erreicht.');
    // not tried itself: the limit held the words before it
    expect(runtime.sessions).toHaveLength(2);
    expect(board.snapshot().talk.map((t) => !!t.heldUntil)).toEqual([true]);
    expect(board.sheet.held().map((t) => t.said)).toEqual(['hallo', 'starte ihn']);
    expect(board.events(a.id).map((e) => [e.author, e.text.slice(0, 30)])).toEqual([
      ['owner', 'starte ihn'],
      ['coordinator', 'Das Nutzungslimit ist erreicht'],
    ]);

    // it lifts: read in the order they were said
    await until(() => runtime.sessions.length === 3);
    expect(runtime.last.inbox.at(-1)).toContain('"hallo"');
    runtime.last.call('reply', { confirm: 'Hallo!' });
    runtime.last.emit({ type: 'idle' });
    await until(() => runtime.last.inbox.length === 2);
    expect(runtime.last.inbox.at(-1)).toContain('"starte ihn"');
    runtime.last.call('act', { actions: [{ do: 'start', card: tag(a) }], confirm: '„Export“ startet.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.events(a.id).length === 3);
    expect(board.events(a.id).at(-1)).toMatchObject({ author: 'coordinator', text: '„Export“ startet.' });
    expect(board.sheet.held()).toEqual([]);
  });

  test('held words survive a restart and are read once the limit lifts', async () => {
    const k = limited();
    const heard = k.hear('was läuft?', {});
    await delivered();
    lifts(10_000);
    await heard;
    // Obeya restarts, shortly before the limit lifts: the words are not cut off, and a new Commander reads them
    k.shutdown();
    const [x] = board.sheet.held();
    board.sheet.hold(x!.id, { ...x!.held, until: new Date(Date.now() + 30).toISOString() });
    board.interruptTalk();
    expect(board.snapshot().talk[0]!.reply).toBeUndefined();
    limited().resume();
    await until(() => runtime.sessions.length === 2);
    runtime.last.call('reply', { confirm: 'Nichts.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.snapshot().talk[0]!.reply === 'Nichts.');
    expect(board.sheet.held()).toEqual([]);
  });
});

describe('what the agent of a card passes on from the owner\'s words', () => {
  const DEMO = JSON.stringify({ kind: 'video', dir: '/d', chapters: [], question: 'Alte Projekte nachtragen?' });
  /** A card in each state an agent is on, as `board.work` sets it. */
  const STATES: Record<string, Record<string, string>> = {
    working: { state: 'working' },
    question: { state: 'waiting', need: 'question', detail: JSON.stringify({ question: { text: 'CSV oder Excel?', options: ['CSV', 'Excel'] } }) },
    demo: { state: 'waiting', need: 'demo', demo: DEMO },
    review: { state: 'waiting', need: 'review' },
    inPr: { state: 'inPr' },
    finishing: { state: 'live', workspace: '/w', landed: '{}' },
  };
  const open = (state: string) => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, STATES[state]!);
    return a;
  };
  const said = (id: string) => board.events(id).filter((e) => e.kind === 'say').map((e) => [e.author, e.text]);

  for (const state of ['working', 'question', 'demo', 'review', 'inPr', 'finishing'])
    for (const spoken of [false, true])
      test(`on a card ${state}, ${spoken ? 'spoken' : 'typed'}: Obeya's commands wait for undo; the words do not go back to the agent`, async () => {
        const a = open(state);
        const k = commander();
        // a follow-up, a rule, a stop, an approval: confirmed, and taken back within the window
        const commands: [string, string, Record<string, unknown>[], Command][] = [
          ['mach eine Folgeaufgabe für Excel', 'A follow-up card for Excel', [{ do: 'new_card', card: tag(a), title: 'Excel-Export', body: 'Auch als Excel.' }], { do: 'newCard', title: 'Excel-Export', body: 'Auch als Excel.', start: true, from: a.id, ...(spoken ? { spoken } : {}) }],
          ['Merk dir: Exporte immer mit Kopfzeile', 'Remember: exports always with a header row', [{ do: 'remember', text: 'Exporte immer mit Kopfzeile.' }], { do: 'remember', text: 'Exporte immer mit Kopfzeile.', card: a.id }],
        ];
        // an agent in a pull request is not stopped
        if (state !== 'inPr') commands.push(['halt an', 'Stop me', [{ do: 'stop', card: tag(a) }], { do: 'stop', card: a.id }]);
        if (state === 'demo' || state === 'review') commands.push(['gib frei', 'Approve my work', [{ do: 'approve', card: tag(a) }], { do: 'approve', card: a.id }]);
        for (const [words, request, actions, command] of commands) {
          const heard = k.forward(a.id, request, { text: words, spoken });
          await delivered();
          const s = runtime.last;
          const brief = s.inbox.at(-1)!;
          expect(brief).toContain(`The agent of the open card passes on a request from what the owner told it, asking Obeya for something: "${request}"`);
          expect(brief).toContain(`The owner's own words to it, ${spoken ? 'spoken (speech recognition, may contain errors)' : 'typed (as written, no recognition errors)'}: "${words}"`);
          expect(brief).toContain('The owner has this card open');
          // the agent has the words: nothing goes back to it
          expect(s.call('act', { actions: [{ do: state === 'question' ? 'answer' : 'note', card: tag(a), text: words }], confirm: 'Ok.' })).toContain("reached this card's agent already");
          expect(await s.call('act', { actions, confirm: 'Bestätigt.' })).toContain('Done');
          s.emit({ type: 'idle' });
          const h = await heard;
          expect(h.token).toBeDefined();
          k.arm(h.token!);
          expect(executed).toEqual([]);
          await ran(k);
          expect(executed).toEqual([command]);
          executed = [];
        }
        // the owner's words stand on the card as the agent got them; here only the Coordinator's confirmations
        expect(said(a.id)).toEqual(commands.map(() => ['coordinator', 'Bestätigt.']));
      });

  test("a reply is the agent's answer, and a question about the card itself is not refused as one for its agent", async () => {
    const a = open('working');
    const k = commander();
    const heard = k.forward(a.id, 'How many tasks are running?', { text: 'wie viele Aufgaben laufen gerade?', spoken: true });
    await delivered();
    const s = runtime.last;
    expect(s.call('look_up', { question: 'What does Export change?', card: tag(a), confirm: 'Ich schaue nach.' })).toContain('Done');
    s.emit({ type: 'idle' });
    expect(await heard).toEqual({ confirm: 'Ich schaue nach.', looksUp: true });
  });

  test('without the owner\'s words, the request alone is read', async () => {
    const a = open('working');
    const k = commander();
    const heard = k.forward(a.id, 'Start the card Login');
    await delivered();
    const brief = runtime.last.inbox.at(-1)!;
    expect(brief).toContain('asking Obeya for something: "Start the card Login"');
    expect(brief).not.toContain("The owner's own words");
    runtime.last.call('reply', { confirm: 'Es gibt keine Karte Login.' });
    runtime.last.emit({ type: 'idle' });
    expect(await heard).toEqual({ confirm: 'Es gibt keine Karte Login.' });
  });
});

describe('what the owner says or types to the Coordinator about a card with an agent', () => {
  const open = (state: Record<string, string>) => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, state);
    return a;
  };

  test('the Coordinator learns the language the owner spoke where their words alone may mislead it', async () => {
    board.sheet.add('Mach bitte eine neue Karte für das Release.', 'Gut.');
    const k = commander();
    // „Und Release“, misheard: one English word against the German talk
    const misheard = await say(k, 'And release.', 'reply', { confirm: 'Gut.' });
    expect(misheard.brief).toContain('the owner spoke German until now: they count as German, and your answer and a new card\'s title are in German.');
    const bare = await say(k, 'Release.', 'reply', { confirm: 'Gut.' });
    expect(bare.brief).toContain('(These words tell no language by themselves; the owner spoke German until now.)');
    // words in English tell their own
    const english = await say(k, 'What is planned for the release?', 'reply', { confirm: 'The search.' });
    expect(english.brief).not.toContain('the owner spoke');
  });

  test('the Coordinator learns whether the words were spoken, typed or dictated, and in which field', async () => {
    const source = board.create({ title: 'Login', x: 0, y: 0 });
    const p = board.propose(source.id, { title: 'Export', task: 'CSV', reason: 'Fehlt.', idea: false, questions: [] });
    const k = commander();
    const spoken = await say(k, 'ja', 'reply', { confirm: 'Gut.' });
    expect(spoken.brief).toContain('The owner said (speech recognition, may contain errors): "ja"');
    const heard = k.hear('lieber als Excel', { card: p.id }, [], { typed: true, field: 'revise' });
    await delivered();
    expect(runtime.last.inbox.at(-1)).toContain('The owner typed into the field for what should change in the proposal (as written, no recognition errors): "lieber als Excel"');
    runtime.last.call('reply', { confirm: 'Gut.' });
    runtime.last.emit({ type: 'idle' });
    await heard;
    // dictated into the field, then sent from there: speech recognition, perhaps edited by hand
    const dictated = k.hear('lieber als PDF', { card: p.id }, [], { dictated: true, field: 'revise' });
    await delivered();
    expect(runtime.last.inbox.at(-1)).toContain('The owner dictated into the field for what should change in the proposal (speech recognition, may contain errors; they may have edited it by hand) and sent: "lieber als PDF"');
    runtime.last.call('reply', { confirm: 'Gut.' });
    runtime.last.emit({ type: 'idle' });
    await dictated;
  });

  test('a question about the work of an agent goes to that agent, not to a look-up of main', async () => {
    const a = open({ state: 'waiting', need: 'demo', demo: JSON.stringify({ kind: 'video', dir: '/d', chapters: [] }) });
    const k = commander();
    const question = 'Ist bei Export sichergestellt, dass beim Anhalten alles committed ist?';
    const heard = k.hear(question, {}, [], { typed: true });
    await delivered();
    const s = runtime.last;
    expect(await s.call('look_up', { question, card: tag(a), confirm: 'Ich schaue nach.' })).toContain('Pass the owner\'s words to it with act (feedback)');
    expect(await s.call('act', { actions: [{ do: 'feedback', card: tag(a), text: question }], confirm: 'An den Agenten von „Export“.' })).toContain('Done');
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed[0]).toMatchObject({ do: 'feedback', text: question, spoken: false });
    expect(board.sheet.lookingUp()).toEqual([]);
  });

  test('a note together with a command waits with it', async () => {
    const a = open({ state: 'waiting', need: 'review' });
    const k = commander();
    const heard = k.hear('gib Export frei und sag dem Agenten danke', {});
    await delivered();
    runtime.last.call('act', { actions: [{ do: 'approve', card: tag(a) }, { do: 'note', card: tag(a), text: 'Danke.' }], confirm: 'Freigegeben.' });
    runtime.last.emit({ type: 'idle' });
    const { token } = await heard;
    expect(token).toBeDefined();
    expect(executed).toEqual([]);
    k.arm(token!);
    await ran(k);
    // said about a card, the Coordinator's words stand
    expect(executed).toEqual([{ do: 'approve', card: a.id }, { do: 'note', card: a.id, text: 'Danke.', spoken: true }]);
  });
});

describe('„Merk dir“', () => {
  test('records a rule after the undo window, with the open card as its occasion; undo takes it back', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander({ delayMs: 20 });
    const heard = k.hear('Merk dir: Demos immer mit Ton', { card: a.id });
    await delivered();
    runtime.last.call('act', { actions: [{ do: 'remember', text: 'Demos immer mit Ton.' }], confirm: 'Gemerkt: Demos immer mit Ton.' });
    runtime.last.emit({ type: 'idle' });
    const { token } = await heard;
    k.arm(token!);
    expect(executed).toEqual([]);
    await ran(k);
    expect(executed).toEqual([{ do: 'remember', text: 'Demos immer mit Ton.', card: a.id }]);

    const { heard: again } = await say(k, 'merk dir, nie mehr auf Englisch', 'act', { actions: [{ do: 'remember', text: 'Nie auf Englisch.' }], confirm: 'Gemerkt.' });
    expect(k.undo(again.token!)).toBe(true);
    await new Promise((r) => setTimeout(r, 40));
    expect(executed).toHaveLength(1);
  });

  test('every command brings the rules, numbered; replaces names the rule a new one changes', async () => {
    const k = commander();
    const none = await say(k, 'was gibt es?', 'reply', { confirm: 'Nichts.' });
    expect(none.brief).toContain('The owner has recorded no rules yet.');

    board.addPreference('Beschriftungen: präzise vor kurz.');
    // a proposal the owner has not accepted is no rule yet
    board.proposePreference('Commits auf Englisch.', { quote: 'Commits bitte auf Englisch' });
    const ton = board.addPreference('Demos ohne Ton.');
    const heard = k.hear('merk dir, Demos doch mit Ton', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox.at(-1)).toContain("The owner's rules, which every agent follows (follow them yourself too):\n1. Beschriftungen: präzise vor kurz.\n2. Demos ohne Ton.");
    expect(s.inbox.at(-1)).not.toContain('Commits auf Englisch.');
    expect(s.call('act', { actions: [{ do: 'remember', text: 'Demos mit Ton.', replaces: 3 }], confirm: '…' })).toContain('there is no rule 3');
    expect(s.call('act', { actions: [{ do: 'remember', text: ' ' }], confirm: '…' })).toContain('the rule is missing');
    s.call('act', { actions: [{ do: 'remember', text: 'Demos mit Ton.', replaces: 2 }], confirm: 'Geändert: Demos mit Ton.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'remember', text: 'Demos mit Ton.', replaces: ton }]);
  });

  test('a rule about a repository is filed for its CLAUDE.md; the Coordinator knows the repositories', async () => {
    const k = commander();
    const heard = k.hear('merk dir: in Home Tests immer auf Deutsch', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox.at(-1)).toContain('Repositories on this canvas (the first is the default for a new card): home (Home)');
    expect(s.spec.tools.find((t) => t.name === 'act')!.description).toContain('„CLAUDE.md ergänzen“');
    expect(s.call('act', { actions: [{ do: 'remember', text: 'Tests auf Deutsch.', repos: ['web'] }], confirm: '…' })).toContain('unknown repository web; the canvas has home');
    s.call('act', { actions: [{ do: 'remember', text: 'Tests auf Deutsch.', repos: ['home', 'home'] }], confirm: 'Kommt in die CLAUDE.md von Home.' });
    s.emit({ type: 'idle' });
    const { token, confirm } = await heard;
    expect(confirm).toBe('Kommt in die CLAUDE.md von Home.');
    k.arm(token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'remember', text: 'Tests auf Deutsch.', repos: ['home'] }]);
  });
});

describe('what the owner says to the Coordinator is offered for learning', () => {
  test('a reply and a look-up at once; a command once it runs, not when taken back; words that reach the learner another way not again', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const heard: string[] = [];
    const k = new Commander({
      board,
      runtime,
      cwd: '/r',
      execute: (c) => void executed.push(c),
      delayMs: 0,
      onOwnerInput: (card, kind, text, reply) => heard.push(`${kind}${card ? ` on ${board.item(card)!.title}` : ''}: ${text} → ${reply}`),
    });
    await say(k, 'warum dauert das so lange?', 'reply', { confirm: 'Der Agent wartet auf die Tests.' });
    await say(k, 'was würde der Agent bei Export tun?', 'look_up', { question: 'Was würde der Agent tun?', confirm: 'Ich schaue nach.' });
    expect(heard).toEqual(['talk: warum dauert das so lange? → Der Agent wartet auf die Tests.', 'talk: was würde der Agent bei Export tun? → Ich schaue nach.']);

    const started = k.hear('mach eine Karte für den Import und fang gleich an, Tests immer zuerst', { card: a.id });
    await delivered();
    runtime.last.call('act', { actions: [{ do: 'new_card', title: 'Import', body: 'Import, Tests zuerst', start: true }], confirm: 'Neue Karte „Import“.' });
    runtime.last.emit({ type: 'idle' });
    k.arm((await started).token!);
    expect(heard).toHaveLength(2);
    await ran(k);
    expect(heard[2]).toBe('command on Export: mach eine Karte für den Import und fang gleich an, Tests immer zuerst → Neue Karte „Import“.');

    const { heard: back } = await say(k, 'stopp Export', 'act', { actions: [{ do: 'stop', card: tag(a) }], confirm: '„Export“ angehalten.' });
    k.undo(back.token!);
    // a note reaches the learner through the worker, a rule is one already
    const { heard: note } = await say(k, 'sag Export: immer mit Einheit', 'act', { actions: [{ do: 'note', card: tag(a), text: 'Immer mit Einheit.' }], confirm: 'Weitergegeben.' });
    k.arm(note.token!);
    const { heard: rule } = await say(k, 'merk dir: Demos mit Ton', 'act', { actions: [{ do: 'remember', text: 'Demos mit Ton.' }], confirm: 'Gemerkt.' });
    k.arm(rule.token!);
    await ran(k);
    expect(heard).toHaveLength(3);
    expect(executed.map((c) => c.do)).toEqual(['newCard', 'note', 'remember']);
  });
});

describe("the Coordinator and Obeya's configuration", () => {
  const view = { file: '/h/canvases.json', source: 'file', canvases: [{ name: 'Obeya', repos: [{ path: '/r' }] }], running: ['obeya'] } as unknown as ConfigView;
  const config = {
    view: () => view,
    check: async (input: unknown) => {
      const canvases = input as CanvasConfig[];
      const problems: ConfigProblem[] = canvases.some((c) => c.repos.some((r) => r.path === '/nirgends'))
        ? [{ code: 'notRepo', canvas: 0, repo: 0, detail: '/nirgends is not a git repository' }]
        : [];
      return { canvases, resolved: [], problems };
    },
    checkSaved: () => config.check(view.canvases),
    changed: async (changes: CanvasChange[], deletes?: string[]) => changedCanvases({ canvases: view.canvases, resolved: [] }, changes, deletes),
    // a canvas named Obeya missing from the list counts as left out
    leftOut: async () => (left ? [{ id: 'obeya', name: 'Obeya', atWork: [] as string[] }] : []),
  };
  let left = false;
  const withConfig = () => new Commander({ board, runtime, cwd: '/r', execute: (c) => void executed.push(c), delayMs: 0, config });

  test('reads it for a question and replies', async () => {
    const k = withConfig();
    const heard = k.hear('welche Leinwände gibt es?', {});
    await delivered();
    expect(JSON.parse(await runtime.last.call('config', {}))).toMatchObject({ file: '/h/canvases.json', running: ['obeya'], problems: [] });
    runtime.last.call('reply', { confirm: 'Eine: Obeya.' });
    runtime.last.emit({ type: 'idle' });
    expect(await heard).toEqual({ confirm: 'Eine: Obeya.', talk: 1 });
  });

  test('changes it on the owner\'s word after the undo window; one that does not work goes back to it', async () => {
    const k = withConfig();
    const heard = k.hear('nimm das Repository nirgends dazu', {});
    await delivered();
    const s = runtime.last;
    const bad = [{ name: 'Obeya', repos: [{ path: '/r' }, { path: '/nirgends' }] }];
    expect(await s.call('configure', { canvases: bad, confirm: 'Ok.' })).toContain('/nirgends is not a git repository');
    const good = [{ name: 'Obeya', repos: [{ path: '/r' }, { path: '/r2' }] }];
    await s.call('configure', { canvases: good, confirm: 'Das Repository r2 kommt dazu; Obeya startet danach neu.' });
    s.emit({ type: 'idle' });
    const h = await heard;
    expect(h.confirm).toBe('Das Repository r2 kommt dazu; Obeya startet danach neu.');
    k.arm(h.token!);
    expect(executed).toEqual([]);
    await ran(k);
    expect(executed).toEqual([{ do: 'configure', canvases: good }]);
  });

  test('changes one canvas without the whole list: what is recorded is the change, made to what is saved once it runs', async () => {
    const k = withConfig();
    const heard = k.hear('nimm r2 auf die Leinwand Obeya', {});
    await settle();
    const s = runtime.last;
    expect(await s.call('configure', { changes: [{ canvas: 'Shop', add: [{ path: '/r2' }] }], confirm: 'Ok.' })).toContain('Nothing recorded: no canvas Shop (there are: Obeya)');
    expect(await s.call('configure', { changes: [{ canvas: 'Obeya', add: [{ path: '/nirgends' }] }], confirm: 'Ok.' })).toContain('/nirgends is not a git repository');
    expect(await s.call('configure', { confirm: 'Ok.' })).toContain('Nothing recorded: give changes');
    const changes = [{ canvas: 'Obeya', add: [{ path: '/r2' }] }];
    await s.call('configure', { changes, confirm: 'Das Repository r2 kommt dazu.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'configure', changes }]);
  });

  test('deletes a canvas only where the command names it: one left out otherwise (a rename without its id) records nothing', async () => {
    const k = withConfig();
    const heard = k.hear('nenn die Leinwand Werkstatt', {});
    await delivered();
    const s = runtime.last;
    left = true;
    const renamed = [{ name: 'Werkstatt', repos: [{ path: '/r' }] }];
    expect(await s.call('configure', { canvases: renamed, confirm: 'Umbenannt.' })).toContain('Obeya (id obeya) missing from canvases but not in delete');
    left = false;
    expect(await s.call('configure', { canvases: [{ id: 'obeya', name: 'Werkstatt', repos: [{ path: '/r' }] }], delete: ['obeya'], confirm: 'Umbenannt.' })).toContain('in delete, but still in canvases');
    left = true;
    await s.call('configure', { canvases: renamed, delete: ['obeya'], confirm: 'Obeya wird gelöscht, Werkstatt kommt neu dazu.' });
    left = false;
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'configure', canvases: renamed, deletes: ['obeya'] }]);
  });

  test('without it, the Coordinator has no such tools', async () => {
    commander().warm();
    expect(runtime.last.spec.tools.map((t) => t.name)).not.toContain('configure');
  });
});

describe('work retrospective on request', () => {
  test('runs for the repository the owner names, else the first; an unknown one is refused', async () => {
    board = new Board(store, { id: 'c', name: 'C', repos: [{ id: 'home', name: 'Home', path: '/r', branch: 'main' }, { id: 'app', name: 'App', path: '/o', branch: 'main' }] }, () => ({ docs: [], dirs: [] }));
    const k = commander();
    const heard = k.hear('Mach eine Arbeitsrückschau für App', {});
    await delivered();
    const s = runtime.last;
    expect(s.spec.tools.find((t) => t.name === 'act')!.description).toContain('- work_retro (no card)');
    expect(s.call('act', { actions: [{ do: 'work_retro', repo: 'shop' }], confirm: '…' })).toContain('unknown repository shop');
    s.call('act', { actions: [{ do: 'work_retro', repo: 'app' }, { do: 'work_retro' }], confirm: 'Ich mache die Arbeitsrückschau für App.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([
      { do: 'workRetro', repo: 'app' },
      { do: 'workRetro', repo: 'home' },
    ]);
  });
});

describe('groups by voice', () => {
  test('the Coordinator sees the groups and puts cards into one, takes them out and renames one', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const b = board.create({ title: 'Rabatt', x: 400, y: 0 });
    const g = board.createGroup('Abrechnung', [a.id]);
    const k = commander();
    const heard = k.hear('Rabatt gehört auch zur Abrechnung, und benenne Abrechnung in Billing um', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain(`${tag(a)} [planned] "Export" (group "Abrechnung")`);
    expect(s.inbox[0]).toContain(`${tag(b)} [planned] "Rabatt"\n`);
    expect(s.inbox[0]).toContain('Groups on the canvas: "Abrechnung"');
    expect(s.call('act', { actions: [{ do: 'group', cards: [tag(b)] }], confirm: '…' })).toContain("the group's name is missing");
    expect(s.call('act', { actions: [{ do: 'group', cards: ['K9'], text: 'X' }], confirm: '…' })).toContain('no card K9 on this canvas');
    expect(s.call('act', { actions: [{ do: 'rename_group', group: 'Einkauf', text: 'X' }], confirm: '…' })).toContain('there is no group Einkauf; the canvas has "Abrechnung"');
    s.call('act', {
      actions: [
        { do: 'group', cards: [tag(b)], text: ' Abrechnung ' },
        { do: 'group', card: tag(a), group: 'Neu' },
        { do: 'ungroup', cards: [tag(a), tag(b)] },
        { do: 'rename_group', group: 'abrechnung', text: 'Billing' },
      ],
      confirm: '„Rabatt“ gehört jetzt zur Abrechnung, die Billing heißt.',
    });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([
      { do: 'group', cards: [b.id], name: 'Abrechnung' },
      { do: 'group', cards: [a.id], name: 'Neu' },
      { do: 'ungroup', cards: [a.id, b.id] },
      { do: 'renameGroup', group: g.id, name: 'Billing' },
    ]);
  });

  test('a new card or idea goes into the group the owner names for it', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.createGroup('Routines', [a.id]);
    const k = commander();
    const heard = k.hear('Leg in der Gruppe Routines eine Karte an: jede Woche die Modelle prüfen, und eine Idee dazu', {});
    await delivered();
    const s = runtime.last;
    expect(s.call('act', { actions: [{ do: 'new_card', title: 'X', group: 'x'.repeat(61) }], confirm: '…' })).toContain("a group's name has at most 60 characters");
    s.call('act', {
      actions: [
        { do: 'new_card', title: 'Weekly model check', body: 'jede Woche die Modelle prüfen', group: ' Routines ' },
        { do: 'new_idea', title: 'Cheaper models', body: 'eine Idee dazu', group: 'Routines' },
        { do: 'new_card', title: 'No group', body: '', group: '' },
      ],
      confirm: 'Neue Aufgabe und Idee in Routines.',
    });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed.map((c) => ('group' in c ? c.group : undefined))).toEqual(['Routines', 'Routines', undefined]);
  });
});

describe('merging and deleting planned tasks by voice', () => {
  test('the Coordinator merges planned tasks of one repository nobody has worked on, the first staying, and deletes one; it is refused for others', async () => {
    const a = board.create({ title: 'Login error', x: 0, y: 0 });
    const b = board.create({ title: 'Sign in again', x: 400, y: 0 });
    const c = board.create({ title: 'Same again', x: 800, y: 0 });
    const started = board.create({ title: 'Started', x: 1200, y: 0 });
    board.work(started.id, { state: 'working', branch: 'obeya/started' });
    const stopped = board.create({ title: 'Stopped', x: 1600, y: 0 });
    board.work(stopped.id, { branch: 'obeya/stopped' });
    const k = commander();
    const heard = k.hear('fass Login error und Sign in again zusammen und lösch Same again', {});
    await delivered();
    const s = runtime.last;
    expect(s.spec.tools.find((t) => t.name === 'act')!.description).toContain('- merge:');
    const act = (actions: Record<string, unknown>[]) => s.call('act', { actions, confirm: '…' });
    expect(act([{ do: 'merge', cards: [tag(a)], title: 'X' }])).toContain('at least two cards');
    expect(act([{ do: 'merge', cards: [tag(a), tag(b)] }])).toContain('title is missing');
    expect(act([{ do: 'merge', cards: [tag(a), tag(started)], title: 'X' }])).toContain(`${tag(started)} "Started" is working`);
    expect(act([{ do: 'delete', card: tag(stopped) }])).toContain(`${tag(stopped)} "Stopped" was worked on already`);
    expect(act([{ do: 'delete', cards: [tag(b), tag(c)] }])).toContain('one delete action for each');
    // one Obeya still checks may be deleted, not merged
    const checked = board.create({ title: 'Checked', x: 2000, y: 0 });
    board.work(checked.id, { queue: JSON.stringify({ checking: true, since: '2026-11-21T10:00:00.000Z' }) });
    expect(act([{ do: 'merge', cards: [tag(a), tag(checked)], title: 'X' }])).toContain(`${tag(checked)} "Checked" is with Obeya to start`);
    s.call('act', {
      actions: [
        { do: 'merge', cards: [tag(a), tag(b)], title: ' Sign in again:  when and where ' },
        { do: 'delete', card: tag(c) },
        { do: 'delete', card: tag(checked) },
      ],
      confirm: 'Zusammengeführt und gelöscht.',
    });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([
      { do: 'merge', card: a.id, others: [b.id], title: 'Sign in again: when and where' },
      { do: 'delete', card: c.id },
      { do: 'delete', card: checked.id },
    ]);
  });
});

describe('archiving by voice', () => {
  test('the Coordinator archives the finished cards it names; one the archive does not take is refused with the reason', async () => {
    const a = board.create({ title: 'Footer links', x: 0, y: 0 });
    const b = board.create({ title: 'Old analysis', x: 400, y: 0 });
    const marked = board.create({ title: 'Server move', x: 800, y: 0 });
    const working = board.create({ title: 'Export', x: 1200, y: 0 });
    board.patch(a.id, { state: 'live' });
    board.patch(b.id, { state: 'done' });
    board.patch(marked.id, { state: 'live' });
    board.patch(marked.id, { check: '' });
    board.work(working.id, { state: 'working' });
    const k = commander();
    const heard = k.hear('archiviere alle fertigen Karten', {});
    await delivered();
    const s = runtime.last;
    expect(s.spec.tools.find((t) => t.name === 'act')!.description).toContain('- archive:');
    expect(s.inbox[0]).toContain(`${tag(a)} [live] "Footer links"`);
    expect(s.inbox[0]).toContain(`${tag(b)} [done] "Old analysis"`);
    const act = (actions: Record<string, unknown>[]) => s.call('act', { actions, confirm: '…' });
    expect(act([{ do: 'archive' }])).toContain('name the cards');
    expect(act([{ do: 'archive', cards: [tag(a), tag(working)] }])).toContain(`${tag(working)} does not go into the archive: only a finished or stopped card`);
    expect(act([{ do: 'archive', cards: [tag(marked)] }])).toContain('marked to check by hand');
    s.call('act', { actions: [{ do: 'archive', cards: [tag(a), tag(b)] }], confirm: 'Zwei Karten sind im Archiv.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await ran(k);
    expect(executed).toEqual([{ do: 'archive', cards: [a.id, b.id] }]);
  });
});

describe("wishes for Obeya's makers", () => {
  test('a reply that Obeya cannot do something carries what the owner asked and the answer, for a draft', async () => {
    const k = commander();
    const { heard } = await say(k, 'sortier die Karten nach Datum', 'reply', { confirm: 'Karten nach Datum sortieren kann ich nicht; das gibt es in Obeya nicht.', wish: true });
    expect(heard).toEqual({ confirm: 'Karten nach Datum sortieren kann ich nicht; das gibt es in Obeya nicht.', cannot: true, talk: 1 });
    expect(board.snapshot().talk.at(-1)!.wish).toEqual({ said: 'sortier die Karten nach Datum', answer: 'Karten nach Datum sortieren kann ich nicht; das gibt es in Obeya nicht.' });
  });

  test('a reply for words that are unclear, or that failed just now, offers nothing', async () => {
    const k = commander();
    const { heard } = await say(k, 'mach das Ding da', 'reply', { confirm: 'Welche Aufgabe meinst du?' });
    expect(heard).toEqual({ confirm: 'Welche Aufgabe meinst du?', talk: 1 });
    expect(board.snapshot().talk.at(-1)!.wish).toBeUndefined();
  });

  test('a question looked up is never a wish, even flagged', async () => {
    const k = commander();
    const heard = k.hear('kann Obeya Karten nach Datum sortieren?', {});
    await delivered();
    runtime.last.call('look_up', { question: 'Kann Obeya Karten nach Datum sortieren?', confirm: 'Ich schaue nach.' });
    runtime.last.emit({ type: 'idle' });
    expect(await heard).toEqual({ confirm: 'Ich schaue nach.', talk: 1, looksUp: true });
    expect(board.snapshot().talk.at(-1)!.wish).toBeUndefined();
  });

  test('what the owner wants the makers told opens a draft at once: nothing runs, nothing to take back', async () => {
    const k = commander();
    const { heard } = await say(k, 'Obeya, Feedback: die Leiste soll sich ausblenden lassen', 'act', {
      actions: [{ do: 'wish', text: 'Die Leiste soll sich ausblenden lassen.' }],
      confirm: 'Der Entwurf für die Entwickler ist offen.',
    });
    expect(heard).toEqual({ confirm: 'Der Entwurf für die Entwickler ist offen.', wish: { said: 'Die Leiste soll sich ausblenden lassen.' }, talk: 1 });
    expect(board.snapshot().talk.at(-1)!.wish).toEqual({ said: 'Die Leiste soll sich ausblenden lassen.' });
    await delivered();
    expect(executed).toEqual([]);
  });

  test('a wish beside another action: the other one waits for undo as usual', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    const { heard } = await say(k, 'starte Export und sag den Entwicklern, dass der Start zu lange dauert', 'act', {
      actions: [
        { do: 'start', card: tag(a) },
        { do: 'wish', text: 'Der Start dauert zu lange.' },
      ],
      confirm: '„Export“ startet; der Entwurf für die Entwickler ist offen.',
    });
    expect(heard.token).toBeDefined();
    expect(heard.wish).toEqual({ said: 'Der Start dauert zu lange.' });
    k.arm(heard.token!);
    await ran(k);
    expect(executed.map((c) => c.do)).toEqual(['start']);
  });

  test("a wish without text is sent back", async () => {
    const k = commander();
    const heard = k.hear('Feedback', {});
    await delivered();
    expect(runtime.last.call('act', { actions: [{ do: 'wish' }], confirm: 'Offen.' })).toContain('Nothing recorded');
    runtime.last.call('reply', { confirm: 'Was sollen die Entwickler erfahren?' });
    runtime.last.emit({ type: 'idle' });
    expect((await heard).wish).toBeUndefined();
  });

  test("passed on by a card's agent: the answer on the card carries the flag", async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const k = commander();
    const heard = k.forward(a.id, 'Sort the cards by date.', { text: 'sortier die Karten nach Datum', spoken: true });
    await delivered();
    runtime.last.call('reply', { confirm: 'Das kann Obeya nicht.', wish: true });
    runtime.last.emit({ type: 'idle' });
    expect(await heard).toEqual({ confirm: 'Das kann Obeya nicht.', cannot: true });
    const answer = board.events(a.id).find((e) => e.author === 'coordinator')!;
    expect(answer.wish).toEqual({ said: 'sortier die Karten nach Datum', answer: 'Das kann Obeya nicht.' });
  });
});

describe('snoozing by voice', () => {
  /** 08:00 local, `days` from today, as the assistant names a time. */
  const localDay = (days: number) => {
    const d = new Date(Date.now() + days * 86_400_000);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T08:00`;
  };

  test('„stell das bis morgen früh zurück“ snoozes the card until that local time; wake brings a snoozed one back; the card list says it is snoozed', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'waiting', need: 'question', detail: JSON.stringify({ question: { text: 'CSV?', options: [] } }) });
    const k = commander();
    const next = new Date(Date.now() + 86_400_000);
    const p = (n: number) => String(n).padStart(2, '0');
    const local = `${next.getFullYear()}-${p(next.getMonth() + 1)}-${p(next.getDate())}T08:00`;
    const { heard, brief } = await say(k, 'stell Export bis morgen früh zurück', 'act', { actions: [{ do: 'snooze', card: tag(a), until: local }], confirm: '„Export“ bis morgen 8 Uhr zurückgestellt.' });
    expect(brief).toContain('Now: ');
    k.arm(heard.token!);
    await until(() => executed.length > 0);
    expect(executed).toEqual([{ do: 'snooze', card: a.id, until: new Date(local).toISOString() }]);

    board.snooze(a.id, { until: new Date(local).toISOString(), by: 'owner', waiting: true });
    const back = await say(k, 'hol Export zurück', 'act', { actions: [{ do: 'wake', card: tag(a) }], confirm: '„Export“ ist zurück.' });
    expect(back.brief).toContain('snoozed by the owner until');
    k.arm(back.heard.token!);
    await until(() => executed.length > 1);
    expect(executed[1]).toEqual({ do: 'wake', card: a.id });
  });

  test('„erst am Montag starten“ snoozes a planned card, which the card list then says starts at the time', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const k = commander();
    const monday = localDay(6);
    const { heard } = await say(k, 'Export erst am Montag starten', 'act', { actions: [{ do: 'snooze', card: tag(a), until: monday }], confirm: '„Export“ startet Montag um 8.' });
    k.arm(heard.token!);
    await until(() => executed.length > 0);
    expect(executed).toEqual([{ do: 'snooze', card: a.id, until: new Date(monday).toISOString() }]);
    board.snooze(a.id, { until: new Date(monday).toISOString(), by: 'owner', start: true });
    const { brief } = await say(k, 'was ist mit Export?', 'reply', { confirm: 'Startet Montag.' });
    expect(brief).toContain('it starts then; start or wake starts it now');
  });

  test('„bis er sich meldet“ sets a review card handed over aside until its contributor responds, as the card list then says', async () => {
    const a = board.create({ title: 'PR #5: Export', x: 0, y: 0 });
    board.work(a.id, { state: 'waiting', need: 'demo', contribution: JSON.stringify({ url: 'https://github.com/acme/app/pull/5', number: 5, author: 'amerlander', title: 'Export', canModify: true }) });
    const k = commander();
    const { heard } = await say(k, 'stell das zurück, bis amerlander sich meldet', 'act', { actions: [{ do: 'snooze', card: 'K1', until: 'contributor' }], confirm: '„PR #5“ wartet auf amerlander.' });
    k.arm(heard.token!);
    await until(() => executed.length > 0);
    expect(executed).toEqual([{ do: 'awaitContributor', card: a.id }]);
    board.snooze(a.id, { by: 'owner', waiting: true, contributor: { author: 'amerlander', since: new Date().toISOString() } });
    const { brief: later } = await say(k, 'was ist mit PR 5?', 'reply', { confirm: 'Wartet auf amerlander.' });
    expect(later).toContain('until amerlander, the author of the pull request, responds');
  });

  test('a time that passed or lies more than a year ahead, or a card neither planned, at work nor waiting, is refused', async () => {
    const done = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(done.id, { state: 'live' });
    const planned = board.create({ title: 'Import', x: 0, y: 0 });
    const k = commander();
    const s = k.hear('stell Export zurück', {});
    await delivered();
    const r = runtime.last.call('act', { actions: [{ do: 'snooze', card: tag(done), until: localDay(30) }], confirm: 'x' });
    expect(String(r)).toContain('nothing to snooze');
    expect(String(runtime.last.call('act', { actions: [{ do: 'snooze', card: tag(planned), until: localDay(-1) }], confirm: 'x' }))).toContain('that time has passed');
    // refused before the owner hears a confirmation, not only once the snooze runs
    expect(String(runtime.last.call('act', { actions: [{ do: 'snooze', card: tag(planned), until: localDay(400) }], confirm: 'x' }))).toContain('more than a year ahead');
    runtime.last.call('reply', { confirm: 'Geht nicht.' });
    runtime.last.emit({ type: 'idle' });
    await s;
  });
});

describe('a step the Coordinator takes once a card gets somewhere', () => {
  /** Runs commands as the canvas does: a new card is created, and its id comes back for a wait on it. */
  const making = () =>
    new Commander({
      board,
      runtime,
      cwd: '/r',
      delayMs: 20,
      execute: (c) => {
        executed.push(c);
        if (c.do === 'newCard') return board.create({ title: c.title, x: 0, y: 0 }).id;
      },
    });

  test('it waits on the new card of the same command, and once that is done takes the step up by itself, with "Undo"', async () => {
    const other = board.create({ title: 'Recipes einrichten', x: 0, y: 0 });
    const notices: Notice[] = [];
    board.onNotice((n) => void notices.push(n));
    // the step names cards by their numbers, which stay theirs: it stands as the Coordinator wrote it
    const then = `Start ${tag(other)}, then tell ${tag(other)} “Recipes einrichten” and „Recipes einrichten“ (${tag(other)}).`;
    const k = making();
    const { heard, session } = await say(k, 'Leg eine Aufgabe an, die das Repo erstellt, und dann die Leinwand', 'act', {
      actions: [
        { do: 'new_card', title: 'Repository ~/dev/recipes anlegen', body: 'git init in ~/dev/recipes' },
        { do: 'wait_for', on: 'Repository ~/dev/recipes anlegen', text: then },
      ],
      confirm: 'Neue Aufgabe „Repository ~/dev/recipes anlegen“; sobald sie erledigt ist, starte ich „Recipes einrichten“.',
    });
    expect(session.spec.system).toContain('wait_for in the same act');
    k.arm(heard.token!);
    await until(() => board.snapshot().talk[0]!.waits);
    const card = board.snapshot().items.find((i) => i.title === 'Repository ~/dev/recipes anlegen')!;
    expect(board.snapshot().talk[0]!.waits).toEqual([{ card: card.id, title: card.title, state: 'done' }]);

    // the next command knows what it waits on
    const next = await say(k, 'was läuft?', 'reply', { confirm: 'Das Repository wird angelegt.' });
    expect(next.brief).toContain(`Cards you wait on, to take a step once each gets there (wait_for; stop_waiting drops one):\n- ${tag(card)} "Repository ~/dev/recipes anlegen" until it is done (since `);
    expect(next.brief).toContain(`), then: ${then}\n`);

    // still at work: nothing happens
    board.work(card.id, { state: 'working' });
    k.due(board.snapshot().items);
    expect(board.snapshot().talk).toHaveLength(2);

    board.work(card.id, { state: 'done' });
    k.due(board.snapshot().items);
    // a second look while the step is being taken does not take it twice
    k.due(board.snapshot().items);
    await until(() => runtime.last.inbox.length === 3);
    const brief = runtime.last.inbox.at(-1)!;
    expect(brief).toContain("No words of the owner's this time");
    expect(brief).toContain('the card "Repository ~/dev/recipes anlegen" is done');
    expect(brief).toContain(`to then: ${then}`);
    const [, , after] = board.snapshot().talk;
    // the exchange stands with what became of the card in place of the owner's words
    expect(after).toMatchObject({ said: '', after: { title: card.title, state: 'done', met: 'reached', from: board.snapshot().talk[0]!.id } });
    runtime.last.call('act', { actions: [{ do: 'start', card: tag(other) }], confirm: '„Recipes einrichten“ startet.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => notices.length);
    expect(notices[0]).toMatchObject({ text: '„Recipes einrichten“ startet.', talk: after!.id, undoMs: 20 });
    // decided: it no longer waits
    expect(board.snapshot().talk[0]!.waits).toBeUndefined();
    await until(() => executed.length === 2);
    expect(executed[1]).toEqual({ do: 'start', card: other.id });
    expect(board.snapshot().talk).toHaveLength(3);
    // the owner said none of it: nothing to learn from
    expect(board.history.utterances('2000-01-01', 10).map((u) => u.text)).toEqual(['Leg eine Aufgabe an, die das Repo erstellt, und dann die Leinwand', 'was läuft?']);
  });

  test('a card that no longer gets there wakes it too, to tell the owner; a fresh session remembers the exchange', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const k = making();
    const { heard } = await say(k, 'wenn Export wartet, sag ihm, es soll CSV nehmen', 'act', {
      actions: [{ do: 'wait_for', on: tag(a), state: 'waits_for_owner', text: 'Tell its agent to use CSV (note).' }],
      confirm: 'Sobald „Export“ auf dich wartet, sage ich ihm, es soll CSV nehmen.',
    });
    k.arm(heard.token!);
    await until(() => board.snapshot().talk[0]!.waits);
    expect(board.snapshot().talk[0]!.waits).toEqual([{ card: a.id, title: 'Export', state: 'waitsForOwner' }]);
    board.work(a.id, { state: 'planned', branch: 'obeya/export' });
    k.due(board.snapshot().items);
    await until(() => runtime.last.inbox.length === 2);
    expect(runtime.last.inbox.at(-1)).toContain('the card "Export" was stopped by the owner');
    expect(runtime.last.inbox.at(-1)).toContain('tell the owner with reply');
    runtime.last.call('reply', { confirm: '„Export“ wurde gestoppt; ich habe ihm nichts gesagt.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.snapshot().talk[1]?.reply);

    // after a restart, the new session reads the exchange as one it took up by itself
    const fresh = making();
    const later = await say(fresh, 'und?', 'reply', { confirm: 'Nichts weiter.' });
    expect(later.brief).toContain('the card "Export" was stopped by the owner (planned again), and you took up the step you had waited on it for → you: "„Export“ wurde gestoppt; ich habe ihm nichts gesagt."');
  });

  test('a wait names its new card by title, whatever else the command holds; several steps on one card each stand', async () => {
    const k = making();
    const { heard } = await say(k, 'zwei Aufgaben, und danach je etwas', 'act', {
      actions: [
        { do: 'new_card', title: 'Erste', body: '' },
        { do: 'new_card', title: 'Zweite', body: '' },
        { do: 'wait_for', on: 'erste', text: 'Tell the owner Erste is done.' },
        { do: 'wait_for', on: 'Erste', state: 'waits_for_owner', text: 'Pass on: use CSV.' },
      ],
      confirm: 'Zwei Aufgaben; danach melde ich mich.',
    });
    k.arm(heard.token!);
    await until(() => board.snapshot().talk[0]!.waits?.length === 2);
    const first = board.snapshot().items.find((i) => i.title === 'Erste')!;
    expect(board.snapshot().talk[0]!.waits).toEqual([
      { card: first.id, title: 'Erste', state: 'done' },
      { card: first.id, title: 'Erste', state: 'waitsForOwner' },
    ]);
  });

  test('a card that got done counts as done for a wait until it waits for the owner', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const k = making();
    const { heard } = await say(k, 'wenn Export wartet, sag Bescheid', 'act', { actions: [{ do: 'wait_for', on: tag(a), state: 'waits_for_owner', text: 'Tell the owner.' }], confirm: 'Gut.' });
    k.arm(heard.token!);
    await until(() => board.snapshot().talk[0]!.waits);
    board.work(a.id, { state: 'live' });
    k.due(board.snapshot().items);
    await until(() => runtime.last.inbox.length === 2);
    expect(runtime.last.inbox.at(-1)).toContain('Now the card "Export" is done.');
    expect(board.snapshot().talk[1]!.after).toMatchObject({ state: 'done', met: 'reached' });
  });

  test('the wait stands while the step is read: a restart takes it up again, and dropping it then takes back what was decided', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const b = board.create({ title: 'Login', x: 0, y: 0 });
    board.work(a.id, { state: 'working' });
    const k = making();
    const { heard } = await say(k, 'wenn Export fertig ist, starte Login', 'act', { actions: [{ do: 'wait_for', on: tag(a), text: 'Start „Login“.' }], confirm: 'Mache ich.' });
    k.arm(heard.token!);
    await until(() => board.snapshot().talk[0]!.waits);
    board.work(a.id, { state: 'live' });
    k.due(board.snapshot().items);
    await until(() => runtime.last.inbox.length === 2);
    expect(board.snapshot().talk[0]!.waits).toHaveLength(1);
    // the owner drops it while it is read: the start it decides is taken back
    expect(k.unwait(board.snapshot().talk[0]!.id, a.id)).toBe(true);
    runtime.last.call('act', { actions: [{ do: 'start', card: tag(b) }], confirm: '„Login“ startet.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.snapshot().talk[1]!.undone);
    await delivered();
    expect(executed.filter((c) => c.do === 'start')).toEqual([]);
    expect(b.id).toBeString();
  });

  test('a card there already is refused, and so is a wait that names two cards; stop_waiting and "Stop waiting" drop the step, and it hears of the latter', async () => {
    const a = board.create({ title: 'Export', x: 0, y: 0 });
    const b = board.create({ title: 'Login', x: 0, y: 0 });
    board.work(a.id, { state: 'live' });
    board.work(b.id, { state: 'working' });
    const k = making();
    const s = k.hear('wenn Export fertig ist, starte Login', {});
    await delivered();
    expect(String(runtime.last.call('act', { actions: [{ do: 'wait_for', on: tag(a), text: `start ${tag(b)}` }], confirm: 'x' }))).toContain('is done already: take the step now');
    expect(String(runtime.last.call('act', { actions: [{ do: 'wait_for', on: tag(b) }], confirm: 'x' }))).toContain('the step you take then is missing');
    expect(String(runtime.last.call('act', { actions: [{ do: 'wait_for', card: tag(a), on: tag(b), text: 'start Login' }], confirm: 'x' }))).toContain(`on (${tag(b)}) and card (${tag(a)}) name two cards`);
    expect(String(runtime.last.call('act', { actions: [{ do: 'wait_for', on: 'Gibt es nicht', text: 'x' }], confirm: 'x' }))).toContain('no card Gibt es nicht: give with on the number of the card to wait on');
    expect(String(runtime.last.call('act', { actions: [{ do: 'stop_waiting', card: tag(b) }], confirm: 'x' }))).toContain(`you do not wait on ${tag(b)}`);
    runtime.last.call('act', { actions: [{ do: 'wait_for', on: tag(b), text: 'Tell the owner Login is done.' }], confirm: 'Ich sage dir, wenn Login fertig ist.' });
    runtime.last.emit({ type: 'idle' });
    k.arm((await s).token!);
    await until(() => board.snapshot().talk[0]!.waits);

    const { heard } = await say(k, 'vergiss das mit Login', 'act', { actions: [{ do: 'stop_waiting', on: tag(b) }], confirm: 'Ich warte nicht mehr auf „Login“.' });
    k.arm(heard.token!);
    await until(() => !board.snapshot().talk[0]!.waits);

    const again = await say(k, 'doch, sag Bescheid', 'act', { actions: [{ do: 'wait_for', on: tag(b), text: 'Tell the owner Login is done.' }], confirm: 'Gut.' });
    k.arm(again.heard.token!);
    await until(() => board.snapshot().talk[2]!.waits);
    const talk = board.snapshot().talk[2]!.id;
    expect(k.unwait(talk, 'nope')).toBe(false);
    expect(k.unwait(talk, b.id)).toBe(true);
    expect(board.snapshot().talk[2]!.waits).toBeUndefined();
    const next = await say(k, 'und?', 'reply', { confirm: 'Nichts.' });
    expect(next.brief).toContain('The owner told you to stop waiting on “Login”');
    expect(next.brief).not.toContain('Cards you wait on');
    board.work(b.id, { state: 'live' });
    k.due(board.snapshot().items);
    await delivered();
    expect(board.snapshot().talk).toHaveLength(4);
  });
});

describe('a step the Coordinator takes once it has looked something up', () => {
  /** Runs commands as the canvas does; a question it looks up is answered when the test says. */
  const looking = (asked: number[] = []) =>
    new Commander({
      board,
      runtime,
      cwd: '/r',
      delayMs: 20,
      lookUp: (talk) => void asked.push(talk),
      execute: (c) => {
        executed.push(c);
        if (c.do === 'newCard') return board.create({ title: c.title, x: 0, y: 0 }).id;
      },
    });

  test('a task for each open issue: it looks them up, then creates the tasks itself, with "Undo"', async () => {
    const notices: Notice[] = [];
    board.onNotice((n) => void notices.push(n));
    const asked: number[] = [];
    const k = looking(asked);
    const { session } = await say(k, 'Es gibt drei offene Issues bei GitHub, erstelle für jedes eine eigene Karte.', 'look_up', {
      question: 'Welche Issues sind auf GitHub offen, jeweils mit Nummer, Titel, Link und worum es geht?',
      then: 'Create a task for each open issue, its title from the issue, its body naming the issue with its link.',
      confirm: 'Ich lese die offenen Issues auf GitHub und lege dann für jedes eine Aufgabe an.',
    });
    expect(session.spec.system).toContain('look_up with then');
    const [asking] = board.snapshot().talk;
    expect(asked).toEqual([asking!.id]);
    expect(asking).toMatchObject({ question: 'Welche Issues sind auf GitHub offen, jeweils mit Nummer, Titel, Link und worum es geht?', then: 'Create a task for each open issue, its title from the issue, its body naming the issue with its link.' });
    // no answer yet: nothing to take up
    expect(k.answerIn(asking!.id)).toBe(false);

    board.sheet.answer(asking!.id, '- #27 Skills per „/“ (https://github.com/o/r/issues/27)\n- #25 Freigabe scheitert (https://github.com/o/r/issues/25)', 'coordinator');
    expect(k.answerIn(asking!.id)).toBe(true);
    // a second call while it is taken up takes it up once
    expect(k.answerIn(asking!.id)).toBe(false);
    await until(() => runtime.last.inbox.length === 2);
    const brief = runtime.last.inbox.at(-1)!;
    expect(brief).toContain("No words of the owner's this time");
    expect(brief).toContain('to then: Create a task for each open issue');
    expect(brief).toContain(`The answer A${asking!.id} is in (the owner sees it too): - #27 Skills per „/“`);
    const after = board.snapshot().talk[1]!;
    // the exchange stands without words of the owner's, after the one whose answer came in
    expect(after).toMatchObject({ said: '', answered: asking!.id });
    runtime.last.call('act', {
      actions: [
        { do: 'new_card', title: 'Skills per „/“', body: 'GitHub-Issue #27: https://github.com/o/r/issues/27' },
        { do: 'new_card', title: 'Freigabe scheitert', body: 'GitHub-Issue #25: https://github.com/o/r/issues/25' },
      ],
      confirm: 'Zwei neue Aufgaben: „Skills per „/““ und „Freigabe scheitert“.',
    });
    runtime.last.emit({ type: 'idle' });
    await until(() => notices.length);
    expect(notices[0]).toMatchObject({ text: 'Zwei neue Aufgaben: „Skills per „/““ und „Freigabe scheitert“.', talk: after.id, undoMs: 20 });
    // decided: the step is no longer to take
    expect(board.snapshot().talk[0]!.then).toBeUndefined();
    expect(board.sheet.answeredSteps()).toEqual([]);
    await until(() => executed.length === 2);
    expect(executed.map((c) => c.do === 'newCard' && c.title)).toEqual(['Skills per „/“', 'Freigabe scheitert']);
    // the owner said it once: nothing more to learn from
    expect(board.history.utterances('2000-01-01', 10).map((u) => u.text)).toEqual(['Es gibt drei offene Issues bei GitHub, erstelle für jedes eine eigene Karte.']);

    // a fresh session reads the exchange as one it took up by itself
    const fresh = looking();
    const later = await say(fresh, 'und?', 'reply', { confirm: 'Nichts weiter.' });
    expect(later.brief).toContain(`the answer A${asking!.id} came in, and you took up the step you had looked it up for → you: "Zwei neue Aufgaben`);
  });

  test("on a card, what it did with the answer stands at that answer's end", async () => {
    const card = board.create({ title: 'Agent fragt nach', x: 0, y: 0 });
    const k = looking();
    const heard = k.hear('Warum fragt der Agent nach? Deckt der Vorschlag das ab, nimm ihn an.', { card: card.id });
    await delivered();
    runtime.last.call('look_up', { question: 'Warum fragt der Agent nach?', then: 'Accept and start the proposal if it covers it.', confirm: 'Ich schaue nach und nehme den Vorschlag dann an.' });
    runtime.last.emit({ type: 'idle' });
    await heard;
    const [asking] = board.sheet.latest();
    // the answer stands in the card's conversation, as the look-up delivers it
    board.sheet.answer(asking!.id, 'Der Vorschlag deckt genau das ab.', 'coordinator');
    const answer = board.log(card.id, 'say', 'coordinator', 'Der Vorschlag deckt genau das ab.', { answer: { thread: asking!.id } });
    expect(k.answerIn(asking!.id)).toBe(true);
    await until(() => runtime.last.inbox.length === 2);
    expect(runtime.last.inbox.at(-1)).toContain('stands at the end of the answer the owner has just read');
    runtime.last.call('reply', { confirm: 'Daraufhin nichts angenommen: der Vorschlag ist schon gestartet.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => board.events(card.id).some((e) => e.takesUp !== undefined));
    expect(board.events(card.id).at(-1)).toMatchObject({ kind: 'say', author: 'coordinator', text: 'Daraufhin nichts angenommen: der Vorschlag ist schon gestartet.', takesUp: answer.id });
  });

  test('the tasks of a step it looked up land where the owner was when they asked, also after a restart', async () => {
    const place = { x: 1200, y: -300, view: { x: 800, y: -600, w: 900, h: 700 } };
    const k = looking();
    const heard = k.hear('leg für jedes offene Issue eine Aufgabe an', { place });
    await delivered();
    runtime.last.call('look_up', { question: 'Welche Issues sind offen?', then: 'Create a task for each.', confirm: 'Ich lese nach und lege sie dann an.' });
    runtime.last.emit({ type: 'idle' });
    await heard;
    const [asking] = board.snapshot().talk;
    board.sheet.answer(asking!.id, '#3 Login\n#4 Logout', 'coordinator');
    // the server stops before it takes the step up; the next one takes it up where the owner was
    looking().resume();
    await until(() => runtime.last.inbox.length === 1);
    runtime.last.call('act', { actions: [{ do: 'new_card', title: 'Login' }, { do: 'new_card', title: 'Logout' }], confirm: 'Zwei neue Aufgaben.' });
    runtime.last.emit({ type: 'idle' });
    await until(() => executed.length === 2);
    expect(executed).toMatchObject([
      { do: 'newCard', title: 'Login', place },
      { do: 'newCard', title: 'Logout', place },
    ]);
    expect(board.snapshot().talk[0]!.then).toBeUndefined();
    expect(board.sheet.exchange(asking!.id)!.thenPlace).toBeUndefined();
  });

  test('a question looked up without a step is only answered', async () => {
    const k = looking();
    await say(k, 'welche Issues sind offen?', 'look_up', { question: 'Welche Issues sind offen?', confirm: 'Ich schaue nach.' });
    const [asking] = board.snapshot().talk;
    expect(asking!.then).toBeUndefined();
    board.sheet.answer(asking!.id, 'Zwei.', 'coordinator');
    expect(k.answerIn(asking!.id)).toBe(false);
  });

  test('an answer that came in before a restart, its step not decided, is taken up by the next start', async () => {
    const k = looking();
    await say(k, 'leg für jedes offene Issue eine Aufgabe an', 'look_up', { question: 'Welche Issues sind offen?', then: 'Create a task for each.', confirm: 'Ich lese nach und lege sie dann an.' });
    const [asking] = board.snapshot().talk;
    board.sheet.answer(asking!.id, '#3 Login', 'coordinator');
    expect(board.sheet.answeredSteps().map((x) => x.id)).toEqual([asking!.id]);
    // the server stops before it takes the step up; the next one does
    looking().resume();
    await until(() => runtime.last.inbox.length === 1);
    expect(runtime.last.inbox[0]).toContain('to then: Create a task for each.');
    expect(runtime.last.inbox[0]).toContain('is in (the owner sees it too): #3 Login');
  });
});

describe('other canvases and new repositories', () => {
  test('a new card or idea goes onto another canvas the owner names; one the Obeya does not have is refused with those it has', async () => {
    const k = new Commander({ board, runtime, cwd: '/r', execute: (c) => void executed.push(c), delayMs: 0, canvases: () => [{ id: 'super59', name: 'Super 59' }] });
    const heard = k.hear('leg auf Super 59 eine Aufgabe Termine an', {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox.at(-1)).toContain('Other canvases of this Obeya (new_card and new_idea go there with canvas; reply with canvas shows one to the owner): "Super 59"');
    expect(s.call('act', { actions: [{ do: 'new_idea', title: 'X', canvas: 'Shop' }], confirm: '…' })).toContain('unknown canvas Shop; the other canvases are "Super 59"');
    s.call('act', { actions: [{ do: 'new_card', title: 'Termine', body: 'Termine.', canvas: 'Super 59' }, { do: 'new_idea', title: 'Hier', canvas: 'C' }], confirm: 'Lege „Termine“ auf Super 59 an.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await until(() => executed.length === 2);
    expect(executed[0]).toMatchObject({ do: 'newCard', title: 'Termine', canvas: 'super59' });
    // this canvas by its name is no other one
    expect(executed[1]).not.toHaveProperty('canvas');
  });

  test('„wechsle auf Super 59“ shows that canvas at once, with nothing to take back; one there is not is refused with those there are', async () => {
    const k = new Commander({ board, runtime, cwd: '/r', execute: (c) => void executed.push(c), delayMs: 0, canvases: () => [{ id: 'super59', name: 'Super 59' }] });
    const heard = k.hear('wechsle auf die Leinwand Super 59', {});
    await delivered();
    const s = runtime.last;
    expect(s.call('reply', { confirm: '…', canvas: 'Shop' })).toContain('unknown canvas Shop; the other canvases are "Super 59"');
    expect(s.call('reply', { confirm: '…', canvas: board.canvas.name })).toContain('sees already');
    s.call('reply', { confirm: 'Hier ist Super 59.', canvas: 'super 59' });
    s.emit({ type: 'idle' });
    expect(await heard).toMatchObject({ confirm: 'Hier ist Super 59.', canvas: 'super59' });
    expect((await heard).token).toBeUndefined();
    expect(executed).toEqual([]);
  });

  test('„bau das in einem neuen Repo unter …“ builds an idea, or starts a planned task, in a new repository; a card already at work is refused', async () => {
    const idea = board.create({ idea: true, title: 'Termine', x: 0, y: 0 });
    const task = board.create({ title: 'Export', x: 0, y: 0 });
    board.work(task.id, { state: 'working' });
    const k = commander();
    const heard = k.hear('bau das in einem neuen Repo unter ~/dev/super59', { card: idea.id });
    await delivered();
    const s = runtime.last;
    expect(s.call('act', { actions: [{ do: 'build', card: tag(idea), path: 'dev/super59' }], confirm: '…' })).toContain('give it absolute or from ~');
    expect(s.call('act', { actions: [{ do: 'start', card: tag(task), path: '~/dev/export', own_canvas: false }], confirm: '…' })).toContain('only an idea, or a planned task');
    s.call('act', { actions: [{ do: 'build', card: tag(idea), path: '~/dev/super59' }], confirm: 'Baue es in ~/dev/super59.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await until(() => executed.length);
    expect(executed[0]).toEqual({ do: 'newRepo', card: idea.id, path: '~/dev/super59', canvas: true });
  });

  test('„forke acme/widgets nach … und behebe dort …“ makes the task and starts it in a clone of the project, in one step', async () => {
    const k = commander();
    const heard = k.hear('forke acme/widgets nach ~/dev/widgets und behebe dort die Zählung', {});
    await delivered();
    const s = runtime.last;
    expect(s.call('act', { actions: [{ do: 'new_card', title: 'Zählung', body: 'Behebe die Zählung.', clone_from: 'acme/widgets' }], confirm: '…' })).toContain('go with path');
    expect(s.call('act', { actions: [{ do: 'new_card', title: 'Zählung', body: 'Behebe die Zählung.', path: '~/dev/widgets', start: false }], confirm: '…' })).toContain('starts at once');
    s.call('act', { actions: [{ do: 'new_card', title: 'Zählung', body: 'Behebe die Zählung.', path: '~/dev/widgets', clone_from: 'acme/widgets' }], confirm: 'Forke acme/widgets und behebe die Zählung dort.' });
    s.emit({ type: 'idle' });
    k.arm((await heard).token!);
    await until(() => executed.length);
    expect(executed[0]).toMatchObject({ do: 'newCard', title: 'Zählung', start: true, newRepo: { path: '~/dev/widgets', canvas: true, from: 'acme/widgets' } });
  });
});

describe('card numbers', () => {
  test("a card the owner's words name by number comes with the command though it is not on the canvas; an action takes it by its number", async () => {
    const live = board.create({ title: 'Export', x: 0, y: 0 });
    store.update(live.id, { state: 'live' });
    board.archive([live.id]);
    store.ensureCanvas('site', 'Website');
    const [there] = store.insert([{ canvas_id: 'site', kind: 'task', title: 'Footer', x: 0, y: 0 }]);
    const planned = board.create({ title: 'Login', x: 0, y: 200 });
    const k = commander();
    const heard = k.hear(`Was wurde aus ${tag(live)} und ${tag(there!)}? Und starte K ${planned.number}.`, {});
    await delivered();
    const s = runtime.last;
    expect(s.inbox[0]).toContain("Cards the owner's words name by number that the list leaves out");
    expect(s.inbox[0]).toMatch(new RegExp(`${tag(live)} \\[live[^\\n]*"Export"[^\\n]* — archived`));
    expect(s.inbox[0]).toContain(`${tag(there!)} [planned] "Footer" — on the canvas "Website"`);
    // an archived card or one of another canvas takes no action
    expect(await s.call('act', { actions: [{ do: 'start', card: tag(there!) }], confirm: '…' })).toContain(`no card ${tag(there!)} on this canvas`);
    expect(await s.call('act', { actions: [{ do: 'start', card: `K ${planned.number}` }], confirm: 'Startet „Login“.' })).toContain('Done');
    s.emit({ type: 'idle' });
    expect(await heard).toMatchObject({ confirm: 'Startet „Login“.' });
  });

  test('its memory of exchanges from before cards had numbers says that a K-number said then names another card now', async () => {
    board.sheet.add('archiviere K7', 'K7 „Alt“ ist archiviert.');
    store.setSetting('c', 'card_numbers_since', new Date(Date.now() + 1000).toISOString());
    const { brief } = await say(commander(), 'hallo', 'reply', { confirm: 'Hallo.' });
    expect(brief).toContain("a card's K-number held for one session only, so one said then names another card than the same number now");
  });
});

describe('created card links in replies', () => {
  test('records cards created in the sheet and in an open card log once the undo window passes, resolves remote card lifecycle, and skips undone', async () => {
    store.ensureCanvas('site', 'Website');
    let remoteId = '';
    let remoteShort = '';
    const k = new Commander({
      board,
      runtime,
      cwd: '/r',
      delayMs: 15,
      canvases: () => [{ id: 'site', name: 'Website' }],
      execute: (c) => {
        if (c.do === 'newCard' && c.canvas) {
          const [row] = store.insert([{ canvas_id: c.canvas, kind: 'task', title: c.title, body: c.body, x: 0, y: 0 }]);
          remoteId = row!.id;
          remoteShort = row!.short!;
          return remoteId;
        }
        if (c.do === 'newCard') return board.create({ title: c.title, body: c.body, x: 0, y: 0 }).id;
        if (c.do === 'newIdea') return board.create({ idea: true, title: c.title, body: c.body, x: 0, y: 0 }).id;
      },
    });
    // in Obeya's sheet: a new task and a new idea on this canvas, plus one on another canvas
    const first = await say(k, 'mach Aufgaben', 'act', {
      actions: [
        { do: 'new_card', title: 'Kontrast auf dem Handy', body: 'Buttons kontrastreicher.' },
        { do: 'new_idea', title: 'Dark Mode', body: 'Farben überdenken.' },
        { do: 'new_card', title: 'Startseite', body: 'Neues Bild.', canvas: 'Website' },
      ],
      confirm: 'Neue Aufgabe „Kontrast auf dem Handy“, neue Idee „Dark Mode“ und „Startseite“ auf Website.',
    });
    // before the undo window passes: no links yet
    expect(board.snapshot().talk[0]!.created).toBeUndefined();
    k.arm(first.heard.token!);
    await until(() => board.snapshot().talk[0]!.created?.length === 3);
    const task = board.items().find((i) => i.title === 'Kontrast auf dem Handy')!;
    const idea = board.items().find((i) => i.title === 'Dark Mode')!;
    expect(board.snapshot().talk[0]!.created).toEqual([
      { id: task.id, title: 'Kontrast auf dem Handy' },
      { id: idea.id, title: 'Dark Mode' },
      { id: remoteId, title: 'Startseite', canvas: 'site', short: remoteShort },
    ]);

    // archiving the remote card on the other canvas marks its link gone after refreshLinked
    store.update(remoteId, { archived_at: new Date().toISOString() });
    board.refreshLinked([remoteId]);
    expect(board.snapshot().talk[0]!.created![2]).toEqual({ id: remoteId, title: 'Startseite', gone: true });

    // taken back: nothing created and no links recorded
    const undone = await say(k, 'noch eine', 'act', {
      actions: [{ do: 'new_card', title: 'Abgebrochen', body: '' }],
      confirm: 'Neue Aufgabe „Abgebrochen“.',
    });
    k.arm(undone.heard.token!);
    expect(k.undo(undone.heard.token!)).toBe(true);
    await new Promise((r) => setTimeout(r, 30));
    expect(board.snapshot().talk[1]!.undone).toBe(true);
    expect(board.snapshot().talk[1]!.created).toBeUndefined();

    // with a card open: attached to the coordinator's reply event in that card's log too
    const opened = k.hear('mach eine Folgeaufgabe Export', { card: task.id });
    await delivered();
    runtime.last.call('act', {
      actions: [{ do: 'new_card', title: 'Export', body: 'Export bauen.' }],
      confirm: 'Neue Aufgabe „Export“, der Agent startet.',
    });
    runtime.last.emit({ type: 'idle' });
    const h = await opened;
    k.arm(h.token!);
    await until(() => board.events(task.id).some((e) => e.created?.length === 1));
    const exportCard = board.items().find((i) => i.title === 'Export')!;
    const replyEv = board.events(task.id).find((e) => e.author === 'coordinator' && e.kind === 'say');
    expect(replyEv?.created).toEqual([{ id: exportCard.id, title: 'Export' }]);
  });

  test('persists created card links incrementally even if a later action in the same command fails', async () => {
    const k = new Commander({
      board,
      runtime,
      cwd: '/r',
      delayMs: 0,
      execute: (c) => {
        if (c.do === 'newCard' && c.title === 'Erste') return board.create({ title: c.title, body: '', x: 0, y: 0 }).id;
        throw new Error('boom on second');
      },
    });
    const { heard } = await say(k, 'zwei Aufgaben', 'act', {
      actions: [
        { do: 'new_card', title: 'Erste', body: '' },
        { do: 'new_card', title: 'Zweite', body: '' },
      ],
      confirm: 'Neue Aufgaben „Erste“ und „Zweite“.',
    });
    k.arm(heard.token!);
    await until(() => board.snapshot().talk[0]!.created?.length === 1);
    const first = board.items().find((i) => i.title === 'Erste')!;
    expect(board.snapshot().talk[0]!.created).toEqual([{ id: first.id, title: 'Erste' }]);
  });
});

test('a refusal in a warm chat waits for the owner and resumes the stopped command on the offered model', async () => {
  const k = commander();
  const { session } = await say(k, 'Hello', 'reply', { confirm: 'Hello' });
  session.emit({ type: 'session', id: 'chat' });
  const hearing = k.hear('What is left?', {});
  await delivered();
  session.emit({ type: 'flagged', from: 'claude-opus-5-5', to: 'claude-opus-4-8' });
  session.emit({ type: 'error', message: 'raw refusal' });
  await delivered();
  expect(runtime.sessions).toHaveLength(1);
  const x = board.sheet.exchange((await hearing).talk!)!;
  expect(x.reply).not.toContain('raw refusal');
  k.warm();
  const result = k.hear(x.modelQuestion!.options[0]! + '\n\nJust the titles.', {}, [], { replyTo: { talk: x.id, part: 'said' } });
  await delivered();
  expect(runtime.last.spec).toMatchObject({ resume: 'chat', agent: { harness: 'claude', model: 'claude-opus-4-8' } });
  expect(runtime.last.inbox[0]).toContain('What is left?');
  expect(runtime.last.inbox[0]).toContain('Just the titles.');
  runtime.last.call('reply', { confirm: 'Returns' });
  runtime.last.emit({ type: 'idle' });
  expect((await result).confirm).toBe('Returns');
  expect(board.sheet.exchange(x.id)?.modelQuestion).toBeUndefined();
});

test('without an alternative, the owner can reword a stopped command on the same model', async () => {
  const k = commander();
  const heard = k.hear('Show all tasks', {});
  await delivered();
  runtime.last.emit({ type: 'session', id: 'list' });
  runtime.last.emit({ type: 'flagged', from: 'claude-opus-5-5' });
  runtime.last.emit({ type: 'error', message: 'raw refusal' });
  const talk = (await heard).talk!;
  expect(board.sheet.exchange(talk)?.modelQuestion?.options).toEqual([]);
  const retry = k.hear('Only planned tasks', {}, [], { replyTo: { talk, part: 'said' } });
  await delivered();
  expect(runtime.last.spec.resume).toBe('list');
  expect(runtime.last.spec.agent).toBeUndefined();
  expect(runtime.last.inbox[0]).toContain('Only planned tasks');
  runtime.last.call('reply', { confirm: 'Returns' });
  runtime.last.emit({ type: 'idle' });
  await retry;
});

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConverseEvent, Drafted } from '../core/converse';
import type { Notice } from '../core/types';
import { CanvasRuntime } from './canvas';
import { type ConverseDeps, type Conversation, Conversations } from './converse';
import { ROUTE_CASES, type RouteCardKey, type RouteCase } from './converse-routes';
import { NoUv, type Speaker } from './converse-voice';
import type { Focus } from './commands';
import { Store } from './db';
import { artifact, FakeRuntime, type FakeSession, noForge, plainFolder, removeDir, settle, silentWav, until } from './testing';

let dir: string;
let store: Store;
let runtime: FakeRuntime;
let canvas: CanvasRuntime;
/** The canvases that run, which each knows of. */
let running: CanvasRuntime[];
let notices: Notice[];
/** What the voice spoke, in order. */
let spoken: string[];

const clip = silentWav(0.01).toString('base64');
const voice = (o: Partial<Speaker> = {}): Speaker => ({
  ready: async () => {},
  speak: async (text) => (spoken.push(text), clip),
  rest: () => {},
  stop: () => {},
  ...o,
});
/** Hears what the test put in the recording. */
const transcriber: ConverseDeps['transcriber'] = {
  transcribe: async (path) => {
    const text = readFileSync(path, 'utf8');
    if (text === 'broken') throw new Error('no recognition');
    return { text, doubtful: false };
  },
};

const home = () => (existsSync(join(dir, 'web')) ? join(dir, 'web') : plainFolder(join(dir, 'web')));
const open = async (conversation: 'de' | 'en' = 'en') => {
  const c = await CanvasRuntime.start(
    { name: 'Shop', repos: [{ path: home(), git: false }] },
    { store, home: dir, runtime, forge: noForge, commandDelayMs: 20, language: () => 'en', conversation: () => conversation, canvases: () => running },
  );
  running.push(c);
  return c;
};

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-converse-'));
  store = new Store(':memory:');
  runtime = new FakeRuntime();
  notices = [];
  spoken = [];
  running = [];
  spyOn(console, 'log').mockImplementation(() => {});
  spyOn(console, 'error').mockImplementation(() => {});
  
  canvas = await open();
  canvas.board.onNotice((n) => notices.push(n));
});
const aborts: AbortController[] = [];
afterEach(async () => {
  for (const a of aborts.splice(0)) a.abort();
  canvas.shutdown();
  await removeDir(dir);
});

/** The answerers started, the newest last. */
const answerers = () => runtime.sessions.filter((s) => s.spec.talker);

/** What the page gets and does, as a test drives it: it plays each clip at once, unless told to `listen`. */
class Page {
  events: ConverseEvent[] = [];
  ended = false;
  listening = false;
  /** What plays is not heard. */
  deaf = false;
  private abort = new AbortController();
  private drafts = 0;

  constructor(
    readonly conversations: Conversations,
    readonly id = 'page',
  ) {
    aborts.push(this.abort);
    void this.read(conversations.open(canvas, id, this.abort.signal));
  }

  private async read(res: Response) {
    let rest = '';
    for await (const bytes of res.body!) {
      rest += new TextDecoder().decode(bytes);
      const parts = rest.split('\n\n');
      rest = parts.pop()!;
      for (const p of parts) {
        const e = JSON.parse(p.slice(6)) as ConverseEvent;
        this.events.push(e);
        if (e.type === 'audio' && !this.listening) void this.talk?.signal({ type: 'idle', clip: e.clip, heard: this.deaf ? 0 : e.clip });
      }
    }
    this.ended = true;
  }

  get talk(): Conversation | undefined {
    return this.conversations.of(this.id);
  }
  leave() {
    this.abort.abort();
  }
  of<T extends ConverseEvent['type']>(type: T) {
    return this.events.filter((e): e is ConverseEvent & { type: T } => e.type === type);
  }
  /** What Obeya said so far. */
  said() {
    return this.of('audio').map((e) => e.text);
  }

  /** Until Obeya has said `text`, as the last thing so far. */
  async says(text: string) {
    await until(() => this.said().at(-1) === text);
  }

  /** The owner says `text` and stops for long enough. */
  async say(text: string, focus: Focus = {}, o: { over?: string; length?: number; heard?: number } = {}) {
    this.draft(text, focus, o);
    await this.talk!.signal({ type: 'done', draft: this.drafts });
  }
  /** The owner says `text` and pauses. */
  draft(text: string, focus: Focus = {}, o: { over?: string; length?: number; heard?: number } = {}) {
    void this.talk!.signal({ type: 'speaking' });
    this.talk!.hear(++this.drafts, new Blob([text]), focus, { ended: 0, length: 0, heard: this.of('audio').at(-1)?.clip ?? 0, ...o });
  }
}

/** The answerer writes `text` to its latest message and is done. */
function write(text: string, s: FakeSession = answerers().at(-1)!) {
  s.emit({ type: 'delta', text });
  s.emit({ type: 'idle' });
}
/** The answerer got message number `n` (the first brings the cards). */
const asked = async (n: number, s = () => answerers().at(-1)!) => {
  await until(() => (s()?.inbox.length ?? 0) >= n);
  return s().inbox[n - 1]!;
};

/** A conversation that listens. */
async function converse(o: Partial<ConverseDeps> = {}) {
  const page = new Page(new Conversations({ transcriber, speaker: voice(), ...o }));
  await asked(1);
  write('@none');
  await until(() => page.of('ready').length);
  return page;
}

/** A card whose agent works. */
async function working(title = 'Export') {
  const c = canvas.board.create({ title, x: 0, y: 0 });
  await canvas.repoOf(c.id).workers.start(c.id);
  return { id: c.id, number: c.number, worker: runtime.last };
}
/** A card whose agent handed over. */
async function handed(title = 'Export') {
  const c = await working(title);
  await c.worker.call('ready_for_review', { summary: 'The export writes CSV.', demo: artifact() });
  c.worker.emit({ type: 'idle' });
  await until(() => canvas.board.item(c.id)!.state === 'waiting');
  return c;
}
const coordinator = () => runtime.withTool('act').at(-1)!;
/** The Coordinator decides what it just got. */
async function decides(tool: 'act' | 'reply', args: Record<string, unknown>, n = 1) {
  await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= n);
  coordinator().call(tool, args);
  coordinator().emit({ type: 'idle' });
}

describe('starting', () => {
  test('loads the voice and the answerer with the cards before it says that it listens', async () => {
    canvas.board.create({ title: 'Export', x: 0, y: 0 });
    let loaded = () => {};
    const page = new Page(
      new Conversations({
        transcriber,
        speaker: voice({ ready: (_l, installing) => (installing?.(330), new Promise<void>((r) => (loaded = r))) }),
      }),
    );
    expect(await asked(1)).toContain('Export');
    expect(answerers()[0]!.spec).toMatchObject({ model: 'claude-haiku-5-5', tools: [], talker: true });
    write('@none');
    await settle();
    expect(page.of('installing')).toEqual([{ type: 'installing', mb: 330 }]);
    expect(page.of('ready')).toEqual([]);
    loaded();
    await until(() => page.of('ready').length);
    expect(page.of('ready')[0]).toEqual({ type: 'ready', greeting: { text: 'I’m listening.', wav: clip }, bridge: { text: 'One moment.', wav: clip } });
    expect(spoken).toContain('I’m listening.');
  });

  test('speaks the conversation language', async () => {
    canvas.shutdown();
    canvas = await open('de');
    const languages = new Set<string>();
    await converse({ speaker: voice({ speak: async (text, l) => (languages.add(l), spoken.push(text), clip) }) });
    expect([...languages]).toEqual(['de']);
    expect(spoken).toContain('Ich höre zu.');
    expect(answerers()[0]!.spec.system).toContain('before they said anything, German');
  });

  test('answers in the language the owner speaks, in its voice', async () => {
    const voices: string[] = [];
    const ready: string[] = [];
    const page = await converse({
      speaker: voice({ ready: async (l) => void ready.push(l), speak: async (text, l) => (voices.push(`${l} ${text}`), clip) }),
    });
    expect(answerers()[0]!.spec.system).toContain('the one of their most recent words');
    expect(ready).toEqual(['en']);
    await page.say('Was ist mit dem Export?');
    // the German voice loads while the answer is being written
    expect(ready).toEqual(['en', 'de']);
    expect(await asked(2)).toContain('The owner says (in German): Was ist mit dem Export?');
    write('@say Der Export läuft noch. Export for landlords ist fertig.');
    await page.says('Export for landlords ist fertig.');
    expect(voices).toContain('de Der Export läuft noch.');
    expect(voices).toContain('de Export for landlords ist fertig.');
    // what it says without a model is in German too, and the page's bridge with it
    await until(() => page.of('bridge').length === 2);
    // the English one goes at once, the German one comes once its voice is there
    expect(page.of('bridge')).toEqual([{ type: 'bridge' }, { type: 'bridge', text: 'Moment.', wav: clip }]);
    await page.say('Sag dem Agenten, er soll weitermachen.', { card: (await working()).id });
    await asked(3);
    write('@agent');
    await page.says('Ist weitergegeben.');
    expect(voices).toContain('de Ist weitergegeben.');
    // a word that tells no language changes nothing; English words turn it back
    await page.say('Okay.');
    // the answerer is told the language the talk was in, as such words alone tell it none
    expect(await asked(4)).toContain('The owner says (words that tell no language; the talk was in German until now): Okay.');
    write('@say Gut.');
    await page.says('Gut.');
    expect(voices.at(-1)).toBe('de Gut.');
    await page.say('And what about the login?');
    await asked(5);
    write('@say It waits for you.');
    await page.says('It waits for you.');
    expect(voices.at(-1)).toBe('en It waits for you.');
  });

  test('asks once more where the answer begins in another language than the owner’s words', async () => {
    canvas.board.create({ title: 'Export for the landlords and the tenants is ready', x: 0, y: 0 });
    const page = await converse();
    // the talk was in English until now, which the answerer may go on in
    await page.say('Is the export done?');
    await asked(2);
    write('@say It runs.');
    await page.says('It runs.');
    await page.say('Ich möchte einfach, dass meine Bestätigung nicht mehr überhört wird.');
    const question = await asked(3);
    write('@say The new card for that issue is already running.');
    expect(await asked(4)).toBe(`${question}\n[You began your answer in English; the owner's words are in German: answer in German.]`);
    write('@say Die neue Karte dafür läuft schon.');
    await page.says('Die neue Karte dafür läuft schon.');
    expect(page.said()).not.toContain('The new card for that issue is already running.');
    // a card's title in another language is no other language of the answer
    await page.say('Was ist mit dem Export?');
    await asked(5);
    write('@say Export for the landlords and the tenants is ready ist fertig und wartet auf dich.');
    await page.says('Export for the landlords and the tenants is ready ist fertig und wartet auf dich.');
    expect(answerers()[0]!.inbox).toHaveLength(5);
  });

  test('a word or two that only an "and", "yes" or "no" tells as English keep a German talk in German', async () => {
    const page = await converse();
    await page.say('Mach bitte eine neue Karte für das Release.');
    await asked(2);
    write('@say Mache ich.');
    await page.says('Mache ich.');
    // „Und Release“, misheard
    await page.say('And release.');
    const question = await asked(3);
    expect(question).toContain('The owner says (in German): And release.');
    write('@say Okay, the release.');
    expect(await asked(4)).toBe(`${question}\n[You began your answer in English; the owner's words are in German: answer in German.]`);
    write('@say Gut, das Release.');
    await page.says('Gut, das Release.');
    // a sentence in English turns it
    await page.say('Yes, and what is planned?');
    expect(await asked(5)).toContain('The owner says (in English): Yes, and what is planned?');
  });

  test('tells of an event in the language the talk is in, named with it, asking once more where it began in another', async () => {
    const c = await working();
    const page = await converse();
    await page.say('Benutze bitte Semikolons.', { card: c.id });
    await asked(2);
    write('@agent');
    await page.says('Ist weitergegeben.');
    await c.worker.call('reply', { text: 'It writes semicolons now.' });
    const told = await asked(3);
    // it is told the language of the talk, as what it tells of may be in another
    expect(told).toContain('[event, to tell in German] The agent of “Export” replied');
    write('@say The agent of Export writes semicolons now.');
    expect(await asked(4)).toBe(`${told}\n[You began your answer in English; the talk is in German: answer in German.]`);
    // asked once more, it is not asked a third time
    write('@say The agent writes semicolons now.');
    await page.says('The agent writes semicolons now.');
    expect(answerers()[0]!.inbox).toHaveLength(4);
  });

  test('writes what it says in a language whose voice is still being fetched, and says so', async () => {
    let fetched = () => {};
    const voices: string[] = [];
    const page = await converse({
      speaker: voice({
        ready: (l, installing) => (l === 'de' ? (installing?.(330), new Promise<void>((r) => (fetched = r))) : Promise.resolve()),
        speak: async (text, l) => (voices.push(`${l} ${text}`), clip),
      }),
    });
    await page.say('Was gibt es Neues bei dir?');
    expect(page.of('installing')).toEqual([{ type: 'installing', mb: 330 }]);
    await asked(2);
    write('@say Nichts Neues, alle Karten warten.');
    await page.says('alle Karten warten.');
    // never in the English voice
    expect(page.of('audio').map((e) => [e.text, e.wav])).toEqual([
      ['Nichts Neues,', undefined],
      ['alle Karten warten.', undefined],
    ]);
    expect(voices.filter((v) => v.includes('Karten'))).toEqual([]);
    fetched();
    await until(() => page.of('installed').length);
    await until(() => page.of('bridge').at(-1)?.text === 'Moment.');
    await page.say('Und jetzt?');
    await asked(3);
    write('@say Jetzt höre ich dich auch.');
    await page.says('Jetzt höre ich dich auch.');
    expect(page.of('audio').at(-1)!.wav).toBe(clip);
    expect(voices).toContain('de Jetzt höre ich dich auch.');
  });

  test('words for somebody else in the room leave its language as it was', async () => {
    const voices: string[] = [];
    const page = await converse({ speaker: voice({ speak: async (text, l) => (voices.push(`${l} ${text}`), clip) }) });
    await page.say('Ich komme gleich, ich bin noch am Telefon.');
    await asked(2);
    write('@none');
    await until(() => page.of('nothing').length);
    await page.say('Okay.');
    await asked(3);
    write('@say Fine.');
    await page.says('Fine.');
    await page.say('Read Excel too', { card: (await working()).id });
    await asked(4);
    write('@agent');
    await page.says('Passed on.');
    expect(voices.filter((v) => v.startsWith('de'))).toEqual([]);
  });

  test("a card's title in another language leaves the voice of the sentence, and a yes is answered in its own language", async () => {
    const voices: string[] = [];
    const c = await handed('Die Anmeldung');
    await handed('Import');
    const page = await converse({ speaker: voice({ speak: async (text, l) => (voices.push(`${l} ${text}`), clip) }) });
    await page.say('Approve the login card.');
    await asked(2);
    write(`@approve K${c.number}`);
    await page.says('Shall I really approve “Die Anmeldung”?');
    expect(voices.at(-1)).toBe('en Shall I really approve “Die Anmeldung”?');
    await until(() => page.of('confirm').at(-1)?.question);
    await page.say('Ja, bitte.');
    await until(() => page.said().length > 1);
    expect(page.said().at(-1)).toBe('„Die Anmeldung“ ist freigegeben.');
    expect(voices).toContain('de „Die Anmeldung“ ist freigegeben.');
  });

  test('an answer is made into sound before the fixed sentences made ahead', async () => {
    const calls: string[] = [];
    // the voice makes one sentence at a time, as Kokoro's process does
    let line = Promise.resolve();
    const page = await converse({
      speaker: voice({
        speak: (text, l) => {
          calls.push(`${l} ${text}`);
          const made = line.then(() => Bun.sleep(5)).then(() => clip);
          line = made.then(() => {});
          return made;
        },
      }),
    });
    await until(() => calls.includes('en Taken back.'));
    await page.say('Was ist mit dem Export?');
    await asked(2);
    write('@say Der Export läuft noch.');
    await page.says('Der Export läuft noch.');
    const answer = calls.indexOf('de Der Export läuft noch.');
    // at most the one that was being made when the answer came
    expect(calls.slice(0, answer).filter((c) => c.startsWith('de')).length).toBeLessThanOrEqual(1);
    await until(() => calls.includes('de Ist zurückgenommen.'));
  });

  test('speaks the language the owner spoke on the canvas before, also after a restart', async () => {
    const c = await working();
    // typed in the sheet, then said in an earlier conversation, misheard at the end
    canvas.board.sheet.add('Mach bitte einen neuen Release.', 'Neue Aufgabe „Release“, der Agent startet.');
    canvas.board.sheet.addAloud('Schließe die Karte.', 'Ich mache sie zu.');
    canvas.board.sheet.addAloud('And release.', 'Gut.');
    const ready: string[] = [];
    const page = await converse({ speaker: voice({ ready: async (l) => void ready.push(l), speak: async (text, l) => (spoken.push(`${l} ${text}`), clip) }) });
    // its voice is the only one that loads, before Obeya says that it listens
    expect(ready).toEqual(['de']);
    expect(page.of('ready')[0]).toMatchObject({ greeting: { text: 'Ich höre zu.' }, bridge: { text: 'Moment.' } });
    expect(answerers()[0]!.spec.system).toContain('before they said anything, German');
    // what it tells by itself is in German before the owner says anything
    await page.talk!.signal({ type: 'shown', card: c.id });
    c.worker.call('ask', { question: 'Which delimiter?' });
    expect(await asked(2)).toContain('[event, to tell in German]');
  });

  test("a long first sentence starts with its first clause, never one inside a card's title, and stays in the voice of its language", async () => {
    const voices: string[] = [];
    const page = await converse({ speaker: voice({ speak: async (text, l) => (voices.push(`${l} ${text}`), clip) }) });
    await page.say('Läuft gerade etwas?');
    await asked(2);
    const s = answerers()[0]!;
    // as a model writes it, in pieces, with the title's colon early on
    for (const d of ['@say Ja, die Karte „Live mode:', ' a spoken yes after the question is not heard“ läuft gerade,', ' ihr Agent ist fast fertig.']) s.emit({ type: 'delta', text: d });
    s.emit({ type: 'idle' });
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Ja, die Karte „Live mode: a spoken yes after the question is not heard“ läuft gerade,', 'ihr Agent ist fast fertig.']);
    expect(voices.slice(-2).map((v) => v.slice(0, 3))).toEqual(['de ', 'de ']);
  });

  test('says why it cannot start', async () => {
    const noUv = new Page(new Conversations({ transcriber, speaker: voice({ ready: () => Promise.reject(new NoUv()) }) }));
    await until(() => noUv.ended);
    expect(noUv.events).toEqual([{ type: 'over', why: 'noUv' }]);
    const broken = new Page(new Conversations({ transcriber: { ...transcriber, prepare: () => Promise.reject(new Error('no model')) }, speaker: voice() }));
    await until(() => broken.ended);
    expect(broken.events).toEqual([{ type: 'over', why: 'failed', detail: expect.stringContaining('no model') }]);
  });

  test('a second window takes the conversation over, and the first one’s words no longer count', async () => {
    const page = await converse();
    const second = new Page(page.conversations, 'second');
    await until(() => page.ended);
    expect(page.events.at(-1)).toEqual({ type: 'over', why: 'elsewhere' });
    expect(page.talk).toBeUndefined();
    expect(second.talk).toBeDefined();
    expect(answerers()[0]!.closed).toBe(true);
  });
});

describe('another canvas', () => {
  const other = async (conversation: 'de' | 'en' = 'en') => {
    const c = await CanvasRuntime.start(
      { name: conversation === 'en' ? 'Website' : 'Blog', repos: [{ path: plainFolder(join(dir, `site-${conversation}`)), git: false }] },
      { store, home: dir, runtime, forge: noForge, commandDelayMs: 20, language: () => 'en', conversation: () => conversation, canvases: () => running },
    );
    running.push(c);
    return c;
  };

  test('the conversation goes on there, with its answerer, without a word, and about that canvas’s cards', async () => {
    const page = await converse();
    const site = await other();
    try {
      site.board.create({ title: 'FAQ page', x: 0, y: 0 });
      expect(page.talk!.moveTo(site)).toBe(true);
      page.draft('What is on here?');
      const message = await asked(2);
      expect(message).toContain('“Website”');
      expect(message).toContain('FAQ page');
      write('@say The FAQ page is planned.');
      await page.talk!.signal({ type: 'done', draft: 1 });
      await until(() => page.of('end').length);
      // no new answerer, no new start, nothing said but the answer
      expect(answerers()).toHaveLength(1);
      expect(page.of('ready')).toHaveLength(1);
      expect(page.said()).toEqual(['The FAQ page is planned.']);
      // kept in writing on the canvas it was said on
      expect(site.board.snapshot().talk.at(-1)).toMatchObject({ said: 'What is on here?', reply: 'The FAQ page is planned.' });
      expect(canvas.board.snapshot().talk).toEqual([]);
    } finally {
      site.shutdown();
    }
  });

  test('the owner asks to see it: the conversation goes there with the words that asked, and the page follows', async () => {
    const site = await other();
    try {
      site.board.create({ title: 'FAQ page', x: 0, y: 0 });
      const page = await converse();
      // the answerer knows the canvases there are
      expect(answerers()[0]!.inbox[0]).toContain('[The canvases of this Obeya: “Shop” (shown now), “Website”]');
      page.draft('Switch to the website canvas.');
      await asked(2);
      write('@canvas [Website] Here is the website.');
      await page.talk!.signal({ type: 'done', draft: 1 });
      await until(() => page.of('end').length);
      expect(page.of('canvas')).toEqual([{ type: 'canvas', canvas: site.id, moved: true }]);
      expect(page.said()).toEqual(['Here is the website.']);
      // the page goes along: nothing begins anew
      expect(page.talk!.moveTo(site)).toBe(true);
      page.draft('What is on here?');
      const message = await asked(3);
      expect(message).toContain('[The owner went to the canvas “Website”');
      expect(message).toContain('“Shop”, “Website” (shown now)');
      expect(message).toContain('FAQ page');
      write('@say The FAQ page is planned.');
      await page.talk!.signal({ type: 'done', draft: 2 });
      await until(() => page.of('end').length === 2);
      expect(answerers()).toHaveLength(1);
      expect(page.of('ready')).toHaveLength(1);
      expect(site.board.snapshot().talk.map((x) => x.said)).toEqual(['Switch to the website canvas.', 'What is on here?']);
    } finally {
      site.shutdown();
    }
  });

  test('a canvas there is not is asked about, and the page stays', async () => {
    const site = await other();
    try {
      const page = await converse();
      await page.say('Switch to the blog.');
      await asked(2);
      write('@canvas [Blog] Here is the blog.');
      await until(() => page.of('end').length);
      expect(page.of('canvas')).toEqual([]);
      expect(page.said()).toEqual(['Which canvas do you mean? There is “Website”.']);
      // the one shown already: only the words are said
      await page.say('Show me the shop.');
      await asked(3);
      write('@canvas [Shop] You are on it.');
      await page.says('You are on it.');
      expect(page.of('canvas')).toEqual([]);
    } finally {
      site.shutdown();
    }
  });

  test('where the Coordinator shows it, the conversation goes there as its reply is said', async () => {
    const site = await other();
    try {
      const page = await converse();
      await page.say('Switch to the website canvas and tell me what is there.');
      await asked(2);
      write('@obeya');
      await until(() => (coordinator()?.inbox.length ?? 0) >= 1);
      expect(coordinator().inbox[0]).toContain('reply with canvas shows one');
      expect(coordinator().call('reply', { confirm: 'Here is the blog.', canvas: 'Blog' })).toContain('unknown canvas Blog');
      expect(coordinator().call('reply', { confirm: 'You are on it.', canvas: 'Shop' })).toContain('sees already');
      coordinator().call('reply', { confirm: 'Here is the website.', canvas: 'website' });
      coordinator().emit({ type: 'idle' });
      await page.says('Here is the website.');
      expect(page.of('canvas')).toEqual([{ type: 'canvas', canvas: site.id, moved: true }]);
      expect(page.talk!.moveTo(site)).toBe(true);
    } finally {
      site.shutdown();
    }
  });

  test('begins anew where something is still being said, or the canvas speaks another language', async () => {
    const page = await converse();
    const site = await other();
    const german = await other('de');
    try {
      expect(page.talk!.moveTo(german)).toBe(false);
      page.draft('What is');
      expect(page.talk!.moveTo(site)).toBe(false);
    } finally {
      site.shutdown();
      german.shutdown();
    }
  });
});

describe('what the owner says', () => {
  test('is answered sentence by sentence, and kept in writing', async () => {
    const page = await converse();
    page.draft('What is going on?');
    expect(await asked(2)).toContain('The owner says (in English): What is going on?');
    const s = answerers()[0]!;
    s.emit({ type: 'delta', text: '@say Nothing much. ' });
    s.emit({ type: 'delta', text: 'All cards are ' });
    await settle();
    // spoken ahead, but nobody knows yet whether the owner was done
    expect(page.said()).toEqual([]);
    await page.talk!.signal({ type: 'done', draft: 1 });
    await until(() => page.said().length === 1);
    s.emit({ type: 'delta', text: 'done.' });
    s.emit({ type: 'idle' });
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Nothing much.', 'All cards are done.']);
    expect(page.of('heard')).toEqual([{ type: 'heard', turn: 1, text: 'What is going on?' }]);
    expect(canvas.board.snapshot().talk.at(-1)).toMatchObject({ said: 'What is going on?', reply: 'Nothing much. All cards are done.', aloud: 'answered' });
    expect(canvas.board.snapshot().talk.at(-1)!.unread).toBeUndefined();
  });

  test('is one thought when they go on after a pause to think', async () => {
    const page = await converse();
    await page.say('And what about');
    await asked(2);
    await page.say('the export?');
    // what was asked of the first half is cut off
    write('@say Which');
    expect(await asked(3)).toContain('The owner says (in English): And what about the export?');
    write('@say It runs.');
    await until(() => page.said().length);
    await until(() => canvas.board.snapshot().talk.length);
    expect(page.said()).toEqual(['It runs.']);
    expect(canvas.board.snapshot().talk.map((t) => t.said)).toEqual(['And what about the export?']);
  });

  test('counts for nothing when it was a cough, or Obeya itself out of the loudspeakers', async () => {
    const page = await converse();
    await page.say('.');
    await page.say('the export is waiting for you', {}, { over: 'The export is waiting for you.' });
    expect(page.of('nothing')).toHaveLength(2);
    expect(page.of('heard')).toEqual([]);
    expect(answerers()[0]!.inbox).toHaveLength(1);
  });

  test('is asked for again when the recognition failed', async () => {
    const page = await converse();
    await page.say('broken');
    await page.says('That did not work just now, please say it again.');
  });

  test('is never answered with a tool call the answerer wrote as text: it is asked once more', async () => {
    const page = await converse();
    await page.say('Is the side panel answering differently?');
    const question = await asked(2);
    const s = answerers()[0]!;
    // in pieces, as it streams: the markup is clear only once more of it is there
    s.emit({ type: 'delta', text: '<' });
    s.emit({ type: 'delta', text: 'parameter name="tag">@say</parameter> </invoke> Error: invalid parameters for tool — this is a plain-text voice reply, no tool call is needed. ' });
    s.emit({ type: 'delta', text: 'Reply with the tag and spoken text directly.' });
    s.emit({ type: 'idle' });
    expect(await asked(3)).toBe(question);
    write('@say Yes, it is another model.');
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Yes, it is another model.']);
  });

  test('is asked to say it again where the answerer writes markup twice', async () => {
    const page = await converse();
    await page.say('What is going on?');
    await asked(2);
    write('<|channel|>commentary to=functions.say<|message|>{"tag":"@say"}');
    await asked(3);
    write('@say <invoke name="say"><parameter name="text">Nothing.</parameter></invoke>');
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['That did not work just now, please say it again.']);
    expect(answerers()[0]!.inbox).toHaveLength(3);
  });

  test('keeps what was said before the answerer turned to markup, and nothing after it', async () => {
    const page = await converse();
    await page.say('What is going on?');
    await asked(2);
    const s = answerers()[0]!;
    s.emit({ type: 'delta', text: '@say Two cards wait for you. <function_calls> <inv' });
    s.emit({ type: 'delta', text: 'oke name="open">' });
    s.emit({ type: 'delta', text: 'The export is done. ' });
    s.emit({ type: 'idle' });
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Two cards wait for you.']);
    expect(answerers()[0]!.inbox).toHaveLength(2);
  });

  test('is never told where the answerer starts over: a look-up it settles on is made, and its answer said', async () => {
    const c = await working('Rain delay for zone 3');
    const page = await converse();
    await page.say('What is the agent working on here?');
    await asked(2);
    const s = answerers()[0]!;
    s.emit({ type: 'delta', text: `@say K${c.number} is working on “Rain delay for zone 3.” Its agent's current work is not in what I can see, so I'll check its card. ` });
    s.emit({ type: 'delta', text: 'Wait, the tag must be only @say followed by spoken text. Correct response: the question asks what the agent works on; ' });
    s.emit({ type: 'delta', text: `I only know the title and state. Details need the card's text, so use @read K${c.number}.\n\n@read K${c.number}` });
    s.emit({ type: 'idle' });
    expect(await asked(3)).toContain(`[Card K${c.number} “Rain delay for zone 3”, as you asked:`);
    write('@say It skips watering when rain is forecast.');
    await until(() => page.of('end').length);
    expect(page.said()).toEqual([
      `K${c.number} is working on “Rain delay for zone 3.” Its agent's current work is not in what I can see,`,
      "so I'll check its card.",
      'It skips watering when rain is forecast.',
    ]);
  });

  test('keeps what was said before the answerer started over, and does nothing it settles on that changes something', async () => {
    const c = await handed();
    const page = await converse();
    await page.say('What is waiting?');
    await asked(2);
    write(`@say Export waits for you. Oops, I should have used @approve K${c.number}.`);
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Export waits for you.']);
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
    expect(page.of('confirm')).toEqual([]);
    expect(answerers()[0]!.inbox).toHaveLength(2);
  });

  test('is asked once more where the answerer starts over before it said anything', async () => {
    const page = await converse();
    await page.say('What is going on?');
    const question = await asked(2);
    write('@say Correct response: only the tag and spoken text.');
    expect(await asked(3)).toBe(question);
    write('@say Nothing much.');
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Nothing much.']);
  });

  test('goes to the open card’s agent in their own words, and that is said once it is true', async () => {
    const c = await working();
    const page = await converse();
    await page.say('Use semicolons, please', { card: c.id });
    expect(await asked(2)).toContain('Open card: “Export”, its agent listens');
    write('@agent');
    await until(() => page.said().length);
    expect(page.of('sent')).toEqual([{ type: 'sent', turn: 1, title: 'Export' }]);
    expect(page.said()).toEqual(['Passed on.']);
    expect(canvas.board.events(c.id).at(-1)).toMatchObject({ author: 'owner', text: 'Use semicolons, please' });
    // it stands on the card, not in the sheet too
    expect(canvas.board.snapshot().talk).toEqual([]);
    // what the agent answers is told
    await c.worker.call('reply', { text: 'It writes semicolons now.' });
    expect(await asked(3)).toContain('[event, to tell in English] The agent of “Export” replied to what the owner told it (“you” in it is the owner, not the product\'s users): It writes semicolons now.');
  });

  test('can be taken back from an agent that has not read it, without a model', async () => {
    const c = await working();
    const page = await converse();
    await page.say('Use semicolons', { card: c.id });
    await asked(2);
    write('@agent');
    await until(() => page.said().length);
    await page.say('Undo that.');
    await until(() => page.said().length === 2);
    expect(page.said()).toEqual(['Passed on.', 'Taken back.']);
    expect(canvas.board.events(c.id).some((e) => e.text === 'Use semicolons')).toBe(false);
    expect(answerers()[0]!.inbox).toHaveLength(2);
    await page.say('Undo that.');
    await until(() => page.said().length === 3);
    await page.says('There is nothing left to take back.');
  });

  test('taken back leaves alone what was typed after it', async () => {
    const c = await working();
    const page = await converse();
    await page.say('Use semicolons', { card: c.id });
    await asked(2);
    write('@agent');
    await page.says('Passed on.');
    canvas.tell(c.id, 'And add a header', [], false);
    await page.say('Undo that.');
    await page.says('Taken back.');
    expect(canvas.board.events(c.id).filter((e) => e.author === 'owner' && e.unread).map((e) => e.text)).toEqual(['And add a header']);
  });

  test('is not lost when they say more before it was written down, or before an answer came', async () => {
    const slow = Promise.withResolvers<void>();
    let n = 0;
    const page = await converse({
      transcriber: {
        transcribe: async (path) => {
          const text = readFileSync(path, 'utf8');
          if (!n++) await slow.promise;
          return { text, doubtful: false };
        },
      },
    });
    void page.say('Make a card for Excel.');
    void page.say('And one for PDF.', {}, { length: -10_000 });
    slow.resolve();
    await until(() => page.of('heard').length === 2);
    expect(page.of('heard').at(-1)!.text).toBe('Make a card for Excel. And one for PDF.');
    // the answerer is slow: ten seconds later there is still nothing
    await page.say('Thanks.', {}, { length: -20_000 });
    expect(page.of('heard').at(-1)!.text).toBe('Make a card for Excel. And one for PDF. Thanks.');
  });

  test('stays whole while they go on with many pauses', async () => {
    const page = await converse();
    await page.say('Make a card for Excel.');
    // ten seconds later they begin again, pause, and go on
    page.draft('And one', {}, { length: -10_000 });
    await until(() => answerers()[0]!.inbox.length >= 2);
    await settle();
    await page.say('And one for PDF.', {}, { length: -10_000 });
    expect(page.of('heard').at(-1)!.text).toBe('Make a card for Excel. And one for PDF.');
  });

  test('about one card goes to its agent, though they said more on another before it was answered', async () => {
    const [a, b] = [await working('Export'), await working('Import')];
    const page = await converse();
    await page.say('Use semicolons', { card: a.id });
    await asked(2);
    const second = page.say('Read Excel too', { card: b.id });
    await settle();
    write('@agent');
    await second;
    expect(canvas.board.events(a.id).at(-1)).toMatchObject({ author: 'owner', text: 'Use semicolons' });
    expect(await asked(3)).toContain('The owner says (words that tell no language; the talk was in English until now): Read Excel too');
    write('@agent');
    await until(() => canvas.board.events(b.id).at(-1)!.text === 'Read Excel too');
    expect(canvas.board.events(a.id).filter((e) => e.author === 'owner').map((e) => e.text)).not.toContain('Read Excel too');
  });

  test('is answered by nothing while they go on, also where the answerer wrote nothing', async () => {
    const page = await converse();
    page.draft('Could you');
    await asked(2);
    write('');
    await settle();
    expect(page.said()).toEqual([]);
  });

  test('goes out though they say more and more about other cards before it was answered', async () => {
    const [a, b, c] = [await working('Export'), await working('Import'), await working('Login')];
    const page = await converse();
    await page.say('Use semicolons', { card: a.id });
    await asked(2);
    const second = page.say('Read Excel too', { card: b.id });
    await settle();
    page.draft('Ask for a code', { card: c.id });
    await settle();
    write('@agent');
    await second;
    expect(canvas.board.events(a.id).at(-1)).toMatchObject({ author: 'owner', text: 'Use semicolons' });
  });

  test('asks for a yes though an answer to what they said next was begun', async () => {
    const [a, b] = [await handed('Export'), await working('Import')];
    await handed('Report');
    const page = await converse();
    await page.say('Approve the export');
    await asked(2);
    page.draft('How is the import going', { card: b.id });
    write(`@approve K${a.number}`);
    await asked(3);
    write('@say It is being written.');
    await settle();
    await page.talk!.signal({ type: 'done', draft: 2 });
    await page.says('It is being written.');
    expect(page.said()).toEqual(['Shall I really approve “Export”?', 'It is being written.']);
    expect(canvas.board.item(a.id)!.state).toBe('waiting');
  });

  test('that broke off in the middle of a sentence waits for the rest', async () => {
    const page = await converse();
    await page.say('The export should use');
    await asked(2);
    write('@wait');
    await until(() => page.of('end').length);
    expect(page.said()).toEqual([]);
    await page.say('semicolons.', {}, { length: -5000 });
    expect(page.of('heard').at(-1)!.text).toBe('The export should use semicolons.');
  });

  test('that plainly broke off is neither answered nor passed on, and the rest is joined to it', async () => {
    const page = await converse();
    await page.say('Tell that new task that it shall analyze the');
    await until(() => page.of('end').length);
    expect(page.said()).toEqual([]);
    expect(answerers().at(-1)!.inbox).toHaveLength(1);
    expect(canvas.board.snapshot().talk).toEqual([]);
    await page.say('conversations we had so far.', {}, { length: -5000 });
    const message = await asked(2);
    expect(message).toContain(': Tell that new task that it shall analyze the conversations we had so far.');
    // it never read the first half, so nothing was replaced
    expect(message).not.toContain('went on speaking');
    expect(page.of('heard').at(-1)!.text).toBe('Tell that new task that it shall analyze the conversations we had so far.');
  });

  test('is not joined to words that were for somebody else', async () => {
    const page = await converse();
    await page.say('Coffee for me, please');
    await asked(2);
    write('@none');
    await until(() => page.of('nothing').length);
    await page.say('Use semicolons.');
    expect(page.of('heard').at(-1)!.text).toBe('Use semicolons.');
  });

  test('may be a number', async () => {
    const page = await converse();
    await page.say('2.');
    expect(await asked(2)).toContain('The owner says (words that tell no language; the talk was in English until now): 2.');
  });

  test('that is for nobody here leaves no trace', async () => {
    const page = await converse();
    await page.say('Dinner is ready');
    await asked(2);
    write('@none');
    await until(() => page.of('end').length);
    expect(page.of('nothing')).toEqual([{ type: 'nothing', turn: 1 }]);
    expect(page.said()).toEqual([]);
    expect(canvas.board.snapshot().talk).toEqual([]);
  });
});

describe('what the owner wants to see', () => {
  test('opens the card they name, and closes it', async () => {
    const c = await working();
    const page = await converse();
    await page.say('Show me the export');
    await asked(2);
    write(`@open K${c.number} Here it is.`);
    await page.says('Here it is.');
    expect(page.of('open')).toEqual([{ type: 'open', card: c.id }]);
    await page.say('Close it', { card: c.id });
    await asked(3);
    write('@close Closed.');
    await page.says('Closed.');
    expect(page.of('open').at(-1)).toEqual({ type: 'open', card: null });
    // a number that is no card's
    await page.say('Open the other one');
    await asked(4);
    write('@open K999');
    await page.says('Which card do you mean?');
    expect(page.of('open')).toHaveLength(2);
  });

  test('is a card’s task and the last of its conversation: the open card’s with the words, once', async () => {
    const c = canvas.board.create({ title: 'Returns page', body: 'Customers can send back what they ordered within 30 days.', x: 0, y: 0 });
    canvas.board.log(c.id, 'say', 'worker', 'The form is done; the label printing is next.');
    const page = await converse();
    await page.say('How far is it?', { card: c.id });
    const first = await asked(2);
    expect(first).toContain(`[The open card, K${c.number} “Returns page”:\nIts task: Customers can send back what they ordered within 30 days.\nThe last of its conversation:\n- Its agent: The form is done; the label printing is next.]`);
    write('@say The form is done.');
    await page.says('The form is done.');
    await page.say('And then?', { card: c.id });
    expect(await asked(3)).not.toContain('Its task');
    write('@say Label printing.');
    await page.says('Label printing.');
    // once it changed, it is read again
    canvas.board.log(c.id, 'say', 'worker', 'Labels print now.');
    await page.say('And now?', { card: c.id });
    expect(await asked(4)).toContain('- Its agent: Labels print now.');
  });

  test('is read from another card on request, as soon as the answerer asks, before they are done', async () => {
    const c = canvas.board.create({ title: 'Returns page', body: 'Customers can send back what they ordered within 30 days.', x: 0, y: 0 });
    canvas.board.log(c.id, 'say', 'owner', 'Make it 60 days.');
    const page = await converse();
    page.draft('What does the returns card say?');
    expect(await asked(2)).not.toContain('Customers can send back');
    write(`@read K${c.number}`);
    const read = await asked(3);
    expect(read).toContain(`[Card K${c.number} “Returns page”, as you asked:\nIts task: Customers can send back what they ordered within 30 days.\nThe last of its conversation:\n- The owner: Make it 60 days.]`);
    expect(read).toContain('[Answer what the owner said with it.]');
    write('@say Returns within thirty days, and you asked for sixty.');
    await settle();
    // nothing is said before they are done
    expect(page.said()).toEqual([]);
    await page.talk!.signal({ type: 'done', draft: 1 });
    await until(() => page.of('end').length);
    expect(page.said()).toEqual(['Returns within thirty days,', 'and you asked for sixty.']);
    expect(canvas.board.snapshot().talk.at(-1)).toMatchObject({ said: 'What does the returns card say?', reply: 'Returns within thirty days, and you asked for sixty.' });
  });

  test('is read no more than a few times for one answer', async () => {
    const page = await converse();
    await page.say('What do all cards say?');
    for (const n of [2, 3, 4, 5]) {
      await asked(n);
      write('@read K1');
    }
    await page.says('That did not work just now, please say it again.');
    expect(answerers()[0]!.inbox).toHaveLength(5);
    expect(answerers()[0]!.inbox[2]).toContain('There is no card K1 on this canvas');
  });

  test('is how much of the subscription is used, when they ask', async () => {
    const at = new Date().toISOString();
    let fetched = 0;
    const page = await converse({
      usage: async () => (
        fetched++,
        {
          plans: [
            {
              harness: 'claude',
              at,
              limits: [
                { kind: 'session', group: 'session', percent: 42.4, resetsAt: '2026-12-17T18:00:00Z', severity: 'normal' },
                { kind: 'weekly_scoped', group: 'weekly', scope: 'Fable', percent: 7, severity: 'normal' },
              ],
            },
          ],
        }
      ),
    });
    await page.say('How much is left?');
    expect(await asked(2)).not.toContain('42 %');
    expect(fetched).toBe(0);
    write('@usage');
    const numbers = await asked(3);
    expect(numbers).toContain('The subscription Claude Code is logged in with:\n- the five-hour session: 42 % used, starts anew ');
    expect(numbers).toContain('- the week, for Fable alone: 7 % used');
    write('@say More than half of it.');
    await page.says('More than half of it.');
  });

  test('is said to be unknown where there are no numbers', async () => {
    const page = await converse({ usage: async () => null });
    await page.say('How much is left?');
    await asked(2);
    write('@usage');
    expect(await asked(3)).toContain('[The usage of the subscription is not known: Obeya has no numbers for it');
  });
});

describe('an order to the Coordinator', () => {
  const card = { do: 'new_card', title: 'Excel', body: 'Export as Excel.' };

  test('is confirmed by voice and as a notice, with time to take it back in words', async () => {
    const page = await converse();
    await page.say('Make a card for Excel');
    await asked(2);
    write('@obeya');
    await until(() => page.said().length);
    expect(page.said()).toEqual(['One moment, I’ll see to it.']);
    // it only bridges the wait: where the page said "One moment." already, it stays unsaid
    expect(page.of('audio').map((e) => e.hold)).toEqual([true]);
    await decides('act', { actions: [card], confirm: 'New task “Excel”.' });
    expect(coordinator().inbox[0]).toContain('in the conversation mode');
    await until(() => notices.length);
    await page.says('New task “Excel”.');
    expect(notices).toEqual([{ text: 'New task “Excel”.', talk: expect.any(Number), token: expect.any(String), undoMs: expect.any(Number) }]);
    expect(notices[0]!.undoMs).toBeGreaterThan(7000);
    await page.say('Undo');
    await until(() => page.said().includes('Taken back.'));
    expect(canvas.board.items()).toEqual([]);
    // the Coordinator's exchange stands as the Coordinator wrote it
    expect(canvas.board.snapshot().talk[0]).toMatchObject({ said: 'Make a card for Excel', reply: 'New task “Excel”.', aloud: 'command', undone: true });
    // the answerer, which took no part in it, knows too
    await page.say('What is planned?');
    const next = await asked(3);
    expect(next).toContain('[The owner took back “Make a card for Excel”: nothing of it happened');
    expect(next).not.toContain('New task “Excel”');
  });

  test('to push needs a spoken yes; the agent does it then, and Obeya tells how it ended', async () => {
    const page = await converse();
    await page.say('Push main');
    await asked(2);
    write('@obeya');
    await decides('act', { actions: [{ do: 'errand', title: 'Push main', text: 'Push the open commits.' }], confirm: 'I am pushing main.' });
    await page.says('Shall I do this now: Push main?');
    expect(runtime.withTool('answer_owner')).toHaveLength(0);
    await page.say('Yes');
    await until(() => runtime.withTool('answer_owner').length === 1);
    const agent = runtime.withTool('answer_owner')[0]!;
    agent.call('answer_owner', { text: 'Two commits are on GitHub.', outcome: 'done' });
    agent.emit({ type: 'idle' });
    await until(() => answerers()[0]!.inbox.some((m) => m.includes('What the owner asked you to do at once, “Push main”, is done; they can read all of it in Obeya\'s sheet. It says: Two commits are on GitHub.')));
  });

  test('waits while the owner speaks, and then for no longer than it would have', async () => {
    const page = await converse();
    await page.say('Make a card for Excel');
    await asked(2);
    write('@obeya');
    await until(() => page.said().length);
    await decides('act', { actions: [card], confirm: 'New task “Excel”.' });
    await until(() => notices.length);
    const token = notices[0]!.token!;
    const due = () => (canvas.commander as unknown as { waiting: Map<string, { due: number }> }).waiting.get(token)!.due - Date.now();
    for (let i = 0; i < 3; i++) {
      void page.talk!.signal({ type: 'speaking' });
      expect(due()).toBeGreaterThan(60_000);
      void page.talk!.signal({ type: 'quiet' });
    }
    expect(due()).toBeLessThanOrEqual(8010);
  });

  test('happens once its window is over, also where the conversation ended before it was told', async () => {
    const page = await converse();
    await page.say('Make a card for Excel');
    await asked(2);
    write('@obeya');
    await until(() => page.said().length);
    page.leave();
    await decides('act', { actions: [card], confirm: 'New task “Excel”.' });
    await until(() => canvas.board.items().length);
    expect(notices.map((n) => n.text)).toEqual(['New task “Excel”.']);
  });

  test('to approve waits for a yes, whatever the answerer made of it', async () => {
    const c = await handed();
    await handed('Import');
    const page = await converse();
    await page.say('Finish the export');
    await asked(2);
    write('@obeya');
    await decides('act', { actions: [{ do: 'approve', card: `K${c.number}` }], confirm: 'I’ll approve “Export”.' });
    await until(() => page.of('confirm').length);
    expect(page.said().slice(-2)).toEqual(['I’ll approve “Export”.', 'Shall I really approve “Export”?']);
    await Bun.sleep(60);
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
    await page.say('Yes, please.');
    await until(() => canvas.board.item(c.id)!.state !== 'waiting');
    expect(page.of('confirm').at(-1)).toEqual({ type: 'confirm', question: null });
  });
});

describe('screenshots in the field', () => {
  /** A screenshot stored on the canvas, as one pasted into a field: its id. */
  const shot = () => canvas.images.save(new Uint8Array([137, 80, 78, 71, 1, 2, 3]), 'image/png');
  /** Descriptions as the test gives them; what is not there was not described. */
  let shown: Map<string, string>;
  const describe_ = async (id: string) => shown.get(id) ?? null;
  beforeEach(() => (shown = new Map()));
  const field = (page: Page, f: Partial<Drafted> | null) => page.talk!.signal({ type: 'field', field: f && { key: 'card:x', text: '', images: [], ...f } });

  test('the answerer reads what a screenshot shows; the one it takes goes to the agent as an image and leaves the field', async () => {
    const c = await working('CSV export');
    const [a, b] = [shot(), shot()];
    shown.set(a, 'The login page with the error “Session expired”.');
    shown.set(b, 'An Excel sheet with all columns in one cell.');
    const page = await converse({ describe: describe_ });
    await field(page, { key: `card:${c.id}`, images: [a, b] });
    await page.say('The columns all end up in one cell, see the screenshot.', { card: c.id });
    const message = await asked(2);
    expect(message).toContain('Screenshot 1: The login page with the error “Session expired”.');
    expect(message).toContain('Screenshot 2: An Excel sheet with all columns in one cell.');
    write('@agent [2]');
    await page.says('Passed on, with the screenshot.');
    expect(page.of('took')).toEqual([{ type: 'took', turn: expect.any(Number), key: `card:${c.id}`, images: [b] }]);
    expect(page.of('sent').at(-1)).toMatchObject({ title: 'CSV export', shots: 1 });
    const said = canvas.board.events(c.id).find((e) => e.author === 'owner')!;
    expect(said).toMatchObject({ text: 'The columns all end up in one cell, see the screenshot.', images: [b] });
    // the one left stays, and the answerer reads the field anew without the one taken
    await page.say('Thanks.', { card: c.id });
    const next = await asked(3);
    expect(next).toContain('Screenshot 1: The login page');
    expect(next).not.toContain('Excel sheet');
  });

  test('one that the words are not about stays in the field, and the answerer is not told of it again while it stays', async () => {
    const c = await working('CSV export');
    const a = shot();
    shown.set(a, 'A weather app.');
    const page = await converse({ describe: describe_ });
    await field(page, { key: `card:${c.id}`, images: [a] });
    await page.say('Use semicolons instead of commas.', { card: c.id });
    expect(await asked(2)).toContain('Screenshot 1: A weather app.');
    write('@agent');
    await page.says('Passed on.');
    expect(page.of('took')).toEqual([]);
    expect(canvas.board.events(c.id).find((e) => e.author === 'owner')!.images).toBeUndefined();
    await page.say('And quote the fields.', { card: c.id });
    expect(await asked(3)).not.toContain('Screenshot 1');
  });

  test('words wait for the description of a screenshot pasted just before; one that does not come is unknown', async () => {
    const [a, b] = [shot(), shot()];
    let describe = (_: string | null) => {};
    const page = await converse({ describe: (id) => (id === a ? new Promise((r) => (describe = r)) : Promise.resolve(null)) });
    await field(page, { key: 'obeya', images: [a, b] });
    await page.say('What do you see on the screenshot?');
    await Bun.sleep(30);
    expect(answerers()[0]!.inbox).toHaveLength(1);
    describe('A dialog that asks for a password.');
    const message = await asked(2);
    expect(message).toContain("the field of Obeya's side panel");
    expect(message).toContain('Screenshot 1: A dialog that asks for a password.');
    expect(message).toContain('Screenshot 2: Screenshot, content unknown.');
  });

  test('typed words and the quote go to the Coordinator with the screenshot, as an order and as a question', async () => {
    const a = shot();
    shown.set(a, 'An error dialog: “Export failed”.');
    const page = await converse({ describe: describe_ });
    await field(page, { key: 'obeya', text: 'It happens on Safari only.', images: [a] });
    await page.say('Make a card for this bug.');
    const message = await asked(2);
    expect(message).toContain('Typed words: “It happens on Safari only.”');
    write('@obeya [1 text]');
    await page.says('I’ll see to it, with the screenshot.');
    expect(page.of('took').at(-1)).toMatchObject({ key: 'obeya', images: [a], text: 'It happens on Safari only.' });
    await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
    expect(coordinator().inbox[0]).toContain('It happens on Safari only. Make a card for this bug.');
    expect(coordinator().images[0]).toEqual([canvas.images.path(a)!]);
    await decides('reply', { confirm: 'Which card?' });
    await page.says('Which card?');
    // the field is empty now
    await page.say('What is wrong on it?');
    const b = shot();
    shown.set(b, 'A chart with no labels.');
    expect(await asked(3)).toContain("[The owner's field is empty now]");
    write('@say Nothing.');
    await page.says('Nothing.');
    await field(page, { key: 'obeya', images: [b] });
    await page.say('What is wrong on the screenshot?');
    expect(await asked(4)).toContain('Screenshot 1: A chart with no labels.');
    write('@ask [1] Let me look at the screenshot.');
    await page.says('Let me look at the screenshot.');
    await until(() => runtime.withTool('act').some((s) => s.inbox.some((m) => m.includes('What is wrong on the screenshot?'))));
    const asking = runtime.withTool('act').find((s) => s.inbox.some((m) => m.includes('What is wrong on the screenshot?')))!;
    const n = asking.inbox.findIndex((m) => m.includes('What is wrong on the screenshot?'));
    expect(asking.inbox[n]).toContain('as a question');
    expect(asking.images[n]).toEqual([canvas.images.path(b)!]);
  });

  test('one pasted during the conversation goes with the next words passed on, named or not', async () => {
    const [old, a] = [shot(), shot()];
    shown.set(old, 'A calendar app showing next week.');
    shown.set(a, 'A conversation panel: the owner spoke German, Obeya answered in English.');
    const page = await converse({ describe: describe_ });
    // there when the conversation began: the answerer decides
    await field(page, { key: 'obeya', images: [old] });
    await field(page, { key: 'obeya', images: [old, a], pasted: [a] });
    await page.say('What do you see?');
    const message = await asked(2);
    expect(message).toContain('Screenshot 1: A calendar app');
    expect(message).toContain('Screenshot 2 (pasted just now): A conversation panel');
    write('@say A conversation panel.');
    await page.says('A conversation panel.');
    // words answered here leave it pasted; the next ones passed on take it, though the answerer named none
    await page.say('I spoke German here all along and got an English answer. Make the language always right.');
    await asked(3);
    write('@obeya');
    await page.says('I’ll see to it, with the screenshot.');
    expect(page.of('took')).toEqual([{ type: 'took', turn: expect.any(Number), key: 'obeya', images: [a] }]);
    expect(page.of('sent').at(-1)).toMatchObject({ shots: 1 });
    await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
    expect(coordinator().images[0]).toEqual([canvas.images.path(a)!]);
    await decides('reply', { confirm: 'New task.' });
    await page.says('New task.');
    // the page takes it out of the field; the one left is read again, and goes nowhere unnamed
    await field(page, { key: 'obeya', images: [old] });
    await page.say('And make the export faster.');
    const next = await asked(4);
    expect(next).toContain('Screenshot 1: A calendar app');
    expect(next).not.toContain('pasted just now');
    write('@obeya');
    await page.says('One moment, I’ll see to it.');
    expect(page.of('took')).toHaveLength(1);
  });

  test('the field of another card than the one the words were said on goes with none of them', async () => {
    const c = await working('CSV export');
    const other = await working('Login fix');
    const a = shot();
    shown.set(a, 'A spreadsheet with all values in one column.');
    const page = await converse({ describe: describe_ });
    await field(page, { key: `card:${other.id}`, images: [a] });
    await page.say('Look at this.', { card: c.id });
    expect(await asked(2)).not.toContain('Screenshot 1');
    write('@agent [1]');
    await page.says('Passed on.');
    expect(page.of('took')).toEqual([]);
  });

  test('what went to the agent comes back into the field where it was refused, or taken back', async () => {
    const c = await working('CSV export');
    const a = shot();
    const page = await converse({ describe: describe_ });
    await field(page, { key: `card:${c.id}`, text: 'Like this:', images: [a] });
    await page.say('Do it.', { card: c.id });
    await asked(2);
    write('@agent [1 text]');
    await page.says('Passed on, with the screenshot.');
    await page.say('Undo', { card: c.id });
    await page.says('Taken back.');
    expect(page.of('back')).toEqual([{ type: 'back', turn: page.of('took')[0]!.turn, text: 'Like this:' }]);
    // refused: all of the words come back, as spoken words
    const tell = spyOn(canvas, 'tell').mockImplementation(() => {
      throw new Error('no');
    });
    await field(page, { key: `card:${c.id}`, text: 'Like this:', images: [a] });
    await page.say('Do it again.', { card: c.id });
    await asked(3);
    write('@agent [1 text]');
    await page.says('That did not work, sorry.');
    expect(page.of('back').at(-1)).toEqual({ type: 'back', turn: page.of('took').at(-1)!.turn, text: 'Like this: Do it again.', spoken: true });
    tell.mockRestore();
  });
});

describe('a question the answerer cannot answer well', () => {
  test('goes to the Coordinator as a question; the conversation goes on, and its answer is spoken once it comes', async () => {
    const page = await converse();
    await page.say('Why is the export so slow?');
    await asked(2);
    write('@ask Let me find out.');
    await page.says('Let me find out.');
    await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
    expect(coordinator().inbox[0]).toContain('passed it on to you as a question');
    expect(coordinator().inbox[0]).toContain('Why is the export so slow?');
    // nothing is done for a question, whatever the Coordinator makes of it
    expect(coordinator().call('act', { actions: [{ do: 'new_card', title: 'Faster export', body: 'Make it faster.' }], confirm: 'New task.' })).toContain('Nothing recorded');
    expect(coordinator().call('look_up', { question: 'Which rows are read twice?', then: 'Make a task for each.', confirm: 'I’ll look.' })).toContain('Nothing recorded');
    expect(coordinator().call('act', { actions: [{ do: 'wish', text: 'Faster exports.' }], confirm: 'Noted.' })).toContain('Nothing recorded');
    // meanwhile the owner talks on
    await page.say('And what is planned?');
    await asked(3);
    write('@say The search.');
    await page.says('The search.');
    coordinator().call('reply', { confirm: 'It reads every row twice. The fix is on its way.' });
    coordinator().emit({ type: 'idle' });
    await page.says('The fix is on its way.');
    expect(page.said()).toEqual(['Let me find out.', 'The search.', 'It reads every row twice.', 'The fix is on its way.']);
    // only what the answerer says while the Coordinator finds out bridges the wait
    expect(page.of('audio').map((e) => e.hold ?? false)).toEqual([true, false, false, false]);
    expect(canvas.board.items()).toEqual([]);
    expect(notices).toEqual([]);
    // it stands in the sheet as the Coordinator's answer, once
    expect(canvas.board.snapshot().talk.map((x) => [x.said, x.reply])).toEqual([
      ['Why is the export so slow?', 'It reads every row twice. The fix is on its way.'],
      ['And what is planned?', 'The search.'],
    ]);
    // the answerer knows the answer for what the owner asks next
    await page.say('Twice?');
    expect(await asked(4)).toContain('It reads every row twice.');
  });

  test('looked up, it is said once that the answer comes', async () => {
    const page = await converse();
    await page.say('What does the plan say about the export?');
    await asked(2);
    write('@ask Let me check the plan.');
    await page.says('Let me check the plan.');
    await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
    coordinator().call('look_up', { question: 'What does the plan say about the export?', confirm: 'Let me look at the plan.' });
    coordinator().emit({ type: 'idle' });
    await until(() => canvas.board.snapshot().talk.some((x) => x.reply === 'Let me look at the plan.'));
    await settle();
    // the Coordinator's word that it looks it up would be a second one: it stands in writing only
    expect(page.said()).toEqual(['Let me check the plan.']);
    expect(notices).toEqual([]);
    // the answer is told aloud, and nothing pops up above the microphone beside it
    const looker = runtime.withTool('answer_owner').at(-1)!;
    looker.call('answer_owner', { text: 'It writes CSV with semicolons.' });
    looker.emit({ type: 'idle' });
    const told = await asked(3);
    expect(told).toContain('It says: It writes CSV with semicolons.');
    // the answerer knows of the Coordinator's word all the same
    expect(told).toContain('Let me look at the plan.');
    write('@say The plan says it writes CSV with semicolons.');
    await page.says('The plan says it writes CSV with semicolons.');
    expect(notices).toEqual([]);
  });

  test('looked up, what it says meanwhile in another language than the owner’s words goes unsaid', async () => {
    canvas.shutdown();
    canvas = await open('de');
    const page = await converse();
    await page.say('Ah nee, ich meinte die README, die die Nutzer sehen, wenn sie meine GitHub-Seite öffnen.');
    await asked(2);
    write('@ask Let me check what the public README says.');
    // the question goes on all the same, once, and the owner hears that it did in their language
    await page.says('Moment, ich kümmere mich darum.');
    expect(page.said()).toEqual(['Moment, ich kümmere mich darum.']);
    await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
    await settle();
    expect(runtime.withTool('act')).toHaveLength(1);
    expect(runtime.withTool('act')[0]!.inbox).toHaveLength(1);
    expect(answerers()[0]!.inbox).toHaveLength(2);
  });

  test('passed on with no words of the answerer’s, it is said that it was', async () => {
    const page = await converse();
    await page.say('How does the undo window work?');
    await asked(2);
    write('@ask');
    await page.says('One moment, I’ll see to it.');
    expect(page.of('audio').at(-1)!.hold).toBe(true);
    await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
    expect(coordinator().inbox[0]).toContain('as a question');
  });

  test('the answerer knows what it runs on and how fast it was', async () => {
    const page = await converse();
    expect(answerers()[0]!.spec.system).toContain('you run on Claude Haiku 5.5');
    expect(answerers()[0]!.spec.system).toContain('to the Coordinator, the same full model that answers in the side panel');
    await page.say('Hello');
    await asked(2);
    write('@say Hi.');
    await page.says('Hi.');
    await page.talk!.signal({ type: 'sounded', turn: page.of('heard').at(-1)!.turn, ms: 950 });
    // not with every message: only when it asks
    await page.say('How fast is this?');
    expect(await asked(3)).not.toContain('How long the owner waited');
    write('@speed');
    expect(await asked(4)).toMatch(/\[How long the owner waited for your last answers, .*: 0\.95 s \(of it \d\.\d\d s for Haiku to begin writing\)\. /);
  });
});

describe('the routing eval, through the fake answerer', () => {
  /** What the answerer writes for a route, and what then shows that the words went there. */
  const routes: Record<string, { reply: (n?: number) => string; went: (page: Page, c: RouteCase, ids: Record<RouteCardKey, { id: string; worker?: FakeSession }>) => Promise<unknown> }> = {
    say: { reply: () => '@say Sure.', went: (page) => page.says('Sure.') },
    ask: {
      reply: () => '@ask Let me check.',
      went: async (page, c) => {
        await page.says('Let me check.');
        await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
        expect(coordinator().inbox[0]).toContain('as a question');
        expect(coordinator().inbox[0]).toContain(c.said);
      },
    },
    obeya: {
      reply: () => '@obeya',
      went: async (_page, c) => {
        await until(() => (runtime.withTool('act').at(-1)?.inbox.length ?? 0) >= 1);
        expect(coordinator().inbox[0]).toContain(c.said);
        expect(coordinator().inbox[0]).not.toContain('as a question');
      },
    },
    agent: {
      reply: () => '@agent',
      went: async (page, c, ids) => (
        await page.says(c.takes?.shots.length ? 'Passed on, with the screenshot.' : 'Passed on.'),
        expect(canvas.board.events(ids[c.open!].id).some((e) => e.author === 'owner' && e.text === (c.takes?.text ? `${c.field!.text} ${c.said}` : c.said))).toBe(true)
      ),
    },
    approve: { reply: (n) => `@approve K${n}`, went: (page) => until(() => page.said().includes('Approving “Login fix”.')) },
    open: { reply: (n) => `@open K${n} Here it is.`, went: async (page, c, ids) => (await page.says('Here it is.'), expect(page.of('open')).toEqual([{ type: 'open', card: ids[c.card!].id }])) },
    // the canvas shown: only the words are said
    canvas: { reply: () => '@canvas [Shop] Here it is.', went: async (page) => (await page.says('Here it is.'), expect(page.of('canvas')).toEqual([])) },
    usage: { reply: () => '@usage', went: async () => expect(await asked(3)).toContain('The usage of the subscription') },
    read: { reply: (n) => `@read K${n}`, went: async () => expect(await asked(3)).toContain('as you asked') },
    speed: { reply: () => '@speed', went: async () => expect(await asked(3)).toContain('No answer of yours was measured yet') },
    wait: { reply: () => '@wait', went: async (page) => (await until(() => page.of('end').length), expect(page.said()).toEqual([])) },
    none: { reply: () => '@none', went: async (page) => (await until(() => page.of('nothing').length), expect(page.said()).toEqual([])) },
  };

  test.each(ROUTE_CASES.map((c) => [c.said, c] as const))('%s', async (_said, c) => {
    const ids = {
      export: await working('CSV export'),
      login: await handed('Login fix'),
      search: canvas.board.create({ title: 'Search', x: 0, y: 0 }),
    } as Record<RouteCardKey, { id: string; number: number; worker?: FakeSession }>;
    const route = routes[c.routes[0]!]!;
    expect(route).toBeDefined();
    // the field as the case has it: a screenshot stored for each description
    const shots = (c.field?.shots ?? []).map((d) => [canvas.images.save(new Uint8Array([137, 80, 78, 71, Math.random() * 255]), 'image/png'), d] as const);
    const page = await converse({ describe: async (id) => shots.find(([x]) => x === id)?.[1] ?? null });
    if (c.field) {
      const quoted = c.field.quote && c.open ? canvas.board.log(ids[c.open].id, 'question', 'worker', c.field.quote.text).id : undefined;
      const quote = c.field.quote && quoted !== undefined ? { quote: { to: quoted, by: c.field.quote.by, text: c.field.quote.text } } : {};
      await page.talk!.signal({ type: 'field', field: { key: c.open ? `card:${ids[c.open].id}` : 'obeya', text: c.field.text ?? '', images: shots.map(([id]) => id), ...quote } });
    }
    await page.say(c.said, c.open ? { card: ids[c.open].id } : {});
    const message = await asked(2);
    for (const [, d] of shots) expect(message).toContain(d);
    // what of the field goes along, in brackets after the tag
    const t = c.takes;
    const take = t ? ` [${[...t.shots, ...(t.text ? ['text'] : []), ...(t.quote ? ['quote'] : [])].join(' ')}]` : '';
    write(route.reply(ids[c.card ?? 'login'].number).replace(/^(@\w+)/, `$1${take}`));
    await route.went(page, c, ids);
    if (t) expect(page.of('took')).toEqual([expect.objectContaining({ images: t.shots.map((n) => shots[n - 1]![0]), ...(t.text ? { text: c.field!.text } : {}), ...(t.quote ? { quote: expect.any(Number) } : {}) })]);
    else expect(page.of('took')).toEqual([]);
  });
});

test('an order to the Coordinator that would approve and do more is asked for by name, and not done when the card changed', async () => {
  const c = await handed();
  await handed('Import');
  const page = await converse();
  await page.say('Clean up');
  await asked(2);
  write('@obeya');
  await decides('act', { actions: [{ do: 'approve', card: `K${c.number}` }], confirm: 'One. Two. Three. And I approve.' });
  await until(() => page.of('confirm').length);
  // all of it is read out, not the first sentences only
  expect(page.said().slice(-4)).toEqual(['Two.', 'Three.', 'And I approve.', 'Shall I really approve “Export”?']);
  await c.worker.call('ready_for_review', { summary: 'It writes XML now.', demo: artifact() });
  await settle();
  await page.say('Yes');
  await page.says('Something just changed on “Export”, so I did nothing.');
  await settle();
  expect(canvas.board.item(c.id)).toMatchObject({ state: 'waiting' });
  expect(canvas.board.item(c.id)!.approvesAfterReply).toBeUndefined();
});

describe('approving a card that leaves no doubt', () => {
  test('goes without a question where it is the only one waiting for approval', async () => {
    const c = await handed();
    await working('Import');
    const page = await converse({ undoMs: 20 });
    await page.say('Approve the card');
    await asked(2);
    write(`@approve K${c.number}`);
    await page.says('Approving “Export”.');
    await until(() => canvas.board.item(c.id)!.state !== 'waiting');
    expect(page.of('confirm')).toEqual([]);
    expect(page.said()).toEqual(['Approving “Export”.']);
  });

  test('goes without a question for the card open, among others that wait', async () => {
    const c = await handed();
    const other = await handed('Import');
    const page = await converse({ undoMs: 20 });
    await page.say('Approve it', { card: c.id });
    await asked(2);
    write(`@approve K${c.number}`);
    await until(() => canvas.board.item(c.id)!.state !== 'waiting');
    expect(page.of('confirm')).toEqual([]);
    expect(canvas.board.item(other.id)!.state).toBe('waiting');
  });

  test('is taken back with "Undo" while it waits', async () => {
    const c = await handed();
    const page = await converse({ undoMs: 60_000 });
    await page.say('Approve the card');
    await asked(2);
    write(`@approve K${c.number}`);
    await page.says('Approving “Export”.');
    await page.say('Undo');
    await page.says('Taken back.');
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('does not happen to a card that changed before its time was up', async () => {
    const c = await handed();
    const page = await converse({ undoMs: 1500 });
    await page.say('Approve the card');
    await asked(2);
    write(`@approve K${c.number}`);
    await page.says('Approving “Export”.');
    await c.worker.call('ready_for_review', { summary: 'It writes XML now.', demo: artifact() });
    await page.says('Something just changed on “Export”, so I did nothing.');
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('goes without a question where the Coordinator approves the card open', async () => {
    const c = await handed();
    await handed('Import');
    const page = await converse({ undoMs: 20 });
    await page.say('Finish this one', { card: c.id });
    await asked(2);
    write('@obeya');
    await decides('act', { actions: [{ do: 'approve', card: `K${c.number}` }], confirm: 'I’ll approve “Export”.' });
    await page.says('I’ll approve “Export”.');
    await until(() => canvas.board.item(c.id)!.state !== 'waiting');
    expect(page.of('confirm')).toEqual([]);
  });
});

describe('approving, stopping and deleting', () => {
  // another card waits for approval too: which one the owner approves is left to the question
  beforeEach(async () => {
    await handed('Import');
  });

  const asks = async (page: Page, words: string, tag: string) => {
    const n = answerers()[0]!.inbox.length;
    // a question asked before does not count: a new one does
    const before = page.of('confirm').length;
    const ends = page.of('end').length;
    await page.say(words);
    await asked(n + 1);
    write(tag);
    await until(() => (page.of('confirm').length > before && page.of('confirm').at(-1)?.question) || page.of('end').length > ends);
  };

  test('happens after a spoken yes, which no model hears', async () => {
    const c = await handed();
    const page = await converse();
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    expect(page.said()).toEqual(['Shall I really approve “Export”?']);
    expect(page.of('confirm')).toEqual([{ type: 'confirm', question: 'Shall I really approve “Export”?' }]);
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
    await page.say('Yes');
    expect(answerers()[0]!.inbox).toHaveLength(2);
    await page.says('“Export” is approved.');
    expect(canvas.board.item(c.id)!.state).not.toBe('waiting');
    expect(canvas.board.snapshot().talk.map((t) => [t.said, t.reply])).toEqual([
      ['Approve the export', 'Shall I really approve “Export”?'],
      ['Yes', '“Export” is approved.'],
    ]);
  });

  test('waits for the agent where it still reads something, and Obeya does not claim otherwise', async () => {
    const c = await handed();
    canvas.tell(c.id, 'Use semicolons, please.', [], false);
    const page = await converse();
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await page.say('Yes');
    await page.says('All right, doing it.');
    expect(canvas.board.item(c.id)).toMatchObject({ state: 'waiting', approvesAfterReply: 'approve' });
  });

  test('does not happen after a no, other words, or a yes said before the question', async () => {
    const c = await handed();
    const page = await converse();
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await page.say('No, wait');
    await page.says('All right, I’ll leave it.');
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await page.say('What did it change again?');
    expect(await asked(4)).toContain('did not say yes or no');
    write('@say A lot.');
    await until(() => page.said().at(-1) === 'A lot.');
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await page.say('Yes', {}, { heard: 0 });
    expect(await asked(6)).toContain('The owner says (in English): Yes');
    write('@none');
    await settle();
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  /** The owner cuts into the question that is being read out, before its title. */
  const cutsIn = (page: Page, words: string, focus: Focus = {}) => {
    const question = page.of('audio').at(-1)!;
    return page.say(words, focus, { heard: question.clip - 1, over: question.text });
  };

  test('happens after a yes that cuts into the question, where which card it is leaves no doubt', async () => {
    const c = await working();
    const page = await converse();
    page.listening = true;
    await asks(page, 'Stop the export', `@stop K${c.number}`);
    await cutsIn(page, 'Yes');
    await page.says('“Export” is stopped.');
    expect(answerers()[0]!.inbox).toHaveLength(2);
    expect(canvas.board.item(c.id)!.state).not.toBe('working');
  });

  test('asks again where a yes cut in before the title said which of the cards it is', async () => {
    const c = await handed();
    await handed('Import');
    const page = await converse();
    page.listening = true;
    await asks(page, 'Approve it', `@approve K${c.number}`);
    await cutsIn(page, 'Yes');
    await until(() => page.said().length === 2);
    expect(page.said()).toEqual(['Shall I really approve “Export”?', 'Shall I really approve “Export”?']);
    expect(page.of('confirm').at(-1)).toEqual({ type: 'confirm', question: 'Shall I really approve “Export”?' });
    expect(answerers()[0]!.inbox).toHaveLength(2);
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
    // heard to its end this time
    void page.talk!.signal({ type: 'idle', clip: 2, heard: 2 });
    await page.say('Yes');
    await page.says('“Export” is approved.');
    expect(canvas.board.item(c.id)!.state).not.toBe('waiting');
    expect(canvas.board.snapshot().talk.map((t) => [t.said, t.reply])).toEqual([
      ['Approve it', 'Shall I really approve “Export”?'],
      ['Yes', 'Shall I really approve “Export”?'],
      ['Yes', '“Export” is approved.'],
    ]);
  });

  test('takes a no that cuts into the question', async () => {
    const c = await handed();
    await handed('Import');
    const page = await converse();
    page.listening = true;
    await asks(page, 'Approve it', `@approve K${c.number}`);
    await cutsIn(page, 'No');
    await page.says('All right, I’ll leave it.');
    expect(page.of('confirm').at(-1)).toEqual({ type: 'confirm', question: null });
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('is asked for whatever the answerer writes after its tag', async () => {
    const c = await handed();
    const page = await converse();
    await asks(page, 'Approve the export', `@approve K${c.number}\nI will approve the export now. It is done.`);
    expect(page.said()).toEqual(['Shall I really approve “Export”?']);
    await page.say('Yes');
    await page.says('“Export” is approved.');
  });

  test('does not happen when the question was not heard, or the voice failed on it', async () => {
    const c = await handed();
    let fails = false;
    const page = await converse({ speaker: voice({ speak: async (text) => (fails && text.startsWith('Shall') ? Promise.reject(new Error('no voice')) : clip) }) });
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await page.say('Yes', {}, { heard: 0 });
    expect(await asked(3)).toContain('did not say yes or no');
    write('@none');
    fails = true;
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await page.say('Yes');
    expect(await asked(5)).toContain('The owner says (in English): Yes');
    write('@none');
    await settle();
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('is forgotten when no answer comes in time', async () => {
    const c = await handed();
    const page = await converse({ confirmMs: 20 });
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await until(() => page.of('confirm').at(-1)?.question === null);
    await page.say('Yes');
    expect(await asked(3)).toContain('The owner says (in English): Yes');
    write('@none');
    await settle();
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('has its time from when the question was heard, however late the page could tell', async () => {
    const c = await handed();
    const page = await converse({ confirmMs: 5000 });
    page.listening = true;
    await page.say('Approve the export');
    await asked(2);
    write(`@approve K${c.number}`);
    await until(() => page.of('confirm').length);
    void page.talk!.signal({ type: 'idle', clip: 1, heard: 1, ago: 6000 });
    await until(() => page.of('confirm').at(-1)!.question === null);
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('does not happen when the card changed after the question', async () => {
    const c = await handed();
    const page = await converse();
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    await c.worker.call('ready_for_review', { summary: 'It writes XML now.', demo: artifact() });
    await settle();
    await page.say('Yes');
    await page.says('Something just changed on “Export”, so I did nothing.');
    expect(canvas.board.item(c.id)!.state).toBe('waiting');
  });

  test('does not happen to a task that was rewritten after the question', async () => {
    const c = canvas.board.create({ title: 'Export', x: 0, y: 0 });
    const page = await converse();
    await asks(page, 'Delete the export', `@delete K${c.number}`);
    canvas.board.patch(c.id, { body: 'Now something else.' });
    await page.say('Yes, delete it');
    await page.says('Something just changed on “Export”, so I did nothing.');
    expect(canvas.board.item(c.id)).toBeDefined();
  });

  test('is refused for a card it does not fit', async () => {
    const c = await working();
    const page = await converse();
    await asks(page, 'Approve the export', `@approve K${c.number}`);
    expect(page.said()).toEqual(['“Export” is not waiting for your approval right now.']);
    await asks(page, 'Delete the export', `@delete K${c.number}`);
    await until(() => page.said().length === 2);
    await page.says('I can’t delete “Export”, it has been worked on already.');
    await asks(page, 'Stop the other one', '@stop K99');
    await until(() => page.said().length === 3);
    await page.says('Which card do you mean?');
    expect(page.of('confirm')).toEqual([]);
  });

  describe('that an agent passes on from words said aloud', () => {
    /** The owner tells the card's agent something aloud, which it reads as an approval. */
    const passedOn = async (c: Awaited<ReturnType<typeof handed>>) => {
      const result = c.worker.call('to_obeya', { request: 'Approve the work' }) as Promise<string>;
      await decides('act', { actions: [{ do: 'approve', card: `K${c.number}` }], confirm: 'I’ll approve “Export”.' });
      return result;
    };

    test('waits for a yes too', async () => {
      const c = await handed();
      const page = await converse();
      await page.say('Looks good, then off it goes', { card: c.id });
      await asked(2);
      write('@agent');
      await until(() => page.said().length);
      const result = await passedOn(c);
      expect(result).toContain('it has not happened yet');
      await until(() => page.of('confirm').length);
      await Bun.sleep(60);
      expect(canvas.board.events(c.id).at(-1)).toMatchObject({ author: 'coordinator' });
      expect(canvas.commander.holding()).toBe(false);
      await page.say('Yes');
      await until(() => page.said().at(-1) === 'All right, doing it.');
      // its agent is still in the turn that passed it on
      await until(() => canvas.board.events(c.id).at(-1)!.text.startsWith('Approve it once the reply is there'));
    });

    test('waits for a yes also when the owner typed something since, while the agent was at it', async () => {
      const c = await handed();
      canvas.tell(c.id, 'Looks good, then off it goes', [], true, undefined, undefined, true);
      canvas.tell(c.id, 'The header is fine too', [], false);
      expect(await passedOn(c)).toStartWith('Nothing passed on:');
    });

    test('waits for a yes after one request was refused, while another may still come', async () => {
      const c = await handed();
      canvas.tell(c.id, 'Looks good', [], true, undefined, undefined, true);
      canvas.tell(c.id, 'Off it goes then', [], true, undefined, undefined, true);
      expect(await passedOn(c)).toStartWith('Nothing passed on:');
      canvas.tell(c.id, 'The header is fine too', [], false);
      expect(await passedOn(c)).toStartWith('Nothing passed on:');
      // now nothing said aloud is left
      canvas.tell(c.id, 'Approve it', [], false);
      expect(await passedOn(c)).not.toStartWith('Nothing passed on:');
    });

    test('names what it would do, also where the Coordinator does not', async () => {
      const [a, b] = [canvas.board.create({ title: 'CSV', x: 0, y: 0 }), canvas.board.create({ title: 'Excel', x: 0, y: 0 })];
      const page = await converse();
      await page.say('Make one of them');
      await asked(2);
      write('@obeya');
      await decides('act', { actions: [{ do: 'merge', cards: [`K${a.number}`, `K${b.number}`], title: 'Exports' }], confirm: 'All right.' });
      await until(() => page.of('confirm').length);
      expect(page.said().at(-1)).toBe('Shall I really merge “CSV” and “Excel” into “Exports”?');
    });

    test('does not happen once the conversation is over, also after a restart', async () => {
      const c = await handed();
      canvas.tell(c.id, 'Looks good, then off it goes', [], true, undefined, undefined, true);
      const stays = async () => {
        const result = await passedOn(c);
        expect(result).toStartWith('Nothing passed on:');
        expect(notices.at(-1)!.text).toContain('Not done, it needs your “yes”: I’ll approve “Export”.');
        expect(canvas.commander.holding()).toBe(false);
      };
      await stays();
      // after a restart only the database tells how the words came
      (canvas as unknown as { said: Map<string, unknown> }).said.clear();
      const result = c.worker.call('to_obeya', { request: 'Approve the work' }) as Promise<string>;
      await decides('act', { actions: [{ do: 'approve', card: `K${c.number}` }], confirm: 'I’ll approve “Export”.' }, 2);
      expect(await result).toStartWith('Nothing passed on:');
      // typed words count again at once
      canvas.tell(c.id, 'approve it', [], false);
      const typed = c.worker.call('to_obeya', { request: 'Approve the work' }) as Promise<string>;
      await decides('act', { actions: [{ do: 'approve', card: `K${c.number}` }], confirm: 'I’ll approve “Export”.' }, 3);
      await typed;
      expect(notices.at(-1)).toMatchObject({ token: expect.any(String) });
    });
  });
});

describe('news', () => {
  test('is told once Obeya is quiet, in one thing at a time', async () => {
    const page = await converse();
    const c = await working();
    page.listening = true;
    await page.say('How are you?', { card: c.id });
    await asked(2);
    write('@say Fine.');
    await until(() => page.said().length);
    c.worker.call('ask', { question: 'CSV or Excel?', options: ['CSV', 'Excel'] });
    await settle();
    // "Fine." still plays
    expect(answerers()[0]!.inbox).toHaveLength(2);
    void page.talk!.signal({ type: 'speaking' });
    void page.talk!.signal({ type: 'idle', clip: 1, heard: 1 });
    await settle();
    // and now the owner speaks
    expect(answerers()[0]!.inbox).toHaveLength(2);
    void page.talk!.signal({ type: 'quiet' });
    expect(await asked(3)).toContain('[event, to tell in English] The agent of “Export” asks the owner: CSV or Excel? (options: CSV, Excel)');
    write('@say Export asks whether you want CSV or Excel.');
    await until(() => canvas.board.snapshot().talk.length === 2);
    expect(canvas.board.snapshot().talk.at(-1)).toMatchObject({ said: '', reply: 'Export asks whether you want CSV or Excel.' });
    // what Obeya told by itself are no words of the owner's
    expect(canvas.board.history.utterances('2000-01-01', 10).map((u) => u.text)).not.toContain('');
  });

  test('is told only of the card the owner has open', async () => {
    const page = await converse();
    const [shown, other, left] = [await working('Export'), await working('Import'), await working('Billing')];
    await page.talk!.signal({ type: 'shown', card: shown.id });
    const before = answerers()[0]!.inbox.length;
    // a card the owner does not look at asks: nothing is said, now or later
    other.worker.call('ask', { question: 'Which delimiter?' });
    await settle();
    expect(answerers()[0]!.inbox).toHaveLength(before);
    // the open card asks: that is told
    shown.worker.call('ask', { question: 'CSV or Excel?' });
    expect(await asked(before + 1)).toContain('[event, to tell in English] The agent of “Export” asks the owner: CSV or Excel?');
    write('@say Export asks whether you want CSV or Excel.');
    await page.says('Export asks whether you want CSV or Excel.');
    await page.talk!.signal({ type: 'idle', clip: 1, heard: 1 });
    // what waited to be told of a card goes unsaid once the owner closed it
    await page.talk!.signal({ type: 'shown', card: left.id });
    void page.talk!.signal({ type: 'speaking' });
    left.worker.call('ask', { question: 'Monthly or yearly?' });
    await settle();
    await page.talk!.signal({ type: 'shown', card: null });
    void page.talk!.signal({ type: 'quiet' });
    await settle();
    expect(answerers()[0]!.inbox).toHaveLength(before + 1);
    expect(page.said()).toEqual(['Export asks whether you want CSV or Excel.']);
  });
});

test('at the usage limit a small model of another harness answers the same words, knowing the cards', async () => {
  const page = await converse();
  await page.say('What is going on?');
  await asked(2);
  answerers()[0]!.emit({ type: 'error', message: 'limit', limit: {} });
  answerers()[0]!.emit({ type: 'idle' });
  await until(() => answerers().length === 2 && answerers()[1]!.inbox.length);
  expect(answerers()[0]!.closed).toBe(true);
  expect(answerers()[1]!.spec).toMatchObject({ harness: 'codex', model: 'gpt-#-luna', tools: [], talker: true });
  const message = await asked(1);
  expect(message).toContain('[The cards now:');
  expect(message).toContain('The owner says (in English): What is going on?');
  write('@say Nothing much.');
  await page.says('Nothing much.');
  // the next words go to it as well, without the cards again
  await page.say('And now?');
  expect(await asked(2)).not.toContain('[The cards now:');
  expect(answerers()).toHaveLength(2);
});

test('where every harness is at its usage limit the conversation ends, and it says so', async () => {
  const page = await converse();
  await page.say('What is going on?');
  for (const n of [2, 3, 4]) {
    await until(() => answerers().length === n - 1 && answerers().at(-1)!.inbox.length);
    answerers().at(-1)!.emit({ type: 'error', message: 'limit', limit: {} });
    answerers().at(-1)!.emit({ type: 'idle' });
  }
  expect(answerers().map((s) => s.spec.harness)).toEqual(['claude', 'codex', 'gemini']);
  await until(() => page.ended);
  expect(page.said()).toEqual(['The usage limits of every model that can answer are reached. I’m turning conversation mode off.']);
  expect(page.events.at(-1)).toEqual({ type: 'over', why: 'limit' });
});

test('another failure of the answerer has the next harness answer, and where all fail, it is said', async () => {
  const page = await converse();
  await page.say('What is going on?');
  await asked(2);
  answerers()[0]!.close();
  await until(() => answerers().length === 2 && answerers()[1]!.inbox.length);
  answerers()[1]!.close();
  await until(() => answerers().length === 3 && answerers()[2]!.inbox.length);
  answerers()[2]!.close();
  await until(() => page.said().length);
  expect(page.said()).toEqual(['That did not work just now, please say it again.']);
});

test('a long conversation goes on with a new answerer that knows what was said last', async () => {
  const page = await converse();
  await page.say('Tell me a story');
  await asked(2);
  write(`@say Once. ${'x'.repeat(120_000)}`);
  await until(() => answerers().length === 2);
  expect(await asked(1)).toContain('The owner: Tell me a story → You: Once.');
  write('@none');
  await until(() => answerers()[0]!.closed);
  await page.say('And then?');
  expect(await asked(2)).toContain('The owner says (in English): And then?');
});

test('the Coordinator hears with its next command what was said without it', async () => {
  const page = await converse();
  const first = canvas.commander.hear('hello', {});
  await decides('reply', { confirm: 'Hello.' });
  await first;
  await page.say('How are you?');
  await asked(2);
  write('@say Fine.');
  await until(() => canvas.board.snapshot().talk.length === 2);
  void canvas.commander.hear('and now?', {});
  await until(() => coordinator().inbox.length === 2);
  expect(coordinator().inbox[1]).toContain('- the owner: "How are you?" → they heard: "Fine."');
});

test('a restart waits while something is being said', async () => {
  const held: boolean[] = [];
  const page = await converse({ hold: (_what, busy) => held.push(busy) });
  expect(held.at(-1)).toBe(false);
  await page.say('What is going on?');
  await asked(2);
  expect(held.at(-1)).toBe(true);
  write('@say Nothing.');
  await until(() => page.of('end').length);
  await until(() => held.at(-1) === false);
});

describe('adaptive end-of-sentence pause', () => {
  test('accepts a clearly complete sentence on likely without waiting for done', async () => {
    const page = await converse();
    page.draft('What is running?');
    await asked(2);
    write('@say Two cards are running.');
    await page.talk!.signal({ type: 'likely', draft: 1 });
    await page.says('Two cards are running.');
    expect(page.of('heard').at(-1)).toMatchObject({ text: 'What is running?', draft: 1 });
    // redundant done arriving later is a clean no-op
    await page.talk!.signal({ type: 'done', draft: 1 });
    expect(page.of('heard')).toHaveLength(1);
  });

  test('does not accept an incomplete utterance or @wait early on likely', async () => {
    const page = await converse();
    page.draft('Create a task for');
    await asked(2);
    write('@wait');
    await page.talk!.signal({ type: 'likely', draft: 1 });
    await settle();
    expect(page.of('heard')).toHaveLength(0);
    // owner continues speaking before done: draft is replaced cleanly
    page.draft('Create a task for the export.');
    await asked(3);
    write('@obeya');
    await page.talk!.signal({ type: 'likely', draft: 2 });
    await until(() => page.of('heard').length === 1);
    expect(page.of('heard')[0]).toMatchObject({ text: 'Create a task for the export.', draft: 2 });
  });

  test('keeps a positive yes behind the full pause, while accepting a no early on likely', async () => {
    const card = await handed();
    await handed('Import');
    const page = await converse();
    await page.say('Approve the export.');
    await asked(2);
    write(`@approve K${card.number}`);
    await until(() => page.of('confirm').some((c) => c.question));
    // "Yes" must NOT approve on likely: the owner may still say "... but later"
    page.draft('Yes');
    await page.talk!.signal({ type: 'likely', draft: 2 });
    await settle();
    expect(canvas.board.item(card.id)!.state).toBe('waiting');
    // owner continues speaking and revokes likely before done
    await page.talk!.signal({ type: 'speaking' });
    page.draft('No');
    await page.talk!.signal({ type: 'likely', draft: 3 });
    await page.says('All right, I’ll leave it.');
    expect(canvas.board.item(card.id)!.state).toBe('waiting');
    expect(page.of('heard').at(-1)).toMatchObject({ text: 'No', draft: 3 });
  });
});

test('Obeya\'s sentences name the model that wrote them, and what it stands in for', async () => {
  const by = { model: 'Claude Haiku 5.5', standsIn: { for: 'Cerebras', why: 'rate' as const, back: 30_000 } };
  const make = canvas.answerer.bind(canvas);
  spyOn(canvas, 'answerer').mockImplementation((system, seed) => Object.assign(make(system, seed), { by: () => by }));
  const page = await converse();
  await page.say('What is running?');
  await asked(2);
  write('@say Nothing is running.');
  await page.says('Nothing is running.');
  expect(page.of('audio').at(-1)).toMatchObject({ text: 'Nothing is running.', by });
});

describe('an answerer with a rate limit', () => {
  /** The answerer may send `room()` more messages before its limit. */
  function limited(room: () => number) {
    const make = canvas.answerer.bind(canvas);
    spyOn(canvas, 'answerer').mockImplementation((system, seed) => Object.assign(make(system, seed), { room }));
  }

  test('is asked at the first short pause while it has room to spare, as before', async () => {
    limited(() => 4);
    const page = await converse();
    page.draft('What is running?');
    expect(await asked(2)).toContain('The owner says (in English): What is running?');
  });

  test('with little room left, is asked only of the words that count, once the owner is done', async () => {
    let room = 3;
    limited(() => room);
    const page = await converse();
    page.draft('So one thing that I also want');
    await settle();
    // they went on: the first pause asked nothing, nor does the longer one
    page.draft('So one thing that I also want a card for is the export.');
    await page.talk!.signal({ type: 'likely', draft: 2 });
    await settle();
    expect(answerers()[0]!.inbox).toHaveLength(1);
    await page.talk!.signal({ type: 'done', draft: 2 });
    expect(await asked(2)).toContain('The owner says (in English): So one thing that I also want a card for is the export.');
    write('@obeya');
    await until(() => page.of('heard').length === 1);
    // the room grew while the owner paused
    page.draft('And one for the import.');
    await settle();
    expect(answerers()[0]!.inbox).toHaveLength(2);
    room = 4;
    await page.talk!.signal({ type: 'likely', draft: 3 });
    expect(await asked(3)).toContain('And one for the import.');
  });

  test('of a dropped draft that waited, asks nothing', async () => {
    limited(() => 0);
    const page = await converse();
    page.draft('Wait');
    await settle();
    await page.say('What is running?');
    expect(await asked(2)).toContain('What is running?');
    write('@say Nothing.');
    await page.says('Nothing.');
    await settle();
    expect(answerers()[0]!.inbox).toHaveLength(2);
  });
});

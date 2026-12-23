import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanvasRuntime } from './canvas';
import type { Session } from './commands';
import type { Store } from './db';
import { appCanvas, type History, writeHistory } from './fixtures/history';
import * as site from './site';
import { cpuNow, cpuTime, heard, MEASURES, removeDir } from './testing';

// The server's rounds that ran into its history: with every change of the canvas, every command to
// the Coordinator and every pass over the shared pages, they read whole tables, and the history
// grows with each day Obeya is used. Over a history twice as long as the owner's Obeya had on
// 9 November 2026 (316,000 events over 80 days, 1,800 archived cards on the canvas, 900 of them
// with a shared page, 2,000 exchanges with the Coordinator), each round reads only as many rows as
// the canvas's own cards make, each by an index, and goes through what it kept without making it
// again: `reads` counts that, the same on every machine, so a round that grows with the history
// fails here long before the history is long enough for a clock to tell. The time each round takes
// is checked beside it, on a developer's machine alone (`MEASURES`), for work that neither reads nor
// makes anything counted: a rebuild of the view of a canvas with the same cards and no history,
// after a change to one card, is the unit its budget is given in, and a budget leaves a busy
// machine room.

/** The history's length, in multiples of the owner's on 9 November 2026. */
const SCALE = 2;
/** The cards on the canvas (`writeHistory`). */
const OPEN = 150;
/** The most rows a change to a card may read: the canvas's cards once, and as much again of the newest of what else the view shows. */
const VIEW_ROWS = 2 * OPEN;
/** The indexes the canvas view is read by. */
const VIEW_INDEXES = ['cards_open', 'cards_prototypes', 'cards_waiting', 'talk_canvas'];
/** The archived cards a page of the archive brings as the owner scrolls. */
const ARCHIVE_PAGE = 50;

interface Setup {
  dir: string;
  store: Store;
  canvas: CanvasRuntime;
  history: History;
}

let long: Setup;
let fresh: Setup;

async function setup(scale: number): Promise<Setup> {
  const dir = mkdtempSync(join(tmpdir(), 'obeya-long-history-'));
  const { store, canvas } = await appCanvas(dir);
  const history = writeHistory(store, canvas.board.canvas.id, dir, scale, OPEN);
  const board = canvas.board;
  // the Coordinator waits on a card for a step, and a card is snoozed until another one is done:
  // both stand, as the cards they are for are still planned
  const [awaited, until] = history.onCanvas.filter((id) => board.row(id).state === 'planned');
  const talk = board.sheet.add('Tell me once it is done.', 'I will.');
  board.sheet.wait(talk, [{ card: awaited!, title: 'Card', state: 'done', then: 'tell the owner' }]);
  board.work(history.onCanvas.find((id) => board.row(id).state === 'waiting')!, { snoozed: JSON.stringify({ by: 'owner', on: { card: until!, state: 'done' } }) });
  board.changed();
  await heard();
  // the notice of outdated pages asks for the repository's theme, and once git has read it, judges
  // every page again: that belongs to the start, not to a round that a test counts or times
  for (const r of canvas['repos']) await canvas['reads'].themeOf(r.info.path);
  await heard();
  return { dir, store, canvas, history };
}

beforeAll(async () => {
  fresh = await setup(0);
  long = await setup(SCALE);
  // writing the history takes a second, several on a busy machine
}, 60_000);

afterAll(async () => {
  for (const s of [fresh, long]) {
    s?.canvas.shutdown();
    // Windows removes no file that is open
    s?.store.db.close();
    if (s) await removeDir(s.dir);
  }
});

let n = 0;

/** A change to one card on the canvas, and the rebuild of the canvas view the server sends its pages. */
const rebuild = (s: Setup) => async () => {
  s.canvas.board.work(s.history.onCanvas[n++ % 100]!, { status_line: `Working ${n}` });
  await heard();
};

/** The tables that stay small however long Obeya is used, so that a statement may go through all of them. */
const SMALL = ['workspaces', 'setting_proposals', 'groups', 'preferences', 'sqlite_sequence', 'json_each'];

/** How often `reads` runs a round. */
const ROUNDS = 3;

/**
 * What the round reads of the long history: the rows its statements return (the fewest of a few
 * rounds, as a redraw of the canvas on the server's own account may fall into one), and how SQLite
 * finds them, a line per table.
 */
async function reads(round: () => unknown): Promise<{ rows: number; plan: string[] }> {
  const db = long.store.db;
  const query = db.query.bind(db);
  const ran = new Set<string>();
  let rows = 0;
  const spy = spyOn(db, 'query').mockImplementation(((sql: string) => {
    ran.add(sql);
    const statement = query(sql);
    return new Proxy(statement, {
      get(of, key) {
        const value: unknown = Reflect.get(of, key, of);
        if (typeof value !== 'function') return value;
        return (...a: unknown[]) => {
          const out: unknown = value.apply(of, a);
          if (key === 'all' || key === 'values') rows += (out as unknown[]).length;
          else if (key === 'get' && out) rows++;
          return out;
        };
      },
    });
  }) as typeof db.query);
  const counts: number[] = [];
  try {
    for (let k = 0; k < ROUNDS; k++) {
      rows = 0;
      await round();
      counts.push(rows);
    }
  } finally {
    spy.mockRestore();
  }
  const plan = [...ran].flatMap((sql) => (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all() as { detail: string }[]).map((r) => r.detail));
  const fewest = Math.min(...counts);
  // OBEYA_SHOW_UNITS=1 prints what each round read and cost
  if (process.env.OBEYA_SHOW_UNITS) console.log(`${fewest} rows by ${ran.size} statements`);
  return { rows: fewest, plan };
}

/**
 * The round reads at most `most` rows, goes through no table that grows with the history, and finds
 * what it needs by the indexes `by`: those that hold just that, or hold it in the order it is asked for.
 */
async function readsAtMost(most: number, round: () => unknown, by: string[]) {
  const { rows, plan } = await reads(round);
  // `SCAN (subquery-1)` goes through what an inner statement found, `SCAN CONSTANT ROW` through nothing
  expect(plan.filter((d) => /^SCAN \w/.test(d) && !d.startsWith('SCAN CONSTANT ROW') && !SMALL.includes(d.split(' ')[1]!))).toEqual([]);
  const used = new Set(plan.flatMap((d) => /USING (?:COVERING )?INDEX (\w+)/.exec(d)?.[1] ?? []));
  expect(by.filter((i) => !used.has(i))).toEqual([]);
  expect(rows).toBeLessThanOrEqual(most);
}

/** The round costs less than `most` units (`inUnits`), where tests measure time. */
async function costsUnder(most: number, round: () => unknown) {
  if (MEASURES) expect(await inUnits(round)).toBeLessThan(most);
}

/**
 * The round's cost on the long history in units of a rebuild of the canvas view without history:
 * the two by turns, so that both meet the machine as busy; a noisy measurement only makes one cost
 * more, so the fastest of each counts.
 */
async function inUnits(round: () => unknown): Promise<number> {
  const units: number[] = [];
  const rounds: number[] = [];
  for (let k = 0; k < 5; k++) {
    units.push(await cpuTime(rebuild(fresh)));
    rounds.push(await cpuTime(round));
  }
  const ratio = Math.min(...rounds) / Math.min(...units);
  if (process.env.OBEYA_SHOW_UNITS) console.log(`${ratio.toFixed(2)} units of ${Math.min(...units).toFixed(2)} ms`);
  return ratio;
}

test('a change to a card on the canvas: the canvas view is rebuilt (each change, the first listener: the count of agents)', async () => {
  await readsAtMost(VIEW_ROWS, rebuild(long), VIEW_INDEXES);
  await costsUnder(3, rebuild(long));
});

test('a change to a shared card: the notice of outdated pages is made anew with the canvas view', async () => {
  const shared = long.history.shared.filter((id) => long.history.onCanvas.includes(id));
  expect(shared.length).toBeGreaterThan(10);
  const rename = async () => {
    long.canvas.board.work(shared[n++ % shared.length]!, { title: `Renamed ${n}` });
    await heard();
  };
  await rename();
  // the notice judges a page by its card and its demos' files: those of the renamed card alone
  const judged = spyOn(long.canvas.board.pages as unknown as { lookedThere: () => boolean }, 'lookedThere');
  try {
    await readsAtMost(VIEW_ROWS, rename, VIEW_INDEXES);
    expect(judged).toHaveBeenCalledTimes(ROUNDS);
  } finally {
    judged.mockRestore();
  }
  await costsUnder(10, rename);
  expect(long.canvas.board.snapshot().reshare!.outdated).toBeGreaterThan(800);
});

test('asking the sites which shared pages are gone, after a change', async () => {
  const ask = async () => {
    await rebuild(long)();
    await long.canvas.sharing.checkSites();
  };
  // all pages are on one site: its target is made once for each of the two passes over them, not once per page
  const made = spyOn(site, 'siteTarget');
  try {
    await readsAtMost(VIEW_ROWS, ask, VIEW_INDEXES);
    expect(made).toHaveBeenCalledTimes(2 * ROUNDS);
  } finally {
    made.mockRestore();
  }
  await costsUnder(10, ask);
});

test('the snoozed cards and the steps the Coordinator waits to take are looked at (every change, and each minute)', async () => {
  await readsAtMost(5, () => long.canvas.wakeDue(), ['talk_waiting']);
  await costsUnder(0.25, () => long.canvas.wakeDue());
});

test('the Coordinator’s brief for a command: its first in a session, with the history of the last days, and one later', async () => {
  const brief = (s: Pick<Session, 'read' | 'since' | 'rules'>) => long.canvas.commander['brief'](s as Session, 'What happened today?', {}, { typed: true });
  const first = brief({ read: 0, rules: [] });
  expect(first).toContain('What happened on the canvas in the last');
  // of the steps read, those of cards still on the canvas
  expect(first.split('\n').filter((l) => / "Card \d+": /.test(l)).length).toBeGreaterThan(5);
  // the newest 60 steps and 20 exchanges
  await readsAtMost(100, () => brief({ read: 0, rules: [] }), ['events_milestones', 'cards_created', 'talk_canvas', 'talk_waiting']);
  await costsUnder(2, () => brief({ read: 0, rules: [] }));
  const since = long.canvas.board.history.mark();
  await readsAtMost(10, () => brief({ read: 1, since, rules: [] }), ['talk_canvas', 'talk_waiting']);
  await costsUnder(2, () => brief({ read: 1, since, rules: [] }));
});

test('what the learner reads around an input of the owner’s: what they said in the last days', async () => {
  const around = () => long.canvas.learner['around'](null, 'talk', 'Start it.', {});
  expect(around().join('\n')).toContain('What the owner said in the last');
  await readsAtMost(40, around, ['events_owner', 'talk_at']);
  await costsUnder(1, around);
});

test('the archive opened and scrolled: a page of its cards, at its start and far down', async () => {
  const board = long.canvas.board;
  const first = board.archived.page(ARCHIVE_PAGE);
  expect(first.items.map((i) => i.id)).toEqual(long.history.archived.slice(0, ARCHIVE_PAGE));
  // the page the owner scrolled to after many others
  const r = long.store.card(long.history.archived[1600]!)!;
  const far = JSON.stringify([r.archived_at, r.created_at, r.id]);
  expect(board.archived.page(ARCHIVE_PAGE, far).items.map((i) => i.id)).toEqual(long.history.archived.slice(1601, 1601 + ARCHIVE_PAGE));
  // a page, and the card that tells there is another
  await readsAtMost(ARCHIVE_PAGE + 1, () => board.archived.page(ARCHIVE_PAGE), ['cards_archive_order']);
  await readsAtMost(ARCHIVE_PAGE + 1, () => board.archived.page(ARCHIVE_PAGE, far), ['cards_archive_order']);
  await costsUnder(3, () => board.archived.page(ARCHIVE_PAGE));
  await costsUnder(3, () => board.archived.page(ARCHIVE_PAGE, far));
});

test('a search through the archive: the first reads it a slice at a time, the server free in between; the next only searches', async () => {
  const board = long.canvas.board;
  // The unit here is a rebuild that looks at each of its cards afresh, as a slice does. Both ask
  // the disk for every demo's video and poster: half of a slice's cost on Windows, and up to three
  // times as much on one of GitHub's runners as on another. `rebuild` keeps what it knows of the
  // other cards and asks for next to none, so in its units the same slice cost 1.3 to 4.3.
  const units: number[] = [];
  const measureUnits = async () => {
    for (let k = 0; k < 5; k++) {
      units.push(await cpuTime(async () => {
        fresh.canvas.board.changed();
        await heard();
      }));
    }
  };
  if (MEASURES) await measureUnits();
  // nothing the search reads of the cards is kept from the tests before
  board.changed();
  await heard();
  // each slice: a page of the archive's rows, and what the search reads of their cards, in CPU time
  // like the unit (the clock's time counted the waits for a core, which a busy runner made the larger part)
  const slices: number[] = [];
  // and what each reads: its cards, and the statements it runs for them
  const cards: number[] = [];
  const statements: number[] = [];
  const store = long.store;
  const query = spyOn(store.db, 'query');
  const page = store.archivePage.bind(store);
  const read = spyOn(store, 'archivePage').mockImplementation((...a) => {
    const at = cpuNow();
    const before = query.mock.calls.length;
    const rows = page(...a);
    slices.push(cpuNow() - at);
    cards.push(rows.length);
    statements.push(query.mock.calls.length - before);
    return rows;
  });
  const entries = board.archived['indexEntries'].bind(board.archived);
  const built = spyOn(board.archived as unknown as { indexEntries: typeof entries }, 'indexEntries').mockImplementation((rows) => {
    const at = cpuNow();
    const before = query.mock.calls.length;
    const out = entries(rows);
    slices[slices.length - 1]! += cpuNow() - at;
    statements[statements.length - 1]! += query.mock.calls.length - before;
    return out;
  });
  let between = 0;
  let ready = false;
  const search = board.archived.search('card 1234', { count: ARCHIVE_PAGE }).finally(() => (ready = true));
  // what else waits for the server gets its turn between two slices
  while (!ready) {
    await new Promise((r) => setImmediate(r));
    between++;
  }
  read.mockRestore();
  built.mockRestore();
  query.mockRestore();
  expect((await search).items.map((i) => i.title)).toEqual(['Card 1234']);
  // each card in one slice, a slice no more than its share of them, by a statement or two, not one per card
  expect(cards.reduce((a, b) => a + b, 0)).toBe(long.history.archived.length);
  expect(Math.max(...cards)).toBeLessThanOrEqual(100);
  expect(Math.max(...statements)).toBeLessThanOrEqual(2);
  expect(slices.length).toBeGreaterThan(10);
  expect(between).toBeGreaterThanOrEqual(slices.length - 1);
  if (MEASURES) {
    await measureUnits();
    // a slow moment of the machine makes one slice or one unit cost more: the typical one of each
    // counts (the fastest unit beside the typical slice made a busy machine's slices look dear)
    const median = (a: number[]) => a.toSorted((x, y) => x - y)[a.length >> 1]!;
    const typical = median(slices) / median(units);
    if (process.env.OBEYA_SHOW_UNITS) console.log(`${slices.length} slices, typically ${typical.toFixed(2)} units`);
    // 0.35 to 1.1 in 2,700 searches on Linux, Windows and macOS, most of them on busy machines
    expect(typical).toBeLessThan(1.5);
  }
  const words = ['card 9', 'cards few sentences owner'];
  await readsAtMost(ARCHIVE_PAGE + 5, () => board.archived.search(words[0]!, { count: ARCHIVE_PAGE }), []);
  await costsUnder(5, () => board.archived.search(words[n++ % 2]!, { count: ARCHIVE_PAGE }));
  await costsUnder(5, () => board.archived.search('card 12', { count: 30, everywhere: true }));
});

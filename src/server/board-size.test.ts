import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { CanvasRuntime } from './canvas';
import type { Store } from './db';
import { appCanvas } from './fixtures/history';
import { heard, removeDir } from './testing';

// A canvas the size of a long-used one: hundreds of archived cards, a few hundred of them with a
// shared page on its repository's site, a hundred on the canvas, ideas with hundreds of prototypes.
// Many cards landing one after the other change it dozens of times in a row, and sharing a demo or
// asking the site which pages another machine withdrew looks up every shared card; the server
// answers nothing while that runs.

let dir: string;
let canvas: CanvasRuntime;
let store: Store;
let onCanvas: string[];
let archived: string[];
let ideas: string[];
/** Where the demos of the archived cards lie (`demoFolders`). */
let archivedDemos: string[];

/** A folder with a demo, with a poster where `poster`. */
function demoFolder(name: string, poster = false): string {
  const demo = join(dir, 'demos', name);
  mkdirSync(demo, { recursive: true });
  writeFileSync(join(demo, 'demo.mp4'), 'video');
  if (poster) writeFileSync(join(demo, 'poster.jpg'), 'poster');
  return demo;
}

/** A few folders that hundreds of cards share: what counts is that each card names one, not that no other card does. */
const demoFolders = (of: string) => Array.from({ length: 8 }, (_, n) => demoFolder(join(of, `d${n}`), n % 2 === 1));

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'obeya-board-size-'));
  ({ store, canvas } = await appCanvas(dir));
  const c = canvas.board.canvas.id;
  const body = 'What the card asks for, in a few sentences, as the owner wrote it. '.repeat(6);
  const rows = store.insert(Array.from({ length: 900 }, (_, n) => ({ canvas_id: c, kind: 'task' as const, state: 'live' as const, title: `Card ${n}`, body, x: (n % 30) * 400, y: Math.floor(n / 30) * 300 })));
  // each card on the canvas has a folder of its own: the canvas view does look at their files, card by card
  archivedDemos = demoFolders('archived');
  rows.forEach((r, n) => {
    const demo = n < 800 ? archivedDemos[n % 8]! : demoFolder(r.id, n % 2 === 1);
    const shown = { kind: 'video' as const, chapters: [[0, 'Before'], [20, 'After']], page: { title: `Card ${n}`, text: body } };
    store.update(r.id, {
      demo: JSON.stringify({ dir: demo, ...shown }),
      ...(n < 800 ? { archived_at: new Date(Date.now() - n * 60_000).toISOString() } : {}),
      // a page published before the newest page changes: the Coordinator's sheet offers to share it again
      ...(n % 3 === 0 ? { share: JSON.stringify({ slug: `card-${n}`, url: `http://127.0.0.1:9/card-${n}/`, demos: [{ dir: demo, shown }], version: '' }) } : {}),
    });
  });
  archived = rows.slice(0, 800).map((r) => r.id);
  onCanvas = rows.slice(800).map((r) => r.id);
  // ideas tried out in prototypes, most of them in the archive by now with their prototypes, many of those shared
  const idea = store.insert(Array.from({ length: 80 }, (_, n) => ({ canvas_id: c, kind: 'task' as const, state: 'idea' as const, title: `Idea ${n}`, body, x: n * 400, y: 9000 })));
  ideas = idea.map((r) => r.id);
  const prototypes = store.insert(idea.flatMap((r, n) => Array.from({ length: 4 }, (_, v) => ({ canvas_id: c, kind: 'task' as const, state: 'live' as const, title: `Idea ${n}, variant ${v}`, body, x: n * 400 + v * 100, y: 9300, from_id: r.id, prototype_of: r.id }))));
  const prototypeDemos = demoFolders('prototypes');
  prototypes.forEach((r, n) => {
    const demo = prototypeDemos[n % 8]!;
    const shown = { kind: 'video' as const, chapters: [[0, 'Variant']], page: { title: r.title, text: body } };
    store.update(r.id, {
      demo: JSON.stringify({ dir: demo, ...shown }),
      ...(n < 280 ? { archived_at: new Date(Date.now() - n * 60_000).toISOString() } : {}),
      ...(n % 2 === 0 ? { share: JSON.stringify({ slug: `prototype-${n}`, url: `http://127.0.0.1:9/prototype-${n}/`, demos: [{ dir: demo, shown }], version: '' }) } : {}),
    });
  });
  idea.slice(0, 70).forEach((r, n) => store.update(r.id, { archived_at: new Date(Date.now() - n * 60_000).toISOString() }));
  canvas.board.changed();
  // over a thousand cards take more than the default 5 s on a busy machine
}, 30_000);

afterAll(async () => {
  canvas.shutdown();
  // Windows removes no file that is open
  store.db.close();
  await removeDir(dir);
});

test('an archived card looked up on its own is the card the archive lists, with its prototypes', () => {
  const board = canvas.board;
  board.changed();
  const idea = ideas[3]!;
  const prototype = store.prototypes(board.canvas.id).find((r) => r.prototype_of === idea)!.id;
  const alone = [board.card(idea), board.card(prototype)];
  expect(alone[0]!.prototypes!.map((p) => p.title)).toEqual([0, 1, 2, 3].map((v) => `Idea 3, variant ${v}`));
  expect(alone[1]!.ideaTitle).toBe('Idea 3');
  const archive = board.archived.all();
  expect(alone).toEqual([archive.find((i) => i.id === idea), archive.find((i) => i.id === prototype)]);
});

test('a run of changes costs one rebuild of the canvas view once it is through, not one per write', async () => {
  const board = canvas.board;
  // what the writes before set off has run, so that only the run's own rebuilds count
  board.changed();
  await heard();
  const run = onCanvas.slice(0, 30);
  const moving = new Set(run.map((id) => join(dir, 'demos', id, 'demo.mp4')));
  const standing = new Set(onCanvas.slice(30).map((id) => join(dir, 'demos', id, 'demo.mp4')));
  // each build of the view asks once what the canvas's agents cost; the cards alone, read back between the writes, don't
  const views = spyOn(store, 'spentOn');
  const looked = spyOn(fs, 'existsSync');
  const lookedAt = (files: Set<string>) => looked.mock.calls.filter(([path]) => files.has(String(path))).length;
  try {
    // a landing: each card moves on, says so, and is read back between the writes, as the workers do
    for (const [n, id] of run.entries()) {
      board.work(id, { status_line: 'Landing' });
      expect(board.item(id)!.statusLine).toBe('Landing');
      board.log(id, 'state', 'obeya', 'Landed on main.');
      board.item(id);
      board.work(id, { landed: JSON.stringify({}) });
      // its page is looked up among the archived ones
      board.card(archived[n]!);
    }
    expect(views).not.toHaveBeenCalled();
    // what listens to the board hears of it right after the run, and the view is built for the pages that show the canvas;
    // a turn of the event loop later, what the canvas still reads since its start (its clones, its site's theme) would count too
    await Promise.resolve();
    expect(views).toHaveBeenCalledTimes(1);
    // reading a card back looks at its own demo, not at the other cards' again
    expect(lookedAt(moving)).toBeGreaterThan(0);
    expect(lookedAt(standing)).toBe(0);
  } finally {
    views.mockRestore();
    looked.mockRestore();
  }
});

test('a rebuild of the canvas view reads the shared cards again only after one changed, and never looks at their demos’ files', async () => {
  const board = canvas.board;
  const shared = new Set(board.pages.sharedRows().map((r) => r.id));
  // the archived cards' pages, outdated by the newest page changes: only the notice of outdated pages looks at them
  const files = new Set(archivedDemos.map((demo) => join(demo, 'demo.mp4')));
  board.changed();
  expect(board.snapshot().reshare!.outdated).toBeGreaterThan(400);
  await board.pages.lookAtDemos();
  const looked = spyOn(fs, 'existsSync');
  const read = spyOn(store, 'shared');
  const lookedAtPages = () => looked.mock.calls.filter(([path]) => files.has(String(path))).length;
  try {
    // a card without a page moves on, and something else changes
    const plain = onCanvas.find((id) => !shared.has(id))!;
    board.work(plain, { status_line: 'Working' });
    board.snapshot();
    board.changed();
    board.snapshot();
    expect(read).not.toHaveBeenCalled();
    expect(lookedAtPages()).toBe(0);
    // a shared card renamed: the notice is made anew, from the files as last looked at
    board.work(onCanvas.find((id) => shared.has(id))!, { title: 'Renamed' });
    expect(board.snapshot().reshare!.outdated).toBeGreaterThan(400);
    expect(read).toHaveBeenCalledTimes(1);
    expect(lookedAtPages()).toBe(0);
  } finally {
    looked.mockRestore();
    read.mockRestore();
  }
});

test('the shared cards built at once are those looked up one by one, archived ones and prototypes too', () => {
  const board = canvas.board;
  board.changed();
  const rows = board.pages.sharedRows();
  const once = board.cards(rows);
  board.changed();
  expect(rows.map((r) => once.get(r.id))).toEqual(rows.map((r) => board.card(r.id)));
  expect(once.size).toBe(rows.length);
});

test('a rebuild of the canvas view after a change to one card reads the canvas’s cards once, and the archive not at all', () => {
  const board = canvas.board;
  board.changed();
  board.snapshot();
  const reads = [spyOn(store, 'cards'), spyOn(store, 'projects'), spyOn(store, 'withPlanDocs'), spyOn(store, 'archivedPlans'), spyOn(store, 'archivePage')];
  try {
    board.work(onCanvas[5]!, { status_line: 'Working' });
    const first = board.snapshot();
    expect(reads.map((r) => r.mock.calls.length)).toEqual([1, 0, 0, 0, 0]);
    // a card archived: the archive's projects and cards with plan docs are read again, once
    board.work(onCanvas[6]!, { archived_at: new Date().toISOString() });
    const second = board.snapshot();
    expect(second.archive).not.toBe(first.archive);
    expect(reads.map((r) => r.mock.calls.length)).toEqual([2, 0, 0, 1, 0]);
  } finally {
    for (const r of reads) r.mockRestore();
    board.work(onCanvas[6]!, { archived_at: null });
  }
});

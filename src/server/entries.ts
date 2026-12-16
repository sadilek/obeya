// Issues and pull requests of the repositories' forges as proposals on the canvas (design: The
// canvas, Proposals from the forge). Obeya reads the open ones every two minutes, keeps the newest
// five of each kind as cards under their note, and takes a card away once its entry is closed or has
// a card of its own. No agent runs for any of it.

import { createHash } from 'node:crypto';
import { type Bounds, boundsOf, CARD_SIZE, type Place, planDirBoxes } from '../core/layout';
import { ENTRIES_SHOWN, ENTRY_NOTE, entryKey, entryNoteBox, entryNoteSpot, entrySlots, entryProposal, type Named, namedIn, underNote, visibleText } from '../core/entries';
import { finished } from '../core/card';
import { ENTRY_KINDS, type CanvasSnapshot, type EntryAnchor, type EntryKind, type EntryLine, type EntryList, type Item } from '../core/types';
import { clip, messageOf, oneLine } from '../core/text';
import { BadRequest, BODY_MAX, type Board } from './board';
import type { CardRow, ForgeEntryRow, Store } from './db';
import type { Forge, ForgeEntries } from './forge';
import { fromJson, type StoredEntry } from './row';

/** A repository of the canvas as the proposals need it. */
export interface EntryRepo {
  id: string;
  /** The checkout the forge's calls run in. */
  path: string;
  /** Its forge is one Obeya can list entries of. */
  lists: boolean;
  /** The kinds the owner turned on for it. */
  on: Record<EntryKind, boolean>;
}

type EntryHint = NonNullable<CanvasSnapshot['entryHint']>;

/** How long a proposal the owner opened keeps its place against newer entries: they may still be reading or deciding. */
const OPENED_MS = 30 * 60_000;

const NOTE = (kind: EntryKind) => `entry_note:${kind}`;
/** Set once a repository's entries of a kind were read since it was turned on: what comes from then on is new. */
const READ = 'entries_read:';
const readKey = (kind: EntryKind, repo: string) => `${READ}${kind}:${repo}`;
const HINT = 'entry_hint';

/** What became of the card made from an entry: none yet, or it went without the owner (`free`); it waits as a proposal; the owner took it, or put it aside for good. */
type Standing = 'free' | 'shown' | 'taken' | 'dismissed';

export class Entries {
  private timer: ReturnType<typeof setInterval> | undefined;
  private soonTimer: ReturnType<typeof setTimeout> | undefined;
  private stopped = false;
  private polling: Promise<void> | undefined;
  private polled = 0;
  /** By `kind:repo`: why its forge could not be read at the last look. */
  private failed = new Map<string, string>();
  /** By `kind:repo`: its forge has more open ones than it named. */
  private cut = new Set<string>();
  /** An entry's text as last read, and when the entry had last changed then. */
  private texts = new Map<string, { updated: string; body: string }>();
  /** Entries whose text could not be read since the last look. */
  private unread = new Set<string>();
  /** Entries the owner asked for in the note's list, beyond those Obeya picked. */
  private wanted = new Set<string>();
  /** By `kind:repo` that is on: one token for as long as it stays so. What a look begun before brings says nothing about the time since. */
  private spell = new Map<string, { path: string }>();
  private off: () => void;

  constructor(
    private o: {
      board: Board;
      store: Store;
      forge: Forge;
      repos: () => EntryRepo[];
      /** What the owner has in view, for a note that comes onto the canvas. */
      inView: () => Place | undefined;
    },
  ) {
    o.board.showEntries(() => this.shown());
    this.off = o.board.onChange(() => this.later());
  }

  private get canvas() {
    return this.o.board.canvas.id;
  }

  start(everyMs = 120_000) {
    this.timer = setInterval(() => this.look(), everyMs);
    this.timer.unref?.();
    this.look();
  }

  stop() {
    this.stopped = true;
    clearInterval(this.timer);
    clearTimeout(this.soonTimer);
    clearTimeout(this.syncSoon);
    this.off();
  }

  /** A look right away, unless one began within `gapMs`: the owner came back to Obeya. */
  soon(gapMs = 15_000) {
    if (!this.timer || Date.now() - this.polled < gapMs) return;
    this.polled = Date.now();
    this.soonTimer = setTimeout(() => this.look());
  }

  private look() {
    this.poll().catch((e) => console.error('Entries of the forge:', messageOf(e)));
  }

  // ---------------------------------------------------------------- on and off

  private on(kind: EntryKind): EntryRepo[] {
    return this.o.repos().filter((r) => r.lists && r.on[kind]);
  }

  private anyOn(): boolean {
    return ENTRY_KINDS.some((k) => this.on(k).length);
  }

  /**
   * The configuration as it is now: a kind turned on gets its note, in the owner's view; turned off
   * everywhere the note goes, and with each repository it is off for, the proposals still open from
   * there. What the owner took stays.
   */
  follow() {
    const { board, store } = this.o;
    let placed = false;
    for (const kind of ENTRY_KINDS) {
      const on = new Set(this.on(kind).map((r) => r.id));
      for (const { id, path } of this.on(kind)) if (this.spell.get(`${kind}:${id}`)?.path !== path) this.spell.set(`${kind}:${id}`, { path });
      for (const key of [...this.spell.keys()]) if (key.startsWith(`${kind}:`) && !on.has(key.slice(kind.length + 1))) this.spell.delete(key);
      if (on.size) store.setSetting(this.canvas, HINT, 'done');
      if (on.size && !this.noteAt(kind)) {
        this.saveNote(kind, this.spotFor());
        placed = true;
      }
      const rows = this.rows().filter((r) => r.kind === kind && !on.has(r.repo));
      for (const r of rows) if (this.standing(r) === 'shown') board.withdrawEntry(r.card_id!);
      this.drop(rows.filter((r) => !r.card_id));
      this.save(rows.filter((r) => r.card_id && (r.fresh || r.open)).map((r) => ({ ...r, fresh: null, open: 0 })));
      for (const key of store.settingKeys(this.canvas, `${READ}${kind}:`)) if (!on.has(key.slice(`${READ}${kind}:`.length))) store.dropSetting(this.canvas, key);
      for (const key of [...this.failed.keys(), ...this.cut]) if (key.startsWith(`${kind}:`) && !on.has(key.slice(kind.length + 1))) void (this.failed.delete(key), this.cut.delete(key));
      if (!on.size && this.noteAt(kind)) store.dropSetting(this.canvas, NOTE(kind));
    }
    board.changed();
    // one just turned on is read now, not at the next look
    if (placed || ENTRY_KINDS.some((k) => this.on(k).some((r) => this.unreadYet(k, r)))) this.soon(0);
  }

  /** Turned on, and not looked at yet. */
  private unreadYet(kind: EntryKind, r: EntryRepo): boolean {
    return !this.o.store.setting(this.canvas, readKey(kind, r.id)) && !this.failed.has(`${kind}:${r.id}`);
  }

  private noteAt(kind: EntryKind): { x: number; y: number } | null {
    const at = this.o.store.setting(this.canvas, NOTE(kind));
    return at ? (JSON.parse(at) as { x: number; y: number }) : null;
  }

  private saveNote(kind: EntryKind, at: { x: number; y: number }) {
    this.o.store.setSetting(this.canvas, NOTE(kind), JSON.stringify({ x: Math.round(at.x), y: Math.round(at.y) }));
  }

  private notes(): Bounds[] {
    return ENTRY_KINDS.flatMap((k) => {
      const at = this.noteAt(k);
      return at ? [entryNoteBox(at)] : [];
    });
  }

  /** The column of each note, with the room its proposals take once they are there. */
  private columns(): Bounds[] {
    return this.notes().map((b) => ({ ...b, h: ENTRY_NOTE[1] + ENTRIES_SHOWN * (CARD_SIZE.task[1] + 20) }));
  }

  /** Where a kind's note comes onto the canvas: free, in what the owner has in view. */
  private spotFor(): { x: number; y: number } {
    const taken = [...this.boxes(), ...this.columns()];
    const view = this.o.inView();
    if (view) return entryNoteSpot(view, view.view, taken, ENTRIES_SHOWN);
    const free = this.o.board.freeSpot();
    return entryNoteSpot({ x: free.x + ENTRY_NOTE[0] / 2, y: free.y }, undefined, taken, ENTRIES_SHOWN);
  }

  /** What stands on the canvas, the notes of the proposals aside: cards and projects, and the notes on plan directories. */
  private boxes(but = new Set<string>()): Bounds[] {
    const { items, planDirs = [] } = this.o.board.snapshot();
    const cards = items.filter((i) => !i.parent).map((item) => ({ item, b: boundsOf(item, items) }));
    return [...cards.flatMap((c) => (but.has(c.item.id) ? [] : [c.b])), ...planDirBoxes(planDirs, cards, this.notes())];
  }

  /** The owner moved a note: the proposals they have not moved themselves go with it. */
  move(kind: EntryKind, to: unknown) {
    const { x, y } = (to ?? {}) as { x?: unknown; y?: unknown };
    if (typeof x !== 'number' || typeof y !== 'number' || !Number.isFinite(x) || !Number.isFinite(y)) throw new BadRequest('invalid', 'a place needs x and y');
    const was = this.noteAt(kind);
    if (!was) throw new BadRequest('invalid', 'no such note on the canvas');
    const [dx, dy] = [Math.round(x) - was.x, Math.round(y) - was.y];
    this.saveNote(kind, { x, y });
    for (const i of this.o.board.items()) if (underNote(i, kind)) this.o.board.changeEntry(i.id, {}, { x: i.x + dx, y: i.y + dy });
    this.o.board.changed();
  }

  // ---------------------------------------------------------------- what the forge says

  /** A look at every repository's open entries of the kinds that are on; what is new, gone or changed shows on the canvas after it. */
  poll(): Promise<void> {
    // one asked for while one runs (a kind just turned on) looks again after it
    this.polling = (this.polling ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        if (this.stopped || !this.anyOn()) return;
        this.polled = Date.now();
        this.unread.clear();
        await Promise.all(ENTRY_KINDS.flatMap((kind) => this.on(kind).map((r) => this.read(r, kind))));
        await this.sync();
      });
    return this.polling;
  }

  private async read(repo: EntryRepo, kind: EntryKind) {
    const key = `${kind}:${repo.id}`;
    const still = this.still(kind, repo.id);
    let list: ForgeEntries;
    try {
      if (!this.o.forge.entries) throw new Error('this forge lists no issues or pull requests');
      list = await this.o.forge.entries(repo.path, kind);
      if (still()) await this.take(repo, kind, list, still);
    } catch (e) {
      if (still()) this.fail(key, e);
      return;
    }
    if (this.failed.delete(key)) this.o.board.changed();
  }

  /** Taken before a wait for the forge, says after it whether the kind has been on for the repository all the while. */
  private still(kind: EntryKind, repo: string): () => boolean {
    const spell = this.spell.get(`${kind}:${repo}`);
    return () => !this.stopped && !!spell && this.spell.get(`${kind}:${repo}`) === spell;
  }

  private fail(key: string, e: unknown) {
    const why = clip(oneLine(messageOf(e)), 300);
    if (this.failed.get(key) === why) return;
    this.failed.set(key, why);
    this.o.board.changed();
  }

  /** Takes in what a repository's forge lists: new entries count as new, unless this is the first look since the kind was turned on. */
  private async take(repo: EntryRepo, kind: EntryKind, list: ForgeEntries, still: () => boolean) {
    const { store } = this.o;
    const key = `${kind}:${repo.id}`;
    const mine = () => this.rows().filter((r) => r.kind === kind && r.repo === repo.id);
    const listedUrls = new Set(list.entries.map((e) => e.url));
    const oldest = list.entries.at(-1)?.at ?? '';
    // older than what the forge named: only for one on the canvas Obeya asks whether it is still open
    const beyond = (r: ForgeEntryRow) => !!list.more && r.at < oldest && !listedUrls.has(r.url);
    const closed = new Set<string>();
    for (const r of mine()) if (r.open && beyond(r) && this.standing(r) === 'shown' && !(await this.stillOpen(repo, r))) closed.add(r.url);
    if (!still()) return;
    // from here on without a wait: what the owner did meanwhile is in the rows
    const had = new Map(mine().map((r) => [r.url, r]));
    // pull requests of people, ready for a review; those of the owner's account are theirs or Obeya's
    const listed = list.entries.filter((e) => kind === 'issue' || (!e.bot && !e.draft && e.author !== list.viewer));
    const before = store.setting(this.canvas, readKey(kind, repo.id)) !== null;
    const now = new Date().toISOString();
    const claimed = this.claims();
    const next = listed.map((e): ForgeEntryRow => {
      const was = had.get(e.url);
      if (e.body !== undefined) this.texts.set(e.url, { updated: e.updated, body: visibleText(e.body) });
      const row = { url: e.url, repo: repo.id, kind, number: e.number, title: oneLine(visibleText(e.title)), author: e.author, at: e.at, updated: e.updated, open: 1 as const, card_id: was?.card_id ?? null };
      const isNew = before && (!was || !was.open) && ['free', 'shown'].includes(this.standing(row as ForgeEntryRow)) && !claimed(row);
      return { ...row, fresh: was?.open ? was.fresh : isNew ? now : null };
    });
    const names = new Set(listed.map((e) => e.url));
    const gone = [...had.values()].filter((r) => r.open && !names.has(r.url) && (!beyond(r) || closed.has(r.url)));
    this.save(next);
    this.close(gone);
    if (list.more) this.cut.add(key);
    else this.cut.delete(key);
    if (!before) store.setSetting(this.canvas, readKey(kind, repo.id), now);
    this.o.board.changed();
  }

  private async stillOpen(repo: EntryRepo, r: ForgeEntryRow): Promise<boolean> {
    if (!this.o.forge.entry) return true;
    return !!(await this.o.forge.entry(repo.path, r.kind, r.url))?.open;
  }

  /** Entries closed, merged or no longer for the owner: nothing is kept of those that never had a card. */
  private close(rows: ForgeEntryRow[]) {
    this.save(rows.filter((r) => r.card_id).map((r) => ({ ...r, open: 0, fresh: null })));
    this.drop(rows.filter((r) => !r.card_id));
    for (const r of rows) this.texts.delete(r.url);
  }

  // ---------------------------------------------------------------- entries and their cards

  private rowsCache: ForgeEntryRow[] | undefined;
  private rows(): ForgeEntryRow[] {
    return (this.rowsCache ??= this.o.store.forgeEntries(this.canvas));
  }

  private save(rows: ForgeEntryRow[]) {
    if (!rows.length) return;
    this.o.store.saveForgeEntries(this.canvas, rows);
    this.rowsCache = undefined;
  }

  private drop(rows: ForgeEntryRow[]) {
    if (!rows.length) return;
    this.o.store.dropForgeEntries(
      this.canvas,
      rows.map((r) => r.url),
    );
    this.rowsCache = undefined;
  }

  private standing(r: Pick<ForgeEntryRow, 'card_id'>): Standing {
    if (!r.card_id) return 'free';
    const here = this.o.board.item(r.card_id);
    if (here) return entryProposal(here) ? 'shown' : 'taken';
    const c = this.o.store.card(r.card_id);
    if (!c) return 'dismissed';
    const proposal = c.state === 'proposal' && !!c.entry;
    if (!c.deleted_at) return proposal && c.canvas_id === this.canvas ? 'shown' : 'taken';
    return proposal && fromJson(c.proposal)?.superseded ? 'free' : 'dismissed';
  }

  private named = new Map<string, { title: string; body: string; named: Named }>();
  /** The archived cards' subjects, read again only once the archive changed. */
  private archived: { rev: string; subjects: Subject[] } | undefined;

  private subject(i: Item): Subject {
    const urls = [i.entry?.url, i.contribution?.url, i.pr?.url, i.adopted?.pr?.url, ...(i.morePrs ?? []).map((p) => p.url), ...(i.followsPrs ?? []).map((p) => p.url)].flatMap((u) => (u ? [entryKey(u)] : []));
    // an issue's own text mentions others in passing
    if (i.entry || i.contribution) return { repo: i.repo, urls, issues: [], prs: [] };
    const had = this.named.get(i.id);
    const named = had && had.title === i.title && had.body === i.body ? had.named : namedIn(i.title, i.body);
    if (named !== had?.named) this.named.set(i.id, { title: i.title, body: i.body, named });
    return { repo: i.repo, ...named, urls: [...urls, ...named.urls] };
  }

  /** Whether an entry has a card other than its proposal: one Obeya knows it by, or one that names it in its words, archived ones too. */
  private claims(): (e: Pick<ForgeEntryRow, 'url' | 'number' | 'kind' | 'repo'>) => boolean {
    const { store, board } = this.o;
    const rev = store.archiveRev(this.canvas);
    if (this.archived?.rev !== rev) this.archived = { rev, subjects: store.archivedSubjects(this.canvas).map((r) => archivedSubject(r, board.home)) };
    const items = board.items();
    if (this.named.size > 2 * items.length + 50) this.named.clear();
    const all = [...items.filter((i) => !(i.state === 'proposal' && i.entry)).map((i) => this.subject(i)), ...this.archived.subjects];
    const urls = new Set(all.flatMap((s) => s.urls));
    const numbers = new Set(all.flatMap((s) => [...s.issues.map((n) => `issue:${s.repo}:${n}`), ...s.prs.map((n) => `pr:${s.repo}:${n}`)]));
    return (e) => urls.has(entryKey(e.url)) || numbers.has(`${e.kind}:${e.repo}:${e.number}`);
  }

  /** A proposal that keeps its place under the note against newer entries: the owner did something with it, or is at it. */
  private kept(i: Item, entry: StoredEntry): boolean {
    return !!entry.own || !!i.agent || !!i.machine || !!i.proposal?.revising || !!i.proposal?.questions.length || (!!entry.opened && Date.now() - Date.parse(entry.opened) < OPENED_MS);
  }

  /** What has to change on the canvas for its proposals of a kind to be the right ones. */
  private plan(kind: EntryKind) {
    const on = new Set(this.on(kind).map((r) => r.id));
    const claimed = this.claims();
    const items = new Map(this.o.board.items().map((i) => [i.id, i]));
    // of the closed ones only those still on the canvas matter: a history as long as the repository's stays out
    const rows = this.rows().filter((r) => r.kind === kind && on.has(r.repo) && (r.open || items.has(r.card_id!)));
    const stands = new Map(rows.map((r) => [r, this.standing(r)]));
    const may = (r: ForgeEntryRow) => !!r.open && !claimed(r);
    const shown = rows.flatMap((r) => {
      const item = stands.get(r) === 'shown' ? items.get(r.card_id!) : undefined;
      return item ? [{ row: r, item, entry: fromJson(this.o.board.row(item.id).entry)! }] : [];
    });
    const stays = shown.filter((s) => may(s.row));
    // under the note, beside those the owner brought there
    const under = stays.filter((s) => underNote(s.item, kind) && !s.entry.picked);
    const kept = under.filter((s) => this.kept(s.item, s.entry));
    // one whose text could not be read takes no other's place
    const free = rows.filter((r) => stands.get(r) === 'free' && may(r) && !this.unread.has(r.url));
    const open = [...under.filter((s) => !kept.includes(s)).map((s) => s.row), ...free].sort((a, b) => b.at.localeCompare(a.at) || b.number - a.number);
    const chosen = new Set(open.slice(0, Math.max(0, ENTRIES_SHOWN - kept.length)));
    return {
      withdraw: shown.filter((s) => !may(s.row) || (under.includes(s) && !kept.includes(s) && !chosen.has(s.row))),
      create: free.filter((r) => chosen.has(r) || this.wanted.has(r.url)),
      stale: stays.filter((s) => !s.entry.own && s.entry.read < s.row.updated && (chosen.has(s.row) || !under.includes(s) || kept.includes(s))),
    };
  }

  private syncSoon: ReturnType<typeof setTimeout> | undefined;
  private syncing: Promise<void> | undefined;

  /** The canvas changed (a proposal dismissed, taken or moved, a card that names an entry): what shows follows. */
  private later() {
    if (this.stopped || this.syncSoon || !this.anyOn()) return;
    this.syncSoon = setTimeout(() => {
      this.syncSoon = undefined;
      this.sync().catch((e) => console.error('Entries of the forge:', messageOf(e)));
    }, 20);
  }

  /** Brings the proposals on the canvas in line with the entries, reading the texts it lacks from the forge first. */
  sync(): Promise<void> {
    this.syncing = (this.syncing ?? Promise.resolve())
      .catch(() => {})
      .then(async () => {
        for (;;) {
          if (this.stopped) return;
          const lacking = ENTRY_KINDS.flatMap((k) => {
            const p = this.plan(k);
            return [...p.create, ...p.stale.map((s) => s.row)];
          }).filter((r) => !this.unread.has(r.url) && this.texts.get(r.url)?.updated !== r.updated);
          if (!lacking.length) break;
          await Promise.all(lacking.map((r) => this.readText(r)));
        }
        for (const kind of ENTRY_KINDS) this.apply(kind);
      });
    return this.syncing;
  }

  private async readText(r: ForgeEntryRow) {
    const repo = this.o.repos().find((x) => x.id === r.repo);
    const still = this.still(r.kind, r.repo);
    try {
      const e = repo && (await this.o.forge.entry?.(repo.path, r.kind, r.url));
      if (!still()) return;
      if (!e) return void this.unread.add(r.url);
      const row = this.o.store.forgeEntries(this.canvas).find((x) => x.url === r.url);
      if (!row) return;
      // read before a newer change the list told of meanwhile
      if (row.updated > e.updated) return void this.unread.add(r.url);
      // closed since the list was read
      if (!e.open) return this.close([row]);
      this.texts.set(r.url, { updated: e.updated, body: visibleText(e.body) });
      this.save([{ ...row, title: oneLine(visibleText(e.title)), updated: e.updated }]);
    } catch (e) {
      this.unread.add(r.url);
      if (repo && still()) this.fail(`${r.kind}:${repo.id}`, e);
    }
  }

  private apply(kind: EntryKind) {
    const note = this.noteAt(kind);
    if (!note) return;
    const { board } = this.o;
    const p = this.plan(kind);
    for (const s of p.withdraw) board.withdrawEntry(s.item.id);
    const text = (r: ForgeEntryRow) => (this.texts.get(r.url)?.updated === r.updated ? cut(this.texts.get(r.url)!.body) : undefined);
    for (const s of p.stale) {
      const body = text(s.row);
      if (body !== undefined) board.changeEntry(s.item.id, { read: s.row.updated }, { title: s.row.title, body });
    }
    const create = p.create.filter((r) => text(r) !== undefined);
    if (create.length) {
      const others = ENTRY_KINDS.flatMap((k) => (k !== kind && this.noteAt(k) ? [entryNoteBox(this.noteAt(k)!)] : []));
      const slots = entrySlots(note, [...this.boxes(), ...others], create.length);
      create.forEach((r, i) => {
        const picked = this.wanted.delete(r.url);
        const entry: StoredEntry = { kind, url: r.url, number: r.number, author: r.author, at: r.at, under: true, ...(picked ? { picked: true as const } : {}), read: r.updated };
        const id = board.proposeEntry(r.card_id, { repo: r.repo, title: r.title, body: text(r)!, entry, at: slots[i]! });
        this.save([{ ...r, card_id: id }]);
      });
    }
    this.untangle(kind, note);
  }

  /** A dismissed proposal brought back finds its place taken meanwhile, by another or one accepted since: it goes to the next free one. */
  private untangle(kind: EntryKind, note: { x: number; y: number }) {
    const under = this.o.board.items().filter((i) => underNote(i, kind));
    const seen = new Set(this.o.board.items().flatMap((i) => (i.parent || under.includes(i) ? [] : [`${i.x},${i.y}`])));
    for (const i of under) {
      const at = `${i.x},${i.y}`;
      if (seen.has(at)) this.o.board.changeEntry(i.id, {}, entrySlots(note, this.boxes(new Set([i.id])), 1)[0]!);
      else seen.add(at);
    }
  }

  // ---------------------------------------------------------------- what the owner sees

  /** The entries a note stands for: proposals of its kind and those no card shows, the newest first. */
  private standFor(kind: EntryKind, claimed = this.claims()): { row: ForgeEntryRow; shown: boolean }[] {
    const on = new Set(this.on(kind).map((r) => r.id));
    return this.rows().flatMap((row) => {
      if (row.kind !== kind || !on.has(row.repo) || !row.open || claimed(row)) return [];
      const s = this.standing(row);
      return s === 'free' || s === 'shown' ? [{ row, shown: s === 'shown' }] : [];
    });
  }

  private shown(): Pick<CanvasSnapshot, 'anchors' | 'entryHint'> {
    const claimed = this.anyOn() ? this.claims() : undefined;
    const anchors = ENTRY_KINDS.flatMap((kind): EntryAnchor[] => {
      const at = this.noteAt(kind);
      const on = this.on(kind);
      if (!at || !on.length) return [];
      const all = this.standFor(kind, claimed);
      const fresh = all.flatMap((e) => (e.row.fresh ? [e.row.fresh] : []));
      const failed = on.flatMap((r) => {
        const why = this.failed.get(`${kind}:${r.id}`);
        return why ? [on.length > 1 ? `${r.id}: ${why}` : why] : [];
      });
      return [
        {
          kind,
          ...at,
          more: all.filter((e) => !e.shown).length,
          rev: createHash('sha1').update(JSON.stringify(all.map((e) => [e.row.url, e.row.title, e.shown, e.row.fresh]))).digest('hex').slice(0, 12),
          ...(on.some((r) => this.cut.has(`${kind}:${r.id}`)) ? { older: true as const } : {}),
          ...(on.some((r) => this.unreadYet(kind, r)) ? { reading: true as const } : {}),
          ...(failed.length ? { failed: failed.join('\n') } : {}),
          ...(fresh.length ? { fresh: { n: fresh.length, since: fresh.reduce((a, b) => (a < b ? a : b)) } } : {}),
        },
      ];
    });
    const hint = anchors.length ? undefined : this.hint();
    return { ...(anchors.length ? { anchors } : {}), ...(hint ? { entryHint: hint } : {}) };
  }

  /** What a note's list shows. */
  list(kind: EntryKind): EntryList {
    const all = this.standFor(kind);
    const lines = all.map(
      ({ row: r, shown }): EntryLine => ({
        kind,
        repo: r.repo,
        url: r.url,
        number: r.number,
        title: r.title,
        author: r.author,
        at: r.at,
        ...(shown ? { card: r.card_id! } : {}),
        ...(r.fresh ? { fresh: true as const } : {}),
      }),
    );
    const older = this.on(kind).flatMap((r) => {
      const one = this.cut.has(`${kind}:${r.id}`) && lines.find((l) => l.repo === r.id);
      return one ? [{ repo: r.id, url: one.url.replace(/\/(issues|pulls?)\/\d+\/?$/, (_, p: string) => (p === 'issues' ? '/issues' : '/pulls')) }] : [];
    });
    return { lines, older };
  }

  /** The owner had the note in view, or a list of these of its entries (`urls`): none of them is new any more. */
  seen(kind: EntryKind, urls?: string[]) {
    const fresh = this.rows().filter((r) => r.kind === kind && r.fresh && (!urls || urls.includes(r.url)));
    if (!fresh.length) return;
    this.save(fresh.map((r) => ({ ...r, fresh: null })));
    this.o.board.changed();
  }

  /** The owner opened a proposal: it does not go for a newer one while they may be at it. */
  open(cardId: string) {
    const i = this.o.board.item(cardId);
    if (i && entryProposal(i)) this.o.board.changeEntry(cardId, { opened: new Date().toISOString() });
  }

  /** The owner picks an entry from the note's list: its proposal comes onto the canvas beside those Obeya picked. Returns its card. */
  async bring(kind: EntryKind, url: string): Promise<string> {
    const e = this.standFor(kind).find((x) => x.row.url === url);
    if (!e) throw new BadRequest('entryGone', 'the entry is closed, or has a card by now');
    if (!e.shown) {
      this.unread.delete(url);
      this.wanted.add(url);
      await this.sync();
      this.wanted.delete(url);
    }
    const row = this.rows().find((r) => r.url === url);
    if (!row || this.standing(row) !== 'shown') throw new BadRequest('entryGone', row?.open ? 'the entry could not be read from its forge' : 'the entry is closed');
    return row.card_id!;
  }

  /** The open proposal of a pull request, by its address. */
  proposalOf(url: string): Item | undefined {
    return this.o.board.items().find((i) => i.state === 'proposal' && !!i.entry && entryKey(i.entry.url) === entryKey(url));
  }

  // ---------------------------------------------------------------- the offer to turn it on

  /** The first card on the canvas that reviews a pull request or is about an issue, while the owner neither took nor declined the offer. */
  private hint(): EntryHint | undefined {
    if (this.o.store.setting(this.canvas, HINT) !== null) return undefined;
    const lists = new Set(this.o.repos().flatMap((r) => (r.lists ? [r.id] : [])));
    if (!lists.size) return undefined;
    // asked while the board builds its snapshot, whose cards are read already
    const cards = this.o.board
      .items()
      .filter((i) => i.kind === 'task' && i.source === 'manual' && lists.has(i.repo) && i.state !== 'proposal' && i.state !== 'idea' && !i.prototypeOf && !finished(i.state))
      .sort((a, b) => a.createdAt!.localeCompare(b.createdAt!));
    for (const i of cards) {
      if (i.contribution) return { card: i.id, kind: 'pr' };
      const s = i.proposed || i.retro ? undefined : this.subject(i);
      if (s && (s.issues.length || s.urls.some((u) => /\/issues\/\d+$/.test(u)))) return { card: i.id, kind: 'issue' };
    }
    return undefined;
  }

  /** The owner answered the offer: it does not come back on this canvas. */
  endHint() {
    this.o.store.setSetting(this.canvas, HINT, 'done');
    this.o.board.changed();
  }
}

/** The entries a card is about: the addresses it holds, and the numbers its words name in its repository. */
interface Subject extends Named {
  repo: string;
}

function archivedSubject(r: Pick<CardRow, 'repo' | 'title' | 'body' | 'entry' | 'contribution' | 'pr' | 'adopted'>, home: string): Subject {
  const entry = fromJson(r.entry);
  const contribution = fromJson(r.contribution);
  const pr = fromJson(r.pr);
  const urls = [entry?.url, contribution?.url, pr?.url, ...(pr?.more ?? []).map((p) => p.url), fromJson(r.adopted)?.pr?.url].flatMap((u) => (u ? [entryKey(u)] : []));
  const repo = r.repo ?? home;
  if (entry || contribution) return { repo, urls, issues: [], prs: [] };
  const named = namedIn(r.title ?? '', r.body ?? '');
  return { repo, ...named, urls: [...urls, ...named.urls] };
}

/** An issue's text as long as a card's may be. */
const cut = (text: string) => (text.length > BODY_MAX ? `${text.slice(0, BODY_MAX - 2)} …` : text);

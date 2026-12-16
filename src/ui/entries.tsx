// Issues and pull requests Obeya proposes by itself (design: The canvas, Proposals from the forge):
// the note their cards hang under with the list of the rest, the list of new ones on the phone, and
// on a card about the first one the offer to turn it on. Their cards are proposals like any other.

import { type RefObject, useEffect, useRef, useState } from 'react';
import { type Bounds } from '../core/layout';
import { entryProposal } from '../core/entries';
import type { Entry, EntryAnchor, EntryKind, EntryLine, EntryList, Item, RepoRef } from '../core/types';
import { api, failText } from './api';
import { plain } from './markdown';
import { useLatest } from './latest';
import { useMenuClose } from './menu';
import { usePageVisible } from './seen';
import { INPUT } from './stalls';
import { ago, t } from './strings';

/** How long ago something was, kept current while it shows. */
export function Ago({ at }: { at: string }) {
  const [, tick] = useState(0);
  useEffect(() => {
    const h = setInterval(() => tick((n) => n + 1), 60_000);
    return () => clearInterval(h);
  }, []);
  return <>{ago(at)}</>;
}

/** Under the title of an open card made from an issue or pull request: the original, whose it is and how old. */
export const EntryOf = ({ entry }: { entry: Entry }) => (
  <p className="p-src">
    <a href={entry.url} target="_blank" rel="noreferrer" title={t.entries.open}>
      {t.entries.link(entry)} ↗
    </a>{' '}
    {t.entries.by(entry.author)} · <Ago at={entry.at} />
  </p>
);

/** The note the proposals of a kind hang under: its name, and how many open ones show no card. */
export function EntryNote({ a, b, none, dragging, listed, onList }: { a: EntryAnchor; b: Bounds; /** No card hangs under it either. */ none: boolean; dragging: boolean; /** Its list is open. */ listed: boolean; onList: () => void }) {
  return (
    // a press on the note moves it, like a card; one on its button there is no move
    <div className={['entry-note', dragging && 'dragging'].filter(Boolean).join(' ')} data-kind={a.kind} title={t.entries.move} style={{ left: b.x, top: b.y, width: b.w, height: b.h }}>
      <b>{t.entries.note[a.kind]}</b>
      <span className="en-side" onPointerDown={(e) => (e.target as Element).closest('button') && e.stopPropagation()}>
        {a.more > 0 ? (
          <button aria-expanded={listed} title={a.failed ?? ''} onClick={onList}>
            {t.entries.more(a.more, !!a.older)} <span aria-hidden>{listed ? '▴' : '▾'}</span>
          </button>
        ) : (
          !a.failed && none && <span>{a.reading ? t.entries.reading : t.entries.none}</span>
        )}
        {a.failed && (
          <button className="en-failed" aria-expanded={listed} title={a.failed} onClick={onList}>
            {t.entries.failed}
          </button>
        )}
      </span>
    </div>
  );
}

/** The kinds whose entries the list shows, read from the server again whenever the canvas's notes change. */
function useEntryLists(canvas: string, kinds: EntryKind[], rev: string): { lists: EntryList[] | null; error: string } {
  const [lists, setLists] = useState<EntryList[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let gone = false;
    Promise.all(kinds.map((k) => api.entries(canvas, k))).then(
      (l) => gone || (setLists(l), setError('')),
      (e) => gone || setError(failText(e)),
    );
    return () => void (gone = true);
  }, [canvas, kinds.join(), rev]);
  return { lists, error };
}

/** What changes in a note's list shows in the snapshot as this. */
const revOf = (anchors: EntryAnchor[]) => anchors.map((a) => `${a.kind}:${a.rev}`).join(' ');

/** Entries as rows: a click brings one onto the canvas as a proposal (or goes to it there) and opens it. */
function Lines({ canvas, lines, repos, onOpen }: { canvas: string; lines: EntryLine[]; repos: RepoRef[]; onOpen: (card: string) => void }) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const pick = async (l: EntryLine) => {
    if (busy) return;
    setBusy(l.url);
    setError('');
    try {
      onOpen(l.card ?? (await api.bringEntry(canvas, l.kind, l.url)).card);
    } catch (e) {
      setError(failText(e));
    } finally {
      setBusy(null);
    }
  };
  return (
    <>
      {error && <p className="p-error">{error}</p>}
      <ul className="en-lines">
        {lines.map((l) => (
          <li key={l.url}>
            <button disabled={busy !== null} aria-busy={busy === l.url} onClick={() => void pick(l)}>
              <span className="en-who">
                {repos.length > 1 && `${repos.find((r) => r.id === l.repo)?.name ?? l.repo} · `}
                {t.entries.kind(l)} · <Ago at={l.at} />
              </span>
              <span className="en-ttl">{plain(l.title)}</span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

/** Where a note's list stands on the screen: under the note, or above it where there is more room. */
export interface ListPlace {
  left: number;
  /** The note's top and bottom. */
  top: number;
  bottom: number;
  view: { left: number; top: number; right: number; bottom: number };
}
const LIST_W = 380;
const LIST_MIN = 260;

/** The list of a note's entries that no card shows, over the canvas at the note, which it moves with. */
export function EntryListMenu({ canvas, a, at, repos, onOpen, onClose }: { canvas: string; a: EntryAnchor; at: ListPlace; repos: RepoRef[]; onOpen: (card: string) => void; onClose: () => void }) {
  const box = useRef<HTMLDivElement>(null);
  // a press on the note's own button closes it there
  const note = useRef<HTMLElement | null>(null);
  note.current = document.querySelector<HTMLElement>(`.entry-note[data-kind="${a.kind}"] .en-side`);
  useMenuClose(true, [box, note] as RefObject<HTMLElement | null>[], onClose, true);
  const { lists, error } = useEntryLists(canvas, [a.kind], revOf([a]));
  const list = lists?.[0];
  const rest = list?.lines.filter((l) => !l.card) ?? [];
  const below = at.view.bottom - at.bottom - 14;
  const above = at.top - at.view.top - 14;
  const up = below < LIST_MIN && above > below;
  const left = Math.max(at.view.left + 8, Math.min(at.left, at.view.right - LIST_W - 8));
  return (
    <div
      ref={box}
      className="entry-list"
      role="dialog"
      aria-label={t.entries.note[a.kind]}
      style={{ left, width: LIST_W, maxHeight: Math.max(LIST_MIN, up ? above : below), ...(up ? { bottom: innerHeight - at.top + 6 } : { top: at.bottom + 6 }) }}
    >
      {a.failed && (
        <p className="en-why">
          {t.entries.failedLong}
          <code>{a.failed}</code>
        </p>
      )}
      {error && <p className="p-error">{error}</p>}
      {rest.length > 0 && <p className="hint">{t.entries.bringHint}</p>}
      <Lines canvas={canvas} lines={rest} repos={repos} onOpen={onOpen} />
      {list?.older.map((o) => (
        <a key={o.repo} className="link en-older" href={o.url} target="_blank" rel="noreferrer">
          {t.entries.older(list.older.length > 1 || repos.length > 1 ? (repos.find((r) => r.id === o.repo)?.name ?? o.repo) : undefined)}
        </a>
      ))}
    </div>
  );
}

/**
 * The new issues and pull requests of a canvas, as the phone lists them in a panel: those new when
 * the owner opened it, which stay listed while they go through them, however long that takes, and
 * those that arrive meanwhile. Being in this list counts as seen.
 */
export function FreshEntries({ canvas, anchors, repos, kept, onOpen }: { canvas: string; anchors: EntryAnchor[]; repos: RepoRef[]; /** What the list showed before, by canvas, while a card of it is open. */ kept: Map<string, Set<string>>; onOpen: (card: string) => void }) {
  const { lists, error } = useEntryLists(canvas, anchors.map((a) => a.kind), revOf(anchors));
  const visible = usePageVisible();
  const fresh = kept.get(canvas) ?? new Set<string>();
  for (const l of lists?.flatMap((x) => x.lines) ?? []) if (l.fresh) fresh.add(l.url);
  kept.set(canvas, fresh);
  useEffect(() => {
    if (!visible || !lists) return;
    for (const { lines } of lists) {
      const urls = lines.flatMap((l) => (l.fresh ? [l.url] : []));
      if (urls.length) api.entriesSeen(canvas, lines[0]!.kind, urls).catch(console.error);
    }
  }, [visible, lists]);
  const lines = lists?.flatMap((x) => x.lines).filter((l) => fresh.has(l.url)) ?? [];
  return (
    <div className="en-fresh">
      {error && <p className="p-error">{error}</p>}
      {lists && !lines.length && <p className="ph-none">{t.entries.freshGone}</p>}
      <Lines canvas={canvas} lines={lines} repos={repos} onOpen={onOpen} />
    </div>
  );
}

/** Both kinds' new ones in one row: "3 new issues, 1 new pull request", and since when. */
export function freshRow(anchors: EntryAnchor[]): { text: string; since: string } {
  const n = (k: EntryKind) => anchors.find((a) => a.kind === k)?.fresh?.n ?? 0;
  const since = anchors.flatMap((a) => a.fresh?.since ?? []).sort()[0] ?? '';
  return { text: t.entries.fresh(n('issue'), n('pr')), since };
}

/** The owner opened a proposal of an entry: the server keeps it on the canvas while they may be at it. */
export function useEntryOpened(item: Item) {
  const kind = entryProposal(item) ? item.entry!.kind : undefined;
  useEffect(() => {
    if (kind) api.entryOpened(item.id, kind).catch(console.error);
  }, [item.id, kind]);
}

/** Without a move, a key or a scroll for this long, nobody is taken to look at the page. */
const IDLE_MS = 60_000;

/** Whether somebody looks at the page, as far as it can tell: it is in view and was used within the last minute. */
function usePresent(): boolean {
  const visible = usePageVisible();
  const [used, setUsed] = useState(true);
  const usedNow = useLatest(used);
  useEffect(() => {
    let last = Date.now();
    const use = () => {
      last = Date.now();
      if (!usedNow.current) setUsed(true);
    };
    for (const type of INPUT) addEventListener(type, use, { capture: true, passive: true });
    const h = setInterval(() => Date.now() - last > IDLE_MS && setUsed(false), 5000);
    return () => {
      clearInterval(h);
      for (const type of INPUT) removeEventListener(type, use, { capture: true });
    };
  }, []);
  return visible && used;
}

/** How long a note has to be in view before its entries count as seen: passing over it on the way elsewhere is no look. */
const LOOK_MS = 800;

/**
 * The kinds whose note the owner has before them (`inView`: those on the screen with nothing over
 * them): what is new there counts as seen, and arrives seen while it stays so.
 */
export function useNotesSeen(canvas: string, anchors: EntryAnchor[], inView: EntryKind[]): (kind: EntryKind) => boolean {
  const present = usePresent();
  const before = present ? inView.join() : '';
  const [seeing, setSeeing] = useState('');
  useEffect(() => {
    if (!before) return setSeeing('');
    const h = setTimeout(() => setSeeing(before), LOOK_MS);
    return () => clearTimeout(h);
  }, [before]);
  // what left the view counts no longer at once
  const now = before.split(',').filter((k) => k && seeing.split(',').includes(k));
  const fresh = anchors.filter((a) => a.fresh && now.includes(a.kind));
  useEffect(() => {
    for (const a of fresh) api.entriesSeen(canvas, a.kind).catch(console.error);
  }, [canvas, revOf(fresh)]);
  return (kind) => now.includes(kind);
}

/** On the first card about an issue or pull request: the offer to propose new ones by itself. Either answer ends it on this canvas. */
export function EntryOffer({ kind, onTurnOn, onDecline }: { kind: EntryKind; onTurnOn: () => Promise<void>; onDecline: () => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const go = (fn: () => Promise<void>) => async () => {
    setBusy(true);
    setError('');
    try {
      await fn();
    } catch (e) {
      setError(failText(e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="entry-offer">
      <p>{t.entries.offer[kind]}</p>
      <div className="eo-acts">
        <button className="btn small" disabled={busy} onClick={go(onTurnOn)}>
          {t.entries.turnOn}
        </button>
        <button className="link" disabled={busy} onClick={go(onDecline)}>
          {t.entries.decline}
        </button>
      </div>
      {error && <p className="p-error">{error}</p>}
    </div>
  );
}

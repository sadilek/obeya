// Issues and pull requests of a repository's forge as the canvas proposes them: their text as it may
// reach an agent, which of them a card is about already, and where their cards stand under the note.

import { withoutComments } from './plain';
import { type Bounds, CARD_SIZE, freeSpotNear, GAP, overlaps } from './layout';
import type { EntryKind, Item } from './types';

/** What turns a kind on for a repository in Obeya's configuration. */
export const ENTRY_SETTING = { issue: 'proposeIssues', pr: 'proposePrs' } as const satisfies Record<EntryKind, string>;

/** How many proposals hang under a note at most; its list has the rest. */
export const ENTRIES_SHOWN = 5;

/** The note the proposals of a kind hang under: as wide as they are. */
export const ENTRY_NOTE: readonly [number, number] = [CARD_SIZE.task[0], 48];

export const entryNoteBox = (a: { x: number; y: number }): Bounds => ({ x: a.x, y: a.y, w: ENTRY_NOTE[0], h: ENTRY_NOTE[1] });

/** The first `n` free places for proposals in the column under a note, from the top; what stands in the column is passed over. */
export function entrySlots(anchor: { x: number; y: number }, taken: Bounds[], n: number): { x: number; y: number }[] {
  const [w, h] = CARD_SIZE.task;
  const out: { x: number; y: number }[] = [];
  let y = anchor.y + ENTRY_NOTE[1] + GAP;
  while (out.length < n) {
    const box = { x: anchor.x, y, w, h };
    const inWay = taken.filter((b) => overlaps(b, box));
    if (!inWay.length) out.push({ x: anchor.x, y });
    // below what is in the way, on the column's own rhythm where that is one of its cards
    y = inWay.length ? Math.max(...inWay.map((b) => b.y + b.h)) + GAP : y + h + GAP;
  }
  return out;
}

/**
 * Where a note goes when its kind is turned on: free, in the owner's view, with room for `cards`
 * proposals under it; where the view has no such room, for fewer of them.
 */
export function entryNoteSpot(want: { x: number; y: number }, view: Bounds | undefined, taken: Bounds[], cards: number): { x: number; y: number } {
  const [w, h] = CARD_SIZE.task;
  const size = (n: number) => [w, ENTRY_NOTE[1] + n * (GAP + h)] as const;
  if (view)
    for (let n = Math.max(1, Math.min(cards, ENTRIES_SHOWN)); n > 0; n--) {
      const [, tall] = size(n);
      const at = freeSpotNear({ x: want.x - w / 2, y: view.y + GAP }, size(n), taken, view);
      if (at.x >= view.x && at.x + w <= view.x + view.w && at.y >= view.y && at.y + tall <= view.y + view.h) return { x: Math.round(at.x), y: Math.round(at.y) };
    }
  const at = freeSpotNear({ x: want.x - w / 2, y: want.y - ENTRY_NOTE[1] / 2 }, size(ENTRIES_SHOWN), taken);
  return { x: Math.round(at.x), y: Math.round(at.y) };
}

/** Characters that show nowhere and can spell out words only a model reads (Unicode's tag block). */
const UNSEEN = /[\u{E0000}-\u{E007F}]/gu;
/** A code block's head in a quote; what follows the marks shows on no card. */
const QUOTED_FENCE = /^((?:[ \t]*>)+[ \t]*(?:~{3,}|`{3,}(?![^\n]*`)))[^\n]*$/gm;
const IMAGE_TITLE = /(!\[[^\]]*\]\(\s*<?[^)\s>]+>?)\s+(?:"[^"]*"|'[^']*')\s*\)/g;

/**
 * A text from the forge as its card shows it, so that an agent reads nothing the owner could not:
 * without HTML comments, which the forge's page hides too (code keeps its own, as both show them),
 * characters that show nowhere, and what stands beside a code block's marks or an image's address.
 */
export const visibleText = (md: string): string =>
  withoutComments(md.replace(UNSEEN, '').replaceAll('\r\n', '\n'), {
    unclosed: true,
    text: (t) => t.replace(QUOTED_FENCE, '$1').replace(IMAGE_TITLE, '$1)'),
    fence: (line) => /^\s*(?:`+|~+)/.exec(line)![0],
  })
    .replace(/\n{3,}/g, '\n\n')
    .trim();

/** A forge address without its protocol, `www.`, trailing slash, query and letter case, GitHub's and Forgejo's path of a pull request alike. */
export const entryKey = (url: string) =>
  url
    .trim()
    .replace(/^https?:\/\/(www\.)?/i, '')
    .replace(/[?#].*$/, '')
    .replace(/\/+$/, '')
    .replace(/\/pulls\/(\d+)$/, '/pull/$1')
    .toLowerCase();

/** An address of an issue or pull request in a text. */
const ADDRESS = /https?:\/\/[^\s<>"'`)\]]+?\/(?:issues|pulls?)\/\d+/gi;
/** "Issue #90", "Issues #3, #4 und #5", "issue 90" as dictated. */
const ISSUES = /(?<![\w/#-])(?:issues?|tickets?)[\s:]+(?:(?:nr\.?|no\.?|number|nummer)\s*)?#?(\d+)((?:\s*(?:,|and|und|&|\+)\s*(?:and\s+|und\s+)?#\d+)*)/gi;
const PRS = /(?<![\w/#-])(?:prs?|pull[ -]?requests?)[\s:]+(?:(?:nr\.?|no\.?|number|nummer)\s*)?#?(\d+)((?:\s*(?:,|and|und|&|\+)\s*(?:and\s+|und\s+)?#\d+)*)/gi;
/** `#90` on its own; in `owner/repo#90` it is another repository's. */
const BARE = /(?<![\w/&#-])#(\d+)\b/g;

const numbers = (re: RegExp, text: string) => [...text.matchAll(re)].flatMap((m) => [Number(m[1]), ...[...(m[2] ?? '').matchAll(/#(\d+)/g)].map((x) => Number(x[1]))]);

/** The issues and pull requests a card's words name, as what they are about: by address (`entryKey`), and by number in the card's own repository. */
export interface Named {
  urls: string[];
  issues: number[];
  prs: number[];
}

/**
 * The issues and pull requests a card is about by its words: every address in them, "Issue #90"
 * anywhere, a bare `#90` and "PR #5" in the title alone, since a text mentions those in passing.
 */
export function namedIn(title: string, body: string): Named {
  const prs = numbers(PRS, title);
  return {
    urls: [...`${title}\n${body}`.matchAll(ADDRESS)].map((m) => entryKey(m[0])),
    issues: [...numbers(ISSUES, `${title}\n${body}`), ...numbers(BARE, title).filter((n) => !prs.includes(n))],
    prs,
  };
}

/** A proposal Obeya made from the forge by itself that waits for the owner. */
export const entryProposal = (i: Pick<Item, 'state' | 'entry'>) => i.state === 'proposal' && !!i.entry;

/** A proposed pull request: taken on, it becomes a review card; its text is the contributor's, and no agent reworks it. */
export const proposedPr = (i: Pick<Item, 'state' | 'entry'>) => entryProposal(i) && i.entry!.kind === 'pr';

/** Whether a proposal hangs under its note: one the owner moved or put into a group does not. */
export const underNote = (i: Pick<Item, 'state' | 'entry' | 'group'>, kind: EntryKind) => entryProposal(i) && i.entry!.kind === kind && !!i.entry!.under && !i.group;

// Cards from outside Obeya: an agent in a terminal or an editor (Claude Code, Codex, Gemini, OpenCode,
// with the skill Obeya installs for them, outside-skill.ts) writes a JSON file into the inbox in
// Obeya's home. Obeya reads the folder as it starts and every few seconds after (file events are not
// to be relied on, on Windows least of all), and makes each file a proposal on the canvas whose
// folders hold the folder the agent works in, checked against the cards there as a worker's is. What
// became of it goes into the file, which moves on to `done/` or `failed/`; while it is checked, it
// lies in `checking/`. No port, no key: a file only ever becomes a proposal, which the owner accepts
// or not.

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { laterTime } from '../core/card';
import { cardNumbersIn, cardTag } from '../core/card-number';
import { clip, messageOf } from '../core/text';
import type { Item, Outside, Overlap } from '../core/types';
import type { CanvasRuntime } from './canvas';
import type { Found } from './duplicates';

/** The inbox's folder in Obeya's home. */
export const INBOX_DIR = 'inbox';
/** Its folders for files being checked, taken and refused. */
const CHECKING = 'checking';
const DONE = 'done';
const FAILED = 'failed';
/** How often Obeya looks into the inbox. */
export const INBOX_POLL_MS = 3000;
/** How long a file that is no JSON yet counts as still being written. */
const WRITING_MS = 10_000;
const TITLE_MAX = 200;
const TEXT_MAX = 20_000;
const NOTE_MAX = 2000;

/** A file in the inbox (design: Cards from outside); fields it does not know stay in it untouched. */
export const INBOX_FILE = z
  .object({
    title: z.string().trim().min(1),
    text: z.string().optional(),
    idea: z.boolean().optional(),
    startAt: z.string().optional(),
    reason: z.string().optional(),
    folder: z.string().optional(),
    canvas: z.string().optional(),
    from: z.string().optional(),
    distinct: z.object({ card: z.string(), why: z.string() }).optional(),
  })
  .passthrough();
type InboxFile = z.infer<typeof INBOX_FILE>;

/** A canvas as a refused file lists it, for the agent to ask its user which one is meant. */
interface Listed {
  name: string;
  folders: string[];
}

/** What Obeya writes into a file as it moves on: the card, or why there is none. */
export type InboxResult =
  | {
      canvas: string;
      card: string;
      url?: string;
      /** No new card: this one, there already, is about the same (and got what the proposal adds). */
      duplicate?: { title: string; state: string; why: string };
      /** The new card shares a part with this one there already. */
      overlaps?: { card: string; title: string; why: string };
    }
  | { error: string; canvases: Listed[] };

/**
 * Reads the inbox in `home` and makes proposals of its files on `canvases`. `url`: where Obeya
 * answers, for the link to the card; `userHome`: the home a folder is shown under as `~`.
 */
export class Inbox {
  private timer?: ReturnType<typeof setInterval>;
  /** The files being taken, by name. */
  private taking = new Set<string>();
  private readonly dir: string;
  private readonly userHome: string;

  constructor(
    private o: {
      home: string;
      canvases: () => CanvasRuntime[];
      url?: () => string | undefined;
      userHome?: string;
      pollMs?: number;
      log?: (line: string) => void;
    },
  ) {
    this.dir = join(o.home, INBOX_DIR);
    this.userHome = o.userHome ?? homedir();
  }

  start(): this {
    // there from the start, for an agent whose tool writes no folder of its own
    try {
      mkdirSync(this.dir, { recursive: true });
    } catch (e) {
      this.o.log?.(`Obeya: the inbox ${this.dir} cannot be made: ${messageOf(e)}`);
    }
    void this.look();
    this.timer = setInterval(() => void this.look(), this.o.pollMs ?? INBOX_POLL_MS);
    return this;
  }

  stop() {
    clearInterval(this.timer);
  }

  /**
   * One look into the inbox: each file not taken yet becomes a proposal (one in `checking/` was
   * being checked when Obeya stopped). Resolves once each of them is settled.
   */
  async look(): Promise<void> {
    const files = [...this.list(this.dir), ...this.list(join(this.dir, CHECKING))].filter((f) => !this.taking.has(f.name));
    await Promise.all(files.map((f) => this.take(f.path, f.name)));
  }

  private list(dir: string): { path: string; name: string }[] {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
        .map((e) => ({ path: join(dir, e.name), name: e.name }));
    } catch {
      return [];
    }
  }

  private async take(path: string, name: string) {
    this.taking.add(name);
    try {
      let json: unknown;
      try {
        json = JSON.parse(readFileSync(path, 'utf8'));
      } catch (e) {
        // written by a tool that writes in parts: the next look finds it whole
        if (!existsSync(path) || Date.now() - statSync(path).mtimeMs < WRITING_MS) return;
        return this.settle(path, name, {}, { error: `not JSON: ${messageOf(e)}`, canvases: this.listed() });
      }
      const checking = join(this.dir, CHECKING, name);
      if (path !== checking) {
        mkdirSync(join(this.dir, CHECKING), { recursive: true });
        renameSync(path, checking);
      }
      const result = await this.proposal(json);
      // Obeya stops during the check: the file stays in `checking/`, and is taken again at the next start
      if (result) this.settle(checking, name, json, result);
    } catch (e) {
      this.o.log?.(`Obeya: the inbox's ${name} was not taken: ${messageOf(e)}`);
    } finally {
      this.taking.delete(name);
    }
  }

  /** Writes what became of the file into it, in `done/` or `failed/` (a file of the same name there before is replaced), and removes it from where it lay. */
  private settle(from: string, name: string, json: unknown, result: InboxResult) {
    const to = join(this.dir, 'error' in result ? FAILED : DONE);
    mkdirSync(to, { recursive: true });
    const file = join(to, name);
    const fields = json && typeof json === 'object' && !Array.isArray(json) ? json : { content: json };
    // whole or not at all: the agent reads it as soon as it is there
    writeFileSync(`${file}.tmp`, `${JSON.stringify({ ...fields, result }, null, 2)}\n`);
    renameSync(`${file}.tmp`, file);
    rmSync(from, { force: true });
    this.o.log?.(`Obeya: the inbox's ${name}: ${'error' in result ? `refused, ${result.error}` : result.duplicate ? `no new card, ${result.card} is about the same` : `proposed as ${result.card} on ${result.canvas}`}`);
  }

  /** The canvases with their folders, for a file that names none of them. */
  private listed(): Listed[] {
    return this.o.canvases().map((c) => ({ name: c.board.canvas.name, folders: c.folders().map((f) => f.dirs[0]!) }));
  }

  /** The proposal a file asks for, made; undefined where Obeya stops during its check. */
  private async proposal(json: unknown): Promise<InboxResult | undefined> {
    const parsed = INBOX_FILE.safeParse(json);
    const refuse = (error: string): InboxResult => ({ error, canvases: this.listed() });
    if (!parsed.success) return refuse(`not a card: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'the file'}: ${i.message}`).join('; ')}`);
    const f = parsed.data;
    const startAt = f.startAt?.trim() ? Date.parse(f.startAt.trim()) : undefined;
    if (startAt !== undefined) {
      const when = laterTime(startAt);
      if (when === 'none') return refuse('startAt is no time: give it as ISO 8601 with the timezone offset (2026-11-04T08:00:00+01:00)');
      if (when === 'past') return refuse(`startAt has passed (it is ${new Date().toISOString()} now)`);
      if (when === 'far') return refuse('startAt lies more than a year ahead');
    }
    const found = this.where(f);
    if (typeof found === 'string') return refuse(found);
    const { canvas, repo } = found;
    const board = canvas.board;
    const outside: Outside = { ...(f.from?.trim() ? { from: clip(f.from.trim(), 60) } : {}), ...(f.folder?.trim() ? { folder: this.shown(f.folder.trim()) } : {}) };
    const origin = board.t.worker.outsideOrigin(outside);
    // the reports of one agent in one folder, as the cards they went to keep them (`Addendum.from`)
    const reporter = { id: `outside:${origin}`, title: origin };
    const p = {
      title: clip(f.title.trim(), TITLE_MAX),
      task: clip(f.text?.trim() ?? '', TEXT_MAX),
      ...(f.reason?.trim() ? { reason: clip(f.reason.trim(), NOTE_MAX) } : {}),
      ...(f.idea ? { idea: true } : {}),
      ...(startAt !== undefined ? { startAt: new Date(startAt).toISOString() } : {}),
      repo,
      outside,
    };
    const made = (overlaps?: Overlap): InboxResult => {
      const item = board.propose(null, { ...p, ...(overlaps ? { overlaps } : {}) });
      const o = overlaps && board.item(overlaps.card.id);
      return { ...this.cardOf(canvas, item), ...(overlaps ? { overlaps: { card: o ? cardTag(o.number) : '', title: overlaps.card.title, why: overlaps.why } } : {}) };
    };
    if (f.distinct) {
      const why = clip(f.distinct.why.trim(), 1000);
      const other = board.numbered(cardNumbersIn(f.distinct.card)[0] ?? -1)?.row;
      if (!why) return refuse('distinct: say in why the two are not the same');
      if (!other || other.canvas_id !== board.canvas.id || other.deleted_at) return refuse(`distinct: there is no card ${f.distinct.card} on the canvas “${board.canvas.name}”; give the number the earlier result named (K12)`);
      const title = board.item(other.id)?.title ?? other.title ?? '';
      board.takeBackAddendum(other.id, reporter.id, p.title);
      return made({ card: { id: other.id, title }, why, objected: true });
    }
    let result: InboxResult | undefined;
    const settle = (found?: Found): string => {
      if (found?.result !== 'duplicate') {
        result = made(found && { card: { id: found.card.id, title: found.card.title }, why: found.why });
        return '';
      }
      const { card, why, addendum } = found;
      if (card.fate === 'takes') board.addAddendum(card.id, { from: reporter, title: p.title, outside: true, ...(addendum ? { text: addendum } : {}) });
      const item = board.item(card.id);
      result = { canvas: board.canvas.name, card: cardTag(card.number), ...(item ? { url: this.urlOf(canvas, item) } : {}), duplicate: { title: card.title, state: card.state, why } };
      return '';
    };
    await canvas.duplicates.check(
      {
        repo,
        proposal: { title: p.title, task: p.task, ...(p.reason ? { reason: p.reason } : {}), ...(p.idea ? { idea: true } : {}), ...(p.startAt ? { startAt: p.startAt } : {}), outside: origin },
        but: [],
        instead: { from: reporter.id, title: p.title },
      },
      settle,
    );
    return result;
  }

  /** The canvas and repository a file goes to: the canvas it names, else the one whose folders hold its folder; else why none. */
  private where(f: InboxFile): { canvas: CanvasRuntime; repo: string } | string {
    const all = this.o.canvases();
    if (f.canvas?.trim()) {
      const name = f.canvas.trim().toLowerCase();
      const canvas = all.find((c) => c.board.canvas.name.toLowerCase() === name) ?? all.find((c) => c.id.toLowerCase() === name);
      if (!canvas) return `no canvas is called “${f.canvas.trim()}”`;
      // its repository the folder lies in, else its home repository
      return { canvas, repo: this.deepest([canvas], f.folder)?.repo ?? canvas.board.home };
    }
    if (!f.folder?.trim()) return 'neither canvas nor folder is given';
    const hit = this.deepest(all, f.folder);
    return hit ?? `the folder ${f.folder.trim()} belongs to no canvas`;
  }

  /** Of `canvases`, the repository whose folders hold `folder` most closely. */
  private deepest(canvases: CanvasRuntime[], folder: string | undefined): { canvas: CanvasRuntime; repo: string } | undefined {
    if (!folder?.trim()) return undefined;
    const paths = variants(this.expanded(folder.trim()));
    let best: { canvas: CanvasRuntime; repo: string; depth: number } | undefined;
    for (const canvas of canvases)
      for (const { repo, dirs } of canvas.folders())
        for (const dir of dirs.flatMap(variants)) {
          if (!paths.some((p) => within(p, dir)) || (best && best.depth >= dir.length)) continue;
          best = { canvas, repo, depth: dir.length };
        }
    return best && { canvas: best.canvas, repo: best.repo };
  }

  /** `~` at the start as the user's home. */
  private expanded(path: string): string {
    return path === '~' ? this.userHome : path.startsWith('~/') || path.startsWith('~\\') ? join(this.userHome, path.slice(2)) : path;
  }

  /** A folder as the card shows it: under the user's home with `~`. */
  private shown(folder: string): string {
    const path = resolve(this.expanded(folder));
    const home = resolve(this.userHome);
    return within(fold(path), fold(home)) ? `~${path.slice(home.length)}` : path;
  }

  private cardOf(canvas: CanvasRuntime, item: Item): InboxResult {
    return { canvas: canvas.board.canvas.name, card: cardTag(item.number), url: this.urlOf(canvas, item) };
  }

  private urlOf(canvas: CanvasRuntime, item: Item): string {
    const base = this.o.url?.() ?? '';
    return `${base}/c/${encodeURIComponent(canvas.id)}/card/${encodeURIComponent(item.short ?? item.id)}`;
  }
}

/** Paths compare without regard to case where the file system does so by default. */
const fold = (path: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path);

/** A folder as given and as it really is (a link resolved), each as compared. */
function variants(path: string): string[] {
  const given = resolve(path);
  let real = given;
  try {
    real = realpathSync(given);
  } catch {
    // a folder that is not there (any more) is compared as given
  }
  return [...new Set([given, real].map(fold))];
}

/** Whether `path` is `dir` or lies in it. */
const within = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

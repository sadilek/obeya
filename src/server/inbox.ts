// Cards from outside Obeya: an agent in a terminal or an editor (Claude Code, Codex, Gemini, OpenCode,
// with the skill Obeya installs for them, outside-skill.ts) writes a JSON file into the inbox in
// Obeya's home. Obeya reads the folder as it starts and every few seconds after (file events are not
// to be relied on, on Windows least of all), and makes each file a proposal on the canvas whose
// folders hold the folder the agent works in, checked against the cards there as a worker's is. What
// became of it goes into the file, which moves on to `done/` or `failed/`; while it is checked, it
// lies in `checking/`. No port, no key: a file only ever becomes a proposal, which the owner accepts
// or not. One about the same as a card there already becomes a proposal too, marked so, and gives
// that card nothing: what an agent outside writes reaches no worker without the owner.

import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { laterTime } from '../core/card';
import { cardTag } from '../core/card-number';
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
/** The largest file Obeya reads: a card's text is far smaller. */
const FILE_MAX = 1_000_000;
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
  })
  .passthrough();

/** A canvas as a refused file lists it, for the agent to ask its user which one is meant. */
interface Listed {
  name: string;
  folders: string[];
}

/** A card there already that the proposal shares a part with, or is about the same as. */
interface Other {
  card: string;
  title: string;
  why: string;
}

/** What Obeya writes into a file as it moves on: the proposal, or why there is none. */
export type InboxResult = { canvas: string; card: string; url: string; overlaps?: Other; sameAs?: Other } | { error: string; canvases: Listed[] };

/**
 * Reads the inbox in `home` and makes proposals of its files on `canvases`. `url`: where Obeya
 * answers, for the link to the card; `userHome`: the home a folder is shown under as `~`.
 */
export class Inbox {
  private timer?: ReturnType<typeof setInterval>;
  /** The files being taken, by name as the file system compares names. */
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
    void mkdir(this.dir, { recursive: true })
      .catch((e) => this.o.log?.(`Obeya: the inbox ${this.dir} cannot be made: ${messageOf(e)}`))
      .then(() => this.look());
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
    const [waiting, checking] = await Promise.all([this.list(this.dir), this.list(join(this.dir, CHECKING))]);
    // one of the same name being checked goes first: moving the new one there would put it in its place
    const files = [...checking, ...waiting.filter((w) => !checking.some((c) => c.key === w.key))].filter((f) => !this.taking.has(f.key));
    await Promise.all(files.map((f) => this.take(f)));
  }

  private async list(dir: string): Promise<{ path: string; name: string; key: string }[]> {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
        .map((e) => ({ path: join(dir, e.name), name: e.name, key: fold(e.name) }));
    } catch {
      return [];
    }
  }

  private async take({ path, name, key }: { path: string; name: string; key: string }) {
    this.taking.add(key);
    try {
      let json: unknown;
      try {
        const { size } = await stat(path);
        if (size > FILE_MAX) return await this.settle(path, name, {}, this.refused(`larger than ${FILE_MAX} bytes`));
        json = JSON.parse(await readFile(path, 'utf8'));
      } catch (e) {
        // written by a tool that writes in parts: the next look finds it whole
        const at = await stat(path).catch(() => null);
        if (!at || Date.now() - at.mtimeMs < WRITING_MS) return;
        return await this.settle(path, name, {}, this.refused(`not JSON: ${messageOf(e)}`));
      }
      const checking = join(this.dir, CHECKING, name);
      if (path !== checking) {
        await mkdir(join(this.dir, CHECKING), { recursive: true });
        await rename(path, checking);
        // what became of a file of this name before is not what becomes of this one
        await Promise.all([DONE, FAILED].map((d) => rm(join(this.dir, d, name), { force: true })));
      }
      const result = await this.proposal(json);
      // Obeya stops during the check: the file stays in `checking/`, and is taken again at the next start
      if (result) await this.settle(checking, name, json, result);
    } catch (e) {
      this.o.log?.(`Obeya: the inbox's ${name} was not taken: ${messageOf(e)}`);
    } finally {
      this.taking.delete(key);
    }
  }

  /**
   * Writes what became of the file into it, in `done/` or `failed/`, and removes it from where it
   * lay. Where that cannot be written, the file still leaves, to `failed/` as it was, so it does not
   * become a second proposal at the next look.
   */
  private async settle(from: string, name: string, json: unknown, result: InboxResult) {
    const to = join(this.dir, 'error' in result ? FAILED : DONE);
    const fields = json && typeof json === 'object' && !Array.isArray(json) ? json : {};
    try {
      await mkdir(to, { recursive: true });
      // whole or not at all: the agent reads it as soon as it is there
      const tmp = join(to, `.${randomUUID()}.tmp`);
      await writeFile(tmp, `${JSON.stringify({ ...fields, result }, null, 2)}\n`);
      await rename(tmp, join(to, name));
      await rm(from, { force: true });
    } catch (e) {
      this.o.log?.(`Obeya: what became of the inbox's ${name} could not be written: ${messageOf(e)}`);
      await mkdir(join(this.dir, FAILED), { recursive: true }).then(() => rename(from, join(this.dir, FAILED, name)));
      return;
    }
    this.o.log?.(`Obeya: the inbox's ${name}: ${'error' in result ? `refused, ${result.error}` : `proposed as ${result.card} on ${result.canvas}${result.sameAs ? `, the same as ${result.sameAs.card}` : ''}`}`);
  }

  /** Why a file makes no card, with the canvases and their folders for a file that names none of them. */
  private refused(error: string): InboxResult {
    return { error, canvases: this.o.canvases().map((c) => ({ name: c.board.canvas.name, folders: c.folders().map((f) => f.dirs[0]!) })) };
  }

  /** The proposal a file asks for, made; undefined where Obeya stops during its check. */
  private async proposal(json: unknown): Promise<InboxResult | undefined> {
    const parsed = INBOX_FILE.safeParse(json);
    if (!parsed.success) return this.refused(`not a card: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'the file'}: ${i.message}`).join('; ')}`);
    const f = parsed.data;
    const startAt = f.startAt?.trim() ? Date.parse(f.startAt.trim()) : undefined;
    if (startAt !== undefined) {
      const when = laterTime(startAt);
      if (when === 'none') return this.refused('startAt is no time: give it as ISO 8601 with the timezone offset (2026-11-04T08:00:00+01:00)');
      if (when === 'past') return this.refused(`startAt has passed (it is ${new Date().toISOString()} now)`);
      if (when === 'far') return this.refused('startAt lies more than a year ahead');
    }
    const folder = f.folder?.trim() ? this.expanded(f.folder.trim()) : undefined;
    if (folder && !isAbsolute(folder)) return this.refused(`the folder ${folder} is no absolute path`);
    const found = await this.where(f.canvas?.trim(), folder);
    if (typeof found === 'string') return this.refused(found);
    const { canvas, repo } = found;
    const board = canvas.board;
    const outside: Outside = { ...(f.from?.trim() ? { from: clip(f.from.trim(), 60) } : {}), ...(folder ? { folder: await this.shown(folder) } : {}) };
    const p = {
      title: clip(f.title.trim(), TITLE_MAX),
      task: clip(f.text?.trim() ?? '', TEXT_MAX),
      ...(f.reason?.trim() ? { reason: clip(f.reason.trim(), NOTE_MAX) } : {}),
      ...(f.idea ? { idea: true } : {}),
      ...(startAt !== undefined ? { startAt: new Date(startAt).toISOString() } : {}),
      repo,
      outside,
    };
    let result: InboxResult | undefined;
    // a card about the same matter gets nothing from it: the proposal appears with that card named, for the owner to decide
    const settle = (found?: Found): string => {
      const overlaps: Overlap | undefined = found && { card: { id: found.card.id, title: found.card.title }, why: found.why, ...(found.result === 'duplicate' ? { same: true as const } : {}) };
      const item = board.propose(null, { ...p, ...(overlaps ? { overlaps } : {}) });
      const other = found && { card: cardTag(found.card.number), title: found.card.title, why: found.why };
      result = { canvas: board.canvas.name, card: cardTag(item.number), url: this.urlOf(canvas, item), ...(other ? (found.result === 'duplicate' ? { sameAs: other } : { overlaps: other }) : {}) };
      return '';
    };
    await canvas.duplicates.check(
      {
        repo,
        proposal: { title: p.title, task: p.task, ...(p.reason ? { reason: p.reason } : {}), ...(p.idea ? { idea: true } : {}), ...(p.startAt ? { startAt: p.startAt } : {}), outside: board.t.worker.outsideOrigin(outside) },
        but: [],
      },
      settle,
    );
    return result;
  }

  /** The canvas and repository a file goes to: the canvas it names, else the one whose folders hold its folder; else why none. */
  private async where(name: string | undefined, folder: string | undefined): Promise<{ canvas: CanvasRuntime; repo: string } | string> {
    const all = this.o.canvases();
    if (name) {
      const canvas = all.find((c) => c.board.canvas.name.toLowerCase() === name.toLowerCase()) ?? all.find((c) => c.id.toLowerCase() === name.toLowerCase());
      if (!canvas) return `no canvas is called “${name}”`;
      // its repository the folder lies in, else its home repository
      return { canvas, repo: (await this.deepest([canvas], folder))?.repo ?? canvas.board.home };
    }
    if (!folder) return 'neither canvas nor folder is given';
    return (await this.deepest(all, folder)) ?? `the folder ${folder} belongs to no canvas`;
  }

  /** Of `canvases`, the repository whose folders hold `folder` most closely. */
  private async deepest(canvases: CanvasRuntime[], folder: string | undefined): Promise<{ canvas: CanvasRuntime; repo: string } | undefined> {
    if (!folder) return undefined;
    const paths = await variants(folder);
    let best: { canvas: CanvasRuntime; repo: string; depth: number } | undefined;
    for (const canvas of canvases)
      for (const { repo, dirs } of canvas.folders())
        for (const dir of (await Promise.all(dirs.map(variants))).flat()) {
          if (!paths.some((p) => within(p, dir)) || (best && best.depth >= dir.length)) continue;
          best = { canvas, repo, depth: dir.length };
        }
    return best && { canvas: best.canvas, repo: best.repo };
  }

  /** `~` at the start as the user's home. */
  private expanded(path: string): string {
    return path === '~' ? this.userHome : path.startsWith('~/') || path.startsWith('~\\') ? join(this.userHome, path.slice(2)) : path;
  }

  /** A folder as the card shows it: under the user's home with `~`, as given or with links resolved. */
  private async shown(folder: string): Promise<string> {
    const path = resolve(folder);
    for (const at of [path, await real(path)])
      for (const home of [resolve(this.userHome), await real(this.userHome)]) if (within(fold(at), fold(home))) return `~${at.slice(home.length)}`;
    return path;
  }

  private urlOf(canvas: CanvasRuntime, item: Item): string {
    const base = this.o.url?.() ?? '';
    return `${base}/c/${encodeURIComponent(canvas.id)}/card/${encodeURIComponent(item.short ?? item.id)}`;
  }
}

/** Paths and names compare without regard to case where the file system does so by default. */
const fold = (path: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path);

/** A path as it really is, its links resolved; one that is not there (any more) as given. */
const real = (path: string): Promise<string> => realpath(resolve(path)).catch(() => resolve(path));

/** A folder as given and as it really is, each as compared. */
const variants = async (path: string): Promise<string[]> => [...new Set([resolve(path), await real(path)].map(fold))];

/** Whether `path` is `dir` or lies in it. */
const within = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

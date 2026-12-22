// Cards from outside Obeya: an agent in a terminal or an editor (Claude Code, Codex, Gemini, OpenCode,
// with the skill Obeya installs for them, outside-skill.ts) writes a JSON file into the inbox in
// Obeya's home. Obeya reads the folder as it starts and every few seconds after (file events are not
// to be relied on, on Windows least of all), and makes each file a proposal on the canvas whose
// folders hold the folder the agent works in, checked against the cards there as a worker's is. What
// became of it goes into the file, which moves on to `done/` or `failed/`; while Obeya has it in hand,
// it lies in `checking/` under an id of its own, by which the database knows it once its card is made:
// whatever happens after (Obeya ends, the disk is full), the file makes no second one. No port, no
// key: a file only ever becomes a proposal, which the owner accepts or not. One about the same as a
// card there already becomes a proposal too, marked so, and gives that card nothing: what an agent
// outside writes reaches no worker without the owner.

import { randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, realpath, rename, rm, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { laterTime } from '../core/card';
import { cardTag } from '../core/card-number';
import type { CanvasConfig } from '../core/config';
import { clip, messageOf, oneLine } from '../core/text';
import type { Item, Outside, Overlap } from '../core/types';
import type { CanvasRuntime } from './canvas';
import { slug } from './canvas-config';
import type { Store } from './db';
import type { Found } from './duplicates';
import { expandHome } from '../../plugin/skills/demo/lib/settings.ts';

/** The inbox's folder in Obeya's home. */
export const INBOX_DIR = 'inbox';
/** Its folders for files being checked, taken and refused. */
const CHECKING = 'checking';
const DONE = 'done';
const FAILED = 'failed';
/** Beside a refused file Obeya could not read as a card: that file as it was written. */
const ORIGINAL = '.original';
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
    // models write a field they leave out as null as well
    text: z.string().nullish(),
    idea: z.boolean().nullish(),
    startAt: z.string().nullish(),
    reason: z.string().nullish(),
    folder: z.string().nullish(),
    canvas: z.string().nullish(),
    from: z.string().nullish(),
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
  /** Where it stands ("planned, not started", "dismissed by the owner on …"). */
  state: string;
  why: string;
}

/** What Obeya writes into a file as it moves on: the proposal, or why there is none. */
export type InboxResult = { canvas: string; card: string; url: string; overlaps?: Other; sameAs?: Other } | { error: string; canvases: Listed[] };

/** A file Obeya looks at, by the name its agent gave it; `id` once it lies in `checking/`. */
interface Filed {
  path: string;
  name: string;
  /** The name as the file system compares names, of which one is in hand at a time; the id of one that waits for its canvas. */
  key: string;
  id?: string;
}

/** A folder of a repository on a canvas; without `canvas`, of one that does not run now. */
interface Place {
  dir: string;
  canvas?: CanvasRuntime;
  repo: string;
}

/**
 * Reads the inbox in `home` and makes proposals of its files on `canvases`. `url`: where Obeya
 * answers, for the link to the card; `userHome`: the home a folder is shown under as `~`.
 */
export class Inbox {
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  /** The files in hand, by `Filed.key`. */
  private taking = new Set<string>();
  /** The ids of files that wait in `checking/` for a canvas that does not run: another of the same name goes ahead. */
  private parked = new Set<string>();
  /** What the log last said of a file that stays where it is, by `Filed.key`: each look would say it again. */
  private said = new Map<string, string>();
  private readonly dir: string;
  private readonly userHome: string;

  constructor(
    private o: {
      home: string;
      store: Store;
      canvases: () => CanvasRuntime[];
      /** The canvases as the configuration has them: a file for one that does not run now waits until it does. */
      configured?: () => CanvasConfig[];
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

  /** Obeya ends: a file in hand makes no card any more, and is taken again at the next start. */
  stop() {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /**
   * One look into the inbox: each file not in hand yet becomes a proposal, those left in `checking/`
   * too. Resolves once each of them is settled.
   */
  async look(): Promise<void> {
    if (this.stopped) return;
    const [waiting, checking] = await Promise.all([this.list(this.dir), this.list(join(this.dir, CHECKING), true)]);
    // one of the same name in `checking/` goes first: what became of it would take the new one's place
    const files: Filed[] = [];
    for (const f of [...checking, ...waiting]) if (!this.taking.has(f.key) && !files.some((x) => x.key === f.key)) files.push(f);
    await Promise.all(files.map((f) => this.take(f)));
  }

  /** The files in a folder; `claimed`: those in `checking/`, which have their id before their name. */
  private async list(dir: string, claimed = false): Promise<Filed[]> {
    try {
      return (await readdir(dir, { withFileTypes: true }))
        .filter((e) => e.isFile() && e.name.toLowerCase().endsWith('.json'))
        .flatMap((e) => {
          const [, id, name] = claimed ? (CLAIMED.exec(e.name) ?? []) : ['', undefined, e.name];
          return name ? [{ path: join(dir, e.name), name, key: id && this.parked.has(id) ? id : fold(name), ...(id ? { id } : {}) }] : [];
        });
    } catch {
      return [];
    }
  }

  private async take(f: Filed) {
    this.taking.add(f.key);
    try {
      const gone = (e: { code?: string }) => (e.code === 'ENOENT' ? undefined : Promise.reject(e));
      // gone since it was listed: a look before this one took it, or settled it
      const now = await readCard(f.path).catch(gone);
      // written by a tool that writes in parts: a later look finds it whole
      if (!now || now.writing) return;
      const { path, id } = f.id ? { path: f.path, id: f.id } : await this.claim(f);
      // its card is made already, and only the word of it did not get into the file
      const made = this.o.store.inboxResult(id);
      // read anew where its writer does not reach it: another may have come in its place meanwhile
      const read = f.id ? now : await readCard(path);
      if (read.writing) return;
      const result = made ? (JSON.parse(made) as InboxResult) : 'error' in read ? this.refused(read.error) : await this.proposal(id, read.json, read.at);
      if (!result) return;
      await this.settle(path, await this.free(id, f.name, result), 'json' in read ? read.json : undefined, result);
      this.parked.delete(id);
      this.said.delete(f.key);
    } catch (e) {
      this.say(f.key, `Obeya: the inbox's ${f.name} stays for the next look: ${messageOf(e)}`);
    } finally {
      this.taking.delete(f.key);
    }
  }

  /** Takes a file out of its writer's reach, into `checking/`, under an id of its own. */
  private async claim(f: Filed): Promise<{ path: string; id: string }> {
    const id = randomUUID();
    const path = join(this.dir, CHECKING, `${id}-${f.name}`);
    await mkdir(join(this.dir, CHECKING), { recursive: true });
    // what became of a file of this name before is not what becomes of this one
    await Promise.all([join(DONE, f.name), join(FAILED, f.name), join(FAILED, `${f.name}${ORIGINAL}`)].map((old) => rm(join(this.dir, old), { force: true })));
    await rename(f.path, path);
    return { path, id };
  }

  /**
   * The name the file `id` goes under in `done/` or `failed/`: its own, unless what became of another
   * of that name lies there, a newer one that went ahead while this one waited for its canvas.
   */
  private async free(id: string, name: string, result: InboxResult): Promise<string> {
    for (const dir of [DONE, FAILED]) {
      const there = await readFile(join(this.dir, dir, name), 'utf8').catch((e) => (e.code === 'ENOENT' ? undefined : Promise.reject(e)));
      // its own: Obeya ended before the file left `checking/`
      if (there !== undefined && !same(there, result)) return `${name.slice(0, -'.json'.length)}-${id.slice(0, 8)}.json`;
    }
    return name;
  }

  private say(key: string, line: string) {
    if (this.said.get(key) === line) return;
    this.said.set(key, line);
    this.o.log?.(line);
  }

  /**
   * Writes what became of the file into it, in `done/` or `failed/`, and removes it from `checking/`.
   * One that holds no fields to keep stays as it was written, beside what became of it. Throws where
   * something of it cannot be done: the next look does it again.
   */
  private async settle(from: string, name: string, json: unknown, result: InboxResult) {
    const to = join(this.dir, 'error' in result ? FAILED : DONE);
    const fields = json && typeof json === 'object' && !Array.isArray(json) ? json : undefined;
    await mkdir(to, { recursive: true });
    // whole or not at all: the agent reads it as soon as it is there, and the file it came in goes only once it is on the disk
    const tmp = join(to, `.${randomUUID()}.tmp`);
    const out = await open(tmp, 'w');
    try {
      await out.writeFile(`${JSON.stringify({ ...fields, result }, null, 2)}\n`);
      await out.sync();
    } finally {
      await out.close();
    }
    await rename(tmp, join(to, name));
    if (fields) await rm(from, { force: true });
    else await rename(from, join(to, `${name}${ORIGINAL}`));
    this.o.log?.(`Obeya: the inbox's ${name}: ${'error' in result ? `refused, ${result.error}` : `proposed as ${result.card} on ${result.canvas}${result.sameAs ? `, the same as ${result.sameAs.card}` : ''}`}`);
  }

  /** Why a file makes no card, with the canvases and their folders to ask the user about: all, or those it may mean. */
  private refused(error: string, canvases = this.o.canvases()): InboxResult {
    return { error, canvases: canvases.map((c) => ({ name: c.board.canvas.name, folders: c.folders().map((f) => f.dirs[0]!) })) };
  }

  /**
   * The proposal the file `id` asks for, made, written at `at`; undefined where Obeya stops during its
   * check or the canvas it goes to does not run now.
   */
  private async proposal(id: string, json: unknown, at: number): Promise<InboxResult | undefined> {
    const parsed = INBOX_FILE.safeParse(json);
    if (!parsed.success) return this.refused(`not a card: ${parsed.error.issues.map((i) => `${i.path.join('.') || 'the file'}: ${i.message}`).join('; ')}`);
    const f = parsed.data;
    const startAt = f.startAt?.trim() ? Date.parse(f.startAt.trim()) : undefined;
    if (startAt !== undefined) {
      // a time that passed while Obeya did not run was one to come as the file was written: accepted, the card starts at once
      const when = laterTime(startAt, Math.min(at, Date.now()));
      if (when === 'none') return this.refused('startAt is no time: give it as ISO 8601 with the timezone offset (2026-11-04T08:00:00+01:00)');
      if (when === 'past') return this.refused(`startAt has passed (it is ${new Date().toISOString()} now)`);
      if (when === 'far') return this.refused('startAt lies more than a year ahead');
      // the owner accepts an idea to discuss it, which is no start that could wait
      if (f.idea) return this.refused('an idea takes no startAt: it is discussed once the user accepts it; leave out idea or startAt');
    }
    const folder = f.folder?.trim() ? this.expanded(f.folder.trim()) : undefined;
    if (folder && !isAbsolute(folder)) return this.refused(`the folder ${folder} is no absolute path`);
    const found = await this.where(f.canvas?.trim(), folder);
    if (found === 'down') {
      this.parked.add(id);
      this.say(fold(id), `Obeya: a card from outside (“${clip(f.title.trim(), 60)}”) waits for its canvas, which does not run now`);
      return undefined;
    }
    if ('error' in found) return found;
    const { canvas, repo } = found;
    const board = canvas.board;
    const outside: Outside = { ...(f.from?.trim() ? { from: clip(oneLine(f.from), 60) } : {}), ...(folder ? { folder: await this.shown(folder) } : {}) };
    const p = {
      title: clip(oneLine(f.title), TITLE_MAX),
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
      // it stopped meanwhile: the file stays, and is taken again
      if (this.stopped || !this.o.canvases().includes(canvas)) return '';
      const same = found?.result === 'duplicate';
      const overlaps: Overlap | undefined = found && {
        card: { id: found.card.id, title: found.card.title },
        why: found.why,
        ...(same ? { same: true as const } : {}),
        ...(same && found.card.fate === 'dismissed' ? { dismissed: true as const } : {}),
      };
      // the card and the word of it at once: a file whose card is made never makes another
      this.o.store.db.transaction(() => {
        const item = board.propose(null, { ...p, ...(overlaps ? { overlaps } : {}) });
        const other = found && { card: cardTag(found.card.number), title: found.card.title, state: found.card.state, why: found.why };
        result = { canvas: board.canvas.name, card: cardTag(item.number), url: this.urlOf(canvas, item), ...(other ? (same ? { sameAs: other } : { overlaps: other }) : {}) };
        this.o.store.inboxMade(id, JSON.stringify(result));
      })();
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

  /**
   * The canvas and repository a file goes to: the canvas it names, else the one whose folders hold its
   * folder; else why none, or `down` where that canvas does not run now.
   */
  private async where(name: string | undefined, folder: string | undefined): Promise<{ canvas: CanvasRuntime; repo: string } | 'down' | Extract<InboxResult, { error: string }>> {
    const all = this.o.canvases();
    const refuse = (error: string, canvases?: CanvasRuntime[]) => this.refused(error, canvases) as Extract<InboxResult, { error: string }>;
    const running = (canvases: CanvasRuntime[]): Place[] => canvases.flatMap((canvas) => canvas.folders().flatMap(({ repo, dirs }) => dirs.map((dir) => ({ dir, canvas, repo }))));
    const configured = this.o.configured?.() ?? [];
    const places = (canvases: CanvasConfig[]) => canvases.flatMap((c) => c.repos.map((r): Place => ({ dir: expandHome(r.path), repo: '' })));
    if (name) {
      const is = (x: string | undefined) => x?.toLowerCase() === name.toLowerCase();
      const canvas = all.find((c) => is(c.board.canvas.name)) ?? all.find((c) => is(c.id));
      if (!canvas) {
        const down = configured.some((c) => {
          // the id it has as it runs (`resolveCanvas`), and the name it ran under
          const id = c.id || c.name ? slug(c.id || c.name!) : c.repos[0] && this.o.store.canvasNamedAfter(resolve(expandHome(c.repos[0].path)));
          return is(c.name) || (!!id && (is(id) || is(this.o.store.canvasName(id) ?? undefined)));
        });
        return down ? 'down' : refuse(`no canvas is called “${name}”`);
      }
      // its repository the folder lies in, else its home repository
      const as = configured.filter((c) => c.id === canvas.id || c.name === canvas.board.canvas.name || (!c.name && !c.id && c.repos.some((r) => resolve(expandHome(r.path)) === canvas.folders()[0]!.dirs[0])));
      const found = await closest([...running([canvas]), ...places(as)], folder);
      const at = found.find((p) => p.canvas);
      return found.length && !at ? 'down' : { canvas, repo: at?.repo ?? canvas.board.home };
    }
    if (!folder) return refuse('neither canvas nor folder is given');
    const found = await closest([...running(all), ...places(configured)], folder);
    if (!found.length) return refuse(`the folder ${folder} belongs to no canvas`);
    // a repository that runs is in the configuration too
    const at = found.filter((p) => p.canvas);
    if (!at.length) return 'down';
    const canvases = [...new Set(at.map((p) => p.canvas!))];
    if (canvases.length > 1) return refuse(`the folder ${folder} belongs to several canvases`, canvases);
    return { canvas: canvases[0]!, repo: at[0]!.repo };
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

/** A name in `checking/`: the file's id, then its own name. */
const CLAIMED = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-([^]+)$/;

/**
 * What a file holds and when it was written (`at`): its JSON, or why it cannot be read as such, or
 * `writing` while it is none yet but still new. Throws where the file itself cannot be read.
 */
async function readCard(path: string): Promise<{ at: number; writing?: true } & ({ json: unknown } | { error: string })> {
  const { size, mtimeMs: at } = await stat(path);
  if (size > FILE_MAX) return { at, error: `larger than ${FILE_MAX} bytes` };
  const bytes = await readFile(path);
  try {
    return { at, json: JSON.parse(decoded(bytes)) };
  } catch (e) {
    return { at, error: `not JSON: ${messageOf(e)}`, ...(Date.now() - at < WRITING_MS ? { writing: true as const } : {}) };
  }
}

/** Whether a file in `done/` or `failed/` says this result. */
function same(text: string, result: InboxResult): boolean {
  try {
    const there = JSON.parse(text).result as InboxResult | undefined;
    return 'error' in result ? !!there && 'error' in there && there.error === result.error : !!there && 'url' in there && there.card === result.card;
  } catch {
    return false;
  }
}

/** A file's text: UTF-8, or the UTF-16 a Windows shell writes, by the mark at its start, which goes. */
function decoded(bytes: Uint8Array): string {
  const utf16 = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : undefined;
  return new TextDecoder(utf16 ?? 'utf-8').decode(bytes);
}

/** Those of `places` that hold `folder` most closely: as the folders really are, their links resolved, else as they are given. */
async function closest<P extends { dir: string }>(places: P[], folder: string | undefined): Promise<P[]> {
  if (!folder) return [];
  const path = await variants(folder);
  const dirs = await Promise.all(places.map(async (p) => ({ p, dir: await variants(p.dir) })));
  const most = (holding: { p: P; dir: string[] }[]) => {
    const depth = Math.max(...holding.map((h) => h.dir[1]!.length));
    return holding.filter((h) => h.dir[1]!.length === depth).map((h) => h.p);
  };
  const really = dirs.filter((d) => within(path[1]!, d.dir[1]!));
  // a folder that is gone has no links to resolve
  return most(really.length ? really : dirs.filter((d) => d.dir.some((dir) => path.some((p) => within(p, dir)))));
}

/** Paths and names compare without regard to case where the file system does so by default. */
const fold = (path: string) => (process.platform === 'win32' || process.platform === 'darwin' ? path.toLowerCase() : path);

/** A path as it really is, its links resolved; one that is not there (any more) as given. */
const real = (path: string): Promise<string> => realpath(resolve(path)).catch(() => resolve(path));

/** A folder as given and as it really is, each as compared. */
const variants = async (path: string): Promise<[string, string]> => [fold(resolve(path)), fold(await real(path))];

/** Whether `path` is `dir` or lies in it. */
const within = (path: string, dir: string) => path === dir || path.startsWith(dir.endsWith(sep) ? dir : `${dir}${sep}`);

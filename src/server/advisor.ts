// What the agents that answer the owner's questions (the Coordinator, a project agent) share, and
// how an agent's question to the owner is put together.

import { modelEvent, type ModelStop } from './agent-lines';
import type { CardAgent } from '../core/agents';
import type { PermissionMode } from '@anthropic-ai/claude-agent-sdk';
import { existsSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import { type Language, ownersLanguage } from '../core/locale';
import type { AnswerFile, ErrandOutcome, Question } from '../core/types';
import { type AgentRuntime, type AgentTool, BackgroundWait, type OnLimit } from './runtime';
import { clip, oneLine } from '../core/text';
import { type Forward, toObeyaTool } from './to-obeya';

/** An answer to a question the owner asked, for the card or the sheet, with the files it comes with. */
export interface OwnerAnswer {
  text: string;
  files?: AnswerFile[];
  /**
   * Obeya's replies to what the agent passed on (`to_obeya`), when they were all the answer: the
   * agent gave none of its own, and `text` holds its closing words (empty without any).
   */
  passedOn?: string[];
  /** How the errand ended that the turn was for (`Briefing.errand`), or one the owner asked for in their words to it. */
  outcome?: ErrandOutcome;
}

export interface Briefing {
  runtime: AgentRuntime;
  agent?: CardAgent;
  cwd: string;
  system: string;
  message: string;
  resume?: string;
  /** The session's id and the model it runs on (`AgentEvent` `session`). */
  onSession?: (id: string, model?: string) => void;
  /** The card the agent answers for (a project's agent), whose cost it counts to (`AgentSpec.spendOn`). */
  spendOn?: string;
  /** What the agent reads, as it reads it. */
  onTool?: (name: string, input: Record<string, unknown>) => void;
  /** The owner's conversation language: the answer's, unless the owner's words are in another (`ownersLanguage`). */
  language: Language;
  /** The workers' permission mode: the answering agent has their tools and runs as they do. */
  permissionMode?: PermissionMode;
  /** The commands the repository's settings ask before (`AgentSpec.askBefore`): nobody can be asked here, so they are refused. */
  askBefore?: () => string[];
  /** The output directory of the thread: the answer may come with files in it. */
  dir?: string;
  /** Whether the turn does an errand now (words that ask for one may join it): its answer says how that ended. */
  errand?: () => boolean;
  /** Tools besides answer_owner (a walkthrough's). */
  tools?: AgentTool[];
  /** Passes on what the owner's words ask of Obeya (`to_obeya`, on a Question card); Obeya's reply answers them, unless the agent adds an answer of its own. */
  toObeya?: Forward;
  /** Screenshot files that come with the message. */
  images?: string[];
  /** Ends the turn at once, its session with it (the owner paused the agent): the answer fails with `Interrupted`. */
  signal?: AbortSignal;
  /** Where the answer shows that it waits for the account's usage limit, until when; nothing once it goes on (`AgentSpec.onLimit`). */
  onLimit: OnLimit;
  /** How long a turn waits for background work that has ended to wake it, and for work that still runs (ms). */
  backgroundGrace?: number;
  backgroundLimit?: number;
  /**
   * The turn starts waiting for its background work, with `pass` to put the owner's words into its
   * session at once (its answer answers them too), or stops waiting (`undefined`): it goes on, or ends.
   */
  onWaiting?: (pass: ((text: string, images: string[]) => void) | undefined) => void;
  /**
   * The turn takes the owner's words while it reads (`hear`, at its start): they reach the agent with
   * its next step's result, or wake it while it waits for its background work, and answer_owner takes
   * no answer before the agent has them, so its one answer answers them too. `hear` returns false once
   * the answer is given: the words come too late for this turn. Else it returns how to take them
   * back, which works until the agent has them (true then); `heard` is told when it gets them.
   */
  onHearing?: (hear: Hear) => void;
}

/** How a turn takes the owner's words while it reads (`Briefing.onHearing`). */
export type Hear = (words: string, heard?: () => void) => false | (() => boolean);

/** A turn that answered nothing because it was ended on purpose (`Briefing.signal`). */
export class Interrupted extends Error {
  constructor() {
    super('interrupted');
  }
}

/**
 * A turn that answers the owner's question, with a worker's tools (the shell, the web) so it can
 * check what it says; a turn that ends without the tool answers with its last words. A turn that
 * ends while its background work runs (a download, a long query) is not over: that work wakes the
 * agent, which goes on and answers then; the owner's words meanwhile go in at once (`onWaiting`).
 * Should it never wake it, its last words are the answer after all, with the workers' limits.
 */
export function inform(b: Briefing): Promise<OwnerAnswer> {
  return new Promise((resolve, reject) => {
    if (b.signal?.aborted) return reject(new Interrupted());
    const turn: { flagged?: ModelStop } = {};
    let answer: OwnerAnswer | null = null;
    let last = '';
    let closed = false;
    const settle = (a: OwnerAnswer) => {
      if (answer) return 'Only the first answer counts.';
      answer = a;
      resolve(a);
      return 'Delivered. End your turn now.';
    };
    const close = () => {
      closed = true;
      work.stop();
      session.close();
    };
    // Obeya's replies to what the agent passed on: they answer the owner where the agent adds no answer
    const passed: string[] = [];
    const over = () => {
      close();
      if (answer) return;
      // its words after Obeya's reply close the turn
      if (passed.length) settle({ text: last.trim(), passedOn: passed });
      else if (last.trim()) settle({ text: last.trim() });
      else reject(new Error('no answer'));
    };
    const pass = (text: string, images: string[]) => {
      work.stop();
      session.send(text, images);
    };
    // the owner's words the agent has not had yet (`onHearing`), and how it gets them
    const added: { words: string; heard?: () => void }[] = [];
    const take = () => {
      if (!added.length) return undefined;
      const now = added.splice(0);
      for (const w of now) w.heard?.();
      return now.map((w) => w.words).join('\n\n');
    };
    // whether a step brought words that the agent wrote nothing after yet: an answer_owner it called
    // in the same message as that step (tools run in parallel) was written before it had them
    let unseen = false;
    const stepTakes = () => {
      const text = answer ? undefined : take();
      if (text) unseen = true;
      return text ? { text, images: [] } : undefined;
    };
    const hear: Hear = (words, heard) => {
      if (answer || closed) return false;
      const w = { words, ...(heard ? { heard } : {}) };
      added.push(w);
      // waiting for its background work, the agent has no next step: the words start its next turn
      if (work.waiting && work.running > 0) pass(take()!, []);
      return () => {
        const i = added.indexOf(w);
        if (i < 0) return false;
        added.splice(i, 1);
        return true;
      };
    };
    // words go in while the work runs; once it ended, it is about to wake the agent, and they wait for the next turn
    const told = () => b.onWaiting?.(work.waiting && work.running > 0 ? pass : undefined);
    const work = new BackgroundWait(over, { grace: b.backgroundGrace, limit: b.backgroundLimit }, told);
    const session = b.runtime.start(
      {
        cwd: b.cwd,
        role: 'coordinator',
        agent: b.agent,
        ...(b.permissionMode ? { permissionMode: b.permissionMode } : {}),
        ...(b.askBefore ? { askBefore: b.askBefore } : {}),
        ...(b.resume ? { resume: b.resume } : {}),
        ...(b.spendOn ? { spendOn: b.spendOn } : {}),
        ...(b.dir ? { dirs: [b.dir] } : {}),
        system: `${b.system}\n\n${ownersLanguage(b.language)}`,
        onLimit: b.onLimit,
        tools: [
          {
            name: 'answer_owner',
            // the same description for every thread of a session resumed for each (a project agent's): the message names its directory
            description: `Your answer to the owner, in the owner's language: text in full (markdown, short paragraphs or a list; it stands in the card's log).${b.dir ? ` files: files of yours in your output directory (the message names it) the answer comes with (in the owner's language too), each with its path and a one-line caption in the owner's language; the owner sees them under the text (a page or an image shown inline, any other file to open).` : ''} outcome: only after an errand: done, or not_done where any of it is left. label, with not_done: what was not done, in two to four words in the owner's language, as a heading over your answer (“Not pushed”, „Nicht gepusht“).`,
            schema: {
              text: z.string(),
              ...(b.dir ? { files: z.array(z.object({ path: z.string(), caption: z.string() })).max(MAX_FILES).optional() } : {}),
              outcome: z.enum(['done', 'not_done']).optional(),
              label: z.string().optional(),
            },
            run: ({ text, files, outcome: how, label }) => {
              // the words themselves come with the step that brought them, or with this one
              const unheard = !answer && (unseen || added.length > 0);
              unseen = false;
              if (unheard) return 'Nothing was shown yet: the owner wrote to you while you worked, and you have their words only now. Call answer_owner again with an answer that answers them too.';
              if (!answer && !how && b.errand?.()) return 'Nothing was shown yet: this was an errand, so say in outcome how it ended (done or not_done, with label). Call answer_owner again.';
              const named = clip(oneLine(String(label ?? '')).replace(/[.!]$/, ''), 60);
              const outcome = how ? { outcome: { done: how === 'done', ...(how === 'not_done' && named ? { label: named } : {}) } } : {};
              if (!b.dir || files === undefined) return settle({ text: String(text).trim(), ...outcome });
              const checked = answerFiles(b.dir, files);
              if (typeof checked === 'string') return `${checked} Nothing was shown yet: call answer_owner again.`;
              return settle({ text: String(text).trim(), ...(checked.length ? { files: checked } : {}), ...outcome });
            },
          },
          ...(b.tools ?? []),
          ...(b.toObeya
            ? [
                toObeyaTool(b.toObeya, (reply) => {
                  passed.push(reply);
                  last = '';
                }),
              ]
            : []),
        ],
        ...(b.onHearing ? { ownersWords: stepTakes } : {}),
        onEvent: (e) => {
          // what a failed session still reports after its error
          if (closed) return;
          modelEvent(turn, e);
          if (e.type === 'background') {
            work.changed(e.tasks.length);
            if (work.waiting) told();
            return;
          }
          // a turn may also start without a message (finished background work)
          work.stop();
          if (e.type === 'text' || e.type === 'tool') unseen = false;
          if (e.type === 'session') b.onSession?.(e.id, e.model);
          else if (e.type === 'text') last = e.text;
          else if (e.type === 'tool') b.onTool?.(e.name, e.input);
          else if (e.type === 'error' && !answer) {
            close();
            reject(turn.flagged ?? new Error(e.message));
          } else if (e.type === 'idle') {
            work.running = e.background ?? 0;
            // the turn ended without the words passed in at its end: they start the turn that answers
            const unheard = answer ? undefined : take();
            if (unheard) {
              session.send(unheard);
              return work.start();
            }
            // a message still to come (words passed in as the agent woke) starts the turn that answers
            if (!answer && (work.running > 0 || e.more)) work.start();
            else over();
          }
        },
      },
      b.message,
      b.images,
    );
    b.onHearing?.(hear);
    b.signal?.addEventListener('abort', () => {
      close();
      if (!answer) reject(new Interrupted());
    });
  });
}

/** Files one answer comes with, at most. */
const MAX_FILES = 20;

/**
 * The files an answer names, as paths in its thread's output directory (absolute, or relative to
 * it); what is wrong with them instead, for the agent to fix: a path outside the directory, or no file.
 */
export function answerFiles(dir: string, list: unknown): AnswerFile[] | string {
  const root = resolve(dir);
  const files: AnswerFile[] = [];
  const wrong: string[] = [];
  for (const f of (Array.isArray(list) ? list : []) as { path?: unknown; caption?: unknown }[]) {
    const path = String(f?.path ?? '').trim();
    const full = isAbsolute(path) ? resolve(path) : resolve(root, path);
    if (!full.startsWith(root + sep)) wrong.push(`${path} is not in ${root}`);
    else if (!existsSync(full) || !statSync(full).isFile()) wrong.push(`${path} is no file`);
    else {
      const name = relative(root, full).split(sep).join('/');
      if (!files.some((x) => x.name === name)) files.push({ name, caption: clip(oneLine(String(f?.caption ?? '')), 200) });
    }
  }
  return wrong.length ? `${wrong.join('; ')}: the files of an answer are in its output directory ${root}.` : files;
}

/**
 * How an agent that answers the owner does an errand: something small they want done at once, which
 * Obeya passed to it as one, or which they ask of it directly (on a Question card, in a project's sheet).
 */
const ERRAND_RULES = `
An errand is something small the owner wants done at once, without a task: push, close an issue, create a folder. The message says when you have one; the owner's words straight to you may hold one too. Do it yourself, then say with answer_owner in one or two sentences what is done, with outcome.
- Check only what the action itself needs (for a push, which commits go out). Nothing is built, tested or demonstrated for it.
- It changes no file in a repository and makes no commit there: that is a task, which the owner approves. Everything else is open to it: pushing commits and tags that exist, deleting merged branches, issues and pull requests, creating an empty repository, files and programs outside the repositories.
- When it turns out larger than the owner's words (the push is refused because the remote has other commits, a decision is theirs, a file in a repository would have to change), or a command is refused, stop there: do not work around it. Answer with outcome not_done: what stood in the way, what you did already, and what you would do as a task. The owner can start that task right at your answer, with this conversation.
`.trim();

/** How to answer a question of the owner's, the same for every agent that answers one. */
export const INFORM_RULES = `
The owner asked a question about the canvas, spoken or typed, or has an errand for you (below). Obeya's quick reading of every command could not answer it from the cards alone and passed it to you; the owner heard that the answer comes in a moment. For a question, take the time to look it up: the repository's docs and plan docs, CLAUDE.md, the code, and what the message gives you. You have the tools a worker has: what the answer depends on beyond the text (the git history, files on this machine and their dates, a release, pull request or CI run on GitHub with gh, a page on the web), check rather than guess.
- "What would the agent do on this card?": the message holds the task the card's worker gets at its start. Derive from it, the plan doc and the repository's instructions the concrete steps the worker would take, in order, and what it would ask the owner. Say what it would change, and where the plan leaves it open.
- Answer what was asked, concretely and grounded in what you read; name the source (plan doc section, file). Say where you are guessing. Never answer that you cannot know: say what the sources say.
- The owner does not read code: no code blocks, file paths only where they help.
Read and check what you need, then answer what the owner asks of you with answer_owner, once, and end your turn.

${ERRAND_RULES}
`.trim();

/**
 * A question from an agent's tool call, as the owner gets it: the options the card offers to choose
 * from (the owner can always write something else), several of them when `multiple`. Its text may be
 * long (a script to read over, a draft to check): the bound only stops a runaway, like an idea
 * agent's answer.
 */
export function toQuestion(text: unknown, options: unknown, multiple?: unknown): Question {
  const opts = [...new Set((Array.isArray(options) ? options : []).map((o) => String(o).trim()).filter(Boolean))];
  return { text: clip(String(text).trim(), 12000), options: opts, ...(multiple === true && opts.length > 1 ? { multiple: true } : {}) };
}

/** A question as an agent asks it through a tool: with its own pick, the options it would choose if it had to decide, and why. */
export interface Asked {
  question: string;
  options?: string[];
  multiple?: boolean;
  pick?: string[];
  pick_why?: string;
}

/** A question as the card shows it, with the agent's own pick when that names its options. */
export function withPick(a: Asked): Question {
  const q = toQuestion(a.question, a.options, a.multiple);
  const picked = (a.pick ?? []).map((o) => String(o).trim()).filter((o) => q.options.includes(o));
  const options = q.multiple ? [...new Set(picked)] : picked.slice(0, 1);
  return options.length ? { ...q, pick: { options, why: clip(String(a.pick_why ?? '').trim(), 400) } } : q;
}


/** The decisions so far, as an agent reads them. */
export function decisionLog(decisions: { question: string; answer: string; by: string }[]): string {
  return decisions.length
    ? decisions.map((d) => `- ${d.question.split('\n')[0]} → ${d.answer} (${d.by === 'owner' ? 'owner' : 'an agent'})`).join('\n')
    : '(none yet)';
}

// Lines every kind of agent shares (a card's worker, an idea's agent, a look-up's): a built-in
// tool call as the card's log shows it, a call that needs the owner's permission as their question
// shows it, the question whether the agent goes on with another model, and what is said of the
// owner's words that came through speech recognition.

import type { Messages } from '../core/messages';
import type { Board } from './board';
import type { AgentEvent } from './runtime';
import type { ModelOffer, ModelSwitch } from './row';
import { formatQuestion } from '../core/card';
import type { Question } from '../core/types';
import { modelName } from '../core/agents';
import { clip, oneLine } from '../core/text';

/** Said of the owner's words when they came through speech recognition. */
export const SPOKEN = 'spoken, so speech recognition may have misheard words';

/** The owner's preferences as they are now (`now`), where they changed since the agent of the session `live` last heard them: it hears them once, with its next tool call. `during`: what it is at. */
export function preferencesNews(live: { preferences: string }, now: string, during: string): string | undefined {
  if (now === live.preferences) return;
  live.preferences = now;
  return now ? `The owner's preferences changed ${during}; they now read:\n\n${now}` : 'The owner withdrew their standing preferences; none apply any more.';
}

/** One log line for a built-in tool call. */
export function describeTool(name: string, input: Record<string, unknown>, t: Messages): string {
  const s = (k: string) => (typeof input[k] === 'string' ? (input[k] as string) : '');
  const file = (k: string) => s(k).split('/').slice(-2).join('/');
  switch (name) {
    case 'Read':
      return t.tool.read(file('file_path'));
    case 'Edit':
    case 'MultiEdit':
      return t.tool.edit(file('file_path'));
    case 'Write':
      return t.tool.write(file('file_path'));
    case 'Bash':
      return `$ ${clip(s('command').split('\n')[0]!, 120)}`;
    case 'Grep':
      return t.tool.grep(clip(s('pattern'), 60));
    case 'Glob':
      return t.tool.glob(clip(s('pattern'), 60));
    case 'WebSearch':
      return s('query') ? t.tool.webSearch(clip(s('query'), 120)) : name;
    case 'WebFetch':
      return s('url') ? t.tool.webFetch(clip(s('url'), 120)) : name;
    case 'TodoWrite':
      return t.tool.todo;
    case 'Task':
    case 'Agent':
      return `Subagent: ${clip(s('description'), 80)}`;
    default:
      return name;
  }
}

/** What a tool call that needs the owner's permission does, as the question shows it: a command whole, line by line as code, else its log line or its input. */
export function permissionWhat(name: string, input: Record<string, unknown>, t: Messages): string {
  if (name === 'Bash' && typeof input.command === 'string') return code(clip(input.command, 4000));
  const line = describeTool(name, input, t);
  return line === name ? `${name}: ${code(clip(JSON.stringify(input), 2000))}` : line;
}

/** Each line as inline code (a line that holds a backtick as it is): the card renders no code blocks. */
const code = (text: string) =>
  text
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => (l.includes('`') ? l : `\`${l}\``))
    .join('\n');

/** What the owner decides once the safeguards of the agent's model `from` stopped its turn: whether it goes on with `to`, the model its harness offers instead, where it does. */
const flaggedQuestion = (t: Messages, from: string, to?: string): Question => ({
  text: t.worker.flagged(modelName(from), to && modelName(to)),
  options: to ? [t.worker.switchModel(modelName(to))] : [],
  stuck: true,
});

/** Whether the owner's answer to that question picks the switch: its option, alone (a worker's) or after the question (an idea's), or the same in their own words. */
function switchPicked(text: string, q: Question): boolean {
  const [lead = ''] = text.split('\n\n');
  const says = (s: string) => s.trim().replace(/[.!]+$/, '').toLowerCase();
  return q.options.some((o) => says(lead) === says(o) || says(lead) === says(`**${oneLine(q.text)}** ${o}`));
}

/** What an agent hears that goes on with another model (`to`), after the safeguards of the one it had (`from`) stopped its turn. */
export const modelSwitched = ({ from, to }: ModelSwitch) =>
  `Your last turn stopped because the safeguards of ${modelName(from)} flagged the conversation, and the owner chose to have you go on with ${modelName(to)}. Go on where you stopped.`;

/** A refusal only stops the agent if its turn fails before it makes further progress. */
export class ModelStop extends Error {
  constructor(readonly from: string, readonly to?: string, readonly session?: string) {
    super('Model safeguards stopped the turn');
  }

  offer(board: Board, card?: string, by: 'worker' | 'explorer' | 'project' | 'coordinator' = 'worker'): ModelOffer {
    const question = flaggedQuestion(board.t, this.from, this.to);
    if (card) board.log(card, 'question', by, formatQuestion(question, board.language()));
    return { question, ...(this.to ? { switch: { from: this.from, to: this.to } } : {}) };
  }
}

/** Keep the dialog until the error it explains, unless Claude Code continued on its own. */
export function modelEvent(turn: { flagged?: ModelStop; sessionId?: string }, e: AgentEvent, board?: Board, card?: string) {
  if (e.type === 'flagged') turn.flagged = new ModelStop(e.from, e.to, turn.sessionId);
  if (e.type === 'text' || e.type === 'tool' || e.type === 'switched') turn.flagged = undefined;
  if (e.type === 'switched' && board && card) {
    board.work(card, { model: e.to });
    board.log(card, 'state', 'obeya', board.t.worker.switched(modelName(e.from), modelName(e.to)));
  }
}

/** Only an offered option changes the model. Keep any comment beside the pick. */
export function modelAnswer(text: string, offer?: Partial<ModelOffer>) {
  const change = offer?.switch && offer.question && switchPicked(text, offer.question) ? offer.switch : undefined;
  const words = change ? text.split('\n\n').slice(1).join('\n\n').trim() : text;
  const note = change && modelSwitched(change);
  return { change, words, note, message: note ? [note, words].filter(Boolean).join('\n\n') : words };
}

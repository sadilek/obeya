// When a card's agent is done for now, for `scripts/scratch-obeya.ts --wait`: the card asks, hands
// its work over, shows an error, or nobody works on it any more. Told from the card as the canvas
// shows it and its log, read again and again.

import { answering, finished, handedOver, needsYou, openQuestions, pausableNow } from '../../src/core/card';
import type { CardEvent, Item, Question } from '../../src/core/types';

/** What ended a wait, and the card's last line then. */
export type Outcome = { what: 'question' | 'handover' | 'error' | 'turn ended'; line: string };

/** How long nobody is seen at work on a card before its turn counts as ended: one that was seen at work, and one that never was (its start, which takes a moment, may be under way). */
const ENDED_MS = 1000;
const NEVER_MS = 10_000;

/** An agent is at work on the card, or will be without anyone doing anything. */
const atWork = (i: Item) =>
  pausableNow(i) || answering(i) || !!i.finishing || !!i.landing || !!i.queue || !!i.restartPaused || !!i.waitsForClone || !!i.proposal?.revising || !!i.approvesAfterReply || i.state === 'approved';

/** The last line of the card's conversation; its steps (the tools it uses) are none. */
const lastLine = (i: Item, events: CardEvent[]) => events.findLast((e) => e.kind !== 'activity' && e.kind !== 'denied')?.text ?? i.statusLine ?? i.title;

const asked = (q: Question) => [q.text, ...q.options.map((o) => `- ${o}`)].join('\n');

/** Reads a card over and over: given it as it stands `now` (ms), how the wait for its agent ended, or undefined while it goes on. */
export function outcomeOf(): (item: Item | undefined, events: CardEvent[], now: number) => Outcome | undefined {
  let worked = false;
  let idleSince: number | undefined;
  return (i, events, now) => {
    if (!i) return { what: 'error', line: 'the card is no longer on the canvas' };
    const ended = (): Outcome => (events.at(-1)?.kind === 'error' ? { what: 'error', line: events.at(-1)!.text } : { what: 'turn ended', line: lastLine(i, events) });
    const questions = openQuestions(i);
    // asked or handed over, the card is the owner's, also while the turn that did it still runs; with an answer on a handover that turn is all there is
    const owners = needsYou(i) && (i.state !== 'waiting' || !i.answered);
    if (owners && handedOver(i)) return { what: 'handover', line: [i.summary ?? lastLine(i, events), ...questions.map(asked)].join('\n\n') };
    // Obeya asks for a worker that is stuck (`stuck`): it asked nothing itself
    if (owners && questions[0]?.stuck) return { what: events.at(-1)?.kind === 'error' ? 'error' : 'turn ended', line: questions[0].text };
    if (owners && questions.length) return { what: 'question', line: questions.map(asked).join('\n\n') };
    if (atWork(i)) {
      worked = true;
      idleSince = undefined;
      return undefined;
    }
    if (needsYou(i) || finished(i.state)) return ended();
    // an agent may be about to go on (the turn of a nudge, the start the owner just asked for): it counts as ended once that lasts
    idleSince ??= now;
    if (now - idleSince < (worked ? ENDED_MS : NEVER_MS)) return undefined;
    // nobody has started it yet, unless its start failed; an idea nobody has discussed
    const begun = worked || events.at(-1)?.kind === 'error' || (i.state !== 'planned' && i.state !== 'idea');
    return begun ? ended() : undefined;
  };
}

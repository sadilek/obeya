// A card's conversation beside what it is about: the messages, the questions its agent waits on,
// and the owner's one field under them; the card's log they are read from.

import { createContext, type CSSProperties, Fragment, type ReactNode, type RefObject, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import type { BackgroundTask, ChangeRoute, CardEvent, Demo, Item, Mock, Question, Spot, TalkCard } from '../core/types';
import { finished, LOG_PAGE, openQuestions, parseQuestion, pausableNow, started, taskAuthor } from '../core/card';
import { mockPage } from '../core/frame';
import { mmss } from '../../plugin/skills/demo/lib/timeline.ts';
import { answerText, toggle } from '../core/answer';
import { api, type Field, onCardEvent, onCardEventGone, onReconnect, storedFile } from './api';
import { linkStoredFiles } from './storedFiles';
import { type Act, Addenda, type Tell } from './cardSheet';
import { PlayMark, StopMark } from './parts';
import { holdsNotes } from '../core/queue';
import { Body, Inline } from './markdown';
import { NamedCards, ReplyBody } from './cardLink';
import { answerWho, goToMessage, Msg, onSought, Quote, Reading, tellable, useAnswer } from './message';
import { useReportedHeight } from './frame';
import { cardDraft, giveBack, questionsKey, updateDraft, useDraft } from './draft';
import { eventQuote, type Reply, setReply } from './reply';
import { RunsOn } from './agentPick';
import { Spent } from './costs';
import { CiteButton } from './cite';
import { Composer } from './composer';
import { imageUrl, Shots } from './shots';
import { useStickToEnd } from './stickToEnd';
import { dismissPlace, type Place, seekTo, usePlace, videoOf } from './spot';
import { cameInView, useSeen } from './seen';
import { SnoozeLine } from './snooze';
import { clock as time, errorText, stamp, t } from './strings';
import { worked as isWorked } from './cardState';
import { cardTalk, demoHandover, talkState, coordinatorReads, shownAuthor, snoozeLine, type Talk, type Turn, unseenTurns } from './talk';
import { WishReplyLink } from './wish';
import { claudeLoginFailed, codexLoginLost, geminiLoginLost } from '../core/login';
import { AllowWithoutSandbox, CodexLogin, Reauthenticate } from './reauthenticate';
import { opencodeSandboxMissing } from '../core/agents';
import { clip } from '../core/text';
import { DecidedChip, useUnsentComments, useUnsentDecisions } from './review';

/** The conversation starts with the card's task, above the line that its agent started. */
const taskSeeded = (item: Item) => (isWorked(item) || !!item.prototypeEnd) && item.brief === undefined && item.source !== 'plan' && (!!item.body.trim() || !!item.images?.length);

/** Where the task stands among the messages: before the line that the agent started, else first. */
const seedAtOf = (item: Item, turns: Talk) => (taskSeeded(item) ? Math.max(0, turns.shown.findIndex((x) => started(x.e))) : 0);

/**
 * Where a paused agent's bubble stands among the messages: after the steps it stopped at (the last of
 * `pending`), else after the owner's line that paused it; at the end where neither is shown.
 */
function stillAtOf(turns: Talk, seedAt: number, pending = turns.pending): number {
  const stopped = pending.at(-1)?.id;
  const after =
    stopped !== undefined
      ? turns.shown.findIndex((x, i) => i >= seedAt && x.e.id > stopped)
      : turns.shown.findLastIndex((x) => x.e.kind === 'state' && x.e.author === 'owner');
  return after >= seedAt ? after : turns.shown.length;
}

/** The owner's first words in the discussion are the card's text (an idea said aloud): it is not shown again as the starting point. */
const opened = (events: CardEvent[], body: string) => {
  const first = events.find((e) => e.kind === 'talk');
  return first?.author === 'owner' && first.text.trim() === body.trim();
};

/**
 * A card's conversation, live: what the owner says, the agents' replies, questions and handovers,
 * and the state changes between them. How an agent got to a message (what it read and thought, its
 * status lines) folds away under that message; while it works, its latest step shows. The questions
 * it waits on stand at the end (`questions`). `past`: nobody works on the card any more.
 * `hideEmpty`: nothing shows until something was said. `onReply`: the owner can reply to a message.
 */
export function Conversation({
  item,
  questions,
  past = false,
  hideEmpty = false,
  onReply,
  draft,
}: {
  item: Item;
  questions?: ReactNode;
  past?: boolean;
  hideEmpty?: boolean;
  onReply?: (e: CardEvent) => void;
  /** The field under the conversation, which text marked in it can be quoted into. */
  draft?: string;
}) {
  const events = useCardLog();
  const box = useRef<HTMLDivElement>(null);
  const idea = item.state === 'idea' && !!item.idea;
  const question = item.kind === 'question';
  const proposal = item.state === 'proposal';
  // a paused agent's steps stay where they were, in its bubble standing still; the questions open
  // stand at the end, also while a worker's background work keeps its turn open
  const { working, paused, key } = talkState(item, past);
  // what the owner had not seen when the conversation came into view stays marked until it goes, what comes in view is seen
  const { seen, came } = useSeen(item.id, events?.at(-1)?.id);
  // on the phone the conversation opens at the first message the owner has not seen
  const away = useContext(TalkElsewhere);
  const unseenFrom = (el: HTMLElement) => {
    if (!away || !events) return null;
    const from = Math.max(seen, events.findLast((e) => e.author === 'owner')?.id ?? -1);
    return [...el.querySelectorAll<HTMLElement>('[data-ev]')].find((m) => Number(m.dataset.ev) > from) ?? null;
  };
  // what the agents say and do follows at the end only while the owner stands there, so they can read further up meanwhile
  // what they say counts from the log as it opened: their words on an earlier page loaded later are no new words
  const floor = useRef<{ card: string; id: number } | null>(null);
  if (events?.length && floor.current?.card !== item.id) floor.current = { card: item.id, id: events[0]!.id };
  const said = events?.findLast((e) => e.author === 'owner' && e.id >= (floor.current?.id ?? 0))?.id;
  const onScroll = useStickToEnd(box, said, events, unseenFrom);
  const turns = useMemo(() => (events ? cardTalk(item, events, past) : null), [events, key]);
  const byId = useMemo(() => new Map(events?.map((e) => [e.id, e])), [events]);
  const fresh = useMemo(
    () => new Set(turns && events ? unseenTurns(turns, events, seen).filter((x) => !cameInView(came, x.e.id)).map((x) => x.e.id) : []),
    [turns, seen, came],
  );
  // on the phone the first message not seen shows, and the paused agent's bubble stands where it stopped
  const unseenAt = away && turns && events ? turns.shown.findIndex((x) => x.e.id > Math.max(seen, events.findLast((e) => e.author === 'owner')?.id ?? -1)) : -1;
  const pausedAt = turns && paused ? stillAtOf(turns, seedAtOf(item, turns)) : -1;
  const { from, top } = useShownFrom(item.id, box, turns?.shown, Math.min(...[unseenAt, pausedAt].filter((i) => i >= 0), Infinity));
  if (!events || !turns) return null;
  if (hideEmpty && !turns.shown.length && !turns.pending.length) return null;
  // a Question card's agent is the card's own, as on any card, though Obeya looks the questions up with it
  const by = idea ? 'explorer' : 'worker';
  const agent = t.author[by];
  // no agent's message ever closes a proposal's rounds: its rework shows only what came after the owner's latest words
  const since = proposal && turns.shown.length ? events.indexOf(turns.shown.at(-1)!.e) : -1;
  const pending = proposal ? turns.pending.filter((s) => events.indexOf(s) > since) : turns.pending;
  // the demo report's question goes with the handover it came with
  // an open one stands at the end instead, where it is answered
  const handover = item.demo?.question && !(item.state === 'waiting' && item.need === 'demo' && item.question) ? demoHandover(item.demo, turns.shown) : undefined;
  // where the conversation starts: what was said to an idea, or the task an agent started on, above
  // the line that it started; a decided idea's task is its brief, and its conversation goes on
  // a workstream's task is its text in the plan doc, which stands beside the conversation
  const task = taskSeeded(item);
  const seed = task ? (
    <Seed item={item} by={taskAuthor(item)} who={`${t.talk.opening[taskAuthor(item)]} · ${t.task}`} />
  ) : (
    idea && !past && item.body.trim() && !opened(events, item.body) && <Seed item={item} by="owner" who={t.idea.seed} />
  );
  const seedAt = seedAtOf(item, turns);
  // the comments on places in the demo video Obeya holds back while the owner watches: each can be
  // deleted, and under the last the owner can send them without watching to the end
  const held = item.held ?? [];
  // the line where the card was snoozed, while it still is, offers to wake it or change the time
  // (a planned card's conversation is a past one until it starts)
  const snoozedAt = item.snoozed && (!past || item.snoozed.start) ? turns.shown.findLast((x) => snoozeLine(x.e))?.e.id : undefined;
  const explained = explainedFailure(item, events)?.id;
  // the newest text answer's "Show as walkthrough" stays in view until the owner has used it once
  const hinted = [...turns.shown, ...turns.below].findLast((x) => !x.quiet && tellable(x.e))?.e.id;
  const line = (turn: Turn) => (
    <Fragment key={turn.e.id}>
      <Line
        turn={turn}
        snoozed={turn.e.id === snoozedAt ? item : undefined}
        explained={turn.e.id === explained}
        demoQuestion={turn === handover ? item.demo : undefined}
        quoted={turn.e.replyTo ? byId.get(turn.e.replyTo) : undefined}
        fresh={fresh.has(turn.e.id) || (!!turn.then && fresh.has(turn.then.e.id)) || (!!turn.took && fresh.has(turn.took.id))}
        onReply={onReply}
        onDelete={held.includes(turn.e.id) ? () => takeBack(item.id, turn.e) : undefined}
        hint={turn.e.id === hinted}
      />
      {turn.e.id === held.at(-1) && (
        <div className="held-note">
          {/* the agent asked a question meanwhile: they go with the answer */}
          {item.state === 'waiting' && item.need === 'question' ? (
            t.demo.heldForAnswer(held.length)
          ) : (
            <>
              {t.demo.held(held.length)}
              <button className="held-send" title={t.demo.sendNowHint} onClick={() => void api.act(item.id, { action: 'release', now: true }).catch(() => {})}>
                {t.demo.sendNow}
              </button>
            </>
          )}
        </div>
      )}
    </Fragment>
  );
  // the agent at work, with a pause beside its name; paused, it stands still with Resume
  const bubble = (
    <Msg
      by={by}
      className={paused ? 'paused' : 'thinking'}
      who={
        <>
          {proposal ? t.revising : `${agent} ${paused ? t.pause.paused : item.pausing ? t.pause.pausingTalk : idea ? t.idea.thinking : question ? t.answer.reading : t.talk.working}`}
          <TurnTime time={item.turnTime} />
        </>
      }
      head={
        paused ? (
          <button className="turn-resume" title={t.pause.resumeHint} onClick={() => turn(item.id, 'resume')}>
            <PlayMark /> {t.pause.resume}
          </button>
        ) : (
          pausableNow(item) && (
            <button className="turn-pause" title={t.pause.hint} aria-label={t.pause.halt} onClick={() => turn(item.id, 'pause')}>
              <StopMark />
            </button>
          )
        )
      }
    >
      {pending.at(-1) && <Gist text={pending.at(-1)!.text} />}
      {!paused && item.limitedUntil && <div className="hint">{(item.limitedByOutage ? t.unreachableUntil : t.limitedUntil)(time(item.limitedUntil))}</div>}
      {!paused && <Background tasks={item.background} />}
      <Steps steps={pending} />
    </Msg>
  );
  // paused, it stands where the agent stopped, above what came after (the line that it paused, the
  // owner's words); going on again, it is at work at the end, as after a message
  const stillAt = paused ? stillAtOf(turns, seedAt, pending) : turns.shown.length;
  // the messages from `a` to before `b` that show, those from `from` on
  const shownPart = (a: number, b: number) => turns.shown.slice(Math.max(a, from), Math.max(b, from)).map(line);
  // how the agent came to the questions it waits on, or the steps no message came after
  const askedAt = turns.asked.at(-1)?.e.at;
  const askedSteps = (steps: CardEvent[]) =>
    steps.length > 0 && (
      <div className={`msg by-${by}`}>
        {askedAt && (
          <div className="who">
            {agent} · {t.talk.question} <span className="t">{stamp(askedAt)}</span>
          </div>
        )}
        <Steps steps={steps} />
      </div>
    );
  return (
    <QuestionCard.Provider value={question}>
      <h4 className="p-h">
        {t.talk.heading}
        <RunsOn item={item} />
        <Spent item={item} />
      </h4>
      <div className="talk conv" ref={box} onScroll={onScroll}>
        {turns.shown.length === 0 && !turns.unread.length && !working && !turns.asked.length && !seed && <div className="hint">{idea ? t.idea.talkEmpty : question ? t.question.empty : proposal ? t.reviseHint : t.talk.empty}</div>}
        {top}
        {shownPart(0, seedAt)}
        {/* the task stands where it belongs once the conversation shows back to there, and the log is loaded back to it */}
        {from <= seedAt && !(seedAt === 0 && top) && seed}
        {shownPart(seedAt, stillAt)}
        {paused && bubble}
        {shownPart(stillAt, turns.shown.length)}
        {working ? (
          <>
            {/* the questions it waits on, the owner's words it read after asking, and below them the background work the worker still runs */}
            {askedSteps(turns.asked.flatMap((x) => x.steps))}
            {questions}
            {turns.below.map(line)}
            {bubble}
          </>
        ) : (
          !paused && askedSteps([...turns.asked.flatMap((x) => x.steps), ...turns.pending])
        )}
        {/* a card that waits for the owner, its worker's turn over: what still runs of it, without the agent at work */}
        {!working && !paused && !past && !!item.background?.length && (
          <div className={`msg by-${by} background-only`}>
            <Background tasks={item.background} />
          </div>
        )}
        {/* what the agent has not read yet stands below its work, until it reads it; comments on the
            demo video held back, until they are sent */}
        {turns.unread.map((e) =>
          held.includes(e.id) ? (
            line({ e, steps: [] })
          ) : (
            <Message key={e.id} turn={{ e, steps: [] }} unread={t.talk.unread(idea || proposal ? 'reply' : holdsNotes(item) ? 'start' : 'step')} onDelete={() => takeBack(item.id, e)} />
          ),
        )}
        {!working && !past && coordinatorReads(events) && <Reading />}
        {!working && questions}
        {!working && turns.below.map(line)}
      </div>
      {draft && <CiteButton box={box} draft={draft} />}
    </QuestionCard.Provider>
  );
}

/**
 * On the phone, whose conversation has no heading: what stands beside it on the canvas, what the
 * card's agent runs on and what it cost, in a line of its own (under the card's state, and at the
 * top of the conversation's panel while that covers the page).
 */
export const AgentLine = ({ item }: { item: Item }) => (
  <div className="ph-agent">
    <RunsOn item={item} />
    <Spent item={item} />
  </div>
);

/** The conversation is a Question card's: its look-up agent's messages are the card's agent's (`shownAuthor`). */
const QuestionCard = createContext(false);

/** How long the agent's turn has gone on, the time running while it works and standing still while it is paused or held. */
function TurnTime({ time }: { time?: Item['turnTime'] }) {
  const [now, setNow] = useState(Date.now);
  const runs = !!time?.since;
  useEffect(() => {
    if (!runs) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runs]);
  if (!time) return null;
  const ms = time.ms + (time.since ? Math.max(0, now - Date.parse(time.since)) : 0);
  return <span className="t turn-time">{t.talk.turnFor(Math.floor(ms / 1000))}</span>;
}

/** Pauses the agent's turn on the card, or lets the paused agent go on; the card shows it once the server has. */
const turn = (cardId: string, action: 'pause' | 'resume') => void api.act(cardId, { action }).catch(() => {});

/**
 * Takes back words of the owner's the agent has not read (a note waiting for its next step, a
 * comment held back while the owner watches the demo): they leave the conversation, and go back
 * into the card's field when it is empty.
 */
const takeBack = (cardId: string, e: CardEvent) =>
  void api
    .act(cardId, { action: 'unsay', id: e.id })
    .then(() => giveBack(cardDraft(cardId), e.text, e.images))
    .catch(() => {});

/** Where a conversation starts, as its first message: what was said to an idea, the task an agent started on; long ones folded. */
function Seed({ item, by, who }: { item: Item; by: string; who: string }) {
  return (
    <Msg by={by} className="seed" who={who}>
      <Fold>
        <Body md={item.body} />
      </Fold>
      <Shots ids={item.images} />
      {/* an idea shows them under its brief; what came in while its agent was at work stands where it did */}
      {!item.idea && <Addenda item={item} />}
    </Msg>
  );
}

/** A text shown to its first eight lines or so (or `lines`), with "more" for the rest. */
export function Fold({ children, lines }: { children: ReactNode; lines?: number }) {
  const box = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [open, setOpen] = useState(false);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el || open) return;
    const measure = () => setLong(el.scrollHeight > el.clientHeight + 1);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [open]);
  return (
    <>
      <div ref={box} className={`fold${open ? '' : ' folded'}${long && !open ? ' cut' : ''}`} style={lines ? ({ '--fold-lines': lines } as CSSProperties) : undefined}>
        {children}
      </div>
      {(long || open) && (
        <button className="link fold-more" onClick={() => setOpen(!open)}>
          {open ? t.talk.less : t.talk.more}
        </button>
      )}
    </>
  );
}

/** A state change or an error between the messages, or a message. */
function Line({
  turn,
  snoozed,
  explained,
  ...rest
}: {
  turn: Turn;
  snoozed?: Item;
  explained?: boolean;
  demoQuestion?: Demo;
  quoted?: CardEvent;
  fresh?: boolean;
  onReply?: (e: CardEvent) => void;
  onDelete?: () => void;
  hint?: boolean;
}) {
  return snoozed ? (
    <SnoozeLine item={snoozed} e={turn.e} at={stamp(turn.e.at)} />
  ) : turn.line ? (
    <div className={`note ev-${turn.e.kind}`} title={turn.e.code ? turn.e.text : undefined}>
      {stamp(turn.e.at)} · <Linked text={eventText(turn.e)} cards={turn.e.created} />
      {turn.e.kind === 'error' && !explained && claudeLoginFailed(turn.e.text) && <Reauthenticate token={turn.e.token} />}
      {turn.e.kind === 'error' && !explained && codexLoginLost(turn.e.text) && <CodexLogin host={codexLoginLost(turn.e.text)!.host} />}
      {turn.e.kind === 'error' && !explained && geminiLoginLost(turn.e.text) && <Reauthenticate gemini={geminiLoginLost(turn.e.text)!} />}
      {turn.e.kind === 'error' && !explained && opencodeSandboxMissing(turn.e.text) && <AllowWithoutSandbox host={opencodeSandboxMissing(turn.e.text)!.host} />}
    </div>
  ) : (
    <Message turn={turn} {...rest} />
  );
}

/** A line's text with its addresses as links (the comment Obeya or the agent wrote on a pull request, say), and the cards it names; an agent's words in it are Markdown, whose code marks go. */
function Linked({ text, cards }: { text: string; cards?: TalkCard[] | undefined }) {
  return text.split(/(https?:\/\/[^\s<>"]*[^\s<>".,;:!?)])/).map((part, i) =>
    i % 2 ? (
      <a key={i} className="link" href={part} target="_blank" rel="noreferrer">
        {part.replace(/^https?:\/\/(www\.)?/, '')}
      </a>
    ) : cards?.length ? (
      <NamedCards key={i} text={part.replace(/`([^`]+)`/g, '$1')} created={cards} />
    ) : (
      part
    ),
  );
}

/** Who stands on the owner's side of the conversation: the owner, and whoever answers a question in their name. */
const ownerSide = (e: CardEvent) => e.author === 'owner' || e.kind === 'answer';

/**
 * One message of the conversation; a question with its options and what came of it, a handover with
 * its demo report's question, a reply with the handover that came next and says what changed; the owner's reply with the message it replies to (`quoted`) above it.
 * `onReply`: the owner can reply to it; `onDelete`: the owner can take it back (a comment not yet
 * sent, words not yet read); `unread`: the agent has not read it yet, and when it will; `fresh`: the
 * owner had not seen it when the conversation came into view; `hint`: the newest text answer, whose
 * "Show as walkthrough" stays in view until the owner has used it once.
 */
function Message({
  turn,
  demoQuestion,
  quoted,
  fresh,
  onReply,
  onDelete,
  unread,
  hint,
}: {
  turn: Turn;
  demoQuestion?: Demo;
  quoted?: CardEvent;
  fresh?: boolean;
  onReply?: (e: CardEvent) => void;
  onDelete?: () => void;
  unread?: string;
  hint?: boolean;
}) {
  const { e, steps } = turn;
  const q = e.kind === 'question' ? parseQuestion(e.text) : undefined;
  const answer = useAnswer(e, hint);
  const question = useContext(QuestionCard);
  const author = shownAuthor(question, e);
  return (
    <Msg
      by={ownerSide(e) ? 'owner' : author}
      className={[q && 'q', turn.end && `ended ${turn.end}`, fresh && 'fresh', unread ? 'unread' : onDelete && 'held'].filter(Boolean).join(' ')}
      who={answer.outcome ? answerWho('coordinator', answer.outcome) : `${t.author[author]}${e.kind === 'question' ? ` · ${t.talk.question}` : e.kind === 'review' ? ` · ${t.talk.handover}` : ''}`}
      at={e.at}
      ev={e.id}
      // an answer whose walkthrough plays before its words: the answer to reply to is still to come
      onReply={onReply && !turn.quiet && !e.answer?.live ? () => onReply(e) : undefined}
      onDelete={onDelete}
      deleteLabel={unread ? t.talk.withdraw : t.demo.unsay}
      head={answer.head}
    >
      {quoted && <Quote q={eventQuote(quoted, question)} />}
      {answer.continues}
      {e.spot && <SpotLink cardId={e.cardId} spot={e.spot} />}
      {!turn.quiet && <ReplyBody md={q ? q.text : ownerSide(e) ? linkStoredFiles(turn.words ?? e.text, storedFile) : (turn.words ?? e.text)} created={e.created} />}
      {e.wish && <WishReplyLink wish={e.wish} />}
      {q && turn.end !== 'settled' && q.options.length > 0 && (
        <ul className="q-opts">
          {q.options.map((o) => (
            <li key={o} className={(turn.picks ? turn.picks.includes(o) : turn.answer?.includes(o)) ? 'on' : ''}>
              <Inline md={o} />
            </li>
          ))}
        </ul>
      )}
      {turn.end === 'again' ? (
        <button className="hint q-end" title={t.talk.toQuoted} onMouseDown={(m) => m.preventDefault()} onClick={() => goToMessage(turn.next!, '.question.ask')}>
          {t.talk.again} ↓
        </button>
      ) : (
        turn.end && <div className="hint q-end">{t.talk[turn.end]}</div>
      )}
      {turn.then && (
        <div className="then" data-ev={turn.then.e.id}>
          <span className="then-who">
            {t.talk.handover}
            <span className="t">{stamp(turn.then.e.at)}</span>
          </span>
          <Body md={turn.then.e.text} />
        </div>
      )}
      {turn.took && <Took e={turn.took} />}
      {demoQuestion?.question && (
        <div className={`demo-q${demoQuestion.answer === undefined ? '' : ' answered'}`}>
          <b>{t.talk.demoQuestion}</b> {demoQuestion.question}
          {!!demoQuestion.options?.length && (
            <ul className="q-opts">
              {demoQuestion.options.map((o) => (
                <li key={o} className={demoQuestion.answer?.includes(o) ? 'on' : ''}>
                  <Inline md={o} />
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <Mocks mocks={e.mocks} />
      {answer.files}
      {answer.asTask}
      <Shots ids={e.images} />
      <Steps steps={turn.then ? [...steps, ...turn.then.steps] : steps} />
      {unread && <div className="hint unread-mark">{unread}</div>}
    </Msg>
  );
}

/** What Obeya did with an answer it looked up for a step, at the answer's end: the cards it made linked, a draft for its makers where it could not. */
function Took({ e }: { e: CardEvent }) {
  return (
    <div className="took" data-ev={e.id}>
      <ReplyBody md={e.text} created={e.created} />
      {e.wish && <WishReplyLink wish={e.wish} />}
    </div>
  );
}

/** The mocks of an idea's agent, side by side where there is room. */
export function Mocks({ mocks }: { mocks?: Mock[] }) {
  if (!mocks?.length) return null;
  return (
    <div className="mocks">
      {mocks.map((m, i) => (
        <MockFrame key={i} mock={m} />
      ))}
    </div>
  );
}

/**
 * One mock in the frame a worker's HTML artifact gets: its scripts run, but in an origin of its own,
 * away from Obeya's API, and connect to nothing (the empty frame Obeya serves for it, which writes
 * the page it is sent into itself). It grows to the height the mock reports, up to a limit, then scrolls.
 */
function MockFrame({ mock }: { mock: Mock }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const height = useReportedHeight(frame, 480) ?? 48;
  const page = useMemo(() => mockPage(mock.html), [mock.html]);
  return (
    <figure className="mock">
      {mock.title && <figcaption>{mock.title}</figcaption>}
      <iframe
        key={page}
        ref={frame}
        sandbox="allow-scripts"
        src="/api/mock-frame"
        onLoad={(e) => e.currentTarget.contentWindow?.postMessage({ obeyaPage: page }, '*')}
        title={mock.title || t.idea.mock}
        style={{ height }}
      />
    </figure>
  );
}

/** What the agent did on its way to a message, folded: its history. */
function Steps({ steps }: { steps: CardEvent[] }) {
  const question = useContext(QuestionCard);
  if (!steps.length) return null;
  return (
    <details className="steps">
      <summary>{t.talk.steps(steps.length)}</summary>
      <ol>
        {steps.map((s) => (
          <li key={s.id} className={`step-${s.kind}`}>
            {!['worker', 'explorer'].includes(shownAuthor(question, s)) && <b>{t.author[shownAuthor(question, s)]}: </b>}
            {s.kind === 'say' || s.kind === 'closing' ? <Body md={s.text} /> : s.text}
          </li>
        ))}
      </ol>
    </details>
  );
}

/** The agent's background work that runs (a test run, a render, a watcher), each on one line with how long it has run, the time going on. */
function Background({ tasks }: { tasks?: BackgroundTask[] }) {
  const [now, setNow] = useState(Date.now);
  const runs = !!tasks?.length;
  useEffect(() => {
    if (!runs) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [runs]);
  if (!tasks?.length) return null;
  return (
    <div className="background-work">
      <span className="background-head">{t.talk.background}</span>
      <ul>
        {tasks.map((task, i) => {
          const full = task.description.trim();
          const first = full.split('\n').find((l) => l.trim())?.trim() ?? '';
          return (
            // a long command stays on one line, its first, cut where the line ends; under the mouse (or tapped), all of it
            <li key={`${i}|${task.since}|${task.description}`} tabIndex={0}>
              <span className="bg-line">{first === full ? full : `${first} …`}</span>
              <span className="bg-full">{full}</span>
              <span className="t">{t.talk.backgroundFor(Math.max(0, Math.floor((now - task.since) / 1000)))}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

const clipLine = (s: string) => {
  const line = s.split('\n').find((l) => l.trim())?.trim() ?? '';
  return clip(line, 140);
};

/** The agent's latest words, cut to their first line; under the mouse, all of them. */
function Gist({ text }: { text: string }) {
  const line = clipLine(text);
  const full = text.trim();
  if (line === full) return <div className="hint">{line}</div>;
  return (
    <div className="hint gist">
      <span className="gist-line">{line}</span>
      <span className="gist-full">{full}</span>
    </div>
  );
}

/**
 * The layout every card with a conversation shares, idea, proposal, task or question: what the card
 * is about on the left (brief, text, demo), the conversation on the right; the decisions go below
 * both. Without anything on the left (a task with no result yet, a question), the conversation
 * stands alone. `cite`:
 * the draft of the card's field, which text marked on the left can be quoted into.
 */
export function Split({ main, talk, className, cite }: { main: ReactNode; talk: ReactNode; className?: string; cite?: string | false }) {
  const box = useRef<HTMLDivElement>(null);
  // on the phone the field is in a panel of its own, which a quote brings up
  const away = useContext(TalkElsewhere);
  return (
    <div className={['split', className, !main && 'alone'].filter(Boolean).join(' ')}>
      {main && (
        <div className="split-main" ref={box}>
          {main}
        </div>
      )}
      {main && cite && <CiteButton box={box} draft={cite} anywhere onCite={away ? () => away.open(true) : undefined} />}
      <TalkColumn>{talk}</TalkColumn>
    </div>
  );
}

/**
 * Where a card's conversation goes instead of its column: the phone view's panel from below (`el`,
 * null while the panel is closed), which `open` brings up, with the cursor in the field when `focus`;
 * None on the canvas.
 */
export const TalkElsewhere = createContext<{ el: HTMLElement | null; open: (focus?: boolean) => void } | null>(null);

/** A card's conversation: in its column, or where `TalkElsewhere` puts it. `bare`: no column of its own on the canvas. */
export function TalkColumn({ children, bare }: { children: ReactNode; bare?: boolean }) {
  const away = useContext(TalkElsewhere);
  if (away) return away.el && createPortal(children, away.el);
  return bare ? children : <div className="split-talk">{children}</div>;
}

/** The owner's one field under a conversation: words, and the options picked, go out with one Send. */
interface TalkField {
  placeholder: string;
  /** Obeya, when it reads the words rather than the card's agent. */
  listener?: string;
  /** Starts the field afresh when it changes (another question, another state). */
  key?: string;
  /**
   * The picks stand in the text, each with its question: the conversation is read later without
   * the questions beside. Without it the text is the owner's words, and the picks go apart from
   * them; the conversation marks them on the question.
   */
  quote?: boolean;
  /** Words alone go to the card's agent, or to the Coordinator that `listener` names; `replyTo`: the message they reply to; `spoken`: dictated into the field. */
  onWords: (text: string, images?: string[], replyTo?: number, spoken?: boolean) => Promise<void>;
  /** Picked options go to the agent with the words: `picks` holds them for each question, and with `quote` the text names them too. */
  onPicked: (text: string, picks: string[][], images?: string[], replyTo?: number, spoken?: boolean) => Promise<void>;
  /** On a review card: the owner's decisions on its findings, and their comments on single ones, go to the agent with the words. */
  onDecided?: (text: string, findings: Record<string, ChangeRoute>, comments: Record<string, string>, images?: string[], replyTo?: number, spoken?: boolean) => Promise<void>;
}

/**
 * The field of an idea, a question card or a proposal: words alone go through `onTell` as typed into
 * `field`, to the card's agent or to the Coordinator `listener` names; words with options picked go
 * to the agent as the kind's `action`, the picks named in them.
 */
export const wordsField = (placeholder: string, onTell: Tell, field: Field, act: Act, action: 'discuss' | 'ask' | 'revise', listener?: string): TalkField => ({
  placeholder,
  listener,
  quote: true,
  onWords: async (words, images, replyTo, spoken) => onTell(words, images, field, replyTo, spoken),
  onPicked: (text, _, images, replyTo, spoken) => act({ action, text, images, ...(replyTo ? { replyTo } : {}), ...(spoken ? { spoken } : {}) }, { close: false, rejects: true }),
});

/**
 * The right column of every card with a conversation: the conversation with the questions it waits
 * on at its end, and under it the owner's one field (none where nobody hears it). `past`: nobody
 * works on the card any more. Where the field is, the owner can reply to a message of the
 * conversation: it stands quoted above the field, and the words go out with it.
 */
export function Talk({ item, past, field }: { item: Item; past?: boolean; field?: TalkField }) {
  const picks = useOpenQuestions(item, past);
  const { questions, picked } = picks;
  const options = questions.some((q) => q.options.length > 0);
  const draft = cardDraft(item.id);
  // the demo video stands at a place: the words are about it, where the card's agent hears them
  const place = usePlace(item.id);
  const at = field && !field.listener && !options ? place : null;
  // a review card's field, where its agent hears the words: the owner's decisions on its findings, and comments on them, go with them
  const review = !!item.contribution && !!field && !field.listener && !finished(item.state);
  const unsent = useUnsentDecisions(item);
  const unsaid = useUnsentComments(item);
  const decided = review ? unsent : {};
  const comments = review ? unsaid : {};
  const deciding = Object.keys(decided).length > 0 || Object.keys(comments).length > 0;
  const send = async (words: string, images?: string[], to?: Reply['to'], spoken?: boolean) => {
    const replyTo = typeof to === 'number' ? to : undefined;
    if (deciding && field!.onDecided) {
      await field!.onDecided(words.trim(), decided, comments, images, replyTo, spoken);
      updateDraft(draft, { findings: undefined, comments: undefined });
      return;
    }
    await (picked ? field!.onPicked(field!.quote ? answerText(questions, picks.picks, words) : words.trim(), picks.picks, images, replyTo, spoken) : field!.onWords(words, images, replyTo, spoken));
    picks.clear();
  };
  return (
    <>
      <Conversation
        item={item}
        past={past}
        onReply={field ? (e) => setReply(draft, { to: e.id, quote: eventQuote(e, item.kind === 'question') }) : undefined}
        draft={field ? draft : undefined}
        questions={<Questions {...picks} />}
      />
      {field && (
        <Composer
          key={field.key}
          draft={draft}
          placeholder={options ? t.ask.words : at ? t.demo.commentAt(mmss(at.at)) : field.placeholder}
          label={options ? t.ask.send : t.send}
          allowEmpty={picked || deciding}
          obeya={field.listener}
          skills={field.listener ? undefined : item.id}
          chip={
            (at || deciding) && (
              <>
                {at && <PlaceChip cardId={item.id} place={at} />}
                {deciding && <DecidedChip item={item} decided={decided} comments={comments} />}
              </>
            )
          }
          onSend={send}
        />
      )}
    </>
  );
}

/** The place in the demo video the words in the field are about: its frame, time and chapter, with × to take it out. */
function PlaceChip({ cardId, place }: { cardId: string; place: Place }) {
  const frame = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const v = videoOf(cardId);
    const c = frame.current;
    if (!v?.videoWidth || !c) return;
    c.width = 64;
    c.height = Math.round((64 * v.videoHeight) / v.videoWidth);
    try {
      c.getContext('2d')!.drawImage(v, 0, 0, c.width, c.height);
    } catch {}
  }, [place.at]);
  return (
    <div className="quote place" title={t.demo.place}>
      <canvas ref={frame} className="place-frame" />
      <span className="place-text">
        <b>{mmss(place.at)}</b>
        {place.chapter && ` · ${place.chapter}`}
      </span>
      <button className="quote-clear" title={t.demo.unplace} aria-label={t.demo.unplace} onMouseDown={(m) => m.preventDefault()} onClick={dismissPlace}>
        ×
      </button>
    </div>
  );
}

/** Above the owner's words in the conversation: the place in the demo video they are about; a click plays the video from there. */
function SpotLink({ cardId, spot }: { cardId: string; spot: Spot }) {
  return (
    <button className="spot" title={t.demo.toPlace} onClick={() => seekTo(cardId, spot.at, spot.demo)}>
      {spot.still && <img src={imageUrl(spot.still)} alt="" loading="lazy" />}
      <span>
        ▶ {mmss(spot.at)}
        {spot.chapter && ` · ${spot.chapter}`}
      </span>
    </button>
  );
}

/**
 * The questions the card waits on (`openQuestions`, none once nobody works on it: `past`), and the
 * options the owner picked for each; they start over when the questions change. They stand in the
 * card's draft beside its words, so they outlive closing the card and a page load. While the questions
 * are not open (the agent works on a reply), the picks wait in the draft until they are again.
 * `along`: what a click that takes the card on ("Accept and start", "Build it like this") takes along.
 */
export function useOpenQuestions(item: Item, past = false) {
  return useQuestions(cardDraft(item.id), past ? [] : openQuestions(item));
}

// A sheet answers one exchange at a time. Two questions can have identical
// wording, so the draft also identifies the exchanges they came from.
export function useQuestions(draft: string, open: Question[], exchanges?: number[]) {
  const json = JSON.stringify(open);
  const questions = useMemo(() => JSON.parse(json) as Question[], [json]);
  const key = (exchanges ? exchanges.join(',') + ':' : '') + questionsKey(questions);
  const saved = useDraft(draft).picks;
  const picks = saved?.of === key ? saved.picks : [];
  const choose = (i: number, o: string) =>
    updateDraft(draft, (d) => {
      const was = d.picks?.of === key ? d.picks.picks : [];
      return { picks: { of: key, picks: questions.map((q, j) => (j === i ? toggle(q, was[j] ?? [], o) : exchanges ? [] : (was[j] ?? []))) } };
    });
  const clear = () => updateDraft(draft, { picks: undefined });
  const picked = picks.some((x) => x.length > 0);
  return { questions, picks, choose, clear, picked, along: picked ? { picks } : {} };
}

/** An agent's questions, each with its options as radio buttons, or checkboxes when several may be chosen. */
export function Questions(p: { questions: Question[]; picks: string[][]; choose: (i: number, option: string) => void }) {
  if (!p.questions.length) return null;
  return (
    <div className="question ask">
      <h4>{p.questions.length > 1 ? t.ask.questions : t.ask.question}</h4>
      {p.questions.map((q, i) => (
        <div key={i} className="ask-q">
          <div className="q-text">
            <Body md={q.text} />
          </div>
          {q.options.length > 0 && (
            <div className={`choices ${q.multiple ? 'multiple' : 'single'}`} role={q.multiple ? 'group' : 'radiogroup'}>
              {q.multiple && <div className="hint">{t.ask.several}</div>}
              {q.options.map((o) => {
                const on = (p.picks[i] ?? []).includes(o);
                return (
                  <button
                    key={o}
                    role={q.multiple ? 'checkbox' : 'radio'}
                    aria-checked={on}
                    className={`choice${on ? ' on' : ''}${q.pick?.options.includes(o) ? ' picked' : ''}`}
                    // a click must not take the focus: Space would then not reach push-to-talk
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => p.choose(i, o)}
                  >
                    <span>
                      <Inline md={o} />
                      {q.pick?.options.includes(o) && <span className="pick-tag">{t.ask.pick}</span>}
                    </span>
                  </button>
                );
              })}
            </div>
          )}
          {q.pick?.why && <div className="hint pick-why">{t.ask.pickWhy(q.pick.why)}</div>}
        </div>
      ))}
    </div>
  );
}

/** How many of a conversation's messages show as it opens, and how many more come each time the owner scrolls back to the earliest shown. */
export const SHOWN = 40;

/**
 * Where a long conversation starts to show: at its latest `SHOWN` messages as it opens (`atLeast`
 * the one there that must show: the first one unseen, the paused agent's), and further back each
 * time the owner scrolls up to the earliest shown, the next page of the log from the server once
 * every loaded message shows. Opening and every line that comes in cost the same however long the
 * conversation has grown. The messages above keep the place they had in view. Returns where to start
 * and what stands above them while there is more.
 */
function useShownFrom(card: string, box: RefObject<HTMLElement | null>, shown: Turn[] | undefined, atLeast: number) {
  const earlier = useEarlier();
  // the first message shown, by its event: lines coming in or loaded before it move no message out of view
  const [fromId, setFromId] = useState<number | null>(null);
  const [of, setOf] = useState(card);
  if (of !== card) {
    setOf(card);
    setFromId(null);
  }
  const top = useRef<HTMLDivElement>(null);
  // the message at the top and where it stood, to keep it there once more comes above it
  const keep = useRef<{ el: Element; at: number } | null>(null);
  // a message asked for further back, gone to once it shows
  const going = useRef<number | string | null>(null);
  const n = shown?.length ?? 0;
  // by the message itself: one the agent read late stands after newer ones; where it went (folded into the next), the next
  const found = fromId === null ? -1 : ((at) => (at >= 0 ? at : shown!.findIndex((x) => x.e.id >= fromId)))(shown!.findIndex((x) => x.e.id === fromId));
  // the latest messages as it opens, and where the first one shown went (folded into the next), the latest again
  const opening = found < 0 ? Math.max(0, n - SHOWN) : found;
  const from = Math.max(0, Math.min(opening, atLeast));
  // what once showed keeps showing, also once what had to show no longer must
  if (shown && n && (found < 0 || from < opening)) setFromId(shown[from]!.e.id);
  const more = from > 0 || !!earlier;
  const back = () => {
    const first = top.current?.nextElementSibling;
    if (first) keep.current = { el: first, at: first.getBoundingClientRect().top };
    if (from > 0) setFromId(shown![Math.max(0, from - SHOWN)]!.e.id);
    else earlier?.();
  };
  // the owner scrolls on while an earlier page loads: the message keeps the place it has when the page comes
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const moved = () => void (keep.current && (keep.current.at = keep.current.el.getBoundingClientRect().top));
    el.addEventListener('scroll', moved, { passive: true });
    return () => el.removeEventListener('scroll', moved);
  }, [box.current]);
  useLayoutEffect(() => {
    const el = box.current;
    const k = keep.current;
    if (el && k?.el.isConnected) el.scrollTop += k.el.getBoundingClientRect().top - k.at;
    keep.current = null;
    if (going.current !== null) {
      const ev = going.current;
      going.current = null;
      // in the frame after the one that lays out the messages come in above, once the end the box kept has settled
      requestAnimationFrame(() => requestAnimationFrame(() => goToMessage(ev)));
    }
  }, [from, n]);
  // the earliest shown comes into view (or stands there still after more came): more comes above
  useEffect(() => {
    const el = top.current;
    if (!more || !el || !box.current) return;
    const io = new IntersectionObserver((seen) => seen.some((x) => x.isIntersecting) && back(), { root: box.current, rootMargin: '600px 0px 0px 0px' });
    io.observe(el);
    return () => io.disconnect();
  }, [more, from, n, earlier]);
  // a message asked for that does not show: it shows from there, loading earlier pages of the log until it is among them
  const seeking = useRef<string | null>(null);
  const seek = (ev: string) => {
    const at = shown?.findIndex((x) => String(x.e.id) === ev || String(x.then?.e.id) === ev || String(x.took?.id) === ev) ?? -1;
    if (at >= 0 && at < from) {
      seeking.current = null;
      going.current = ev;
      // a few before it too, so that going there does not bring the earliest shown into view, which brings more
      setFromId(shown![Math.max(0, at - SHOWN / 4)]!.e.id);
    } else if (at < 0 && earlier && /^\d+$/.test(ev) && Number(ev) < (shown?.[0]?.e.id ?? 0)) {
      seeking.current = ev;
      earlier();
    } else seeking.current = null;
  };
  useEffect(() => onSought((ev) => seek(String(ev))), [shown, from, earlier]);
  useEffect(() => void (seeking.current !== null && seek(seeking.current)), [shown]);
  return {
    from,
    top: more && (
      <div className="talk-earlier" ref={top}>
        <button className="hint" onClick={back}>
          {t.talk.earlier} ↑
        </button>
      </div>
    ),
  };
}

/** The open card's log as the `CardLog` around it loads it: the lines so far, and how to bring the page before them. */
interface LoadedLog {
  events: CardEvent[] | null;
  /** Loads the page of lines before the earliest loaded; undefined once there is none. */
  earlier?: () => void;
}

const Log = createContext<LoadedLog>({ events: null });

/**
 * Loads and follows the log of the open card `id` once for everything inside that reads it
 * (`useCardLog`): its conversation, the failure above it, the phone's button for its conversation.
 */
export function CardLog({ id, children }: { id: string | undefined; children: ReactNode }) {
  return <Log.Provider value={useEvents(id)}>{children}</Log.Provider>;
}

/** The open card's log, live; null while the history loads. A long one holds its latest page first, and earlier ones once the conversation brings them (`useEarlier`). */
export const useCardLog = () => useContext(Log).events;

/** Loads the page of the open card's log before what is loaded; undefined once all of it is. */
const useEarlier = () => useContext(Log).earlier;

/** Whether a page of the log, `LOG_PAGE` long, may have more before it. */
const full = (page: CardEvent[]) => page.length >= LOG_PAGE;

/**
 * A card's log, live; null while the history loads. It loads its latest page first, earlier ones on
 * `earlier`, and the latest anew once the connection is back: what was pushed meanwhile never came.
 */
/** Two runs of a log as one, by id, a line in both as `b` has it. */
const merged = (a: CardEvent[], b: CardEvent[]) => {
  const byId = new Map(a.map((e) => [e.id, e]));
  for (const e of b) byId.set(e.id, e);
  return [...byId.values()].sort((x, y) => x.id - y.id);
};

function useEvents(cardId: string | undefined): LoadedLog {
  // the lines loaded, and whether the log goes back further than them
  const [log, setLog] = useState<{ events: CardEvent[] | null; more: boolean }>({ events: null, more: false });
  const setEvents = (fn: (cur: CardEvent[] | null) => CardEvent[] | null) => setLog((l) => ({ ...l, events: fn(l.events) }));
  // this card's log while it is open (`visit`): a page asked for during an earlier visit, or of another card, comes too late;
  // lines taken out meanwhile stay out of pages that come later
  const visit = useRef(0);
  const fetching = useRef<number | null>(null);
  const gone = useRef(new Set<number>());
  // another card's log is not shown for a moment while this one loads
  const [of, setOf] = useState(cardId);
  if (of !== cardId) {
    setOf(cardId);
    setLog({ events: null, more: false });
  }
  useEffect(() => {
    if (!cardId) return;
    let alive = true;
    visit.current++;
    fetching.current = null;
    gone.current = new Set();
    // lines pushed while the history loads are merged in afterwards, without those taken out meanwhile
    let loading: { early: CardEvent[] } | null = null;
    const load = () => {
      const now = { early: [] as CardEvent[] };
      loading = now;
      api.events(cardId).then(
        (list) => {
          if (!alive || loading !== now) return;
          loading = null;
          // what came meanwhile is newer than what the history says of the same line
          const latest = merged(list, now.early).filter((e) => !gone.current.has(e.id));
          setLog((l) => {
            // earlier pages loaded before the connection went stay where they join the latest one; more came
            // meanwhile than a page holds, the lines between would be missing: the conversation starts afresh
            const joins = full(list) && !!l.events?.length && l.events.at(-1)!.id >= list[0]!.id;
            return joins ? { events: merged(l.events!.filter((e) => e.id < list[0]!.id), latest), more: l.more } : { events: latest, more: full(list) };
          });
        },
        () => {
          // the connection went again: the next one loads it
          if (loading === now) loading = null;
        },
      );
    };
    const off = onCardEvent((e) => {
      if (e.cardId !== cardId) return;
      loading?.early.push(e);
      setEvents((cur) => {
        if (!cur) return cur;
        // a line comes again once it changed (the agent read the owner's words); one of a page not loaded yet comes with it
        if (cur.some((x) => x.id === e.id)) return merged(cur, [e]);
        return cur.length && e.id < cur[0]!.id ? cur : [...cur, e];
      });
    });
    const offGone = onCardEventGone((c, id) => {
      if (c !== cardId) return;
      gone.current.add(id);
      setEvents((cur) => cur && cur.filter((x) => x.id !== id));
    });
    const offBack = onReconnect(load);
    load();
    return () => {
      alive = false;
      off();
      offGone();
      offBack();
    };
  }, [cardId]);
  const { events, more } = log;
  const first = events?.[0]?.id;
  const earlier = useMemo(
    () =>
      more && cardId && first !== undefined
        ? () => {
            const v = visit.current;
            if (fetching.current === v) return;
            fetching.current = v;
            const done = () => void (fetching.current === v && (fetching.current = null));
            api.events(cardId, first).then(
              (page) => {
                done();
                if (visit.current !== v) return;
                setLog((l) => (l.events ? { events: merged(page.filter((e) => !gone.current.has(e.id)), l.events), more: full(page) } : l));
              },
              done,
            );
          }
        : undefined,
    [more, cardId, first],
  );
  return useMemo(() => ({ events, ...(earlier ? { earlier } : {}) }), [events, earlier]);
}

/** The owner's words for a logged error: the text for its code, else the server's text. */
const eventText = (e: CardEvent) => (e.code ? errorText(e.code) : e.text);

/** The error the box above the conversation explains a failed start with, which offers the login there and not again in the conversation. */
const explainedFailure = (item: Item, events: CardEvent[] | null | undefined) => {
  const last = item.state === 'planned' && !item.queue ? events?.at(-1) : undefined;
  return last?.kind === 'error' ? last : undefined;
};

/**
 * Why a planned card is not running: a start through the Coordinator that failed afterwards drops
 * the card back to planned, and the reason is the last entry of its log.
 */
export function LastFailure({ item }: { item: Item }) {
  const last = explainedFailure(item, useCardLog());
  if (!last) return null;
  return (
    <div className="question failed">
      <h4>{t.lastFailure(stamp(last.at))}</h4>
      <div className="q-text" title={last.code ? last.text : undefined}>
        {eventText(last)}
        {claudeLoginFailed(last.text) && <Reauthenticate start token={last.token} />}
        {codexLoginLost(last.text) && <CodexLogin start host={codexLoginLost(last.text)!.host} />}
        {geminiLoginLost(last.text) && <Reauthenticate start gemini={geminiLoginLost(last.text)!} />}
        {opencodeSandboxMissing(last.text) && <AllowWithoutSandbox start host={opencodeSandboxMissing(last.text)!.host} />}
      </div>
    </div>
  );
}

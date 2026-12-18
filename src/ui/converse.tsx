// The conversation mode on desktop: driven by a short click on `#mic`, with its live status on
// `#mic` and `#target`, and a compact transcript/confirmation/error strip directly above `#mic` in
// `#acks` only when needed. The conversation itself is conversing.ts's; all of it stands in Obeya's
// sheet and on the cards.

import { useEffect, useRef, useState } from 'react';
import type { Where } from './api';
import { Conversing, FRESH, type Line, type View } from './conversing';
import { useLatest } from './latest';
import { read, session, write } from './stored';
import { t } from './strings';

/** On in this tab: it goes on after a reload (Obeya started again, say) and on another canvas. */
const ON_KEY = 'obeya-converse';

/** Set once the owner has started conversation mode: the hint under `#mic` goes. */
export const CONVERSE_KNOWN = 'obeya-converse-known';

/** How long the transcript strip stays after Obeya finishes speaking, so the owner can still read it. */
export const STRIP_LINGER_MS = 5500;

/**
 * The page's conversation between the view of the canvas left and that of the next one, which takes
 * it over (each canvas's view mounts anew): it goes on there instead of beginning anew. Nobody takes
 * it within `PARK_MS`, it ends.
 */
let parked: { c: Conversing; timer: ReturnType<typeof setTimeout> } | null = null;
const PARK_MS = 2000;

/** The parked conversation, if it still runs, for the view that takes it over. */
function unpark(): Conversing | null {
  if (!parked) return null;
  clearTimeout(parked.timer);
  const { c } = parked;
  parked = null;
  return c.ended ? null : c;
}

export const wasConversing = () => read(session, ON_KEY) === '1';

/** The live status line shown under `#mic` while conversation mode is active. */
export function converseStatus(view: View): string {
  const { phase, held, question } = view;
  // a voice is being fetched: the conversation's, or that of a language the owner turned to
  return view.installing
    ? t.converse.installing(view.installing)
    : phase === 'loading'
      ? t.converse.loading
      : phase === 'asleep'
      ? t.converse.asleep
      : held
        ? t.converse.held[held]
        : phase === 'hearing'
          ? t.converse.hearing
          : question && phase !== 'speaking'
            ? t.converse.confirm
            : phase === 'thinking'
              ? t.converse.thinking
              : phase === 'speaking'
                ? t.converse.openSpeaking
                : t.converse.open;
}

/** Whether `#target` should highlight as waiting for a yes/no confirmation. */
export const isConfirmStatus = (view: View) =>
  !view.over && !view.held && view.phase !== 'loading' && view.phase !== 'asleep' && view.phase !== 'hearing' && view.phase !== 'speaking' && !!view.question;

/** Whether `#mic` should stay dimmed/neutral in conversation mode (loading, asleep, or paused). */
export const isDimmedConverse = (view: View) => view.phase === 'loading' || view.phase === 'asleep' || !!view.held;

/**
 * Decides whether the compact transcript strip shows `view.lines`: on while an exchange is underway
 * (`thinking`, `speaking`, or `lines` just updated), and for `lingerMs` once the mode returns to
 * `open`, so the owner can still read the last sentence and where the words went. Stays off when
 * idle or when the owner begins speaking again after the linger has passed, until new words arrive.
 */
export function stripLinger(onChange: (shown: boolean) => void, lingerMs = STRIP_LINGER_MS) {
  let shown = false;
  let lastLines: Line[] | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  const set = (next: boolean) => {
    if (shown === next) return;
    shown = next;
    onChange(next);
  };
  return {
    update(view: View | null) {
      if (!view || view.over || view.lines.length === 0) {
        lastLines = view?.lines ?? null;
        clear();
        return set(false);
      }
      const fresh = view.lines !== lastLines;
      lastLines = view.lines;
      if (view.phase === 'thinking' || view.phase === 'speaking') {
        clear();
        return set(true);
      }
      // while the owner speaks: keep showing only if an exchange was already on screen (cut-in or fresh lines)
      if (view.phase === 'hearing') {
        if (fresh) {
          clear();
          return set(true);
        }
        if (shown) clear();
        return;
      }
      // open (or asleep / loading / held): linger for `lingerMs` after fresh lines or an active exchange
      if (fresh || shown) {
        set(true);
        if (fresh) clear();
        if (timer === undefined) {
          timer = setTimeout(() => {
            timer = undefined;
            set(false);
          }, lingerMs);
        }
      }
    },
    reset() {
      lastLines = null;
      clear();
      set(false);
    },
  };
}

/**
 * Manages a live `Conversing` session while `on`, forwarding audio levels to `#mic` without
 * re-rendering. `onOpen`: opens the card the owner asked to see, or with null closes the open one.
 */
export function useConversation({
  on,
  canvas,
  where,
  field,
  dictating,
  onLevel,
  onOpen,
  onCanvas,
  onOff,
}: {
  on: boolean;
  canvas: string;
  where: () => Where;
  /** The draft whose field the owner's words would go out with: what of it goes with them, the answerer decides. */
  field: () => string | null;
  dictating: boolean;
  onLevel: (n: number) => void;
  onOpen: (card: string | null) => void;
  onCanvas: (canvas: string) => void;
  onOff: () => void;
}) {
  const [view, setView] = useState<View>(() => (parked && !parked.c.ended ? parked.c.current : FRESH));
  // counts the owner's "Try again"
  const [take, setTake] = useState(0);
  const whereNow = useLatest(where);
  const fieldNow = useLatest(field);
  const levelNow = useLatest(onLevel);
  const openNow = useLatest(onOpen);
  const canvasNow = useLatest(onCanvas);
  const conversing = useRef<Conversing | null>(null);
  const { over } = view;

  useEffect(() => {
    if (!on) {
      unpark()?.close();
      setView(FRESH);
      levelNow.current(0);
      return;
    }
    const views = { where: () => whereNow.current(), show: setView, level: (n: number) => levelNow.current(n), opens: (card: string | null) => openNow.current(card), field: () => fieldNow.current(), goes: (to: string) => canvasNow.current(to) };
    let c = unpark();
    if (c) {
      c.bind(views);
      c.moveTo(canvas);
    } else {
      setView(FRESH);
      c = new Conversing(canvas, views.where, views.show, views.level, views.opens, views.field, views.goes);
    }
    conversing.current = c;
    return () => {
      conversing.current = null;
      levelNow.current(0);
      // one that is over is not taken along; "Try again" begins anew
      if (c.ended || c.current.over) return c.close();
      parked?.c.close();
      parked = {
        c,
        timer: setTimeout(() => {
          if (parked?.c !== c) return;
          parked = null;
          c.close();
        }, PARK_MS),
      };
    };
  }, [on, canvas, take]);

  // one that ended does not begin again by itself with the next reload
  useEffect(() => {
    if (!on) return;
    write(session, ON_KEY, over ? null : '1');
  }, [on, over]);

  useEffect(() => {
    if (on) conversing.current?.dictate(dictating);
  }, [on, dictating, canvas, take]);

  const off = () => {
    write(session, ON_KEY, null);
    onOff();
  };
  const retry = () => setTake((n) => n + 1);
  const wokeBy = (e: Event) => conversing.current?.wokeBy(e) ?? false;

  return { view: on ? view : null, off, retry, wokeBy };
}

/**
 * Compact strip stacked directly above `#mic` in `#acks`. Hidden when idle; shows only during an
 * active exchange (plus a short linger afterwards), while a yes/no confirmation is open, or on error.
 */
export function ConversationStrip({
  view,
  onSetUp,
  onRetry,
  onOff,
}: {
  view: View | null;
  onSetUp: () => void;
  onRetry: () => void;
  onOff: () => void;
}) {
  const [linesShown, setLinesShown] = useState(false);
  const [linger] = useState(() => stripLinger(setLinesShown));
  const linesRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    linger.update(view);
  }, [view]);
  useEffect(() => () => linger.reset(), []);
  useEffect(() => {
    const el = linesRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [view?.lines]);

  if (!view) return null;
  const { over, question, lines, phase } = view;

  if (over) {
    return (
      <div id="converse-strip" className="cv-strip over" aria-label={t.converse.name}>
        <div role="alert" className="cv-alert">
          {t.converse.over[over.why]}
          {over.detail && ` ${over.detail}`}
        </div>
        <div className="cv-foot">
          {over.why === 'noUv' ? (
            <button
              className="cv-do"
              onClick={() => {
                onOff();
                onSetUp();
              }}
            >
              {t.converse.setUp}
            </button>
          ) : (
            over.why !== 'limit' && (
              <button className="cv-do" onClick={onRetry}>
                {t.converse.again}
              </button>
            )
          )}
          <button onClick={onOff}>{t.converse.close}</button>
        </div>
      </div>
    );
  }

  if (question) {
    return (
      <div id="converse-strip" className="cv-strip confirm" aria-label={t.converse.name} aria-live="polite">
        <p className="cv-question">{question}</p>
      </div>
    );
  }

  if (!linesShown || lines.length === 0) return null;

  return (
    <div id="converse-strip" className="cv-strip" aria-label={t.converse.name} aria-live="polite">
      <div className="cv-lines" ref={linesRef}>
        {lines.map((l) => (
          <div key={`${l.turn}${l.who}`} className={`cv-line ${l.who}`}>
            <div className="cv-who">
              {l.who === 'you' ? t.converse.you : l.at !== undefined && phase === 'speaking' ? t.converse.speaks : t.converse.obeya}
              {l.to !== undefined && (
                <span>
                  {' → '}
                  {l.to === null ? t.converse.toObeya : t.converse.toAgent(l.to)}
                  {l.shots && ` · ${t.voice.with([t.voice.withShots(l.shots)])}`}
                </span>
              )}
              {l.by && (
                <span className={`cv-by${l.by.standsIn ? ' stands-in' : ''}`}>
                  {' · '}
                  {t.converse.by(l.by.model, l.by.via)}
                  {l.by.standsIn && ` (${t.converse.standsIn[l.by.standsIn.why](l.by.standsIn.for, l.by.standsIn.back)})`}
                </span>
              )}
            </div>
            <p>
              {l.text.map((s, i) => (
                <span key={i} className={l.at === i ? 'now' : undefined}>
                  {s}{' '}
                </span>
              ))}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

export function TalkWaves({ size }: { size?: number }) {
  return (
    <svg viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10.5v3" />
    </svg>
  );
}

// The conversation mode's switch beside the microphone, and while it is on the panel in the corner:
// that the microphone is open, and what is being said. The conversation itself is conversing.ts's;
// all of it stands in Obeya's sheet and on the cards.

import { useEffect, useRef, useState } from 'react';
import type { Where } from './api';
import { Conversing, FRESH, type View } from './conversing';
import { useLatest } from './latest';
import { read, session, write } from './stored';
import { t } from './strings';

/** On in this tab: it goes on after a reload (Obeya started again, say) and on another canvas. */
const ON_KEY = 'obeya-converse';

export const wasConversing = () => read(session, ON_KEY) === '1';

/** Beside the microphone while the mode is off. */
export const ConversationSwitch = ({ onTurnOn }: { onTurnOn: () => void }) => (
  <button id="converse-on" title={t.converse.turnOn} onClick={onTurnOn}>
    <TalkWaves />
    <span>{t.converse.name}</span>
  </button>
);

/** The mode turned on. `dictating`: the owner holds Space or the microphone; `onSetUp`: opens the settings of the voice input. */
export function Conversation({ where, dictating, onSetUp, onOff }: { where: () => Where; dictating: boolean; onSetUp: () => void; onOff: () => void }) {
  const [view, setView] = useState<View>(FRESH);
  // counts the owner's "Try again"
  const [take, setTake] = useState(0);
  const whereNow = useLatest(where);
  const conversing = useRef<Conversing | null>(null);
  const dot = useRef<HTMLSpanElement>(null);
  const { over } = view;

  useEffect(() => {
    setView(FRESH);
    const c = new Conversing(
      () => whereNow.current(),
      setView,
      (n) => dot.current?.style.setProperty('--lvl', n.toFixed(2)),
    );
    conversing.current = c;
    return () => {
      conversing.current = null;
      c.close();
    };
  }, [take]);
  // one that ended does not begin again by itself with the next reload
  useEffect(() => void write(session, ON_KEY, over ? null : '1'), [over]);
  useEffect(() => conversing.current?.dictate(dictating), [dictating, take]);
  const off = () => {
    write(session, ON_KEY, null);
    onOff();
  };

  const { phase, held, lines, question } = view;
  const status =
    phase === 'loading'
      ? view.installing
        ? t.converse.installing(view.installing)
        : t.converse.loading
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
  return (
    <section id="converse" className={[phase, ...(question ? ['confirm'] : []), ...(held ? ['held'] : [])].join(' ')} aria-label={t.converse.name}>
      {lines.length > 0 && !over && (
        <div className="cv-lines">
          {lines.map((l) => (
            <div key={`${l.turn}${l.who}`} className={`cv-line ${l.who}`}>
              <div className="cv-who">
                {l.who === 'you' ? t.converse.you : l.at !== undefined && phase === 'speaking' ? t.converse.speaks : t.converse.obeya}
                {l.to !== undefined && <span> → {l.to === null ? t.converse.toObeya : t.converse.toAgent(l.to)}</span>}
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
      )}
      {over ? (
        <div role="alert">
          {t.converse.over[over.why]}
          {over.detail && ` ${over.detail}`}
        </div>
      ) : (
        <div className="cv-mic" role="status">
          <span className="cv-dot" ref={dot} />
          <span>{status}</span>
        </div>
      )}
      <div className="cv-foot">
        {over ? (
          <>
            {over.why === 'noUv' ? (
              <button
                className="cv-do"
                onClick={() => {
                  off();
                  onSetUp();
                }}
              >
                {t.converse.setUp}
              </button>
            ) : (
              over.why !== 'limit' && (
                <button className="cv-do" onClick={() => setTake(take + 1)}>
                  {t.converse.again}
                </button>
              )
            )}
            <button onClick={off}>{t.converse.close}</button>
          </>
        ) : (
          <button className="cv-switch" role="switch" aria-checked="true" title={t.converse.turnOff} onClick={off}>
            {t.converse.name}
            <i />
          </button>
        )}
      </div>
    </section>
  );
}

const TalkWaves = () => (
  <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
    <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10.5v3" />
  </svg>
);

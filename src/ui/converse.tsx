// The conversation mode (prototype): the microphone stays open, Silero's voice activity detection
// cuts what the owner says into utterances right here in the page, and Obeya's answer plays sentence
// by sentence. The owner speaking stops it at once: it goes on after a cough, and is gone after words.
// Dictating (Space, the microphone) stays as it is; meanwhile the conversation does not listen.

import { useEffect, useRef, useState } from 'react';
import { api, type Where } from './api';
import { useLatest } from './latest';
import { wav } from './recorder';
import { local, read, write } from './stored';
import { t } from './strings';

/**
 * The silence after which a sentence counts as over. It costs nothing: the answer is begun after
 * `DRAFT_MS` already, and takes longer than the rest of this pause.
 */
const PAUSE_MS = 700;
/** The silence after which Obeya begins on the answer, in case the sentence is over. */
const DRAFT_MS = 190;
/** How long after the owner's last word Obeya says "Moment.", if nothing was heard of the answer yet. */
const BRIDGE_MS = 2000;
const FRAME_MS = 32;
/** For measuring: `<pause>,<draft>,<bridge>` in milliseconds instead, under this key of localStorage. */
const PAUSES_KEY = 'obeya.converse.pauses';
const BRIDGE_KEY = 'obeya.converse.bridge';

interface Vad {
  start(): Promise<void>;
  destroy(): Promise<void>;
  setOptions(o: Record<string, number>): void;
}
declare global {
  interface Window {
    vad?: { MicVAD: { new: (o: Record<string, unknown>) => Promise<Vad> } };
  }
}

const loaded = new Map<string, Promise<void>>();
/** A script of the voice activity detection, loaded once, only when the mode is first turned on. */
const script = (src: string) => {
  if (!loaded.has(src))
    loaded.set(
      src,
      new Promise((done, fail) => {
        const el = document.createElement('script');
        el.src = src;
        el.onload = () => done();
        el.onerror = () => (loaded.delete(src), fail(new Error(src)));
        document.head.append(el);
      }),
    );
  return loaded.get(src)!;
};

const bytes = (b64: string) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)).buffer;

interface Clip {
  turn: number;
  text: string;
  buffer: AudioBuffer | null;
}

/** Plays clips one after the other; `pause` is immediate, in the middle of a word. */
class Player {
  readonly ctx = new AudioContext();
  private queue: Clip[] = [];
  private now: { clip: Clip; node: AudioBufferSourceNode } | null = null;
  /** What was begun of the answer being given. */
  begun: string[] = [];

  constructor(
    private onClip: (c: Clip, at: number) => void,
    private onIdle: () => void,
  ) {}

  get busy() {
    return !!this.now || this.queue.length > 0;
  }

  add(clip: Clip) {
    this.queue.push(clip);
    this.next();
  }

  private next() {
    if (this.now) return;
    const clip = this.queue.shift();
    if (!clip) return this.onIdle();
    if (!clip.buffer) return void (this.onClip(clip, performance.now()), this.next());
    const node = this.ctx.createBufferSource();
    node.buffer = clip.buffer;
    node.connect(this.ctx.destination);
    node.onended = () => {
      if (this.now?.node !== node) return;
      this.now = null;
      this.next();
    };
    this.now = { clip, node };
    node.start();
    if (clip.turn) this.begun.push(clip.text);
    this.onClip(clip, performance.now() + (this.ctx.outputLatency || this.ctx.baseLatency || 0) * 1000);
  }

  pause() {
    void this.ctx.suspend();
  }
  resume() {
    void this.ctx.resume();
  }

  /** Drops what is left of turns before `turn`. */
  drop(turn: number) {
    this.queue = this.queue.filter((c) => c.turn >= turn);
    if (this.now && this.now.clip.turn < turn) {
      const { node } = this.now;
      this.now = null;
      node.onended = null;
      node.stop();
    }
    this.begun = [];
    void this.ctx.resume();
    if (!this.now && this.queue.length) this.next();
  }

  close() {
    this.queue = [];
    void this.ctx.close().catch(() => {});
  }
}

interface Line {
  who: 'you' | 'obeya';
  turn: number;
  text: string[];
  /** The sentence being spoken. */
  at?: number;
  to?: string;
}

type Phase = 'loading' | 'open' | 'hearing' | 'thinking' | 'speaking';

function useConversation(on: boolean, where: () => Where, held: boolean, bridge: boolean, over: (why?: string) => void) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [lines, setLines] = useState<Line[]>([]);
  const [question, setQuestion] = useState<string | null>(null);
  const [sound, setSound] = useState<number | null>(null);
  const [level, setLevel] = useState(0);
  const heldRef = useLatest(held);
  const bridgeRef = useLatest(bridge);
  const whereRef = useLatest(where);
  const player = useRef<Player | null>(null);

  useEffect(() => {
    if (held) player.current?.pause();
    else player.current?.resume();
  }, [held]);

  useEffect(() => {
    if (!on) return;
    const abort = new AbortController();
    /** What the page tells, one after the other: on a busy machine one request overtakes another. */
    let telling: Promise<unknown> = Promise.resolve();
    const signal = (x: Record<string, unknown>) => void (telling = telling.then(() => api.converseSignal(x)));
    const [pauseMs = PAUSE_MS, draftMs = DRAFT_MS, bridgeMs = BRIDGE_MS] = read(local, PAUSES_KEY)?.split(',').map(Number) ?? [];
    let vad: Vad | null = null;
    let stream: MediaStream | null = null;
    let gone = false;
    /** When the owner stopped speaking, by turn; the newest before its turn is known. */
    const ends = new Map<number, number>();
    let lastEnd = 0;
    let spokeAt = 0;
    let ignoring = false;
    /** The utterance so far, from a third of a second before it began. */
    const frames: Float32Array[] = [];
    let speaks = false;
    let silent = 0;
    let draft = 0;
    let positive = 0.5;
    let bridgeSound: AudioBuffer | null = null;
    const sounded = new Set<number>();
    setPhase('loading');
    setLines([]);
    setQuestion(null);
    setSound(null);

    /** Less of it while Obeya speaks: what is left of its own voice in the microphone is no speech. */
    const sensitivity = (at: number) => {
      positive = at;
      vad?.setOptions({ positiveSpeechThreshold: at, negativeSpeechThreshold: at - 0.15 });
    };
    const p = new Player(
      (clip, at) => {
        if (!clip.turn) return;
        setPhase('speaking');
        sensitivity(0.7);
        const spoken = (ls: Line[]) => ls.map((l) => (l.who === 'obeya' && l.turn === clip.turn ? { ...l, at: l.text.indexOf(clip.text) } : l));
        const end = ends.get(clip.turn);
        if (!sounded.has(clip.turn)) {
          sounded.add(clip.turn);
          // news began by itself: there is nothing it answers
          if (end === undefined) return void setLines(spoken);
          const ms = at - end;
          setSound(ms / 1000);
          signal({ type: 'sounded', turn: clip.turn, ms, ...(bridged.has(clip.turn) ? { bridge: bridged.get(clip.turn) } : {}) });
        }
        setLines(spoken);
      },
      () => {
        setPhase((x) => (x === 'speaking' ? 'open' : x));
        sensitivity(0.5);
        setLines((ls) => ls.map((l) => ({ ...l, at: undefined })));
        signal({ type: 'idle' });
      },
    );
    const bridged = new Map<number, number>();
    let bridging: { turn: number; timer: ReturnType<typeof setTimeout> } | undefined;
    /** Says "Moment." once the answer to `turn` has been a while in coming. */
    const bridgeFor = (turn: number) => {
      const end = lastEnd;
      const timer = setTimeout(
        () => {
          if (gone || !bridgeRef.current || heldRef.current || speaks || p.busy || !bridgeSound) return;
          bridged.set(turn, performance.now() - end);
          p.add({ turn: 0, text: '', buffer: bridgeSound });
        },
        Math.max(0, end + bridgeMs - performance.now()),
      );
      bridging = { turn, timer };
    };
    player.current = p;
    void p.ctx.resume();

    /** The stream's events, in order. */
    let chain: Promise<void> = Promise.resolve();
    async function take(e: Record<string, any>) {
      if (gone) return;
      if (e.type === 'heard' || (e.turn === bridging?.turn && ['nothing', 'audio', 'end'].includes(e.type))) clearTimeout(bridging?.timer);
      if (e.type === 'ready') {
        bridgeSound = await p.ctx.decodeAudioData(bytes(e.bridge));
        await vad?.start();
        setPhase('open');
      } else if (e.type === 'failed') over(e.limit ? t.converse.limit : t.converse.failed);
      else if (e.type === 'limit') over(t.converse.limit);
      else if (e.type === 'nothing') {
        // a cough: what was being said goes on
        p.resume();
        setPhase(p.busy ? 'speaking' : 'open');
        // not meant for Obeya: it does not stay on the screen either
        if (e.turn) setLines((ls) => ls.filter((l) => l.turn !== e.turn));
      } else if (e.type === 'heard') {
        p.drop(e.turn);
        ends.set(e.turn, lastEnd);
        setPhase('thinking');
        setLines((ls) => [...ls.slice(-5), { who: 'you', turn: e.turn, text: [e.text] }]);
        bridgeFor(e.turn);
      } else if (e.type === 'sent') setLines((ls) => ls.map((l) => (l.who === 'you' && l.turn === e.turn ? { ...l, to: e.to === 'agent' ? t.converse.toAgent(e.title) : t.converse.toObeya } : l)));
      else if (e.type === 'confirm') {
        setQuestion(e.question);
      } else if (e.type === 'audio') {
        const buffer = e.wav ? await p.ctx.decodeAudioData(bytes(e.wav)) : null;
        setLines((ls) => {
          const had = ls.find((l) => l.who === 'obeya' && l.turn === e.turn);
          return had ? ls.map((l) => (l === had ? { ...l, text: [...l.text, e.text] } : l)) : [...ls.slice(-5), { who: 'obeya', turn: e.turn, text: [e.text] }];
        });
        p.add({ turn: e.turn, text: e.text, buffer });
      } else if (e.type === 'end') setPhase((x) => (x === 'thinking' && !p.busy ? 'open' : x));
    }

    async function listen() {
      const res = await api.converse(abort.signal);
      const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        let at: number;
        while ((at = buffer.indexOf('\n\n')) >= 0) {
          const e = JSON.parse(buffer.slice(6, at));
          buffer = buffer.slice(at + 2);
          chain = chain.then(() => take(e)).catch(console.error);
        }
      }
      if (!gone) over(t.converse.failed);
    }

    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
      } catch {
        return over(t.converse.noMic);
      }
      if (gone) return stream.getTracks().forEach((tr) => tr.stop());
      await script('/vad/ort.js');
      await script('/vad/vad.js');
      const opened = stream;
      /** Sends what was said so far, `quiet` after its last word, for Obeya to begin on the answer. */
      const begin = (quiet: number) => {
        // once per silence
        silent = Math.round(draftMs / FRAME_MS) + 1;
        lastEnd = performance.now() - quiet;
        const at = performance.now();
        const [id, audio, place] = [++draft, wav(frames, 16000), whereRef.current()];
        const said = { length: lastEnd - spokeAt, cut: p.busy ? p.begun.join(' ') : undefined };
        telling = telling.then(() => api.converseSay(id, audio, place, { ended: quiet + performance.now() - at, ...said })).catch(console.error);
      };
      vad = await window.vad!.MicVAD.new({
        model: 'v6',
        baseAssetPath: '/vad/',
        onnxWASMBasePath: '/vad/',
        startOnLoad: false,
        getStream: async () => opened,
        // the microphone is the mode's, not the detection's
        pauseStream: async () => {},
        resumeStream: async () => opened,
        positiveSpeechThreshold: 0.5,
        negativeSpeechThreshold: 0.35,
        redemptionMs: pauseMs,
        preSpeechPadMs: 300,
        minSpeechMs: 160,
        onFrameProcessed: (probs: { isSpeech: number }, frame: Float32Array) => {
          setLevel(probs.isSpeech);
          frames.push(frame.slice());
          if (!speaks) return void frames.splice(0, frames.length - 10);
          if (probs.isSpeech >= positive) silent = 0;
          else if (probs.isSpeech < positive - 0.15) silent++;
          if (silent !== Math.round(draftMs / FRAME_MS) || ignoring || heldRef.current) return;
          begin(draftMs);
        },
        onSpeechStart: () => {
          speaks = true;
          silent = 0;
          ignoring = heldRef.current;
          if (ignoring) return;
          spokeAt = performance.now();
          // at once, before anybody knows what is being said
          p.pause();
          setPhase('hearing');
          signal({ type: 'speaking' });
        },
        onVADMisfire: () => {
          speaks = false;
          if (ignoring) return;
          p.resume();
          setPhase(p.busy ? 'speaking' : 'open');
          signal({ type: 'quiet' });
        },
        onSpeechEnd: () => {
          speaks = false;
          if (ignoring || heldRef.current) return signal({ type: 'quiet' });
          setPhase('thinking');
          if (silent <= Math.round(draftMs / FRAME_MS)) begin(pauseMs);
          signal({ type: 'done', draft, pause: pauseMs });
        },
      });
      if (gone) return void vad.destroy();
      await listen();
    })().catch((e) => {
      if (gone) return;
      console.error(e);
      over(t.converse.failed);
    });

    return () => {
      gone = true;
      abort.abort();
      p.close();
      player.current = null;
      void vad?.destroy().catch(() => {});
      stream?.getTracks().forEach((tr) => tr.stop());
    };
  }, [on]);

  return { phase, lines, question, sound, level };
}

/** The switch beside the microphone, and while the mode is on, the panel with what is said. */
export function Conversation({ where, held, tell }: { where: () => Where; held: boolean; tell: (text: string) => void }) {
  const [on, setOn] = useState(false);
  const [bridge, setBridge] = useState(() => read(local, BRIDGE_KEY) !== 'off');
  const c = useConversation(on, where, held, bridge, (why) => {
    setOn(false);
    if (why) tell(why);
  });
  if (!on)
    return (
      <button id="converse-on" title={t.converse.turnOn} onClick={() => setOn(true)}>
        <TalkIcon />
        <span>{t.converse.name}</span>
      </button>
    );
  const status = held
    ? t.converse.held
    : c.phase === 'loading'
      ? t.converse.loading
      : c.phase === 'hearing'
        ? t.converse.hearing
        : c.question && c.phase !== 'speaking'
          ? t.converse.confirm
          : c.phase === 'thinking'
            ? t.converse.thinking
            : c.phase === 'speaking'
              ? t.converse.openSpeaking
              : t.converse.open;
  // from the owner's last words on, or the last news
  const from = c.lines.findLastIndex((l) => l.who === 'you');
  const shown = c.lines.slice(Math.max(from, c.lines.length - 3, 0));
  return (
    <section id="converse" className={`${c.phase}${c.question ? ' confirm' : ''}${held ? ' held' : ''}`} aria-label={t.converse.name}>
      {shown.length > 0 && (
        <div className="cv-lines">
          {shown.map((l) => (
            <div key={`${l.turn}${l.who}`} className={`cv-line ${l.who}`}>
              <div className="cv-who">
                {l.who === 'you' ? t.converse.you : l.at !== undefined && c.phase === 'speaking' ? t.converse.speaks : t.converse.obeya}
                {l.to && <span> → {l.to}</span>}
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
      <div className="cv-mic">
        <span className="cv-dot" style={{ ['--lvl' as string]: 1 + c.level * 0.5 }} />
        <span className="cv-status">{status}</span>
      </div>
      <div className="cv-foot">
        <label title={t.converse.bridgeTitle}>
          <input
            type="checkbox"
            checked={bridge}
            onChange={(e) => {
              setBridge(e.target.checked);
              write(local, BRIDGE_KEY, e.target.checked ? null : 'off');
            }}
          />
          {t.converse.bridge}
        </label>
        {c.sound !== null && <span className="cv-sound">{t.converse.after(c.sound.toFixed(1))}</span>}
        <button role="switch" aria-checked="true" title={t.converse.turnOff} onClick={() => setOn(false)}>
          {t.converse.name}
          <i />
        </button>
      </div>
    </section>
  );
}

function TalkIcon() {
  return (
    <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
      <path d="M4 10v4M8 7v10M12 4v16M16 8v8M20 10.5v3" />
    </svg>
  );
}

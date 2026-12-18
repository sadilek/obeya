// A conversation of the conversation mode as the page leads it: the microphone stays open (ear.ts),
// what the owner says goes to the server (src/server/converse.ts), and Obeya's answer plays sentence
// by sentence (player.ts). The owner speaking stops it at once: it goes on after a cough, and is gone
// after words. While the owner dictates or a video plays, the conversation does not listen.

import type { AnsweredBy, ConverseEvent, ConverseSignal, Drafted } from '../core/converse';
import { api, type Where } from './api';
import { type Draft, draftOf, putBack, updateDraft } from './draft';
import { type Reply, replyOn, setReply } from './reply';
import { DRAFT_MS, type Ear, EchoGate, FAST_PAUSE_MS, loudness, openEar, PAUSE_MS, RATE, Utterances } from './ear';
import { Player } from './player';
import { wav } from './recorder';
import { sounding } from './sounding';

/** How long after the owner's last word Obeya says "One moment.", if nothing was heard of the answer yet. */
const BRIDGE_MS = 2000;
/** A stream that broke (Obeya started again) is begun anew, after so long, so many times in a row. */
const AGAIN_MS = 2000;
const AGAIN = 15;
/** What the page tells the server on its own machine takes no longer, or went nowhere. */
const TELL_MS = 20_000;

/** A line of the conversation as the panel shows it. */
export interface Line {
  who: 'you' | 'obeya';
  turn: number;
  text: string[];
  /** The sentence being spoken. */
  at?: number;
  /** Where the words went: a card's agent (by its title), or the Coordinator (null). */
  to?: string | null;
  /** The model that wrote Obeya's answer, where one did. */
  by?: AnsweredBy;
  /** How many screenshots of the field went with the words. */
  shots?: number;
}

/** Why it is over: the server's word for it, or the microphone was not to be had. */
export type Over = { why: (ConverseEvent & { type: 'over' })['why'] | 'noMic'; detail?: string };

export interface View {
  /**
   * `asleep`: the browser lets a page make no sound before its first click; `held`: the owner
   * dictates (`dictating`) or a video plays.
   */
  phase: 'loading' | 'asleep' | 'open' | 'hearing' | 'thinking' | 'speaking';
  held: 'dictating' | 'video' | null;
  /** The voice is being fetched, once: megabytes. */
  installing: number | null;
  lines: Line[];
  /** What Obeya waits for a yes to. */
  question: string | null;
  over: Over | null;
}

/**
 * The screenshots of field `key` (its draft `draft`) that came into it since the server last heard of
 * `told`, while it stayed in view: pasted to be spoken about. Not those of a field just opened, nor
 * those there when the conversation began.
 */
export function pastedInto(told: { key: string | null; draft?: { images: string[] } }, key: string | null, draft: { images: string[] } | undefined): string[] {
  if (!key || key !== told.key || !draft) return [];
  const before = told.draft?.images ?? [];
  return draft.images.filter((id) => !before.includes(id));
}

export const FRESH: View = { phase: 'loading', held: null, installing: null, lines: [], question: null, over: null };

/** The lines kept: from the owner's last words on, or Obeya's last news. */
const shown = (lines: Line[]) => {
  const from = lines.findLastIndex((l) => l.who === 'you');
  return lines.slice(Math.max(from, lines.length - 3, 0));
};

/** The panel's view after an event of the server's. */
export function after(v: View, e: ConverseEvent): View {
  switch (e.type) {
    case 'installing':
      return { ...v, installing: e.mb };
    case 'installed':
      return { ...v, installing: null };
    case 'ready':
      return { ...v, installing: null, phase: 'open' };
    case 'heard':
      return { ...v, phase: 'thinking', lines: shown([...v.lines, { who: 'you', turn: e.turn, text: [e.text] }]) };
    case 'nothing':
      // not meant for Obeya: it does not stay on the screen either
      return e.turn === undefined ? v : { ...v, lines: v.lines.filter((l) => l.turn !== e.turn) };
    case 'sent':
      return { ...v, lines: v.lines.map((l) => (l.who === 'you' && l.turn === e.turn ? { ...l, to: e.title ?? null, ...(e.shots ? { shots: e.shots } : {}) } : l)) };
    case 'confirm':
      return { ...v, question: e.question };
    case 'audio': {
      const had = v.lines.find((l) => l.who === 'obeya' && l.turn === e.turn);
      const by = e.by ? { by: e.by } : {};
      return { ...v, lines: had ? v.lines.map((l) => (l === had ? { ...l, ...by, text: [...l.text, e.text] } : l)) : shown([...v.lines, { who: 'obeya', turn: e.turn, text: [e.text], ...by }]) };
    }
    default:
      return v;
  }
}

export class Conversing {
  private view: View = FRESH;
  private gone = false;
  private abort = new AbortController();
  /** Ends the stream of the conversation that runs, and what is being told in it: something did not arrive, so that the server no longer knows what goes on. */
  private stream = new AbortController();
  private id = '';
  /** What the page tells, one after the other: on a busy machine one request overtakes another. */
  private telling: Promise<unknown> = Promise.resolve();
  private mic?: MediaStream;
  private ear?: Ear;
  private player: Player;
  private utterances = new Utterances();
  private gate = new EchoGate();
  private ready = false;
  /** Whether the owner heard the greeting; `quiet`: the next conversation's greeting stays unsaid, since they did. */
  private greeted = false;
  private quiet = false;
  /** The conversation that runs ends for one on another canvas, not because something broke. */
  private moving = false;
  private dictating = false;
  private video = false;
  private frames = 0;
  private drafts = 0;
  /** When the owner last stopped speaking (at `likely` or `end`), and by turn for the answers not heard yet. */
  private lastEnd = 0;
  private likelyEnd = 0;
  private ends = new Map<number, number>();
  private bridge?: { text: string; buffer: AudioBuffer };
  private bridging?: { turn: number; timer: ReturnType<typeof setTimeout> };
  /** The turn in which "One moment." was said: what of it only bridges the wait goes unsaid. */
  private bridged = 0;
  /** The field's draft as the server last heard of it (`syncField`), and what the last turns took from fields, for what goes back. */
  private fielded: { key: string | null; draft?: Draft; told: string } = { key: null, told: 'null' };
  /** The open card as the server last heard of it (undefined: not yet). */
  private shown: string | null | undefined;
  private took = new Map<number, { key: string; images: string[]; text?: string; reply?: Reply }>();

  constructor(
    /** The canvas it speaks about. */
    private canvas: string,
    private where: () => Where,
    private show: (v: View) => void,
    /** How loud the microphone is, from 0 to 1. */
    private level: (n: number) => void,
    /** Opens the card the owner asked to see (its id); null closes the open one. */
    private opens: (card: string | null) => void = () => {},
    /** The draft whose field the owner's words would go out with by push-to-talk (`fieldOrMic`): the answerer decides what of it goes with them. */
    private field: () => string | null = () => null,
    /** Shows the canvas the owner asked to see (its id). */
    private goes: (canvas: string) => void = () => {},
  ) {
    this.player = new Player(
      (clip, at) => {
        if (clip.turn) {
          this.set({ phase: 'speaking', lines: this.view.lines.map((l) => (l.who === 'obeya' && l.turn === clip.turn ? { ...l, at: l.text.indexOf(clip.text) } : l)) });
          this.endBridge(clip.turn);
          const end = this.ends.get(clip.turn);
          this.ends.delete(clip.turn);
          if (end !== undefined) this.signal({ type: 'sounded', turn: clip.turn, ms: at - end });
        }
      },
      (done) => {
        this.set({ ...(this.view.phase === 'speaking' ? { phase: 'open' as const } : {}), lines: this.view.lines.map(({ at: _, ...l }) => l) });
        this.signal({ type: 'idle', clip: done, heard: this.player.heard() });
        this.leaveWhenQuiet();
      },
    );
    for (const type of ['pointerdown', 'keydown'] as const) window.addEventListener(type, this.wake, { capture: true, signal: this.abort.signal });
    void this.run();
  }

  /** What the page shows of it now. */
  get current(): View {
    return this.view;
  }

  /** Whether it ended (turned off, or over). */
  get ended() {
    return this.gone;
  }

  /** Another view of the page takes it over (the canvas's view mounts anew with each canvas). */
  bind(o: { where: () => Where; show: (v: View) => void; level: (n: number) => void; opens: (card: string | null) => void; field: () => string | null; goes: (canvas: string) => void }) {
    Object.assign(this, o);
    this.show(this.view);
  }

  /**
   * The owner went to `canvas`: the conversation goes on there, with microphone and voice as they
   * are, and says nothing of it. Where the server cannot take it along, it begins anew there, quietly.
   */
  moveTo(canvas: string) {
    if (canvas === this.canvas || this.gone) return;
    this.canvas = canvas;
    if (!this.ready) return this.begin();
    const { id } = this;
    this.tell(id, async (signal) => {
      const { moved } = (await (await api.converseMove(id, signal)).json()) as { moved: boolean };
      if (!moved && id === this.id) this.begin();
    });
  }

  /** Ends the conversation that runs, for one on the canvas now shown: greeted only where the owner was not yet. */
  private begin() {
    // none was begun yet: the first opens on the canvas shown
    if (!this.id) return;
    this.quiet = this.greeted;
    this.moving = true;
    this.stream.abort();
  }

  private set(v: Partial<View>) {
    this.view = { ...this.view, ...v };
    if (!this.gone) this.show(this.view);
  }

  /** The event that woke the page from `asleep`, so a click on `#mic` wakes instead of turning it off. */
  private wokeEvent: Event | null = null;

  /** Whether `e` just woke this conversation from `asleep`. */
  wokeBy(e: Event) {
    return this.wokeEvent === e;
  }

  /** The page may make sound now that the owner clicked. */
  private wake = (e: Event) => {
    void this.ear?.ctx.resume();
    if (!this.held) this.player.resume('held');
    if (this.view.phase === 'asleep') {
      this.wokeEvent = e;
      this.set({ phase: 'open' });
    }
  };

  private get held() {
    return this.dictating || this.video;
  }

  /** The owner dictates, or is done with it. */
  dictate(on: boolean) {
    if (this.dictating === on) return;
    this.hold(() => (this.dictating = on));
  }

  private hold(change: () => void) {
    const before = this.held;
    change();
    this.set({ held: this.dictating ? 'dictating' : this.video ? 'video' : null });
    if (before === this.held) return;
    this.utterances.reset();
    if (this.held) {
      // to the server the owner is busy: no news now
      this.level(0);
      this.player.hush('held');
      this.signal({ type: 'speaking' });
    } else {
      this.player.resume('held');
      this.heardNothing();
    }
  }

  /**
   * Tells the server which card is open and what stands in the field now, where that changed since
   * it last heard: its screenshots are described as soon as they are there, before the owner speaks.
   */
  private syncField() {
    if (!this.ready) return;
    const where = this.where();
    const shown = where && 'card' in where ? where.card : null;
    if (shown !== this.shown) {
      this.shown = shown;
      this.signal({ type: 'shown', card: shown });
    }
    const key = this.field();
    const draft = key ? draftOf(key) : undefined;
    if (key === this.fielded.key && draft === this.fielded.draft) return;
    const pasted = pastedInto(this.fielded, key, draft);
    const field: Drafted | null =
      key && draft && (draft.text.trim() || draft.images.length || draft.reply)
        ? {
            key,
            text: draft.text,
            images: draft.images,
            ...(pasted.length ? { pasted } : {}),
            ...(draft.reply ? { quote: { to: draft.reply.to, by: draft.reply.quote.by, text: draft.reply.quote.text } } : {}),
          }
        : null;
    const told = JSON.stringify(field);
    const changed = told !== this.fielded.told;
    this.fielded = { key, ...(draft ? { draft } : {}), told };
    if (changed) this.signal({ type: 'field', field });
  }

  /** What turn `turn` took from a field leaves it, as push-to-talk takes what it sends. */
  private takeOut(e: ConverseEvent & { type: 'took' }) {
    // the quote that went, not one the owner put in its place since
    const quoted = replyOn(e.key);
    const reply = e.quote !== undefined && quoted && JSON.stringify(quoted.to) === JSON.stringify(e.quote) ? quoted : undefined;
    this.took.set(e.turn, { key: e.key, images: e.images, ...(e.text ? { text: e.text } : {}), ...(reply ? { reply } : {}) });
    for (const old of this.took.keys()) if (this.took.size > 20) this.took.delete(old);
    updateDraft(e.key, (d) => ({
      images: d.images.filter((id) => !e.images.includes(id)),
      // the typed words went: what was typed since stays
      ...(e.text && d.text.trim().startsWith(e.text) ? { text: d.text.trim().slice(e.text.length).trimStart() } : {}),
    }));
    if (reply) setReply(e.key, null);
  }

  /** What turn `turn` took from a field goes back into it, before what was put there since. */
  private putBack(e: ConverseEvent & { type: 'back' }) {
    const took = this.took.get(e.turn);
    if (!took) return;
    this.took.delete(e.turn);
    putBack(took.key, e.text ?? '', took.images, !!e.spoken);
    if (took.reply && !replyOn(took.key)) setReply(took.key, took.reply);
  }

  private signal(s: ConverseSignal) {
    if (!this.ready) return;
    const { id } = this;
    const at = performance.now();
    this.tell(id, (signal) => api.converseSignal(id, s.type === 'idle' ? { ...s, ago: performance.now() - at } : s, signal));
  }

  private tell(id: string, request: (signal: AbortSignal) => Promise<unknown>) {
    const { stream } = this;
    this.telling = this.telling.then(() => (id === this.id ? request(AbortSignal.any([stream.signal, AbortSignal.timeout(TELL_MS)])) : undefined)).catch((e: unknown) => {
      if (this.gone || !this.ready || id !== this.id) return;
      console.error('conversation mode:', e);
      stream.abort();
    });
  }

  /** What was being said goes on. */
  private heardNothing() {
    this.signal({ type: 'quiet' });
    this.player.resume('speech');
    this.set({ phase: this.player.busy ? 'speaking' : 'open' });
  }

  private async run() {
    try {
      this.mic = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 } });
    } catch {
      return this.end({ why: 'noMic' });
    }
    if (this.gone) return this.mic.getTracks().forEach((track) => track.stop());
    try {
      this.ear = await openEar(this.mic, (frame, speech) => this.hear(frame, speech));
      if (this.gone) return this.ear.close();
      let tries = 0;
      while (!this.gone && !this.view.over) {
        const began = performance.now();
        const broke = await this.converse().then(
          () => new Error('the connection ended'),
          (e: unknown) => e,
        );
        if (this.gone || this.view.over) return;
        // what was begun is lost with the server's side of it
        this.ready = false;
        this.utterances.reset();
        this.player.reset();
        this.player.resume('speech');
        this.endBridge();
        this.bridged = 0;
        this.set({ ...FRESH, held: this.view.held });
        if (this.moving) {
          this.moving = false;
          continue;
        }
        // Obeya started again, say: the owner is told that it listens again
        this.quiet = false;
        tries = performance.now() - began > 30_000 ? 1 : tries + 1;
        if (tries > AGAIN) throw broke;
        await new Promise((r) => setTimeout(r, AGAIN_MS));
      }
    } catch (e) {
      console.error('conversation mode:', e);
      this.end({ why: 'failed' });
    }
  }

  /** Follows a conversation until its stream ends. */
  private async converse() {
    this.id = crypto.randomUUID();
    this.stream = new AbortController();
    // a new conversation hears of the field anew
    this.fielded = { key: null, told: 'null' };
    this.shown = undefined;
    this.telling = Promise.resolve();
    const res = await api.converse(this.id, AbortSignal.any([this.abort.signal, this.stream.signal]));
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let text = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      text += value;
      let at: number;
      while ((at = text.indexOf('\n\n')) >= 0) {
        const e = JSON.parse(text.slice('data: '.length, at)) as ConverseEvent;
        text = text.slice(at + 2);
        if (this.gone) return;
        await this.take(e);
      }
    }
  }

  private async take(e: ConverseEvent) {
    if (e.type === 'over') {
      this.ready = false;
      const over = { why: e.why, ...(e.detail ? { detail: e.detail } : {}) };
      // the microphone closes at once
      this.deaf();
      if (e.why === 'elsewhere' || this.held) return this.end(over);
      // what it says last is heard first
      this.view = { ...this.view, over };
      this.player.resume('speech');
      return this.leaveWhenQuiet();
    }
    if (e.type === 'ready') {
      const [greeting, bridge] = await Promise.all([this.player.decode(e.greeting.wav), this.player.decode(e.bridge.wav)]);
      this.bridge = { text: e.bridge.text, buffer: bridge };
      this.ready = true;
      const quiet = this.quiet;
      this.quiet = false;
      this.greeted = true;
      this.set(after(this.view, e));
      this.syncField();
      if (this.held) this.signal({ type: 'speaking' });
      // a page opened anew makes no sound before a click, and then hears nothing either
      if (this.player.ctx.state !== 'running' || this.ear!.ctx.state !== 'running') {
        await Promise.race([Promise.all([this.held ? undefined : this.player.ctx.resume(), this.ear!.ctx.resume()]), new Promise((r) => setTimeout(r, 300))]);
        if (this.ear!.ctx.state !== 'running') this.set({ phase: 'asleep' });
      }
      if (quiet) return;
      return this.player.add({ turn: 0, clip: 0, text: e.greeting.text, buffer: greeting });
    }
    if (e.type === 'open') {
      // the owner sees what their words did: "One moment." would bridge no wait
      this.endBridge();
      return this.opens(e.card);
    }
    if (e.type === 'canvas') {
      this.endBridge();
      // the conversation went there with the words that asked, where it could: the page follows
      if (e.moved) this.canvas = e.canvas;
      return this.goes(e.canvas);
    }
    if (e.type === 'took') return this.takeOut(e);
    if (e.type === 'back') return this.putBack(e);
    if (e.type === 'bridge') {
      this.bridge = undefined;
      const buffer = e.wav ? await this.player.decode(e.wav).catch(() => null) : null;
      if (buffer) this.bridge = { text: e.text ?? '', buffer };
      return;
    }
    if (e.type === 'audio') {
      // a second "One moment" right after the first: it neither sounds nor stands in the panel, but counts as over
      if (e.hold && e.turn === this.bridged) return this.player.add({ turn: e.turn, clip: e.clip, text: e.text, buffer: null });
      const buffer = e.wav ? await this.player.decode(e.wav).catch(() => null) : null;
      this.set(after(this.view, e));
      return this.player.add({ turn: e.turn, clip: e.clip, text: e.text, buffer });
    }
    if (e.type === 'heard') {
      // accepted early on `likely`: close the utterance if the owner stayed quiet, else trim away the accepted prefix and keep listening
      if (e.draft !== undefined && e.draft === this.drafts && this.utterances.on) {
        this.lastEnd = this.likelyEnd;
        if (this.utterances.quiet) this.utterances.reset();
        else {
          this.utterances.trimToResume();
          this.player.hush('speech');
        }
      }
      this.player.drop(e.turn);
      if (!this.utterances.on) this.player.resume('speech');
      this.ends = new Map([[e.turn, this.lastEnd]]);
      this.bridgeFor(e.turn);
    }
    this.set(after(this.view, e));
    if (e.type === 'nothing') {
      if (e.turn !== undefined) this.endBridge(e.turn);
      // the owner may be speaking again
      if (!this.utterances.on) {
        this.player.resume('speech');
        this.set({ phase: this.player.busy ? 'speaking' : 'open' });
      }
    } else if (e.type === 'end') {
      this.endBridge(e.turn);
      if (this.view.phase === 'thinking' && !this.player.busy) this.set({ phase: 'open' });
    }
  }

  /** Says "One moment." once the answer to `turn` has been a while in coming. */
  private bridgeFor(turn: number) {
    this.endBridge();
    const timer = setTimeout(
      () => {
        if (!this.bridge || this.held || this.utterances.on || this.player.busy) return;
        this.player.add({ turn: 0, clip: 0, ...this.bridge });
        this.bridged = turn;
      },
      Math.max(0, this.lastEnd + BRIDGE_MS - performance.now()),
    );
    this.bridging = { turn, timer };
  }

  private endBridge(turn?: number) {
    if (turn === undefined || this.bridging?.turn === turn) clearTimeout(this.bridging?.timer);
  }

  /** A frame of the microphone. */
  private hear(frame: Float32Array, speech: number) {
    if (!this.ready) return;
    const loud = loudness(frame);
    const owner = this.gate.push(loud, this.player.level());
    // looking through the page for a video takes longer than a frame should
    if (++this.frames % 8 === 0) {
      const video = sounding();
      if (video !== this.video) this.hold(() => (this.video = video));
      // something pasted into the field, or another card opened with its own
      this.syncField();
    }
    if (this.held) return;
    this.level(Math.min(1, loud * 12));
    for (const cut of this.utterances.push(frame, speech, { wary: this.gate.sounds, owner })) {
      if (cut.type === 'start') {
        // at once, before anybody knows what is being said
        this.cutInto = { over: this.player.saying(), heard: this.player.heard() };
        this.player.hush('speech');
        this.set({ phase: 'hearing' });
        this.signal({ type: 'speaking' });
      } else if (cut.type === 'misfire') this.heardNothing();
      else if (cut.type === 'pause') this.say(cut.frames, cut.length);
      else if (cut.type === 'likely') {
        this.likelyEnd = performance.now() - FAST_PAUSE_MS;
        this.signal({ type: 'likely', draft: this.drafts });
      } else if (cut.type === 'resume') {
        // owner resumed speaking before `end`: revoke `likely` so the previous draft is not committed early
        this.signal({ type: 'speaking' });
      } else {
        this.lastEnd = performance.now() - PAUSE_MS;
        this.set({ phase: 'thinking' });
        this.signal({ type: 'done', draft: this.drafts });
      }
    }
  }
  /** What Obeya was saying when the owner began to speak. */
  private cutInto = { over: '', heard: 0 };

  /** Sends what was said so far, for Obeya to begin on the answer. */
  private say(frames: Float32Array[], length: number) {
    // the words go with the field as it stands as they were said
    this.syncField();
    const ended = performance.now() - DRAFT_MS;
    const [id, draft, audio, where, { over, heard }] = [this.id, ++this.drafts, wav(frames, RATE), this.where(), this.cutInto];
    this.tell(id, (signal) => api.converseSay(id, draft, audio, where, { ended: performance.now() - ended, length, heard, ...(over ? { over } : {}) }, signal));
  }

  private leaveWhenQuiet() {
    if (this.view.over && !this.player.busy) this.end(this.view.over);
  }

  private end(over: Over) {
    this.set({ over });
    this.close();
  }

  close() {
    if (this.gone) return;
    this.gone = true;
    this.abort.abort();
    this.endBridge();
    this.player.close();
    this.deaf();
  }

  private deaf() {
    this.level(0);
    this.ear?.close();
    this.ear = undefined;
    this.mic?.getTracks().forEach((track) => track.stop());
  }
}

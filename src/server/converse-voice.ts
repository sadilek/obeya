// The voice of the conversation mode: Kokoro on ONNX Runtime, held loaded while a conversation runs
// (`kokoro.py --serve`), one process per language. It is not the voice of the demo settings: that may
// be a cloud service, which costs money, or a model that takes seconds for a sentence.

import { converseServe, converseVoice } from '../../plugin/skills/demo/lib/voices.ts';
import { type Language, quoting, writtenIn } from '../core/locale';
import { which } from './path';
import { Sidecar } from './voice';

/** What speaks in a conversation; tests give their own. */
export interface Speaker {
  /** Loads the voice, which the first time fetches it: `installing` hears about how many megabytes. */
  ready(language: Language, installing?: (mb: number) => void): Promise<void>;
  /** `text` as a WAV (base64). */
  speak(text: string, language: Language): Promise<string>;
  /** No conversation runs any more: the voice is let go after a while. */
  rest(): void;
  stop(): void;
}

/**
 * `text` in the parts the voice of `language` says each by the rules of its own language: what it
 * quotes (a card's title, mostly) may be in the other, and read by the rules of the sentence's it
 * could not be understood (2026-12-18). A passage whose words tell no language (`null`) the voice
 * tells by its dictionary (`kokoro.py`), which also pauses at a quoted passage's edges.
 */
export const spokenParts = (text: string, language: Language) =>
  quoting(text)
    .filter((p) => p.text.trim())
    .map((p) => ({ text: p.text, language: p.quoted ? (writtenIn(p.text) ?? null) : language, ...(p.quoted ? { quoted: true } : {}) }));

/** uv, which fetches the voice and its Python, is not on this machine. */
export class NoUv extends Error {}

/** How long the voice stays loaded after a conversation, in case another follows. */
const REST_MS = 5 * 60_000;

export class KokoroSpeaker implements Speaker {
  private voices = new Map<Language, Sidecar>();
  private installs = new Map<Language, Promise<void>>();
  private resting?: ReturnType<typeof setTimeout>;
  /** A conversation wants it, or did a moment ago. */
  private wanted = false;

  constructor(
    private home: string,
    private o: { threads?: number } = {},
  ) {}

  async ready(language: Language, installing?: (mb: number) => void) {
    clearTimeout(this.resting);
    this.wanted = true;
    const missing = converseVoice(language, this.home).filter((c) => !c.installed());
    if (missing.length) {
      if (!which('uv')) throw new NoUv('uv is missing');
      installing?.(missing.reduce((n, c) => n + c.mb, 0));
      // one at a time, also where the mode is turned off and on again meanwhile
      const running = this.installs.get(language) ?? this.install(language, missing);
      this.installs.set(language, running);
      await running.finally(() => this.installs.delete(language));
    }
    // fetching it took longer than anybody waited
    if (this.wanted) await this.voice(language).ready();
  }

  private async install(language: Language, missing: ReturnType<typeof converseVoice>) {
    for (const c of missing) {
      console.log(`conversation: installing ${c.label} for ${language} (about ${c.mb} MB)`);
      await c.install(() => {});
    }
  }

  private voice(language: Language): Sidecar {
    let voice = this.voices.get(language);
    if (!voice) this.voices.set(language, (voice = new Sidecar('speech', () => converseServe(language, this.home, this.o.threads))));
    return voice;
  }

  async speak(text: string, language: Language): Promise<string> {
    const { wav } = await this.voice(language).request({ parts: spokenParts(text, language) });
    return String(wav);
  }

  rest() {
    clearTimeout(this.resting);
    this.resting = setTimeout(() => this.stop(), REST_MS);
    this.resting.unref?.();
  }

  stop() {
    clearTimeout(this.resting);
    this.wanted = false;
    for (const voice of this.voices.values()) voice.stop();
    this.voices.clear();
  }
}

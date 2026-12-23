// A demo video's player in the look of the walkthroughs' (player.css): under the picture the sentence
// being spoken as a caption, the word being spoken marked (where the cue says its words start, else by estimate), two lines at a time, switched with CC or
// C, and under that the controls, the progress bar in a segment per chapter. The card (src/ui/demo.tsx) and the shared demo pages
// (src/server/demo-page.ts) play their videos in it. A page carries it as its source
// (`(${videoPlayer})(…)`), so the function holds all it needs; what it takes from elsewhere comes in
// `lib`, each piece as self-contained.

import type { captionPages, cueWords, pageOf, spokenWord } from './caption-pages';

/** The player's words, in the interface's or the page's language. */
export interface PlayerWords {
  play: string;
  pause: string;
  previous: string;
  next: string;
  /** CC's label and the hint beside it until C was used. */
  captions: string;
  captionsHint: string;
  /** The hint over the progress bar until ← or → was used. */
  seekHint: string;
  /** The picker of the captions' language, where there are several. */
  language: string;
  mute: string;
  unmute: string;
  fullscreen: string;
  fullscreenOff: string;
}

/** A caption track: its language (empty where not known), its name in the picker, and its WebVTT, as a file's URL or as text. */
export interface PlayerTrack {
  language: string;
  label: string;
  src?: string;
  vtt?: string;
}

export interface PlayerOptions {
  /** The chapters' start times and titles: a segment of the progress bar each. */
  chapters: [number, string][];
  /**
   * The video's caption tracks, the first one the narration's. The player adds them from here; the video has no
   * `<track>` of its own: iOS 27 plays no video that has an English one as it loads
   * (https://bugs.webkit.org/show_bug.cgi?id=329193).
   */
  tracks: readonly PlayerTrack[];
  words: PlayerWords;
  /** A video without sound: its captions are the narration, always on. */
  silent?: boolean;
  /** The languages its captions come in, where the viewer has picked none, for a silent video: the interface's on the card, the browser's on a page. */
  prefer: readonly string[];
  /**
   * It takes its keys itself (a shared page: Space, ← and →, C); on the card Obeya's own handlers route them.
   * `'within'`: only while the focus is in the player, which a click into it puts there (obeya.si, where Space
   * elsewhere scrolls the page).
   */
  keys?: boolean | 'within';
  /** A full screen button among its controls (a shared page). */
  fullscreen?: boolean;
}

export interface PlayerLib {
  captionPages: typeof captionPages;
  pageOf: typeof pageOf;
  cueWords: typeof cueWords;
  spokenWord: typeof spokenWord;
  preferredTrack: (tracks: readonly string[], preferred: readonly string[]) => string | undefined;
  keys: typeof PLAYER_KEYS;
  icons: typeof PLAYER_ICONS;
}

export interface Player {
  /** The end of the controls' row, for buttons of the card's own (zoom, the phone's full screen). */
  slot: HTMLElement;
  destroy: () => void;
}

/** The browser's choice of captions on or off, shared with the walkthroughs' player: set while they are off. */
export const CAPTIONS_OFF = 'obeya.walkthroughCaptionsOff';
/** Set once C switched captions: CC no longer shows the key beside it. */
export const CAPTIONS_KEY_KNOWN = 'obeya.walkthroughCaptionsKeyKnown';
/** Set once ← or → jumped in a demo video: the progress bar no longer shows the keys. */
export const SEEK_KEYS_KNOWN = 'obeya-seek-keys-known';
/** The event every player of the page hears when captions were switched on or off. */
export const CAPTIONS_CHANGED = 'obeya-captions';
/** The keys above, as a player gets them in `lib`. */
export const PLAYER_KEYS = { CAPTIONS_OFF, CAPTIONS_KEY_KNOWN, SEEK_KEYS_KNOWN, CAPTIONS_CHANGED };

/** The icons of the controls (SVG paths in a 24 × 24 box), shared with the walkthroughs' player. */
export const PLAYER_ICONS = {
  previous: 'M6 5h2.4v14H6zM19 5.6v12.8a.8.8 0 0 1-1.2.7L9.6 12.7a.8.8 0 0 1 0-1.4l8.2-6.4a.8.8 0 0 1 1.2.7z',
  next: 'M15.6 5H18v14h-2.4zM5 5.6v12.8a.8.8 0 0 0 1.2.7l8.2-6.4a.8.8 0 0 0 0-1.4L6.2 4.9A.8.8 0 0 0 5 5.6z',
  play: 'M7 4.9v14.2a.9.9 0 0 0 1.4.8l11.2-7.1a.9.9 0 0 0 0-1.6L8.4 4.1A.9.9 0 0 0 7 4.9z',
  pause: 'M6.5 4.5h3.6v15H6.5zM13.9 4.5h3.6v15h-3.6z',
  speaker: 'M3.5 9.2h3.8L12 5.3v13.4l-4.7-3.9H3.5z',
};

/**
 * Builds the caption and the controls into `root` (a `.dp`), after the picture it holds (`video`
 * and what stands over it), and plays `video` with them; `data-captions` on `root` says whether the
 * caption shows. With its own full screen button it marks `root` `.full` while in full screen. A click on the picture plays or pauses it; a click
 * or a drag on the progress bar goes to that place; the arrows beside it go to the chapter before
 * (the start of this one, once it has played a few seconds) and after.
 */
export function videoPlayer(root: HTMLElement, video: HTMLVideoElement, o: PlayerOptions, lib: PlayerLib): Player {
  const { CAPTIONS_OFF, CAPTIONS_KEY_KNOWN, SEEK_KEYS_KNOWN, CAPTIONS_CHANGED } = lib.keys;
  /** The language of captions the viewer picked last. */
  const LANGUAGE = 'obeya.captionsLanguage';
  /** How far ← and → jump, in seconds; how far into a chapter "previous" goes back to its start rather than to the one before. */
  const SEEK_S = 5;
  const RESTART_S = 3;
  /** How often the bar and the caption follow the video while it plays, in ms. */
  const TICK_MS = 100;
  const PATHS = lib.icons;
  const w = o.words;
  const stored = (key: string) => {
    try {
      return localStorage.getItem(key);
    } catch {
      return null;
    }
  };
  const store = (key: string, value: string | null) => {
    try {
      if (value === null) localStorage.removeItem(key);
      else localStorage.setItem(key, value);
    } catch {}
  };
  const listeners: [EventTarget, string, EventListener][] = [];
  const on = <E extends Event>(target: EventTarget, type: string, fn: (e: E) => void) => {
    target.addEventListener(type, fn as EventListener);
    listeners.push([target, type, fn as EventListener]);
  };
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, parent?: HTMLElement) => {
    const e = document.createElement(tag);
    e.className = cls;
    parent?.append(e);
    return e;
  };
  /** A button of the controls; a click with the mouse leaves the focus where it was, so the keys stay with the page. */
  const button = (cls: string, label: string, parent: HTMLElement, act: () => void) => {
    const b = el('button', `btn small ${cls}`.trim(), parent);
    b.type = 'button';
    b.setAttribute('aria-label', label);
    b.title = label;
    on<MouseEvent>(b, 'mousedown', (e) => e.preventDefault());
    on(b, 'click', act);
    return b;
  };
  /** Draws a button's icon, anew only when it changes: it is asked for at every tick. */
  const icon = (b: HTMLElement, filled: string, stroked = '') => {
    if (b.dataset.icon === filled + stroked) return;
    b.dataset.icon = filled + stroked;
    b.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">${filled ? `<path d="${filled}"/>` : ''}${stroked ? `<path class="s" d="${stroked}"/>` : ''}</svg>`;
  };
  const label = (b: HTMLElement, text: string) => {
    if (b.title === text) return;
    b.setAttribute('aria-label', text);
    b.title = text;
  };
  /** Writes a property only where it changes: the player renders ten times a second, and a write that changes nothing can still cost the page a layout. */
  const set = <T extends object, K extends keyof T>(target: T, key: K, value: T[K]) => {
    if (target[key] !== value) target[key] = value;
  };
  /** The hint of a key beside its control, shown on hover until the key was used. */
  const hint = (parent: HTMLElement, text: string, keys: string[]) => {
    const h = el('span', 'zoom-hint', parent);
    h.append(text);
    for (const k of keys) {
      h.append(' ');
      el('kbd', '', h).textContent = k;
    }
    return h;
  };
  const mmss = (s: number) => {
    const t = Math.max(0, Math.floor(s));
    return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
  };

  // the chapters: the first from the start of the video, each to the start of the next, the last to its end
  const starts = (o.chapters.length ? o.chapters.map(([at]) => at) : [0]).map((at, k) => (k === 0 ? 0 : at));
  const duration = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : 0);
  const end = (k: number) => {
    const next = starts[k + 1];
    if (next !== undefined) return next;
    const d = duration();
    // until the video's length is known, the last chapter is taken as long as the others on average
    return d > starts[k]! ? d : starts[k]! + (starts.length > 1 ? starts[k]! / (starts.length - 1) : 1);
  };
  const chapterAt = (t: number) => {
    let c = 0;
    for (const [k, s] of starts.entries()) if (t >= s - 0.05) c = k;
    return c;
  };
  const seek = (t: number) => {
    const d = duration();
    video.currentTime = Math.max(0, d ? Math.min(d, t) : t);
    render();
  };
  const toggle = () => (video.paused || video.ended ? void video.play().catch(() => {}) : video.pause());

  const caption = el('div', 'wt-caption');
  const captionText = el('div', '', caption);
  const controls = el('div', 'wt-controls');
  const several = starts.length > 1;
  const prev = several
    ? button('', w.previous, controls, () => {
        const t = video.currentTime;
        const c = chapterAt(t);
        seek(t - starts[c]! > RESTART_S || c === 0 ? starts[c]! : starts[c - 1]!);
      })
    : null;
  if (prev) icon(prev, PATHS.previous);
  const play = button('wt-play', w.play, controls, toggle);
  const next = several ? button('', w.next, controls, () => seek(starts[Math.min(starts.length - 1, chapterAt(video.currentTime) + 1)]!)) : null;
  if (next) icon(next, PATHS.next);
  // a segment per chapter, as long as the chapter plays
  const bar = el('div', 'wt-segments wt-key', controls);
  const segs = starts.map((_, k) => {
    const s = el('button', 'wt-seg', bar);
    s.type = 'button';
    const title = o.chapters[k]?.[1];
    if (title) label(s, title);
    else s.setAttribute('aria-label', mmss(starts[k]!));
    on<MouseEvent>(s, 'mousedown', (e) => e.preventDefault());
    el('i', 'wt-fill', el('span', '', s));
    return s;
  });
  const seekHint = hint(bar, w.seekHint, ['←', '→']);
  const count = el('span', 'wt-count', controls);
  const mute = o.silent ? null : button('wt-mute', w.mute, controls, () => (video.muted = !video.muted));
  const language = el('select', 'wt-lang', controls);
  language.setAttribute('aria-label', w.language);
  language.title = w.language;
  const cc = button('wt-key wt-cc', w.captions, controls, () => setCaptions(!captionsWanted()));
  const ccHint = hint(cc, w.captionsHint, ['C']);
  cc.append('CC');
  const canFull = !!o.fullscreen && (document.fullscreenEnabled || 'webkitEnterFullscreen' in video);
  const full = canFull
    ? button('wt-full', w.fullscreen, controls, () => {
        if (document.fullscreenElement === root) return void document.exitFullscreen().catch(() => {});
        // an iPhone puts no element into full screen, only a video, in its own player
        if (document.fullscreenEnabled) void root.requestFullscreen().catch(() => {});
        else (video as HTMLVideoElement & { webkitEnterFullscreen: () => void }).webkitEnterFullscreen();
      })
    : null;
  const slot = el('span', 'dp-slot', controls);
  root.append(caption, controls);

  // the bar: a click or a drag goes to the place under the pointer, within its chapter's segment
  const placeAt = (x: number) => {
    let k = 0;
    for (const [i, s] of segs.entries()) if (x >= s.getBoundingClientRect().left) k = i;
    const r = segs[k]!.getBoundingClientRect();
    const share = r.width ? Math.max(0, Math.min(1, (x - r.left) / r.width)) : 0;
    return starts[k]! + share * (end(k) - starts[k]!);
  };
  let dragging = false;
  on<PointerEvent>(bar, 'pointerdown', (e) => {
    if (e.button !== 0) return;
    dragging = true;
    bar.setPointerCapture(e.pointerId);
    seek(placeAt(e.clientX));
  });
  on<PointerEvent>(bar, 'pointermove', (e) => dragging && seek(placeAt(e.clientX)));
  on(bar, 'pointerup', () => (dragging = false));
  on(bar, 'pointercancel', () => (dragging = false));
  // a key's hint stays away once the key was used
  on(bar, 'pointerenter', () => (seekHint.hidden = stored(SEEK_KEYS_KNOWN) === '1'));
  on(cc, 'pointerenter', () => (ccHint.hidden = stored(CAPTIONS_KEY_KNOWN) === '1'));
  on(video, 'click', toggle);

  // the frame a paused video stands at, drawn over it: WebKit (Safari, the Mac app's window) seeks a
  // paused video, but leaves the picture it shows at the frame it paused on until it plays again
  const still = document.createElement('canvas');
  still.className = 'dp-still';
  still.hidden = true;
  video.after(still);
  const drawStill = () => {
    if (!video.paused || video.readyState < 2 || !video.videoWidth) return void (still.hidden = true);
    const scale = Math.min(1, 1920 / video.videoWidth);
    const width = Math.round(video.videoWidth * scale);
    const height = Math.round(video.videoHeight * scale);
    if (still.width !== width || still.height !== height) [still.width, still.height] = [width, height];
    try {
      still.getContext('2d')!.drawImage(video, 0, 0, width, height);
      still.hidden = false;
    } catch {
      still.hidden = true;
    }
  };
  on(video, 'seeked', drawStill);
  // playing again, it goes once the video shows a frame of its own: until then the frozen picture would show
  const unstill = () => (still.hidden = true);
  on(video, 'play', () => {
    if (still.hidden) return;
    if (typeof video.requestVideoFrameCallback === 'function') video.requestVideoFrameCallback(() => !video.paused && unstill());
    else video.addEventListener('timeupdate', unstill, { once: true });
  });
  on(video, 'emptied', unstill);

  // the captions: one track at a time, in the language picked, drawn under the picture rather than over it.
  // A track added by a script cannot be removed again: a player built anew on the same video takes over those there
  let track: TextTrack | null = null;
  const there = [...video.textTracks];
  const tracks = o.tracks.map(({ language, label }) => {
    const i = there.findIndex((t) => t.language === language && t.label === label);
    return i < 0 ? video.addTextTrack('captions', label, language) : there.splice(i, 1)[0]!;
  });
  /** A track without its cues, which a disabled one does not give out. */
  const empty = (t: TextTrack) => {
    t.mode = 'hidden';
    while (t.cues?.length) t.removeCue(t.cues[0]!);
  };
  const seconds = (time: string) => time.split(':').reduce((sum, part) => sum * 60 + Number(part), 0);
  /** The cues of a caption file as the demo skill writes it: blocks with a line of times, the text after it. */
  const fill = (t: TextTrack, vtt: string) => {
    for (const block of vtt.replace(/\r/g, '').split(/\n\s*\n/)) {
      const lines = block.split('\n');
      const at = lines.findIndex((l) => l.includes('-->'));
      if (at < 0) continue;
      const [from, to] = lines[at]!.split('-->').map((s) => seconds(s.trim().split(/\s+/)[0]!));
      t.addCue(new VTTCue(from!, to!, lines.slice(at + 1).join('\n')));
    }
  };
  /** Ends the caption files still loading once the player goes. */
  const loading = new AbortController();
  const loadTracks = () => {
    for (const [i, { src, vtt }] of o.tracks.entries()) {
      const t = tracks[i]!;
      empty(t);
      on(t, 'cuechange', render);
      if (vtt !== undefined) fill(t, vtt);
      else if (src)
        fetch(src, { signal: loading.signal })
          .then((r) => (r.ok ? r.text() : ''))
          .then((text) => loading.signal.aborted || fill(t, text))
          .catch(() => {});
    }
  };
  const pick = () => {
    const langs = tracks.map((t) => t.language);
    const kept = stored(LANGUAGE);
    const want = kept && langs.includes(kept) ? kept : o.silent ? lib.preferredTrack(langs, o.prefer) : langs[0];
    return tracks.find((t) => t.language === want) ?? tracks[0] ?? null;
  };
  const captionsWanted = () => !!o.silent || stored(CAPTIONS_OFF) !== '1';
  const setCaptions = (show: boolean) => {
    store(CAPTIONS_OFF, show ? null : '1');
    dispatchEvent(new Event(CAPTIONS_CHANGED));
  };
  // Only in a browser's own full-screen player (an iPhone's) does the browser draw the captions: the
  // player's are not on screen there. Everywhere else it would draw them over the picture, beside the player's.
  const nativeFull = () => !!(video as HTMLVideoElement & { webkitDisplayingFullscreen?: boolean }).webkitDisplayingFullscreen;
  const setModes = () => {
    const mine: TextTrackMode = nativeFull() && captionsWanted() ? 'showing' : 'hidden';
    for (const x of video.textTracks) {
      const want = x === track ? mine : 'disabled';
      if (x.mode !== want) x.mode = want;
    }
  };
  const useTrack = (t: TextTrack | null) => {
    track = t;
    setModes();
    shownKey = null;
    render();
  };
  // a browser may show a track by itself, over the picture: the player takes that back, except in
  // the browser's full-screen player, where a pick from its own menu stands
  on(video.textTracks, 'change', () => nativeFull() || setModes());
  on(video, 'webkitbeginfullscreen', setModes);
  on(video, 'webkitendfullscreen', setModes);
  const offerTracks = () => {
    language.replaceChildren(
      ...tracks.map((t, k) => {
        const opt = document.createElement('option');
        opt.value = String(k);
        opt.textContent = t.label || t.language || '–';
        return opt;
      }),
    );
    language.hidden = tracks.length < 2;
    useTrack(pick());
    language.value = String(Math.max(0, tracks.indexOf(track!)));
    showCaptions();
  };
  on(language, 'change', () => {
    const t = tracks[Number(language.value)] ?? null;
    if (t?.language) store(LANGUAGE, t.language);
    useTrack(t);
  });
  const showCaptions = () => {
    const show = !!track && captionsWanted();
    caption.hidden = !show;
    cc.hidden = !track || !!o.silent;
    cc.classList.toggle('on', show);
    cc.setAttribute('aria-pressed', String(show));
    root.toggleAttribute('data-captions', show);
    render();
  };
  on(window, CAPTIONS_CHANGED, () => {
    setModes();
    showCaptions();
  });

  // a page of the caption at a time: the words measured in the caption's font, against its width
  const ctx = document.createElement('canvas').getContext('2d');
  let measure: { widthOf: (text: string) => number; line: number } | null = null;
  const fit = () => {
    if (!ctx || caption.hidden) return;
    const css = getComputedStyle(caption);
    ctx.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
    // a little room kept: the browser's line breaks and the canvas's widths differ by a pixel here and there
    measure = { widthOf: (text) => ctx.measureText(text).width, line: (caption.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)) * 0.97 };
    paged = null;
    render();
  };
  const ro = new ResizeObserver(fit);
  ro.observe(caption);
  void document.fonts?.ready.then(fit);
  /** The cue shown: its text as written (`raw`), its words, where each starts where the cue says (else none), and its pages. */
  let paged: { raw: string; words: string[]; times: number[] | null; starts: number[] } | null = null;
  /** What the caption shows: the page's words, the word marked in it (-1: none), whether it points. */
  let shownKey: string | null = null;
  /** The cue being spoken, and how far into it the video is, 0 to 1. */
  const cue = (): { raw: string; share: number } => {
    const cues = track?.activeCues;
    const c = cues?.length ? (cues[cues.length - 1] as VTTCue) : null;
    if (!c) return { raw: '', share: 0 };
    return { raw: c.text ?? '', share: c.endTime > c.startTime ? (video.currentTime - c.startTime) / (c.endTime - c.startTime) : 0 };
  };
  const drawCaption = () => {
    if (caption.hidden) return;
    const { raw, share } = cue();
    if (paged?.raw !== raw) {
      const { words, times } = lib.cueWords(raw);
      paged = { raw, words, times, starts: measure ? lib.captionPages(words, measure.widthOf, measure.line) : [0] };
    }
    // the word being spoken: where the narration was heard saying it, else by its letters' share of the cue
    const word = lib.spokenWord(paged, video.currentTime, share);
    const { words, starts: pages } = paged;
    const page = lib.pageOf(pages, word);
    const from = pages[page]!;
    const shown = words.slice(from, pages[page + 1] ?? words.length);
    // the pointer only where the words shown are those heard: the narration's track of a video with sound
    const pointing = !o.silent && !!track && track === tracks[0] && word >= 0;
    const key = JSON.stringify([shown, pointing ? word - from : -1]);
    if (key === shownKey) return;
    shownKey = key;
    caption.classList.toggle('pointing', pointing);
    captionText.replaceChildren(
      ...shown.map((x, i) => {
        const s = document.createElement('span');
        if (i > 0) s.append(' ');
        const inner = document.createElement('span');
        inner.textContent = x;
        s.append(inner);
        if (pointing && from + i <= word) inner.className = from + i < word ? 'said' : 'now';
        return s;
      }),
    );
  };

  function render() {
    const t = video.currentTime;
    const playing = !video.paused && !video.ended;
    const c = chapterAt(t);
    icon(play, playing ? PATHS.pause : PATHS.play);
    label(play, playing ? w.pause : w.play);
    if (prev) set(prev, 'disabled', t < 0.5);
    if (next) set(next, 'disabled', c >= starts.length - 1);
    for (const [k, s] of segs.entries()) {
      set(s.style, 'flexGrow', String(Math.max(1, end(k) - starts[k]!)));
      const share = k < c ? 1 : k > c ? 0 : Math.min(1, (t - starts[k]!) / Math.max(0.1, end(k) - starts[k]!));
      // scaled rather than sized: the played share moves no layout
      set((s.firstChild!.firstChild as HTMLElement).style, 'transform', `scaleX(${Math.round(share * 1000) / 1000})`);
    }
    set(count, 'textContent', duration() ? `${mmss(t)} / ${mmss(duration())}` : mmss(t));
    if (mute) {
      icon(mute, PATHS.speaker, video.muted ? 'M15.5 9.5l5 5M20.5 9.5l-5 5' : 'M15.2 9.2a4 4 0 0 1 0 5.6M17.8 6.6a7.6 7.6 0 0 1 0 10.8');
      label(mute, video.muted ? w.unmute : w.mute);
    }
    if (full) {
      const isFull = document.fullscreenElement === root;
      icon(full, '', isFull ? 'M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5' : 'M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5');
      label(full, isFull ? w.fullscreenOff : w.fullscreen);
      root.classList.toggle('full', isFull);
    }
    drawCaption();
  }
  // while it plays, the bar and the caption follow it ten times a second: a step of a pixel or two on
  // the bar, a word lasts longer. Not at every frame of the screen: on a page as large as the canvas,
  // a change at every frame costs the browser so much that on a busy machine the video itself stalls
  let ticking: ReturnType<typeof setInterval> | undefined;
  const tick = () => {
    render();
    if (video.paused || video.ended) ticking = void clearInterval(ticking);
  };
  on(video, 'play', () => {
    render();
    ticking ??= setInterval(tick, TICK_MS);
  });
  for (const e of ['pause', 'ended', 'seeked', 'timeupdate', 'loadedmetadata', 'durationchange', 'volumechange']) on(video, e, render);
  on(document, 'fullscreenchange', render);

  // the keys of a shared page, for the player playing, else the one used last, else the first
  type Keyed = { root: HTMLElement; video: HTMLVideoElement; used: number };
  const me: Keyed = { root, video, used: 0 };
  const players = ((window as unknown as { obeyaPlayers?: Keyed[] }).obeyaPlayers ??= []);
  if (o.keys) {
    players.push(me);
    if (o.keys === 'within') root.tabIndex = -1;
    on(root, 'pointerdown', () => {
      me.used = performance.now();
      if (o.keys === 'within') root.focus({ preventScroll: true });
    });
    on<KeyboardEvent>(window, 'keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      if (o.keys === 'within' && !root.contains(document.activeElement)) return;
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable]')) return;
      const live = players.filter((p) => p.root.isConnected);
      const keyed = live.find((p) => !p.video.paused && !p.video.ended) ?? [...live].sort((a, b) => b.used - a.used)[0];
      if (keyed !== me) return;
      if (e.code === 'Space') {
        // a button reached with Tab takes Space itself
        if (e.target instanceof HTMLButtonElement) return;
        e.preventDefault();
        if (!e.repeat) toggle();
      } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        seek(video.currentTime + (e.key === 'ArrowLeft' ? -SEEK_S : SEEK_S));
        store(SEEK_KEYS_KNOWN, '1');
      } else if ((e.key === 'c' || e.key === 'C') && track && !o.silent) {
        e.preventDefault();
        if (e.repeat) return;
        store(CAPTIONS_KEY_KNOWN, '1');
        setCaptions(!captionsWanted());
      }
    });
  }

  loadTracks();
  offerTracks();
  return {
    slot,
    destroy: () => {
      clearInterval(ticking);
      ro.disconnect();
      loading.abort();
      for (const [target, type, fn] of listeners) target.removeEventListener(type, fn);
      for (const t of tracks) {
        empty(t);
        t.mode = 'disabled';
      }
      const i = players.indexOf(me);
      if (i >= 0) players.splice(i, 1);
      caption.remove();
      controls.remove();
      still.remove();
      root.removeAttribute('data-captions');
    },
  };
}

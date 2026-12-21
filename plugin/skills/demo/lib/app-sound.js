// What the page of a demo plays, told to the director (`app-sound.ts`) as it plays it, so that the
// render can put it on the video's sound track: the browser itself is muted (`--mute-audio`). Heard
// are the buffers that Web Audio plays to the speakers and every <audio> and <video> with its sound
// on, in the document or not. What a page plays elsewhere (into a stream, an analyser alone) is not
// heard, nor what it generates (oscillators) or has the browser say (`speechSynthesis`).
//
// Its microphone is a stand-in, a quiet room into which the director plays the owner's lines.
//
// Each stretch in which something sounds is told as it begins (`on`: when, and from which second of
// it) and as it stops early (`off`); one that nothing stops ends with its clip. A context that is
// suspended in the middle of a word and resumed makes two stretches of one clip.
(() => {
  if (window.__sound || !window.AudioContext) return;
  // not crypto.randomUUID: an app under http://name.test is no secure context
  const page = `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;
  const tell = (event) => void window.__heard?.({ page, ...event })?.catch?.(() => {});
  tell({ type: 'page' });
  let count = 0;

  const base64 = (bytes) => {
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(text);
  };

  /** A clip's samples as a WAV: mono, 16 bits. */
  const wavOf = (buffer) => {
    const channels = Array.from({ length: buffer.numberOfChannels }, (_, i) => buffer.getChannelData(i));
    const out = new DataView(new ArrayBuffer(44 + buffer.length * 2));
    const tag = (at, text) => [...text].forEach((c, i) => out.setUint8(at + i, c.charCodeAt(0)));
    tag(0, 'RIFF');
    out.setUint32(4, 36 + buffer.length * 2, true);
    tag(8, 'WAVEfmt ');
    out.setUint32(16, 16, true);
    out.setUint16(20, 1, true);
    out.setUint16(22, 1, true);
    out.setUint32(24, buffer.sampleRate, true);
    out.setUint32(28, buffer.sampleRate * 2, true);
    out.setUint16(32, 2, true);
    out.setUint16(34, 16, true);
    tag(36, 'data');
    out.setUint32(40, buffer.length * 2, true);
    for (let i = 0; i < buffer.length; i++) {
      let x = 0;
      for (const c of channels) x += c[i];
      out.setInt16(44 + i * 2, Math.max(-32768, Math.min(32767, Math.round((x / channels.length) * 32768))), true);
    }
    return new Uint8Array(out.buffer);
  };

  /** What tells a WAV from another: its length and samples from all over it. */
  const keyOf = (wav) => {
    if (wav.length < 44) return undefined;
    const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength);
    let at = 12;
    let size = 0;
    for (; at + 8 <= wav.length; at += 8 + size + (size % 2)) {
      size = view.getUint32(at + 4, true);
      if (view.getUint32(at, false) === 0x64617461) break;
    }
    const samples = Math.floor(Math.min(size, wav.length - at - 8) / 2);
    if (samples <= 0) return undefined;
    return [samples, ...Array.from({ length: 64 }, (_, i) => view.getInt16(at + 8 + Math.floor((samples * i) / 64) * 2, true))].join(' ');
  };
  const texts = new Map();
  /** The key of a clip that the browser decoded: at another sample rate its samples are no longer the WAV's. */
  const decoded = new WeakMap();
  const Context = window.BaseAudioContext;
  const { decodeAudioData } = Context.prototype;
  Context.prototype.decodeAudioData = function (data, ...rest) {
    // before decoding, which takes the bytes away; not an ArrayBuffer: the browser says so itself
    const key = data instanceof ArrayBuffer ? keyOf(new Uint8Array(data)) : undefined;
    const result = decodeAudioData.call(this, data, ...rest);
    result.then((buffer) => decoded.set(buffer, key)).catch(() => {});
    return result;
  };

  // Web Audio: which node leads where, to tell what reaches the speakers
  const Node = window.AudioNode;
  const Source = window.AudioBufferSourceNode;
  const offline = (context) => !!window.OfflineAudioContext && context instanceof OfflineAudioContext;
  const targets = new WeakMap();
  const { connect, disconnect } = Node.prototype;
  Node.prototype.connect = function (target, ...rest) {
    const result = connect.call(this, target, ...rest);
    if (target instanceof Node) targets.set(this, (targets.get(this) ?? new Set()).add(target));
    return result;
  };
  Node.prototype.disconnect = function (...args) {
    disconnect.apply(this, args);
    if (args[0] instanceof Node) targets.get(this)?.delete(args[0]);
    else targets.delete(this);
  };
  const audible = (node, seen = new Set()) => {
    if (node instanceof AudioDestinationNode) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    return [...(targets.get(node) ?? [])].some((next) => audible(next, seen));
  };

  /** The buffers that play now, by the node playing them. */
  const playing = new Map();
  const goOn = (node) => {
    const p = playing.get(node);
    if (!p || p.on || node.context.state !== 'running') return;
    const later = p.from - node.context.currentTime;
    p.on = true;
    tell({ type: 'on', id: p.id, at: Date.now() + Math.max(0, later) * 1000, offset: p.offset + Math.max(0, -later) * p.rate, seconds: p.seconds, rate: p.rate });
  };
  const goOff = (node, in_ = 0) => {
    const p = playing.get(node);
    if (!p?.on) return;
    p.on = false;
    tell({ type: 'off', id: p.id, at: Date.now() + in_ * 1000 });
  };
  const followed = new WeakSet();
  const follow = (context) => {
    if (followed.has(context)) return;
    followed.add(context);
    context.addEventListener('statechange', () => {
      for (const node of playing.keys()) if (node.context === context) context.state === 'running' ? goOn(node) : goOff(node);
    });
  };
  const { start, stop } = Source.prototype;
  Source.prototype.start = function (when = 0, offset = 0, duration = Infinity) {
    const result = start.apply(this, arguments);
    const { buffer, context } = this;
    if (!buffer || offline(context)) return result;
    const p = { id: ++count, from: Math.max(when, context.currentTime), offset, rate: this.playbackRate.value || 1, seconds: Math.min(buffer.duration, offset + duration), on: false };
    playing.set(this, p);
    this.addEventListener('ended', () => playing.delete(this));
    follow(context);
    // once the caller is done: some connect a node only after starting it
    queueMicrotask(() => {
      if (!audible(this)) return void playing.delete(this);
      goOn(this);
      const wav = wavOf(buffer);
      tell({ type: 'clip', id: p.id, wav: base64(wav), text: texts.get(decoded.get(buffer) ?? keyOf(wav)) });
    });
    return result;
  };
  Source.prototype.stop = function (when = 0) {
    const result = stop.apply(this, arguments);
    goOff(this, Math.max(0, when - this.context.currentTime));
    playing.delete(this);
    return result;
  };

  // <audio> and <video>
  const Media = window.HTMLMediaElement;
  const watched = new WeakMap();
  const sync = (el, event) => {
    const w = watched.get(el);
    const sounds = !el.paused && !el.ended && !el.seeking && !el.muted && el.volume > 0 && el.readyState >= 3;
    if (w.id && (!sounds || event === 'ratechange' || event === 'seeked')) {
      tell({ type: 'off', id: w.id, at: Date.now() });
      w.id = 0;
    }
    if (!w.id && sounds) {
      w.id = ++count;
      tell({ type: 'on', id: w.id, at: Date.now(), offset: el.currentTime, seconds: Number.isFinite(el.duration) ? el.duration : null, rate: el.playbackRate });
      const src = el.currentSrc;
      const text = texts.get(src);
      if (/^https?:/.test(src)) return tell({ type: 'clip', id: w.id, url: src, text });
      const { id } = w;
      fetch(src)
        .then((r) => r.arrayBuffer())
        .then(
          (bytes) => tell({ type: 'clip', id, wav: base64(new Uint8Array(bytes)), text }),
          (error) => tell({ type: 'clip', id, failed: `${src.slice(0, 80)}: ${error.message}` }),
        );
    }
  };
  const watch = (el) => {
    if (watched.has(el)) return;
    watched.set(el, { id: 0 });
    for (const type of ['playing', 'timeupdate', 'pause', 'ended', 'waiting', 'seeking', 'seeked', 'emptied', 'ratechange', 'volumechange']) el.addEventListener(type, () => sync(el, type));
  };
  const { play } = Media.prototype;
  Media.prototype.play = function () {
    watch(this);
    return play.call(this);
  };
  // one that plays by itself or by its own controls
  window.addEventListener('play', (e) => e.target instanceof Media && watch(e.target), true);

  // the microphone: a room that is never quite silent
  let mic;
  const handedOut = [];
  const devices = window.MediaDevices?.prototype;
  if (devices) {
    const { getUserMedia } = devices;
    devices.getUserMedia = async function (constraints) {
      if (!constraints?.audio || constraints.video) return getUserMedia.call(this, constraints);
      if (!mic) {
        const context = new AudioContext();
        const out = context.createMediaStreamDestination();
        const room = context.createBuffer(1, context.sampleRate, context.sampleRate);
        const samples = room.getChannelData(0);
        for (let i = 0; i < samples.length; i++) samples[i] = (Math.random() - 0.5) * 0.001;
        const hum = context.createBufferSource();
        hum.buffer = room;
        hum.loop = true;
        connect.call(hum, out);
        start.call(hum);
        mic = { context, out };
      }
      // a clone per request: the page stops the tracks when it lets the microphone go
      const stream = mic.out.stream.clone();
      handedOut.push(...stream.getTracks());
      return stream;
    };
  }

  window.__sound = {
    /** What a clip says, as its caption: named by its WAV (base64) or its address, before it plays. */
    says(clip, text) {
      const key = /^(https?|blob|data):/.test(clip) ? clip : keyOf(Uint8Array.from(atob(clip), (c) => c.charCodeAt(0)));
      if (key) texts.set(key, text);
    },
    /** Plays the owner's line (a WAV, base64) into the microphone, to its end. */
    async speak(wav, line) {
      if (!handedOut.some((track) => track.readyState === 'live')) throw new Error('the app does not listen: it has not opened the microphone, or let it go');
      await mic.context.resume();
      const buffer = await mic.context.decodeAudioData(Uint8Array.from(atob(wav), (c) => c.charCodeAt(0)).buffer);
      const node = new AudioBufferSourceNode(mic.context, { buffer });
      connect.call(node, mic.out);
      tell({ type: 'on', id: ++count, line, at: Date.now(), offset: 0, seconds: buffer.duration, rate: 1 });
      start.call(node);
      await new Promise((done) => node.addEventListener('ended', done));
    },
  };
})();

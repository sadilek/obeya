"""Speech recognition for Obeya, one process that keeps the model loaded. By default Parakeet
Ultra (`--backend parakeet`: Moondream's further training of NVIDIA's Parakeet TDT 0.6B v3 as int8
ONNX, through onnx-asr and ONNX Runtime on the CPU, on every platform; `plugin/lib/parakeet.py`
fetches and loads it); Whisper where `OBEYA_WHISPER_BACKEND` asks for it: mlx-whisper on Apple
Silicon (`--backend mlx`), faster-whisper elsewhere (`--backend faster`: CUDA when there is a GPU,
else int8 on the CPU; a GPU without the CUDA libraries falls back to the CPU).

Reads JSON lines on stdin: {"id": ..., "path": "<audio file>", "prompt": "<vocabulary>", "languages": ["de", "en"]}
(the languages the owner may speak; German when left out). Parakeet hears 25 European languages by
itself and takes no prompt: both are for Whisper. Whisper hears which of the languages is spoken in
the first 30 seconds and transcribes in that one: told a language the owner did not speak, it
translates into it, badly and unsure of its words (German speech, told English: „That is quite a bit
of a bit of a doubt“), and the longer the recording, the likelier one of its parts fails the test below.
faster-whisper decodes the first window from the encoder pass that heard the language (see Faster.languages).
Writes JSON lines on stdout: {"id": ..., "text": "...", "doubtful": bool} or {"id": ..., "error": "..."}.
A job with `"timed": true` (a walkthrough's sentence, heard back for the times of its words) gets
`"timed": [[text, start], ...]` as well: what was heard in pieces, each with the second it starts
at; Parakeet's pieces are parts of words (one that starts a word begins with a space), Whisper's
are words.
The first line is {"ready": true, "current": bool}: `current` is false while v3, which the machine had
before, hears until Ultra is fetched. {"current": true} follows once Ultra hears, {"current": false,
"failed": "<why>"} each time fetching it failed; {"id": ..., "fetch": true} tries again at once.
Ends with its stdin, after the recording it is on; when Obeya is gone by then, quietly.
Audio is decoded by ffmpeg (for every backend: faster-whisper's own decoder, PyAV, broke with
newer PyAV releases), so any format the browser records (webm/opus, mp4, wav) works. The model is
loaded at start, before "ready". Each recording's length and level go to stderr (the server's log), so
a transcript that went wrong can be told from a recording without audible speech. A recording whose
peak stays below QUIET_DBFS, or that holds no audio at all, gives an empty text without recognition.

On a recording without speech, Whisper's no-speech probability stays at 0 with the card titles as
prompt, so it tells nothing; with speech in it, even quiet, noisy or short, Whisper transcribes
correctly and sure of its words. Whisper decodes once, at temperature 0. By default it decodes again at five higher temperatures when
a decode looks failed (a loop, or too unsure of its words); on a recording without speech each of
them looped as well, which took 3 to 6 seconds. "doubtful" is that same test, so the server can try
once more without the card titles instead. Parakeet neither loops nor makes up subtitle phrases on
silence, and gives no such score: its words are never doubtful.
"""

import argparse
import base64
import json
import math
import os
import signal
import subprocess
import sys
import threading
import wave

import numpy as np

SAMPLE_RATE = 16000
MODELS = {"mlx": "mlx-community/whisper-large-v3-turbo", "faster": "large-v3-turbo"}
# Parakeet's threads: on an M4 Pro's CPU an 8 s command took 0.15 s with 2, 0.09 s with 4 and 0.14 s
# with 8 (0.71 s with 12; Parakeet v3, 2026-10-14); Ultra 0.32, 0.18 and 0.20 s, and 0.17 s with 6
# (2026-12-27), too little to take two more cores from the rest
THREADS = 4
# Parakeet attends to the whole recording at once, its memory growing with the length (1.8 GB of
# process for a minute): a longer dictation is heard in parts of at most this long, each cut in the
# quietest moment of its last CUT_WITHIN seconds, between words
LONGEST, CUT_WITHIN = 60.0, 20.0
# below this peak a working microphone delivers nothing, not even room noise (about -40 to -55 dBFS on
# the AT2020USB+), while speech peaks far above it: the recording is not transcribed, it has nothing to hear.
# Not higher: the recordings Whisper failed on in five days of log (presses of a second or two with room
# noise or a breath) peaked at -5 to -45 dBFS, among speech (-8 dBFS at the lowest); the two passes in the
# server already make them "nothing heard" or "not understood".
QUIET_DBFS = -60
# silence at the edges of a conversation utterance (leading BEFORE_MS + trailing DRAFT_MS) is trimmed
# down to this much padding around samples above TRIM_DBFS, so Parakeet encodes less empty audio
TRIM_DBFS = -45
TRIM_PAD = int(0.08 * SAMPLE_RATE)
# Whisper's own thresholds for a failed decode (its defaults for compression_ratio_threshold and logprob_threshold)
LOOPING, UNSURE = 2.4, -1.0


class Parakeet:
    def __init__(self):
        # its loader is shared with the Qwen3 voice; last on the path, so nothing beside it hides a package
        sys.path.append(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "plugin", "lib"))
        # nothing written beside it: the signed Mac app it lies in must not change
        compiled, sys.dont_write_bytecode = sys.dont_write_bytecode, True
        from parakeet import Parakeet as Model

        sys.dont_write_bytecode = compiled

        threads = min(THREADS, os.cpu_count() or THREADS)
        self._model = Model("ultra", threads, self._told)
        self.fetch_now = self._model.fetch_now
        print(f"voice: Parakeet {'Ultra' if self.current else 'v3'} on the CPU, {threads} threads", file=sys.stderr, flush=True)

    @property
    def current(self) -> bool:
        return self._model.current

    @staticmethod
    def _told(current: bool, failed: str | None) -> None:
        try:
            answer({"current": current, **({"failed": failed} if failed else {})})
        except BrokenPipeError:
            pass  # Obeya is gone, and with its stdin the main thread ends as well

    def transcribe(self, audio: np.ndarray, prompt: str | None, language: str = "de", timed: bool = False) -> list[dict]:
        out, offset = [], 0.0
        for part in parts(audio):
            heard = self._model.recognize(part)
            pieces = {"timed": [[token, offset + start] for token, start in zip(heard.tokens or [], heard.timestamps or [])]} if timed else {}
            out.append({"text": heard.text, **pieces})
            offset += len(part) / SAMPLE_RATE
        return out


def parts(audio: np.ndarray) -> list[np.ndarray]:
    """The recording in parts of at most LONGEST seconds, each cut where it is quietest near its end."""
    longest, within, frame = int(LONGEST * SAMPLE_RATE), int(CUT_WITHIN * SAMPLE_RATE), SAMPLE_RATE // 10
    out = []
    while len(audio) > longest:
        tail = audio[longest - within : longest]
        frames = tail[: len(tail) // frame * frame].reshape(-1, frame)
        cut = longest - within + int(np.argmin((frames**2).mean(axis=1))) * frame + frame // 2
        out.append(audio[:cut])
        audio = audio[cut:]
    return [*out, audio]


class Mlx:
    def __init__(self, model: str):
        import mlx_whisper

        self._whisper, self._model = mlx_whisper, model

    def languages(self, audio: np.ndarray) -> dict[str, float]:
        """How likely each language is spoken in the first 30 seconds, as Whisper's transcribe tells it without a language."""
        import mlx.core as mx
        from mlx_whisper.audio import N_FRAMES, N_SAMPLES, log_mel_spectrogram, pad_or_trim
        from mlx_whisper.transcribe import ModelHolder

        model = ModelHolder.get_model(self._model, mx.float16)
        mel = log_mel_spectrogram(audio[:N_SAMPLES], n_mels=model.dims.n_mels, padding=N_SAMPLES)
        _, probs = model.detect_language(pad_or_trim(mel, N_FRAMES, axis=-2).astype(mx.float16))
        return probs

    def transcribe(self, audio: np.ndarray, prompt: str | None, language: str = "de", timed: bool = False) -> list[dict]:
        result = self._whisper.transcribe(
            audio,
            path_or_hf_repo=self._model,
            language=language,
            initial_prompt=prompt,
            condition_on_previous_text=False,
            temperature=0.0,
            word_timestamps=timed,
        )
        segments = result.get("segments", [])
        if timed:
            segments = [{**s, "timed": [[w["word"], w["start"]] for w in s.get("words", [])]} for s in segments]
        return segments or [{"text": result.get("text", "")}]


class Faster:
    def __init__(self, model: str):
        import ctranslate2

        self._name = model
        self._encoded = None
        self._load("cuda" if ctranslate2.get_cuda_device_count() > 0 else "cpu")

    def _load(self, device: str) -> None:
        from faster_whisper import WhisperModel

        self._model = WhisperModel(self._name, device=device, compute_type="float16" if device == "cuda" else "int8")
        self.device = device
        print(f"whisper: faster-whisper {self._name} on the {device.upper()}", file=sys.stderr, flush=True)

    def languages(self, audio: np.ndarray) -> dict[str, float]:
        """How likely each language is spoken in the first 30 seconds. The encoder pass this takes is
        kept for transcribing the same recording, which decodes its first window from it: on a CPU
        that pass is as long as a short command's whole transcription."""
        from faster_whisper.audio import pad_or_trim

        model = self._model
        # the first window as transcribe cuts it from the features (without their last frame)
        features = model.feature_extractor(audio)
        window = pad_or_trim(features[:, : min(model.feature_extractor.nb_max_frames, features.shape[-1] - 1)])
        encoded = model.encode(window)
        self._encoded = (audio, encoded)
        return {token[2:-2]: p for token, p in model.model.detect_language(encoded)[0]}

    def transcribe(self, audio: np.ndarray, prompt: str | None, language: str = "de", timed: bool = False) -> list[dict]:
        encoded = self._encoded[1] if self._encoded and self._encoded[0] is audio else None
        self._encoded = None
        model = self._model
        if encoded is not None:
            # transcribe hands generate_segments no encoder output, so it would encode the first window again
            model.generate_segments = lambda features, tokenizer, options, log_progress, encoder_output=None: type(model).generate_segments(
                model, features, tokenizer, options, log_progress, encoded
            )
        try:
            segments, _ = model.transcribe(
                audio,
                language=language,
                initial_prompt=prompt,
                condition_on_previous_text=False,
                temperature=0.0,
                beam_size=1,
                word_timestamps=timed,
            )
            return [
                {"text": s.text, "avg_logprob": s.avg_logprob, "compression_ratio": s.compression_ratio, **({"timed": [[w.word, w.start] for w in s.words or []]} if timed else {})}
                for s in segments
            ]
        except Exception:
            # a GPU without the CUDA libraries faster-whisper needs: the CPU hears as well, slower
            if self.device != "cuda":
                raise
            self._load("cpu")
            return self.transcribe(audio, prompt, language, timed)
        finally:
            model.__dict__.pop("generate_segments", None)


# the lines about a download come from the thread it runs in
WRITING = threading.Lock()


def answer(reply: dict) -> None:
    """A reply to Obeya on stdout. Obeya gone is a BrokenPipeError, on Windows too, where writing to the closed pipe fails with EINVAL."""
    try:
        with WRITING:
            print(json.dumps(reply), flush=True)
    except BrokenPipeError:
        raise
    except OSError as e:
        raise BrokenPipeError(e.errno, e.strerror) from e


def main() -> None:
    # Ctrl-C in Obeya's terminal is for Obeya, which ends the sidecar itself once it stops
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    args = argparse.ArgumentParser()
    args.add_argument("--backend", choices=["parakeet", *MODELS], default="parakeet")
    backend = args.parse_args().backend
    if backend == "parakeet":
        try:
            ear = Parakeet()
        except Exception as failed:
            # nothing here can hear: Obeya tells the owner why, not only that it ended
            answer({"failed": " ".join(str(failed).split())[:400] or type(failed).__name__})
            raise
    else:
        model = os.environ.get("OBEYA_WHISPER_MODEL", MODELS[backend])
        ear = Mlx(model) if backend == "mlx" else Faster(model)
        # load the model and warm it up on a second of silence, so the first recording is as quick as the rest
        ear.transcribe(np.zeros(SAMPLE_RATE, dtype=np.float32), None)
    answer({"ready": True, "current": ear.current if isinstance(ear, Parakeet) else True})
    for line in sys.stdin:
        if not line.strip():
            continue
        job = json.loads(line)
        if job.get("fetch"):
            if isinstance(ear, Parakeet):
                ear.fetch_now()
            answer({"id": job["id"]})
            continue
        try:
            audio = decode_pcm(job["pcm"]) if "pcm" in job else load_audio(job["path"])
            peak = np.abs(audio).max(initial=0)
            quiet = peak < 10 ** (QUIET_DBFS / 20)
            level = f"voice: {len(audio) / SAMPLE_RATE:.1f} s, peak {dbfs(peak)}, rms {dbfs(np.sqrt(np.mean(audio ** 2)) if len(audio) else 0)}"
            if quiet:
                print(f"{level}; too quiet to transcribe", file=sys.stderr, flush=True)
                answer({"id": job["id"], "text": "", "doubtful": False, **({"timed": []} if job.get("timed") else {})})
                continue
            if job.get("trim") and not job.get("timed"):
                audio = trim_silence(audio)
            if isinstance(ear, Parakeet):
                print(level, file=sys.stderr, flush=True)
                segments = ear.transcribe(audio, None, timed=bool(job.get("timed")))
            else:
                languages = job.get("languages") or ["de"]
                language, sure = spoken(ear, audio, languages)
                print(f"{level}, {language}{f' ({sure:.0%})' if len(languages) > 1 else ''}", file=sys.stderr, flush=True)
                segments = ear.transcribe(audio, job.get("prompt") or None, language, timed=bool(job.get("timed")))
            text = " ".join(s["text"].strip() for s in segments)
            timed = {"timed": [piece for s in segments for piece in s.get("timed", [])]} if job.get("timed") else {}
            answer({"id": job["id"], "text": text.strip(), "doubtful": any(map(doubtful, segments)), **timed})
        except BrokenPipeError:
            raise
        except Exception as e:  # one bad recording must not take the sidecar down
            answer({"id": job["id"], "error": str(e)})


def decode_pcm(b64: str) -> np.ndarray:
    """Base64-encoded 16 kHz mono 16-bit signed LE PCM, without a file or ffmpeg."""
    raw = base64.b64decode(b64)
    if len(raw) < 2:
        return np.zeros(0, dtype=np.float32)
    return np.frombuffer(raw[: len(raw) - (len(raw) % 2)], dtype="<i2").astype(np.float32) / 32768.0


def trim_silence(audio: np.ndarray) -> np.ndarray:
    """Trims leading and trailing silence below TRIM_DBFS, keeping TRIM_PAD on each side."""
    if len(audio) <= 2 * TRIM_PAD:
        return audio
    loud = (np.abs(audio) > 10 ** (TRIM_DBFS / 20)).nonzero()[0]
    if not len(loud):
        return audio
    start = max(0, int(loud[0]) - TRIM_PAD)
    end = min(len(audio), int(loud[-1]) + TRIM_PAD)
    return audio[start:end]


def load_wav(path: str) -> np.ndarray | None:
    """Reads a 16 kHz mono 16-bit PCM WAV directly, skipping the ~30 ms ffmpeg subprocess."""
    try:
        with wave.open(path, "rb") as w:
            if w.getnchannels() != 1 or w.getsampwidth() != 2 or w.getframerate() != SAMPLE_RATE or w.getcomptype() != "NONE":
                return None
            raw = w.readframes(w.getnframes())
        if not raw:
            return np.zeros(0, dtype=np.float32)
        return np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768.0
    except Exception:
        return None


def load_audio(path: str) -> np.ndarray:
    """The recording as 16 kHz mono floats; empty for one without a single audio frame (a microphone that never started)."""
    if path.lower().endswith(".wav"):
        direct = load_wav(path)
        if direct is not None:
            return direct
    try:
        pcm = subprocess.run(
            ["ffmpeg", "-nostdin", "-hide_banner", "-loglevel", "error", "-i", path, "-f", "f32le", "-ac", "1", "-ar", str(SAMPLE_RATE), "-"],
            capture_output=True,
        )
    except FileNotFoundError:
        # the system's own words ("[WinError 2] …") do not say which program is missing
        raise RuntimeError("ffmpeg is not on the PATH, and only 16 kHz mono 16-bit WAV is read without it") from None
    if pcm.returncode != 0 and not pcm.stdout:
        why = pcm.stderr.decode(errors="replace").strip()
        if "End of file" in why or "does not contain any stream" in why:
            return np.zeros(0, dtype=np.float32)
        raise RuntimeError(f"ffmpeg could not read the recording: {why}")
    return np.frombuffer(pcm.stdout, dtype=np.float32)


def spoken(whisper: Mlx | Faster, audio: np.ndarray, languages: list[str]) -> tuple[str, float]:
    """The most likely of the languages, and how likely it is among them."""
    if len(languages) == 1:
        return languages[0], 1.0
    probs = whisper.languages(audio)
    language = max(languages, key=lambda l: probs.get(l, 0.0))
    total = sum(probs.get(l, 0.0) for l in languages)
    return language, probs.get(language, 0.0) / total if total > 0 else 0.0


def doubtful(segment: dict) -> bool:
    """A decode Whisper would have tried again at a higher temperature (NaN: it wrote no words, only a mark)."""
    logprob = segment.get("avg_logprob", 0.0)
    return segment.get("compression_ratio", 0.0) > LOOPING or not math.isfinite(logprob) or logprob < UNSURE


def dbfs(x: float) -> str:
    return f"{20 * np.log10(x):.0f} dBFS" if x > 0 else "silent"


if __name__ == "__main__":
    try:
        main()
    except BrokenPipeError:
        # Obeya went away before it read the answer (stopped or restarted while the sidecar wrote): nobody
        # is left to tell, and Python's flush of stdout at exit would fail on the closed pipe once more
        os.dup2(os.open(os.devnull, os.O_WRONLY), sys.stdout.fileno())

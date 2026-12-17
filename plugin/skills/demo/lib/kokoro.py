"""Narration clips with Kokoro-82M, for English narration: one clip per run, the text on stdin. With
`--serve` it stays loaded and speaks line by line, as Obeya's conversation mode has it (`serve`).

Runs in the environment Obeya installs for the voice (`voices.ts`): ONNX Runtime on the CPU, the
same on every platform, without PyTorch. The model and its voices come from the Hugging Face cache,
where the installation put them.

    python kokoro.py --model <repo> --file onnx/model.onnx --voice af_heart --out x.wav

The text becomes phonemes with misaki, Kokoro's own English frontend (with espeak-ng for words its
dictionary lacks); for a German fine-tune (`--language de`) with espeak-ng, whose phonemes those were
trained on. The model reads at most `MAX_PHONEMES` at a time, so a longer text goes in
sentence by sentence, as many sentences as fit, and the parts are joined as they come: each ends
with the model's own pause.
"""

from __future__ import annotations

import argparse
import base64
import io
import json
import os
import re
import shutil
import signal
import sys
import tempfile
import wave
from pathlib import Path

SAMPLE_RATE = 24000
#: The model's context: 512 tokens, two of them the pads around the phonemes.
MAX_PHONEMES = 510
STYLE_DIM = 256
#: A sentence ends at a full stop, question or exclamation mark, colon or semicolon before a space.
SENTENCE_END = re.compile(r"(?<=[.!?;:])\s+")
#: Quotation marks and the signs of Markdown: not to be heard.
QUOTES = re.compile(r'[„“”"»«*_`]')
#: espeak-ng opens its data by paths of under 160 characters (its `phontab` among them) and takes a
#: longer one for missing: it then looks where it was built and ends the process. Found with a home
#: in a deep temporary directory: a data path of 150 characters worked, one of 156 did not.
ESPEAK_PATH_LIMIT = 150


def espeak_data(data: str) -> str:
    """espeak-ng's data where it can read it: where the package put it, or, under a path too long
    for it, a copy in the system's temporary directory, kept complete.

    Each clip makes the copy good again: macOS deletes files in its temporary directory that were
    not read for three days and leaves their directories, so a copy loses files over time. A file
    that is missing or differs from the package's is copied beside the copy and moved into place,
    so espeak-ng never reads a file half written, and clips that start at once each put the same
    file there."""
    if len(data) <= ESPEAK_PATH_LIMIT:
        return data
    temp = tempfile.gettempdir()
    copy = os.path.join(temp, "obeya-espeak-ng-data")
    for root, _dirs, files in os.walk(data):
        target = os.path.normpath(os.path.join(copy, os.path.relpath(root, data)))
        os.makedirs(target, exist_ok=True)
        for name in files:
            source, placed = os.path.join(root, name), os.path.join(target, name)
            if same_file(source, placed):
                continue
            fd, part = tempfile.mkstemp(prefix="obeya-espeak-", dir=temp)
            os.close(fd)
            try:
                shutil.copy2(source, part)
                os.replace(part, placed)
            except OSError:
                # Windows refuses to replace a file another clip has open: fine once that clip put it there
                if not same_file(source, placed):
                    raise
            finally:
                if os.path.exists(part):
                    os.remove(part)
    return copy


def same_file(source: str, placed: str) -> bool:
    """Whether the copy holds the package's file as it is: same size and time."""
    try:
        a, b = os.stat(source), os.stat(placed)
    except FileNotFoundError:
        return False
    return a.st_size == b.st_size and int(a.st_mtime) == int(b.st_mtime)


def chunks(phonemes: list[str]) -> list[str]:
    """The sentences' phonemes, joined into as few parts within `MAX_PHONEMES` as they fit in;
    a sentence longer than that is cut at its last space before the limit."""
    parts: list[str] = []
    for ps in phonemes:
        while len(ps) > MAX_PHONEMES:
            cut = ps.rfind(" ", 0, MAX_PHONEMES)
            cut = cut if cut > 0 else MAX_PHONEMES
            parts.append(ps[:cut])
            ps = ps[cut:].strip()
        if parts and len(parts[-1]) + 1 + len(ps) <= MAX_PHONEMES:
            parts[-1] = f"{parts[-1]} {ps}"
        elif ps:
            parts.append(ps)
    return parts


class Kokoro:
    """The model and one voice of it, loaded. `language`: `en`, or `de` for a German fine-tune of it."""

    def __init__(self, repo: str, file: str, voice: str, *, revision: str | None = None, language: str = "en",
                 british: bool = False, threads: int = 0, voices: str | None = None,
                 tokenizer: str | None = None) -> None:
        import numpy as np
        import onnxruntime as ort
        import espeakng_loader
        from huggingface_hub import hf_hub_download
        from huggingface_hub.errors import LocalEntryNotFoundError
        from misaki import espeak
        from phonemizer.backend.espeak.wrapper import EspeakWrapper

        # misaki points espeak-ng at the package's data on import; under a long path, at a copy
        EspeakWrapper.set_data_path(espeak_data(espeakng_loader.get_data_path()))

        def cached(name: str, source: str = repo) -> Path:
            try:
                return Path(hf_hub_download(source, name, revision=revision if source == repo else None,
                                            local_files_only=True))
            except LocalEntryNotFoundError:
                sys.exit(f"Kokoro: {name} of {source} is not installed (a voice name Kokoro does not have?)")

        self._np = np
        # a fine-tune keeps Kokoro's phoneme signs and may leave out their table
        vocab = cached("tokenizer.json", tokenizer or repo)
        self._vocab: dict[str, int] = json.loads(vocab.read_text(encoding="utf-8"))["model"]["vocab"]
        if voices:
            # its voices in one NumPy archive, a style per length of input under each voice's name
            with np.load(cached(voices)) as pack:
                self._pack = pack[voice].astype(np.float32).reshape(-1, 1, STYLE_DIM)
        else:
            self._pack = np.fromfile(cached(f"voices/{voice}.bin"), dtype=np.float32).reshape(-1, 1, STYLE_DIM)
        if language == "de":
            g2p = espeak.EspeakG2P(language="de")
            # the model has no sign for espeak-ng's short ü
            self._phonemes = lambda text: g2p(text)[0].replace("ʏ", "y")
        else:
            from misaki import en

            g2p = en.G2P(trf=False, british=british, fallback=espeak.EspeakFallback(british=british))
            self._phonemes = lambda text: g2p(text)[0]
        options = ort.SessionOptions()
        options.log_severity_level = 3
        options.intra_op_num_threads = threads
        # waiting for each other without spinning: as fast, and on a machine busy with agents the slowest
        # sentence took 0.9 s instead of 1.25 s
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self._session = ort.InferenceSession(str(cached(file)), options, providers=["CPUExecutionProvider"])
        # `input_ids` in Kokoro's export, `tokens` in others
        self._input = self._session.get_inputs()[0].name

    def speak(self, text: str):
        """The samples of `text`; none where nothing in it can be said."""
        np = self._np
        sentences = [s for s in SENTENCE_END.split(text) if s.strip()]
        audio = []
        for ps in chunks([self._phonemes(s) for s in sentences]):
            ids = [self._vocab[p] for p in ps if p in self._vocab]
            if not ids:
                continue
            wav = self._session.run(None, {
                self._input: np.array([[0, *ids, 0]], dtype=np.int64),
                # the voice holds a style per length of input
                "style": self._pack[min(len(ids), len(self._pack)) - 1],
                "speed": np.array([1.0], dtype=np.float32),
            })[0]
            audio.append(np.asarray(wav, dtype=np.float32).reshape(-1))
        return np.concatenate(audio) if audio else np.zeros(0, dtype=np.float32)

    def write(self, audio, out) -> None:
        """`audio` as a WAV into `out`, a path or a file."""
        pcm = (self._np.clip(audio, -1, 1) * 32767).astype("<i2")
        with wave.open(out, "wb") as w:
            w.setnchannels(1)
            w.setsampwidth(2)
            w.setframerate(SAMPLE_RATE)
            w.writeframes(pcm.tobytes())


def trimmed(audio):
    """Without the silence at its start, which a listener waits through, and all but a breath of it at the end."""
    loud = (abs(audio) > 0.01).nonzero()[0]
    if not len(loud):
        return audio
    return audio[max(0, loud[0] - int(0.01 * SAMPLE_RATE)) : loud[-1] + int(0.18 * SAMPLE_RATE)]


def serve(voice: Kokoro, language: str) -> None:
    """Speaks line by line for as long as its stdin is open: `{"id", "text"}` in, `{"id", "wav"}`
    (base64) or `{"id", "error"}` out, after a first `{"ready": true}`. English terms in German are
    respelt as for any voice that reads by the rules of its language (`tts.py`)."""
    from tts import lexicon, respelt

    # Obeya ends it through its stdin
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    # what a library prints must not get between the replies
    out, sys.stdout = sys.stdout, sys.stderr
    words = lexicon(language)
    # the first sentence is slow: it goes before anybody waits for one
    voice.speak("Eins, zwei, drei." if language == "de" else "One, two, three.")
    print(json.dumps({"ready": True}), file=out, flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        job = json.loads(line)
        try:
            audio = voice.speak(QUOTES.sub("", respelt(job["text"], words)))
            if not len(audio):
                raise ValueError("nothing to say in this text")
            buffer = io.BytesIO()
            voice.write(trimmed(audio), buffer)
            answer = {"id": job["id"], "wav": base64.b64encode(buffer.getvalue()).decode()}
        except Exception as e:
            answer = {"id": job["id"], "error": f"{type(e).__name__}: {e}"}
        print(json.dumps(answer), file=out, flush=True)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--model", required=True, help="the Hugging Face repository of the ONNX model")
    ap.add_argument("--file", required=True, help="the model's file in that repository")
    ap.add_argument("--revision", help="the repository's revision, where it is pinned")
    ap.add_argument("--voice", required=True)
    ap.add_argument("--voices", help="the voices' NumPy archive in the repository, instead of voices/<voice>.bin")
    ap.add_argument("--tokenizer", help="the repository whose tokenizer.json to read, where the model's has none")
    ap.add_argument("--language", choices=["en", "de"], default="en")
    ap.add_argument("--british", action="store_true", help="British English pronunciation (the b… voices)")
    ap.add_argument("--out", help="the WAV to write what stdin says into")
    ap.add_argument("--serve", action="store_true", help="stay loaded and speak line by line")
    args = ap.parse_args()
    load = lambda threads: Kokoro(args.model, args.file, args.voice, revision=args.revision, language=args.language,
                                  british=args.british, threads=threads, voices=args.voices, tokenizer=args.tokenizer)
    if args.serve:
        # most of the cores, for somebody who waits: with 4 threads a sentence took twice as long as with 8, and 10 helps on 12+ core Macs
        return serve(load(max(2, min(10, (os.cpu_count() or 4) - 2))), args.language)
    if not args.out:
        ap.error("--out or --serve is needed")
    voice = load(0)
    audio = voice.speak(sys.stdin.read().strip())
    if not len(audio):
        sys.exit("Kokoro: nothing to say in this text")
    voice.write(audio, args.out)


if __name__ == "__main__":
    main()

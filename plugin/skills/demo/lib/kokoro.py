"""Narration clips with Kokoro-82M, for English narration: one clip per run, the text on stdin. With
`--serve` it stays loaded and speaks line by line, as Obeya's conversation mode has it (`serve`).

Runs in the environment Obeya installs for the voice (`voices.ts`): ONNX Runtime on the CPU, the
same on every platform, without PyTorch. The model and its voices come from the Hugging Face cache,
where the installation put them.

    python kokoro.py --model <repo> --file onnx/model.onnx --voice af_heart --out x.wav

English text becomes phonemes with misaki, Kokoro's own English frontend (with espeak-ng for words its
dictionary lacks); German text with espeak-ng, whose phonemes the German fine-tune (`--language de`)
was trained on. Both voices share Kokoro's phoneme signs, so either says a passage in the other
language by that language's rules: a German sentence that names a card by its English title says the
title as English, in the German voice, and the other way round. Read by the rules of the sentence's
language, such a title could not be understood (2026-12-18: Parakeet heard „Liebe Mode sei ohne
Moment Anten“ for "Live mode says one moment and then", and „Jessprichmada's“ for „Gesprächsmodus“).
The model reads at most `MAX_PHONEMES` at a time, so a longer text goes in sentence by sentence, as
many sentences as fit, and the parts are joined as they come: each ends with the model's own pause.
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
from typing import Callable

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


#: A space the joined phonemes of a sentence's parts leave before its punctuation.
SPACE_BEFORE_MARK = re.compile(r"\s+(?=[.,!?;:])")
#: Letters only German writes.
GERMAN_LETTERS = re.compile(r"[äöüß]", re.IGNORECASE)


#: German phoneme signs the English voice says badly, each with the nearest of its own: eu, the r and
#: the -er ending. Heard back by Parakeet, twelve German titles in an English sentence kept 63 of their
#: 90 words with these, against 54 without (2026-12-18); the German voice says English phonemes as
#: well as it would mapped ones (93 of 108 words against 90).
GERMAN_IN_ENGLISH = (("ɔø", "Y"), ("ɾ", "ɹ"), ("ɜ", "ɚ"))


def in_voice(phonemes: str, language: str, voice: str) -> str:
    """`phonemes` of `language` as the voice of `voice` says them best."""
    if language == "de" and voice == "en":
        for sign, own in GERMAN_IN_ENGLISH:
            phonemes = phonemes.replace(sign, own)
    return phonemes


#: The signs that set the pauses before a quoted passage and after it, where the sentence's own words
#: run into it: read over, a title ran into its sentence, hard to tell apart (owner, 2026-12-18). A
#: comma pauses about 0.2 s before it; after it a comma alone paused 0.1 s in the German voice, two
#: about 0.2 s (0.45 s in the English voice), without a seam in the sentence's melody. Rejected:
#: each part said on its own with silence between (0.6 to 1 s, and the melody broken at each).
PAUSE_BEFORE_QUOTE, PAUSE_AFTER_QUOTE = ",", ",,"
#: A sign that pauses already.
PAUSES = ",.;:!?…—"


def paused(phonemes: list[str], parts: list[tuple[str, bool]]) -> list[str]:
    """Each part's `phonemes` with a pause where the sentence's own words run into what it quotes or
    back (`parts`: each part's text and whether it is quoted), not where a sign pauses already."""
    out = list(phonemes)
    for i, (ps, (_, quoted)) in enumerate(zip(phonemes, parts)):
        following = parts[i + 1] if i + 1 < len(parts) else None
        if not ps.strip() or following is None or following[1] == quoted:
            continue
        if ps.rstrip()[-1] in PAUSES or not re.match(r"\s*\w", following[0]):
            continue
        out[i] = ps.rstrip() + (PAUSE_AFTER_QUOTE if quoted else PAUSE_BEFORE_QUOTE)
    return out


def guessed(text: str, voice: str, english: Callable[[str], bool]) -> str:
    """The language of a passage whose common words tell none (a card's title, quoted, as „Login
    page“ or „Sprachausgabe“): German with letters only German writes, else that of most of its words
    by whether `english` knows them, else the voice's ("Kokoro voice", "Demo")."""
    words = re.findall(r"[^\W\d_]+", text)
    if GERMAN_LETTERS.search(text):
        return "de"
    known = sum(1 for w in words if english(w))
    if known * 2 == len(words):
        return voice
    return "en" if known * 2 > len(words) else "de"


def pieces(parts: list[tuple[str, str]]) -> list[tuple[str, str]]:
    """`parts` ((text, language) pairs) cut at their sentence ends, as the model wants them."""
    return [(piece, language) for text, language in parts for piece in SENTENCE_END.split(text) if piece.strip()]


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
                 tokenizer: str | None = None, tokenizer_revision: str | None = None) -> None:
        import numpy as np
        import onnxruntime as ort
        import espeakng_loader
        from huggingface_hub import hf_hub_download
        from huggingface_hub.errors import LocalEntryNotFoundError
        from misaki import espeak
        from phonemizer.backend.espeak.wrapper import EspeakWrapper

        # misaki points espeak-ng at the package's data on import; under a long path, at a copy
        EspeakWrapper.set_data_path(espeak_data(espeakng_loader.get_data_path()))

        def cached(name: str, source: str = repo, pinned: str | None = revision) -> Path:
            try:
                return Path(hf_hub_download(source, name, revision=pinned, local_files_only=True))
            except LocalEntryNotFoundError:
                sys.exit(f"Kokoro: {name} of {source} is not installed (a voice name Kokoro does not have?)")

        self._np = np
        # a fine-tune keeps Kokoro's phoneme signs and may leave out their table
        vocab = cached("tokenizer.json", tokenizer, tokenizer_revision) if tokenizer else cached("tokenizer.json")
        self._vocab: dict[str, int] = json.loads(vocab.read_text(encoding="utf-8"))["model"]["vocab"]
        if voices:
            # its voices in one NumPy archive, a style per length of input under each voice's name
            with np.load(cached(voices)) as pack:
                self._pack = pack[voice].astype(np.float32).reshape(-1, 1, STYLE_DIM)
        else:
            self._pack = np.fromfile(cached(f"voices/{voice}.bin"), dtype=np.float32).reshape(-1, 1, STYLE_DIM)
        self.language = language
        german = espeak.EspeakG2P(language="de")
        self._german = german
        self._british = british
        self._english = None
        self._words: dict[str, str] = {}
        options = ort.SessionOptions()
        options.log_severity_level = 3
        options.intra_op_num_threads = threads
        # waiting for each other without spinning: as fast, and on a machine busy with agents the slowest
        # sentence took 0.9 s instead of 1.25 s
        options.add_session_config_entry("session.intra_op.allow_spinning", "0")
        self._session = ort.InferenceSession(str(cached(file)), options, providers=["CPUExecutionProvider"])
        # `input_ids` in Kokoro's export, `tokens` in others
        self._input = self._session.get_inputs()[0].name

    def respell(self, words: dict[str, str]) -> None:
        """English terms in German text said as `words` has them (`tts.py`'s lexicon)."""
        self._words = words

    def english(self):
        """misaki, loaded the first time English is said: in German, that may never be."""
        if self._english is None:
            from misaki import en, espeak

            british = self._british
            self._english = en.G2P(trf=False, british=british, fallback=espeak.EspeakFallback(british=british))
        return self._english

    def knows(self, word: str) -> bool:
        """Whether `word` is in misaki's English dictionary."""
        lexicon = self.english().lexicon
        return any(w in d for w in (word, word.lower()) for d in (lexicon.golds, lexicon.silvers))

    def phonemes(self, text: str, language: str) -> str:
        """`text` in phonemes by the rules of `language`."""
        if language == "en":
            return self.english()(text)[0]
        from tts import respelt

        # the model has no sign for espeak-ng's short ü
        return in_voice(self._german(respelt(text, self._words))[0].replace("ʏ", "y"), language, self.language)

    def speak(self, text: str):
        """The samples of `text` in the voice's language; none where nothing in it can be said."""
        return self.speak_parts([(text, self.language)])

    def speak_parts(self, parts: list[tuple[str, str | None]] | list[tuple[str, str | None, bool]]):
        """The samples of `parts`, (text, language) pairs, each said by the rules of its language (one
        the text's words did not tell, `None`, by `guessed`), with a third, whether the part is quoted,
        for a pause at its edges (`paused`); none where nothing in them can be said."""
        np = self._np
        told = [(p[0], p[1] or guessed(p[0], self.language, self.knows)) for p in parts]
        quoted = [(p[0], bool(p[2]) if len(p) > 2 else False) for p in parts]
        # each part's sentences in phonemes, its last one paused at its edge
        each = [[self.phonemes(QUOTES.sub("", text), language) for text, language in pieces([part])] for part in told]
        ends = paused([ps[-1] if ps else "" for ps in each], quoted)
        audio = []
        said = chunks([p for ps, end in zip(each, ends) for p in ps[:-1] + [end] if ps])
        for ps in (SPACE_BEFORE_MARK.sub("", p) for p in said):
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
    """Speaks line by line for as long as its stdin is open: `{"id", "parts": [{"text", "language"}]}`
    (or `{"id", "text"}` in the voice's language) in, `{"id", "wav"}` (base64) or `{"id", "error"}`
    out, after a first `{"ready": true}`. English terms in German text are respelt as for any voice
    that reads by the rules of its language (`tts.py`)."""
    from tts import lexicon

    # Obeya ends it through its stdin
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    # what a library prints must not get between the replies
    out, sys.stdout = sys.stdout, sys.stderr
    voice.respell(lexicon("de"))
    # the first sentence is slow, and so is loading a language's rules: before anybody waits for them
    voice.speak_parts([("Eins, zwei, drei.", "de"), ("One, two, three.", "en")])
    print(json.dumps({"ready": True}), file=out, flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        job = json.loads(line)
        try:
            parts = [(p["text"], p.get("language"), p.get("quoted", False)) for p in job["parts"]] if "parts" in job else [(job["text"], language)]
            audio = voice.speak_parts(parts)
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
    ap.add_argument("--tokenizer-revision", help="that repository's revision, where it is pinned")
    ap.add_argument("--language", choices=["en", "de"], default="en")
    ap.add_argument("--british", action="store_true", help="British English pronunciation (the b… voices)")
    ap.add_argument("--out", help="the WAV to write what stdin says into")
    ap.add_argument("--serve", action="store_true", help="stay loaded and speak line by line")
    ap.add_argument("--threads", type=int, default=0, help="ONNX Runtime intra-op threads (0: default)")
    args = ap.parse_args()
    load = lambda threads: Kokoro(args.model, args.file, args.voice, revision=args.revision, language=args.language,
                                  british=args.british, threads=threads, voices=args.voices, tokenizer=args.tokenizer,
                                  tokenizer_revision=args.tokenizer_revision)
    if args.serve:
        # most of the cores, for somebody who waits: with 4 threads a sentence took twice as long as with 8, and 10 helps on 12+ core Macs
        return serve(load(args.threads or max(2, min(10, (os.cpu_count() or 4) - 2))), args.language)
    if not args.out:
        ap.error("--out or --serve is needed")
    voice = load(0)
    audio = voice.speak(sys.stdin.read().strip())
    if not len(audio):
        sys.exit("Kokoro: nothing to say in this text")
    voice.write(audio, args.out)


if __name__ == "__main__":
    main()

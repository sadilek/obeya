"""The Parakeet that hears for Obeya: the voice input (`voice/transcribe_sidecar.py`) and the Qwen3
voice, which hears its own sentences back (`plugin/skills/demo/lib/qwen3.py`). Both load the same
files, which `parakeet.json` names; Obeya's server reads there what "Install" has to fetch.

It is Parakeet Ultra: Moondream's further training of NVIDIA's Parakeet TDT 0.6B v3 (both CC-BY-4.0),
as int8 ONNX converted by Olicorne, run by onnx-asr on the CPU. The revision is fixed, since a
conversion changes under the same name, and with it how well it hears: v3's was made anew three times
in one week, once so that processors without VNNI got garbage. A new revision is measured first (word
errors, on processors with and without VNNI), then named in `parakeet.json`.

A machine that heard with v3 before goes on with whatever file of it is in the Hugging Face cache
until Ultra is there: Ultra is fetched beside it, in the background, and takes over between two
recordings. A download that fails is tried again every RETRY_SECONDS, or at once when asked
(`fetch_now`). v3's files stay, as other programs may use them from the same cache.
"""

from __future__ import annotations

import glob
import json
import os
import shutil
import sys
import threading

PINNED = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "parakeet.json"), encoding="utf-8"))
#: What onnx-asr calls this kind of model; Ultra has v3's layout.
KIND = "nemo-parakeet-tdt-0.6b-v3"
RETRY_SECONDS = 15 * 60
SAMPLE_RATE = 16000


def pinned(fetch: bool) -> str | None:
    """The directory with the pinned model's files; None where one is missing and `fetch` is off."""
    from huggingface_hub import hf_hub_download, try_to_load_from_cache

    repo, revision = PINNED["repo"], PINNED["revision"]
    if fetch:
        # one file at a time, the large one last: what is there already is not asked for again
        paths = [hf_hub_download(repo, file, revision=revision) for file in PINNED["files"]]
    else:
        paths = [try_to_load_from_cache(repo, file, revision=revision) for file in PINNED["files"]]
        if not all(isinstance(path, str) for path in paths):
            return None
    # onnx-asr wants all of them in one directory, and the repository keeps the two small ones above
    directory = os.path.dirname(paths[-1])
    for path in paths:
        beside = os.path.join(directory, os.path.basename(path))
        if not os.path.exists(beside):
            part = f"{beside}.{os.getpid()}"
            shutil.copyfile(path, part)
            os.replace(part, beside)
    return directory


def former() -> str | None:
    """The directory with v3's files, of whichever revision the machine has; the newest download of several."""
    from huggingface_hub.constants import HF_HUB_CACHE

    snapshots = glob.glob(os.path.join(glob.escape(HF_HUB_CACHE), f"models--{PINNED['former']['repo'].replace('/', '--')}", "snapshots", "*"))
    whole = [s for s in snapshots if all(os.path.exists(os.path.join(s, file)) for file in PINNED["former"]["files"])]
    return max(whole, key=lambda s: os.path.getmtime(os.path.join(s, PINNED["former"]["files"][-1])), default=None)


class Parakeet:
    """`recognize(audio, rate)` gives onnx-asr's result: `text`, `tokens` and `timestamps`. `current`:
    it hears with the pinned model rather than with v3. `told(current, failed)` is called from
    another thread each time that changes or a download failed, with why."""

    def __init__(self, threads: int, told=lambda current, failed: None):
        import onnxruntime

        self._options = onnxruntime.SessionOptions()
        self._options.intra_op_num_threads = threads
        self._options.inter_op_num_threads = 1
        self._told = told
        self._wake = threading.Event()
        there, before = pinned(fetch=False), former()
        self.current = there is not None or before is None
        if self.current:
            try:
                self._model = self._load(there or pinned(fetch=True))
                return
            except Exception as failed:
                # an onnxruntime of the owner's own too old for it, say
                if not before:
                    raise
                self.current = False
                print(f"voice: Parakeet Ultra did not load, hearing with v3: {why(failed)}", file=sys.stderr, flush=True)
        self._model = self._load(before)
        # not kept alive at the end: the download goes on where it was the next time
        threading.Thread(target=self._upgrade, daemon=True).start()

    def recognize(self, audio, rate: int = SAMPLE_RATE):
        return self._model.recognize(audio, sample_rate=rate)

    def fetch_now(self) -> None:
        """Tries the download again now, where it waits after a failure."""
        self._wake.set()

    def _load(self, directory: str):
        import numpy as np
        import onnx_asr

        model = onnx_asr.load_model(KIND, directory, quantization="int8", sess_options=self._options, providers=["CPUExecutionProvider"]).with_timestamps()
        # warmed up on a second of silence, so the first recording is as quick as the rest
        model.recognize(np.zeros(SAMPLE_RATE, dtype=np.float32), sample_rate=SAMPLE_RATE)
        return model

    def _upgrade(self) -> None:
        print("voice: hearing with Parakeet v3 while Parakeet Ultra is fetched", file=sys.stderr, flush=True)
        while True:
            self._wake.clear()
            try:
                self._model = self._load(pinned(fetch=True))
                break
            except Exception as failed:
                print(f"voice: no Parakeet Ultra yet, still hearing with v3: {why(failed)}", file=sys.stderr, flush=True)
                self._told(False, why(failed))
            self._wake.wait(RETRY_SECONDS)
        self.current = True
        print("voice: hearing with Parakeet Ultra from now on", file=sys.stderr, flush=True)
        self._told(True, None)


def why(failed: Exception) -> str:
    return f"{type(failed).__name__}: {failed}"[:400]

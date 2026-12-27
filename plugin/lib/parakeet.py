"""The two Parakeet models that hear for Obeya, on the CPU through onnx-asr, as int8 ONNX. Which files
they are stands in `parakeet.json`, where Obeya's server reads what "Install" has to fetch.

`ultra` hears the owner (`voice/transcribe_sidecar.py`): Parakeet Ultra, Moondream's further training
of NVIDIA's Parakeet TDT 0.6B v3, converted by Olicorne. `v3` hears the Qwen3 voice's own sentences
back (`plugin/skills/demo/lib/qwen3.py`): NVIDIA's model itself, converted by istupakov. Ultra leaves
stumbles out of what it writes, which is welcome in a dictation, but finding them is what the voice is
heard back for: of 15 stumbles v3 found in 91 takes, Ultra wrote 7 as if nothing had been. Both models
are CC-BY-4.0.

Each is fixed to a revision, since a conversion changes under the same name, and with it how well it
hears: v3's was made anew several times in two weeks, and the one of 2026-12-17 gives garbage on
processors without VNNI. A new revision is measured first (word errors and time, on processors with
and without VNNI), then named in `parakeet.json`.

Until the model asked for is there, whatever v3 the Hugging Face cache holds hears in its place: the
model is fetched beside it, in the background, and takes over between two recordings. A download that
fails is tried again every RETRY_SECONDS, or at once when asked (`fetch_now`). Files no longer used
stay, as other programs may use them from the same cache.
"""

from __future__ import annotations

import glob
import json
import os
import shutil
import sys
import threading

MODELS = json.load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "parakeet.json"), encoding="utf-8"))
#: What onnx-asr calls this kind of model; Ultra has v3's layout.
KIND = "nemo-parakeet-tdt-0.6b-v3"
RETRY_SECONDS = 15 * 60
SAMPLE_RATE = 16000


def pinned(model: dict, fetch: bool) -> str | None:
    """The directory with the files of a model of `parakeet.json`; None where one is missing and `fetch` is off."""
    from huggingface_hub import hf_hub_download, try_to_load_from_cache

    repo, revision = model["repo"], model["revision"]
    if fetch:
        # one file at a time, the large one last: what is there already is not asked for again
        paths = [hf_hub_download(repo, file, revision=revision) for file in model["files"]]
    else:
        paths = [try_to_load_from_cache(repo, file, revision=revision) for file in model["files"]]
        if not all(isinstance(path, str) for path in paths):
            return None
    # onnx-asr wants all of them in one directory, and the repository of Ultra keeps the two small ones above
    directory = os.path.dirname(paths[-1])
    for path in paths:
        beside = os.path.join(directory, os.path.basename(path))
        if not os.path.exists(beside):
            part = f"{beside}.{os.getpid()}"
            shutil.copyfile(path, part)
            os.replace(part, beside)
    return directory


def any_v3() -> str | None:
    """The directory with v3's files in the cache: the revision fixed here, else the newest download."""
    from huggingface_hub.constants import HF_HUB_CACHE

    v3 = MODELS["v3"]
    snapshots = glob.glob(os.path.join(glob.escape(HF_HUB_CACHE), f"models--{v3['repo'].replace('/', '--')}", "snapshots", "*"))
    whole = [s for s in snapshots if all(os.path.exists(os.path.join(s, file)) for file in v3["files"])]
    return max(whole, key=lambda s: (os.path.basename(s) == v3["revision"], os.path.getmtime(os.path.join(s, v3["files"][-1]))), default=None)


class Parakeet:
    """`recognize(audio, rate)` gives onnx-asr's result: `text`, `tokens` and `timestamps`. `current`:
    it hears with the model asked for rather than with the v3 that was there. `told(current, failed)` is called from
    another thread each time that changes or a download failed, with why."""

    def __init__(self, model: str, threads: int, told=lambda current, failed: None):
        import onnxruntime

        self._options = onnxruntime.SessionOptions()
        self._options.intra_op_num_threads = threads
        self._options.inter_op_num_threads = 1
        self._wanted = MODELS[model]
        self._told = told
        self._wake = threading.Event()
        there, before = pinned(self._wanted, fetch=False), any_v3()
        self.current = there is not None or before is None
        if self.current:
            try:
                self._model = self._load(there or pinned(self._wanted, fetch=True))
                return
            except Exception as failed:
                # an onnxruntime of the owner's own too old for it, say
                if not before or before == there:
                    raise
                self.current = False
                print(f"voice: {self._wanted['name']} did not load, hearing with the v3 that is there: {why(failed)}", file=sys.stderr, flush=True)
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
        print(f"voice: hearing with the Parakeet v3 that is there while {self._wanted['name']} is fetched", file=sys.stderr, flush=True)
        while True:
            self._wake.clear()
            try:
                self._model = self._load(pinned(self._wanted, fetch=True))
                break
            except Exception as failed:
                print(f"voice: no {self._wanted['name']} yet, still hearing with the v3 that was there: {why(failed)}", file=sys.stderr, flush=True)
                self._told(False, why(failed))
            self._wake.wait(RETRY_SECONDS)
        self.current = True
        print(f"voice: hearing with {self._wanted['name']} from now on", file=sys.stderr, flush=True)
        self._told(True, None)


def why(failed: Exception) -> str:
    return f"{type(failed).__name__}: {failed}"[:400]

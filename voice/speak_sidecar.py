"""Speech for the conversation mode (prototype), one process that keeps the German voice loaded.

Reads JSON lines on stdin: {"id": ..., "text": "..."}; writes {"id": ..., "wav": "<base64 WAV>",
"seconds": <length>, "took": <seconds to synthesise>} or {"id": ..., "error": "..."} on stdout, after
a first {"ready": true, "voice": "..."}. Ends with its stdin.

`--voice kokoro` is Thorsten-Voice/Kokoro (Apache 2.0) on PyTorch's CPU backend. Its weights are named as newer
PyTorch versions name a weight norm (`parametrizations.weight.original0`), which the kokoro package
skips without an error and then speaks noise: they are renamed here, and a key left over stops the
start. `--voice piper --onnx <file>` is the fallback, in Piper's own environment.
"""

import argparse
import base64
import io
import json
import re
import signal
import sys
import time
import wave

import numpy as np


class Kokoro:
    REPO = "Thorsten-Voice/Kokoro"
    rate = 24000

    def __init__(self):
        import torch
        import kokoro.pipeline as kp
        from huggingface_hub import hf_hub_download
        from kokoro import KModel, KPipeline

        def fetch(name):
            try:
                return hf_hub_download(self.REPO, name, local_files_only=True)
            except Exception:
                return hf_hub_download(self.REPO, name)

        torch.set_num_threads(4)
        kp.LANG_CODES["d"] = "de"
        model = self._bare(KModel, fetch("config.json"))
        rename = lambda k: (k[7:] if k.startswith("module.") else k).replace("parametrizations.weight.original0", "weight_g").replace("parametrizations.weight.original1", "weight_v")
        for part, weights in torch.load(fetch("model.pth"), map_location="cpu", weights_only=True).items():
            r = getattr(model, part).load_state_dict({rename(k): v for k, v in weights.items()}, strict=False)
            # not weights of the model: position ids, and the instance norms' own scale and shift, which
            # kokoro only has for an ONNX export and leaves at one and zero
            left = [k for k in [*r.missing_keys, *r.unexpected_keys] if not re.search(r"position_ids$|norm\d\.norm\.(weight|bias)$|\.norm\.(weight|bias)$", k)]
            if left:
                raise RuntimeError(f"{part}: {len(left)} weights do not fit, {left[:2]}")
        self._pipe = KPipeline(lang_code="d", repo_id="hexgrad/Kokoro-82M", model=model.eval())
        g2p = self._pipe.g2p
        # the model has no sign for espeak-ng's short ü
        self._pipe.g2p = lambda text: (lambda r: (r[0].replace("ʏ", "y"), r[1]))(g2p(text))
        self._voice = torch.load(fetch("voices/thorsten.pt"), weights_only=True)

    @staticmethod
    def _bare(KModel, config):
        """The model without the official weights, which its constructor would load (and download) first."""
        import torch

        real = torch.load
        torch.load = lambda *a, **k: {}
        try:
            return KModel(repo_id="hexgrad/Kokoro-82M", config=config, model=config)
        finally:
            torch.load = real

    def speak(self, text):
        import torch

        with torch.no_grad():
            parts = [r.audio.cpu().numpy() for r in self._pipe(text, voice=self._voice)]
        return np.concatenate(parts)


class Piper:
    def __init__(self, onnx):
        from piper import PiperVoice

        self._voice = PiperVoice.load(onnx)
        self.rate = self._voice.config.sample_rate

    def speak(self, text):
        return np.concatenate([np.frombuffer(c.audio_int16_bytes, dtype="<i2").astype("float32") / 32768 for c in self._voice.synthesize(text)])


def trimmed(audio, rate):
    """Without the silence at the start (it would count as latency) and all but a breath of it at the end."""
    loud = np.flatnonzero(np.abs(audio) > 0.01)
    if not len(loud):
        return audio
    return audio[max(0, loud[0] - int(0.01 * rate)) : min(len(audio), loud[-1] + int(0.18 * rate))]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--voice", choices=["kokoro", "piper"], required=True)
    ap.add_argument("--onnx")
    args = ap.parse_args()
    # Obeya ends it through its stdin
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    out, sys.stdout = sys.stdout, sys.stderr
    voice = Kokoro() if args.voice == "kokoro" else Piper(args.onnx)
    # the first sentence is slow: it goes before the conversation
    voice.speak("Ich höre zu.")
    print(json.dumps({"ready": True, "voice": args.voice}), file=out, flush=True)
    for line in sys.stdin:
        if not line.strip():
            continue
        job = json.loads(line)
        try:
            t = time.time()
            audio = trimmed(voice.speak(job["text"]), voice.rate)
            buf = io.BytesIO()
            with wave.open(buf, "wb") as w:
                w.setnchannels(1)
                w.setsampwidth(2)
                w.setframerate(voice.rate)
                w.writeframes((np.clip(audio, -1, 1) * 32767).astype("<i2").tobytes())
            answer = {"id": job["id"], "wav": base64.b64encode(buf.getvalue()).decode(), "seconds": len(audio) / voice.rate, "took": time.time() - t}
        except Exception as e:
            answer = {"id": job["id"], "error": f"{type(e).__name__}: {e}"}
        print(json.dumps(answer), file=out, flush=True)


if __name__ == "__main__":
    main()

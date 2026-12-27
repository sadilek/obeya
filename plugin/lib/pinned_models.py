"""The models Obeya fixes to one revision (`pinned_models.json`), fetched into the Hugging Face cache:
from Hugging Face, and where that fails, whatever the reason (the account deleted the model or rewrote
its history, no answer), from Obeya's own copy, the assets of its GitHub release `models`
(`scripts/model-copy.ts` puts them there). Either way a file ends up at the same place in the cache,
where everything else looks for it.

At Hugging Face the revision settles what is in a file. A file of the copy is checked by its size and
SHA-256 before it takes its place, so neither a download cut short nor a wrong upload is ever loaded.

    python pinned_models.py <model> [<model> ...]    fetches these; what it says last is why it failed
"""

from __future__ import annotations

import hashlib
import http.client
import json
import os
import ssl
import sys
import time
import urllib.error
import urllib.request

with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "pinned_models.json"), encoding="utf-8") as pins:
    PINS = json.load(pins)
MODELS = PINS["models"]
#: Where the copy lies; a test names its own.
COPY = os.environ.get("OBEYA_MODEL_COPY") or PINS["copy"]
#: Hugging Face has this long to say that it has a file. Its library alone tries for six and a half
#: minutes where nothing answers.
ANSWER_SECONDS = 10
#: Its file store (Xet) is a server of its own, which may be unreachable where Hugging Face answers (a
#: firewall, say): given up on after 39 s at most with these, after minutes without.
XET = {"HF_XET_CLIENT_CONNECT_TIMEOUT": "10s", "HF_XET_CLIENT_RETRY_MAX_ATTEMPTS": "2", "HF_XET_CLIENT_RETRY_MAX_DURATION": "30s"}
#: The copy's connection may be silent this long, and this many tries in a row may bring nothing.
SILENT_SECONDS, TRIES = 20, 3
CHUNK = 1 << 20


class Unavailable(Exception):
    """Neither Hugging Face nor the copy delivered a file."""


def place(model: dict, path: str) -> str:
    """Where a file of a model lies in the Hugging Face cache."""
    return os.path.join(_cache(model), "snapshots", model["revision"], *path.split("/"))


def fetch(model: dict) -> None:
    """Fetches the files of a model that are not there yet, one after the other."""
    refused = None
    for file in model["files"]:
        if os.path.isfile(place(model, file["path"])):
            continue
        if refused is None:
            try:
                _from_hugging_face(model, file["path"])
                continue
            except Exception as failed:
                refused = _why(failed)
                print(f"{model['name']}: not from Hugging Face ({refused}), so from Obeya's copy", file=sys.stderr, flush=True)
        try:
            _from_copy(model, file)
        except Exception as failed:
            raise Unavailable(f"{model['name']} could not be downloaded, neither from Hugging Face ({refused}) nor from Obeya's copy on GitHub ({_why(failed)})") from failed


def asset(model: dict, path: str) -> str:
    """The name of a file in the copy, as `scripts/model-copy.ts` gives it: with the revision, so an
    Obeya that names another one keeps finding its own."""
    return "--".join([*model["repo"].split("/"), model["revision"], *path.split("/")])


def _cache(model: dict) -> str:
    from huggingface_hub.constants import HF_HUB_CACHE

    return os.path.join(HF_HUB_CACHE, f"models--{model['repo'].replace('/', '--')}")


def _from_hugging_face(model: dict, path: str) -> None:
    for name, value in XET.items():
        os.environ.setdefault(name, value)
    from huggingface_hub import get_hf_file_metadata, hf_hub_download, hf_hub_url

    repo, revision = model["repo"], model["revision"]
    get_hf_file_metadata(hf_hub_url(repo, path, revision=revision), timeout=ANSWER_SECONDS)
    hf_hub_download(repo, path, revision=revision)


def _from_copy(model: dict, file: dict) -> None:
    from huggingface_hub.utils import WeakFileLock

    target, cache, digest = place(model, file["path"]), _cache(model), file["sha256"]
    # beside the parts of Hugging Face's own downloads; one cut short goes on where it was
    part = os.path.join(cache, "blobs", f"{digest}.obeya.incomplete")
    lock = os.path.join(os.path.dirname(cache), ".locks", os.path.basename(cache), f"{digest}.obeya.lock")
    for needed in (target, part, lock):
        os.makedirs(os.path.dirname(needed), exist_ok=True)
    # another process may be at the same file: its download is this one's too
    with WeakFileLock(lock):
        if os.path.isfile(target):
            return
        _download(f"{COPY}/{asset(model, file['path'])}", part, file["size"])
        if os.path.getsize(part) != file["size"] or _sha256(part) != digest:
            os.remove(part)
            raise ValueError(f"{os.path.basename(target)} is not the file it should be")
        os.replace(part, target)


def _download(url: str, part: str, size: int) -> None:
    """Downloads into `part`, going on after what it holds, also where the connection breaks off."""
    idle = 0
    while (there := os.path.getsize(part) if os.path.exists(part) else 0) < size:
        problem: Exception = ConnectionError("the connection broke off")
        try:
            request = urllib.request.Request(url, headers={"Range": f"bytes={there}-"} if there else {})
            with urllib.request.urlopen(request, timeout=SILENT_SECONDS, context=_trust()) as answer:
                with open(part, "ab" if answer.status == 206 else "wb") as out:
                    while chunk := answer.read(CHUNK):
                        out.write(chunk)
        except urllib.error.HTTPError as refused:
            if refused.code < 500:
                raise
            problem = refused
        except (urllib.error.URLError, http.client.HTTPException, ConnectionError, TimeoutError) as broken:
            problem = broken
        got = os.path.getsize(part) if os.path.exists(part) else 0
        idle = 0 if got > there else idle + 1
        if got < size:
            if idle == TRIES:
                raise problem
            time.sleep(idle)


def _trust() -> ssl.SSLContext:
    """The machine's certificates, and those Python packages bring along, where the machine's are not found."""
    context = ssl.create_default_context()
    try:
        import certifi

        context.load_verify_locations(certifi.where())
    except ImportError:
        pass
    return context


def _sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while chunk := file.read(CHUNK):
            digest.update(chunk)
    return digest.hexdigest()


def _why(failed: Exception) -> str:
    """The failure in a few words, on one line."""
    answer = getattr(failed, "response", None)
    code = getattr(answer, "status_code", None) or getattr(failed, "code", None)
    if isinstance(code, int):
        return f"HTTP {code}"
    # what urllib wraps, and of a system's error the words without its number
    cause = getattr(failed, "reason", None) or failed
    said = " ".join(str(getattr(cause, "strerror", None) or cause).split())
    return (said or type(failed).__name__)[:120]


if __name__ == "__main__":
    try:
        for name in sys.argv[1:]:
            fetch(MODELS[name])
    except Unavailable as failed:
        sys.exit(str(failed))

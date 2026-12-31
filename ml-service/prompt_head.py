"""Keep the fixed beginning of our prompts in files of the llama.cpp server.

Every prompt of the style "conversation" begins with a long text that never changes:
the explanations and the examples of its task. llama.cpp continues where the new
prompt differs from what stands in its slot, so within one task this text is read
only once. But when the task changes, the slot holds the wrong beginning, and a slow
machine reads for a minute what it has read a hundred times before.

llama.cpp cannot be told which part of a prompt is worth keeping. It can save and
load a slot, though. So we send the fixed text alone, save the slot, and load that
file whenever the task begins again. The files hold nothing from a recording.

The server needs `--slot-save-path DIR` and a single slot. Without them, or when
anything goes wrong here, requests are sent as before; the result is always the same,
because llama.cpp compares the tokens in the slot with the prompt itself.
"""

import hashlib
import json
import logging
import os
import time
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Dict, Optional, Tuple

import httpx

from config import StepConfig

logger = logging.getLogger("ml-service.prompt-head")

PROMPTS = Path(__file__).with_name("prompts")
# These two follow the explanation of a recording, the others are complete.
WITH_COMMON = ("model0", "model1")
ALONE = ("marks", "branches", "command", "inside")
# A server that cannot save slots may be started again with the option.
ASK_AGAIN_AFTER = 600.0
# Reading the text takes about a minute on a Xeon Phi. A slower disk is no help.
LONGEST_LOAD = 30.0
# The chat template and the one answered token.
TOKENS_BESIDE = 3


@dataclass
class _Server:
    active: Optional[str] = None
    off_until: float = 0.0


_servers: Dict[str, _Server] = {}


@lru_cache(maxsize=8)
def heads(word_limit: int) -> Dict[str, str]:
    """The fixed text of each task."""
    def text(name: str) -> str:
        return (PROMPTS / f"conversation_{name}.txt").read_text(encoding="utf-8").strip().replace("{WORDS}", str(word_limit))

    return {
        **{name: f"{text('common')}\n\n{text(name)}" for name in WITH_COMMON},
        **{name: text(name) for name in ALONE},
    }


def head_of(prompt: str, step: StepConfig) -> Optional[Tuple[str, str]]:
    """Name and text of the fixed beginning of this prompt."""
    if step.prompt_style != "conversation":
        return None
    return next(((name, text) for name, text in heads(step.summary_word_limit).items() if prompt.startswith(text)), None)


def _checked(response: httpx.Response) -> httpx.Response:
    response.raise_for_status()
    return response


def _payload(text: str, step: StepConfig) -> dict:
    return {
        "model": step.model,
        "messages": [{"role": "user", "content": text}],
        "chat_template_kwargs": {"enable_thinking": False},
        "temperature": 0.0,
        "max_tokens": 1,
        "stream": False,
    }


async def _file_name(client: httpx.AsyncClient, root: str, name: str) -> Optional[str]:
    """One file per model and task: a new text overwrites the old file. None when the server is not suitable.

    The model must be the same: its name in a request is only an alias.
    """
    props = _checked(await client.get(f"{root}/props", timeout=30.0)).json()
    if props.get("total_slots") != 1:
        return None
    models = _checked(await client.get(f"{root}/v1/models", timeout=30.0)).json()
    model = [props.get("model_path"), [entry.get("meta") for entry in models.get("data", [])]]
    return f"autodocs-{hashlib.sha256(json.dumps(model, sort_keys=True).encode()).hexdigest()[:8]}-{name}.bin"


async def _expected_tokens(client: httpx.AsyncClient, root: str, text: str, step: StepConfig) -> Optional[int]:
    try:
        templated = _checked(await client.post(f"{root}/apply-template", json=_payload(text, step), timeout=30.0)).json()["prompt"]
        answer = await client.post(f"{root}/tokenize", json={"content": templated, "add_special": True, "parse_special": True}, timeout=30.0)
        return len(_checked(answer).json()["tokens"])
    except (httpx.HTTPError, ValueError, KeyError, TypeError):
        return None


async def _slot(client: httpx.AsyncClient, root: str, action: str, file: str) -> httpx.Response:
    return await client.post(f"{root}/slots/0", params={"action": action}, json={"filename": file}, timeout=300.0)


async def prepare(client: httpx.AsyncClient, root: str, prompt: str, step: StepConfig) -> None:
    """Bring the fixed beginning of this prompt into the slot of the server, if another task was there. Never fails."""
    found = head_of(prompt, step)
    if found is None or os.getenv("AUTODOCS_SLOT_CACHE", "auto").strip().lower() in ("off", "false", "0", "no"):
        return
    name, text = found
    server = _servers.setdefault(root, _Server())
    if server.active == name or time.monotonic() < server.off_until:
        return
    # Whatever happens now, this task is the one that the slot will hold.
    server.active = name
    try:
        await _load_or_make(client, root, name, text, step, server)
    except (httpx.HTTPError, ValueError, AttributeError, KeyError, TypeError) as error:
        server.off_until = time.monotonic() + ASK_AGAIN_AFTER
        logger.info("prompt heads are not used for now: %s", type(error).__name__)


async def _load_or_make(client: httpx.AsyncClient, root: str, name: str, text: str, step: StepConfig, server: _Server) -> None:
    file = await _file_name(client, root, name)
    if file is None:
        server.off_until = time.monotonic() + ASK_AGAIN_AFTER
        logger.info("prompt heads need a llama.cpp server with one slot")
        return

    begin = time.monotonic()
    answer = await _slot(client, root, "restore", file)
    if answer.status_code in (404, 501):
        server.off_until = time.monotonic() + ASK_AGAIN_AFTER
        logger.info("prompt heads need llama-server --slot-save-path")
        return
    if answer.is_success:
        seconds = time.monotonic() - begin
        tokens = answer.json()["n_restored"]
        expected = await _expected_tokens(client, root, text, step)
        if expected is None or abs(tokens - expected) <= TOKENS_BESIDE:
            logger.info("prompt head %s: loaded %d tokens in %.1f s", name, tokens, seconds)
            if seconds > LONGEST_LOAD:
                server.off_until = float("inf")
                logger.warning("prompt heads are off: loading takes longer than %d s", LONGEST_LOAD)
            return
        logger.info("prompt head %s: the text is new", name)

    # No file yet, one of an older text, or one that this server cannot read.
    begin = time.monotonic()
    _checked(await client.post(f"{root}/v1/chat/completions", json=_payload(text, step), timeout=httpx.Timeout(
        connect=30.0, read=step.timeout_seconds, write=120.0, pool=30.0)))
    read = time.monotonic() - begin
    begin = time.monotonic()
    saved = _checked(await _slot(client, root, "save", file)).json()
    logger.info(
        "prompt head %s: read %d tokens in %.1f s, saved %.0f MB in %.1f s",
        name, saved["n_saved"], read, saved["n_written"] / 1e6, time.monotonic() - begin)

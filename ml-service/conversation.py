"""Read a recording as a conversation between a person and programs.

This is the prompt style "conversation" (see config.PROMPT_STYLES). It differs
from the trained Model 0 in three ways:

- Model 0 reads many lines at once and lists where each segment begins, instead
  of judging every key press in a request of its own.
- There is no fixed list of segment kinds. The rules are plain language, in
  prompts/conversation_*.txt; only the model decides where a segment begins.
- Both models get the same first part of the prompt, and neither sees colors
  and cursor movements.

A recording longer than the context buffer is read in parts. A part never ends
at a place chosen by this code: the last segment a request finds is read again,
from its beginning, by the next request.
"""

import html
import re
from dataclasses import replace
from functools import lru_cache
from pathlib import Path
from typing import AsyncIterator, Awaitable, Callable, List, Optional, Sequence, Tuple

import httpx

from cloudtemple import chat_completion
from concurrency import RequestLimiter
from config import StepConfig
from context_window import context_tokens, estimate_tokens
from inference_retry import InferenceTarget, inference_target, run_inference, subject
from llamacpp_chat import AnswerTooLong, chat_completion as llama_chat_completion

PROMPTS = Path(__file__).with_name("prompts")
# The first line of a request has this number. The example in the prompt counts
# from 1, so a number copied from the example can never look like an answer.
FIRST_LINE = 101
# Room for the list of segments, and for the chat template around the prompt.
ANSWER_TOKENS = 900
# A label is short; a model that writes more is repeating itself.
LABEL_TOKENS = 500
# The models copy what a person entered. Of a pasted script they only see the
# beginning and the end, so that the copy fits into the answer.
LINE_CHARS = 300
TYPED_CHARS = 200
TEMPLATE_TOKENS = 64
# A request that fails because it is too long is halved down to this many lines.
SMALLEST_PART = 10

_TIMESTAMP = re.compile(r'timestamp="[^"]*"')
_ELEMENT = re.compile(r"(<[^>]*>)(.*)(</\w+>)", re.DOTALL)
_KEY = re.compile(r"<user_input\b[^>/]*>([^<]*)</user_input>")
_EMPTY_KEY = re.compile(r"<user_input\b[^>]*/>")
_CUT_ESCAPE = re.compile(r"[\[O][0-9;]*[A-Za-z~]")
_START = re.compile(r"\bon line (\d+)[ .]*$", re.MULTILINE)


@lru_cache(maxsize=None)
def prompt_text(name: str) -> str:
    """One prompt file; <DEL> in it stands for the invisible backspace key."""
    return (PROMPTS / f"conversation_{name}.txt").read_text(encoding="utf-8").strip().replace("<DEL>", "\x7f")


def is_blank(chunk) -> bool:
    """Whether nothing is left of a line once its control codes are gone."""
    return chunk.text.endswith("/>")


def shorten(text: str, limit: int) -> str:
    """The beginning and the end of a long text, and how much is left out."""
    if len(text) <= limit:
        return text
    head, tail = limit * 2 // 3, limit // 3
    return f"{text[:head]} ... [{len(text) - head - tail} characters left out] ... {text[-tail:]}"


def _shorten_line(xml: str) -> str:
    opening, inner, closing = _ELEMENT.fullmatch(xml).groups()
    return opening + shorten(inner, LINE_CHARS) + closing


def build_split_prompt(chunks: Sequence, first: int, end: int) -> str:
    """Ask for the segments in chunks[first:end]."""
    lines = [
        _TIMESTAMP.sub(f'line="{FIRST_LINE + i - first}"', _shorten_line(chunks[i].text), count=1)
        for i in range(first, end) if not is_blank(chunks[i])
    ]
    heading = f"### RECORDING, line {FIRST_LINE} to line {FIRST_LINE + end - first - 1}"
    return "\n\n".join((prompt_text("common"), prompt_text("model0"), "\n".join((heading, *lines))))


def read_starts(answer: str, count: int) -> List[int]:
    """Positions (from 0) in the part where the model says a segment begins."""
    found = {int(number) - FIRST_LINE for number in _START.findall(answer)}
    return sorted(position for position in found if 0 <= position < count)


def last_that_fits(chunks: Sequence, first: int, step: StepConfig) -> int:
    """End of the longest part from `first` that leaves room for the answer."""
    room = context_tokens() - step.output_tokens - TEMPLATE_TOKENS
    low, high = first + 1, len(chunks)
    while low < high:
        middle = (low + high + 1) // 2
        if estimate_tokens(build_split_prompt(chunks, first, middle)) <= room:
            low = middle
        else:
            high = middle - 1
    return low


async def complete(client: httpx.AsyncClient, prompt: str, step: StepConfig, *, defer_long_retries: bool = False) -> str:
    """Send one plain prompt to the model of a step, whatever serves it."""
    if step.is_chat:
        return await chat_completion(
            client, model=step.model, prompt=prompt, max_tokens=step.max_tokens,
            timeout_seconds=step.timeout_seconds, base_url=step.base_url, api_key=step.api_key,
            max_attempts=1, defer_long_retries=defer_long_retries,
        )
    if step.backend == "llamacpp":
        if not step.base_url:
            raise ValueError(f"The {step.step} step needs a base URL for llama.cpp")
        return await llama_chat_completion(client, prompt, step, stream=False)
    if step.backend != "ollama":
        raise ValueError(f"Unsupported backend: {step.backend}")
    response = await client.post(
        f"{step.base_url}/api/chat",
        json={
            "model": step.model,
            "messages": [{"role": "user", "content": prompt}],
            "stream": False,
            "options": {
                "temperature": 0, "num_predict": step.max_tokens,
                "num_ctx": context_tokens(), "num_thread": step.num_thread,
            },
        },
        timeout=step.timeout_seconds,
    )
    response.raise_for_status()
    return response.json()["message"]["content"].strip()


def _is_too_long(error: Exception) -> bool:
    """Whether a shorter part can help: the prompt or the answer did not fit."""
    if isinstance(error, httpx.HTTPStatusError):
        return error.response.status_code in (400, 413)
    return isinstance(error, AnswerTooLong)


async def stream_split_decisions(
    chunks: Sequence,
    client: httpx.AsyncClient,
    step: StepConfig,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    *,
    defer_long_retries: bool = False,
    limiter: Optional[RequestLimiter] = None,
) -> AsyncIterator[Tuple[int, object, bool]]:
    """Yield (index, chunk, begins_segment) in order, like the key-by-key way."""
    full = replace(step, max_tokens=max(step.max_tokens, ANSWER_TOKENS))
    limiter = limiter or RequestLimiter(1)
    total = len(chunks)
    last_visible = max((i for i in range(total) if not is_blank(chunks[i])), default=-1)

    async def ask(first: int, end: int) -> Tuple[int, List[int]]:
        """Segment starts from `first`, and the end of the part they are for."""
        while True:
            # One line of the answer per segment: a short part needs a short answer,
            # and a model that repeats itself is stopped early.
            step = replace(full, max_tokens=min(full.max_tokens, 200 + 40 * (end - first)))
            token = subject.set(f"lines {first + 1}-{end}/{total}")
            target_token = inference_target.set(InferenceTarget(chunk_index=first))
            failure: Exception = RuntimeError(
                f"Model 0 named no segment in lines {first + 1} to {end} of {total}."
            )
            try:
                async with limiter.slot(RequestLimiter.BOUNDARY_PRIORITY):
                    if before_request:
                        await before_request()
                    prompt = build_split_prompt(chunks, first, end)
                    answer = await run_inference(step, lambda: complete(client, prompt, step, defer_long_retries=defer_long_retries))
                starts = read_starts(answer, end - first)
                if starts:
                    return end, [first + position for position in starts]
            except (httpx.HTTPStatusError, RuntimeError) as error:
                if not _is_too_long(error):
                    raise
                failure = error
                # Too short to halve again: use what the model did name.
                if end - first <= SMALLEST_PART and isinstance(error, AnswerTooLong):
                    starts = read_starts(error.partial, end - first)
                    if starts:
                        return end, [first + position for position in starts]
            finally:
                inference_target.reset(target_token)
                subject.reset(token)
            if end - first <= SMALLEST_PART:
                raise failure
            end = first + (end - first) // 2

    first = 0
    begins = True  # Whether chunks[first] is known to begin a segment.
    while first < total:
        if first > last_visible:
            end, starts = total, []
        else:
            end, starts = await ask(first, last_that_fits(chunks, first, full))
        # Control codes before the first text are part of the first segment.
        opening = next((i for i in range(first, end) if not is_blank(chunks[i])), first)
        starts = [first if i == opening else i for i in starts]
        last = max(starts, default=first)
        # Read the last segment again unless it is the only one, or nothing
        # follows it: the part may end inside it, or the model stopped early.
        if last > first and last < last_visible:
            end = last
        for i in range(first, end):
            yield i, chunks[i], begins if i == first else i in starts
        begins = end == last
        first = end


def typed_text(event_xml: str) -> Optional[str]:
    """What the person entered in one event, written side by side.

    Models misread text that arrives as one element per key. Only plain text,
    pasted lines and backspaces are joined, as every terminal does. With other special keys
    (arrows, Tab, Ctrl) the result would be a guess, so there is none.
    """
    parts = [html.unescape(key) for key in _KEY.findall(event_xml)]
    # The parser drops control characters: Ctrl+U leaves an empty element, and
    # an arrow key only the end of its escape sequence.
    if _EMPTY_KEY.search(event_xml) or any(_CUT_ESCAPE.fullmatch(part) for part in parts):
        return None
    text: List[str] = []
    for key in "".join(parts).rstrip("\r\n"):
        if key == "\x7f":
            del text[-1:]
        elif key.isprintable() or key in "\r\n":
            text.append(key)
        else:
            return None
    return shorten("".join(text).strip(), TYPED_CHARS) or None


def build_label_prompt(inputs: str, word_limit: int) -> str:
    """Ask Model 1 for the label of one segment; `inputs` is its <inputs> block."""
    task = prompt_text("model1").replace("{WORDS}", str(word_limit))
    return "\n\n".join((prompt_text("common"), task, inputs))

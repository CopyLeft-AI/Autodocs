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
from parser0 import KEY_NAME_RE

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
_START = re.compile(r'(?:: "(?P<text>.*)" )?\bon line (?P<line>\d+)[ .]*$', re.MULTILINE)


@lru_cache(maxsize=None)
def prompt_text(name: str) -> str:
    """One prompt file."""
    return (PROMPTS / f"conversation_{name}.txt").read_text(encoding="utf-8").strip()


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


def read_starts(answer: str, chunks: Sequence, first: int, end: int) -> List[int]:
    """Chunks of the part that the answer names as the first of a segment.

    Models name the text of an input reliably, but often the line of a later
    key. So the text they chose is looked up: its first key begins the segment.
    """
    named = {}
    for match in _START.finditer(answer):
        index = first + int(match["line"]) - FIRST_LINE
        if first <= index < end:
            named.setdefault(index, match["text"])
    starts: List[int] = []
    for index in sorted(named):
        text = named[index]
        if chunks[index].text.startswith("<user_input"):
            if text:
                index = _first_key(chunks, index, text, starts[-1] + 1 if starts else first, end)
        elif text == "":
            continue  # A program that says nothing has no segment.
        starts.append(index)
    return starts


def _first_key(chunks: Sequence, index: int, text: str, earliest: int, end: int) -> int:
    """The first key of the input `text` that has a key at `index`, if it fits."""
    typed = {i: _keys(chunks[i].text) for i in range(earliest, end) if chunks[i].text.startswith("<user_input")}
    enters = [i for i in typed if _is_enter(chunks[i].text)]
    # The input goes from after the Enter before it to its own Enter.
    after = max((i for i in enters if i < index), default=-1)
    until = min((i for i in enters if i >= index), default=end)
    keys = [i for i in typed if after < i <= until]
    wanted, found = html.unescape(text).strip(), index
    if KEY_NAME_RE.fullmatch(wanted):
        # A special key that is pressed several times is named once.
        for start in reversed([i for i in keys if i <= index]):
            if typed[start] != wanted:
                break
            found = start
        return found
    for start in reversed([i for i in keys if i <= index]):
        joined = ""
        for i in keys[keys.index(start):]:
            joined += typed[i]
            if i >= index and joined.strip() == wanted:
                found = start
            if len(joined.strip()) > len(wanted):
                break
    return found


def _keys(xml: str) -> str:
    return html.unescape("".join(_KEY.findall(xml)))


def _is_enter(xml: str) -> bool:
    key = _KEY.fullmatch(xml.strip())
    return bool(key) and key[1] != "" and not key[1].strip("\r\n")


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
    # Thinking makes this step worse: the model walks through the recording key by
    # key, runs out of tokens and then lists the keys instead of the segments.
    full = replace(step, max_tokens=max(step.max_tokens, ANSWER_TOKENS), allow_thinking=False)
    limiter = limiter or RequestLimiter(1)
    total = len(chunks)
    last_visible = max((i for i in range(total) if not is_blank(chunks[i])), default=-1)

    async def ask(first: int, end: int) -> Tuple[int, List[int]]:
        """Segment starts from `first`, and the end of the part they are for."""
        opening = next((i for i in range(first, end) if not is_blank(chunks[i])), first)
        incomplete: Optional[Tuple[int, List[int]]] = None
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
                starts = read_starts(answer, chunks, first, end)
                # A part begins where a segment begins. If the answer begins much
                # later, the model skipped lines: ask for exactly these again.
                skipped = sum(not is_blank(chunks[i]) for i in range(opening, starts[0])) if starts else 0
                if starts and skipped <= SMALLEST_PART:
                    return end, starts
                if starts:
                    incomplete = incomplete or (end, starts)
                    end = starts[0]
                    continue
                if incomplete:
                    return incomplete
            except (httpx.HTTPStatusError, RuntimeError) as error:
                if not _is_too_long(error):
                    raise
                if incomplete:
                    return incomplete
                failure = error
                # Too short to halve again: use what the model did name.
                if end - first <= SMALLEST_PART and isinstance(error, AnswerTooLong):
                    starts = read_starts(error.partial, chunks, first, end)
                    if starts:
                        return end, starts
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
    pasted lines and backspaces are joined, as every terminal does. With other
    special keys (arrows, Tab, Ctrl) the result would be a guess, so there is none.
    """
    line = input_line(event_xml)
    return shorten(line.strip(), TYPED_CHARS) or None if line is not None else None


def input_line(event_xml: str) -> Optional[str]:
    """The input line after these keys, empty when all was deleted; None when it is not certain."""
    text: List[str] = []
    for element in _KEY.findall(event_xml):
        content = html.unescape(element)
        names = KEY_NAME_RE.findall(content)
        if any(name != "[Backspace]" for name in names):
            return None
        for position, part in enumerate(KEY_NAME_RE.split(content)):
            if position:
                del text[-1:]
            text.extend(part)
    return "".join(text)


def finishes_input(event_xml: str) -> bool:
    """Whether the last key of these is Enter."""
    keys = _KEY.findall(event_xml)
    return bool(keys) and keys[-1].endswith(("\n", "\r"))


def build_label_prompt(inputs: str, word_limit: int) -> str:
    """Ask Model 1 for the label of one segment; `inputs` is its <inputs> block."""
    task = prompt_text("model1").replace("{WORDS}", str(word_limit))
    return "\n\n".join((prompt_text("common"), task, inputs))

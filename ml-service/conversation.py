"""Read a recording as a conversation between a person and programs.

This is the prompt style "conversation" (see config.PROMPT_STYLES). It differs
from the trained Model 0 in three ways:

- Model 0 reads many lines at once and lists where each segment begins, instead
  of judging every key press in a request of its own.
- There is no fixed list of segment kinds. The rules are plain language, in
  prompts/conversation_*.txt; only the model decides where a segment begins.
- Both models get the same first part of the prompt, and neither sees colors
  and cursor movements. What the person does stands in one line per action
  instead of one per key (reading.py).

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
from reading import Line, as_xml, read_lines, shorten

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
# A list of segments for more lines than this would not fit into the answer.
LONGEST_PART = 60
# A request that fails because it is too long is halved down to this many lines.
SMALLEST_PART = 6
# An answer may leave out this many lines at the beginning of a part.
MAY_SKIP = 2

_KEY = re.compile(r"<user_input\b(?:[^>]*[^>/])?>([^<]*)</user_input>")
_ENTERED = re.compile(r'<user_input\b[^>]* entered="([^"]*)"')
_START = re.compile(r'(?:: *"(?P<text>.*)" *)?\bon line (?P<line>\d+)[ .]*$', re.MULTILINE)


@lru_cache(maxsize=None)
def prompt_text(name: str) -> str:
    """One prompt file."""
    return (PROMPTS / f"conversation_{name}.txt").read_text(encoding="utf-8").strip()


def is_blank(chunk) -> bool:
    """Whether nothing is left of a line once its control codes are gone."""
    return chunk.text.endswith("/>")


def build_split_prompt(lines: Sequence[Line], first: int, end: int) -> str:
    """Ask for the segments in lines[first:end]."""
    heading = f"### RECORDING, line {FIRST_LINE} to line {FIRST_LINE + end - first - 1}"
    recording = [as_xml(line, LINE_CHARS, FIRST_LINE + i) for i, line in enumerate(lines[first:end])]
    return "\n\n".join((prompt_text("common"), prompt_text("model0"), "\n".join((heading, *recording))))


def _begins_with(line: Line, text: str) -> bool:
    """Whether the model can mean this line when it quotes `text`."""
    quoted, shown = ("".join(html.unescape(t).split()) for t in (text, line.text))
    return bool(quoted) and shown.startswith(quoted[:20])


def read_starts(answer: str, lines: Sequence[Line], first: int, end: int) -> List[int]:
    """The lines of the part that the answer names as the first of a segment.

    Models copy the text reliably, but sometimes the number of a line next to it.
    So if the text is not in the named line, but in one close to it, that is meant.
    """
    starts = set()
    for match in _START.finditer(answer):
        index = first + int(match["line"]) - FIRST_LINE
        text = match["text"]
        if not first <= index < end:
            continue
        if text == "" and not lines[index].person:
            continue  # A program that says nothing has no segment.
        if text and not _begins_with(lines[index], text):
            near = [i for i in range(max(first, index - 3), min(end, index + 4)) if _begins_with(lines[i], text)]
            index = near[0] if len(near) == 1 else index
        starts.add(index)
    return sorted(starts)


def last_that_fits(lines: Sequence[Line], first: int, step: StepConfig) -> int:
    """End of the longest part from `first` that leaves room for the answer."""
    room = context_tokens() - step.output_tokens - TEMPLATE_TOKENS
    low, high = first + 1, min(len(lines), first + LONGEST_PART)
    while low < high:
        middle = (low + high + 1) // 2
        if estimate_tokens(build_split_prompt(lines, first, middle)) <= room:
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
    lines = read_lines([chunk.text for chunk in chunks])
    total = len(lines)

    async def ask(first: int, end: int) -> Tuple[int, List[int]]:
        """Segment starts from `first`, and the end of the part they are for."""
        incomplete: Optional[Tuple[int, List[int]]] = None
        while True:
            # One line of the answer per segment: a short part needs a short answer,
            # and a model that repeats itself is stopped early.
            step = replace(full, max_tokens=min(full.max_tokens, 200 + 40 * (end - first)))
            token = subject.set(f"lines {first + 1}-{end}/{total}")
            target_token = inference_target.set(InferenceTarget(chunk_index=lines[first].start))
            failure: Exception = RuntimeError(
                f"Model 0 named no segment in lines {first + 1} to {end} of {total}."
            )
            try:
                async with limiter.slot(RequestLimiter.BOUNDARY_PRIORITY):
                    if before_request:
                        await before_request()
                    prompt = build_split_prompt(lines, first, end)
                    answer = await run_inference(step, lambda: complete(client, prompt, step, defer_long_retries=defer_long_retries))
                starts = read_starts(answer, lines, first, end)
                # A part begins where a segment begins. If the answer begins much
                # later, the model skipped lines: ask for exactly these again.
                if starts and starts[0] - first <= MAY_SKIP:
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
                    starts = read_starts(error.partial, lines, first, end)
                    if starts:
                        return end, starts
            finally:
                inference_target.reset(target_token)
                subject.reset(token)
            if end - first <= SMALLEST_PART:
                raise failure
            end = first + (end - first) // 2

    first = 0
    begins = True  # Whether lines[first] is known to begin a segment.
    # What comes before the first readable line belongs to it.
    done = 0
    while first < total:
        end, starts = await ask(first, last_that_fits(lines, first, full))
        last = starts[-1]
        # Read the last segment again unless it is the only one, or nothing
        # follows it: the part may end inside it, or the model stopped early.
        if last > first and last < total - 1:
            end = last
        named = {lines[i].start for i in starts if first < i < end}
        until = lines[end].start if end < total else len(chunks)
        for i in range(done, until):
            yield i, chunks[i], begins if i == done else i in named
        begins = end == last
        first, done = end, until
    for i in range(done, len(chunks)):
        yield i, chunks[i], i == 0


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


def entered_line(event_xml: str) -> Optional[str]:
    """The line these keys finished, as the terminal showed it; None when it is not certain."""
    lines = _ENTERED.findall(event_xml)
    return shorten(html.unescape(lines[-1]), TYPED_CHARS) if lines and finishes_input(event_xml) else None


def finishes_input(event_xml: str) -> bool:
    """Whether the last key of these is Enter."""
    keys = _KEY.findall(event_xml)
    return bool(keys) and keys[-1].endswith(("\n", "\r"))


def build_label_prompt(inputs: str, word_limit: int) -> str:
    """Ask Model 1 for the label of one segment; `inputs` is its <inputs> block."""
    task = prompt_text("model1").replace("{WORDS}", str(word_limit))
    return "\n\n".join((prompt_text("common"), task, inputs))

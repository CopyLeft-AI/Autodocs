"""Model 1, third question: what went wrong, and how was it repaired?

While Model 1 describes "ip an" it cannot know yet that the next key is
Backspace. So it is asked again when all events are described, with the list of
all of them. Only the model decides what an error is. A person makes errors and
repairs them, so only what the person did gets a mark.
"""

import json
import re
from dataclasses import replace
from typing import Awaitable, Callable, Dict, List, Optional, Sequence, Tuple

import httpx

from branches import LONGEST_PART, SMALLEST_PART, Step, input_steps, step_list
from config import StepConfig
from context_window import context_tokens, estimate_tokens
from conversation import ANSWER_TOKENS, FIRST_LINE, TEMPLATE_TOKENS, _is_too_long, complete, prompt_text
from inference_retry import InferenceTarget, inference_target, run_inference, subject
from llamacpp_chat import AnswerTooLong
from model1 import Event

ERROR, REPAIR = "error", "repair"
# The next part begins this many steps earlier, so that a repair is seen with its error.
OVERLAP = 10

_DELETES = re.compile(r'person "\[(?:Backspace|Delete|Ctrl\+[HUW])\b')
_NUMBERS = r"(\d+)(?:\s*(?:to|-)\s*(\d+))?"
_FOUND = re.compile(rf"\berror\s+{_NUMBERS}\s*(?:[,;]\s*)?(?:repair\s+{_NUMBERS}|no repair)", re.IGNORECASE)


def build_marks_prompt(steps: Sequence[Step]) -> str:
    """The list of steps, and which of them delete something: models overlook single keys in a long list."""
    deleting = [str(FIRST_LINE + i) for i, step in enumerate(steps) if _DELETES.match(step.act)]
    return "\n\n".join((
        prompt_text("marks"), step_list(steps), f"### STEPS THAT DELETE TEXT\n{', '.join(deleting) or 'none'}", "Answer:",
    ))


def read_marks(answer: str, steps: Sequence[Step]) -> Dict[int, str]:
    """The mark of each event that the answer names; numbers that make no sense are left out."""
    marks: Dict[int, str] = {}

    def put(first: str, last: Optional[str], mark: str) -> None:
        begin, end = int(first) - FIRST_LINE, int(last or first) - FIRST_LINE
        if not 0 <= begin <= end < len(steps):
            return
        for step in steps[begin:end + 1]:
            # What repairs one error can hold the next one: that must stay visible.
            if step.act.startswith("person") and marks.get(step.first) != ERROR:
                marks[step.first] = mark

    for error, error_end, repair, repair_end in _FOUND.findall(answer):
        if repair == error:
            continue  # Nothing repairs itself.
        put(error, error_end, ERROR)
        if repair and int(repair) > int(error):
            put(repair, repair_end, REPAIR)
    return marks


def marks_line(idx: int, marks: Dict[int, str]) -> str:
    """One line of a job's result: `marks` holds pairs of an event's idx and its mark."""
    return json.dumps({"idx": idx, "marks": sorted(marks.items())})


async def find_marks(
    events: List[Event],
    client: httpx.AsyncClient,
    step: StepConfig,
    *,
    first_index: int,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    on_request: Optional[Callable[[str], Awaitable[None]]] = None,
    defer_long_retries: bool = False,
) -> Tuple[Dict[int, str], int]:
    """The marks for all events that have a label, and how many requests they took.

    `first_index` numbers the requests for the Inference Inspector.
    """
    # Like finding events and branches: thinking made such answers worse.
    step = replace(step, max_tokens=ANSWER_TOKENS, allow_thinking=False)
    room = context_tokens() - step.max_tokens - TEMPLATE_TOKENS
    steps = input_steps(events)
    marks: Dict[int, str] = {}
    requests = 0

    async def ask(first: int, part: Sequence[Step]) -> None:
        nonlocal requests
        if before_request:
            await before_request()
        if on_request:
            await on_request(f"Looking for errors and their repair in steps {first + 1} to {first + len(part)} of {len(steps)}")
        names = subject.set(f"errors, steps {first + 1}-{first + len(part)}")
        target = inference_target.set(InferenceTarget(event_index=first_index + requests))
        requests += 1
        request = replace(step, max_tokens=min(step.max_tokens, 60 + 20 * len(part)))
        try:
            answer = await run_inference(request, lambda: complete(
                client, build_marks_prompt(part), request, defer_long_retries=defer_long_retries,
            ))
        except AnswerTooLong as error:
            if len(part) > SMALLEST_PART:
                raise
            answer = error.partial
        finally:
            inference_target.reset(target)
            subject.reset(names)
        for index, mark in read_marks(answer, part).items():
            if marks.get(index) != ERROR:
                marks[index] = mark

    first, size = 0, LONGEST_PART
    while first < len(steps):
        part = steps[first:first + size]
        while len(part) > SMALLEST_PART and estimate_tokens(build_marks_prompt(part)) > room:
            part = part[:len(part) * 3 // 4]
        try:
            await ask(first, part)
        except (httpx.HTTPStatusError, RuntimeError) as error:
            if _is_too_long(error) and len(part) > SMALLEST_PART:
                size = len(part) // 2
                continue
            raise
        if first + len(part) >= len(steps):
            break
        first += max(1, len(part) - min(OVERLAP, len(part) // 3))

    # In a long list the model passes over some deletions. It is asked once more
    # about these, with only the steps around them; "none" is an answer too.
    done = 0
    for at, one in enumerate(steps):
        if at >= done and _DELETES.match(one.act) and one.first not in marks:
            begin, done = max(0, at - 3), min(len(steps), at + 4)
            await ask(begin, steps[begin:done])
    return marks, requests

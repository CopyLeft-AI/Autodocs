"""Model 1, fourth question: did it work?

A reader of a recording first wants to know what worked and what failed. Model 1
judges each step when all of them are described, because the answer of a program
comes after the input. It can also say that the recording does not show it.

Some events have no outcome, and these are facts of the recording:
- A row in which a program only waits for the person.
- A part of an input that was typed with corrections. Its errors and repairs have
  marks (marks.py); the outcome belongs to the event that finishes the input.

A small model writes a verdict before it looks at what comes later. So it is asked
in another order: first about the answers of the programs, then about the input,
and the answer stands beside the input.

The outcome of a goal comes with its name (branches.py).
"""

import json
import re
from dataclasses import replace
from typing import Awaitable, Callable, Dict, List, Mapping, Optional, Sequence, Tuple

import httpx

from branches import LONGEST_PART, OUTCOMES, SMALLEST_PART, TEXT_CHARS, Step, step_list, whole_inputs
from commands import commands, waiting_row
from config import StepConfig
from context_window import context_tokens, estimate_tokens
from conversation import ANSWER_TOKENS, FIRST_LINE, TEMPLATE_TOKENS, _is_too_long, complete, prompt_text
from inference_retry import InferenceTarget, inference_target, run_inference, subject
from llamacpp_chat import AnswerTooLong
from model1 import Event
from reading import shorten

# Steps before a part, so that a program's answer is seen with its input.
BEFORE = 3
# So many steps after an input can still be its answer. An editor session is longer.
FAR = 8
_LINE = re.compile(rf"^\W*(\d+)\b.*?\b({'|'.join(OUTCOMES)})\W*$", re.IGNORECASE | re.MULTILINE)


def build_outcomes_prompt(steps: Sequence[Step], judged: Sequence[int], answers: Mapping[int, Optional[int]]) -> str:
    """The list of steps, and the positions in it that need an outcome.

    Beside each input stands how it ended: a small model does not look it up by
    itself. `answers` holds that position, or None when nothing came of the input.
    """
    lines = []
    for i in judged:
        line = str(FIRST_LINE + i)
        if i in answers:
            answer = answers[i]
            if answer is not None:
                text = f'{FIRST_LINE + answer}: "{shorten(" ".join(steps[answer].summary.split()), TEXT_CHARS)}"'
                line += f", ends with {text}, no answer" if steps[answer].act.startswith("person ") else f", answered by {text}"
            else:
                line += ", no answer" + (", the recording ends here" if i == len(steps) - 1 else "")
        lines.append(line)
    return "\n\n".join((prompt_text("outcomes"), step_list(steps), "### STEPS TO JUDGE\n" + "\n".join(lines), "Answer:"))


def read_outcomes(answer: str, judged: Sequence[int]) -> Dict[int, str]:
    """The outcome for each position; numbers nobody asked for are left out, and the first line of a number counts."""
    found: Dict[int, str] = {}
    for number, outcome in _LINE.findall(answer):
        position = int(number) - FIRST_LINE
        if position in judged:
            found.setdefault(position, outcome.lower())
    return found


def outcomes_line(idx: int, outcomes: Dict[int, str]) -> str:
    """One line of a job's result: `outcomes` holds pairs of an event's idx and its outcome."""
    return json.dumps({"idx": idx, "outcomes": sorted(outcomes.items())})


def answers_to(steps: Sequence[Step], events: Sequence[Event]) -> Dict[int, Tuple[int, Optional[int]]]:
    """For each input where its answers end, and which step is the last one of them, if there is one.

    An input is over when the row that waited for it waits again: after a wrong
    password the question comes back, after a command the prompt. When that is far
    away, as for an editor that was opened, what comes directly after it counts.
    """
    rows = {i: row for i in range(len(events)) if (row := waiting_row(events, i)) is not None}
    begins = {first: last for first, last in commands(events)}
    program = [not step.act.startswith("person ") for step in steps]
    result: Dict[int, Tuple[int, Optional[int]]] = {}
    for at, step in enumerate(steps):
        if program[at]:
            continue
        row = rows.get(step.first - 1)
        around = max((last for first, last in begins.items() if first <= step.first <= last), default=len(events) - 1)
        limit = begins.get(step.first)
        if limit is None:
            again = next((i for i in rows if i > step.last and rows[i] == row), None) if row is not None else None
            limit = step.last if row is None else min(around, again - 1 if again is not None else around)
        end = max((i for i in range(at, len(steps)) if steps[i].last <= limit), default=at)
        if end - at > FAR or row is None:
            end = at
            while end + 1 < len(steps) and program[end + 1] and steps[end + 1].last <= around and (end == at or steps[end + 1].first not in rows):
                end += 1
        # A question is an answer only if nothing else came.
        came = [i for i in range(at + 1, end + 1) if steps[i].first not in rows] or range(at + 1, end + 1)
        result[at] = (end, came[-1] if came else None)
    return result


def _parts(steps: Sequence[Step], events: Sequence[Event], room: int) -> List[Tuple[int, int]]:
    """Parts of the list that fit, and that end where a command ends if possible."""
    ends = {last for _, last in commands(events)}
    result, first = [], 0
    while first < len(steps):
        end = min(len(steps), first + LONGEST_PART)
        while end - first > SMALLEST_PART and estimate_tokens(build_outcomes_prompt(steps[max(0, first - BEFORE):end], range(end - first), {})) > room:
            end = first + (end - first) * 3 // 4
        if end < len(steps):
            end = next((i + 1 for i in range(end - 1, first + (end - first) // 2, -1) if steps[i].last in ends), end)
        result.append((first, end))
        first = end
    return result


async def find_outcomes(
    events: List[Event],
    client: httpx.AsyncClient,
    step: StepConfig,
    *,
    first_index: int,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    on_request: Optional[Callable[[str], Awaitable[None]]] = None,
    defer_long_retries: bool = False,
) -> Tuple[Dict[int, str], int]:
    """The outcome of events that have a label, and how many requests it took.

    `first_index` numbers the requests for the Inference Inspector.
    """
    step = replace(step, max_tokens=ANSWER_TOKENS, allow_thinking=False)
    room = context_tokens() - step.max_tokens - TEMPLATE_TOKENS
    steps = whole_inputs(events)
    waiting = {i for i in range(len(events)) if waiting_row(events, i) is not None}
    answered = answers_to(steps, events)
    outcomes: Dict[int, str] = {}
    requests = 0

    async def ask(begin: int, end: int, judged: Sequence[int]) -> Dict[int, str]:
        """Outcomes for these positions of `steps`, with the steps from `begin` to `end` in sight."""
        nonlocal requests
        if before_request:
            await before_request()
        if on_request:
            await on_request(f"Looking at what worked in steps {judged[0] + 1} to {judged[-1] + 1} of {len(steps)}")
        names = subject.set(f"outcomes, steps {judged[0] + 1}-{judged[-1] + 1}")
        target = inference_target.set(InferenceTarget(event_index=first_index + requests))
        requests += 1
        # The answers first, and of several inputs with the same answer the last one first.
        inside = [position - begin for position in sorted(judged, key=lambda position: (answered.get(position, (position,))[0], -position))]
        shown = range(begin, end)
        answers = {position - begin: answer - begin if answer in shown else None for position in judged if position in answered for answer in [answered[position][1]]}
        request = replace(step, max_tokens=min(step.max_tokens, 40 + 20 * len(judged)))
        try:
            answer = await run_inference(request, lambda: complete(
                client, build_outcomes_prompt(steps[begin:end], inside, answers), request, defer_long_retries=defer_long_retries,
            ))
        except AnswerTooLong as error:
            answer = error.partial  # What is missing is asked again below.
        finally:
            inference_target.reset(target)
            subject.reset(names)
        return {begin + position: outcome for position, outcome in read_outcomes(answer, inside).items()}

    parts = _parts(steps, events, room)
    while parts:
        first, end = parts.pop(0)
        missing = [i for i in range(first, end) if steps[i].last not in waiting]
        # A small model passes over some lines. It is asked once more about these.
        for _ in range(2):
            if not missing:
                break
            try:
                found = await ask(max(0, missing[0] - BEFORE), min(len(steps), max(end, *(answered.get(i, (i,))[0] + 1 for i in missing))), missing)
            except (httpx.HTTPStatusError, RuntimeError) as error:
                if _is_too_long(error) and end - first > SMALLEST_PART:
                    middle = (first + end) // 2
                    parts[:0] = [(first, middle), (middle, end)]
                    break
                raise
            # Of an input with corrections, the last event finished it.
            outcomes.update({steps[i].last: outcome for i, outcome in found.items()})
            missing = [i for i in missing if i not in found]
    return outcomes, requests



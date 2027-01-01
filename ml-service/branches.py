"""Model 1, second question: which steps belong together?

Model 0 cuts a recording into small steps, the leaves. Model 1 describes each
leaf. Here it is asked for branches: annotations that cover several steps, such
as a command that was typed in pieces, or everything that serves one goal.

First come the inputs that were typed with corrections: "ip an", Backspace,
"ddr" are three leaves of one input, and it ends with Enter. That is a fact of
the recording, so each such input is a branch, and Model 1 only describes it.

Then Model 1 gets the list of steps, where such an input is one step, and names
groups: tasks first, and then smaller groups inside each of them. A group can
become part of a bigger one, so a branch can hold other branches, to any depth.
For these there is no list of kinds and no rule about where one begins: only
the model decides.
"""

import json
import re
from dataclasses import dataclass, replace
from typing import AsyncIterator, Awaitable, Callable, List, Optional, Sequence, Tuple

import httpx

from config import StepConfig
from context_window import context_tokens, estimate_tokens
from conversation import (
    ANSWER_TOKENS, FIRST_LINE, TEMPLATE_TOKENS, _is_too_long, complete, entered_line, finishes_input, prompt_text, typed_text,
)
from inference_retry import InferenceTarget, inference_target, run_inference, subject
from llamacpp_chat import AnswerTooLong
from model1 import Event, annotate_one, input_start
from reading import event_lines, shorten

# The models find a few levels. This only stops one that never says "none", in
# each direction.
MAX_LEVELS = 6
# Upwards a small model soon only repeats names, so it is asked only twice.
LEVELS_UP = 2
# How much of the recording stands next to a description.
TEXT_CHARS = 70
# Small models lose track of very long lists, even when they would fit.
LONGEST_PART = 60
# A request that is too long is halved down to this many steps.
SMALLEST_PART = 4

_GROUP = re.compile(r"^[-*\s]*(?:\d+[.)]\s+)?(?P<text>\S.*?)\s*:?\s+(?P<first>\d+)\s*(?:to|-)\s*(?P<last>\d+)[\s.]*$", re.MULTILINE)


@dataclass(frozen=True)
class Step:
    """One line of the list: a leaf, or a branch once it has been found."""

    first: int  # Leaves, both included.
    last: int
    act: str
    summary: str


@dataclass(frozen=True)
class Branch:
    first: int
    last: int
    summary: str
    # Which request named it, for the Inference Inspector.
    idx: int


def _act(event_xml: str) -> str:
    """Who acts, and how the text begins."""
    lines = event_lines(event_xml)
    typed = [line.text for line in lines if line.person]
    if not typed:
        text = next((part for line in lines for part in line.text.splitlines() if part.strip()), "").strip()
        return f'program "{text if len(text) <= TEXT_CHARS else text[:TEXT_CHARS - 3] + "..."}"'
    text = "".join(typed)
    # The end of an input says whether it is finished.
    return f'person "{text if len(text) <= TEXT_CHARS else text[:TEXT_CHARS - 20] + "..." + text[-17:]}"'


def _xml(event: Event) -> str:
    return event.prompt_xml or event.xml


def input_steps(events: Sequence[Event]) -> List[Step]:
    """The steps for all events that have a label, with the keys as they were pressed."""
    return [Step(i, i, _act(_xml(event)), event.summary_xml) for i, event in enumerate(events) if event.summary_xml is not None]


def _whole_line(first: int, last: int, events: Sequence[Event]) -> str:
    """Who acts in the events of one input, with the finished line where it is certain."""
    xml = "".join(_xml(event) for event in events[first:last + 1])
    line = typed_text(xml) or entered_line(xml)
    return f'person "{shorten(line, TEXT_CHARS)}[Enter]"' if line and finishes_input(xml) else _act(xml)


def leaf_steps(events: Sequence[Event]) -> List[Step]:
    """The same, but an input that is one event shows its finished line."""
    return [
        replace(step, act=_whole_line(step.first, step.last, events)) if input_start(events, step.first) == step.first else step
        for step in input_steps(events)
    ]


def corrected_inputs(events: Sequence[Event]) -> List[Tuple[int, int]]:
    """First and last event of each finished input that has several events."""
    starts = ((input_start(events, i), i) for i, event in enumerate(events) if finishes_input(_xml(event)))
    return [(first, last) for first, last in starts if first < last]


def step_list(steps: Sequence[Step]) -> str:
    lines = [
        " ".join(f"{FIRST_LINE + i}. {step.act} - {step.summary}".split("\n")) for i, step in enumerate(steps)
    ]
    return "\n".join((f"### STEPS, number {FIRST_LINE} to number {FIRST_LINE + len(steps) - 1}", *lines))


def build_group_prompt(steps: Sequence[Step], within: Optional[str] = None) -> str:
    """Ask for groups of these steps; `within` names the group that holds all of them.

    Without it the model looks for whole tasks.
    """
    parts = [prompt_text("branches" if within is None else "inside")]
    if within is not None:
        parts.append(f"### THE GROUP\n{within}")
    parts.append(step_list(steps))
    return "\n\n".join((*parts, "Answer:"))


def read_groups(answer: str, count: int, *, longest: Optional[int] = None) -> List[Tuple[int, int, str]]:
    """The groups an answer names, as positions in the list, in order.

    What cannot be a group is left out: one step, unknown numbers, or an overlap
    with a group named before. Groups of more than `longest` steps are left out too.
    """
    found: List[Tuple[int, int, str]] = []
    for match in _GROUP.finditer(answer):
        first, last = int(match["first"]) - FIRST_LINE, int(match["last"]) - FIRST_LINE
        text = match["text"].strip()
        if not 0 <= first < last < count or last - first >= (longest or count) or any(first <= b and a <= last for a, b, _ in found):
            continue
        found.append((first, last, text))
    return sorted(found)


def _that_fit(steps: Sequence[Step], first: int, room: int, within: Optional[str] = None) -> int:
    """End of the longest part from `first` whose prompt fits `room` tokens."""
    low, high = min(first + 2, len(steps)), min(first + LONGEST_PART, len(steps))
    while low < high:
        middle = (low + high + 1) // 2
        if estimate_tokens(build_group_prompt(steps[first:middle], within)) <= room:
            low = middle
        else:
            high = middle - 1
    return low


def branch_line(branch: Branch) -> str:
    """One line of a job's result: `branch` holds the idx of its first and last event."""
    return json.dumps({"idx": branch.idx, "branch": [branch.first, branch.last], "summary": branch.summary})


async def find_groups(
    leaves: Sequence[Step],
    client: httpx.AsyncClient,
    step: StepConfig,
    *,
    first_index: int,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    on_request: Optional[Callable[[str], Awaitable[None]]] = None,
    defer_long_retries: bool = False,
) -> AsyncIterator[Branch]:
    """Yield groups of these steps: first the big ones, then the smaller ones inside them.

    `first_index` numbers the requests. `on_request` is told what is asked.
    """
    # The same kind of task as finding events, where thinking made the answers worse.
    step = replace(step, max_tokens=ANSWER_TOKENS, allow_thinking=False)
    room = context_tokens() - step.max_tokens - TEMPLATE_TOKENS
    requests = 0

    async def group(steps: List[Step], within: Optional[str], purpose: str) -> AsyncIterator[Tuple[int, int, Branch]]:
        """The groups of one list, with their positions in it."""
        nonlocal requests
        first, limit = 0, len(steps)
        while first < len(steps):
            end = min(limit, _that_fit(steps, first, room, within))
            if end - first < 2:
                first, limit = end, len(steps)
                continue
            if before_request:
                await before_request()
            if on_request:
                await on_request(purpose)
            # The group that holds all these steps exists already.
            longest = None if within is None else len(steps) - 1
            index = first_index + requests
            requests += 1
            part = steps[first:end]
            names = subject.set(f"branches, {len(steps)} steps, {first + 1}-{end}")
            target = inference_target.set(InferenceTarget(event_index=index))
            # One line per group, and a group has at least two steps.
            request = replace(step, max_tokens=min(step.max_tokens, 60 + 20 * len(part)))
            try:
                answer = await run_inference(request, lambda: complete(
                    client, build_group_prompt(part, within), request, defer_long_retries=defer_long_retries,
                ))
            except (httpx.HTTPStatusError, RuntimeError) as error:
                partial = read_groups(error.partial, len(part), longest=longest) if isinstance(error, AnswerTooLong) else []
                if partial:
                    # Go on after what was answered. The last line may be cut off.
                    answer = error.partial
                    part = part[:partial[-1][1] + 1]
                    end = first + len(part)
                elif _is_too_long(error) and len(part) > SMALLEST_PART:
                    limit = first + len(part) // 2
                    continue
                else:
                    raise
            finally:
                inference_target.reset(target)
                subject.reset(names)

            groups = read_groups(answer, len(part), longest=longest)
            # A group at the end of a part may go on in the next one: read it again.
            next_first = end
            if end < len(steps) and len(groups) > 1 and groups[-1][1] == len(part) - 1:
                next_first = first + groups.pop()[0]
            for begin, stop, text in groups:
                begin, stop = first + begin, first + stop
                # A group with the name of a group around or inside it says nothing new.
                known = [within or "", *(member.summary for member in steps[begin:stop + 1] if member.act == "group")]
                if text.casefold() in (name.casefold() for name in known):
                    continue
                yield begin, stop, Branch(steps[begin].first, steps[stop].last, text, index)
            first, limit = next_first, len(steps)

    # What lies directly inside each branch, and how deep the branch is.
    inside: List[Tuple[Branch, List[Step], int]] = []
    steps = list(leaves)
    for level in range(1, LEVELS_UP + 1):
        merged: List[Step] = []
        position = 0
        async for begin, stop, branch in group(steps, None, f"Grouping {len(steps)} annotations, level {level}"):
            merged.extend(steps[position:begin])
            merged.append(Step(branch.first, branch.last, "group", branch.summary))
            position = stop + 1
            inside.append((branch, steps[begin:position], 1))
            yield branch
        if position == 0:
            break
        steps = merged + steps[position:]

    while inside:
        outer, members, depth = inside.pop(0)
        if len(members) < 3 or depth > MAX_LEVELS:
            continue
        async for begin, stop, branch in group(members, outer.summary, f'Looking for smaller groups inside "{outer.summary}"'):
            inside.append((branch, members[begin:stop + 1], depth + 1))
            yield branch


async def find_branches(
    events: List[Event],
    client: httpx.AsyncClient,
    step: StepConfig,
    *,
    first_index: Optional[int] = None,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    on_request: Optional[Callable[[str], Awaitable[None]]] = None,
    defer_long_retries: bool = False,
) -> AsyncIterator[Branch]:
    """Yield all branches for events that have their labels.

    The requests are numbered from `first_index`, or after the events.
    """
    first_index = len(events) if first_index is None else first_index
    steps = leaf_steps(events)
    inputs = corrected_inputs(events)
    for number, (first, last) in enumerate(inputs):
        if before_request:
            await before_request()
        if on_request:
            await on_request(f"Describing input {number + 1} of {len(inputs)} that was typed with corrections")
        xml = "".join(_xml(event) for event in events[first:last + 1])
        whole = Event(idx=first_index + number, xml=xml, prompt_xml=xml, program=events[first].program)
        label = await annotate_one([*events[:first], whole], first, client, step, defer_long_retries=defer_long_retries)
        if label is None:
            continue
        branch = Branch(first, last, str(label["summary"]), whole.idx)
        yield branch
        at = next((i for i, one in enumerate(steps) if first <= one.first <= last), None)
        if at is not None:
            steps = [one for one in steps if not first <= one.first <= last]
            steps.insert(at, Step(first, last, _whole_line(first, last, events), branch.summary))
    async for branch in find_groups(
        steps, client, step, first_index=first_index + len(inputs),
        before_request=before_request, on_request=on_request, defer_long_retries=defer_long_retries,
    ):
        yield branch

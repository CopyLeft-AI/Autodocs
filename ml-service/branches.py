"""Model 1, second question: which steps belong together?

Model 0 cuts a recording into small steps, the leaves. Model 1 describes each
leaf. Here it is asked for branches: annotations that cover several steps, such
as a command that was typed in pieces, or everything that serves one goal.

The model gets the list of steps and names groups. Each group then becomes one
step of a shorter list, and the model is asked again, until it finds nothing
more. Models like to name whole tasks at once, so they are then asked in the
other direction too: which smaller groups are inside this one? So a branch can
hold other branches, to any depth. There is no list of
kinds of branches and no rule about where one begins: only the model decides.
"""

import html
import json
import re
from dataclasses import dataclass, replace
from typing import AsyncIterator, Awaitable, Callable, List, Optional, Sequence, Tuple

import httpx
from lxml import etree

from config import StepConfig
from context_window import context_tokens, estimate_tokens
from conversation import (
    ANSWER_TOKENS, FIRST_LINE, TEMPLATE_TOKENS, _is_too_long, complete, finishes_input, prompt_text, shorten, typed_text,
)
from inference_retry import InferenceTarget, inference_target, run_inference, subject
from llamacpp_chat import AnswerTooLong
from model1 import Event, input_before, input_start

# The models find a few levels. This only stops one that never says "none", in
# each direction.
MAX_LEVELS = 6
# How much of the recording stands next to a description.
TEXT_CHARS = 70
# Small models lose track of very long lists, even when they would fit.
LONGEST_PART = 60
# A request that is too long is halved down to this many steps.
SMALLEST_PART = 4

_GROUP = re.compile(r"^[-*\s]*(?:\d+[.)]\s+)?(?P<text>\S.*?)\s*:?\s+(?P<first>\d+)\s*(?:to|-)\s*(?P<last>\d+)[\s.]*$", re.MULTILINE)
_REPEATED_KEY = re.compile(r"\[([^\[\]]+)\](?:\[\1\])+")


@dataclass(frozen=True)
class Step:
    """One line of the list: a leaf, or a branch once it has been found."""

    first: int  # Leaves, both included.
    last: int
    act: str
    summary: str
    # Only at the end of an input that has several steps: its first leaf, and the
    # whole text where that is certain.
    input_from: Optional[int] = None
    finished: Optional[str] = None


@dataclass(frozen=True)
class Branch:
    first: int
    last: int
    summary: str
    # Which request named it, for the Inference Inspector.
    idx: int


def leaf_step(position: int, event_xml: str, summary: str, input_from: Optional[int] = None, finished: Optional[str] = None) -> Step:
    """A leaf as the model reads it: who acts, how the text begins, the description.
    """
    typed, shown = [], []
    for element in etree.fromstring(event_xml).iter("user_input", "system_output"):
        (typed if element.tag == "user_input" else shown).append(html.unescape(element.text or ""))
    if any(typed):
        who = "person"
        text = "".join("[Enter]" if key and not key.strip("\r\n") else key for key in typed)
        text = _REPEATED_KEY.sub(lambda keys: f"[{keys[1]} x{len(keys[0]) // (len(keys[1]) + 2)}]", text)
    else:
        who = "program"
        text = next((line for line in "".join(shown).splitlines() if line.strip()), "")
    text = text.replace("\r", "").replace("\n", "[Enter]").rstrip() if who == "person" else text.strip()
    if len(text) > TEXT_CHARS:
        # The end of an input says whether it is finished.
        text = f"{text[:TEXT_CHARS - 20]}...{text[-17:]}" if who == "person" else f"{text[:TEXT_CHARS - 3]}..."
    return Step(position, position, f'{who} "{text}"', summary, input_from, finished)


def leaf_steps(events: Sequence[Event]) -> List[Step]:
    """The steps for all events that have a label."""
    steps = []
    for idx, event in enumerate(events):
        if event.summary_xml is None:
            continue
        xml = event.prompt_xml or event.xml
        begin = input_start(events, idx)
        if begin < idx and finishes_input(xml):
            steps.append(leaf_step(idx, xml, event.summary_xml, begin, typed_text(input_before(events, idx) + xml)))
        else:
            steps.append(leaf_step(idx, xml, event.summary_xml))
    return steps


def build_group_prompt(steps: Sequence[Step], within: Optional[str] = None) -> str:
    """Ask for groups of these steps; `within` names the group that holds all of them."""
    number = {step.first: FIRST_LINE + i for i, step in enumerate(steps)}
    lines = []
    for i, step in enumerate(steps):
        line = f"{FIRST_LINE + i}. {step.act} - {step.summary}"
        if step.input_from in number:
            line += f" (steps {number[step.input_from]} to {FIRST_LINE + i} are one input"
            line += f': "{shorten(step.finished, TEXT_CHARS)}")' if step.finished else ")"
        lines.append(" ".join(line.split("\n")))
    heading = f"### STEPS, number {FIRST_LINE} to number {FIRST_LINE + len(steps) - 1}"
    parts = [prompt_text("branches"), "\n".join((heading, *lines))]
    if within is not None:
        parts.append(
            f"All these steps are already one group: {within}\n"
            "Now find the smaller groups inside it. An input that was typed in several steps is such a group. "
            "Never write a group that holds all these steps."
        )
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


async def find_branches(
    leaves: Sequence[Step],
    client: httpx.AsyncClient,
    step: StepConfig,
    *,
    first_index: int,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    on_request: Optional[Callable[[str], Awaitable[None]]] = None,
    defer_long_retries: bool = False,
) -> AsyncIterator[Branch]:
    """Yield branches: first the big ones, then the smaller ones inside them.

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
                yield begin, stop, Branch(steps[begin].first, steps[stop].last, text, index)
            first, limit = next_first, len(steps)

    # What lies directly inside each branch, and how deep the branch is.
    inside: List[Tuple[Branch, List[Step], int]] = []
    steps = list(leaves)
    for level in range(1, MAX_LEVELS + 1):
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

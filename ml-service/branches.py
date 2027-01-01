"""Model 1, second question: which steps belong together?

Model 0 cuts a recording into small steps, the leaves. Model 1 describes each
leaf. Here it is asked for branches: annotations that cover several steps.

Two things are facts of the recording, and no model decides about them:
- An input that was typed with corrections. "ip an", Backspace, "ddr" are three
  leaves of one input, and it ends with Enter. It is a branch, and Model 1 only
  describes it.
- A command with everything that came of it, from one prompt to the next (see
  commands.py). A prompt that waits belongs to no command, so a branch never
  begins or ends with it: the work is over when the shell waits again.

First Model 1 looks into each command that is a long conversation, for example an
editor or a program that asks questions: it names it, says how it ended, and finds
smaller groups. Then it gets the list of commands and says which ones serve one
goal. There is no list of kinds of goals. In a goal with many commands it is asked
for smaller groups again.

A recording without a prompt has no commands. Then its steps are grouped.

With the name of a group Model 1 also says whether the person reached it. It sees
the outcomes of the steps (outcomes.py), so a name does not promise what failed.
"""

import json
import re
from dataclasses import dataclass, replace
from typing import AsyncIterator, Awaitable, Callable, Dict, List, Mapping, Optional, Sequence, Set, Tuple

import httpx

from commands import commands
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
# Upwards a small model soon only repeats names, so it is asked only twice, and
# the second time only when there are more goals than a reader can take in.
LEVELS_UP = 2
MANY = 8
# So many steps are easy to read one by one: an input, its output, perhaps a question and an answer.
FEW = 5
# From here on, the same input again and again is one line in the list for the model.
REPEATS = 3
# How much of the recording stands next to a description.
TEXT_CHARS = 70
# Small models lose track of very long lists, even when they would fit.
LONGEST_PART = 60
# A request that is too long is halved down to this many steps.
SMALLEST_PART = 4

# Whether a step or a goal worked; "unclear" when the recording does not show it.
OUTCOMES = ("success", "failure", "unclear")

_GROUP = re.compile(
    r"^[-*\s]*(?:\d+[.)]\s+)?(?P<text>\S.*?)\s*:?\s+(?P<first>\d+)\s*(?:to|-)\s*(?P<last>\d+)"
    rf"(?:[\s,;:.-]*(?P<outcome>{'|'.join(OUTCOMES)}))?[\s.]*$", re.MULTILINE | re.IGNORECASE,
)


@dataclass(frozen=True)
class Step:
    """One line of the list: a leaf, or a branch once it has been found."""

    first: int  # Leaves, both included.
    last: int
    act: str
    summary: str
    # What lies inside, when it is a command or a group.
    members: Tuple["Step", ...] = ()
    is_command: bool = False
    outcome: Optional[str] = None


@dataclass(frozen=True)
class Branch:
    first: int
    last: int
    summary: str
    # Which request named it, for the Inference Inspector.
    idx: int
    outcome: Optional[str] = None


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


def whole_inputs(events: Sequence[Event]) -> List[Step]:
    """The steps for all events that have a label, but an input with corrections is one step."""
    steps = leaf_steps(events)
    for first, last in corrected_inputs(events):
        inside = [step for step in steps if first <= step.first <= last]
        if inside:
            at = steps.index(inside[0])
            steps[at:at + len(inside)] = [Step(first, last, _whole_line(first, last, events), inside[-1].summary)]
    return steps


def _result(step: Step) -> str:
    return f"{'' if step.summary.endswith(('.', '!', '?')) else '.'} Result: {step.outcome}." if step.outcome else ""


def step_list(steps: Sequence[Step]) -> str:
    lines = [
        " ".join(f"{FIRST_LINE + i}. {step.act} - {step.summary}{_result(step)}".split("\n"))
        for i, step in enumerate(steps)
    ]
    return "\n".join((f"### STEPS, number {FIRST_LINE} to number {FIRST_LINE + len(steps) - 1}", *lines))


def command_steps(units: Sequence[Step], spans: Sequence[Tuple[int, int]]) -> List[Step]:
    """One step for each command. Its text says what was entered, and what came of it."""
    result = []
    for first, last in spans:
        members = tuple(unit for unit in units if first <= unit.first <= last)
        if not members:
            continue
        # What failed is said here too: the input alone does not show it.
        begin, rest = members[0], [
            shorten(unit.summary, TEXT_CHARS * 2) + (" (failure)" if unit.outcome == "failure" else "") for unit in members[1:]
        ]
        if len(rest) > 4:
            rest = [*rest[:2], f"[{len(rest) - 4} more]", *rest[-2:]]
        summary = f"{begin.summary}. Then: {'; '.join(rest)}" if rest else begin.summary
        result.append(Step(first, last, begin.act, summary, members, True, begin.outcome))
    return result


def join_repeats(units: Sequence[Step]) -> List[Step]:
    """One step for an input that is entered several times in a row, with the answers.

    A person presses the space bar 30 times to read a file. That is one line in the
    list, so that the model sees the whole command at once. The leaves stay as they are.
    """
    rounds: List[List[Step]] = []
    for unit in units:
        if unit.act.startswith("person ") or not rounds:
            rounds.append([])
        rounds[-1].append(unit)
    result: List[Step] = []
    position = 0
    while position < len(rounds):
        key = rounds[position][0].act
        end = position + 1
        while key.startswith("person ") and end < len(rounds) and rounds[end][0].act == key:
            end += 1
        if end - position < REPEATS:
            result.extend(rounds[position])
            position += 1
            continue
        members = tuple(unit for one in rounds[position:end] for unit in one)
        summary = f"{end - position} times in a row: {members[0].summary}"
        if len(members) > end - position:
            summary += f". The program each time: {rounds[position][1].summary if len(rounds[position]) > 1 else members[-1].summary}"
        result.append(Step(members[0].first, members[-1].last, key, summary, members, outcome=members[-1].outcome))
        position = end
    return result


def build_group_prompt(steps: Sequence[Step], within: Optional[str] = None, task: str = "") -> str:
    """Ask for groups of these steps; `within` names the group that holds all of them.

    Without it the model looks for whole goals.
    """
    parts = [prompt_text(task or ("branches" if within is None else "inside"))]
    if within is not None:
        parts.append(f"### THE {'COMMAND' if task == 'command' else 'GROUP'}\n{within}")
    parts.append(step_list(steps))
    return "\n\n".join((*parts, "Answer:"))


def read_groups(answer: str, count: int, *, longest: Optional[int] = None, shortest: int = 2) -> List[Tuple[int, int, str, Optional[str]]]:
    """The groups an answer names, as positions in the list, in order: first, last, name, outcome.

    What cannot be a group is left out: unknown numbers, or an overlap with a group
    named before. Groups with fewer than `shortest` or more than `longest` steps
    are left out too.
    """
    found: List[Tuple[int, int, str, Optional[str]]] = []
    for match in _GROUP.finditer(answer):
        first, last = int(match["first"]) - FIRST_LINE, int(match["last"]) - FIRST_LINE
        text = match["text"].strip()
        if not (0 <= first and last < count and shortest <= last - first + 1 <= (longest or count)):
            continue
        if any(first <= b and a <= last for a, b, _, _ in found):
            continue
        outcome = match["outcome"]
        found.append((first, last, text, outcome.lower() if outcome else None))
    return sorted(found)


def read_name(answer: str, count: int) -> Optional[Tuple[str, Optional[str]]]:
    """How the answer calls all steps together, and its outcome."""
    return next(((text, outcome) for _, _, text, outcome in read_groups(answer, count, shortest=count)), None)


def _that_fit(steps: Sequence[Step], first: int, room: int, within: Optional[str] = None) -> int:
    """End of the longest part from `first` whose prompt fits `room` tokens."""
    low, high = min(first + 1, len(steps)), min(first + LONGEST_PART, len(steps))
    while low < high:
        middle = (low + high + 1) // 2
        # The longest prompt of the three decides.
        if max(estimate_tokens(build_group_prompt(steps[first:middle], within, task)) for task in ("", "command")) <= room:
            low = middle
        else:
            high = middle - 1
    return low


def branch_line(branch: Branch) -> str:
    """One line of a job's result: `branch` holds the idx of its first and last event."""
    line = {"idx": branch.idx, "branch": [branch.first, branch.last], "summary": branch.summary}
    return json.dumps({**line, "outcome": branch.outcome} if branch.outcome else line)


def _same_words(one: str, other: str) -> bool:
    """Whether two names differ only in small things: capitals, "the", the order."""
    first, second = ({*re.findall(r"\w+", name.casefold())} - {"a", "an", "the", "of", "to", "and"} for name in (one, other))
    return first == second


class _Grouping:
    """Asks Model 1 for groups in lists of steps, one request after the other."""

    def __init__(
        self,
        client: httpx.AsyncClient,
        step: StepConfig,
        first_index: int,
        before_request: Optional[Callable[[], Awaitable[None]]],
        on_request: Optional[Callable[[str], Awaitable[None]]],
        defer_long_retries: bool,
    ) -> None:
        self.client = client
        # The same kind of task as finding events, where thinking made the answers worse.
        self.step = replace(step, max_tokens=ANSWER_TOKENS, allow_thinking=False)
        self.next_index = first_index
        self.before_request, self.on_request = before_request, on_request
        self.defer_long_retries = defer_long_retries

    async def ask(
        self, steps: Sequence[Step], within: Optional[str], purpose: str, *, task: str = "", shortest: int = 2,
    ) -> Tuple[Optional[Tuple[str, Optional[str]]], List[Tuple[int, int, str, Optional[str], int]]]:
        """The groups in one list: positions, name, outcome and request. With the task "command" also a name for all steps."""
        room = context_tokens() - self.step.max_tokens - TEMPLATE_TOKENS
        longest = None if within is None else len(steps) - 1  # The group that holds all these steps exists already.
        result: List[Tuple[int, int, str, Optional[str], int]] = []
        name: Optional[Tuple[str, Optional[str]]] = None
        first, limit = 0, len(steps)
        while first < len(steps):
            end = min(limit, _that_fit(steps, first, room, within))
            if end - first < shortest:
                first, limit = end, len(steps)
                continue
            if self.before_request:
                await self.before_request()
            if self.on_request:
                await self.on_request(purpose)
            index = self.next_index
            self.next_index += 1
            part = steps[first:end]
            names = subject.set(f"branches, {len(steps)} steps, {first + 1}-{end}")
            target = inference_target.set(InferenceTarget(event_index=index))
            # At most one line per step.
            request = replace(self.step, max_tokens=min(self.step.max_tokens, 60 + 28 * len(part)))
            try:
                answer = await run_inference(request, lambda: complete(
                    self.client, build_group_prompt(part, within, task), request, defer_long_retries=self.defer_long_retries,
                ))
            except (httpx.HTTPStatusError, RuntimeError) as error:
                partial = read_groups(error.partial, len(part), longest=longest, shortest=shortest) if isinstance(error, AnswerTooLong) else []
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

            groups = read_groups(answer, len(part), longest=longest, shortest=shortest)
            if task == "command":
                # The line for all steps of a part is a name, and no group: where the part ends says nothing.
                name = name or read_name(answer, len(part))
                groups = [group for group in read_groups(answer, len(part), longest=len(part) - 1, shortest=shortest)
                          if group[1] > group[0] or part[group[0]].members]
            # A group at the end of a part may go on in the next one: read it again.
            next_first = end
            if end < len(steps) and len(groups) > 1 and groups[-1][1] == len(part) - 1:
                next_first = first + groups.pop()[0]
            for begin, stop, text, outcome in groups:
                begin, stop = first + begin, first + stop
                # A group with the name of a group around or inside it says nothing new.
                known = [within or "", name[0] if name else "", *(member.summary for member in steps[begin:stop + 1] if member.act == "group")]
                if not any(_same_words(text, other) for other in known):
                    result.append((begin, stop, text, outcome, index))
            first, limit = next_first, len(steps)
        return name, result


async def find_groups(steps: Sequence[Step], asking: _Grouping) -> AsyncIterator[Branch]:
    """Yield what is inside of long commands, then the goals that these commands or steps serve.

    The long commands come first: whether an editor session worked is only known
    when all of it was read, and the goals need to know it.
    """
    found: List[Step] = list(steps)
    done: Set[Tuple[int, int]] = set()
    for at, command in enumerate(steps):
        if not command.is_command or len(command.members) <= FEW:
            continue
        begin = command.members[0]
        units = join_repeats(command.members)
        name, groups = await asking.ask(
            units, f"{command.act} - {begin.summary}", f"Looking into the command {command.act[:60]}", task="command", shortest=1,
        )
        if name:
            title, outcome = name[0], name[1] or command.outcome
            done.add((command.first, command.last))
            found[at] = replace(command, summary=title + command.summary[len(begin.summary):], outcome=outcome)
            yield Branch(command.first, command.last, title, asking.next_index - 1, outcome)
        for begin_at, stop, text, outcome, index in groups:
            yield Branch(units[begin_at].first, units[stop].last, text, index, outcome)

    goals: List[Tuple[Branch, Tuple[Step, ...]]] = []
    kind = "commands" if any(step.is_command for step in steps) else "annotations"
    for level in range(1, LEVELS_UP + 1):
        if level > 1 and len(found) <= MANY:
            break
        # One command can be a goal of its own, but a goal is not wrapped again.
        shortest = 1 if level == 1 and kind == "commands" else 2
        _, groups = await asking.ask(found, None, f"Grouping {len(found)} {kind}, level {level}", shortest=shortest)
        merged, position = [], 0
        for begin_at, stop, text, outcome, index in groups:
            members = tuple(found[begin_at:stop + 1])
            merged.extend(found[position:begin_at])
            position = stop + 1
            span = (members[0].first, members[-1].last)
            # Only one leaf: there is nothing to group. Or a long command, which has its name and result already.
            if span[0] == span[1] or span in done:
                merged.extend(members)
                continue
            branch = Branch(*span, text, index, outcome)
            merged.append(Step(*span, "group", text, members, outcome=outcome))
            goals.append((branch, members))
            done.add(span)
            yield branch
        found = merged + found[position:]
        if not groups:
            break

    inside = [(goal.summary, members, 1) for goal, members in goals]
    # Commands for which the model named no goal.
    inside.append(("", tuple(step for step in found if step.is_command), MAX_LEVELS))
    while inside:
        outer, members, depth = inside.pop(0)
        for command in (step for step in members if step.is_command and step.first < step.last):
            span = (command.first, command.last)
            if span not in done and (not outer or len(command.members) > FEW):
                done.add(span)
                yield Branch(*span, command.members[0].summary, asking.next_index, command.outcome)
                asking.next_index += 1
        limit = MANY if any(step.is_command for step in members) else FEW
        if not outer or len(members) <= limit or depth > MAX_LEVELS:
            continue
        _, groups = await asking.ask(members, outer, f'Looking for smaller groups inside "{outer}"')
        for begin_at, stop, text, outcome, index in groups:
            branch = Branch(members[begin_at].first, members[stop].last, text, index, outcome)
            # The commands in it were looked at above.
            smaller = tuple(replace(step, is_command=False) for step in members[begin_at:stop + 1])
            inside.append((text, smaller, depth + 1))
            yield branch


async def find_branches(
    events: List[Event],
    client: httpx.AsyncClient,
    step: StepConfig,
    *,
    first_index: Optional[int] = None,
    outcomes: Optional[Mapping[int, str]] = None,
    before_request: Optional[Callable[[], Awaitable[None]]] = None,
    on_request: Optional[Callable[[str], Awaitable[None]]] = None,
    defer_long_retries: bool = False,
) -> AsyncIterator[Branch]:
    """Yield all branches for events that have their labels.

    The requests are numbered from `first_index`, or after the events. `outcomes`
    holds what is known about single events, by their position.
    """
    first_index = len(events) if first_index is None else first_index
    known: Dict[int, str] = dict(outcomes or {})
    steps = [replace(one, outcome=known.get(one.last)) for one in leaf_steps(events)]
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
        branch = Branch(first, last, str(label["summary"]), whole.idx, known.get(last))
        yield branch
        at = next((i for i, one in enumerate(steps) if first <= one.first <= last), None)
        if at is not None:
            steps = [one for one in steps if not first <= one.first <= last]
            steps.insert(at, Step(first, last, _whole_line(first, last, events), branch.summary, outcome=branch.outcome))
    asking = _Grouping(client, step, first_index + len(inputs), before_request, on_request, defer_long_retries)
    async for branch in find_groups(command_steps(steps, commands(events)) or steps, asking):
        yield branch

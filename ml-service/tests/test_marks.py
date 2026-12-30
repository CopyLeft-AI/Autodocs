"""Errors of the person and their repair, named by Model 1."""

import asyncio
import re

import conversation
import httpx
import marks
import pytest
from branches import Step
from config import StepConfig
from llamacpp_chat import AnswerTooLong
from model1 import Event

STEP = StepConfig(step="annotate", backend="llamacpp", model="m", base_url="http://llama.test", max_tokens=2000, prompt_style="conversation")


def steps(actors):
    return [Step(n, n, f'{"person" if actor == "p" else "program"} "x"', f"Label {n}") for n, actor in enumerate(actors)]


@pytest.mark.parametrize("answer, found", [
    ('Wrong letter in "ip an": error 101, repair 102 to 103', {0: "error", 1: "repair", 2: "repair"}),
    ("1. No permission: Error 106, no repair.", {5: "error"}),
    # Only what the person did is marked, also when programs answer in between.
    ("Wrong argument: error 103 to 104, repair 105 to 107", {2: "error", 5: "repair", 6: "repair"}),
    # An error inside a repair stays an error, in any order.
    ("a: error 101, repair 102 to 103\nb: error 102, repair 103", {0: "error", 1: "error", 2: "repair"}),
    ("b: error 102, repair 103\na: error 101, repair 102 to 103", {0: "error", 1: "error", 2: "repair"}),
    # Nothing is repaired before it went wrong, and unknown numbers mean nothing.
    ("a: error 103, repair 101 to 102\nb: error 190, repair 191\nc: error 4, no repair", {2: "error"}),
    # A step cannot repair itself.
    ("a: error 103, repair 103 to 103", {}),
    ("none", {}),
    ("There are no errors in steps 101 to 107.", {}),
])
def test_answers_become_marks(answer, found):
    assert marks.read_marks(answer, steps("pppoopp")) == found


def test_the_examples_in_the_prompt_are_read_as_written():
    text = conversation.prompt_text("marks")
    found = []
    for listed, answer in re.findall(r"### EXAMPLE \d\n(.*?)\n\nAnswer:\n(.*?)(?:\n\n|\Z)", text, re.S):
        numbers = re.findall(r"^(\d+)\. (person|program) ", listed, re.M)
        assert [int(number) for number, _ in numbers] == list(range(1, len(numbers) + 1))
        moved = re.sub(r"(?<=[r ])(\d+)(?=,| to|$)", lambda m: str(int(m[1]) + 100), answer, flags=re.M)
        found.append(marks.read_marks(moved, steps("p" if actor == "person" else "o" for _, actor in numbers)))
    assert found == [{1: "error", 2: "repair", 3: "repair", 6: "error", 9: "repair", 10: "repair", 11: "repair", 13: "error"}, {}]


def test_the_steps_that_delete_are_named():
    listed = [Step(n, n, act, "x") for n, act in enumerate(['person "nslo"', 'person "[Backspace x5]"', 'program "[Backspace]"', 'person "ls[Enter]"'])]
    assert marks.build_marks_prompt(listed).endswith("### STEPS THAT DELETE TEXT\n102\n\nAnswer:")
    assert marks.build_marks_prompt(listed[2:]).endswith("### STEPS THAT DELETE TEXT\nnone\n\nAnswer:")


def ask(count, answer, monkeypatch):
    seen = []

    async def fake(client, prompt, step, **_):
        numbers = re.findall(r"^\d+\. person \"k(\d+)", prompt.rpartition("### STEPS, number ")[2], re.M)
        seen.append((int(numbers[0]), int(numbers[-1])))
        result = answer(seen, len(numbers))
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(marks, "complete", fake)
    events = [Event(n, f'<event><user_input timestamp="1">k{n}</user_input></event>', 0, f"Label {n}") for n in range(count)]
    return asyncio.run(marks.find_marks(events, None, STEP, first_index=count)), seen


def test_a_long_list_is_read_in_parts_that_overlap(monkeypatch):
    (found, requests), seen = ask(100, lambda seen, count: "x: error 155, no repair" if len(seen) == 1 else "x: error 105, repair 106", monkeypatch)
    assert seen == [(0, 59), (50, 99)] and requests == 2
    assert found == {54: "error", 55: "repair"}, "The second part sees the repair"


def test_a_part_that_is_too_long_is_halved(monkeypatch):
    def answer(seen, count):
        return AnswerTooLong("x: error 101, no repair") if count > 20 else "none"

    (found, requests), seen = ask(30, answer, monkeypatch)
    assert seen[:2] == [(0, 29), (0, 14)] and seen[-1][1] == 29 and requests == len(seen)
    assert found == {}


def test_other_failures_are_raised(monkeypatch):
    request = httpx.Request("POST", "http://llama.test")
    failure = httpx.HTTPStatusError("no", request=request, response=httpx.Response(404, request=request))
    with pytest.raises(httpx.HTTPStatusError):
        ask(5, lambda *_: failure, monkeypatch)


def test_a_deletion_that_was_passed_over_is_asked_again(monkeypatch):
    asked = []

    async def fake(client, prompt, step, **_):
        listed = prompt.rpartition("### STEPS, number ")[2]
        asked.append(re.findall(r'^\d+\. person "(.*?)"', listed, re.M))
        return "none" if len(asked) == 1 else "Wrong text: error 103, repair 104 to 105"

    monkeypatch.setattr(marks, "complete", fake)
    keys = ["a", "b", "c", "wrong", "[Backspace]", "right", "d", "e", "f"]
    events = [Event(n, f'<event><user_input timestamp="1">{key}</user_input></event>', 0, "x") for n, key in enumerate(keys)]
    found, requests = asyncio.run(marks.find_marks(events, None, STEP, first_index=9))
    assert asked[1] == keys[1:8] and requests == len(asked) == 2
    assert found == {3: "error", 4: "repair", 5: "repair"}

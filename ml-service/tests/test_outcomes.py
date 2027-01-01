"""What worked and what failed, judged by Model 1."""

import asyncio
import json
import re

import conversation
import httpx
import pytest

import branches
import outcomes
from config import StepConfig
from llamacpp_chat import AnswerTooLong
from model1 import Event

STEP = StepConfig(step="annotate", backend="llamacpp", model="m", base_url="http://llama.test", max_tokens=2000, prompt_style="conversation")


def event(n, kind, text, label):
    name = {"i": "user_input", "o": "system_output"}[kind]
    xml = f'<event><{name} timestamp="{n}">{text}</{name}></event>'
    return Event(n, xml, 0, label, prompt_xml=xml, program="bash" if text == "$ " else "ping")


def session():
    """A prompt, an input with a correction, an answer, and again."""
    parts = [("o", "$ ", "Wait"), ("i", "pnig", "Type 'pnig'"), ("i", "[Backspace]" * 3, "Delete"), ("i", "ing box\n", "Ping box"),
             ("o", "0 received\n", "Show that no answer came"), ("o", "$ ", "Wait"),
             ("i", "ls\n", "List the files"), ("o", "notes\n", "Show one file"), ("o", "$ ", "Wait")]
    return [event(n, *part) for n, part in enumerate(parts)]


def find(events, answer, monkeypatch, step=STEP):
    asked = []

    async def complete(_client, prompt, _step, **_):
        asked.append(prompt)
        result = answer(prompt)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(outcomes, "complete", complete)
    found, requests = asyncio.run(outcomes.find_outcomes(events, None, step, first_index=50))
    assert requests == len(asked)
    return found, asked


def judged(prompt):
    return [int(n) for n in re.findall(r"^\d+", prompt.rpartition("### STEPS TO JUDGE")[2], re.M)]


@pytest.mark.parametrize("answer, expected", [
    ("101: no answer came, failure\n102: all is good, Success.", {0: "failure", 1: "success"}),
    ("- 101. it says success, but nothing was done, failure", {0: "failure"}),
    ("103: nobody knows, unclear\n103: success", {2: "unclear"}),
    # Numbers nobody asked for, and lines without an outcome, mean nothing.
    ("7: good, success\n140: good, success\n101: it went on\nEverything was a success", {}),
])
def test_answers_become_outcomes(answer, expected):
    assert outcomes.read_outcomes(answer, [0, 1, 2]) == expected


def test_the_example_in_the_prompt_is_read_as_written():
    example = conversation.prompt_text("outcomes").rpartition("### EXAMPLE")[2]
    wanted = judged(example.rpartition("Answer:")[0])
    moved = re.sub(r"^(\d+):", lambda m: f"{int(m[1]) + 100}:", example.rpartition("Answer:\n")[2], flags=re.M)
    assert list(outcomes.read_outcomes(moved, [n - 1 for n in wanted])) == [n - 1 for n in wanted]


def test_each_finished_step_gets_an_outcome(monkeypatch):
    """The corrected input counts once, at its last event; a prompt has none."""
    found, asked = find(session(), lambda prompt: "\n".join(f"{n}: reason, {'failure' if n in (102, 103) else 'success'}" for n in judged(prompt)), monkeypatch)
    assert found == {3: "failure", 4: "failure", 6: "success", 7: "success"}
    assert judged(asked[0]) == [103, 102, 106, 105]  # The answer of the program first.
    assert 'person "ping box[Enter]"' in asked[0] and "pnig" not in asked[0]
    assert json.loads(outcomes.outcomes_line(50, found)) == {"idx": 50, "outcomes": [[3, "failure"], [4, "failure"], [6, "success"], [7, "success"]]}


def order(*parts):
    events = [event(n, *part, "label") for n, part in enumerate(parts)]
    steps = branches.whole_inputs(events)
    answered = outcomes.answers_to(steps, events)
    return sorted(range(len(steps)), key=lambda i: (answered.get(i, (i,))[0], -i)), {i: answer for i, (_, answer) in answered.items()}


def test_an_input_is_judged_after_everything_that_answers_it():
    # Packets go out, the person stops, and only then it is clear that nothing came back.
    assert order(("o", "$ "), ("i", "ping box\n"), ("o", "PING box\n"), ("i", "[Ctrl+C]"), ("o", "0 received\n"), ("o", "$ ")) == ([0, 2, 4, 3, 1, 5], {1: 4, 3: 4})
    # A wrong password: the question comes back, so the first try is over there. The second try has no answer.
    assert order(
        ("o", "$ "), ("i", "vault\n"), ("o", "Password: "), ("i", "[Hidden]\n"), ("o", "Sorry\n"), ("o", "Password: "), ("i", "[Hidden]\n"), ("o", "$ "),
    ) == ([0, 2, 4, 3, 5, 6, 1, 7], {1: 6, 3: 4, 6: None})
    # In an editor the question after `activate` is no answer yet, the crash is. Opening it only shows that it waits.
    assert order(
        ("o", "$ "), ("i", "edit\n"), ("o", "&gt; "), ("i", "set a\n"), ("o", "&gt; "), ("i", "save\n"), ("o", "Saved\n"), ("o", "&gt; "),
        ("i", "activate\n"), ("o", "Password: "), ("i", "[Hidden]\n"), ("o", "Crash\n"), ("o", "$ "),
    ) == ([0, 2, 1, 3, 4, 6, 5, 7, 9, 11, 10, 8, 12], {1: 2, 3: None, 5: 6, 8: 11, 10: 11})
    # A recording that ends, and one without any prompt.
    assert order(("o", "$ "), ("i", "sleep 9\n")) == ([0, 1], {1: None})
    assert order(("i", "a\n"), ("o", "b\n"), ("i", "c\n")) == ([1, 0, 2], {0: 1, 2: None})


def test_the_answer_stands_beside_the_input(monkeypatch):
    _, asked = find(session(), lambda prompt: "\n".join(f"{n}: good, success" for n in judged(prompt)), monkeypatch)
    assert asked[0].endswith('''### STEPS TO JUDGE
103
102, answered by 103: "Show that no answer came"
106
105, answered by 106: "Show one file"

Answer:''')
    _, asked = find(session()[:7], lambda prompt: "\n".join(f"{n}: good, success" for n in judged(prompt)), monkeypatch)
    assert "105, no answer, the recording ends here\n" in asked[0]


def test_what_the_model_passes_over_is_asked_once_more(monkeypatch):
    found, asked = find(session(), lambda prompt: f"{judged(prompt)[0]}: good, success", monkeypatch)
    assert [len(judged(prompt)) for prompt in asked] == [4, 3]
    assert found == {3: "success", 4: "success"}  # Nothing is made up for the others.


def test_long_recordings_are_asked_in_parts_that_end_with_a_command(monkeypatch):
    parts = [part for n in range(60) for part in (("o", "$ ", "Wait"), ("i", f"ls {n}\n", "List"), ("o", "notes\n", "Show a file"))]
    events = [event(n, *part) for n, part in enumerate(parts)]
    found, asked = find(events, lambda prompt: "\n".join(f"{n}: good, success" for n in judged(prompt)), monkeypatch)
    assert len(found) == 120 and len(asked) > 1


@pytest.mark.parametrize("error", [AnswerTooLong("101: good, success\n102: go"), httpx.HTTPStatusError("too long", request=httpx.Request("POST", "http://x"), response=httpx.Response(400))])
def test_a_request_that_is_too_long_loses_nothing(monkeypatch, error):
    first = [error]
    found, _ = find(session(), lambda prompt: first.pop() if first else "\n".join(f"{n}: good, success" for n in judged(prompt)), monkeypatch)
    assert sorted(found) == [3, 4, 6, 7]


def test_goals_are_named_with_the_outcomes_in_sight(monkeypatch):
    asked = []

    async def complete(_client, prompt, _step, **_):
        asked.append(prompt)
        return "Find out whether box answers: 101 to 102, failure"

    async def label(*_, **__):
        return {"summary": "Ping box, after a typing error", "depth": 0}

    monkeypatch.setattr(branches, "complete", complete)
    monkeypatch.setattr(branches, "annotate_one", label)

    async def run():
        known = {3: "failure", 4: "failure", 6: "success"}
        return [branch async for branch in branches.find_branches(session(), None, STEP, outcomes=known)]

    found = {(one.first, one.last): one.outcome for one in asyncio.run(run())}
    assert "Show that no answer came (failure). Result: failure." in asked[0] and "Show one file. Result: success." in asked[0]
    # The input with its correction has the outcome of its last event; the goal has its own.
    assert found == {(1, 3): "failure", (1, 7): "failure"}
    assert json.loads(branches.branch_line(branches.Branch(1, 7, "x", 9, "failure")))["outcome"] == "failure"
    assert "outcome" not in json.loads(branches.branch_line(branches.Branch(1, 7, "x", 9)))

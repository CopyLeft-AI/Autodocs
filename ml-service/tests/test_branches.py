"""Model 1 groups events into branches, and branches into bigger ones."""

import asyncio
import json
import re
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dev"))

import branches
import conversation
import dummy_inference
from config import StepConfig
from job_runner import JobRunner
from job_store import JobStore
from llamacpp_chat import AnswerTooLong

STEP = StepConfig(step="annotate", backend="llamacpp", model="m", base_url="http://llama.test",
                  request_retries=0, prompt_style="conversation", allow_thinking=True)


def event(*parts):
    """('i', key) and ('o', text) as one event."""
    names = {"i": "user_input", "o": "system_output"}
    inner = "".join(f'<{names[kind]} timestamp="{n}">{text}</{names[kind]}>' for n, (kind, text) in enumerate(parts))
    return f"<event>{inner}</event>"


def leaves(count):
    return [branches.Step(i, i, f'program "text {i}"', f"Description {i}") for i in range(count)]


def numbers(prompt):
    return [int(n) for n in re.findall(r"^(\d+)\. ", prompt.rpartition("### STEPS, number ")[2], re.M)]


def grouped(prompt):
    """Whether the list, not the examples, has a group already."""
    return "group - " in prompt.rpartition("### STEPS, number ")[2]


def grouping(on_request=None):
    return branches._Grouping(None, STEP, 100, None, on_request, False)


def find(steps, answer, monkeypatch, **changes):
    asked = []

    async def fake(client, prompt, step, **_):
        asked.append((prompt, step))
        result = answer(prompt)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(branches, "complete", fake)

    async def run():
        return [b async for b in branches.find_groups(steps, grouping(**changes))]

    return asyncio.run(run()), asked


def test_an_input_with_corrections_is_a_branch_and_one_step_of_the_list(monkeypatch):
    parts = [
        [("o", "$ ")], [("i", k) for k in "ip an"], [("i", "[Backspace]")], [("i", k) for k in "ddr\n"],
        [("o", "\n1: lo: &lt;UP&gt;\n")], [("o", "$ ")], [("i", k) for k in "ls\n"],
        [("i", "[Up]"), ("o", "ls")], [("i", "[Backspace]")], [("i", "\n")],
    ]
    events = [branches.Event(n, event(*part), 0, f"Label {n}") for n, part in enumerate(parts)]
    assert branches.corrected_inputs(events) == [(1, 3), (7, 9)]
    seen, asked = [], []

    async def label(given, upto, client, step, **_):
        seen.append((len(given), given[upto].idx, given[upto].xml.count("<user_input")))
        return {"depth": 0, "summary": f"Input {len(seen)}"}

    async def fake(client, prompt, step, **_):
        asked.append(prompt)
        return "Check the network: 101 to 101" if len(asked) == 1 else "none"

    monkeypatch.setattr(branches, "annotate_one", label)
    monkeypatch.setattr(branches, "complete", fake)

    async def run():
        return [b async for b in branches.find_branches(events, None, STEP)]

    found = asyncio.run(run())
    assert [(b.first, b.last, b.summary, b.idx) for b in found] == [
        (1, 3, "Input 1", 10), (7, 9, "Input 2", 11), (1, 4, "Check the network", 12),
        # The model named no goal for this command.
        (6, 9, "Label 6", 13)]
    # Its label is made like every other one: from what came before, and the whole input.
    assert seen == [(2, 10, 10), (8, 11, 3)]
    assert '101. person "ip addr[Enter]" - Input 1. Then: Label 4\n102. person "ls[Enter]" - Label 6. Then: Input 2\n' in asked[0]
    # The prompt that waits is in no step.
    assert "Label 0" not in asked[0] and "Label 5" not in asked[0]


def test_smaller_groups_are_looked_for_inside_a_big_one(monkeypatch):
    # What the real model does: it names whole tasks at once.
    def answer(prompt):
        within = re.search(r"### THE GROUP\n(.*)\n\n### STEPS, number ", prompt)
        if within is None:
            return "none" if grouped(prompt) else "Check the network: 101 to 104\nSet up the wifi: 106 to 111"
        return {
            "Set up the wifi": "Add the connection: 101 to 104\nTurn it on: 105 to 106",
        }[within[1]]

    purposes = []

    async def on_request(purpose):
        purposes.append(purpose)

    found, asked = find(leaves(12), answer, monkeypatch, on_request=on_request)
    assert [(b.first, b.last, b.summary) for b in found] == [
        (0, 3, "Check the network"), (5, 10, "Set up the wifi"), (5, 8, "Add the connection"), (9, 10, "Turn it on")]
    assert "101. program \"text 5\"" in asked[1][0], "Only the steps of the group are listed"
    # Four steps are easy to read, so nobody asks what is inside.
    assert len(asked) == 2 and purposes[1] == 'Looking for smaller groups inside "Set up the wifi"'


def test_a_model_that_never_stops_looking_inside_is_stopped(monkeypatch):
    def answer(prompt):
        if "\n\n### STEPS, number " not in prompt.partition("### THE GROUP\n")[2]:
            return "none" if grouped(prompt) else "All: 101 to 130"
        return f"Less than {numbers(prompt)[-1]}: 101 to {numbers(prompt)[-1] - 1}"

    found, _ = find(leaves(31), answer, monkeypatch)
    assert len(found) == 1 + branches.MAX_LEVELS


def test_a_list_that_is_too_long_is_read_in_parts(monkeypatch):
    size = 400

    def answer(prompt):
        seen = numbers(prompt)
        if grouped(prompt):
            return "none"
        # Pairs that do not start at the beginning of every part.
        position = {n: int(re.search(rf"^{n}\. .*Description (\d+)$", prompt, re.M)[1]) for n in seen}
        return "\n".join(f"Pair: {n} to {n + 1}" for n in seen[:-1] if position[n] % 2 == 0)

    found, asked = find(leaves(size), answer, monkeypatch)
    assert [(b.first, b.last) for b in found] == [(i, i + 1) for i in range(0, size, 2)]
    assert len([1 for prompt, _ in asked if not grouped(prompt)]) >= size // branches.LONGEST_PART
    assert all(conversation.estimate_tokens(prompt) + step.max_tokens < 6144 for prompt, step in asked)


def test_a_group_at_the_end_of_a_part_is_read_again(monkeypatch):
    monkeypatch.setattr(branches, "_that_fit", lambda steps, first, room, within=None: min(first + 6, len(steps)))
    size = 9

    def answer(prompt):
        shown = [int(n) for n in re.findall(r"Description (\d+)$", prompt, re.M)]
        if grouped(prompt):
            return "none"
        # Real groups: 0 to 2 and 3 to 7. The first part shows only 0 to 5.
        spans = [(max(a, shown[0]), min(b, shown[-1])) for a, b in ((0, 2), (3, 7)) if a <= shown[-1] and b >= shown[0]]
        return "\n".join(f"G: {101 + a - shown[0]} to {101 + b - shown[0]}" for a, b in spans)

    found, _ = find(leaves(size), answer, monkeypatch)
    assert [(b.first, b.last) for b in found] == [(0, 2), (3, 7)]


def test_only_possible_groups_are_read():
    answer = """Here are the groups:
- Type "ls": 101 to 102
2. Copy 3 to 4 files: 103-105
Overlap: 105 to 106
One step: 107 to 107
Unknown: 108 to 140
From the example: 2 to 4, success
Last. 109 to 110 - Failure."""
    assert branches.read_groups(answer, 10) == [(0, 1, 'Type "ls"', None), (2, 4, "Copy 3 to 4 files", None), (8, 9, "Last.", "failure")]
    assert branches.read_groups("none", 10) == []


def test_a_model_that_always_finds_something_is_stopped(monkeypatch):
    found, asked = find(leaves(200), lambda _: "Two: 101 to 102", monkeypatch)
    assert len(found) <= len(asked) <= branches.MAX_LEVELS * 4


@pytest.mark.parametrize("error", [AnswerTooLong(""), httpx.HTTPStatusError("too long", request=httpx.Request("POST", "http://x"), response=httpx.Response(400))])
def test_a_request_that_is_too_long_is_halved(monkeypatch, error):
    def answer(prompt):
        if len(numbers(prompt)) > 5:
            return error
        return "none" if grouped(prompt) else "Two: 101 to 102"

    found, _ = find(leaves(8), answer, monkeypatch)
    assert [(b.first, b.last) for b in found][:2] == [(0, 1), (4, 5)]


def test_an_answer_that_is_cut_off_is_continued(monkeypatch):
    def answer(prompt):
        seen = numbers(prompt)
        if grouped(prompt):
            return "none"
        lines = [f"Two: {n} to {n + 1}" for n in seen[:-1:2]]
        return AnswerTooLong("\n".join(lines[:4])) if len(lines) > 4 else "\n".join(lines)

    found, _ = find(leaves(20), answer, monkeypatch)
    assert [(b.first, b.last) for b in found] == [(i, i + 1) for i in range(0, 20, 2)]


def test_long_texts_are_cut_and_repeated_keys_counted():
    line = branches._act(event(*[("i", "[Backspace]")] * 7, ("o", "x")))
    assert line == 'person "[Backspace x7]"'
    long = branches._act(event(*[("i", k) for k in "a" * 300 + "\n"]))
    assert len(long) < 100 and long.endswith('[Enter]"')


@pytest.mark.parametrize("name, expected", [
    ("branches", [[(0, 0), (1, 5), (6, 6), (7, 8)], [(0, 2)]]),
    ("command", [[(0, 5)], [(0, 3)]]),
    ("inside", [[(0, 1), (3, 4)], [(1, 2), (3, 4)], []]),
])
def test_the_examples_in_the_prompts_are_read_as_written(name, expected):
    examples = re.findall(r"### EXAMPLE \d\n(.*?)\n\nAnswer:\n(.*?)(?:\n\n|\Z)", conversation.prompt_text(name), re.S)
    groups = []
    for steps, answer in examples:
        count = len(re.findall(r"^\d+\. ", steps, re.M))
        moved = re.sub(r"(\d+) to (\d+)(, \w+)$", lambda m: f"{int(m[1]) + 100} to {int(m[2]) + 100}{m[3]}", answer, flags=re.M)
        found = branches.read_groups(moved, count, shortest=1)
        assert all(outcome in branches.OUTCOMES for *_, outcome in found)
        groups.append([(a, b) for a, b, *_ in found])
    assert groups == expected


def test_a_group_that_only_repeats_a_name_is_left_out(monkeypatch):
    def answer(prompt):
        if "\n\n### STEPS, number " in prompt.partition("### THE GROUP\n")[2]:
            return "check the network: 101 to 102"
        return "Check the network: 101 to 104" if grouped(prompt) else "Check the network: 101 to 103"

    found, _ = find(leaves(6), answer, monkeypatch)
    assert [(b.first, b.last) for b in found] == [(0, 2)]


def test_an_input_that_was_never_finished_is_no_branch_by_itself():
    parts = [["l"], ["[Backspace]"], ["l", "s"], ["[Ctrl+C]"]]
    events = [branches.Event(n, event(*[("i", key) for key in part]), 0, "x") for n, part in enumerate(parts)]
    assert branches.corrected_inputs(events) == []


def session(*rows):
    """Events for rows such as "bash|$ |Label": a program with what it shows, or "|keys|Label" for the person."""
    events = []
    for n, row in enumerate(rows):
        program, text, label = row.split("|")
        text = text.replace("\\n", "\n")
        parts = [("o", text)] if program else [("i", key) for key in re.findall(r"\[\w+\]|.", text, re.S)]
        events.append(branches.Event(n, event(*parts), 0, label, program=program or "bash"))
    return events


UPGRADE = session(
    "bash|box:~# |Wait", "|apt update\n|Update the lists", "apt|Hit:1\nAll read.\n|Show the lists", "bash|box:~# |Wait",
    "|apt upgrade\n|Start the upgrade", "apt|217 packages\n|Show the plan", "apt|Continue? [y/N] |Ask", "|y\n|Agree",
    "apt|Get:1\\nGet:2\\n|Show the download", "apt|Setting up\nError: no space\n|Show an error", "bash|box:/tmp# |Wait", "|true\n|Do nothing", "bash|box:~# |Wait")


def test_a_command_goes_from_one_prompt_to_the_next():
    from commands import commands, prompts
    # A question of apt is no prompt. A prompt in another folder is one.
    assert prompts(UPGRADE) == [0, 3, 10, 12]
    assert commands(UPGRADE) == [(1, 2), (4, 9), (11, 11)]
    # Nobody knows the programs, then the same row counts.
    for one in (unnamed := session(*["?|$ |Wait", "|ls\n|List", "?|a\nb\n|Show", "?|$ |Wait", "|x\n|Run", "?|> |Ask", "|q\n|Quit"])):
        one.program = "unknown"
    assert commands(unnamed) == [(1, 2), (4, 6)]
    assert commands(session("|ls\n|List", "ls|a\n|Show")) == []
    # What stands on the screen before the first prompt is no command, but it is not lost.
    assert commands(session("motd|Welcome\nto box\n|Greet", "bash|$ |Wait", "|ls\n|List")) == [(0, 0), (2, 2)]


def test_no_branch_begins_or_ends_with_a_prompt_that_waits(monkeypatch):
    asked = []

    async def fake(client, prompt, step, **_):
        asked.append(prompt)
        if "### THE COMMAND\n" in prompt.rpartition("### EXAMPLE")[2] and "THE COMMAND\nperson \"apt upgrade" in prompt:
            return "Upgrade until the disk is full: 101 to 106\nAgree to continue: 103 to 104"
        return "Upgrade all packages: 101 to 103"

    monkeypatch.setattr(branches, "complete", fake)

    async def run():
        return [b async for b in branches.find_branches(UPGRADE, None, STEP)]

    found = asyncio.run(run())
    # The long command first: the goals are named with its result in sight.
    assert [(b.first, b.last, b.summary, b.idx) for b in found] == [
        (4, 9, "Upgrade until the disk is full", 13), (6, 7, "Agree to continue", 13), (1, 11, "Upgrade all packages", 14)]
    assert '102. person "apt upgrade[Enter]" - Upgrade until the disk is full. Then: Show the plan; Ask; [1 more]; Show the download; Show an error\n103. person "true[Enter]" - Do nothing' in asked[1]


def test_a_goal_that_is_one_command_is_one_branch(monkeypatch):
    async def fake(client, prompt, step, **_):
        if "THE COMMAND\nperson \"apt" in prompt:
            return "Upgrade the packages of the system: 101 to 106\nAgree to continue: 103 to 104"
        return "Read the lists: 101 to 101\nUpgrade: 102 to 102\nNothing: 103 to 103"

    monkeypatch.setattr(branches, "complete", fake)

    async def run():
        return [b async for b in branches.find_branches(UPGRADE, None, STEP)]

    # "true" is a single leaf, which needs no branch.
    assert [(b.first, b.last, b.summary) for b in asyncio.run(run())] == [
        (4, 9, "Upgrade the packages of the system"), (6, 7, "Agree to continue"), (1, 2, "Read the lists")]


def test_a_goal_knows_how_a_long_command_ended(monkeypatch):
    """The input opened the editor, and then the program crashed: the look into the command decides."""
    asked = []

    async def fake(client, prompt, step, **_):
        asked.append(prompt)
        return "Upgrade until the disk is full: 101 to 106, failure" if "THE COMMAND\nperson \"apt" in prompt else "Upgrade: 102 to 102, success"

    monkeypatch.setattr(branches, "complete", fake)

    async def run():
        return [b async for b in branches.find_branches(UPGRADE, None, STEP, outcomes={4: "success", 9: "failure"})]

    found = {(b.first, b.last): (b.summary, b.outcome) for b in asyncio.run(run())}
    assert found[4, 9] == ("Upgrade until the disk is full", "failure")
    assert "Show an error (failure). Result: failure." in asked[1]


def test_a_long_command_without_a_name_keeps_its_first_label(monkeypatch):
    async def fake(client, prompt, step, **_):
        return "none" if "THE COMMAND\nperson" in prompt else "Upgrade all packages: 101 to 103, success"

    monkeypatch.setattr(branches, "complete", fake)

    async def run():
        return [(b.first, b.last, b.summary) async for b in branches.find_branches(UPGRADE, None, STEP)]

    assert asyncio.run(run()) == [(1, 11, "Upgrade all packages"), (4, 9, "Start the upgrade")]


def pager(rounds, keys=" "):
    """A command that opens a pager, in which the person goes on page by page."""
    rows = ["bash|$ |Wait", "|[Up]show log\n|Recall the previous command", "less|page 0\n:|Show the log"]
    for n in range(rounds):
        rows += [f"|{keys}|Move forward one page", f"less|page {n}\n:|Show the log"]
    return session(*rows, "|b|Move back one page", "less|page 7\n:|Show the log", "|q|Quit less", "bash|$ |Wait")


def test_the_same_input_again_and_again_is_one_line_in_the_list():
    units = branches.leaf_steps(pager(30))[1:-1]
    joined = branches.join_repeats(units)
    assert [(step.first, step.last) for step in joined] == [(1, 1), (2, 2), (3, 62), (63, 63), (64, 64), (65, 65)]
    assert joined[2].summary == "30 times in a row: Move forward one page. The program each time: Show the log"
    assert branches.join_repeats(branches.leaf_steps(pager(2))) == branches.leaf_steps(pager(2))


def test_a_long_command_gets_one_name_and_no_groups_by_accident(monkeypatch):
    asked = []

    async def fake(client, prompt, step, **_):
        asked.append(prompt)
        count = len(re.findall(r"^\d+\. ", prompt.rpartition("### STEPS")[2], re.M))
        if "### THE COMMAND\nperson" in prompt:
            return f"Read the log page by page: 101 to {100 + count}\nGo forward to the end: 103 to 103\nNothing: 102 to 102"
        return "Look for errors: 101 to 101"

    monkeypatch.setattr(branches, "complete", fake)

    async def run(events):
        return [(b.first, b.last, b.summary) async for b in branches.find_branches(events, None, STEP)]

    assert asyncio.run(run(pager(60))) == [(1, 125, "Read the log page by page"), (3, 122, "Go forward to the end")]
    assert len(asked) == 2
    # Different keys each time: the list is long and is asked for in parts. The name of a part is no group.
    asked.clear()
    mixed = session("bash|$ |Wait", "|less a\n|Open a", "less|a\n:|Show", *(row for n in range(45) for row in (f"|{'fb'[n % 2]}|Move", "less|a\n:|Show")), "bash|$ |Wait")
    found = asyncio.run(run(mixed))
    assert len(asked) > 2
    assert not any(last - first > 40 and first > 1 for first, last, _ in found), found


def run_job(tmp_path, monkeypatch, group_response):
    from test_conversation import SESSION, recording
    monkeypatch.setenv("LLM_BACKEND", "llamacpp")
    monkeypatch.setenv("LLAMACPP_BASE_URL", "http://llama.test")
    monkeypatch.setenv("AUTODOCS_PROMPT_STYLE", "conversation")
    cast, _ = recording(*SESSION)

    def handler(request):
        body = json.loads(request.content)
        prompt = body["messages"][0]["content"]
        if dummy_inference.asks_for_list(prompt):
            return group_response(prompt)
        if dummy_inference.SPLIT_TASK in prompt:
            return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": dummy_inference.split_answer(prompt)}}]})
        packet = {"choices": [{"delta": {"content": '{"annotation": "Label", "depth": 0}'}, "finish_reason": "stop"}]}
        return httpx.Response(200, text=f"data: {json.dumps(packet)}\n\ndata: [DONE]\n\n")

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda: client(transport=httpx.MockTransport(handler)))

    async def scenario():
        store = JobStore(str(tmp_path))
        job_id = str(uuid4())
        await store.create(job_id, "branches", cast)
        runner = JobRunner(store)
        await runner.start()
        try:
            await asyncio.wait_for(runner.queue.join(), timeout=10)
        finally:
            await runner.stop()
        return await store.status(job_id)

    status = asyncio.run(scenario())
    assert status["status"] == "completed", status
    lines = [json.loads(line) for line in status["result"]["content"]]
    return status, [line for line in lines if "xml" in line], [line for line in lines if "branch" in line]


def test_a_job_returns_its_branches_after_its_events(tmp_path, monkeypatch):
    status, events, found = run_job(tmp_path, monkeypatch, lambda prompt: httpx.Response(
        200, json={"choices": [{"finish_reason": "stop", "message": {"content": dummy_inference.list_answer(prompt)}}]}))
    assert found and all(line["idx"] >= len(events) and line["branch"][0] < line["branch"][1] < len(events) for line in found)
    assert status["stages"][-1]["detail"] == f"Marked 1 error. 0 of 5 steps failed. Grouped the annotations into {len(found)} branches."
    marked, = [line for line in map(json.loads, status["result"]["content"]) if "marks" in line]
    assert marked == {"idx": len(events), "marks": [[4, "error"], [5, "repair"], [6, "repair"]]}
    assert len({line["idx"] for line in [*events, marked]}) == len(events) + 1 and marked["idx"] < min(line["idx"] for line in found)


def test_a_failure_while_grouping_keeps_the_events(tmp_path, monkeypatch):
    status, events, found = run_job(tmp_path, monkeypatch, lambda prompt: httpx.Response(404))
    # The input with a correction needs no grouping, so it is there.
    assert events and [line["branch"] for line in found] == [[4, 6]]
    assert "branches are incomplete" in status["stages"][-1]["detail"]
    assert "marks for errors are incomplete" in status["stages"][-1]["detail"]

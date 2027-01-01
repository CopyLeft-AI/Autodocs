"""Prompt style "conversation": one request covers many lines of a recording."""

import html
import asyncio
import json
import re
import sys
from pathlib import Path
from uuid import uuid4

import httpx
import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "dev"))

import config
import conversation
import dummy_inference
import model0
import model1
import parser0
import reading
from llamacpp_chat import AnswerTooLong
from config import ConfigError, StepConfig, empty_file_config, resolve
from job_runner import JobRunner
from job_store import JobStore

PROMPT = "\x1b[?2004hdemo@test:~$ "


def step(name="boundaries", **changes):
    values = dict(step=name, backend="llamacpp", model="m", base_url="http://llama.test",
                  request_retries=0, prompt_style="conversation")
    return StepConfig(**{**values, **changes})


def recording(*turns):
    """Cast text and the lines that begin a segment. Turns: (text the person enters, program outputs)."""
    events, starts = [["o", PROMPT]], [0]
    for text, outputs in turns:
        before = None
        for key in text + "\r":
            # Typing, deleting and typing again are three segments; Enter belongs to the last one.
            if before is None or key != "\r" and (key == "\x7f") != (before == "\x7f"):
                starts.append(len(events))
            before = key
            echo = {"\r": "\r\n\x1b[?2004l\r", "\x7f": "\b\x1b[K"}.get(key, key)
            events += [["i", key], ["o", echo]]
        for number, output in enumerate((*outputs, PROMPT)):
            # The output begins with the line break that Enter causes.
            starts.append(len(events) - (number == 0))
            events.append(["o", output])
    lines = [json.dumps([round(0.5 + n * 0.1, 3), *event]) for n, event in enumerate(events)]
    return "\n".join([json.dumps({"version": 2, "width": 80, "height": 24}), *lines]), starts


def chunks_of(cast):
    return model0.extract_chunks(parser0.cast_to_xml(cast, strip_controls=True))


def starts_of(answer, lines, first, end):
    return [start.line for start in conversation.read_segments(answer, lines, first, end)]


def split(chunks, answer, monkeypatch, **changes):
    """Run the splitting with `answer(prompt)` as the model; return starts and prompts."""
    prompts = []

    async def fake(client, prompt, step, **_):
        prompts.append(prompt)
        result = answer(prompt)
        if isinstance(result, Exception):
            raise result
        return result

    monkeypatch.setattr(conversation, "complete", fake)

    async def run():
        return [d async for d in model0.stream_boundary_decisions(chunks, None, step=step(**changes))]

    decisions = asyncio.run(run())
    assert [i for i, _, _ in decisions] == list(range(len(chunks))), "Every line exactly once, in order"
    assert [c for _, c, _ in decisions] == list(chunks)
    return [i for i, _, new in decisions if new], prompts


SESSION = (("ls", ["\x1b[0m\x1b[01;34msrc\x1b[0m\r\n"]), ("cd srx\x7fc", []), ("cat a.txt", ["hello\r\n"]))


def test_segments_are_found_in_one_request(monkeypatch):
    cast, expected = recording(*SESSION)
    starts, prompts = split(chunks_of(cast), dummy_inference.split_answer, monkeypatch)
    assert starts == expected
    assert len(prompts) == 1
    assert "### RECORDING, line 101 to line" in prompts[0]
    assert "[01;34m" not in prompts[0] and "[?2004" not in prompts[0]


def test_long_recordings_are_read_in_parts_with_the_same_result(monkeypatch):
    cast, expected = recording(*SESSION * 12)
    chunks = chunks_of(cast)
    monkeypatch.setenv("AUTODOCS_CONTEXT_TOKENS", "5000")
    starts, prompts = split(chunks, dummy_inference.split_answer, monkeypatch)
    assert len(prompts) >= 3
    assert starts == expected
    room = 5000 - conversation.ANSWER_TOKENS
    assert all(conversation.estimate_tokens(prompt) <= room for prompt in prompts)


def test_a_segment_longer_than_one_part_stays_one_segment(monkeypatch):
    output = [f"line {n} of a very long build output\r\n" for n in range(400)]
    events = [["o", PROMPT], ["i", "make\r"], ["o", "make\r\n"], *(["o", text] for text in output), ["o", PROMPT]]
    cast = "\n".join([json.dumps({"version": 2}), *(json.dumps([n / 10, *e]) for n, e in enumerate(events))])
    monkeypatch.setenv("AUTODOCS_CONTEXT_TOKENS", "5000")

    def answer(prompt):
        # The model always names the first line of what it sees, as models do.
        lines = re.findall(r'line="(\d+)">(.*)', prompt.rpartition("### RECORDING, line ")[2])
        named = [lines[0][0]] + [n for n, text in lines[1:] if text.startswith("make")][:1]
        named += [n for (_, before), (n, text) in zip(lines, lines[1:]) if "line 0 of" in text or "demo@" in text]
        return "\n".join(f'x: "y" on line {n}' for n in dict.fromkeys(named))

    starts, prompts = split(chunks_of(cast), answer, monkeypatch)
    assert len(prompts) == 1 and "[399 more rows that begin with \"line\"]" in prompts[0]
    assert starts == [0, 1, 2, 403]


def test_the_rest_is_read_again_when_the_model_stops_early(monkeypatch):
    cast, expected = recording(*SESSION)

    def stops_early(prompt):
        return "\n".join(dummy_inference.split_answer(prompt).splitlines()[:4])

    starts, prompts = split(chunks_of(cast), stops_early, monkeypatch)
    assert starts == expected
    assert len(prompts) > 1


@pytest.mark.parametrize("problem", [
    AnswerTooLong("half an ans"),
    httpx.HTTPStatusError("too long", request=httpx.Request("POST", "http://llama.test"), response=httpx.Response(400)),
    "I cannot do that.",
])
def test_a_part_that_fails_is_halved(monkeypatch, problem):
    cast, expected = recording(*SESSION * 2)

    def answer(prompt):
        return problem if prompt.rpartition("### RECORDING, line ")[2].count(' line="') > 12 else dummy_inference.split_answer(prompt)

    starts, prompts = split(chunks_of(cast), answer, monkeypatch)
    assert len(prompts) > 1
    assert starts == expected


def test_the_segments_of_an_answer_that_is_too_long_are_kept(monkeypatch):
    cast, expected = recording(*SESSION * 3)
    calls = []

    def answer(prompt):
        text = dummy_inference.split_answer(prompt)
        calls.append(re.search(r"line (\d+) to", prompt.rpartition("### RECORDING, ")[2])[1])
        return AnswerTooLong("\n".join(text.splitlines()[:8]) + "\nbash: wai") if len(calls) == 1 else text

    starts, prompts = split(chunks_of(cast), answer, monkeypatch)
    assert starts == expected and len(prompts) == 2


def test_skipped_lines_at_the_beginning_are_asked_again(monkeypatch):
    chunks = chunks_of(recording(*SESSION * 3)[0])
    _, expected = recording(*SESSION * 3)
    skip = [True]

    def answer(prompt):
        text = dummy_inference.split_answer(prompt)
        if skip.pop() if skip else False:
            return "\n".join(text.splitlines()[-2:])  # The model saw only the end.
        return text

    starts, prompts = split(chunks, answer, monkeypatch)
    assert starts == expected
    assert len(prompts) == 3 and len(prompts[1]) < len(prompts[0])


def test_a_model_that_keeps_skipping_lines_does_not_stop_the_job(monkeypatch):
    chunks = chunks_of(recording(*SESSION * 3)[0])
    starts, _ = split(chunks, lambda prompt: dummy_inference.split_answer(prompt).splitlines()[-1], monkeypatch)
    assert starts[0] == 0 and len(starts) > 1


def test_a_useless_answer_is_an_error_not_a_guess(monkeypatch):
    cast, _ = recording(*SESSION)
    with pytest.raises(RuntimeError, match="named no segment in lines 1 to"):
        split(chunks_of(cast), lambda prompt: "Sorry.", monkeypatch)


def test_other_errors_are_not_hidden(monkeypatch):
    cast, _ = recording(*SESSION)
    with pytest.raises(RuntimeError, match="returned no chat text"):
        split(chunks_of(cast), lambda prompt: RuntimeError("llama.cpp returned no chat text"), monkeypatch)


def test_control_codes_before_the_first_text_are_no_segment(monkeypatch):
    cast = "\n".join(json.dumps(x) for x in (
        {"version": 2}, [0.1, "o", "\x1b[?2004h"], [0.2, "o", "demo@test:~$ "], [1.0, "i", "l"], [1.1, "o", "l"],
    ))
    starts, _ = split(chunks_of(cast), dummy_inference.split_answer, monkeypatch)
    assert starts == [0, 2]


PASTE = "cat > x.sh <<'EOF'\r" + "".join(f"echo 'line {n} of a pasted script'\r" for n in range(300)) + "EOF"


def pasted_recording():
    events = [["o", PROMPT], ["i", f"\x1b[200~{PASTE}\x1b[201~"], ["o", "\x1b[7m" + PASTE.replace("\r", "\r\n") + "\x1b[27m"],
              ["i", "\r"], ["o", "\r\n\x1b[?2004l\r"], ["o", PROMPT]]
    return "\n".join([json.dumps({"version": 2}), *(json.dumps([n / 10, *event]) for n, event in enumerate(events))])


def test_a_pasted_script_is_short_enough_to_be_copied():
    chunks = chunks_of(pasted_recording())
    lines = reading.read_lines([chunk.text for chunk in chunks])
    prompt = conversation.build_split_prompt(lines, 0, len(lines))
    recording_part = prompt.rpartition("### RECORDING, line ")[2]
    assert len(recording_part) < 1500
    assert "cat &gt; x.sh" in recording_part and "EOF[Enter]</user_input>" in recording_part
    assert "characters left out" in recording_part and "[200~" not in recording_part
    typed = conversation.typed_text(parser0.cast_to_xml(pasted_recording(), strip_controls=True))
    assert typed.startswith("cat > x.sh <<'EOF'\necho 'line 0") and typed.endswith("EOF") and len(typed) < 300


def test_a_model_that_never_stops_costs_little_and_its_segments_count(monkeypatch):
    cast, _ = recording(("ls", ["a\r\n"]))
    limits = []

    async def endless(client, prompt, step, **_):
        limits.append(step.max_tokens)
        raise AnswerTooLong(dummy_inference.split_answer(prompt) + "\nx: \"y\" on line 10")

    monkeypatch.setattr(conversation, "complete", endless)

    async def run():
        return [i async for i, _, new in model0.stream_boundary_decisions(chunks_of(cast), None, step=step()) if new]

    assert asyncio.run(run()) == [0, 1, 6, 8]
    assert max(limits) <= 200 + 40 * 9


@pytest.mark.parametrize("answer, label", [
    ('{"input": "ls", "annotation": "List files", "depth": 0}\n{"input": "ls", "annot', "List files"),
    ('{"input": "ls ls ls ls ls', "No label: the model gave no usable answer."),
])
def test_an_endless_label_does_not_fail_the_job(monkeypatch, answer, label):
    limits = []

    async def endless(client, prompt, step, **_):
        limits.append(step.max_tokens)
        raise AnswerTooLong(answer)

    monkeypatch.setattr(model1, "generate", endless)
    event = model1.Event(0, event_of(*"ls\r"))
    assert asyncio.run(model1.annotate_one([event], 0, None, step("annotate", max_tokens=2000))) == {"depth": 0, "summary": label}
    assert set(limits) == {conversation.LABEL_TOKENS}
    with pytest.raises(AnswerTooLong):
        asyncio.run(model1.annotate_one([event], 0, None, step("annotate", max_tokens=2000, prompt_style="trained")))


def lines_of(*parts):
    """("i", keys) gives one key and its echo each, ("o", text) one output."""
    texts = []
    for kind, value in parts:
        for one in (value if kind == "i" else [value]):
            texts += [f"<user_input>{html.escape(one)}</user_input>"] if kind == "i" else []
            echo = "" if one.startswith("[") else html.escape(one)
            texts += [f"<system_output>{echo if kind == 'i' else html.escape(value)}</system_output>"]
    return reading.read_lines(texts)


def shown(*parts):
    return [("i" if line.person else "o", line.start, line.text) for line in lines_of(*parts)]


def test_everything_done_without_a_change_is_one_line():
    keys = [*"ip an", "[Backspace]", *"ddr", "\n"]
    assert shown(("o", "$ "), ("i", keys), ("o", "1: lo\n"), ("o", "$ ")) == [
        ("o", 0, "$ "), ("i", 1, "ip an"), ("i", 11, "[Backspace]"), ("i", 13, "ddr[Enter]"), ("o", 20, "1: lo"), ("o", 22, "$ ")]
    assert shown(("i", [*"nslo", *["[Backspace]"] * 5, "\n"])) == [("i", 0, "nslo"), ("i", 8, "[Backspace x5][Enter]")]
    assert shown(("i", [*"ls", "[Left]", "[Left]", "x", "[Ctrl+C]"])) == [
        ("i", 0, "ls"), ("i", 4, "[Left x2]"), ("i", 8, "x"), ("i", 10, "[Ctrl+C]")]
    assert shown(("i", "\n\n")) == [("i", 0, "[Enter]"), ("i", 2, "[Enter]")]


@pytest.mark.parametrize("pairs, expected", [
    # After [Tab] and [Up] the program writes into the line itself.
    ([("n", "n"), ("m", "m"), ("[Tab]", "cli "), ("\n", "\n")], [(True, "nm[Tab]{cli }[Enter]")]),
    ([("[Up]", "ls -l"), ("[Up]", "ip addr"), ("\n", "\n")], [(True, "[Up]{ls -l}[Up]{ip addr}[Enter]")]),
    # A program that lists the possible words is speaking.
    ([("c", "c"), ("[Tab]", "\ncat  cd\n$ c")], [(True, "c[Tab]"), (False, "cat  cd\n$ c")]),
    # The input line is drawn again, also in the middle of a line.
    ([("3", "calc> 3"), ("*", "calc> 3*"), ("[Backspace]", "calc> 3")], [(True, "3*"), (True, "[Backspace]")]),
    ([("[Left]", ""), ("u", "uwifi"), ("p", "pwifi")], [(True, "[Left]"), (True, "up")]),
    # No echo, or an answer to a single key.
    ([("s", ""), ("e", ""), ("\n", "\n")], [(True, "se[Enter]")]),
    ([("y", "Overwritten."), ("q", "\n")], [(True, "y"), (False, "Overwritten."), (True, "q")]),
    ([("[Ctrl+C]", "^C\n--- statistics ---")], [(True, "[Ctrl+C]"), (False, "--- statistics ---")]),
    ([("make\n", "make\n")], [(True, "make[Enter]")]),
    ([("[Ctrl+C]", "^C\n")], [(True, "[Ctrl+C]")]),
    # Nobody reads these keys. The sign for the last one stands before an output.
    ([("[Up]", "^[[A"), ("[Down]", "^[[B"), ("[Up]", "^[[A64 bytes\n")], [(True, "[Up][Down][Up]{^[[A}"), (False, "64 bytes")]),
])
def test_only_echoes_are_left_out(pairs, expected):
    texts = [f"<{name}>{html.escape(value)}</{name}>" for key, echo in pairs for name, value in (("user_input", key), ("system_output", echo))]
    assert [(line.person, line.text) for line in reading.read_lines(texts)] == expected


def test_line_numbers_are_read_strictly():
    lines = lines_of(*[(kind, f"text {n}\n") for n in range(10) for kind in "oi"])
    answer = 'a: "copied\nwith a line break" on line 101\nb: "on line 105" on line 103.\nc: "x" on line 7\nd: "y" on line 999'
    assert starts_of(answer, lines, 0, 20) == [0, 2]
    assert starts_of(answer, lines, 5, 20) == [5, 7]


def test_the_text_decides_when_the_number_is_of_a_line_next_to_it():
    lines = lines_of(("o", "$ "), ("i", [*"ip an", "[Backspace]", *"ddr", "\n"]), ("o", "1: lo: <UP>\n"), ("o", "$ "))
    assert starts_of('x: "ddr" on line 102', lines, 0, len(lines)) == [3]
    assert starts_of('x: "1: lo: &lt;UP" on line 104', lines, 0, len(lines)) == [4]
    # Not when two lines fit, or none: then the number counts.
    assert starts_of('x: "$ " on line 104', lines, 0, len(lines)) == [3]
    assert starts_of('x: "$ " on line 103', lines, 0, len(lines)) == [2]
    assert starts_of('x: "ip addr" on line 102', lines, 0, len(lines)) == [1]


def test_a_program_that_says_nothing_is_no_segment():
    lines = lines_of(("i", "y\n"), ("o", "$ "), ("i", "\n"))
    answer = 'a: "y" on line 101\nb: "" on line 102\nc: "[Enter]" on line 103'
    assert starts_of(answer, lines, 0, len(lines)) == [0, 2]


def test_model_0_does_not_think_in_this_style(monkeypatch):
    seen = []

    async def answer(client, prompt, step, **options):
        seen.append((step.allow_thinking, step.output_tokens))
        return dummy_inference.split_answer(prompt)

    monkeypatch.setattr(conversation, "complete", answer)
    chunks = chunks_of(recording(*SESSION)[0])
    thinking = step("boundaries", allow_thinking=True, thinking_tokens=500)

    async def split():
        return [i async for i, _, new in model0.stream_boundary_decisions(chunks, None, step=thinking) if new]

    assert asyncio.run(split())
    assert seen and all(not thinks and tokens <= conversation.ANSWER_TOKENS for thinks, tokens in seen)


def test_both_models_get_the_same_beginning():
    cast, _ = recording(*SESSION)
    chunks = chunks_of(cast)
    event = model1.Event(idx=0, xml="<event>raw [0m</event>", prompt_xml="<event>readable</event>")
    second = model1.instruction_for(step("annotate"), model1.make_flush_package([event], 0), False)
    lines = reading.read_lines([chunk.text for chunk in chunks])
    first = conversation.build_split_prompt(lines, 0, len(lines))
    assert first.startswith(conversation.prompt_text("common"))
    assert second.startswith(conversation.prompt_text("common"))
    assert "readable" in second and "raw" not in second
    assert "at most 50 words" in second and "{WORDS}" not in second


def test_model_1_reads_what_is_open_in_words_not_as_a_number():
    events = [model1.Event(0, "a", 0, "List files"), model1.Event(1, "b", -1, "Start Python"),
              model1.Event(2, "c", -1, "Open help"), model1.Event(3, "d", -2, "Read"), model1.Event(4, "e", 1, "Close help"),
              model1.Event(5, "f", 5, "Leave everything"), model1.Event(6, "g")]
    assert [model1.still_open(events, n) for n in range(7)] == [
        "nothing", "nothing", "Start Python", "Start Python > Open help", "Start Python > Open help", "Start Python", "nothing"]
    prompt = model1.instruction_for(step("annotate"), model1.make_flush_package(events, 2), False)
    assert "  <still_open>Start Python</still_open>" in prompt and "curr_depth" not in prompt
    trained = model1.instruction_for(step("annotate", prompt_style="trained"), model1.make_flush_package(events, 2), False)
    assert "  <curr_depth>-1</curr_depth>" in trained and "<still_open>" not in trained


def event_of(*keys):
    """These keys, each with an echo: what is typed without one counts as hidden."""
    lines = [json.dumps(entry) for n, key in enumerate(keys) for entry in ([n / 10, "i", key], [n / 10 + 0.01, "o", key if len(key) > 1 else "."])] + [json.dumps([9, "o", "no key"])]
    return parser0.cast_to_xml("\n".join(['{"version": 2}', *lines]), strip_controls=True)


@pytest.mark.parametrize("keys, text", [
    ("cat nots\x7fes.txt\r", "cat notes.txt"),
    ("tido\x7f\x7f\x7f\x7f\x7f\x7fls\r", "ls"),
    ("a < b & c > d\r", "a < b & c > d"),
    (["ls -la\r"], "ls -la"),
    (["l", "s", "\x1b[D", "x", "\r"], None),
    (["\x1b[A", "\r"], None),
    (["c", "d", "\t", "\r"], None),
    (["\x1b[200~ls\rpwd\x1b[201~", "\r"], "ls\npwd"),
    (["[", "A", "]", "\r"], "[A]"),
    (["l", "s", "\x15", "p", "s", "\r"], None),
    (["l", "x", "\b", "s", "\r"], None),
    ("nslo\x7f\x7f\x7f\x7f\x7fip addr\r", "ip addr"),
    (["c", "d", "\x03"], None),
    (["\r"], None),
    ([], None),
])
def test_typed_text_is_joined_only_when_it_is_certain(keys, text):
    assert conversation.typed_text(event_of(*keys)) == text


@pytest.mark.parametrize("sent, shown", [
    ("\x7f", "[Backspace]"), ("\x1b[A", "[Up]"), ("\x1bOB", "[Down]"), ("\x1b[1;5C", "[Ctrl+Right]"), ("\x1b[3~", "[Delete]"),
    ("\x1b[15~", "[F5]"), ("\x1bOP", "[F1]"), ("\x1b[Z", "[Shift+Tab]"), ("\t", "[Tab]"), ("\x03", "[Ctrl+C]"), ("\x1b", "[Esc]"),
    ("\x1bb", "[Alt+b]"), ("\x1d", "[Ctrl+]]"), ("\x1b[A\x1b[A", "[Up][Up]"), ("a\x7f", "a[Backspace]"),
    ("[A", "[A"), ("a\tb", "a\tb"), ("\x1b[200~a\x1b[201~", "a"),
    # Answers of the terminal to a program are no keys.
    ("\x1b[24;80R", ""), ("\x1b[?62;c", ""), ("\x1b]11;rgb:0000/0000/0000\x07", ""),
])
def test_special_keys_have_names(sent, shown):
    assert parser0.name_keys(parser0.PASTE_MARK_RE.sub("", sent)) == shown
    if "[" in shown and shown != "[A":
        assert "".join(parser0.KEY_NAME_RE.findall(shown)) == shown.removeprefix("a")


def test_names_of_keys_are_only_for_the_conversation_style():
    lines = ['{"version": 2}', json.dumps([0.1, "i", "\x1b[A"]), json.dumps([0.2, "i", "\x03"])]
    assert [e.text for e in parser0.parse_recording(lines, strip_controls=True)] == ["[Up]", "[Ctrl+C]"]
    assert [e.text for e in parser0.parse_recording(lines)] == ["[A", ""]


def test_the_example_for_model_0_is_correct():
    """The answer names every line of the person, and each text begins its line."""
    example = conversation.prompt_text("model0").partition("### EXAMPLE OF A WHOLE RECORDING\n")[2]
    lines_part, _, answer = example.partition("### CORRECT ANSWER FOR THIS EXAMPLE\n")
    found = re.findall(r'<(\w+) line="(\d+)">(.*?)</\1>', lines_part, re.S)
    assert [int(number) for _, number, _ in found] == list(range(1, len(found) + 1))
    lines = [reading.Line(i, kind == "user_input", html.unescape(text)) for i, (kind, _, text) in enumerate(found)]
    named = re.findall(r'^[^"]+: "(.*)" on line (\d+)$', answer, re.M)
    assert len(named) == len(answer.splitlines())
    # A second segment of the same line begins with one of its rows.
    for text, number in named:
        assert any(conversation._begins_with(row, text) for row in lines[int(number) - 1].text.splitlines()), text
    numbers = [int(number) - 1 for _, number in named]
    assert numbers == sorted(numbers) and set(numbers) == set(range(len(lines)))
    who = re.findall(r"^([^:]+): ", answer, re.M)
    assert [name == "person" for name in who] == [lines[number].person for number in numbers]
    assert all(conversation.program_name(name) == name for name in who if name != "person")


def test_model_1_gets_the_typed_text():
    event = model1.Event(0, event_of(*"df\r"))
    package = model1.make_flush_package([event], 0)
    assert "<typed>df</typed>" in model1.instruction_for(step("annotate"), package, False).rpartition("<inputs>")[2]
    assert "<typed>" not in model1.instruction_for(step("annotate", prompt_style="trained"), package, False)


def test_model_1_sees_the_line_before_and_after_a_correction():
    def inputs(events, idx, style="conversation"):
        package = model1.make_flush_package(events, idx)
        return model1.instruction_for(step("annotate", prompt_style=style), package, False).rpartition("<inputs>")[2]

    def person(idx, keys, summary="x"):
        text = "".join(f"<user_input>{html.escape(key)}</user_input>" for key in keys)
        return model1.Event(idx, f"<event>{text}</event>", 0, summary)

    program = model1.Event(3, "<event><system_output>x</system_output></event>", 0, "Show")
    events = [person(0, "ip an"), person(1, ["[Backspace]"]), person(2, "ddr\n"), program, person(4, "ls\n")]
    assert "<line_before>" not in inputs(events, 0) and "<typed>ip an</typed>" in inputs(events, 0)
    assert "<line_before>ip an</line_before>\n  <line_after>ip a</line_after>" in inputs(events, 1)
    assert "<line_before>ip a</line_before>\n  <line_after>ip addr</line_after>" in inputs(events, 2)
    assert "<line_before>" not in inputs(events, 4) and "<line_before>" not in inputs(events, 2, "trained")
    # After [Up] nobody knows the line, so nothing is claimed.
    assert "<line_before>" not in inputs([person(0, ["[Up]"]), person(1, ["[Backspace]"])], 1)
    # All deleted is known: an empty line.
    assert "<line_before>ab</line_before>\n  <line_after></line_after>" in inputs([person(0, "ab"), person(1, ["[Backspace]"] * 2)], 1)


def test_the_answer_of_model_1_is_understood():
    answer = '{"input": "df", "annotation": "Check free disk space", "listens": "shell", "depth": 0}'
    assert model1.parse_depth_summary_pairs(answer) == [(0, "Check free disk space")]


@pytest.mark.parametrize("style, penalty", [("trained", 1.2), ("conversation", 1.0)])
def test_the_model_may_repeat_what_it_reads(style, penalty):
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        if "options" in seen[-1]:
            return httpx.Response(200, json={"message": {"content": "answer"}})
        packet = {"choices": [{"delta": {"content": "answer"}, "finish_reason": "stop"}]}
        return httpx.Response(200, text=f"data: {json.dumps(packet)}\n\ndata: [DONE]\n\n")

    async def ask(backend):
        async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
            return await model1.generate(client, "prompt", step("annotate", backend=backend, prompt_style=style))

    assert [asyncio.run(ask(backend)) for backend in ("llamacpp", "ollama")] == ["answer", "answer"]
    assert (seen[0]["repeat_penalty"], seen[1]["options"]["repeat_penalty"]) == (penalty, penalty)


# --- control codes ---------------------------------------------------------

@pytest.mark.parametrize("raw, shown", [
    ("\x1b[0m\x1b[01;34msrc\x1b[0m\r\n", "src\n"),
    ("\x1b[?25l\x1b[5D\x1b[1;35m>>> \x1b[0m17\x1b[6D\x1b[?12l\x1b[?25h\x1b[6C", ">>> 17"),
    ("\x1b]0;demo@test: ~\x07demo@test:~$ ", "demo@test:~$ "),
    ("\x1b]8;;http://x\x1b\\link\x1b]8;;\x1b\\", "link"),
    ("\x1b(B\x1b=\x1b>ok [0m] [K", "ok [0m] [K"),
])
def test_only_control_codes_are_left_out(raw, shown):
    root = parser0.parse_recording(['{"version": 2}', json.dumps([0.1, "o", raw])], strip_controls=True)
    assert root[0].text.replace("\r\n", "\n") == shown


def test_a_code_cut_in_two_is_left_out_and_lines_stay_in_step():
    lines = ['{"version": 2}', json.dumps([0.1, "o", "a\x1b[01;"]), json.dumps([0.2, "i", "k"]), json.dumps([0.3, "o", "34mb"])]
    assert [e.text for e in parser0.parse_recording(lines, strip_controls=True)] == ["a", "k", "b"]
    assert [e.text for e in parser0.parse_recording(lines)] == ["a[01;", "k", "34mb"], "The trained style is unchanged"


# --- setting ---------------------------------------------------------------

def test_the_trained_style_is_the_default_and_both_steps_follow_the_setting(monkeypatch):
    assert {s.prompt_style for s in resolve(empty_file_config()).steps.values()} == {"trained"}
    monkeypatch.setenv("AUTODOCS_PROMPT_STYLE", "conversation")
    assert {s.prompt_style for s in resolve(empty_file_config()).steps.values()} == {"conversation"}
    stored = {**empty_file_config(), "processing": {"promptStyle": "trained"}}
    assert resolve(stored).prompt_style == "trained", "The settings page wins"
    monkeypatch.setenv("AUTODOCS_PROMPT_STYLE", "poem")
    with pytest.raises(ConfigError, match="AUTODOCS_PROMPT_STYLE"):
        resolve(empty_file_config())


def test_the_api_shows_and_checks_the_setting():
    config.update_file_config({"processing": {"promptStyle": "conversation"}})
    view = config.public_view(config.read_file_config())
    assert view["processing"]["effective"]["promptStyle"] == "conversation"
    assert view["schema"]["promptStyles"] == ["trained", "conversation"]
    with pytest.raises(ConfigError, match="must be one of"):
        config.update_file_config({"processing": {"promptStyle": "poem"}})


# --- whole job -------------------------------------------------------------

def test_a_job_splits_labels_and_keeps_the_original_events(tmp_path, monkeypatch):
    monkeypatch.setenv("LLM_BACKEND", "llamacpp")
    monkeypatch.setenv("LLAMACPP_BASE_URL", "http://llama.test")
    monkeypatch.setenv("AUTODOCS_PROMPT_STYLE", "conversation")
    cast, expected = recording(*SESSION)
    seen = []

    def handler(request):
        body = json.loads(request.content)
        prompt = body["messages"][0]["content"]
        seen.append(prompt)
        if dummy_inference.asks_for_list(prompt):
            return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": "none"}}]})
        if not body["stream"]:
            assert body["max_tokens"] <= conversation.ANSWER_TOKENS
            return httpx.Response(200, json={"choices": [{"finish_reason": "stop", "message": {"content": dummy_inference.split_answer(prompt)}}]})
        packet = {"choices": [{"delta": {"content": '{"input": "", "annotation": "Label", "depth": 0}'}, "finish_reason": "stop"}]}
        return httpx.Response(200, text=f"data: {json.dumps(packet)}\n\ndata: [DONE]\n\n")

    client = httpx.AsyncClient
    monkeypatch.setattr(httpx, "AsyncClient", lambda: client(transport=httpx.MockTransport(handler)))

    async def scenario():
        store = JobStore(str(tmp_path))
        job_id = str(uuid4())
        await store.create(job_id, "conversation", cast)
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
    events = [line for line in lines if "xml" in line]
    assert len(events) == len(expected)
    assert sum(prompt.count("SPLIT THE RECORDING") for prompt in seen) == 1
    assert "[01;34msrc" in events[2]["xml"], "Stored events keep what the terminal received"
    assert not any("[01;34msrc" in prompt for prompt in seen)


def test_the_prompt_after_an_editor_is_a_line_of_its_own():
    lines = reading.read_lines([
        "<system_output>box:~# </system_output>", "<user_input>vi\n</user_input>", "<system_output>text\n~\n</system_output>",
        "<user_input>[Ctrl+X]</user_input>", "<system_output>box:~# </system_output>",
        "<user_input>[Up]</user_input>", "<system_output>vi</system_output>"])
    assert [(line.person, line.text) for line in lines] == [
        (False, "box:~# "), (True, "vi[Enter]"), (False, "text\n~"), (True, "[Ctrl+X]"), (False, "box:~# "), (True, "[Up]{vi}")]


def test_the_row_at_the_beginning_always_comes_from_the_program_at_the_beginning(monkeypatch):
    cast, _ = recording(*SESSION)
    chunks = model0.extract_chunks(parser0.cast_to_xml(parser0.separate_last_rows(cast), strip_controls=True))
    lines = reading.read_lines([chunk.text for chunk in chunks])
    home = [line.start for line in lines if line.text.strip() == lines[0].text.strip()]

    async def fake(client, prompt, step, **_):
        # The model takes the name of the computer for a program.
        return re.sub("^dummysh:", "faiserver:", dummy_inference.split_answer(prompt), flags=re.M)

    monkeypatch.setattr(conversation, "complete", fake)

    step = StepConfig(step="boundaries", backend="llamacpp", model="m", base_url="http://llama.test", max_tokens=32)

    async def named(program):
        return [chunk.program async for i, chunk, new in conversation.stream_split_decisions(chunks, None, step, program=program) if new and i in home[1:]]

    assert set(asyncio.run(named("bash"))) == {"bash"} and len(home) > 2
    assert set(asyncio.run(named(None))) == {"faiserver"}


def test_the_prompt_after_an_interrupted_command_begins_after_the_sign_for_the_key():
    lines = reading.read_lines([
        "<system_output>box:~# </system_output>", "<user_input>apt update\n</user_input>", "<system_output>0% [Working]</system_output>",
        "<user_input>[Ctrl+C]</user_input>", "<system_output>^C\n</system_output>", "<system_output>box:~# </system_output>"])
    assert [(line.start, line.text) for line in lines] == [
        (0, "box:~# "), (1, "apt update[Enter]"), (2, "0% [Working]"), (3, "[Ctrl+C]"), (5, "box:~# ")]


def test_a_label_is_never_taken_from_unfinished_thinking(monkeypatch):
    """While thinking, a model quotes the examples of the prompt. They are no answer."""
    quoted = 'The example says {"annotation": "Delete the wrong \'g\'", "depth": 0}, but here'
    asked = []

    async def fake(client, instruction, step, **_):
        asked.append(step.allow_thinking)
        if step.allow_thinking:
            raise AnswerTooLong(quoted)
        return '{"annotation": "Move down one line in less", "depth": 1}'

    monkeypatch.setattr(model1, "generate", fake)
    step = StepConfig(step="annotate", backend="llamacpp", model="m", base_url="http://llama.test", prompt_style="conversation", allow_thinking=True)

    def label(xml):
        asked.clear()
        return asyncio.run(model1.annotate_one([model1.Event(0, xml, 0, "")], 0, None, step))

    assert label("<event><user_input>[Down]</user_input></event>") == {"depth": 1, "summary": "Move down one line in less"}
    assert asked == [True, False]
    # What a program shows closes nothing, whatever the model says.
    assert label("<event><system_output>(END)</system_output></event>")["depth"] == 0
    # A label after the thinking counts, also when the model goes on writing.
    error = AnswerTooLong('hm {"annotation": "a", "depth": 0}</think>{"annotation": "Quit less", "depth": 1} and')
    assert error.thinking_ended and "Quit" in error.partial

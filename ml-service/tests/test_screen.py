"""Program output, as it stood on the screen in the end."""

import json

import conversation
import model1
import parser0
import pytest
import reading
from screen import Screen

PROMPT = "\x1b[?2004hdemo@test:~$ "


def drawn(*pieces, typed="", pause=0.1):
    screen = Screen(typed)
    for number, piece in enumerate(pieces):
        screen.write(number, piece, number * pause)
    return screen.texts(len(pieces))


@pytest.mark.parametrize("pieces, texts", [
    # A row that is cut in two belongs to its first piece.
    (["ii  less   66", "8-1\r\nii  lib", "3ds\r\n$ "], ["ii  less   668-1\n", "ii  lib3ds\n", "$ "]),
    # A progress display writes over itself.
    (["Reading... 0%\r", "Reading... 50%\r", "Reading... Done\r\n", "$ "], ["", "", "Reading... Done\n", "$ "]),
    # A status bar in the last row of the screen, and its end.
    (["Unpacking a\r\n\x1b7\x1b[24;0fProgress: [ 5%]\x1b8", "Unpacking b\r\n\x1b7\x1b[24;0fProgress: [60%]\x1b8", "\x1b[J$ "], ["Unpacking a\n", "Unpacking b\n", "$ "]),
    # What was on the screen when the person stopped it.
    (["5%\r", "60%"], ["", "60%"]),
    # Several rows drawn again and again.
    (["a: 1\r\nb: 1\r\n", "\x1b[2A\x1b[Ka: 2\r\n\x1b[Kb: 2\r\n"], ["", "a: 2\nb: 2\n"]),
    # A pager writes a page row by row, and its own keys are gone again.
    (["\r\x1b[K/\r\x1b[K", "\x1b[1;1Hone\r\n\x1b[2;1Htwo\r\n", "lines 1-2\x1b[K"], ["", "one\ntwo\n", "lines 1-2"]),
    (["\x1b[1;1Hb\r\n\x1b[1;1H\x1bMa\r\n"], ["a\nb"]),
    # A program with a screen of its own leaves nothing on it.
    (["\x1b[?1049h\x1b[1;1Htext", "\x1b[?1049l", "$ "], ["", "", "$ "]),
    # A code that is cut in two, and columns.
    (["a\x1b[3", "1mb\tc\x1b[2Dx"], ["ab     xc", ""]),
    (["\x1b[999;999H\x1b[6n", "$ "], ["", "$ "]),
])
def test_pieces_become_what_stood_there_in_the_end(pieces, texts):
    result = drawn(*pieces)
    assert ["\n".join(row.strip() for row in text.split("\n")) for text in result] == ["\n".join(row.strip() for row in text.split("\n")) for text in texts]


def test_the_echo_of_the_input_is_left_out():
    assert drawn("\rdemo$ apt remove less\r\n", "Reading... Done\r\n", typed="apt remove less") == ["", "Reading... Done\n"]
    # A single row can be the answer of the program.
    assert drawn("less", typed="less") == ["less"]


def test_an_overwritten_row_stays_when_it_stood_there_for_long():
    assert drawn("60%\r", "61%\r", "Done\r\n", pause=45) == [
        "60% (nothing new for 45 seconds)\n", "61% (nothing new for 45 seconds)\n", "Done\n"]
    assert drawn("60%\r", "61%\r", "Done\r\n", pause=5) == ["", "", "Done\n"]


def cast(*events, **header):
    return "\n".join([json.dumps({"version": 2, **header}), *(json.dumps([round(n / 10, 3), *event]) for n, event in enumerate(events))])


REMOVE = (
    ("o", PROMPT), *(part for key in "apt remove less" for part in (("i", key), ("o", key))), ("i", "\r"),
    ("o", "\r\n\x1b[?2004l\r"), ("o", "Reading package lists... 0%\r"), ("o", "Reading package lists... Done\r\nREMOVING:\r\n  le"),
    ("o", "ss\r\n\r\nContinue? [Y/n] "), ("i", "n"), ("o", "n"), ("i", "\r"), ("o", "\r\nAbort.\r\n"), ("o", PROMPT),
)


def lines_of(text):
    xml = parser0.cast_to_xml(parser0.separate_last_rows(text), strip_controls=True)
    return reading.read_lines([match[0] for match in reading.ELEMENT_RE.finditer(xml)])


def test_an_output_is_one_line_and_the_waiting_row_another():
    assert [(line.person, line.text) for line in lines_of(cast(*REMOVE))] == [
        (False, "demo@test:~$ "), (True, "apt remove less[Enter]"),
        (False, "Reading package lists... Done\nREMOVING:\n  less"), (False, "Continue? [Y/n] "),
        (True, "n[Enter]"), (False, "Abort."), (False, "demo@test:~$ "),
    ]


def test_a_waiting_row_is_separated_without_a_change_of_the_recording():
    before = cast(*REMOVE)
    after = parser0.separate_last_rows(before)
    events = [[json.loads(line) for line in text.splitlines()[1:]] for text in (before, after)]
    assert len(events[1]) == len(events[0]) + 1
    assert ["".join(event[2] for event in one if event[1] == "o") for one in events][0] == "".join(e[2] for e in events[1] if e[1] == "o")
    assert [event[0] for event in events[1]] == sorted(event[0] for event in events[1])
    assert parser0.separate_last_rows(after) == after
    # Both versions of a recording keep the same elements.
    assert len(list(parser0.parse_recording(after.splitlines()))) == len(list(parser0.parse_recording(after.splitlines(), strip_controls=True)))
    assert parser0.separate_last_rows('{"version": 2}\nnot json\n[1]\n{"a": 1}') == '{"version": 2}\nnot json\n[1]\n{"a": 1}'


def test_rows_that_begin_alike_are_counted():
    listed = "\n".join(["Name", *(f"ii  package{n}" for n in range(20)), "", "end"])
    assert reading.outline(listed, 500, 1) == 'Name\nii package0\n[19 more rows that begin with "ii"]\nend'
    turns = "\n".join(f"{word} {n}" for n in range(5) for word in ("Preparing", "Unpacking")) + "\nSetting up"
    assert reading.outline(turns, 500, 1) == "Preparing 0\nUnpacking 0\nPreparing 1\nUnpacking 1\n[6 more rows like the ones above]\nSetting up"
    assert reading.outline("Get:1 a\nGet:2 b\nGet:3 c", 500, 1) == 'Get:1 a\n[2 more rows that begin with "Get:1"]'
    assert reading.outline("Continue? [Y/n] ", 500, 1) == "Continue? [Y/n] "


@pytest.mark.parametrize("header, program", [
    ({"env": {"SHELL": "/bin/bash", "TERM": "xterm"}}, "bash"), ({"env": {"SHELL": "/bin/bash"}, "command": "/usr/bin/python3 -q"}, "python3"),
    ({}, None), ({"env": None}, None), ({"env": {"SHELL": ""}}, None), ({"env": []}, None),
])
def test_the_header_names_the_first_program(header, program):
    assert parser0.started_program(cast(**header)) == program


def test_model_0_names_the_programs_and_can_split_an_output():
    lines = lines_of(cast(*REMOVE))
    answer = "\n".join([
        'bash: waits: "demo@test:~$" on line 101', 'person: removes less: "apt remove less" on line 102',
        '`/usr/bin/apt`: reads the lists: "Reading package" on line 103', 'the program: names the packages: "REMOVING:" on line 103',
        'Apt: asks: "Continue? [Y/n]" on line 104',
    ])
    found = conversation.read_segments(answer, lines, 0, len(lines))
    # "REMOVING:" begins in the middle of a piece, so it cannot begin a segment.
    assert [(start.line, start.program) for start in found] == [(0, "bash"), (1, None), (2, "apt"), (3, "apt")]
    rows = [text for _, text in lines[2].rows]
    assert rows == ["Reading package lists... Done"]


def test_a_phase_inside_an_output_is_a_segment_with_its_program():
    lines = lines_of(cast(("i", "make\r"), ("o", "make\r\n"), ("o", "Compiling a\r\n"), ("o", "Compiling b\r\n"), ("o", "Testing a\r\n"), ("o", PROMPT)))
    answer = 'make: compiles: "Compiling a" on line 102\nmake: tests: "Testing a" on line 102\nbash: waits: "demo" on line 103'
    found = conversation.read_segments(answer, lines, 0, len(lines))
    assert [(start.line, start.element, start.program) for start in found] == [(1, 1, "make"), (1, 4, "make"), (2, 5, "bash")]


def test_model_1_knows_the_program_and_its_question():
    def event(idx, *parts, program=None):
        xml = "".join(f"<{name}>{text}</{name}>" for name, text in parts)
        return model1.Event(idx, "raw", 0, "x", prompt_xml=f"<event>{xml}</event>", program=program)

    events = [
        event(0, ("system_output", "REMOVING:\n  less"), program="apt"), event(1, ("system_output", "Continue? [Y/n] &lt;"), program="apt"),
        event(2, ("user_input", "n\n"), program="apt"), event(3, ("system_output", "Abort."), program="unknown"),
    ]
    asked = model1.build_inputs(model1.make_flush_package(events, 2), depth_in_words=True)
    assert "<program>apt</program>\n  <screen_before>REMOVING:\nless\nContinue? [Y/n] &lt;</screen_before>" in asked
    answer = model1.build_inputs(model1.make_flush_package(events, 3), depth_in_words=True)
    assert "<program>" not in answer and "<screen_before>" not in answer
    # The answer was not seen on the screen, as with a password: it is not repeated.
    assert "<last_input>" not in answer
    events[2].prompt_xml = events[2].prompt_xml.replace("<user_input>", '<user_input entered="n">')
    assert "<last_input>n[Enter]</last_input>" in model1.build_inputs(model1.make_flush_package(events, 3), depth_in_words=True)
    assert "<program>" not in model1.build_inputs(model1.make_flush_package(events, 2))


def test_a_result_names_the_program_where_it_is_known():
    event = model1.Event(3, "<event>x</event>", program="apt")
    label = {"depth": 0, "summary": "Ask"}
    assert json.loads(model1.event_line(event, label, event.xml)) == {"idx": 3, "depth": 0, "summary": "Ask", "xml": "<event>x</event>", "program": "apt"}
    assert "program" not in json.loads(model1.event_line(model1.Event(0, "x"), label, "x"))

"""The line that was run, read from what the terminal showed."""

import json
import re

import conversation
import model1
import parser0
import pytest

PROMPT = "\x1b[?2004h\x1b]0;demo@example\x07\x1b[01;32mdemo@example\x1b[00m:~$ "
ENTER = [("i", "\r"), ("o", "\r\n\x1b[?2004l\r")]


def keys(text):
    return [part for key in text for part in (("i", key), ("o", key))]


def entered(*parts, before=PROMPT):
    lines = [{"version": 2, "width": 80, "height": 24}, *([n / 10, *part] for n, part in enumerate([("o", before), *parts]))]
    xml = parser0.cast_to_xml("\n".join(map(json.dumps, lines)), strip_controls=True)
    return re.findall(r' entered="([^"]*)"', xml), xml


@pytest.mark.parametrize("parts, line", [
    (keys("df -h"), "df -h"),
    # Up twice: the terminal only draws what is different.
    ([("i", "\x1b[A"), ("o", "nmcli d down wlan0"), ("i", "\x1b[A"), ("o", "\b" * 18 + "ip addr\x1b[K")], "ip addr"),
    ([("i", "\x1b[A"), ("o", "ls old"), ("i", "\x1b[A"), ("o", "\b\b\bnew")], "ls new"),
    # Insert, delete and move inside the line.
    ([*keys("lx"), ("i", "\x1b[D"), ("o", "\b"), ("i", "s"), ("o", "\x1b[1@s"), ("i", "\x1b[3~"), ("o", "\x1b[1P")], "ls"),
    ([*keys("cat no"), ("i", "\t"), ("o", "tes.txt ")], "cat notes.txt"),
    # Tab lists the choices and draws the line again; a sequence can arrive in two pieces.
    ([*keys("cat "), ("i", "\t"), ("o", "\x07"), ("i", "\t"), ("o", "\r\na  b\r\n" + PROMPT.replace("\x1b[?2004h", "") + "cat \x1b"), ("o", "[Kb"), ("i", "b")], "cat b"),
])
def test_the_line_is_read_as_the_terminal_showed_it(parts, line):
    assert entered(*parts, *ENTER)[0] == [line]


def test_a_command_found_with_ctrl_r_is_read_after_a_status_bar():
    before = "done\r\n\x1b7\x1b[0;24r\x1b8\x1b[1A\x1b[J" + PROMPT
    found = [("i", "\x12"), ("o", "\r(reverse-i-search)`': \x1b[K"), ("i", "d"), ("o", "\b\b\bd': \x1b[7md\x1b[27mpkg -l" + "\b" * 7),
             ("i", "\r"), ("o", "\r\x1b[7P" + PROMPT.replace("\x1b[?2004h", "") + "d\b\r\n")]
    assert entered(*found, before=before)[0] == ["dpkg -l"]


@pytest.mark.parametrize("parts, before", [
    (keys("x"), ""),  # No prompt: the beginning of the input is not known.
    ([("i", "s"), ("i", "3")], "Password: "),  # Nothing is shown, so nothing is told.
    ([*keys("a"), ("o", "\x1b[5;1Hb")], PROMPT),  # A program that draws the whole screen.
    ([("i", "\x12"), ("o", "\r(search): df")], PROMPT),  # The prompt is gone.
    ([("i", "x"), ("o", "x" * 3000)], PROMPT),
])
def test_an_uncertain_line_is_never_guessed(parts, before):
    lines, xml = entered(*parts, *ENTER, before=before)
    assert lines == [] and "s3" not in xml


def test_keys_for_a_pager_do_not_hide_the_next_command():
    parts = [("i", "q"), ("o", "\r\x1b[K\x1b[?1l\x1b>"), ("o", PROMPT), *keys("ls"), *ENTER]
    assert entered(*parts, before="a\r\nlines 1-23")[0] == ["ls"]


def test_a_line_belongs_to_its_own_enter():
    lines, xml = entered(*keys("a/b>"), *ENTER, ("o", "out\r\n" + PROMPT), *keys("ls"), *ENTER)
    assert lines == ["a/b&gt;", "ls"]
    assert conversation.entered_line(xml) == "ls"
    # The name of the attribute does not hide the key itself, also with a slash in it.
    assert conversation.input_line(xml.replace("\n\n", "")) is not None


def test_model1_reads_the_line_when_the_keys_do_not_tell_it():
    recalled = entered(("i", "\x1b[A"), ("o", "rm a"), ("i", "\x1b[A"), ("o", "\b\b\b\bdf\x1b[K"), *ENTER)[1]
    typed = entered(*keys("df"), *ENTER)[1]

    def inputs(xml):
        events = [model1.Event(0, "raw", prompt_xml="<event>" + "".join(re.findall(r"<user_input.*</user_input>|<user_input[^<]*</user_input>", xml)) + "</event>")]
        return model1.build_inputs(model1.make_flush_package(events, 0), depth_in_words=True)

    assert "<finished_line>df</finished_line>" in inputs(recalled)
    assert "<finished_line>" not in inputs(typed) and "<typed>df</typed>" in inputs(typed)


def in_window(width, *parts):
    """What was entered, and how the models read it, in a window of this width."""
    import model0
    import reading

    lines = [{"version": 2, "width": width, "height": 10}, *([n / 10, *part] for n, part in enumerate(parts, 1))]
    xml = parser0.cast_to_xml(parser0.separate_last_rows("\n".join(map(json.dumps, lines))), strip_controls=True)
    return re.findall(r' entered="([^"]*)"', xml), [line.text for line in reading.read_lines([chunk.text for chunk in model0.extract_chunks(xml)])]


START = [("o", "box:~# ")]


def test_an_input_longer_than_the_window_is_read_over_its_rows():
    """Recorded with bash in a window of 20 columns: the line goes on below, and Up goes back to its first row."""
    typed = [*keys("echo one two"), ("i", " "), ("o", "  \r"), *keys("three")]
    assert in_window(20, *START, *typed, *ENTER)[0] == ["echo one two three"]
    assert in_window(20, *START, ("i", "\x1b[A"), ("o", "echo one two  \rthree"), ("i", "\x1b[A"), ("o", "\x1b[A" + "\x1b[C" * 2 + "ls\x1b[K\r\n\x1b[K\x1b[A" + "\x1b[C" * 9), *ENTER)[0] == ["ls"]


def test_a_change_of_the_window_makes_a_long_input_uncertain_but_not_a_short_one():
    short, long = keys("ls"), keys("echo " + "x" * 30)
    assert in_window(80, *START, *short, ("r", "30x10"), *ENTER)[0] == ["ls"]
    assert in_window(80, *START, *long, ("r", "30x10"), *ENTER)[0] == []
    # From the next prompt on, the new width counts.
    assert in_window(80, ("r", "20x10"), *START, *keys("echo one two"), ("i", " "), ("o", "  \r"), *keys("three"), *ENTER)[0] == ["echo one two three"]


def test_typing_inside_of_a_line_is_one_input():
    """The terminal draws the rest of the line again after each key."""
    inside = [part for n, key in enumerate("the ") for part in (("i", key), ("o", key + "wifi" + "\b" * 4))]
    _, lines = in_window(80, *START, *keys("up wifi"), *([("i", "\x1b[D"), ("o", "\b")] * 4), *inside, *ENTER, ("o", "done\r\nbox:~# "))
    assert lines == ["box:~# ", "up wifi", "[Left x4]", "the [Enter]", "done", "box:~# "]


def test_an_input_that_comes_back_is_shown_whole():
    """The terminal draws only what is different."""
    _, lines = in_window(80, *START, ("i", "\x1b[A"), ("o", "ifup eth0"), ("i", "\x1b[A"), ("o", "\b" * 7 + "down eth0"), *ENTER, ("o", "box:~# "))
    assert lines[1] == "[Up]{ifup eth0}[Up]{ifdown eth0}[Enter]"


def test_what_a_command_repeats_is_its_output():
    _, lines = in_window(80, *START, *keys("echo hello"), *ENTER, ("o", "hello\r\nbox:~# "))
    assert lines == ["box:~# ", "echo hello[Enter]", "hello", "box:~# "]


def test_a_long_row_is_one_row():
    _, lines = in_window(20, *START, *keys("cat a"), *ENTER, ("o", "This row is longer than the window.\r\nThe end\r\nbox:~# "))
    assert lines[2] == "This row is longer than the window.\nThe end"

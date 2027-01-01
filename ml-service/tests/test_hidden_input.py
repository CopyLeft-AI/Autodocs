"""A password that no terminal showed reaches neither a model nor the length of it."""

import json

import pytest

import conversation
import model0
import model1
import parser0
import reading


def lines_of(*events):
    header = {"version": 2, "width": 80, "height": 24}
    recording = parser0.separate_last_rows("\n".join(json.dumps(line) for line in [header, *([n, *event] for n, event in enumerate(events, 1))]))
    xml = parser0.cast_to_xml(recording, strip_controls=True)
    return xml, [reading.as_xml(line, 200) for line in reading.read_lines([chunk.text for chunk in model0.extract_chunks(xml)])]


def keys(text, echo):
    return [event for key in text for event in (("i", key), ("o", echo)) if event[1]]


ASK = [("o", "$ "), ("i", "login\r"), ("o", "login\r\nPassword: ")]
ASKED = ["<system_output>$ </system_output>", "<user_input>login[Enter]</user_input>", "<system_output>Password: </system_output>"]
HIDDEN = "<user_input>[Hidden][Enter]</user_input>"


@pytest.mark.parametrize("sign", ["*", "\u2022", "\x1b[1m\u25cf\x1b[0m"])
def test_a_sign_for_each_key_is_an_echo(sign):
    xml, lines = lines_of(*ASK, *keys("blue42", sign), ("i", "\r"), ("o", "\r\nWelcome\r\n$ "))
    assert lines == [*ASKED, HIDDEN, "<system_output>Welcome</system_output>", "<system_output>$ </system_output>"]
    assert xml.count("entered=") == 1  # Only "login".


def test_errors_in_a_hidden_text_stay_visible():
    _, lines = lines_of(*ASK, *keys("bluf", "*"), ("i", "\x7f"), ("o", "\b \b"), *keys("e42", "*"), ("i", "\r"), ("o", "\r\nWelcome\r\n$ "))
    assert lines[3:6] == ["<user_input>[Hidden]</user_input>", "<user_input>[Backspace]</user_input>", HIDDEN]


@pytest.mark.parametrize("events", [
    [*keys("blue42", ""), ("i", "\r")],  # sudo, ssh: nothing at all.
    [("i", "blue42\r")],  # Pasted together with Enter.
    [("i", "\x1b[200~blue42\x1b[201~"), ("o", "******"), ("i", "\r")],
    [("i", "b"), ("o", "\rPassword: *"), ("i", "lue42"), ("o", "\rPassword: ******"), ("i", "\r")],  # Draws the question again.
    [("i", "b"), ("o", "*"), ("i", "*"), ("o", "*"), ("i", "lue42\r")],  # A sign can also be a letter of it.
])
def test_hidden_text_is_left_out(events):
    _, lines = lines_of(*ASK, *events, ("o", "\r\nWelcome\r\n$ "))
    assert lines[3:] == [HIDDEN, "<system_output>Welcome</system_output>", "<system_output>$ </system_output>"]


def test_a_hidden_text_that_was_given_up():
    _, lines = lines_of(*ASK, *keys("blue", ""), ("i", "\x03"), ("o", "^C\r\n$ "))
    assert lines[3:] == ["<user_input>[Hidden]</user_input>", "<user_input>[Ctrl+C]</user_input>", "<system_output>$ </system_output>"]


def test_a_recording_that_ends_in_a_hidden_text():
    assert lines_of(*ASK, *keys("blue", ""))[1][3:] == ["<user_input>[Hidden]</user_input>"]
    assert lines_of(*ASK, *keys("blue", "*"))[1][3:] == ["<user_input>[Hidden]</user_input>"]


@pytest.mark.parametrize("events, line", [
    ([("i", "echo *"), ("o", "echo *"), ("i", "\r"), ("o", "\r\na b\r\n$ ")], "echo *[Enter]"),
    ([("i", "*"), ("o", "*"), ("i", "\r"), ("o", "\r\na b\r\n$ ")], "*[Enter]"),
    # Typed while another program still ran: the shell shows it later.
    ([*keys("make", ""), ("i", "\r"), ("o", "\r\n$ make\r\nDone\r\n$ ")], "make[Enter]"),
    ([("i", "n"), ("i", "\r"), ("o", "\r\nNothing done.\r\n$ ")], "n[Enter]"),
])
def test_what_the_terminal_showed_is_not_hidden(events, line):
    assert f"<user_input>{line}</user_input>" in lines_of(("o", "$ "), *events)[1]


def test_keys_in_a_program_with_the_whole_screen_are_commands():
    _, lines = lines_of(("o", "\x1b[?1049h\x1b[HText"), *keys("jjjj", "\x1b[B"), ("i", "\r"), ("o", "\x1b[B"))
    assert "<user_input>jjjj[Enter]</user_input>" in lines


def test_the_models_learn_what_the_word_means():
    assert "[Hidden]" in conversation.prompt_text("common")
    assert conversation.typed_text("<user_input>[Hidden]</user_input><user_input>\n</user_input>") is None


def test_the_label_model_sees_that_something_was_typed():
    """Without this it wrote "Submit empty password"."""
    xml = f"<event>{HIDDEN}</event>"
    assert "<typed>[Hidden]</typed>" in model1.build_inputs({"target_idxs": [0], "target_events": [xml], "stillOpen": "nothing"}, depth_in_words=True)

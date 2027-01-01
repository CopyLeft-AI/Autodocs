"""A recording as the models of the prompt style "conversation" read it.

A recording has one element per key and one more per echo. Small models lose
track of such lists. Here everything the person does without a change stands in
one line: keys typed one after another, or the same special key several times.
Typing, deleting and typing again are three lines, so errors and their repair
stay visible. Echoes are left out. What a program shows stays as it arrived.

    <user_input>ip an</user_input>
    <user_input>[Backspace]</user_input>
    <user_input>ddr[Enter]</user_input>
"""

import html
import re
from dataclasses import dataclass
from typing import List, Optional, Sequence

from parser0 import KEY_NAME_RE

ELEMENT_RE = re.compile(r"<(user_input|system_output)\b[^>]*?(?:/>|>(.*?)</\1>)", re.DOTALL)
_REPEATED_KEY = re.compile(r"\[([^\[\]]+)\](?:\[\1\])+")
_TYPING = "typing"
# After these a program at most draws the same input line again.
_EDITING = {"[Backspace]", "[Delete]", "[Left]", "[Right]", "[Home]", "[End]"}


@dataclass
class Line:
    start: int  # The first element of the recording that belongs to it.
    person: bool
    text: str


def shorten(text: str, limit: int) -> str:
    """The beginning and the end of a long text, and how much is left out."""
    if len(text) <= limit:
        return text
    head, tail = limit * 2 // 3, limit // 3
    return f"{text[:head]} ... [{len(text) - head - tail} characters left out] ... {text[-tail:]}"


def _action(keys: str) -> str:
    """What the person does with these keys: typing, or pressing one special key."""
    names = set(KEY_NAME_RE.findall(keys))
    if len(names) == 1 and not KEY_NAME_RE.sub("", keys) and names != {"[Tab]"}:
        return names.pop()
    return _TYPING


def _is_echo(keys: str, shown: str) -> bool:
    """Whether a program only repeats what was typed, or its input line with it."""
    if not shown.strip():
        return True
    typed, seen = "".join(keys.split()), "".join(shown.split())
    if not typed:
        return False
    # The echo of a long pasted text may be cut in its middle.
    pasted = len(typed) > 80 and seen.startswith(typed[:60])
    return seen == typed or pasted or ("\n" not in shown and keys in shown)


def read_lines(elements: Sequence[str]) -> List[Line]:
    """The lines for these `<user_input>` and `<system_output>` elements."""
    lines: List[Line] = []
    action: Optional[str] = None  # What the last line does, while it can go on.
    pressed: Optional[str] = None  # The keys directly before this element.
    for index, element in enumerate(elements):
        match = ELEMENT_RE.search(element)
        text = html.unescape(match[2] or "").replace("\r", "") if match else ""
        if not text:
            pressed = None
            continue
        if match[1] == "user_input":
            keys = text.rstrip("\n")
            enter = "[Enter]" * (len(text) - len(keys))
            # Enter alone finishes whatever the person did before it.
            doing = _action(keys) if keys else action
            if action is None or doing != action:
                lines.append(Line(index, True, ""))
            lines[-1].text += keys + enter
            action = None if enter or (doing or "").startswith("[Ctrl+") else doing or _TYPING
            pressed = text
            continue
        special = pressed is not None and bool(KEY_NAME_RE.search(pressed))
        if pressed is not None and _is_echo(pressed, text):
            pass
        elif special and "\n" not in text and _EDITING.issuperset(KEY_NAME_RE.findall(pressed)):
            pass
        elif special and "\n" not in text:
            # After [Up] or [Tab] the program itself writes into the input line.
            lines[-1].text += f"{{{text}}}"
        elif text.strip():
            lines.append(Line(index, False, text.strip("\n")))
            action = None
        pressed = None
    for line in lines:
        if line.person:
            line.text = _REPEATED_KEY.sub(lambda keys: f"[{keys[1]} x{len(keys[0]) // (len(keys[1]) + 2)}]", line.text)
    return lines


def as_xml(line: Line, limit: int, number: Optional[int] = None) -> str:
    name = "user_input" if line.person else "system_output"
    attribute = "" if number is None else f' line="{number}"'
    return f"<{name}{attribute}>{html.escape(shorten(line.text, limit), quote=False)}</{name}>"


def event_lines(event_xml: str) -> List[Line]:
    """The lines of one segment."""
    return read_lines([match[0] for match in ELEMENT_RE.finditer(event_xml)])

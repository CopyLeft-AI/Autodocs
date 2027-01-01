"""A recording as the models of the prompt style "conversation" read it.

A recording has one element per key and one more per echo. Small models lose
track of such lists. Here everything the person does without a change stands in
one line: keys typed one after another, or the same special key several times.
Typing, deleting and typing again are three lines, so errors and their repair
stay visible. Echoes are left out.

A terminal also gets output in pieces of any size. So everything a program shows
between two inputs stands in one line too, and only the row in which it waits
stands in a line of its own, for example a question or the prompt of a shell.

    <user_input>ip an</user_input>
    <user_input>[Backspace]</user_input>
    <user_input>ddr[Enter]</user_input>
"""

import html
import re
from dataclasses import dataclass, field
from itertools import groupby
from typing import Dict, List, Optional, Sequence, Tuple

from hidden_input import HIDDEN
from parser0 import KEY_NAME_RE

ELEMENT_RE = re.compile(r"<(user_input|system_output)\b[^>]*?(?:/>|>(.*?)</\1>)", re.DOTALL)
_REPEATED_KEY = re.compile(r"\[([^\[\]]+)\](?:\[\1\])+")
_TYPING = "typing"
# After these a program at most draws the same input line again.
_EDITING = {"[Backspace]", "[Delete]", "[Left]", "[Right]", "[Home]", "[End]"}
# What the terminal itself shows for a special key when no program reads it, for example ^C or ^[[A.
_RAW_KEYS = re.compile(r"(?:\^\[[\[O][\d;]*[A-Za-z~]|\^[A-Z\\\]^_])+")
_UNREAD = re.compile(r"(?:\[\w+\])+(?:\{" + _RAW_KEYS.pattern + r"\})?")


@dataclass
class Line:
    start: int  # The first element of the recording that belongs to it.
    person: bool
    text: str
    # Where else a segment can begin inside of it: an element that begins a row, and that row.
    rows: List[Tuple[int, str]] = field(default_factory=list)


def shorten(text: str, limit: int) -> str:
    """The beginning and the end of a long text, and how much is left out."""
    if len(text) <= limit:
        return text
    head, tail = limit * 2 // 3, limit // 3
    return f"{text[:head]} ... [{len(text) - head - tail} characters left out] ... {text[-tail:]}"


def outline(text: str, limit: int, alike: int) -> str:
    """The rows of an output, with only the first `alike` of neighbours that begin with the same word."""
    result: List[str] = []
    seen: Dict[str, int] = {}
    left_out = 0
    rows = [" ".join(row.split()) for row in text.splitlines() if row.strip()]
    # Numbers do not count: "Get:1" and "Get:2" begin alike.
    for word, group in groupby(rows, key=lambda row: re.sub(r"\d+", "0", row.split(" ", 1)[0])):
        same = list(group)
        seen[word] = seen.get(word, 0) + 1
        if len(same) == 1 and seen[word] > alike + 1:
            left_out += 1  # A few kinds of rows take turns.
            continue
        if left_out:
            result.append(f"[{left_out} more rows like the ones above]")
            left_out = 0
        # Naming a single row costs as much as showing it.
        shown = len(same) if len(same) <= alike + 1 else alike
        result.extend(same[:shown])
        if shown < len(same):
            result.append(f'[{len(same) - shown} more rows that begin with "{same[0].split(" ", 1)[0][:20]}"]')
    if left_out:
        result.append(f"[{left_out} more rows like the ones above]")
    # The last row can end with a space that belongs to a prompt.
    end = " " if text.endswith(" ") and result else ""
    return shorten("\n".join(result), limit) + end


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
    # Of a pasted text with several rows, the last one can be all that is left.
    pasted = pasted or ("\n" in keys.strip() and typed.endswith(seen))
    return seen == typed or pasted or ("\n" not in shown and keys in shown)


def _join_unread(lines: Sequence[Line]) -> List[Line]:
    """Special keys that no program reads do nothing: neighbours are one line, whatever the keys."""
    result: List[Line] = []
    for line in lines:
        before = result[-1] if result else None
        if before and before.person and line.person and before.text.endswith("}") and all(_UNREAD.fullmatch(one.text) for one in (before, line)):
            keys, _, shown = before.text.partition("{")
            before.text = f"{keys}{line.text.partition('{')[0]}{{{shown}"
        else:
            result.append(line)
    return result


def _output_lines(texts: Sequence[str], first: int) -> List[Line]:
    """One line for what a program shows, and one for the row in which it then waits."""
    result = [Line(first, False, "")]
    # The last row is a line of its own if a piece begins with it.
    last = max((index + 1 for index, text in enumerate(texts) if text.endswith("\n")), default=0)
    if "\n" in "".join(texts[last:]) or not "".join(texts[last:]).strip() or not "".join(texts[:last]).strip():
        last = len(texts)
    else:
        result.append(Line(first + last, False, "".join(texts[last:])))
    begins_row = True
    for index, text in enumerate(texts[:last]):
        if begins_row and text.strip():
            result[0].rows.append((first + index, text.strip("\n").split("\n", 1)[0]))
        begins_row = text.endswith("\n") or (begins_row and not text)
    result[0].text = "".join(texts[:last]).strip("\n")
    return result


def read_lines(elements: Sequence[str]) -> List[Line]:
    """The lines for these `<user_input>` and `<system_output>` elements."""
    lines: List[Line] = []
    action: Optional[str] = None  # What the last line does, while it can go on.
    pressed: Optional[str] = None  # The keys directly before this output.
    read: List[Tuple[bool, str]] = []
    for element in elements:
        match = ELEMENT_RE.search(element)
        read.append((bool(match) and match[1] == "user_input", html.unescape(match[2] or "").replace("\r", "") if match else ""))
    index = 0
    while index < len(read):
        person, text = read[index]
        if person:
            index += 1
            if not text:
                pressed = None
                continue
            keys = text.rstrip("\n")
            enter = "[Enter]" * (len(text) - len(keys))
            # Enter alone finishes whatever the person did before it.
            doing = _action(keys) if keys else action
            if action is None or doing != action:
                lines.append(Line(index - 1, True, ""))
            lines[-1].text += keys + enter
            action = None if enter or (doing or "").startswith("[Ctrl+") else doing or _TYPING
            pressed = text
            continue
        first = index
        while index < len(read) and not read[index][0]:
            index += 1
        texts = [shown for _, shown in read[first:index]]
        if pressed is not None and not _is_echo(pressed, "".join(texts)):
            # The first piece can be an echo, and the answer of the program follows.
            for place, shown in enumerate(texts):
                if shown.strip():
                    if _is_echo(pressed, shown) and "".join(texts[place + 1:]).strip():
                        texts[place] = ""
                    break
        special = pressed is not None and bool(KEY_NAME_RE.search(pressed))
        if special and (raw := _RAW_KEYS.match("".join(texts).lstrip())):
            # The sign for the key is no output. It can stand directly before one.
            rest = "".join(texts).lstrip()[raw.end():]
            if rest.strip() or raw[0] == "^C":
                place = next(i for i, shown in enumerate(texts) if shown.strip())
                texts[place] = texts[place].replace(raw[0], "", 1)
                # Alone in its row, the sign belongs to the key, and the output begins after it.
                if rest.strip():
                    begin = next(i for i, shown in enumerate(texts) if shown.strip())
                    texts, first = texts[begin:], first + begin
        shown = "".join(texts)
        if pressed is not None and _is_echo(pressed, shown):
            pass
        elif special and shown.strip() in {line.text.strip() for line in lines if not line.person}:
            # The prompt again: the key ended a program, for example an editor.
            lines.extend(_output_lines(texts, first))
            action = None
        elif special and "\n" not in shown and _EDITING.issuperset(KEY_NAME_RE.findall(pressed)):
            pass
        elif special and "\n" not in shown:
            # After [Up] or [Tab] the program itself writes into the input line.
            lines[-1].text += f"{{{shown}}}"
        elif shown.strip():
            lines.extend(_output_lines(texts, first))
            action = None
        pressed = None
    lines = _join_unread(lines)
    for line in lines:
        if line.person:
            # How long a hidden text is, is part of the secret.
            line.text = _REPEATED_KEY.sub(
                lambda keys: HIDDEN if keys[1] == HIDDEN[1:-1] else f"[{keys[1]} x{len(keys[0]) // (len(keys[1]) + 2)}]", line.text,
            )
    return lines


def as_xml(line: Line, limit: int, number: Optional[int] = None, alike: int = 8) -> str:
    name = "user_input" if line.person else "system_output"
    text = shorten(line.text, limit) if line.person else outline(line.text, limit, alike)
    attribute = "" if number is None else f' line="{number}"'
    return f"<{name}{attribute}>{html.escape(text, quote=False)}</{name}>"


def event_lines(event_xml: str) -> List[Line]:
    """The lines of one segment."""
    return read_lines([match[0] for match in ELEMENT_RE.finditer(event_xml)])

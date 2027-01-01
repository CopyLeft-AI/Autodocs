"""Parser 0: raw asciinema .cast text -> flat XML tree.

Direct port of last-Iteration/models/model_0/scripts/parser_0.py /
host_pipeline.ipynb cell 3 (parse_recording). Verified against the repo's
own parsed_inputs/*.xml fixtures.
"""
import json
import re
import sys
import xml.dom.minidom
import xml.etree.ElementTree as ET
from typing import Optional

from hidden_input import HIDDEN, HiddenInput
from input_line import InputLine
from screen import Screen

# Colors, cursor movements, window titles and other codes for the terminal.
CONTROL_CODE_RE = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-Z\\^-~]"
)
# A terminal puts these around text that was pasted.
PASTE_MARK_RE = re.compile(r"\x1b\[20[01]~")
# What a terminal sends for keys that are no text.
SPECIAL_KEY_RE = re.compile(r"\x1bO[ -~]|" + CONTROL_CODE_RE.pattern + r"|\x1b[ -~]|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]|^\t+$")
CSI_KEY_RE = re.compile(r"\x1b(?:\[(?:(\d+)(?:;(\d+))?)?|O)([A-Za-z~])")
CSI_LETTERS = {"A": "Up", "B": "Down", "C": "Right", "D": "Left", "H": "Home", "F": "End", "P": "F1", "Q": "F2", "S": "F4"}
CSI_NUMBERS = {
    "1": "Home", "2": "Insert", "3": "Delete", "4": "End", "5": "PageUp", "6": "PageDown", "7": "Home", "8": "End",
    "11": "F1", "12": "F2", "13": "F3", "14": "F4", "15": "F5", "17": "F6", "18": "F7", "19": "F8", "20": "F9",
    "21": "F10", "23": "F11", "24": "F12",
}
MODIFIERS = {"2": "Shift+", "3": "Alt+", "5": "Ctrl+", "6": "Ctrl+Shift+"}
# The names name_keys() writes.
KEY_NAME_RE = re.compile(
    r"\[(?:(?:Ctrl\+|Alt\+|Shift\+)+(?:\w+|\S)|Esc|Tab|Backspace|Hidden|"
    + "|".join(sorted({*CSI_LETTERS.values(), *CSI_NUMBERS.values(), "F3"}, key=len, reverse=True)) + r")\]"
)
# Keys that bring back another input: the whole line is new.
RECALLS = {"[Up]", "[Down]", "[PageUp]", "[PageDown]", "[Ctrl+P]", "[Ctrl+N]"}
INVALID_XML_RE = re.compile(r"[\x00-\x08\x0B\x0C\x0E-\x1F]")


def remove_invalid_xml_chars(s: str) -> str:
    return INVALID_XML_RE.sub("", s)


def _name_key(match: re.Match) -> str:
    code = match.group()
    if code.startswith("\t"):
        return "[Tab]" * len(code)
    if code == "\x7f":
        return "[Backspace]"
    if code == "\x1b":
        return "[Esc]"
    if len(code) == 1:
        return f"[Ctrl+{chr(ord(code) + 64)}]"
    if code == "\x1b[Z":
        return "[Shift+Tab]"
    key = CSI_KEY_RE.fullmatch(code)
    if key:
        number, modifier, letter = key.groups()
        if code == "\x1bOR":
            return "[F3]"
        name = CSI_NUMBERS.get(number) if letter == "~" else CSI_LETTERS.get(letter)
        return f"[{MODIFIERS.get(modifier, '')}{name}]" if name else ""
    if len(code) == 2:
        return f"[Alt+{code[1]}]"
    return ""  # Not a key: the terminal itself answers a program this way.


def name_keys(content: str) -> str:
    """Write keys that are no text by their name, for example [Up] or [Ctrl+C].

    Without this, only an unreadable rest of them is left ("[A") or nothing.
    """
    return SPECIAL_KEY_RE.sub(_name_key, content)


def hide_text(content: str) -> str:
    """Like name_keys(), but with [Hidden] for everything that is text."""
    result, end = "", 0
    for match in [*SPECIAL_KEY_RE.finditer(content), None]:
        text = content[end:match.start() if match else None]
        letters = text.rstrip("\r\n")
        result += (HIDDEN if letters else "") + text[len(letters):] + (_name_key(match) if match else "")
        end = match.end() if match else end
    return result


def window_width(size: object) -> Optional[int]:
    """The columns in the text of a resize event, for example 120x40."""
    match = re.fullmatch(r"\s*(\d{1,4})x(\d{1,4})\s*", size) if isinstance(size, str) else None
    return int(match[1]) or None if match else None


def parse_recording(lines, strip_annotations: bool = False, strip_controls: bool = False) -> ET.Element:
    """Parse asciinema .cast lines (JSON header + one JSON array per event).

    `strip_controls` leaves out the codes a terminal never shows as text, gives
    special keys a name, and keeps of all output between two keys only what stood
    on the screen in the end (screen.py). Where a line was finished with Enter, `entered` is
    the text that the terminal showed in it. The default only loses their first character, as the trained Model 0 expects.
    There is one element per event either way.
    """
    root = None
    input_line, last_key = InputLine(), None
    width: Optional[int] = None  # Columns of the window. People change it while they work.
    before: Optional[tuple[str, int]] = None  # What stood in the input line before the last key, and where the key went.
    typed = ""  # Since the last Enter, to recognise its echo.
    unfinished = ""
    output: list[tuple[ET.Element, str, float]] = []  # Since the last key.
    hidden = HiddenInput()

    def draw(last: bool = False) -> None:
        """Give the output since the last key the text that stood on the screen in the end."""
        if not output:
            hidden.output("", [], None, last)
            return
        nonlocal unfinished
        screen = Screen(typed, unfinished, width, hidden.seen)
        for piece, (_, text, time) in enumerate(output):
            screen.write(piece, text, time)
        raw = CONTROL_CODE_RE.sub("", "".join(text for _, text, _ in output))
        shown = hidden.output(raw, screen.texts(len(output)), input_line.prompt, last)
        shown = written_into_line(raw, shown)
        for (element, _, _), text in zip(output, shown):
            element.text = remove_invalid_xml_chars(text)
        unfinished = screen.unfinished
        output.clear()

    def written_into_line(raw: str, shown: list[str]) -> list[str]:
        """A terminal draws only what changes in the input line. Say what came into it with the last key."""
        now = input_line.text
        if before is None or now is None or "\n" in raw.strip("\r\n") or raw.endswith("\n") or not "".join(shown).strip():
            return shown
        text, place = before
        keys = SPECIAL_KEY_RE.sub("", PASTE_MARK_RE.sub("", pressed))
        if keys and keys == pressed:
            # Typed inside of the line: the rest of it moved, and that is only an echo.
            return [""] * len(shown) if now.rstrip() == (text[:place] + keys + text[place:]).rstrip() else shown
        if last_key is None or last_key.text not in RECALLS or not now.strip() or now == text:
            return shown
        return [now.rstrip(), *[""] * (len(shown) - 1)]

    header_parsed = False
    pressed = ""  # The last key, as the terminal sent it.

    for line in lines:
        line = line.strip()
        if not line:
            continue

        if not header_parsed:
            header = json.loads(line)

            root = ET.Element("recording")
            for key in ["version", "width", "height", "timestamp"]:
                if key in header:
                    root.set(key, str(header[key]))

            if not strip_annotations and "librecode_annotations" in header:
                annotations_data = header["librecode_annotations"]
                annotations_elem = ET.SubElement(root, "annotations")
                for layer in annotations_data.get("layers", []):
                    layer_elem = ET.SubElement(annotations_elem, "layer")
                    if "title" in layer:
                        layer_elem.set("title", layer["title"])
                    for ann in layer.get("annotations", []):
                        ann_elem = ET.SubElement(layer_elem, "annotation")
                        if "beginning" in ann:
                            ann_elem.set("beginning", str(ann["beginning"]))
                        if "end" in ann:
                            ann_elem.set("end", str(ann["end"]))
                        ann_elem.text = remove_invalid_xml_chars(ann.get("text", ""))
            width = header.get("width") if isinstance(header.get("width"), int) and header["width"] > 0 else None
            input_line = InputLine(width)
            header_parsed = True
            continue

        try:
            event = json.loads(line)
        except (json.JSONDecodeError, ValueError):
            print("Skipping line (could not parse JSON):", line, file=sys.stderr)
            continue

        if not isinstance(event, list) or len(event) < 3:
            continue

        timestamp, event_type, content = event[0], event[1], event[2]
        if event_type == "i":
            elem = ET.SubElement(root, "user_input")
            if strip_controls:
                draw()
                if last_key is None or (last_key.text or "").endswith(("\n", "\r")):
                    typed = ""
                input_line.key(content)
                before, pressed = (None if input_line.text is None else (input_line.text, input_line.place)), content
                keys = PASTE_MARK_RE.sub("", content)
                letters = SPECIAL_KEY_RE.sub("", keys)
                typed += letters
                last_key = elem
                hidden.key(elem, remove_invalid_xml_chars(hide_text(keys)), letters, keys, input_line.full_screen)
                content = name_keys(keys)
        elif event_type == "o":
            elem = ET.SubElement(root, "system_output")
            if strip_controls:
                entered = input_line.output(content)
                if entered and last_key is not None:
                    last_key.set("entered", remove_invalid_xml_chars(entered))
                output.append((elem, content, float(timestamp)))
        else:
            if event_type == "r" and strip_controls and (changed := window_width(content)):
                # What was shown before belongs to the old width.
                width = changed
                input_line.resize(width)
            continue

        elem.set("timestamp", str(timestamp))
        elem.text = remove_invalid_xml_chars(content)

    if root is None:
        raise ValueError("Empty or headerless recording")
    draw(last=True)

    return root


def started_program(cast_text: str) -> Optional[str]:
    """The program a recording begins with, from its header: `command`, or the SHELL."""
    try:
        header = json.loads(cast_text.lstrip().split("\n", 1)[0])
        environment = header.get("env") or {}
        words = str(header.get("command") or environment.get("SHELL") or "").split()
    except (AttributeError, ValueError):
        return None
    return words[0].rpartition("/")[2] or None if words else None


def separate_last_rows(cast_text: str) -> str:
    """Give the row in which a program waits an output of its own.

    A question such as "Continue? [Y/n]" often arrives together with the rows
    before it. Nothing is added or lost: such an output becomes two, the second
    one a millionth of a second later.
    """
    lines = cast_text.splitlines()
    result, block = lines[:1], []

    def close() -> None:
        for index in reversed(range(len(block))):
            time, text = block[index][1] or (0, "")
            head, newline, tail = text.rpartition("\n")
            if not newline:
                continue
            if CONTROL_CODE_RE.sub("", tail).strip() and CONTROL_CODE_RE.sub("", head).strip():
                block[index:index + 1] = [
                    (json.dumps([time, "o", head + newline]), None),
                    (json.dumps([round(time + 0.000001, 6), "o", tail]), None),
                ]
            break
        result.extend(line for line, _ in block)
        block.clear()

    for line in lines[1:]:
        try:
            event = json.loads(line)
            time, kind, text = event[0], event[1], event[2]
        except (ValueError, IndexError, KeyError, TypeError):
            block.append((line, None))
            continue
        if kind == "i":
            close()
        block.append((line, (time, text) if kind == "o" and len(event) == 3 else None))
    close()
    return "\n".join(result)


def prettify_xml(elem: ET.Element) -> str:
    rough = ET.tostring(elem, "utf-8")
    return xml.dom.minidom.parseString(rough).toprettyxml(indent="  ")


def cast_to_xml(cast_text: str, strip_annotations: bool = True, strip_controls: bool = False) -> str:
    root = parse_recording(cast_text.splitlines(), strip_annotations=strip_annotations, strip_controls=strip_controls)
    return prettify_xml(root)

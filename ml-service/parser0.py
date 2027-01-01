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

from input_line import InputLine

# Colors, cursor movements, window titles and other codes for the terminal.
CONTROL_CODE_RE = re.compile(
    r"\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[ -/]*[0-Z\\^-~]"
)
# The beginning of a code whose rest arrives with the next output.
UNFINISHED_CODE_RE = re.compile(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]{0,1000}\x1b?|[ -/]*)$")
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
    r"\[(?:(?:Ctrl\+|Alt\+|Shift\+)+(?:\w+|\S)|Esc|Tab|Backspace|"
    + "|".join(sorted({*CSI_LETTERS.values(), *CSI_NUMBERS.values(), "F3"}, key=len, reverse=True)) + r")\]"
)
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


def parse_recording(lines, strip_annotations: bool = False, strip_controls: bool = False) -> ET.Element:
    """Parse asciinema .cast lines (JSON header + one JSON array per event).

    `strip_controls` leaves out the codes a terminal never shows as text, and
    gives special keys a name. Where a line was finished with Enter, `entered` is
    the text that the terminal showed in it. The default only loses their first character, as the trained Model 0 expects.
    There is one element per event either way.
    """
    root = None
    unfinished = ""
    input_line, last_key = InputLine(), None
    header_parsed = False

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
                input_line.key(content)
                last_key = elem
                content = name_keys(PASTE_MARK_RE.sub("", content))
        elif event_type == "o":
            elem = ET.SubElement(root, "system_output")
            if strip_controls:
                entered = input_line.output(content)
                if entered and last_key is not None:
                    last_key.set("entered", remove_invalid_xml_chars(entered))
                content = CONTROL_CODE_RE.sub("", unfinished + content)
                rest = UNFINISHED_CODE_RE.search(content)
                unfinished = rest.group() if rest else ""
                content = content[: len(content) - len(unfinished)]
        else:
            continue

        elem.set("timestamp", str(timestamp))
        elem.text = remove_invalid_xml_chars(content)

    if root is None:
        raise ValueError("Empty or headerless recording")

    return root


def prettify_xml(elem: ET.Element) -> str:
    rough = ET.tostring(elem, "utf-8")
    return xml.dom.minidom.parseString(rough).toprettyxml(indent="  ")


def cast_to_xml(cast_text: str, strip_annotations: bool = True, strip_controls: bool = False) -> str:
    root = parse_recording(cast_text.splitlines(), strip_annotations=strip_annotations, strip_controls=strip_controls)
    return prettify_xml(root)

"""The text in the input line, as the terminal showed it.

Keys such as Up, Tab or Left change the input line in a way that only the
program knows. The program draws the result, so it can be read from its output:
the few control sequences below are what line editors use inside one line. For
everything else the answer is None, never a guess. A password is not shown, so
it is never part of the answer.
"""

import re
from typing import List, Optional

_TOKEN = re.compile(
    r"\x1b\[(?P<args>[0-9;?]*)(?P<csi>[@-~])"
    r"|(?P<title>\x1b\][^\x07\x1b]*(?:\x07|\x1b\\))"
    r"|(?P<text>[^\x00-\x1f\x7f]+)"
    r"|(?P<control>[\x00-\x1a\x1c-\x1f\x7f])"
)
_UNFINISHED = re.compile(r"\x1b(?:\[[0-9;?]*|\][^\x07\x1b]*\x1b?)?")
# Longer lines are wrapped, and then the program moves between rows.
_LONGEST = 400


class InputLine:
    """Follows the last row of a terminal and tells what stood there at Enter."""

    def __init__(self) -> None:
        self.cells: List[str] = []
        self.cursor = 0
        # False after something that is not read here, until the next row begins.
        self.known = True
        self.full_screen = False
        self.unfinished = ""
        self.prompt: Optional[str] = None  # What stood there before the first key.
        self.entered = False

    def key(self, text: str) -> None:
        if self.prompt is None or self.entered:
            self.prompt = "".join(self.cells) if self.known and self.cursor == len(self.cells) else ""
        self.entered = text.endswith(("\r", "\n"))

    def output(self, text: str) -> Optional[str]:
        """Draw this output; returns the line when it finishes an input."""
        finished = None
        text, self.unfinished = self.unfinished + text, ""
        position = 0
        while position < len(text):
            token = _TOKEN.match(text, position)
            if token is None:
                # The rest of this sequence comes with the next output, or is not known here.
                rest = text[position:]
                if len(rest) < 200 and _UNFINISHED.fullmatch(rest):
                    self.unfinished = rest
                    break
                self.known = False
                position += 1
                continue
            position = token.end()
            if token["text"]:
                for char in token["text"]:
                    self._put(char)
            elif token["csi"]:
                self._sequence(token["args"], token["csi"])
            elif token["control"] == "\n":
                if self.entered:
                    finished = self._line()
                    self.prompt, self.entered = None, False
                self.cells, self.cursor, self.known = [], 0, not self.full_screen
            elif token["control"] == "\r":
                self.cursor = 0
            elif token["control"] == "\b":
                self.cursor = max(0, self.cursor - 1)
            elif token["control"] not in (None, "\x07", "\x0f"):
                self.known = False
        return finished

    def _line(self) -> Optional[str]:
        line = "".join(self.cells)
        if not self.known or not self.prompt or not line.startswith(self.prompt):
            return None
        return line[len(self.prompt):].strip() or None

    def _put(self, char: str) -> None:
        if self.cursor >= _LONGEST:
            self.known = False
            return
        self.cells.extend(" " * (self.cursor + 1 - len(self.cells)))
        self.cells[self.cursor] = char
        self.cursor += 1

    def _sequence(self, args: str, name: str) -> None:
        if name in "hl" and args in ("?1049", "?1047", "?47"):
            self.full_screen, self.known = name == "h", False
            return
        if name == "h" and args == "?2004" and not self.full_screen:
            # A line editor says so directly before it draws its prompt: a new input begins.
            self.prompt, self.entered = None, False
            if not self.known:
                self.cells, self.cursor, self.known = [], 0, True
            return
        if name == "m" or (name in "hl" and args.startswith("?")):
            return  # Colours and modes such as bracketed paste.
        if args and not args.isdigit():
            self.known = False
            return
        number = int(args or 0)
        count = min(number or 1, _LONGEST)
        if name == "K" and number == 0:
            del self.cells[self.cursor:]
        elif name == "K" and number == 2:
            self.cells = []
        elif name == "J" and number == 0:
            del self.cells[self.cursor:]
        elif name == "P":
            del self.cells[self.cursor:self.cursor + count]
        elif name == "@":
            self.cells.extend(" " * (self.cursor - len(self.cells)))
            self.cells[self.cursor:self.cursor] = " " * count
        elif name == "X":
            for index in range(self.cursor, min(self.cursor + count, len(self.cells))):
                self.cells[index] = " "
        elif name == "C":
            self.cursor += count
        elif name == "D":
            self.cursor = max(0, self.cursor - count)
        elif name == "G":
            self.cursor = count - 1
        else:
            self.known = False

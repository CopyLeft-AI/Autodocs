"""The text in the input line, as the terminal showed it.

Keys such as Up, Tab or Left change the input line in a way that only the
program knows. The program draws the result, so it can be read from its output:
the few control sequences below are what line editors use inside one line. For
everything else the answer is None, never a guess. A password is not shown, so
it is never part of the answer.

A long line goes on in the next row of the window. Where it does depends on the
width of the window, so that is known here: all rows of the input stand behind
each other in `cells`, and a move to the row above is a move by one width.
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
# No person types more than this.
_LONGEST = 2000


class InputLine:
    """Follows the input at the end of a terminal and tells what stood there at Enter."""

    def __init__(self, width: Optional[int] = None) -> None:
        self.width = width or _LONGEST  # Columns of the window.
        self.cells: List[str] = []
        self.cursor = 0
        self.waits = False  # The last column of a row is written, and the next row has not begun.
        self.lowest = 0  # Where the last row begins that this input has used.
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

    def resize(self, width: int) -> None:
        """The window has another width now. What was longer than one row stands somewhere else, nobody knows where."""
        if len(self.cells) >= min(width, self.width):
            self.known = False
        self.width = width

    @property
    def text(self) -> Optional[str]:
        """What stands behind the prompt now, with its spaces; None when that is not certain."""
        line = "".join(self.cells)
        if not self.known or self.full_screen or not self.prompt or not line.startswith(self.prompt):
            return None
        return line[len(self.prompt):]

    @property
    def place(self) -> int:
        """Where the next key goes in `text`."""
        return self.cursor - len(self.prompt or "")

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
                elif self.known and self._row() < self.lowest:
                    self.cursor, self.waits = self._real() + self.width, False  # Down, inside of a long input.
                    continue
                self.cells, self.cursor, self.lowest, self.waits, self.known = [], 0, 0, False, not self.full_screen
            elif token["control"] == "\r":
                self.cursor, self.waits = self._row(), False
            elif token["control"] == "\b":
                self.cursor, self.waits = max(self._row(), self._real() - 1), False
            elif token["control"] not in (None, "\x07", "\x0f"):
                self.known = False
        return finished

    def _line(self) -> Optional[str]:
        line = "".join(self.cells)
        if not self.known or not self.prompt or not line.startswith(self.prompt):
            return None
        return line[len(self.prompt):].strip() or None

    def _real(self) -> int:
        """Behind the last column a terminal waits for the next character before it goes to the next row."""
        return self.cursor - 1 if self.waits else self.cursor

    def _row(self) -> int:
        """Where the row of the cursor begins."""
        return self._real() // self.width * self.width

    def _put(self, char: str) -> None:
        if self.cursor >= _LONGEST:
            self.known = False
            return
        self.cells.extend(" " * (self.cursor + 1 - len(self.cells)))
        self.cells[self.cursor] = char
        self.lowest = max(self.lowest, self.cursor // self.width * self.width)
        self.cursor += 1
        self.waits = self.cursor % self.width == 0

    def _sequence(self, args: str, name: str) -> None:
        if name in "hl" and args in ("?1049", "?1047", "?47"):
            self.full_screen, self.known = name == "h", False
            return
        if name == "h" and args == "?2004" and not self.full_screen:
            # A line editor says so directly before it draws its prompt: a new input begins.
            self.prompt, self.entered = None, False
            if not self.known:
                self.cells, self.cursor, self.lowest, self.waits, self.known = [], 0, 0, False, True
            return
        if name == "m" or (name in "hl" and args.startswith("?")):
            return  # Colours and modes such as bracketed paste.
        if args and not args.isdigit():
            self.known = False
            return
        number = int(args or 0)
        count = min(number or 1, _LONGEST)
        row = self._row()
        end = row + self.width
        self.cursor, self.waits = self._real(), False
        if name == "K" and number in (0, 2):
            begin = self.cursor if number == 0 else row
            self._set_row(begin, [], end)
        elif name == "J" and number == 0:
            del self.cells[self.cursor:]
        elif name == "P":
            self._set_row(self.cursor, self.cells[self.cursor + count:end], end)
        elif name == "@":
            self.cells.extend(" " * (self.cursor - len(self.cells)))
            self._set_row(self.cursor, [*" " * count, *self.cells[self.cursor:end]][:end - self.cursor], end)
        elif name == "X":
            for index in range(self.cursor, min(self.cursor + count, len(self.cells), end)):
                self.cells[index] = " "
        elif name == "A" and self.cursor >= count * self.width:
            self.cursor -= count * self.width
        elif name == "B" and row + count * self.width <= self.lowest:
            self.cursor += count * self.width
        elif name == "C":
            self.cursor = min(end - 1, self.cursor + count)
        elif name == "D":
            self.cursor = max(row, self.cursor - count)
        elif name == "G":
            self.cursor = min(end, row + count) - 1
        else:
            self.known = False

    def _set_row(self, begin: int, rest: List[str], end: int) -> None:
        """Write `rest` from here to the end of this row. Rows below stay where they are."""
        if len(self.cells) > end:
            rest = [*rest, *" " * (end - begin - len(rest))]
        self.cells[begin:end] = rest

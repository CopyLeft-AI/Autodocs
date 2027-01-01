"""What a program showed, as it stood on the screen in the end.

A terminal gets output in pieces of any size: the page of a pager is cut in the
middle of a word, and a progress display writes over itself a hundred times.
Here all output between two inputs of the person is drawn into rows. Each row
then belongs to the piece that wrote it, and a piece whose text was overwritten
has none left. So the pieces together are the text that stood there in the end.

This is no complete terminal. A row is as long as its text, and rows that leave
the screen at its top are kept, because the person did see them.
"""

import re
from dataclasses import dataclass
from typing import Dict, List, Optional, Set, Tuple

_TOKEN = re.compile(
    r"\x1b\[(?P<args>[0-?]*)(?P<between>[ -/]*)(?P<csi>[@-~])"
    r"|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)"
    r"|\x1b(?P<escape>[ -/]*[0-Z\\^-~])"
    r"|(?P<text>[^\x00-\x1f\x7f]+)"
    r"|(?P<control>[\x00-\x1a\x1c-\x1f\x7f])"
)
_UNFINISHED = re.compile(r"\x1b(?:\[[0-?]*[ -/]*|\][^\x07\x1b]{0,1000}\x1b?|[ -/]*)$")
# An overwritten row stays when nothing new came for this many seconds after it.
LONG_PAUSE = 10.0
_LARGEST = 100_000
_WIDEST = 1000  # Programs move the cursor far to the right to find the edge of the screen.

# "flow" are the rows that are written one after another, "page" those of a
# program that chooses the row itself, such as a pager or a status bar.
Place = Tuple[str, int]


@dataclass
class _Cell:
    char: str
    piece: int


class Screen:
    """Draws the pieces of output between two inputs."""

    def __init__(self, typed: str = "", unfinished: str = "", width: Optional[int] = None, echoed: bool = False) -> None:
        self.typed = typed  # What the person typed directly before, to find its echo.
        self.echoed = echoed  # Whether that echo was already seen: then only the first row can hold more of it.
        self.width = width or _WIDEST  # Columns of the window. A longer row goes on in the next one.
        self.wrapped: Set[Place] = set()  # Rows that go on.
        self.rows: Dict[Place, List[_Cell]] = {}
        self.kept: Dict[Place, List[Tuple[str, int, int]]] = {}  # Text, seconds, piece.
        self.space, self.row, self.column = "flow", 0, 0
        self.saved: Tuple[str, int, int] = ("flow", 0, 0)
        self.offset = 0  # How many rows the page has moved up.
        self.unfinished = unfinished  # The beginning of a code whose rest comes with the next output.
        self.time: Optional[float] = None

    def write(self, piece: int, text: str, time: float) -> None:
        if self.time is not None and time - self.time >= LONG_PAUSE:
            self._keep_row(round(time - self.time))
        self.time = time
        text, self.unfinished = self.unfinished + text, ""
        rest = _UNFINISHED.search(text)
        if rest:
            text, self.unfinished = text[: rest.start()], rest.group()
        for token in _TOKEN.finditer(text):
            if token["text"]:
                self._put(token["text"], piece)
            elif token["csi"]:
                self._sequence(token["args"], token["csi"])
            elif token["escape"]:
                self._escape(token["escape"])
            elif token["control"] == "\n":
                self._to(self.row + 1, 0)
            elif token["control"] == "\r":
                self.column = 0
            elif token["control"] == "\b":
                self.column = max(0, self.column - 1)
            elif token["control"] == "\t":
                self.column += 8 - self.column % 8

    def texts(self, pieces: int) -> List[str]:
        """The text that is left of each piece. A line break ends every row but the last."""
        # Text, piece, whether it can be an echo of a part of the keys, whether it goes on in the next row.
        shown: List[Tuple[str, int, bool, bool]] = []
        rows_typed = "\n" in self.typed.strip() or "\r" in self.typed.strip()
        for place in sorted({*self.rows, *self.kept, self._place()}, key=lambda place: (place[0], place[1])):
            cells = self.rows.get(place, [])
            text = "".join(cell.char for cell in cells)
            shown.extend(
                (f"{kept} (nothing new for {seconds} seconds)", piece, False, False)
                for kept, seconds, piece in self.kept.get(place, []) if kept != text.strip()
            )
            owner = next((cell.piece for cell in cells if cell.char != " "), -1)
            may_echo = not self.echoed or rows_typed or place == ("flow", 0)
            goes_on = place in self.wrapped and len(cells) >= self.width and bool(self.rows.get((place[0], place[1] + 1)))
            # The cursor waits behind the last row, also behind its spaces.
            shown.append((text if goes_on or place == self._place() else text.rstrip(), owner, may_echo, goes_on))
        while len(shown) > 1 and (not shown[0][0].strip() or self._is_echo(shown[0][0], shown[0][2])):
            shown.pop(0)
        result = [""] * pieces
        owner = 0
        for index, (text, piece, _, goes_on) in enumerate(shown):
            owner = max(owner, piece)
            result[owner] += text + ("\n" if index < len(shown) - 1 and not goes_on else "")
        return result

    def _place(self) -> Place:
        return self.space, self.row

    def _is_echo(self, text: str, may_be_part: bool = True) -> bool:
        """Whether a row above the output only shows once more what was typed."""
        shown, typed = "".join(text.split()), "".join(self.typed.split())
        return bool(shown and typed) and ((may_be_part and shown in typed) or shown.endswith(typed))

    def _keep_row(self, seconds: int) -> None:
        cells = self.rows.get(self._place(), [])
        text = "".join(cell.char for cell in cells).strip()
        if text:
            self.kept.setdefault(self._place(), []).append((text, seconds, cells[-1].piece))

    def _to(self, row: int, column: int) -> None:
        self.row = max(-_LARGEST, min(row, _LARGEST))
        self.column = max(0, column)

    def _put(self, text: str, piece: int) -> None:
        # Behind the last column the terminal waits: only the next character begins the next row.
        while self.column + len(text) > self.width:
            room = max(0, self.width - self.column)
            if room:
                self._put_in_row(text[:room], piece)
            self.wrapped.add(self._place())
            text = text[room:]
            self._to(self.row + 1, 0)
        self._put_in_row(text, piece)

    def _put_in_row(self, text: str, piece: int) -> None:
        cells = self.rows.setdefault(self._place(), [])
        if len(cells) < self.column:
            cells.extend(_Cell(" ", piece) for _ in range(self.column - len(cells)))
        cells[self.column:self.column + len(text)] = [_Cell(char, piece) for char in text]
        self._to(self.row, self.column + len(text))

    def _clear_from(self, row: int) -> None:
        for place in [place for place in self.rows if place[0] == self.space and place[1] >= row]:
            del self.rows[place]

    def _escape(self, name: str) -> None:
        if name == "7":
            self.saved = (self.space, self.row, self.column)
        elif name == "8":
            self.space, self.row, self.column = self.saved
        elif name == "M":
            if self.space == "page" and self.row <= self.offset:
                # The page moves down: a new row begins at its top.
                moved = {("page", row + 1): cells for (space, row), cells in self.rows.items() if space == "page"}
                self.rows = {place: cells for place, cells in self.rows.items() if place[0] != "page"} | moved
            else:
                self._to(self.row - 1, self.column)

    def _sequence(self, args: str, name: str) -> None:
        if args in ("?1049", "?1047", "?47"):
            # A program with a screen of its own: when it ends, that screen is gone.
            self.rows = {place: cells for place, cells in self.rows.items() if place[0] != "page"}
            if name == "h":
                self.saved = (self.space, self.row, self.column)
                self.space, self.row, self.column = "page", self.offset, 0
            else:
                self.space, self.row, self.column = self.saved
            return
        if args[:1] in ("?", ">", "="):
            return
        numbers = [int(number) if number.isdigit() else 0 for number in args.split(";")]
        count = max(1, min(numbers[0], _LARGEST))
        cells = self.rows.get(self._place(), [])
        if name in "Hf":
            column = numbers[1] if len(numbers) > 1 else 1
            self.space = "page"
            self._to(self.offset + count - 1, min(max(1, column), _WIDEST) - 1)
        elif name == "A":
            self._to(self.row - count, self.column)
        elif name in "BE":
            self._to(self.row + count, 0 if name == "E" else self.column)
        elif name == "F":
            self._to(self.row - count, 0)
        elif name == "C":
            self._to(self.row, min(self.column + count, _WIDEST))
        elif name == "D":
            self._to(self.row, self.column - count)
        elif name == "G":
            self._to(self.row, min(count, _WIDEST) - 1)
        elif name == "s":
            self.saved = (self.space, self.row, self.column)
        elif name == "u":
            self.space, self.row, self.column = self.saved
        elif name == "K":
            if numbers[0] == 0:
                del cells[self.column:]
            elif numbers[0] == 2:
                cells.clear()
        elif name == "J":
            if numbers[0] == 0:
                del cells[self.column:]
                self._clear_from(self.row + 1)
                if self.space == "flow":
                    # A status bar stands below what is written one after another.
                    self.rows = {place: cells for place, cells in self.rows.items() if place[0] != "page"}
            elif self.space == "page":
                self._clear_from(-_LARGEST)
        elif name == "P":
            del cells[self.column:self.column + count]
        elif name == "@" and cells:
            cells[self.column:self.column] = [_Cell(" ", cells[-1].piece) for _ in range(min(count, 1000))]
        elif name == "X":
            for cell in cells[self.column:self.column + count]:
                cell.char = " "

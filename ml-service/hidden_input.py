"""Text that a person typed and no terminal showed, for example a password.

It must not reach a model, a label or a log. Whether it is hidden follows only from
what the terminal showed, never from the words of a question:

- The program answers each key with a sign such as * or \u2022, or
- it shows nothing at all until the input is finished (at least three letters, and
  not in a program that uses the whole screen, where keys are often commands).

Such text becomes the key name [Hidden]. Its length is not told either.
"""

from typing import List, Optional, Tuple
import xml.etree.ElementTree as ET

HIDDEN = "[Hidden]"
MASKS = "*\u2022\u25cf\u2219\u00b7\u25aa\u25a0"
_FEWEST_SILENT = 3
# Enter, Ctrl+C and Ctrl+D end an input.
_ENDS = ("\r", "\n", "\x03", "\x04")


def _compact(text: str) -> str:
    return "".join(text.split())


class HiddenInput:
    """Follows one input, from the first key to the one that ends it."""

    def __init__(self) -> None:
        self.keys: List[Tuple[ET.Element, str, str]] = []  # Element, its text with [Hidden], the letters.
        self.masked = self.seen = self.full_screen = False

    def key(self, element: ET.Element, hidden_text: str, letters: str, raw: str, full_screen: bool) -> None:
        if self.ended:
            self.__init__()
        self.keys.append((element, hidden_text, letters))
        self.ending = raw.endswith(_ENDS)
        self.full_screen = full_screen

    ending = False

    @property
    def ended(self) -> bool:
        return bool(self.keys) and self.ending

    def output(self, raw: str, shown: List[str], prompt: Optional[str], last: bool = False) -> List[str]:
        """What a program showed after the last key: `raw` without control codes, `shown` as it stood
        on the screen in the end. Returns `shown` without the signs that stand for hidden text."""
        if not self.keys:
            return shown
        letters = self.keys[-1][2]
        row = next((row.strip() for row in "".join(shown).split("\n") if row.strip()), "")
        before = row.rstrip(MASKS).rstrip()
        # The program may draw its question again in front of the signs.
        only_signs = bool(row) and row != before and (not before or before == (prompt or "").strip())
        if only_signs and not self.seen and letters.strip(MASKS):
            self.masked = True
        if self.masked:
            self._hide()
            return self._without_signs(shown, before) if only_signs else shown
        if (self.ending and raw) or last:
            typed = _compact("".join(letters for _, _, letters in self.keys))
            if not self.seen and not self.full_screen and len(typed) >= _FEWEST_SILENT and typed not in _compact(raw):
                self._hide()
        elif raw.strip():
            self.seen = True
        return shown

    def _hide(self) -> None:
        for element, hidden_text, _ in self.keys:
            element.text = hidden_text
            element.attrib.pop("entered", None)

    @staticmethod
    def _without_signs(shown: List[str], before: str) -> List[str]:
        """Empty the row with the signs, also if it came in several pieces."""
        result = list(shown)
        for index, text in enumerate(result):
            row, newline, rest = text.partition("\n")
            result[index] = newline + rest
            if newline and row.strip():
                break
        return result

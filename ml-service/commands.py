"""From one prompt of the shell to the next: a command, and everything that came of it.

This is a fact of the recording and needs no model. The program with which the
recording begins, usually a shell, shows its prompt and waits. What happens until
it waits for the next time belongs to one command: the input, the output, and the
questions of a program with their answers. While it waits, nothing is worked on.
"""

import html
from typing import Dict, List, Optional, Sequence, Tuple

from conversation import UNKNOWN
from model1 import Event
from reading import ELEMENT_RE


def waiting_row(events: Sequence[Event], index: int) -> Optional[str]:
    """The row in which a program waits for the person, if this event is one; without its spaces at the end."""
    def elements(event: Event) -> List[Tuple[str, str]]:
        found = ELEMENT_RE.findall(event.prompt_xml or event.xml)
        return [(kind, html.unescape(text).replace("\r", "")) for kind, text in found]

    shown = elements(events[index])
    text = "".join(text for _, text in shown)
    # After a row that is complete, the cursor stands in the next one: nobody is asked.
    if any(kind == "user_input" for kind, _ in shown) or not text.strip() or text.endswith("\n") or "\n" in text.strip("\n"):
        return None
    after = elements(events[index + 1]) if index + 1 < len(events) else []
    return text.strip("\n").rstrip() if not after or after[0][0] == "user_input" else None


def prompts(events: Sequence[Event]) -> List[int]:
    """The events in which the program from the beginning waits for the next command."""
    rows: Dict[int, str] = {i: row for i in range(len(events)) if (row := waiting_row(events, i)) is not None}
    if not rows:
        return []
    first = min(rows)
    program = events[first].program
    # Another folder or computer changes the row, but not who waits.
    return [
        i for i, row in rows.items()
        if row == rows[first] or (program not in (None, UNKNOWN) and events[i].program == program)
    ]


def commands(events: Sequence[Event]) -> List[Tuple[int, int]]:
    """First and last event between two prompts, for all of them; empty when there is no prompt."""
    waiting = prompts(events)
    if not waiting:
        return []
    edges = [-1, *waiting, len(events)]
    return [(before + 1, after - 1) for before, after in zip(edges, edges[1:]) if after - before > 1]

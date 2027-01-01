"""Model 1: per-event annotation (summary + depth).

Direct port of the `annotator.py` written by
model0/EndToEndProcessWhole_file.ipynb (cell 7), the notebook's own
authoritative, self-contained Model 1 implementation. The in-process
`vllm.LLM` call is replaced by an HTTP call to a local Ollama endpoint
serving stock `gpt-oss:20b` (no fine-tuning, matches the notebook's
default MODEL_ID). Prompt text and few-shot block are copied verbatim.
"""
import html
import json
import os
import re
from dataclasses import dataclass, replace
from typing import Awaitable, Callable, Dict, List, Optional, Sequence, Tuple

from lxml import etree
import httpx

from cloudtemple import chat_completion
from llamacpp_chat import AnswerTooLong, chat_completion as llama_chat_completion
from inference_retry import InferenceTarget, inference_target
from inference_retry import IncompleteInferenceResponse, run_inference, subject
from hidden_input import HIDDEN
from conversation import LABEL_TOKENS, TYPED_CHARS, UNKNOWN, build_label_prompt, entered_line, finishes_input, input_line, shorten, typed_text
from reading import as_xml, event_lines
from terminal_prompt_prefix import COMMON_PREFIX, shared_terminal_prefix_enabled
from config import StepConfig, load_config
from context_window import estimate_tokens, history_budget, newest_that_fit

FEWSHOTS_BLOCK = """
EXAMPLES (for reference only)

EXAMPLE A — Starting a backup subtask (depth=-1)
neighbor_tail:
  - id=0 depth=0  summary="List project directory contents"
  - id=1 depth=0  summary="Inspect size of source and data folders"
currDepth: 0
input xml:
<event>
  <user_input>t</user_input><system_output>t</system_output>
  <user_input>a</user_input><system_output>a</system_output>
  <user_input>r</user_input><system_output>r</system_output>
  <user_input> </user_input><system_output> </system_output>
  <user_input>-</user_input><system_output>-</system_output>
  <user_input>c</user_input><system_output>c</system_output>
  <user_input>z</user_input><system_output>z</system_output>
  <user_input>f</user_input><system_output>f</system_output>
  <user_input> </user_input><system_output> </system_output>
  <user_input>b</user_input><system_output>b</system_output>
  <user_input>a</user_input><system_output>a</system_output>
  <user_input>c</user_input><system_output>c</system_output>
  <user_input>k</user_input><system_output>k</system_output>
  <user_input>u</user_input><system_output>u</system_output>
  <user_input>p</user_input><system_output>p</system_output>
  <user_input>.</user_input><system_output>.</system_output>
  <user_input>t</user_input><system_output>t</system_output>
  <user_input>a</user_input><system_output>a</system_output>
  <user_input>r</user_input><system_output>r</system_output>
  <user_input> </user_input><system_output> </system_output>
  <user_input>s</user_input><system_output>s</system_output>
  <user_input>r</user_input><system_output>r</system_output>
  <user_input>c</user_input><system_output>c</system_output>
  <system_output>Creating backup.tar...</system_output>
</event>
output:
{"annotation": "Create compressed backup archive of source data", "depth": -1}

═══════════════════════════════════════════════════════════════════════════════

EXAMPLE B — Continuing backup subtask (depth=0)
neighbor_tail:
  - id=2 depth=-1 summary="Create compressed backup archive of source data"
currDepth: -1
input xml:
<event>
  <user_input>l</user_input><system_output>l</system_output>
  <user_input>s</user_input><system_output>s</system_output>
  <user_input> </user_input><system_output> </system_output>
  <user_input>-</user_input><system_output>-</system_output>
  <user_input>l</user_input><system_output>l</system_output>
  <user_input>h</user_input><system_output>h</system_output>
  <user_input> </user_input><system_output> </system_output>
  <user_input>b</user_input><system_output>b</system_output>
  <user_input>a</user_input><system_output>a</system_output>
  <user_input>c</user_input><system_output>c</system_output>
  <user_input>k</user_input><system_output>k</system_output>
  <user_input>u</user_input><system_output>u</system_output>
  <user_input>p</user_input><system_output>p</system_output>
  <user_input>.</user_input><system_output>.</system_output>
  <user_input>t</user_input><system_output>t</system_output>
  <user_input>a</user_input><system_output>a</system_output>
  <user_input>r</user_input><system_output>r</system_output>
  <system_output>-rw-r--r-- 1 user staff 42M backup.tar</system_output>
</event>
output:
{"annotation": "Verify backup archive and check file size", "depth": 0}

═══════════════════════════════════════════════════════════════════════════════

EXAMPLE C — Finishing backup subtask (depth=+1)
neighbor_tail:
  - id=2 depth=-1 summary="Create compressed backup archive of source data"
  - id=3 depth=0  summary="Verify backup archive and check file size"
currDepth: -1
input xml:
<event>
  <user_input>m</user_input><user_input>v</user_input><user_input> </user_input>
  <user_input>b</user_input><user_input>a</user_input><user_input>c</user_input>
  <system_output>Moved to archive/</system_output>
</event>
output:
{"annotation": "Move backup to archive folder and complete backup task", "depth": 1}

═══════════════════════════════════════════════════════════════════════════════

EXAMPLE D — Starting test/debug subtask (depth=-1)
currDepth: 0
input xml:
<event>
  <user_input>p</user_input><user_input>y</user_input><user_input>t</user_input><user_input>e</user_input><user_input>s</user_input><user_input>t</user_input>
  <system_output>===== test session starts =====</system_output>
</event>
output:
{"annotation": "Start pytest test run for project", "depth": -1}

═══════════════════════════════════════════════════════════════════════════════

EXAMPLE E — Nested editor within environment setup (depth=-1)
currDepth: -1
input xml:
<event>
  <user_input>v</user_input><user_input>i</user_input><user_input>m</user_input>
  <system_output>Opening vim...</system_output>
</event>
output:
{"annotation": "Open config file in vim during environment setup", "depth": -1}

═══════════════════════════════════════════════════════════════════════════════

EXAMPLE F — Exit editor, stay in parent task (depth=+1)
currDepth: -2
input xml:
<event>
  <user_input>:</user_input><user_input>w</user_input><user_input>q</user_input>
  <system_output>(venv) $</system_output>
</event>
output:
{"annotation": "Save config changes and exit vim", "depth": 1}
"""


@dataclass
class Event:
    idx: int
    xml: str
    depth_xml: Optional[int] = None
    summary_xml: Optional[str] = None
    # What the model reads instead of `xml`: the same lines without control codes.
    prompt_xml: Optional[str] = None
    # The program that speaks here, or that the person talks to, as Model 0 named it.
    program: Optional[str] = None


def load_events(xml_path: str) -> List[Event]:
    return events_of(etree.parse(xml_path).getroot())


def events_of(root) -> List[Event]:
    return [
        Event(idx=i, xml=etree.tostring(ev_el, encoding="unicode"))
        for i, ev_el in enumerate(root.xpath("//event"))
    ]


def compute_curr_depth_upto(events: List[Event], idx: int) -> int:
    curr = 0
    for i in range(idx):
        dep = events[i].depth_xml
        if dep is None:
            continue
        if dep == -1:
            curr -= 1
        elif dep > 0:
            curr += dep
    return curr


def still_open(events: List[Event], idx: int) -> str:
    """The summaries of what was opened and not yet closed before events[idx]."""
    opened: List[str] = []
    for event in events[:idx]:
        if event.depth_xml == -1:
            opened.append(event.summary_xml or "unknown")
        elif event.depth_xml and event.depth_xml > 0:
            del opened[-event.depth_xml:]
    return " > ".join(opened) or "nothing"


def input_start(events: Sequence[Event], idx: int) -> int:
    """Where the input of this segment began: an input is cut at its corrections, and ends with Enter."""
    xml = [event.prompt_xml or event.xml for event in events[: idx + 1]]
    start = idx
    while "<user_input" in xml[start] and start > 0 and "<user_input" in xml[start - 1] and not finishes_input(xml[start - 1]):
        start -= 1
    return start


def input_before(events: Sequence[Event], idx: int) -> str:
    """The earlier segments of the same input, as XML; empty at its beginning."""
    return "".join(event.prompt_xml or event.xml for event in events[input_start(events, idx):idx])


def screen_before(events: Sequence[Event], idx: int) -> str:
    """The last rows that a program showed directly before the person began this input."""
    first = input_start(events, idx)
    if first == 0 or "<user_input" not in (events[idx].prompt_xml or events[idx].xml):
        return ""
    shown = [
        " ".join(row.split())
        for event in events[max(0, first - 2):first]
        for line in event_lines(event.prompt_xml or event.xml) if not line.person
        for row in line.text.splitlines() if row.strip()
    ]
    return "\n".join(shorten(row, 120) for row in shown[-3:])


def event_line(event: Event, label: Dict, xml: str) -> str:
    """One event as a line of a job's result."""
    line = {"idx": event.idx, "depth": label["depth"], "summary": label["summary"], "xml": xml}
    return json.dumps({**line, "program": event.program} if event.program else line)


def last_input(events: Sequence[Event], idx: int) -> str:
    """What the person did directly before this output, as far as the terminal showed it."""
    if idx == 0 or "<user_input" in (events[idx].prompt_xml or events[idx].xml):
        return ""
    before = events[idx - 1].prompt_xml or events[idx - 1].xml
    if "<user_input" not in before:
        return ""
    if finishes_input(before):
        # A password is not shown, so it is not repeated here either.
        line = entered_line(before)
        return f"{line}[Enter]" if line else ""
    return shorten("".join(line.text for line in event_lines(before) if line.person), TYPED_CHARS)


def make_flush_package(events: List[Event], upto_idx: int, K: int = 1, neighbor_budget_tokens: int = 0) -> Dict:
    """Targets plus a sliding window of earlier annotations.

    The window holds the newest earlier events whose "id/depth/summary" lines
    fit `neighbor_budget_tokens` (0 means no neighbors).
    """
    target_idxs = list(range(max(0, upto_idx - K + 1), upto_idx + 1))
    neighbor_idxs = list(range(0, target_idxs[0]))

    def get_sum(i):
        return events[i].summary_xml if (0 <= i < len(events) and events[i].summary_xml) else "???"

    def get_dep(i):
        return events[i].depth_xml if (0 <= i < len(events) and events[i].depth_xml is not None) else 999

    neighbor_info = newest_that_fit(
        [f"- id={i} depth={get_dep(i)}  summary={get_sum(i)}" for i in neighbor_idxs],
        neighbor_budget_tokens,
    )
    target_events = [events[i].prompt_xml or events[i].xml for i in target_idxs if 0 <= i < len(events)]

    return {
        "target_idxs": target_idxs,
        "neighbor_info": neighbor_info,
        "target_events": target_events,
        "currDepth": compute_curr_depth_upto(events, target_idxs[0]),
        "stillOpen": still_open(events, target_idxs[0]),
        "program": events[target_idxs[0]].program if target_events else None,
        "screenBefore": screen_before(events, target_idxs[0]) if target_events and events[target_idxs[0]].prompt_xml else "",
        "lastInput": last_input(events, target_idxs[0]) if target_events and events[target_idxs[0]].prompt_xml else "",
        "inputBefore": input_before(events, target_idxs[0]) if target_events else "",
    }


def build_inputs(pkg: dict, depth_in_words: bool = False) -> str:
    """The <inputs> block: earlier answers, the depth, and the event to annotate.

    General models tend to copy a number for the current depth into their
    answer; `depth_in_words` names what is still open instead.
    """
    MAX_CHARS = 3000
    truncated_targets = []

    for i, xml in zip(pkg["target_idxs"], pkg["target_events"]):
        if depth_in_words:
            lines = event_lines(xml)
            xml = "\n".join(as_xml(line, MAX_CHARS // max(1, min(len(lines), 6))) for line in lines) or xml
        if len(xml) > MAX_CHARS:
            snipped_xml = (
                xml[:1000]
                + f"\n\n... [ ✂️ SYSTEM OUTPUT TRUNCATED - HIDDEN {len(xml) - MAX_CHARS} CHARACTERS ] ...\n\n"
                + xml[-2000:]
            )
            truncated_targets.append(f'<target id="{i}">\n{snipped_xml}\n</target>')
        else:
            truncated_targets.append(f'<target id="{i}">\n{xml}\n</target>')

    targets_xml = "\n".join(truncated_targets)
    neighbor_lines = pkg.get("neighbor_info") or []
    # Same shape as the few-shot examples ("neighbor_tail:" followed by lines).
    neighbors_block = (
        "\n  <neighbor_tail>\n" + "\n".join(f"  {line}" for line in neighbor_lines) + "\n  </neighbor_tail>"
        if neighbor_lines else ""
    )

    depth = (
        f"<still_open>{pkg['stillOpen']}</still_open>" if depth_in_words
        else f"<curr_depth>{pkg.get('currDepth', 0)}</curr_depth>"
    )
    if depth_in_words and pkg.get("program") not in (None, UNKNOWN):
        depth += f"\n  <program>{pkg['program']}</program>"
    if depth_in_words and pkg.get("screenBefore"):
        depth += f"\n  <screen_before>{html.escape(pkg['screenBefore'], quote=False)}</screen_before>"
    if depth_in_words and pkg.get("lastInput"):
        depth += f"\n  <last_input>{html.escape(pkg['lastInput'], quote=False)}</last_input>"
    typed = typed_text(pkg["target_events"][0]) if depth_in_words else None
    if typed is None and depth_in_words and HIDDEN in pkg["target_events"][0]:
        typed = HIDDEN  # Otherwise a hidden password looks like an input without text.
    # With keys such as Up or Tab only the terminal knows the line.
    entered = entered_line(pkg["target_events"][0]) if depth_in_words else None
    if entered and input_line((pkg.get("inputBefore") or "") + pkg["target_events"][0]) is None:
        depth += f"\n  <finished_line>{entered}</finished_line>"
    if typed:
        depth += f"\n  <typed>{typed}</typed>"
    if depth_in_words and pkg.get("inputBefore"):
        before = input_line(pkg["inputBefore"])
        after = input_line(pkg["inputBefore"] + pkg["target_events"][0])
        if before is not None and after is not None:
            for name, line in (("line_before", before), ("line_after", after)):
                depth += f"\n  <{name}>{shorten(line.strip(), TYPED_CHARS)}</{name}>"
    return f"""<inputs>{neighbors_block}
  {depth}
  <target_events>\n{targets_xml}\n  </target_events>
</inputs>"""


def build_instruction(pkg: dict, summary_word_limit: int = 50, thinking: bool = True) -> str:
    common_start = (
        COMMON_PREFIX + "\n\n"
        if shared_terminal_prefix_enabled()
        else ""
    )

    think_first = """<think_first>
- Keep reasoning CONCISE and FOCUSED
- In <think>...</think>: analyze the command, check depth logic, then conclude
- Aim for 2-3 sentences of reasoning maximum
- Skip obvious observations
- Use neighbors ONLY for continuity; do not invent context.
</think_first>

""" if thinking else ""
    output_rule = (
        "You MUST wrap your reasoning in <think>...</think> tags.\n"
        "After the closing </think> tag, you MUST output EXACTLY ONE valid JSON object on a new line. Do not output anything after the JSON."
        if thinking else
        "You MUST output EXACTLY ONE valid JSON object and nothing else. Do not explain your reasoning.\n"
        "Use neighbors ONLY for continuity; do not invent context."
    )

    return f"""{common_start}<task>
You are an expert terminal session annotator. Identify goals/subgoals and generate concise action summaries.
</task>

{think_first}<rules>
- the user's keystrokes appear separately; combine them to form the full command before interpreting it
- depth is an integer (≥ -1); -1 for subevent (new task started), 0 for same level (still doing the same task), >0 to exit levels (ended one or multiple tasks)
- maintain stack invariant: currDepth ≤ 0; if depth == -1 then currDepth -= 1; if depth > 0 then currDepth += depth
- write action-oriented summaries; avoid "user", "they", "typed", "inputs", "enters a command
- depth is relative to the previous events and nothing else"
</rules>

<output_format>
{output_rule}
{{"annotation": "<action summary ≤{summary_word_limit} words>", "depth": <integer ≥ -1>}}
</output_format>

DEPTH SEMANTICS:
- depth = -1: STARTING a new subtask (entering deeper level)
- depth = 0:  CONTINUING at same level (ongoing work)
- depth = +1: FINISHING a subtask (returning to parent level)

<examples>
{FEWSHOTS_BLOCK}
</examples>

{build_inputs(pkg)}"""


def instruction_for(step: StepConfig, pkg: dict, thinking: bool) -> str:
    """The prompt of the job's style."""
    if step.prompt_style == "conversation":
        return build_label_prompt(build_inputs(pkg, depth_in_words=True), step.summary_word_limit)
    return build_instruction(pkg, step.summary_word_limit, thinking)


def parse_depth_summary_pairs(text: str) -> List[Tuple[int, str]]:
    dec = json.JSONDecoder()
    out: List[Tuple[int, str]] = []

    if "</think>" in text:
        text = text.split("</think>")[-1].strip()

    i = 0
    while True:
        start = text.find("{", i)
        if start == -1:
            break
        try:
            obj, end = dec.raw_decode(text, start)
            if isinstance(obj, dict) and "depth" in obj and "annotation" in obj:
                out.append((int(obj["depth"]), str(obj["annotation"])))
            i = end
        except (json.JSONDecodeError, ValueError, TypeError):
            i = start + 1
    return out


async def generate(client: httpx.AsyncClient, instruction: str, step: Optional[StepConfig] = None, *, defer_long_retries: bool = False) -> str:
    step = step or load_config().steps["annotate"]
    return await run_inference(step, lambda: _generate_once(client, instruction, step, defer_long_retries=defer_long_retries))


async def _generate_once(client: httpx.AsyncClient, instruction: str, step: StepConfig, *, defer_long_retries: bool) -> str:
    """Send one annotation prompt to the configured summary model; return its text."""
    if step.is_chat:
        return await chat_completion(
            client,
            model=step.model,
            prompt=instruction,
            max_tokens=step.max_tokens,
            timeout_seconds=step.timeout_seconds,
            base_url=step.base_url,
            api_key=step.api_key,
            max_attempts=1,
            defer_long_retries=defer_long_retries,
        )

    if step.backend == "llamacpp":
        return await llama_chat_completion(
            client,
            instruction,
            step,
            stream=True,
        )

    if step.backend != "ollama":
        raise ValueError(f"Unsupported backend: {step.backend}")

    resp = await client.post(
        f"{step.base_url}/api/chat",
        json={
            "model": step.model,
            "messages": [{"role": "user", "content": instruction}],
            "stream": False,
            "think": step.reasoning_effort,
            "options": {
                "temperature": 0.0,
                "num_predict": step.max_tokens,
                "repeat_penalty": 1.2 if step.prompt_style == "trained" else 1.0,
                # Ollama defaults to n_threads=1 unless told per request.
                "num_thread": step.num_thread,
            },
        },
        timeout=step.timeout_seconds,
    )
    resp.raise_for_status()
    data = resp.json()
    message = data.get("message", {})
    thinking = message.get("thinking", "")
    content = message.get("content", "")
    # Reassemble in the shape parse_depth_summary_pairs() expects: reasoning
    # followed by a closing </think> tag, then the JSON.
    return f"{thinking}</think>{content}" if thinking else content


ProgressCallback = Callable[[int, int, int], Awaitable[None]]


async def annotate_one(
    events: List[Event],
    upto: int,
    client: httpx.AsyncClient,
    step: Optional[StepConfig] = None,
    *,
    defer_long_retries: bool = False,
) -> Optional[Dict[str, object]]:
    """Annotate events[upto], using only events[:upto] as context.

    Returns {"depth", "summary"} (also stored on the event), or None when the
    model gave no usable answer for an oversized event. Because it reads no
    event after `upto`, events can be appended while earlier ones are annotated.
    """
    step = step or load_config().steps["annotate"]
    conversation = step.prompt_style == "conversation"
    if conversation:
        step = replace(step, max_tokens=min(step.max_tokens, LABEL_TOKENS))
    success = False
    invalid_response_seen = False
    text = ""
    pkg: Dict = {}
    retry_options = {"defer_long_retries": True} if defer_long_retries else {}

    # Window size: whatever the context buffer leaves after the fixed prompt and
    # the answer. If the server still says it is too long, shrink the window.
    # The prompt itself asks for <think>, so it must follow the job's choice too.
    # Other backends have no such switch yet and keep their prompt.
    thinking = step.allow_thinking or step.backend != "llamacpp"
    base_tokens = estimate_tokens(instruction_for(step, make_flush_package(events, upto), thinking))
    budget = history_budget(base_tokens, step.output_tokens)
    # When the thinking takes the whole answer, the same question is asked once more without it.
    attempts = [(size, thinking) for size in dict.fromkeys([budget, budget // 2, budget // 5, 0])]
    while attempts:
        attempt_budget, thinking = attempts.pop(0)
        step = replace(step, allow_thinking=step.allow_thinking and thinking)
        pkg = make_flush_package(events, upto, neighbor_budget_tokens=attempt_budget)
        instr = instruction_for(step, pkg, thinking)
        try:
            token = subject.set(f"event {upto + 1} · context budget {attempt_budget} tokens")
            target_token = inference_target.set(
                InferenceTarget(event_index=events[upto].idx)
            )
            try:
                text = await generate(client, instr, step, **retry_options)
            finally:
                inference_target.reset(target_token)
                subject.reset(token)
            if parse_depth_summary_pairs(text):
                success = True
                break
            invalid_response_seen = True
        except AnswerTooLong as error:
            if not conversation:
                raise
            invalid_response_seen = True
            if thinking and not error.thinking_ended:
                # There is no answer yet. While thinking, a model also quotes the examples of the prompt.
                attempts = [(size, False) for size in dict.fromkeys([attempt_budget, *(size for size, _ in attempts)])]
                continue
            # Models sometimes give the label and then keep writing.
            if parse_depth_summary_pairs(error.partial):
                text = error.partial
                success = True
                break
        except httpx.HTTPStatusError as e:
            if e.response.status_code in (400, 413) or "context" in e.response.text.lower():
                continue
            raise

    if not success:
        if invalid_response_seen and conversation:
            # One label is not worth the whole job. Say so instead of guessing;
            # the person can write it in the editor.
            text = '{"annotation": "No label: the model gave no usable answer.", "depth": 0}'
        elif invalid_response_seen:
            raise RuntimeError(
                f"Model 1 returned no valid annotation JSON for event {upto} "
                "after all attempts."
            )
        else:
            text = '{"annotation": "Event payload too large for context window.", "depth": 0}'

    pairs = parse_depth_summary_pairs(text)
    if not pairs:
        return None
    depth, ann = pairs[0]
    target_idx = pkg["target_idxs"][0]
    if conversation and "<user_input" not in events[target_idx].xml:
        depth = 0  # Only an input opens or closes a program. The prompt says so too.
    events[target_idx].depth_xml = depth
    events[target_idx].summary_xml = ann
    return {"depth": depth, "summary": ann}


async def annotate_events(
    events: List[Event],
    client: httpx.AsyncClient,
    progress_callback: Optional[ProgressCallback] = None,
    step: Optional[StepConfig] = None,
    *,
    defer_long_retries: bool = False,
) -> Dict[int, Dict[str, object]]:
    step = step or load_config().steps["annotate"]
    pred: Dict[int, Dict[str, object]] = {}

    for upto in range(len(events)):
        result = await annotate_one(events, upto, client, step, defer_long_retries=defer_long_retries)
        if result is not None:
            pred[upto] = result

        if progress_callback:
            await progress_callback(upto + 1, len(events), len(pred))

    return pred

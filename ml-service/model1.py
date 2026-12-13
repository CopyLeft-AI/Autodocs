"""Model 1: per-event annotation (summary + depth).

Direct port of the `annotator.py` written by
model0/EndToEndProcessWhole_file.ipynb (cell 7), the notebook's own
authoritative, self-contained Model 1 implementation. The in-process
`vllm.LLM` call is replaced by an HTTP call to a local Ollama endpoint
serving stock `gpt-oss:20b` (no fine-tuning, matches the notebook's
default MODEL_ID). Prompt text and few-shot block are copied verbatim.
"""
import json
import os
import re
from dataclasses import dataclass
from typing import Awaitable, Callable, Dict, List, Optional, Tuple

from lxml import etree
import httpx

from cloudtemple import chat_completion
from inference_retry import IncompleteInferenceResponse, run_inference, subject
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


def load_events(xml_path: str) -> List[Event]:
    tree = etree.parse(xml_path)
    root = tree.getroot()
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
    target_events = [events[i].xml for i in target_idxs if 0 <= i < len(events)]

    return {
        "target_idxs": target_idxs,
        "neighbor_info": neighbor_info,
        "target_events": target_events,
        "currDepth": compute_curr_depth_upto(events, target_idxs[0]),
    }


def build_instruction(pkg: dict, summary_word_limit: int = 50) -> str:
    MAX_CHARS = 3000
    truncated_targets = []

    for i, xml in zip(pkg["target_idxs"], pkg["target_events"]):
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

    common_start = (
        COMMON_PREFIX + "\n\n"
        if shared_terminal_prefix_enabled()
        else ""
    )

    return f"""{common_start}<task>
You are an expert terminal session annotator. Identify goals/subgoals and generate concise action summaries.
</task>

<think_first>
- Keep reasoning CONCISE and FOCUSED
- In <think>...</think>: analyze the command, check depth logic, then conclude
- Aim for 2-3 sentences of reasoning maximum
- Skip obvious observations
- Use neighbors ONLY for continuity; do not invent context.
</think_first>

<rules>
- the user's keystrokes appear separately; combine them to form the full command before interpreting it
- depth is an integer (≥ -1); -1 for subevent (new task started), 0 for same level (still doing the same task), >0 to exit levels (ended one or multiple tasks)
- maintain stack invariant: currDepth ≤ 0; if depth == -1 then currDepth -= 1; if depth > 0 then currDepth += depth
- write action-oriented summaries; avoid "user", "they", "typed", "inputs", "enters a command
- depth is relative to the previous events and nothing else"
</rules>

<output_format>
You MUST wrap your reasoning in <think>...</think> tags.
After the closing </think> tag, you MUST output EXACTLY ONE valid JSON object on a new line. Do not output anything after the JSON.
{{"annotation": "<action summary ≤{summary_word_limit} words>", "depth": <integer ≥ -1>}}
</output_format>

DEPTH SEMANTICS:
- depth = -1: STARTING a new subtask (entering deeper level)
- depth = 0:  CONTINUING at same level (ongoing work)
- depth = +1: FINISHING a subtask (returning to parent level)

<examples>
{FEWSHOTS_BLOCK}
</examples>

<inputs>{neighbors_block}
  <curr_depth>{pkg.get("currDepth", 0)}</curr_depth>
  <target_events>\n{targets_xml}\n  </target_events>
</inputs>"""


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
        if not step.base_url:
            raise ValueError("The annotate step needs a base URL for llama.cpp")

        chunks: list[str] = []
        truncated = False
        finished = False

        async with client.stream(
            "POST",
            f"{step.base_url}/chat/completions",
            json={
                "model": step.model,
                "messages": [{"role": "user", "content": instruction}],
                "stream": True,
                "temperature": 0.0,
                "max_tokens": step.max_tokens,
                "repeat_penalty": 1.2,
            },
            timeout=httpx.Timeout(
                connect=30.0,
                read=step.timeout_seconds,
                write=30.0,
                pool=30.0,
            ),
        ) as resp:
            if resp.is_error:
                await resp.aread()  # So the caller can inspect the error body.
            resp.raise_for_status()
            async for line in resp.aiter_lines():
                if not line.startswith("data:"):
                    continue
                data = line[5:].strip()
                if data == "[DONE]":
                    finished = True
                    break
                if not data:
                    continue
                packet = json.loads(data)
                for choice in packet.get("choices", []):
                    if choice.get("finish_reason") is not None:
                        finished = True
                    if choice.get("finish_reason") == "length":
                        truncated = True
                    content = choice.get("delta", {}).get("content")
                    if isinstance(content, str):
                        chunks.append(content)

        if truncated:
            raise RuntimeError(
                "llama.cpp reached max_tokens before completing the response."
            )
        if not finished:
            raise IncompleteInferenceResponse("llama.cpp closed the annotation stream without a completion marker.")
        return "".join(chunks)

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
                "repeat_penalty": 1.2,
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
    success = False
    invalid_response_seen = False
    text = ""
    pkg: Dict = {}
    retry_options = {"defer_long_retries": True} if defer_long_retries else {}

    # Window size: whatever the context buffer leaves after the fixed prompt and
    # the answer. If the server still says it is too long, shrink the window.
    base_tokens = estimate_tokens(build_instruction(make_flush_package(events, upto), step.summary_word_limit))
    budget = history_budget(base_tokens, step.max_tokens)
    for attempt_budget in dict.fromkeys([budget, budget // 2, budget // 5, 0]):
        pkg = make_flush_package(events, upto, neighbor_budget_tokens=attempt_budget)
        instr = build_instruction(pkg, step.summary_word_limit)
        try:
            token = subject.set(f"event {upto + 1} · context budget {attempt_budget} tokens")
            try:
                text = await generate(client, instr, step, **retry_options)
            finally:
                subject.reset(token)
            if parse_depth_summary_pairs(text):
                success = True
                break
            invalid_response_seen = True
        except httpx.HTTPStatusError as e:
            if e.response.status_code in (400, 413) or "context" in e.response.text.lower():
                continue
            raise

    if not success:
        if invalid_response_seen:
            raise RuntimeError(
                f"Model 1 returned no valid annotation JSON for event {upto} "
                "after all attempts."
            )
        text = '{"annotation": "Event payload too large for context window.", "depth": 0}'

    pairs = parse_depth_summary_pairs(text)
    if not pairs:
        return None
    depth, ann = pairs[0]
    target_idx = pkg["target_idxs"][0]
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

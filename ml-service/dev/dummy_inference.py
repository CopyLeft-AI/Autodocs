"""Dummy inference server for developing and testing ml-service without models.

Speaks the three wire formats ml-service can call, so no GPU, Ollama or API key
is needed:

  llama.cpp   POST /completions, POST /chat/completions (streamed)
  Ollama      POST /api/generate, POST /api/chat
  OpenAI      POST /v1/chat/completions (streamed on request; Bearer key is recorded, not checked)

Answers are deterministic and cheap: model 0 says "new" when a command starts
(a user_input directly after system_output), model 1 returns a short canned
summary. It also records how many requests ran at the same time, so tests can
prove that parallel requests really overlap.

  GET  /stats        {"requests", "inFlight", "maxInFlight", "model0", "model1"}
  POST /stats/reset  zero the counters

Run:  DUMMY_LATENCY_MS=200 python ml-service/dev/dummy_inference.py --port 8600
Then: LLM_BACKEND=llamacpp LLAMACPP_BASE_URL=http://127.0.0.1:8600
      AUTODOCS_INFERENCE_LOCATION=remote   (treat it as a remote API)

Env: DUMMY_LATENCY_MS (default 100) delay added to every answer;
     DUMMY_FAIL_EVERY=N makes every Nth request return HTTP 500.
"""

import argparse
import asyncio
import json
import os
import re
from contextlib import asynccontextmanager

import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import StreamingResponse

app = FastAPI(title="autodocs-dummy-inference")
SPLIT_TASK = "### YOUR TASK: SPLIT THE RECORDING"
GROUP_TASK = "### YOUR TASK: GROUP THE STEPS"
GOALS_TASK = "### YOUR TASK: FIND THE GOALS"
COMMAND_TASK = "### YOUR TASK: NAME THE WHOLE COMMAND"
MARKS_TASK = "### YOUR TASK: FIND THE ERRORS"
OUTCOMES_TASK = "### YOUR TASK: SAY WHAT WORKED"
stats = {"requests": 0, "inFlight": 0, "maxInFlight": 0, "model0": 0, "model1": 0, "models": {}, "lastAuthorization": None}


def latency_seconds() -> float:
    return float(os.getenv("DUMMY_LATENCY_MS", "100")) / 1000


@asynccontextmanager
async def tracked(kind: str):
    """Count the request, hold it for the configured latency, track overlap."""
    stats["requests"] += 1
    stats[kind] += 1
    every = int(os.getenv("DUMMY_FAIL_EVERY", "0"))
    if every and stats["requests"] % every == 0:
        raise HTTPException(status_code=500, detail="dummy failure (DUMMY_FAIL_EVERY)")
    stats["inFlight"] += 1
    stats["maxInFlight"] = max(stats["maxInFlight"], stats["inFlight"])
    try:
        await asyncio.sleep(latency_seconds())
        yield
    finally:
        stats["inFlight"] -= 1


def model0_answer(prompt: str) -> str:
    """'new' when the target chunk is a user_input right after system output."""
    # rpartition: the system prompt itself also mentions "### TARGET LINE".
    head, _, target = prompt.rpartition("### TARGET LINE (Extract")
    context = head.rpartition("### CONTEXT")[2]
    tags = re.findall(r"<(user_input|system_output)\b", context)
    follows_output = bool(tags) and tags[-1] == "system_output"
    target_chunk = target.partition("\n")[2].lstrip()
    return "new" if target_chunk.startswith("<user_input") and follows_output else "old"


def split_answer(prompt: str) -> str:
    """Prompt style "conversation": name every segment of the recording."""
    recording = prompt.rpartition("### RECORDING, line ")[2]
    segments, running = [], "dummysh"
    for kind, line, text in re.findall(r'<(user_input|system_output) line="(\d+)">(.*?)</\1>', recording, re.S):
        if kind == "user_input":
            command = re.match(r"([\w.-]+) .*\[Enter\]$", text, re.S)
            running = command[1][:30] if command else running
        elif re.search(r"[$#] $", text):
            running = "dummysh"
        segments.append((line, "person: enters something" if kind == "user_input" else f"{running}: says something", text.split("\n")[0]))
    return "\n".join(f'{words}: "{text}" on line {line}' for line, words, text in segments)


def model1_answer(prompt: str) -> str:
    """Canned annotation naming the target event, in the format model 1 must use."""
    match = re.search(r'<target id="(\d+)">', prompt)
    index = int(match.group(1)) if match else 0
    depth = -1 if index == 0 else 0
    return f'<think>Dummy reasoning for event {index}.</think>\n{json.dumps({"annotation": f"Dummy summary of event {index}", "depth": depth})}'


def marks_answer(prompt: str) -> str:
    """An error is what the person deletes directly afterwards; the next input repairs it."""
    steps = re.findall(r'^(\d+)\. (person|program) "(\[Backspace)?', prompt.rpartition("### STEPS, number ")[2], re.M)
    lines = []
    for (number, actor, deletes), (_, _, next_deletes), after in zip(steps, steps[1:], [*steps[2:], None]):
        if actor == "person" and next_deletes and not deletes:
            last = int(number) + (2 if after and after[1] == "person" else 1)
            lines.append(f"Dummy error {number}: error {number}, repair {int(number) + 1} to {last}")
    return "\n".join(lines) or "none"


def outcomes_answer(prompt: str) -> str:
    """Whatever mentions an error failed."""
    steps = dict(re.findall(r"^(\d+)\. (.*)", prompt.rpartition("### STEPS, number ")[2], re.M))
    judged = re.findall(r"\d+", prompt.rpartition("### STEPS TO JUDGE")[2])
    return "\n".join(f"{number}: dummy reason, {'failure' if re.search('error|not found', steps.get(number, ''), re.I) else 'success'}" for number in judged)


def list_answer(prompt: str) -> str:
    if OUTCOMES_TASK in prompt:
        return outcomes_answer(prompt)
    return marks_answer(prompt) if MARKS_TASK in prompt else group_answer(prompt)


def asks_for_list(prompt: str) -> bool:
    return any(task in prompt for task in (GROUP_TASK, GOALS_TASK, COMMAND_TASK, MARKS_TASK, OUTCOMES_TASK))


def group_answer(prompt: str) -> str:
    """Branches: a goal for every three steps, and smaller groups only where the list is long."""
    numbers = [int(n) for n in re.findall(r"^(\d+)\. ", prompt.rpartition("### STEPS, number ")[2], re.M)]
    if COMMAND_TASK in prompt:
        return f"Dummy command: {numbers[0]} to {numbers[-1]}, success\nDummy part: {numbers[1]} to {numbers[2]}, unclear"
    if GOALS_TASK not in prompt and len(numbers) <= 3:
        return "none"
    parts = [numbers[i:i + 3] for i in range(0, len(numbers), 3)]
    return "\n".join(f"Dummy goal {part[0]}: {part[0]} to {part[-1]}, success" for part in parts)


def streamed(text: str) -> StreamingResponse:
    def stream():
        yield f"data: {json.dumps({'choices': [{'delta': {'content': text}}]})}\n\n"
        yield f"data: {json.dumps({'choices': [{'delta': {}, 'finish_reason': 'stop'}]})}\n\n"
        yield "data: [DONE]\n\n"

    return StreamingResponse(stream(), media_type="text/event-stream")


@app.get("/stats")
async def get_stats():
    return stats


@app.post("/stats/reset")
async def reset_stats():
    stats.update(requests=0, inFlight=0, maxInFlight=0, model0=0, model1=0, models={}, lastAuthorization=None)
    return stats


@app.post("/completions")
async def llamacpp_completions(request: Request):
    body = await request.json()
    async with tracked("model0"):
        stats["models"][body["model"]] = stats["models"].get(body["model"], 0) + 1
        return {"choices": [{"text": model0_answer(body["prompt"])}]}


@app.post("/chat/completions")
async def llamacpp_chat(request: Request):
    body = await request.json()
    prompt = body["messages"][-1]["content"]
    if SPLIT_TASK in prompt:
        async with tracked("model0"):
            stats["models"][body["model"]] = stats["models"].get(body["model"], 0) + 1
            return {"choices": [{"finish_reason": "stop", "message": {"content": split_answer(prompt)}}]}
    async with tracked("model1"):
        stats["models"][body["model"]] = stats["models"].get(body["model"], 0) + 1
        if asks_for_list(prompt):
            return {"choices": [{"finish_reason": "stop", "message": {"content": list_answer(prompt)}}]}
        text = model1_answer(prompt)
    return streamed(text)


@app.post("/v1/chat/completions")
async def openai_chat(request: Request):
    """OpenAI wire format, also used by llama.cpp; tells the two steps apart by their prompts."""
    body = await request.json()
    prompt = body["messages"][-1]["content"]
    stats["lastAuthorization"] = request.headers.get("authorization")
    is_list = asks_for_list(prompt)
    is_summary = is_list or "<target id=" in prompt
    async with tracked("model1" if is_summary else "model0"):
        stats["models"][body["model"]] = stats["models"].get(body["model"], 0) + 1
        text = list_answer(prompt) if is_list else model1_answer(prompt) if is_summary else split_answer(prompt) if SPLIT_TASK in prompt else model0_answer(prompt)
    if body.get("stream"):
        return streamed(text)
    return {"choices": [{"finish_reason": "stop", "message": {"content": text}}]}


@app.post("/api/generate")
async def ollama_generate(request: Request):
    body = await request.json()
    async with tracked("model0"):
        stats["models"][body["model"]] = stats["models"].get(body["model"], 0) + 1
        return {"response": model0_answer(body["prompt"])}


@app.post("/api/chat")
async def ollama_chat(request: Request):
    body = await request.json()
    async with tracked("model1"):
        stats["models"][body["model"]] = stats["models"].get(body["model"], 0) + 1
        text = model1_answer(body["messages"][-1]["content"])
        thinking, _, content = text.partition("</think>")
        return {"message": {"thinking": thinking.removeprefix("<think>"), "content": content.strip()}}


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8600)
    arguments = parser.parse_args()
    uvicorn.run(app, host=arguments.host, port=arguments.port, log_level="warning")

"""One private conversation run for the Studio scheduler. No listening socket."""
import asyncio
import json
import logging
import signal
import sys
import tempfile

import httpx
from config import ServiceConfig, StepConfig
from job_runner import JobRunner
from job_store import JobStore


def send(kind, **data):
    print(json.dumps({"type": kind, **data}), flush=True)


class StudioStore(JobStore):
    async def add_annotation(self, job_id, line):
        send("annotation", line=line)

    async def progress(self, job_id, stage_id, current, total, detail, **kwargs):
        await super().progress(job_id, stage_id, current, total, detail, **kwargs)
        send("progress", stage=stage_id, current=current, total=total, detail=detail)

    async def write_inference_trace(self, job_id, record):
        send("trace", stage=record["model_step"], index=record.get("event_index") if record.get("event_index") is not None else record.get("chunk_index"),
             model=record["model_name"], attempt=record["attempt_no"], at=record["started_at"],
             prompt=record.get("prompt_text") or "", answer=record.get("answer_text") or "",
             reasoning=record.get("reasoning_text") or "", finish=record.get("finish_reason") or "",
             usage={k: record[k] for k in ("completion_tokens", "prompt_tokens", "total_tokens", "reasoning_tokens") if record.get(k) is not None})


async def main():
    task = asyncio.current_task()
    asyncio.get_running_loop().add_signal_handler(signal.SIGTERM, task.cancel)
    request = json.load(sys.stdin)
    steps = {k: StepConfig(step=k, prompt_style="conversation", **v) for k, v in request["steps"].items()}
    cfg = ServiceConfig(steps, 1, 1, "local", "conversation")
    with tempfile.TemporaryDirectory(prefix="studio-conversation-") as directory:
        store = StudioStore(directory)
        runner = JobRunner(store, 1)
        await store.create("studio", "Conversation", request["content"], 1, request["options"])
        await store.running("studio")
        await runner._run("studio", cfg)
        state = await store.status("studio")
        send("result", result=state["result"])


if __name__ == "__main__":
    logging.disable(logging.CRITICAL)
    try:
        asyncio.run(main())
    except httpx.HTTPStatusError as error:
        send("error", status=error.response.status_code, retry=error.response.status_code in (408, 429) or error.response.status_code >= 500)
    except httpx.HTTPError:
        send("error", retry=True)
    except Exception as error:
        send("error", reason=type(error).__name__, retry=False)

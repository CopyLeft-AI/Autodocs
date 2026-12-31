import asyncio
import json
from dataclasses import replace

import httpx
import pytest

import prompt_head
from config import StepConfig
from llamacpp_chat import chat_completion

STEP = StepConfig(step="annotate", backend="llamacpp", model="alias", base_url="http://llama.test/v1", max_tokens=32, prompt_style="conversation")


class Server:
    """What a llama.cpp server with one slot does with our requests. A token is a character."""

    def __init__(self, **changes):
        self.files, self.slot, self.calls, self.read = {}, "", [], []
        self.slots, self.path, self.can_save, self.broken = 1, "/models/a.gguf", True, False
        self.__dict__.update(changes)

    def __call__(self, request):
        path, body = request.url.path, json.loads(request.content or b"{}")
        action = request.url.params.get("action")
        self.calls.append(action or path.rsplit("/", 1)[-1])
        if self.broken and "completions" not in path:
            raise httpx.ConnectError("no", request=request)
        if path == "/props":
            return httpx.Response(200, json={"total_slots": self.slots, "model_path": self.path})
        if path == "/v1/models":
            return httpx.Response(200, json={"data": [{"id": "alias", "meta": {"n_params": 1}}]})
        if path == "/apply-template":
            return httpx.Response(200, json={"prompt": body["messages"][0]["content"]})
        if path == "/tokenize":
            return httpx.Response(200, json={"tokens": list(range(len(body["content"])))})
        if path == "/slots/0":
            if not self.can_save:
                return httpx.Response(501, json={"error": {}})
            if action == "save":
                self.files[body["filename"]] = self.slot
                return httpx.Response(200, json={"n_saved": len(self.slot), "n_written": 1})
            if body["filename"] not in self.files:
                return httpx.Response(400, json={"error": {}})
            self.slot = self.files[body["filename"]]
            return httpx.Response(200, json={"n_restored": len(self.slot)})
        prompt = body["messages"][0]["content"]
        same = next((i for i, (a, b) in enumerate(zip(prompt, self.slot)) if a != b), min(len(prompt), len(self.slot)))
        self.read.append(len(prompt) - same)
        self.slot = prompt
        return httpx.Response(200, json={"choices": [{"message": {"content": "ok"}, "finish_reason": "stop"}]})


@pytest.fixture(autouse=True)
def forget_servers():
    prompt_head._servers.clear()


def ask(server, *names, step=STEP):
    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(server)) as client:
            for n, name in enumerate(names):
                assert await chat_completion(client, f"{prompt_head.heads(50)[name]}\n\n<inputs>{n}", step, stream=False) == "ok"
    asyncio.run(run())


def test_every_prompt_of_the_conversation_style_begins_with_a_known_head():
    import branches
    import conversation
    import marks
    prompts = {
        "model0": conversation.build_split_prompt([], 0, 0), "model1": conversation.build_label_prompt("<inputs>", 50),
        "marks": marks.build_marks_prompt([]), "branches": branches.build_group_prompt([]),
        "inside": branches.build_group_prompt([], "a"), "command": branches.build_group_prompt([], "a", "command")}
    assert {name: prompt_head.head_of(prompt, STEP)[0] for name, prompt in prompts.items()} == {name: name for name in prompt_head.heads(50)}
    assert prompt_head.head_of(prompts["model1"], replace(STEP, prompt_style="trained")) is None
    assert prompt_head.head_of("something else", STEP) is None


def test_the_fixed_text_is_read_once_and_then_loaded_whenever_its_task_begins():
    server = Server()
    ask(server, "model0", "model0", "model1", "model1", "marks", "model1", "model0")
    assert server.calls.count("save") == 3 and server.calls.count("restore") == 5
    assert len(server.files) == 3
    # After a restart of both, everything that never changes comes from the files.
    prompt_head._servers.clear()
    server.slot, server.read = "", []
    ask(server, "model0", "model1", "model1", "marks")
    assert server.calls.count("save") == 3 and max(server.read) < 20


def test_a_new_text_replaces_the_old_file_and_another_model_gets_its_own(monkeypatch):
    server = Server()
    ask(server, "marks")
    before = dict(server.files)
    monkeypatch.setattr(prompt_head, "heads", lambda limit: {"marks": "A new text for the same task"})
    prompt_head._servers.clear()
    ask(server, "marks")
    assert server.files.keys() == before.keys() and server.files != before
    prompt_head._servers.clear()
    server.path = "/models/b.gguf"
    ask(server, "marks")
    assert len(server.files) == 2


@pytest.mark.parametrize("changes", [{"can_save": False}, {"slots": 4}, {"broken": True}])
def test_requests_are_sent_as_before_when_the_server_cannot_do_it(changes):
    server = Server(**changes)
    ask(server, "model0", "model1", "marks", "model0")
    assert server.calls.count("completions") == 4 and not server.files
    # It is not asked again and again.
    assert len(server.calls) <= 7


def test_it_can_be_switched_off(monkeypatch):
    monkeypatch.setenv("AUTODOCS_SLOT_CACHE", "off")
    server = Server()
    ask(server, "model0", "model1")
    assert server.calls == ["completions", "completions"]


def test_a_disk_that_is_slower_than_reading_is_not_used_again(monkeypatch):
    server = Server()
    ask(server, "model0", "model1")
    prompt_head._servers.clear()
    monkeypatch.setattr(prompt_head, "LONGEST_LOAD", -1.0)
    ask(server, "model0", "model1", "model0")
    assert server.calls.count("restore") == 3

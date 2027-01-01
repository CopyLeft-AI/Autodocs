# AutoDocs local CPU ML service

This optional FastAPI service replaces the hosted Colab/ngrok endpoint with a
local Ollama-backed pipeline. It preserves the legacy `POST /` response
contract, and additionally provides durable `/jobs` endpoints for the web
app's opt-in progress UI.

## Configuration file

Which model and inference source each analysis step uses lives in one JSON
file, `ml-service/config.json` (git-ignored; override the path with
`AUTODOCS_CONFIG_FILE`). Copy `config.example.json` to start. The web app's
Settings page edits the same file through `GET/PUT /config`; hand edits work
too and are read when the next job starts. The file is written with owner-only
permissions and API keys are never returned by the API.

| Step | `steps.boundaries` (where events split) and `steps.annotate` (depth and summary of each event) |
| --- | --- |
| `backend` | `ollama`, `llamacpp`, `openai` (any OpenAI-compatible `/chat/completions` API, http or https) or `cloudtemple` |
| `model`, `baseUrl`, `apiKey` | Model name, server URL, API key (chat backends) |
| `timeoutSeconds`, `maxTokens` | Request timeout and output limit |
| `alternativeModels` | Comma-separated model names that users of the web app may pick instead of `model` |
| `numThread` | Ollama only |
| `maxAttempts` | Chat backends: retries on 429/5xx |
| `reasoningEffort` | `annotate` with Ollama: `low`, `medium` or `high` |
| `summaryWordLimit` | `annotate`: words per summary |
| `thinkingTokens` | llama.cpp: most thinking tokens per request when a job allows thinking, on top of `maxTokens` (default 500 for `boundaries`, 800 for `annotate`) |

`processing` holds `remoteApiConcurrency`, `maxConcurrentJobs` (read at service
start), `inferenceLocation` (`auto`, `local`, `remote`) and `promptStyle`
(`trained`, `conversation`; see "Prompt styles").

Resolution order for every value: config file, then the legacy environment
variable (`LLM_BACKEND`, `MODEL0_NAME`, `MODEL1_NAME`, `OLLAMA_URL`,
`LLAMACPP_BASE_URL`, `LLAMACPP_MODEL0_THINKING_TOKENS`,
`LLAMACPP_MODEL1_THINKING_TOKENS`, `CLOUDTEMPLE_*`, `MAX_NEW_TOKENS`, `SUMMARY_WORD_LIMIT`,
...), then the built-in default. Existing env-only setups keep working. A key
from the environment (`OPENAI_API_KEY`, `CLOUDTEMPLE_API_KEY`) is used when the
step has none; `OPENAI_API_KEY` is only ever sent to `api.openai.com`. A running
job keeps the settings it started with. Chat backends (`openai`, `cloudtemple`)
also use the shell-prompt rule to keep a prompt with its first command.

`GET /config` returns `stored` (what the file says), `effective` (resolved
values), `apiKeySet`/`apiKeyInFile`, and a `schema` with allowed values and
limits. `PUT /config` merges a partial body: `null` resets a value to its
default, omitting `apiKey` keeps the stored key, `""` removes it, invalid
values return 422 and write nothing. The service has no login of its own;
anyone who can reach it can read and change the configuration, so keep it on a
private network (the web app requires a signed-in user for its settings API).

## Choosing models per analysis

`POST /` and `POST /jobs` accept an optional `options` object: `boundaryModel`,
`annotateModel`, `summaryWordLimit` (5 to 500), `reasoningEffort` and `allowThinking` (llama.cpp,
off by default). It never changes the backend, server address or key. Results report the models used in
`models`. To serve both models with llama.cpp, see
[`deploy/llamacpp`](deploy/llamacpp/README.md).

## Prerequisites

- Python 3.11 or later.
- Ollama reachable at `OLLAMA_URL` (default: `http://127.0.0.1:11434`).
- A Model 0 GGUF registered in Ollama as `model0`, built from the project's
  fine-tuned adapter and served in raw-completion mode.
- `gpt-oss:20b` available in Ollama for Model 1 annotation.

The model names and CPU thread count are configurable. The service does not
download, merge, or quantize model artifacts itself.

## Start the service

From the repository root:

```bash
python3 -m venv ml-service/.venv
ml-service/.venv/bin/pip install -r ml-service/requirements.txt

export OLLAMA_URL="http://127.0.0.1:11434"
export MODEL0_NAME="model0"
export MODEL1_NAME="gpt-oss:20b"
export OLLAMA_NUM_THREAD="$(nproc)"
export AUTODOCS_JOB_DIRECTORY="$(pwd)/ml-service/jobs"

ml-service/.venv/bin/uvicorn app:app --app-dir ml-service --host 127.0.0.1 --port 8500
```

Optional: `AUTODOCS_MAX_CONCURRENT_JOBS` (default `2`) sets how many jobs run
at the same time; further uploads wait in the queue. Lower it to `1` on a
machine where parallel inference starves each job.

`AUTODOCS_REMOTE_API_CONCURRENCY` (default `8`, range 1 to 32) is how many
model requests one job may run in parallel when inference uses a remote API.
The web app overrides it per user (Settings, "Parallel API requests") through
the `parallelRequests` field of `POST /jobs`. Summaries run alongside, so a
remote job can have that many boundary requests plus one summary request in
flight. Local inference (Ollama or llama.cpp on this machine) always uses one
request at a time across both models. A failed request stops the job's other
requests at once. Detection is
automatic; set `AUTODOCS_INFERENCE_LOCATION=remote` or `local` to force it.

The job directory stores raw uploaded recordings and status snapshots with
owner-only permissions. Keep it on private storage and do not serve it over
HTTP. Set `AUTODOCS_JOB_DIRECTORY` to a durable private location when running
under a service manager.

## Connect the web app

Set these values in `autodocs-app/.env.local`:

```env
ML_URL="http://127.0.0.1:8500"
AUTODOCS_PROCESSING_MODE="local-cpu-jobs"
```

Apply `autodocs-app/db/init/004_processing_jobs.sql` to existing Postgres
databases before enabling this mode. See the [web app README](../autodocs-app/README.md#local-cpu-inference-option)
for the full migration and behavior notes.

## API documentation

FastAPI generates the OpenAPI description and a Swagger page: open `http://127.0.0.1:8500/docs`
(raw description at `/openapi.json`) when you run the service directly. In a deployment the web app shows
the same page at `/ml-service/docs` to administrators and proxies the calls, so the service does not need
to be reachable from browsers.

## Compatibility

`AUTODOCS_PROCESSING_MODE` is deliberately opt-in. When it is absent, the web
app continues to call its original `/api/terminal-sessions` route, and this
service's `POST /` endpoint remains compatible with that route. Only the
`local-cpu-jobs` setting uses `POST /jobs` and `GET /jobs/{id}`.

## Job endpoints

| Endpoint | Purpose |
| --- | --- |
| `POST /jobs` | Create and queue a job. |
| `GET /jobs/{id}` | Status, stages, timeline, plus live `etaSeconds` and `resources`. |
| `POST /jobs/{id}/pause` | Pause a running job after its current model call (409 otherwise). |
| `POST /jobs/{id}/resume` | Resume a paused job. |
| `POST /jobs/{id}/cancel` | Cancel a queued, running or paused job. |
| `DELETE /jobs/{id}` | Delete a failed or cancelled job and its recording. |

Job statuses: `queued`, `running`, `paused`, `completed`, `failed`, `cancelled`.
`resources` reports machine-wide CPU (and GPU via `nvidia-smi`) load and is
`null` when the LLM backend is remote (`LLM_BACKEND=cloudtemple` or a
non-loopback Ollama URL).

## Prompt styles

`processing.promptStyle` (or `AUTODOCS_PROMPT_STYLE`) decides how both models
are asked. The default is `trained`.

| | `trained` | `conversation` |
| --- | --- | --- |
| Made for | the fine-tuned Model 0 | general models |
| One boundary request covers | one key press or output | as many lines as fit the context buffer |
| What an event is | one command with its output | one turn: what a person enters, or what a program says |
| Control codes (colors, cursor) | shown without their first character | left out |

In the style `conversation` a recording is a conversation between a person and
programs. There is no fixed list of event kinds. The models read one line per
action instead of one per key (`reading.py`): keys typed one after another, or
the same special key several times. Echoes are left out.

    <user_input line="102">ip an</user_input>
    <user_input line="103">[Backspace]</user_input>
    <user_input line="104">ddr[Enter]</user_input>

A terminal gets output in pieces of any size, and a progress display writes over
itself. So `screen.py` draws everything a program shows between two inputs, and
the models read what stood on the screen in the end: `100%`, not each step
before it. A step stays when something happened there: the person stopped it, an
error followed, or nothing new came for 10 seconds. The row in which a program
waits is a line of its own (`Continue? [Y/n]`). The stored events keep the
recording as it was.

    <system_output line="119">Reading package lists... Done
    REMOVING:
    ...</system_output>
    <system_output line="120">Continue? [Y/n] </system_output>

Model 0 decides which of these lines begin an event. It can also begin one at a
row inside an output, for example where installing follows downloading. For every
output it names the program that speaks (`apt`), or `unknown`. The header of the
recording says which program it begins with (`SHELL`, or `command`). Model 1 gets
this name, and for an input also the last rows on the screen, so that it knows
which question a `n` answers. A result carries it as `"program"` on the line of
an event.
The rules are plain language in `prompts/`:

- `conversation_common.txt`: the goal, how to read a recording, what a segment
  is. Both models get this text first, so a server that keeps its prompt cache
  can reuse it.
- `conversation_model0.txt`: list the segments, with one example.
- `conversation_model1.txt`: label one segment.
- `conversation_branches.txt`: find the goals, each with the commands that serve it.
- `conversation_command.txt`: name a long command, and find smaller groups inside.
- `conversation_marks.txt`: find the errors of the person and their repair.
- `conversation_inside.txt`: find smaller groups inside a group.

**Fixed text in files (llama.cpp).** The beginning of each prompt never changes.
Within one task the server reads it only once, but at each change of the task a
slow machine reads it again. Start llama.cpp with one slot and a folder of its own:

```sh
llama-server ... --parallel 1 --slot-save-path /path/to/folder/
```

Then `prompt_head.py` saves the fixed text of each task as a file there and loads it
whenever that task begins. There are at most six files per model, each as large as the
KV cache of its text (roughly 100 to 350 MB for Qwen3-8B with 16-bit cache). They hold
only our prompts, nothing from a recording. A changed prompt replaces its file. Without
the option, or with `AUTODOCS_SLOT_CACHE=off`, requests are sent as before. The log says
what was loaded, read and saved ("prompt head model1: loaded 2100 tokens in 1.9 s").


Model 1 also gets the text of an input in one piece, with backspaces applied as
every terminal does. With other special keys (arrows, Tab) only the terminal
knows the result. `input_line.py` reads the finished line from what the terminal
showed at Enter: two times Up can bring back `ip addr`. When this is not certain,
for example in a wrapped line, Model 1 reads the keys itself. Text that is not
shown, such as a password, is never part of it.

Edit these files to change the behaviour; restart the service afterwards.

A recording that does not fit is read in parts of at most 40 of
these lines. The last segment of a part is read again at the start of the next one, because the part may end inside it. The end of a recording is read twice for
the same reason: models sometimes stop too early. If the answer is
too long, the next part begins at the last segment it names; a part whose request
is too long is halved. An answer without any segment fails the job; it is never
replaced by a guess. When Model 1 gives no usable label, the event is labelled
"No label: the model gave no usable answer." and the job goes on.

When an answer begins much later than its part, the model skipped lines, and
only these are asked again.

### Errors, repairs and branches

An input without a correction is one segment. Errors and their repair stay
visible: `ip an`, then Backspace, then `ddr` are three segments, because the
person does something else each time. These are the leaves. For such a leaf
Model 1 also reads the input line before and after it.

When all leaves have a label, Model 1 gets the list of them and says which are
errors of the person, and which repair them (`marks.py`, the rules are in
`conversation_marks.txt`). It is asked once more about a deletion that
its answer passed over. It could not know this before: when it reads `ip an`,
the Backspace is still to come. In a result this is one line
`{"idx", "marks": [[4, "error"], [5, "repair"]]}` with the `idx` of the events.

Then the branches follow (`branches.py`). An input that
was typed with corrections, from its first key to Enter, always is a branch:
where it begins and ends is a fact of the recording. Model 1 describes what the
finished line does.

From one prompt to the next goes a command: the input, what the programs showed,
and their questions with the answers (`commands.py`). That is a fact too. The
prompt itself belongs to no command, because nothing happens while the shell
waits: so a branch never begins or ends with it, even if it waits for an hour.
A prompt is a row in which the program from the beginning waits, or a row that
looks like the first one of these.

Then Model 1 gets the list of commands and names the goals they serve. Here only
the model decides, and there are no fixed kinds. It looks for smaller groups only
in a goal with more than eight commands and in a command with more than five steps.
A recording without a prompt has no commands: then the steps are grouped.

An input that is entered three or more times in a row, such as the space bar in a
pager, is one line in the list for the model. The leaves are not changed.

In a result a branch is a line `{"idx", "branch": [first, last], "summary"}`
after the events, with the `idx` of its first and last event. If one of these
steps fails, the events are kept and the job is still completed.

Neither finding segments nor grouping them uses thinking: it made the answers
worse. "Allow thinking" is for the labels only.

Long lines, such as a pasted script, are shown to both models with their
beginning and end only.

Set `AUTODOCS_CONTEXT_TOKENS` to the context size of the model server.
The section "Processing pipeline" describes the style `trained`; summaries work
the same way in both.

## Processing pipeline

Both steps see a sliding window of their own earlier answers, so each decision
can build on how the previous ones were made:

- **Boundaries (Model 0)** get an "EARLIER DECISIONS" section listing the
  new/old verdict of the chunks before the target. Each verdict depends on the
  one before it, so while this is on the boundary requests run one at a time.
  `AUTODOCS_BOUNDARY_HISTORY` is `auto` (default: on for the `cloudtemple` chat
  backend, off for Ollama/llama.cpp, whose fine-tuned Model 0 was trained
  without that section), `on` or `off`. With it off, chunks are classified
  independently, in parallel on a remote API, as before.
- **Summaries (Model 1)** get a `neighbor_tail` listing the id, depth and
  summary of the events before the current one, plus the running depth.

The window is the smaller of two sizes: the context buffer
(`AUTODOCS_CONTEXT_TOKENS`, default 8192; keep it at or below the server's real
context, e.g. Ollama's `num_ctx`) minus the fixed prompt and the room kept for
the answer, or everything decided so far. The newest entries are kept. Token
counts are estimated at 3 characters per token, so the window errs small. If
the server still reports an overlong prompt, Model 1 retries with a smaller
window.

An event is handed to summarization the moment the next boundary shows where it
ends, so summaries start while later chunks are still being checked: the two
models run at the same time. Summaries themselves stay sequential.
The job reports two overlapping running stages (`boundaries`, `annotate`);
`annotate.estimated` is true while its event total is still a guess.

## Dummy inference server

`dev/dummy_inference.py` answers like llama.cpp (and Ollama) without any model
or API key, with canned deterministic output. Use it to run and test the
service end to end.

```bash
DUMMY_LATENCY_MS=150 ml-service/.venv/bin/python ml-service/dev/dummy_inference.py --port 8600
LLM_BACKEND=llamacpp LLAMACPP_BASE_URL=http://127.0.0.1:8600 \
  AUTODOCS_INFERENCE_LOCATION=remote AUTODOCS_JOB_DIRECTORY=/path/to/scratch/jobs \
  ml-service/.venv/bin/uvicorn app:app --app-dir ml-service --port 8501
```

`GET /stats` reports `maxInFlight`, the highest number of simultaneous
requests, which shows whether parallelism works. `DUMMY_FAIL_EVERY=N` makes
every Nth request fail with HTTP 500. `AUTODOCS_INFERENCE_LOCATION=remote` is
needed because a loopback server otherwise counts as local inference.
Sample recordings: `last-Iteration/data/model_0/raw/*.cast`. Point a step at it with the settings page, or in `config.json`:
`openai` with base URL `http://127.0.0.1:8600/v1` (it records the model name and
Bearer key it receives in `/stats`), `llamacpp` with `http://127.0.0.1:8600`, or
`ollama` with the same URL. Run the tests with `pytest ml-service/tests`.

## Experimental shared terminal prompt prefix

Model 0 (event-boundary classification) and Model 1 (hierarchical
annotation) can optionally prepend the same terminal-log interpretation
instructions to their task-specific prompts.

Set `AUTODOCS_SHARED_TERMINAL_PREFIX=1` in the ML service process
environment to enable this experimental behavior (only for the prompt style
`trained`; `conversation` always has a common beginning). The default is `0`,
which preserves both original prompts. Values other than `0` or `1`
are rejected.

The common text is defined in `terminal_prompt_prefix.py`.
Model-specific task instructions, few-shot examples, response formats,
and inference endpoints remain separate.

**KV-cache limitations:** The identical text does not establish an
identical tokenized prefix. Model 0 sends its manually formatted
training-style prompt to llama.cpp `/completions`, whereas Model 1
uses `/chat/completions` with the server's chat template.
The provided llama.cpp startup script also launches two distinct GGUF
models in separate server processes, which cannot share KV-cache
entries. The shared prefix therefore does not by itself provide
cross-model cache reuse or a demonstrated speedup.

Adding instructions to the fine-tuned Model 0 prompt may change its
classification accuracy. Before enabling the option in production,
compare boundary accuracy, annotation quality, prompt-token usage,
and latency against the original prompts with representative data.
Keep the feature disabled until that evaluation is successful.

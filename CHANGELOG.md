# Changelog

All notable changes to this project are documented here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- The timeline can show the size of the terminal window ("Window"), with every change during the recording; the button names the size at the playhead.
- Each event says whether it worked: Success, Failed, or Unclear when the recording does not show it (prompt style "conversation"). Model 1 judges finished inputs and what programs show; goals and groups get an outcome with their name, and Model 1 sees the outcomes of the steps before it names them. The tree, the graphs and the timeline show it, and a person can change it. A row in which a program only waits, and parts of an input that was typed with corrections, have none.
- A text game for the terminal, written in Haskell (`annotation-game`): it shows one event, asks one question, and the answer improves the annotation at once: cut, join or make events, correct texts, errors and program names. The profile shows the points, only to the person who earned them.
- With `llama-server --slot-save-path`, the fixed text at the beginning of each prompt (style "conversation") is kept in a file and loaded when its task begins, instead of being read again.
- The timeline can draw long pauses short ("Short pauses"), and does so by itself when somebody was away for most of the recording. The Goal map names pauses separately from the time of the work.
- Prompt style `conversation` (Settings, "How models read recordings", or `AUTODOCS_PROMPT_STYLE`): Model 0 reads many lines of a recording at once and names where each turn of the conversation begins, instead of judging every key press; there are no fixed kinds of events. Model 1 gets a matching prompt with the same beginning, and neither model sees colors and cursor movements. The rules are plain text files in `ml-service/prompts`. The default stays `trained`, the prompts of the fine-tuned Model 0.
- The annotations of a running analysis appear as they are made in the whole editor: as a timeline of their own ("AI, running"), in the List and in the Annotation tab, not only in the progress box. When the result is saved, the editor stays on it. A session opens on a timeline that has annotations.
- The Inference Inspector also works while the analysis is still running, for the person who started it.
- The dialog to run a model shows "Reasoning effort" only for Ollama, the only server that reads it.
- Errors and their repair are visible (prompt style "conversation"): typing, deleting and typing again are three annotations, and Model 1 reads the input line before and after each of them. Together, up to Enter, they are one branch. After Up, Tab or the arrow keys, Model 1 gets the finished line as the terminal showed it. Both models read one line per action (`ip an`, `[Backspace]`, `ddr[Enter]`) instead of one per key.
- Model 1 marks errors and their repair (prompt style "conversation"). The Tree and the Event graph show errors in red and repairs in green, a branch says how many errors are inside it, and a person can change the mark in the Annotation tab. Annotations made before have no marks until the session is analysed again.
- Program output is read as it stood on the screen in the end (prompt style "conversation"): the pieces of a page or a progress display are one annotation instead of many, and the row in which a program waits is one of its own. An analysis needs far fewer requests.
- Model 0 names the program that speaks (`apt`, `less`, or `unknown`). It learns from the header of the recording which program it begins with. Model 1 gets this name and the question an input answers.
- The Tree and the Event graph show the program of each step, and a person can correct it in the Annotation tab. The new graph "Steps per tool" counts the steps and errors for each program and lists them.
- Branches (prompt style "conversation"): Model 1 also writes annotations for several events that belong together. A command with everything until the next prompt is one unit; Model 1 names the goals that these commands serve, and smaller groups in long commands. A branch never begins or ends while the shell waits. Branches can hold branches.
- Session graphs beside the replay: "Event graph" shows the steps in order, joined by arrows, and opens a branch to show the steps inside it. "Goal map" shows the goals and, when opened, the smaller goals inside them. A click selects the annotation and moves the replay there.
- The List in the session editor is now a Tree: branches open and close, and the Annotation tab shows what the selected annotation is part of. A person makes a branch by annotating a range that covers other annotations.
- Model 0 is asked again for lines it skipped at the beginning of a part.
- A click on an annotation in the Tree goes to the last item in the event, so the replay shows the terminal when the event was finished. Right-click it for "Seek to start of event". The keys `a` (start) and `e` (last item) do the same for the selected event, or the one at the playhead, and `,` and `.` go one entry of the recording back and forward. The capitals `A` and `E` set the start and end of a new event; the end marker was called B before.
- "Shortcuts" in the session editor (or the key ?) explains all keyboard shortcuts.
- Prompt style "conversation": the models read special keys by name, for example `[Up]` or `[Ctrl+C]`. Model 0 no longer thinks in this style, because it then lists single keys.
- Live AI annotation previews in the session editor and an inference log with request progress, retries, and provider errors.
- Configurable per-request retries for each inference stage, with exponential backoff before restarting a failed analysis.
- Annotation editor, a page per session (`/sessions/<id>`) written from scratch to replace the separate annotator: terminal replay with speed control and pause skipping, A/E markers, several named timelines on a zoomable time axis (pan, select and zoom modes, drag to move or resize), outline list, history, keyboard shortcuts, automatic saving with a conflict choice when two people edit the same text, and "continue where you left off".
- Every annotation records whether a person (which one), a model (which one, with its backend and the boundary model) or an imported file made it, and who last edited it; each kind has its own look. A history lists every change.
- "Show only the selected event": the replay mutes (or hides) everything the selected range did not write.
- The selected range as XML with the terminal's colours inside it.
- Download of the original `.cast` file and of an annotated copy (all timelines, in the `librecode_annotations` header the earlier annotator reads). Uploaded annotated files are imported.
- Sharing can allow the other person to annotate.
- Optional group synchronisation from an LDAP directory (administrator Settings, "LDAP"), at sign-in and on demand.
- Scripts to serve both analysis models with llama.cpp (`ml-service/deploy/llamacpp`).
- The inference settings can list other models users may pick for an analysis.
- Apply `autodocs-app/db/init/010_annotations.sql`, `011_ldap.sql`, `013_annotation_marks.sql`, `014_annotation_program.sql`, `015_annotation_times.sql`, `016_annotation_game.sql` and `017_annotation_outcome.sql` to existing databases.
- Sliding windows over earlier answers: boundary detection (Model 0) sees its previous new/old verdicts, and annotation (Model 1) sees the id, depth and summary of earlier events. Both windows are sized from the context buffer (`AUTODOCS_CONTEXT_TOKENS`); Model 0's is `AUTODOCS_BOUNDARY_HISTORY` (auto: on for Cloud Temple, off for the fine-tuned local model) and makes boundary requests sequential while on.
- Single sign-on: administrators enable and configure Google, Microsoft, GitHub, GitLab, Okta, Auth0, Keycloak, Amazon Cognito, LinkedIn, Discord and custom OpenID Connect providers (client ID, write-only encrypted client secret, provider fields, account policy) in a new administrator-only Settings "Single sign-on" tab. Enabled providers get buttons on the login and signup pages. See `autodocs-app/README.md`, "Single sign-on". Apply `autodocs-app/db/init/009_sso.sql` to existing databases; new optional variables `APP_BASE_URL`, `SSO_SECRET_KEY`, `SSO_ALLOW_INSECURE_HTTP`.
- `npm test` (Bun) with unit tests for the single sign-on code, and the `jose` dependency.
- Interactive API documentation (Swagger UI): `/api/docs` for the web app's API (a hand-written OpenAPI description served at `/api/openapi.json`, kept in step with the routes by a test) and `/ml-service/docs` for the analysis service, which the app proxies under `/ml-service/*` for administrators only. The ML service's endpoints now have tags and summaries. Closes issue #9.
- User groups: administrators create groups in a new Settings "Groups" tab, give them rights (administrator, edit settings) and choose their members. Each user, in the "Users" tab, either keeps their own rights or inherits every right their groups have. Apply `autodocs-app/db/init/008_user_groups.sql` to existing databases (existing users keep their own rights).
- User rights: every account is a user or an administrator, and users can be allowed to edit settings. `wolf.arthur@gmail.com` and `julia.longtin@gmail.com` are built-in administrators (hardcoded in `autodocs-app/app/lib/server/permissions.ts`). Administrators get a "Users" tab in Settings to promote users and grant the settings right. Without the right, the Inference and Analysis settings are read-only and their update APIs return 403. Apply `autodocs-app/db/init/007_user_rights.sql` to existing databases.
- Per-step inference configuration: choose the inference source (Ollama, llama.cpp, OpenAI-compatible API, Cloud Temple), model, URL, API key, timeout, token limit and related settings separately for boundary detection and event summaries, in `ml-service/config.json` (see `config.example.json`). Environment variables keep working as defaults.
- Settings page "Inference" section that reads and edits that file through new `GET/PUT /config` on `ml-service` and `GET/PUT /api/settings/inference` in the app. API keys are write-only.
- Generic `openai` backend for any OpenAI-compatible chat API, over http or https.
- Parallel model requests when inference uses a remote API: boundary detection sends up to N requests at once (default 8, setting "Parallel API requests" on the Settings page, 1 to 32; `AUTODOCS_REMOTE_API_CONCURRENCY` sets the service default). Local inference stays at one request at a time, across boundary detection and summaries. The first failed request cancels the job's other requests immediately.
- Event summaries start as soon as an event's end is known, while later boundaries are still being detected. The progress panel shows both stages running, with the event count marked `~` until it is final.
- `ml-service/dev/dummy_inference.py`: a dummy inference server for running and testing the backend without models or API keys.
- Migration `autodocs-app/db/init/006_user_settings.sql` (per-user settings table).
- Pause, resume and cancel buttons for local analyses, with matching `ml-service` endpoints.
- ETA estimate and local processing usage readout on the analysis progress panel.
- Several analyses can run in parallel (`AUTODOCS_MAX_CONCURRENT_JOBS`, default 2); the upload zone no longer blocks while one runs.
- Delete button on session tiles.
- Migration `autodocs-app/db/init/005_job_controls.sql` for the new `paused` and `cancelled` job states.

### Changed
- Uploading only stores the recording. You then choose to annotate it yourself or to run a model with chosen models and settings; running a model again adds a timeline and keeps earlier ones. The original file is now kept.
- API: `POST /api/terminal-sessions` takes `title` and `content` and starts no analysis; analyses start with `POST /api/terminal-sessions/<id>/analysis`. `POST /api/terminal-session-jobs` is removed.
- The session pop-up is replaced by the editor page.
- Accounts may now have no password (people created by single sign-on). Password login, password change and email change refuse them with a clear message.
- Model code no longer reads environment variables at import; each job takes a snapshot of the configuration when it starts.
- A user's own "Parallel API requests" is now optional; without it the configured service default applies (it used to always send 8).
- The "Grouping terminal events" stage is gone; events are grouped while boundaries are found.
- A failed model call now reports its real HTTP error instead of `ResponseNotRead` (llama.cpp streaming path).
- `GET /api/terminal-session-jobs` returns `jobs` (a list) instead of a single `job`.
- Failed or cancelled analyses can be deleted from their own panel.

### Fixed
- When Model 1 judges whether an input worked, the answer of the program stands beside it. Before, it wrote "no error" for a command although the next step showed one.
- Model 1 judges an input after the answers to it, and looks into long commands before it names the goals. So an input, a command or a goal that ended with an error is no longer called a success because it began well.
- A hidden password is not described as an empty input any more.
- The analysis knows the width of the terminal window, also when it changes (prompt style "conversation"). An input that is longer than one row of the window is read whole, as the terminal showed it; before, the models did not get the finished line.
- Typing inside of a line is one input: the rest of the line, which the terminal draws again after each key, is no output of a program. An input that [Up] brings back is shown whole, and not only the part that differs from the one before.
- What a command such as `echo` repeats is its output, and no longer lost as an echo of the keys.
- A password is one input, not one annotation per key (prompt style "conversation"): the signs that a program shows for each key count as its echo. Text that a program answered with such signs, or did not show at all, is called `[Hidden]` for the models, so it stands in no prompt and no label; its length is not told either. The recording itself still holds the keys.
- The inference log tells each thing once: a new guess of the number of events is no progress, a finished request is one entry, and an error no longer stands there twice. An answer that was cut off at its limit is no error, because its complete lines are used.
- The remaining time and the percentage of a local analysis use the measured speed of each step. Before, an analysis with slow labels could promise 45 minutes instead of many hours.
- Annotations of recordings longer than 24 days could not be saved.
- A label is no longer read from thinking that did not come to an end, where a model quotes the examples of its prompt. The question is asked again without thinking.
- A command with very many steps has one name, and no groups that only come from the length of the list.
- The "Continue where you left off" link no longer shows another account's recording to the next person using the same browser.
- A recording whose file name still contains an unrun `date +%s` is titled with its recording time instead of the command text (applies to new uploads). Long titles wrap inside window headers.
- Recordings without a `.cast` extension, in asciicast v3 format or with a cut-off last line can be uploaded.
- Older sessions without a stored file replay from their stored events instead of showing "original content unavailable" where events were kept (without colours or exact layout).
- The single sign-on routes are described in the API documentation.
- Annotation prompts never contained the earlier events' summaries (they were computed but not inserted); they now do, in the `neighbor_tail` format the few-shot examples already show.
- The share panel in the session detail view now has a close button.

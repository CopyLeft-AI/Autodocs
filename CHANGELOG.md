# Changelog

All notable changes to this project are documented here, following
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## [Unreleased]

### Added
- [Editor demonstrations](README.md) for the goal map, annotation game, terminal resizes and short pauses
- Expose conversation setup, verification commands and settings in the analysis dialog
- Use the local AutoDocs server by default when starting the terminal game
- Zoom around the pointer and step between event boundaries in the tree
- Use locked Compose builds and readiness, backup and host checks for the Vue workspace
- Legacy deployment · add read-only host package preparation plan
- Legacy deployment · automate host diagnostics, backup checks and smoke tests
- Legacy deployment · require Node.js 22 for PR13 build
- Legacy deployment · execute local DEV commands without SSH loopback
- Legacy deployment · add locked build-only phase for DEV and PROD
- Legacy deployment · select target and IP from private config
- Legacy deployment · authorize PR13 deployment branch
- Legacy deployment · retry npm downloads on network timeouts
- Legacy deployment · move deployment state and build cache to home filesystem
- Legacy deployment · restrict preflight to DEV deployment branch
- Legacy deployment · add DEV-only Make deployment tooling
- Include the isolated conversation worker and its prompt files in container builds
- Enable prompt slot reuse on compatible SSH servers and configurable local llama.cpp launches
- Run conversation analysis with the selected workspace profiles and stream traces to the inspector
- Recover input timing only from confirmed visible echoes and drop it on private timelines
- Exercise goal navigation, window sizes and scoring in Chromium
- Play the annotation game from the editor review queue
- Display private review points, rank and correction counts in Account settings
- Connect Julia’s terminal annotation game to workspace permissions, history and private scores
- Validate the hosted summary and save the selected conversation endpoint immediately
- Distinguish goals, errors, repairs and command outcomes in the tree
- Count steps and errors by program without double-counting goals
- Explore nested goals and terminal events with Julia’s session graph layout
- Show in-progress annotations on the timeline, in the list and alongside model reasoning
- Navigate the event tree by last item, start time and individual terminal entries
- Show terminal dimensions at the playhead and on a selectable Window track
- Shorten long pauses on the timeline while preserving recording timestamps
- Stream hosted analysis jobs into the editor and release transient recordings after import
- Import conversation events, nested goals, programs, repairs and verdicts into review timelines
- The answer of a program stands beside the input that Model 1 judges
- An input is judged after its answers, and goals know how long commands ended
- The size of the terminal window, for the models and on the timeline
- Each event and each goal says whether it worked
- A hidden password is one input, and no model sees it
- The inference log tells each thing once, and the estimate knows slow labels
- Keep the fixed text of the prompts in slot files of llama.cpp
- Long pauses and long commands no longer hide what happened
- The prompt after Ctrl+C is a prompt, and ends the command
- Goals are made of whole commands, and no branch holds a prompt that waits
- Show the program of each step, and count the steps per tool
- Name the command that speaks, and ask again about deletions
- Read output as the screen showed it, and name the program
- Mark errors and their repair, red and green in the tree and graphs
- Tell Model 1 the line that was really run
- Make each corrected input one branch
- Read one line per action instead of one per key
- Show errors and their repair as steps of one input
- Look for smaller branches inside a branch
- Branches, annotations for several events, shown as a tree
- Find the first key of an input, Model 0 without thinking
- Keep a corrected input in one segment, name special keys
- Show the thinking next to a live annotation
- Survive pasted scripts and endless answers
- Give Model 1 the typed text in one piece
- Let Model 1 repeat what it reads
- Tell Model 1 in words what is still open
- Read recordings as a conversation
- Inspect Model 0, count streamed tokens, English inspector
- Erase trace files on the ML server after import
- Make the thinking limits configurable
- Make thinking a per-job choice and keep jobs deletable
- Inspect model thinking and output
- Disable reasoning for llama.cpp boundary classification
- Unify llama.cpp chat API for both models
- Add opt-in shared terminal prompt prefix
- Stream partial results and retry interrupted inference
- Support selectable models and deployment settings
- Restore the upstream analysis service with persistent inference retries
- Opt-in shared shells with browser and SSH keyboard access, revocable invitations and recorded terminal output
- SSH inference with Ollama or llama.cpp, encrypted connection settings and separate connection and model tests
- Vue and PrimeVue recording library, timeline editor, interviews, comparisons and guide publishing
- Rust terminal recorder, live invitations, file capture, hints and playback
- Per-stage inference settings, ordered model history, job controls and usage diagnostics
- Recording migration, review history, access groups and consent controls
- [Terminal manual](cli/USAGE.md) and [twelve animated demonstrations](README.md)
- [PostgreSQL storage and automatic account, recording and annotation import](documentation/migration.md)

### Fixed
- Terminal grid scaling and line breaks in live sessions, replay and the annotation editor
- Inference source selection, endpoint defaults, request URL preview and credential clearing
- Linux terminal recording under directories with traversal permission only

### Removed
- Live chat and chat commands

## Previous implementation before the rewrite

### Added
- Expose conversation setup, verification commands and settings in the analysis dialog
- Use the local AutoDocs server by default when starting the terminal game
- Zoom around the pointer and step between event boundaries in the tree
- Use locked Compose builds and readiness, backup and host checks for the Vue workspace
- Include the isolated conversation worker and its prompt files in container builds
- Enable prompt slot reuse on compatible SSH servers and configurable local llama.cpp launches
- Run conversation analysis with the selected workspace profiles and stream traces to the inspector
- Recover input timing only from confirmed visible echoes and drop it on private timelines
- Exercise goal navigation, window sizes and scoring in Chromium
- Play the annotation game from the editor review queue
- Display private review points, rank and correction counts in Account settings
- Connect Julia’s terminal annotation game to workspace permissions, history and private scores
- Validate the hosted summary and save the selected conversation endpoint immediately
- Distinguish goals, errors, repairs and command outcomes in the tree
- Count steps and errors by program without double-counting goals
- Explore nested goals and terminal events with Julia’s session graph layout
- Show in-progress annotations on the timeline, in the list and alongside model reasoning
- Navigate the event tree by last item, start time and individual terminal entries
- Show terminal dimensions at the playhead and on a selectable Window track
- Shorten long pauses on the timeline while preserving recording timestamps
- Stream hosted analysis jobs into the editor and release transient recordings after import
- Import conversation events, nested goals, programs, repairs and verdicts into review timelines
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
- Accounts may now have no password (people created by single sign-on). Password login, password change and email change refuse them with a clear message.
- Model code no longer reads environment variables at import; each job takes a snapshot of the configuration when it starts.
- A user's own "Parallel API requests" is now optional; without it the configured service default applies (it used to always send 8).
- The "Grouping terminal events" stage is gone; events are grouped while boundaries are found.
- A failed model call now reports its real HTTP error instead of `ResponseNotRead` (llama.cpp streaming path).
- `GET /api/terminal-session-jobs` returns `jobs` (a list) instead of a single `job`.
- Failed or cancelled analyses can be deleted from their own panel.

### Fixed
- Annotation prompts never contained the earlier events' summaries (they were computed but not inserted); they now do, in the `neighbor_tail` format the few-shot examples already show.
- The share panel in the session detail view now has a close button.

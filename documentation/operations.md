# Running AutoDocs

| Setting | Default | Purpose |
| --- | --- | --- |
| HOST | 127.0.0.1 | Listener address |
| PORT | 4178 | Web and API port |
| AUTODOCS_URL | http://127.0.0.1:4178 | Public origin for invitations and sign-in callbacks |
| AUTODOCS_HOME | .autodocs | Private workspace, SQLite database and settings |
| AUTODOCS_CONFIG_FILE | Workspace config.json | Model settings, including credentials |
| AUTODOCS_SIGNUP | open | closed for first administrator only |
| AUTODOCS_STRICT | 0 | 1 to disable original retention, cloud inference and model traces |
| SSO_SECRET_KEY | unset | Encryption key for configured sign-in providers |
| LDAP_URL / LDAP_BASE | unset | Secure directory address and search base |
| LDAP_BIND_DN / LDAP_BIND_PASSWORD | unset | Optional directory service credentials |

## First start

[Source setup](../README.md) · [Container configuration](../compose.yaml) · [Service example](../deploy/autodocs.service)

```sh
AUTODOCS_SIGNUP=closed PORT=4178 bun run start
```

[Readiness check](http://127.0.0.1:4178/api/ready) · Expected response `{"ready":true}`

The first account becomes the administrator.

## Remote guests

1. HTTPS reverse proxy → local listener
2. AUTODOCS_URL → externally reachable HTTPS origin
3. Library → Record → Account and file
4. Terminal → printed invitation → guest browser
5. Guest controls → chat and timestamped marks

The invitation grants no shell access. Terminal output can contain secrets even when the recorder skips keyboard input.

## Models

[Local configuration example](../deploy/config.local.json) · [llama.cpp launcher](../deploy/llama-cpu.sh)

| Task | Control |
| --- | --- |
| Manual annotation | Import without analysis → Annotate by hand |
| Offline baseline | Use local rules |
| Provider selection | Settings → separate boundary and annotation configurations |
| Supported model interfaces | Ollama, llama.cpp, Cloud Temple, OpenAI-compatible chat |
| Context available for input | Context size minus response and enabled thinking budgets |
| Simultaneous sessions | AUTODOCS_MAX_CONCURRENT_JOBS, default 3 |
| Concurrent remote calls | AUTODOCS_REMOTE_API_CONCURRENCY, default 8 |
| Job management | Jobs → pause, resume, cancel or restart |

## Verification from the repository root

Linux · Chromium · FFmpeg · [Rust client build](../README.md#recording)

```sh
export AUTODOCS_BIN="$PWD/cli/target/release/autodocs"
bun --bun run build
bun --bun run client
bun --bun run browser
AUTODOCS_OUTPUT="$PWD/assets" bun --bun run demos
```

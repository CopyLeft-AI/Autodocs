# AutoDocs in your terminal

The standalone Rust client records a Unix terminal to an Asciinema cast file. It can also broadcast redacted text to viewers and manage recordings on an AutoDocs account. See `autodocs --help` for the full command list.

## Record and review locally

Start a shell inside the recorder, or give it a command after `--`:

```sh
autodocs record --output repair.cast --title 'Fix the local web server'
autodocs record --output check.cast -- curl -I http://localhost:8080
```

The client prints the cast path. The file receives terminal output, resize events and marks as the session runs. The client forwards keyboard input to the shell. Terminal echo can still put typed text into the recording, and programmes can print secrets. New recordings use asciicast v2 and the client creates them with owner-only permissions.

Press Ctrl+] and release it before typing a recorder key.

| Key | Action |
| --- | --- |
| `s` | Show the current mode, elapsed time, event count and cast path. |
| `p` | Pause, or resume a paused recording. |
| `v` | Start or end a private interval. |
| `m` | Add a mark at the current time. |
| `q` | Stop the capture and close its child shell. |
| Ctrl+] again | Send Ctrl+] to the recorded shell. |

The shell stays usable during a pause or private interval. The cast keeps the elapsed gap and a marker, and omits output and context from the gap. Before resuming, let private commands finish and clear any sensitive content that an application might redraw. Output produced after resuming is recorded.

Exit the shell or command normally to preserve its exit status. AutoDocs then drains terminal output until the terminal closes or has been idle for at least 350 ms. If a background process keeps writing for two seconds after exit, AutoDocs saves the bytes already queued for reading and finishes. Recorder controls, including Ctrl+] then `q`, remain available while the terminal drains.

```sh
autodocs verify repair.cast --json
autodocs play repair.cast
autodocs practice repair.cast
```

`verify` reports the cast version, duration and event counts after checking its structure, timing and resize data. `play` renders text at the original rate with idle gaps capped at two seconds. `practice` pauses at each mark so you can try the step in a separate terminal before continuing. Playback never runs the captured commands. With `--terminal`, it sends the cast's terminal control sequences and requests recorded window sizes where the terminal supports them. Use that option only with a recording you trust.

## Sign in and upload

The default server is `http://127.0.0.1:4178`. Set `AUTODOCS_SERVER` or pass `--server` to choose another server. Use HTTPS when connecting over a network. Sign in with an account on that server.

```sh
autodocs login operator@example.org
autodocs list
```

The client prompts without echo. For automation, use `login --password-stdin`. The current sign-in is stored in an owner-only file under `$XDG_CONFIG_HOME/autodocs` or `~/.config/autodocs`. Set `AUTODOCS_CONFIG_DIR` to select another directory, or provide an existing token with `AUTODOCS_TOKEN`. `logout` clears the saved sign-in for the selected server.

Import and local playback support asciicast v1, v2 and v3. To review the text that will be transmitted, make a redacted preview and play it first.

```sh
autodocs import repair.cast --preview repair-preview.cast
autodocs play repair-preview.cast
autodocs import repair.cast --title 'Fix the local web server' --retain-original
```

Import leaves your source file as it was and sends a redacted cast in the same version, preserving how long it ran. Uploads and live streams strip terminal controls, drop input events, and mask common credential patterns and PEM and PGP private-key blocks. For additional protection, pass `--redact-file PATH` with one literal string per line. Secret detection cannot identify all private data. Use a private interval for sensitive work and inspect the redacted preview before sharing a file.

`--retain-original` asks the server to retain the transmitted redacted cast. The source bytes stay on your machine. `--source`, `--consent` and `--license` record optional provenance separately. AutoDocs prints the uploaded session identifier. If the upload ends after a connection error, run `autodocs list` before retrying to see whether a copy arrived.

## Broadcast a live terminal

### Account only

Account → Connect a terminal → Issue terminal token

```sh
autodocs connect
autodocs record --account
```

If you record only to your account, there is no local copy to recover.

### Account and local file

```sh
autodocs record --live --output repair.cast --title 'Fix the local web server'
```

Share the printed browser join URL with your intended viewers. The local cast records the terminal. The browser receives redacted text, resize events and recorder marks. View-only broadcasts send complete output lines as they arrive and send the last unfinished line when recording stops.

```sh
autodocs live join 'https://autodocs.example.org/join/INVITATION_TOKEN' --open
```

To share control of the same shell, explicitly add `--control`.

```bash
autodocs record --live --control --output repair.cast
```

Anyone with the invitation can see the full live terminal output and run commands as your shell user. Share it only with people you trust, and pause before handling secrets. Open the browser join URL or run the printed SSH join command if the server provides one.

Guests see typing, cursor movement and full-screen terminal apps as they happen. The account recording and live recovery file still use redacted text. The local cast records what the host sees while capture is active. Pausing or starting a private interval clears the shared screen and suspends guest input while you keep using the shell. Recorder shortcuts stay on the host.

Replace the example URL with the invitation. The `--open` flag opens it in your browser. Without it, the command prints the link.

If sign-in or room setup fails, the local cast continues. The command reports the live failure after saving the cast. If delivery stops after opening a room, the redacted batches stay in `repair.cast.live.jsonl`. Once the recording has stopped and the server is available, resume the same room from that file.

```sh
autodocs live resume repair.cast.live.jsonl
```

The client replays the saved batches so the server can check their contents against batches it already received. Recovery can run only when the recorder and other recovery commands have released the file. A read-only recovery file works when its filesystem permits an exclusive lock on a read-only file. If the file ends before the recording's closing batch, recovery sends the available batches and leaves the room open. The recovery file contains material that was prepared for the live room, so keep it private.

## Find, annotate and export recordings

Replace `SESSION` with an identifier from `autodocs list`. Notes use seconds on the source recording's clock.

```sh
autodocs search 'response headers'
autodocs ask --session SESSION 'What check succeeded?'
autodocs hint --session SESSION 'What should I inspect after the failed check?'
autodocs annotate SESSION --start 42.5 --end 46 --kind check 'The local request returned HTTP 200.'
autodocs download SESSION --output repair-clean.cast
autodocs export SESSION markdown --output repair.md
```

Downloads default to `clean`. Select `--mode annotated` for timeline annotations or `--mode original` when the source cast was retained. Export formats are `markdown`, `bash`, `dockerfile`, `incident`, `jsonl`, `xml`, `training` and `session`. Exports with no destination go to standard output. Use `--output` when you need both a file and an export result with `--json`. Files that already exist are preserved.

Most commands support `--json` for structured results. During `record --json`, interactive terminal output goes to standard error so a caller can read the live invitation and recording result on standard output.

## Add shell marks and control hints

To enable directory and exit-status marks, start the recorder with `--context`. Inside the recorded shell, load the hook for your shell.

```sh
eval "$(autodocs hook bash)"   # use zsh in a Zsh shell
autodocs_mark 'Server starts with the corrected configuration'
autodocs_file ./server.conf
autodocs_hint 'What did the earlier check establish?'
```

With context enabled, the shell hook adds the working directory and previous exit status at each prompt. `autodocs_file` marks a path without reading the file. Use `--watch-file` when you want file edits captured as patches.

### Automatic hints

Sign in to a local AutoDocs server, then opt in in the interactive shell where you want suggestions.

```sh
eval "$(autodocs hook bash --auto-hints)"  # use zsh in a Zsh shell
```

By default, hints appear after a repeat failure, at most once every 30 seconds. For example, two failed `sudo nginx -t` checks can bring up a reviewed note from your account about what to check next. The note appears as one line with a source link. You decide what to run.

Automatic hints use a literal loopback address such as `http://127.0.0.1:4178` or `http://[::1]:4178`. They send recognized command signatures such as `sudo nginx -t` and omit arbitrary arguments, file paths and shell output. Successful commands, leading-space commands, and commands in or across a paused or private interval are skipped. The Bash hook enables the shell's `ignorespace` history behavior to avoid reusing a prior command when a line is private. Outside a recorder, leading spaces or `export AUTODOCS_HINT_PRIVATE=1` give you a private command or private shell period. Run `unset AUTODOCS_HINT_PRIVATE` to resume.

```sh
autodocs hints mute-folder /path/to/private/project
autodocs hints snooze 30
autodocs hints wake
autodocs hints repeat off
autodocs hints automatic off
autodocs hints status
```

Folder mutes include descendants. Use `hints unmute-folder PATH` to remove one. `autodocs quiet on` limits manual hints to one line and makes automatic hints wait for a repeat. `autodocs mute on` suppresses both automatic and manual hint requests. You can still request a hint with `autodocs hint 'question'` when automatic hints are disabled.

## Capture edits to selected files

```sh
autodocs record --watch-file ./server.conf --watch-file ./service.conf --output edit.cast
```

AutoDocs samples each selected regular text file twice per second and adds redacted unified patches to the cast as timeline marks. Select up to eight existing files of at most 64 KiB each. AutoDocs rejects symbolic links and binary files at startup. The baseline uses the starting working directory, even if the recorded shell changes directories. Paths outside that directory use a basename.

Use `--redact-file PATH` to add literal redactions before any patch is stored. After a private or paused interval, AutoDocs waits until it can read every watched file before resuming patches. It suppresses patches and context containing text changed inside the gap, including copies into other watched files. A temporary read error during ordinary recording keeps the previous baseline. AutoDocs checks patch fields again before sharing them through a live room or import. Patches are directly applicable when the source lines match the redacted context.

## Connect a Model Context Protocol client

Sign in first, then configure the client to launch `autodocs mcp` over standard input and output.

```json
{
  "mcpServers": {
    "autodocs": {
      "command": "autodocs",
      "args": ["mcp", "--server", "http://127.0.0.1:4178"]
    }
  }
}
```

The bridge forwards one JSON-RPC message per line to the configured AutoDocs server. It prints a JSON-RPC reply for each request and keeps successful notifications silent. Your AutoDocs account determines which tools and recordings the client can access.

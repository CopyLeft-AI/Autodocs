# AutoDocs

[Quick start](#quick-start) · [Recording](#recording) · [Analysis](#analysis) · [Terminal manual](cli/USAGE.md) · [Migration](documentation/migration.md) · [Help](https://github.com/CopyLeft-AI/Autodocs/issues)

Turn a terminal recording into a guide your colleagues can follow. Search your recordings for the error to see what changed before the next check.

**Source preview** · On Linux with Bun 1.4.0, start the server from the project root.

```sh
bun install --frozen-lockfile --ignore-scripts && bun --bun run build && bun run start
```

[Open AutoDocs](http://127.0.0.1:4178) · [CopyLeft AI](https://github.com/CopyLeft-AI/Autodocs) · [API explorer](http://127.0.0.1:4178/api/docs)

<table>
<tr><td colspan="2"><strong>Shared shell · Browser → Terminal → SSH → Three manual annotations</strong><br><a href="assets/main.gif?raw=true"><img width="100%" alt="Watch a browser guest and the host use the same shell, then see the recording annotated." src="assets/main.gif"></a></td></tr>
<tr><td width="50%"><strong>Event graph · Goal map · Steps per tool</strong><br><a href="assets/goal-map.gif?raw=true"><img width="100%" alt="Follow a failed curl request from port 80 to a successful retry on port 8080 in the event graph and goal map." src="assets/goal-map.gif"></a></td>
<td width="50%"><strong>Annotation game · Review and score</strong><br><a href="assets/annotation-game.gif?raw=true"><img width="100%" alt="Confirm an event, correct its description, mark an error and check the 25 points earned in the account profile." src="assets/annotation-game.gif"></a></td></tr>
<tr><td colspan="2"><strong>Short pauses · Window sizes · Tree navigation</strong><br><a href="assets/short-pauses.gif?raw=true"><img width="100%" alt="Compress a two-minute gap, jump from a 76 by 18 terminal to a 92 by 22 terminal and seek to the successful retry." src="assets/short-pauses.gif"></a></td></tr>
<tr><td width="50%"><strong>Connect a terminal and record</strong><br><a href="assets/terminal-setup.gif?raw=true"><img alt="Watch the Rust client connect, record, verify and import a synthetic session with shortened pauses" src="assets/terminal-setup.gif"></a></td>
<td width="50%"><strong>Import and annotate a recording</strong><br><a href="assets/web-start.gif?raw=true"><img alt="Watch a synthetic cast upload and manual annotation in the web app with shortened pauses" src="assets/web-start.gif"></a></td></tr>
<tr><td width="50%"><strong>Find the recorded fix</strong><br><a href="assets/find-a-fix.gif?raw=true"><img alt="Watch find the recorded fix with synthetic data and shortened pauses" src="assets/find-a-fix.gif"></a></td>
<td width="50%"><strong>Ask from the terminal</strong><br><a href="assets/terminal-help.gif?raw=true"><img alt="Watch ask from the terminal with synthetic data and shortened pauses" src="assets/terminal-help.gif"></a></td></tr>
<tr><td width="50%"><strong>Review and interview</strong><br><a href="assets/review.gif?raw=true"><img alt="Watch review and interview with synthetic data and shortened pauses" src="assets/review.gif"></a></td>
<td width="50%"><strong>Compare and practice</strong><br><a href="assets/compare.gif?raw=true"><img alt="Watch compare and practice with synthetic data and shortened pauses" src="assets/compare.gif"></a></td></tr>
<tr><td width="50%"><strong>Record and import</strong><br><a href="assets/terminal-record.gif?raw=true"><img alt="Watch record and import with synthetic data and shortened pauses" src="assets/terminal-record.gif"></a></td>
<td width="50%"><strong>Join a live session</strong><br><a href="assets/join-live.gif?raw=true"><img alt="Watch join a live session with synthetic data and shortened pauses" src="assets/join-live.gif"></a></td></tr>
</table>

We used synthetic examples and shortened the pauses.

## Quick start

**[Upgrading from PostgreSQL](documentation/migration.md)** · Leave PostgreSQL running while you change branches. Start AutoDocs from the repository root and sign in with your existing email and password.

**Empty workspace** · The first account becomes the administrator. Model analysis waits for you to start it.

1. **Library → Try an example**
2. **Search** → `invalid parameter "root"`
3. **nginx -t** → **File edits** → `listen 8080;`
4. **Compare** → **Hide identical steps** → **Make a combined guide**
5. **Practice** → **Reveal recorded approach**

[Sample recording](ui/public/examples/nginx-port.jsonl) · [Clean repeat](ui/public/examples/nginx-port-rerun.jsonl)

## Recording

Terminal output can contain secrets even when the recorder skips keyboard input. Review the recording before you share it.

| Destination | Command |
| --- | --- |
| Asciinema file | `asciinema rec task.cast` |
| Local file with AutoDocs | `autodocs record --output task.cast` |
| AutoDocs account only | `autodocs record --account` |
| Account and local file | `autodocs record --live --output task.cast` |
| Shared shell | `autodocs record --live --control --output task.cast` |

**Existing files** · Library → Import → Preview without saving → Import without analysis → Annotate by hand

**Build the terminal client** · Linux with Rust and Cargo, from the repository root

```sh
cargo build --manifest-path cli/Cargo.toml --release --locked
export PATH="$PWD/cli/target/release:$PATH"
autodocs --help
```

**Sign in** · Account → Connect a terminal → Issue terminal token → `autodocs connect`

If you record only to your account, there is no local copy to recover. Guests can watch by default. With `--control` they can type in your shell and run commands with your permissions. Open the link, click **Enable keyboard and paste**, then type in the terminal.

[Terminal commands and private intervals](cli/USAGE.md) · [Hosting and invitation addresses](documentation/operations.md)

## Analysis

The next request includes recent answers from the same model stage.

| Stage | Context within the configured budget |
| --- | --- |
| Boundary detection | Previous boundary decisions and adjacent terminal output |
| Annotation | Earlier summaries and the current event |
| Parallel work | Independent sessions and completed events awaiting annotation |

[Model settings and service configuration](documentation/operations.md) · [Project history and original model resources](documentation/history.md)

## Contributing

```sh
bun --bun run check
bun --bun run test
bun --bun run check:migration
cargo test --locked --manifest-path cli/Cargo.toml
```

[Change history](CHANGELOG.md) · [Report a problem](https://github.com/CopyLeft-AI/Autodocs/issues)

mod api;
mod args;
mod cast;
mod hints;
mod live;
mod mcp;
mod pty;
mod record;
mod redact;
mod rehearse;
mod shell;
mod state;
mod watch;

use std::io::{self, IsTerminal, Write};
use std::path::PathBuf;
use std::process::ExitCode;

use clap::{Parser, ValueEnum};
use serde_json::{json, Value};

use api::{encode, session_path, Api, LoginResponse, SearchResponse, Session};
use args::{Cli, Command, ImportArgs, LiveCommand, QueryArgs};
use cast::Cast;
use live::{room_path, Message};
use pty::TerminalMode;
use redact::{plain_text, Redactor};
use state::{write_new, State};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[derive(Clone, Copy)]
pub struct Output {
    pub json: bool,
}

impl Output {
    pub fn event(self, value: Value, text: &str) -> Result<()> {
        let mut stdout = io::stdout().lock();
        if self.json {
            cast::write_line(&mut stdout, &value)?;
        } else if !text.is_empty() {
            writeln!(stdout, "{}", plain_text(text))?;
        }
        stdout.flush()?;
        Ok(())
    }

    pub fn notice(self, text: &str) {
        let mut stderr = io::stderr().lock();
        if self.json {
            let _ = cast::write_line(&mut stderr, &json!({ "type": "progress", "message": text }));
        } else {
            let _ = write!(stderr, "\r{}\r\n", plain_text(text).replace('\n', "\r\n"));
        }
    }

    fn failure(self, message: &str) {
        let message = plain_text(message);
        let mut stderr = io::stderr().lock();
        if self.json {
            let _ = cast::write_line(&mut stderr, &json!({ "type": "error", "message": message }));
        } else {
            let _ = writeln!(stderr, "autodocs: {message}");
        }
    }

    fn bytes(self, bytes: Vec<u8>, destination: Option<PathBuf>) -> Result<()> {
        if let Some(path) = destination {
            write_new(&path, &bytes)?;
            return self.event(
                json!({ "type": "artifact", "path": &path, "bytes": bytes.len() }),
                &format!("Wrote {} ({} bytes)", path.display(), bytes.len()),
            );
        }
        if self.json {
            return Err(
                "Use --output with --json to keep the export separate from its JSON result".into(),
            );
        }
        let mut stdout = io::stdout().lock();
        stdout.write_all(&bytes)?;
        stdout.flush()?;
        Ok(())
    }
}

fn main() -> ExitCode {
    let args = Cli::parse();
    let output = Output { json: args.json };
    match run(args, output) {
        Ok(code) => ExitCode::from(u8::try_from(code).unwrap_or(1)),
        Err(error) => {
            output.failure(&error.to_string());
            ExitCode::FAILURE
        }
    }
}

fn run(args: Cli, output: Output) -> Result<i32> {
    let Cli {
        server, command, ..
    } = args;
    match command {
        Command::Login {
            email,
            password_stdin,
        } => login(&server, &email, password_stdin, output)?,
        Command::Connect { token_stdin } => connect(&server, token_stdin, output)?,
        Command::Logout => logout(&server, output)?,
        Command::List => list(&account(&server, 30)?, output)?,
        Command::Record(args) => {
            return record::run(args, output, || {
                let base = api::server_address(&server)?;
                let api = account(&base, 5)?;
                Ok((api, base))
            })
        }
        Command::Import(args) => import(args, &server, output)?,
        Command::Download {
            session,
            mode,
            output: destination,
        } => {
            let api = account(&server, 120)?;
            let mode = enum_name(&mode);
            let path = format!("{}/cast?mode={mode}", session_path(&session));
            output.bytes(api.bytes(&path)?, Some(destination))?;
        }
        Command::Export {
            session,
            format,
            output: destination,
        } => {
            if output.json && destination.is_none() {
                return Err("Use --output when requesting JSON status for a file export".into());
            }
            let api = account(&server, 120)?;
            let path = format!("{}/export/{}", session_path(&session), enum_name(&format));
            output.bytes(api.bytes(&path)?, destination)?;
        }
        Command::Annotate {
            session,
            start,
            end,
            kind,
            text,
        } => {
            annotate(
                &account(&server, 30)?,
                &session,
                start,
                end,
                kind,
                text,
                output,
            )?;
        }
        Command::Search(args) => query(args, &server, "search", output)?,
        Command::Ask(args) => query(args, &server, "ask", output)?,
        Command::Hint(args) => query(args, &server, "hint", output)?,
        Command::Quiet { state } => hint_preference(Some(state.into()), None, output)?,
        Command::Mute { state } => hint_preference(None, Some(state.into()), output)?,
        Command::Hints { command } => hints::settings(command, output)?,
        Command::Hook { shell, auto_hints } => {
            let code = shell::hook(shell, auto_hints);
            output.event(json!({ "type": "hook", "script": code }), &code)?;
        }
        Command::AutoHint { status, ticket } => {
            // Prompt hooks must never block the prompt or display incidental errors.
            let _ = hints::automatic(&server, status, &ticket);
        }
        Command::Mcp => {
            let base = api::server_address(&server)?;
            let token = State::load()?.token_for(&base)?;
            mcp::run(&Api::direct(&base, token, 30)?)?;
        }
        Command::Mark { text } => {
            shell::send(shell::Event::Mark { text })?;
            output.event(
                json!({ "type": "mark", "queued": true }),
                "Mark sent to the recorder",
            )?;
        }
        Command::Context { status, cwd, file } => {
            if status.is_none() && cwd.is_none() && file.is_none() {
                return Err("Provide --status, --cwd or --file for a context mark".into());
            }
            shell::send(shell::Event::Context { status, cwd, file })?;
            output.event(
                json!({ "type": "context", "queued": true }),
                "Context sent to the recorder",
            )?;
        }
        Command::Play(args) => {
            if output.json {
                return Err("Use 'autodocs verify --json' for structured cast information".into());
            }
            cast::play(args, false)?;
        }
        Command::Practice(args) => {
            if output.json {
                return Err("Practice playback needs a terminal. Use 'autodocs verify --json' for cast information".into());
            }
            cast::play(args, true)?;
        }
        Command::Verify { path } => {
            let cast = Cast::read(&path)?;
            output.event(
                json!({ "type": "cast", "path": &path, "summary": cast.summary() }),
                &format!(
                    "{} is a valid asciicast v{} with {} events over {:.2}s",
                    path.display(),
                    cast.version,
                    cast.frames.len(),
                    cast.duration(),
                ),
            )?;
        }
        Command::Rehearse {
            path,
            image,
            expect,
            execute,
        } => {
            rehearse::run(&path, &image, expect.as_deref(), execute, output)?;
        }
        Command::Live { command } => live_command(command, &server, output)?,
    }
    Ok(0)
}

fn account(server: &str, timeout: u64) -> Result<Api> {
    let server = api::server_address(server)?;
    let token = State::load()?.token_for(&server)?;
    Api::new(&server, Some(token), timeout)
}

fn login(server: &str, email: &str, password_stdin: bool, output: Output) -> Result<()> {
    let server = api::server_address(server)?;
    let mut password = String::new();
    if password_stdin {
        io::stdin().read_line(&mut password)?;
    } else {
        if !io::stdin().is_terminal() {
            return Err("Supply a password from a terminal or use --password-stdin".into());
        }
        {
            let _mode = TerminalMode::no_echo()?;
            let mut stderr = io::stderr().lock();
            write!(stderr, "AutoDocs password > ")?;
            stderr.flush()?;
            io::stdin().read_line(&mut password)?;
            writeln!(stderr)?;
        }
    }
    let password = password.trim_end_matches(['\r', '\n']);
    if password.is_empty() {
        return Err("The password is empty".into());
    }
    let api = Api::new(&server, None, 30)?;
    let signed_in: LoginResponse =
        api.post("/login", json!({ "email": email, "password": password }))?;
    let mut state = State::load()?;
    state.server = server;
    state.token = signed_in.token;
    state.save()?;
    output.event(
        json!({ "type": "account", "user": signed_in.user, "server": state.server }),
        &format!("Signed in as {} at {}", signed_in.user.email, state.server),
    )
}

fn connect(server: &str, token_stdin: bool, output: Output) -> Result<()> {
    let server = api::server_address(server)?;
    let mut value = String::new();
    if token_stdin {
        io::stdin().read_line(&mut value)?;
    } else {
        if !io::stdin().is_terminal() {
            return Err("Provide a terminal token or use --token-stdin".into());
        }
        let _mode = TerminalMode::no_echo()?;
        eprint!("Paste your AutoDocs terminal token > ");
        io::stderr().flush()?;
        io::stdin().read_line(&mut value)?;
        eprintln!();
    }
    let token = value.trim().to_owned();
    if token.is_empty() || token.len() > 4096 {
        return Err("Invalid terminal token".into());
    }
    let api = Api::direct(&server, token.clone(), 30)?;
    let user: api::Account = api.get("/me")?;
    let mut state = State::load()?;
    state.server = server;
    state.token = token;
    state.save()?;
    output.event(
        json!({"type":"account","user":user,"server":state.server}),
        &format!("Connected as {} at {}", user.email, state.server),
    )
}

fn logout(server: &str, output: Output) -> Result<()> {
    let server = api::server_address(server)?;
    let mut state = State::load()?;
    if state.server == server {
        state.token.clear();
        state.save()?;
    }
    output.event(
        json!({ "type": "logout", "server": &server }),
        &format!("No saved AutoDocs sign-in for {server}"),
    )
}

fn list(api: &Api, output: Output) -> Result<()> {
    let sessions: Vec<Session> = api.get("/sessions")?;
    let rows = sessions
        .iter()
        .map(|session| {
            format!(
                "{}  {:.2}s  {}  {}",
                session.id, session.duration, session.created_at, session.title,
            )
        })
        .collect::<Vec<_>>()
        .join("\n");
    output.event(
        json!({ "type": "sessions", "sessions": &sessions }),
        if sessions.is_empty() {
            "No recordings in your account."
        } else {
            &rows
        },
    )
}

fn import(args: ImportArgs, server: &str, output: Output) -> Result<()> {
    let cast = Cast::read(&args.path)?;
    let redactor = Redactor::load(args.redact_file.as_deref())?;
    let fallback = args
        .path
        .file_stem()
        .and_then(|name| name.to_str())
        .unwrap_or("Imported recording");
    let title = redactor.text(
        args.title
            .as_deref()
            .or_else(|| cast.header["title"].as_str())
            .unwrap_or(fallback),
    );
    let cleaned = cast.redacted(redactor.clone(), &title)?;
    if let Some(preview) = args.preview {
        return output.bytes(cleaned.into_bytes(), Some(preview));
    }
    output.notice("Upload includes redacted output and supported marks. Known patterns are masked. Other secrets may be visible.");
    let mut data = json!({
        "title": title,
        "cast": cleaned,
        "retainOriginal": args.retain_original,
    });
    for (field, value) in [
        ("source", args.source),
        ("consent", args.consent),
        ("license", args.license),
    ] {
        if let Some(value) = value {
            data[field] = Value::String(redactor.text(&value));
        }
    }
    let api = account(server, 120)?;
    let session: Value = api.post("/sessions", data)
        .map_err(|error| format!("{error}. The source file is intact. Before retrying, use 'autodocs list' to check whether the server saved it"))?;
    let id = session["id"]
        .as_str()
        .ok_or("The server did not return a session ID. Check the account's session list.")?;
    let title = session["title"].as_str().unwrap_or(&title);
    output.event(
        json!({ "type": "session", "session": &session }),
        &format!("Uploaded {title} ({id})"),
    )
}

fn annotate(
    api: &Api,
    session: &str,
    start: f64,
    end: Option<f64>,
    kind: Option<String>,
    text: String,
    output: Output,
) -> Result<()> {
    let end = end.unwrap_or(start);
    if !start.is_finite()
        || !end.is_finite()
        || start < 0.0
        || end < start
        || text.trim().is_empty()
    {
        return Err(
            "Supply non-empty note text, a nonnegative start and an end at or after the start"
                .into(),
        );
    }
    let path = format!("{}/notes", session_path(session));
    let redactor = Redactor::default();
    let mut note = json!({ "start": start, "end": end, "text": redactor.text(&text) });
    if let Some(kind) = kind {
        note["kind"] = Value::String(redactor.text(if kind == "verification" {
            "check"
        } else {
            &kind
        }));
    }
    let created: Value = api.post(&path, note)?;
    output.event(
        json!({ "type": "note", "note": &created }),
        &format!("Added note to session {session} at {start:.2}s"),
    )
}

fn hint_preference(quiet: Option<bool>, muted: Option<bool>, output: Output) -> Result<()> {
    let mut state = State::load()?;
    state.quiet = quiet.unwrap_or(state.quiet);
    state.muted = muted.unwrap_or(state.muted);
    state.save()?;
    output.event(
        json!({ "type": "hintSettings", "quiet": state.quiet, "muted": state.muted }),
        &format!(
            "Hints muted {} | single-line output {}",
            state.muted, state.quiet
        ),
    )
}

fn query(args: QueryArgs, server: &str, mode: &str, output: Output) -> Result<()> {
    let state = State::load()?;
    if mode == "hint" && !hints::permitted(&state) {
        return output.event(json!({ "type": "hint", "muted": true }), "");
    }
    let service = account(server, if mode == "hint" { 5 } else { 60 })?;
    let query = Redactor::default().text(&args.query);
    let mut path = format!("/search?q={}&mode={mode}", encode(&query));
    if let Some(id) = args.session {
        path.push_str(&format!("&session={}", encode(&id)));
    }
    let response: SearchResponse = service.get(&path)?;
    let mut human = response.answer.clone();
    if mode == "hint" && state.quiet {
        let preview = response
            .answer
            .lines()
            .find(|line| !line.trim().is_empty())
            .or_else(|| response.hits.first().map(|hit| hit.text.as_str()));
        human = preview
            .unwrap_or("")
            .lines()
            .next()
            .unwrap_or("")
            .chars()
            .take(240)
            .collect();
    } else {
        for hit in &response.hits {
            use std::fmt::Write as _;
            let _ = write!(
                human,
                "\n{} at {:.2}s ({})\n  {}\n  {}",
                hit.title, hit.at, hit.session_id, hit.text, hit.url,
            );
        }
    }
    output.event(json!({ "type": mode, "result": &response }), human.trim())
}

fn live_command(command: LiveCommand, server: &str, output: Output) -> Result<()> {
    match command {
        LiveCommand::Join { url, open } => {
            api::join_address(&url)?;
            if open {
                let opener = if cfg!(target_os = "macos") {
                    "open"
                } else {
                    "xdg-open"
                };
                let status = std::process::Command::new(opener)
                    .arg(&url)
                    .stdout(std::process::Stdio::null())
                    .status()?;
                if !status.success() {
                    return Err(format!("Open this live room in your browser: {url}").into());
                }
            }
            output.event(json!({ "type": "join", "url": &url }), &url)
        }
        LiveCommand::Messages { room } => {
            let path = format!("{}/messages", room_path(&room));
            let messages: Vec<Message> = account(server, 30)?.get(&path)?;
            let human = messages
                .iter()
                .map(|message| format!("{:.2}s  {}  {}", message.at, message.name, message.text,))
                .collect::<Vec<_>>()
                .join("\n");
            output.event(json!({ "type": "messages", "messages": &messages }), &human)
        }
        LiveCommand::Chat { room, text, at } => send_message(server, &room, text, at, output),
        LiveCommand::Mark { room, text, at } => {
            send_message(server, &room, format!("Mark: {text}"), at, output)
        }
        LiveCommand::Resume { spool } => {
            let base = api::server_address(server)?;
            let live::ResumedRoom {
                room,
                acknowledged,
                complete,
                truncated,
            } = live::resume(&account(&base, 5)?, &base, &spool)?;
            if truncated {
                output.notice(
                    "The recovery file ended mid-batch. The client sent the complete batches.",
                );
            }
            if !complete {
                output.notice("The recovery file contains no recorded end of the session. AutoDocs left the live room open.");
            }
            output.event(
                json!({ "type": "liveRecovery", "room": &room, "acknowledged": acknowledged, "complete": complete, "truncated": truncated }),
                &format!("Live room {} acknowledged {acknowledged} batches. Browser URL {}", room.id, room.url),
            )
        }
    }
}

fn send_message(server: &str, room: &str, text: String, at: f64, output: Output) -> Result<()> {
    if !at.is_finite() || at < 0.0 || text.trim().is_empty() {
        return Err("Supply a non-empty message and a nonnegative time in seconds".into());
    }
    let path = format!("{}/messages", room_path(room));
    let text = Redactor::default().text(&text);
    account(server, 30)?.post_message(&path, json!({ "text": text, "at": at }))?;
    output.event(
        json!({ "type": "message", "room": room, "at": at }),
        "Message sent",
    )
}

fn enum_name<T: ValueEnum>(mode: &T) -> String {
    mode.to_possible_value()
        .expect("public command value")
        .get_name()
        .to_owned()
}

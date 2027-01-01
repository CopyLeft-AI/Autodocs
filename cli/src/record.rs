use std::env;
use std::fs::File;
use std::io::{self, IsTerminal, Write};
use std::os::unix::process::ExitStatusExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, ExitStatus};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

use crate::api::Api;
use crate::args::RecordArgs;
use crate::cast::{write_line, Frame, PAUSE_START, PRIVATE_START};
use crate::live::Broadcast;
use crate::live_input::LiveInput;
use crate::pty::{read_input, Interrupts, Pty, Size, TerminalMode};
use crate::redact::{plain_text, Redactor};
use crate::shell::ShellEvents;
use crate::state::{create_private, epoch_ms};
use crate::watch::{Watcher, EDIT_PREFIX};
use crate::{Output, Result};

const PREFIX: u8 = 0x1d;
const WINDOW_CHECK: Duration = Duration::from_millis(100);
const CONTROL_UPDATE: Duration = Duration::from_millis(25);
const EXIT_DRAIN_IDLE: Duration = Duration::from_millis(350);
const EXIT_DRAIN_LIMIT: Duration = Duration::from_secs(2);

pub fn run(
    args: RecordArgs,
    output: Output,
    resolve_live_account: impl FnOnce() -> Result<(Api, String)>,
) -> Result<i32> {
    if args.redact_file.is_some() && !args.live && !args.account && args.watch_file.is_empty() {
        return Err("Use --redact-file with --account, --live or --watch-file".into());
    }
    let path = if args.account {
        PathBuf::from("AutoDocs account")
    } else {
        args.output
            .unwrap_or_else(|| PathBuf::from(format!("autodocs-{}.cast", epoch_ms())))
    };
    let size = Size::current();
    let local_title = plain_text(&args.title);
    let redactor = Redactor::load(args.redact_file.as_deref());
    let watcher = if args.watch_file.is_empty() {
        None
    } else {
        let redactor = redactor
            .as_ref()
            .map_err(|error| error.to_string())?
            .clone();
        Some(Watcher::start(&args.watch_file, redactor)?)
    };
    let file = if args.account {
        None
    } else {
        let mut file = create_private(&path)
            .map_err(|error| format!("Cannot create recording {} ({error})", path.display()))?;
        write_line(&mut file, &header(size, &local_title))?;
        Some(file)
    };

    let events = ShellEvents::bind(args.context)?;
    let interrupts = Interrupts::install()?;
    let (broadcast, live_input, live_error) = if args.live || args.account {
        let start_broadcast = || -> Result<(Broadcast, Option<LiveInput>)> {
            let (api, server) = resolve_live_account()?;
            let redactor = redactor?;
            let title = redactor.text(&local_title);
            let mut spool = path.as_os_str().to_os_string();
            spool.push(".live.jsonl");
            if args.control {
                output.notice("Anyone with this invitation can see the full live terminal output and run arbitrary commands as your shell user. Share it only with people you trust. Pause or start a private interval before handling secrets.");
            } else {
                output.notice("Live viewers receive redacted terminal text. Known patterns are masked. Other secrets may be visible.");
            }
            let live = Broadcast::start(
                api.clone(),
                &server,
                &title,
                &header(size, &title),
                (!args.account).then(|| PathBuf::from(spool)),
                redactor,
                args.control,
            )?;
            let live_input = args.control.then(|| LiveInput::start(api, &live.room.id));
            Ok((live, live_input))
        };
        match start_broadcast() {
            Ok((live, live_input)) => {
                invitation(output, &live, args.account)?;
                (Some(live), live_input, None)
            }
            Err(error) => {
                if args.account {
                    return Err(error);
                }
                output.notice(&format!(
                    "Could not open a live room ({error}). Local recording will continue."
                ));
                (None, None, Some(error.to_string()))
            }
        }
    } else {
        (None, None, None)
    };

    let mut command = if let Some((program, arguments)) = args.command.split_first() {
        let mut command = Command::new(program);
        command.args(arguments);
        command
    } else {
        let mut shell = Command::new(env::var_os("SHELL").unwrap_or_else(|| "/bin/sh".into()));
        shell.arg("-i");
        shell
    };
    if args.control {
        command.env_remove("AUTODOCS_TOKEN");
    }
    events.configure(&mut command);
    let (mut pty, child) = match Pty::spawn(command, size) {
        Ok(pair) => pair,
        Err(error) => {
            if let Some(live) = broadcast {
                let _ = live.finish(0.0);
            }
            if args.account {
                return Err(format!("Could not start the recording shell ({error}).").into());
            }
            return Err(format!(
                "Could not start the recording shell ({error}). The cast header is saved in {}",
                path.display()
            )
            .into());
        }
    };
    let mut child = RecordedChild(child);
    let mut capture = Capture {
        start: Instant::now(),
        file,
        path: &path,
        output,
        broadcast,
        live_input,
        live_error,
        watcher,
        mode: Mode::Recording,
        size,
        frame_count: 0,
        decoder: Utf8::default(),
    };

    let terminal_mode = match TerminalMode::raw() {
        Ok(mode) => mode,
        Err(error) => {
            drop(pty);
            child.stop();
            let _ = capture.finish(None);
            return Err(error);
        }
    };
    output.notice(&format!(
        "Recording to {}. Ctrl+] then s for status, p for pause, v for private, m for a mark, q to stop. Exit the shell to finish.",
        path.display()
    ));
    let loop_result = capture.terminal_loop(&mut pty, &mut child.0, &events, &interrupts);
    drop(terminal_mode);
    drop(pty);
    let status = match loop_result {
        Ok(Some(status)) => Some(
            status
                .code()
                .unwrap_or_else(|| 128 + status.signal().unwrap_or(1)),
        ),
        Ok(None) => {
            child.stop();
            None
        }
        Err(error) => {
            child.stop();
            if args.account {
                output.notice(&format!(
                    "Recording stopped early ({error}). No local copy."
                ));
            } else {
                output.notice(&format!(
                    "Recording stopped early ({error}). Local frames saved so far are in {}",
                    path.display()
                ));
            }
            let _ = capture.finish(None);
            return Err(error);
        }
    };
    capture.finish(status)?;
    Ok(status
        .or_else(|| interrupts.signal().map(|signal| 128 + signal))
        .unwrap_or(0))
}

fn invitation(output: Output, live: &Broadcast, account_only: bool) -> Result<()> {
    let url = &live.room.url;
    let mut details = if account_only {
        "Account only. An interrupted upload cannot be recovered locally.".to_owned()
    } else {
        format!("Live recovery file {}", live.path().display())
    };
    if let Some(command) = &live.room.ssh {
        details.push_str("\nSSH join command ");
        details.push_str(command);
    }
    if !output.json && io::stdout().is_terminal() {
        let mut stdout = io::stdout().lock();
        writeln!(
            stdout,
            "Browser join URL \x1b]8;;{url}\x1b\\{url}\x1b]8;;\x1b\\\n{}",
            plain_text(&details)
        )?;
        stdout.flush()?;
        return Ok(());
    }
    output.event(
        json!({"type": "live", "room": &live.room, "recovery": (!account_only).then(||live.path())}),
        &format!("Browser join URL {url}\n{details}"),
    )
}

struct RecordedChild(Child);

impl RecordedChild {
    fn stop(&mut self) {
        if self.0.try_wait().is_ok_and(|status| status.is_none()) {
            let _ = self.0.kill();
            let _ = self.0.wait();
        }
    }
}

impl Drop for RecordedChild {
    fn drop(&mut self) {
        self.stop();
    }
}

struct ExitDrain {
    status: ExitStatus,
    started: Instant,
    last_output: Instant,
}

impl ExitDrain {
    fn new(status: ExitStatus, now: Instant) -> Self {
        Self {
            status,
            started: now,
            last_output: now,
        }
    }

    fn limit_reached(&self, now: Instant) -> bool {
        now.duration_since(self.started) >= EXIT_DRAIN_LIMIT
    }

    fn finished(
        &mut self,
        now: Instant,
        terminal_open: bool,
        received_output: bool,
    ) -> Option<ExitStatus> {
        if received_output {
            self.last_output = now;
        }
        (!terminal_open || now.duration_since(self.last_output) >= EXIT_DRAIN_IDLE)
            .then_some(self.status)
    }
}

#[derive(Debug, PartialEq, Eq)]
enum InputKey {
    Shell(u8),
    Recorder(u8),
}

fn input_key(byte: u8, prefix: &mut bool, forward_to_shell: bool) -> Option<InputKey> {
    if std::mem::take(prefix) {
        if byte == PREFIX {
            return forward_to_shell.then_some(InputKey::Shell(byte));
        }
        return Some(InputKey::Recorder(byte));
    }
    if byte == PREFIX {
        *prefix = true;
        return None;
    }
    forward_to_shell.then_some(InputKey::Shell(byte))
}

fn shell_mark(event: &str) -> Option<String> {
    let text = plain_text(event);
    // Edit markers are reserved for the recorder's validated file watcher.
    (!text.trim_start().starts_with(EDIT_PREFIX)).then_some(text)
}

fn header(size: Size, title: &str) -> Value {
    json!({
        "version": 2,
        "width": size.cols,
        "height": size.rows,
        "timestamp": (epoch_ms() / 1000) as u64,
        "title": title,
    })
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Recording,
    Paused,
    Private,
}

impl Mode {
    fn name(self) -> &'static str {
        match self {
            Self::Recording => "Recording",
            Self::Paused => "Paused",
            Self::Private => "Private",
        }
    }
}

struct Capture<'a> {
    start: Instant,
    file: Option<File>,
    path: &'a Path,
    output: Output,
    broadcast: Option<Broadcast>,
    live_input: Option<LiveInput>,
    live_error: Option<String>,
    watcher: Option<Watcher>,
    mode: Mode,
    size: Size,
    frame_count: usize,
    decoder: Utf8,
}

impl Capture<'_> {
    fn elapsed(&self) -> f64 {
        self.start.elapsed().as_secs_f64()
    }

    fn emit(&mut self, kind: &str, data: impl Into<String>) -> Result<()> {
        let frame = Frame::new(self.elapsed(), kind, data);
        if let Some(file) = &mut self.file {
            write_line(file, &frame)
                .map_err(|error| format!("Cannot write {} ({error})", self.path.display()))?;
        }
        self.frame_count += 1;
        if let Some(live) = &mut self.broadcast {
            if let Err(error) = live.frame(&frame) {
                self.disable_live(error.to_string());
            }
        }
        Ok(())
    }

    fn disable_live(&mut self, error: String) {
        self.live_input.take();
        if let Some(live) = self.broadcast.take() {
            if self.file.is_none() {
                self.output
                    .notice("Delivery interrupted. No local recording in account-only mode.");
                self.live_error = Some(error);
                return;
            }
            self.output.notice(&format!(
                "Live delivery stopped ({error}). The local recording continues. Saved live batches are in {}",
                live.path().display()
            ));
        }
        self.live_error = Some(error);
    }

    fn terminal_loop(
        &mut self,
        pty: &mut Pty,
        child: &mut Child,
        events: &ShellEvents,
        interrupts: &Interrupts,
    ) -> Result<Option<ExitStatus>> {
        let mut input_open = true;
        let mut terminal_open = true;
        let mut prefix = false;
        let mut buffer = [0; 8192];
        let mut last_tick = Instant::now();
        let mut last_live_update = last_tick;
        let live_update = if self.broadcast.as_ref().is_some_and(Broadcast::control) {
            CONTROL_UPDATE
        } else {
            WINDOW_CHECK
        };
        let mut drain = None;
        loop {
            if interrupts.signal().is_some() {
                return Ok(None);
            }
            if drain.is_none() {
                if let Some(status) = child.try_wait()? {
                    self.live_input.take();
                    pty.discard_input();
                    drain = Some(ExitDrain::new(status, Instant::now()));
                }
            }
            for event in events.drain()? {
                if self.mode == Mode::Recording {
                    if let Some(mark) = shell_mark(&event) {
                        self.emit("m", mark)?;
                    }
                }
            }
            let mut received_output = false;
            if terminal_open {
                let ready = pty.readiness(input_open, live_update.as_millis() as i32)?;
                if ready.stdin {
                    let mut input = [0; 4096];
                    let count = match read_input(&mut input) {
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        result => result?,
                    };
                    if count == 0 {
                        input_open = false;
                        if drain.is_none() && self.live_input.is_none() {
                            let _ = pty.input(&[4]);
                        }
                    } else if self.forward(
                        pty,
                        events,
                        &input[..count],
                        &mut prefix,
                        drain.is_none(),
                    )? {
                        return Ok(drain.map(|drain| drain.status));
                    }
                }
                if let Some(drain) = &drain {
                    if drain.limit_reached(Instant::now()) {
                        self.relay_queued_output(pty, &mut buffer)?;
                        return Ok(Some(drain.status));
                    }
                }
                if ready.terminal && (!ready.stdin || pty.readiness(false, 0)?.terminal) {
                    let count = pty.output(&mut buffer)?;
                    if count == 0 {
                        terminal_open = false;
                        self.live_input.take();
                    } else {
                        received_output = true;
                        self.relay_output(&buffer[..count])?;
                    }
                }
                if let Some(live_input) = &mut self.live_input {
                    live_input.relay(pty)?;
                    if let Some(error) = live_input.failure() {
                        self.output
                            .notice(&format!("Shared terminal input stopped ({error})"));
                        self.live_input.take();
                    }
                }
            } else if drain.is_none() {
                std::thread::sleep(Duration::from_millis(20));
            }
            if let Some(drain) = &mut drain {
                // Finish at EOF or after a quiet period. Time spent relaying
                // readable bytes must not count as an idle terminal.
                if let Some(status) = drain.finished(Instant::now(), terminal_open, received_output)
                {
                    return Ok(Some(status));
                }
            }
            if last_tick.elapsed() >= WINDOW_CHECK {
                last_tick = Instant::now();
                self.tick(pty, terminal_open)?;
            }
            if last_live_update.elapsed() >= live_update {
                last_live_update = Instant::now();
                self.tick_live();
            }
        }
    }

    fn relay_queued_output(&mut self, pty: &mut Pty, buffer: &mut [u8]) -> Result<()> {
        // Freeze the read budget so a descendant cannot extend capture by
        // writing new bytes while we relay the bytes already in the terminal.
        let mut remaining = pty.queued_output()?;
        while remaining != 0 {
            let capacity = remaining.min(buffer.len());
            let count = match pty.output(&mut buffer[..capacity]) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                Err(error) => return Err(error.into()),
            };
            self.relay_output(&buffer[..count])?;
            remaining -= count;
        }
        Ok(())
    }

    fn relay_output(&mut self, bytes: &[u8]) -> Result<()> {
        self.display(bytes)?;
        if self.mode == Mode::Recording {
            let text = self.decoder.push(bytes);
            if !text.is_empty() {
                self.emit("o", text)?;
            }
        }
        Ok(())
    }

    fn tick(&mut self, pty: &Pty, terminal_open: bool) -> Result<()> {
        if self.mode == Mode::Recording {
            if let Some(watcher) = &mut self.watcher {
                for marker in watcher.poll() {
                    self.emit("m", marker)?;
                }
            }
        }
        let size = Size::current();
        if self.size != size && terminal_open {
            pty.resize(size)?;
            self.size = size;
            if self.mode == Mode::Recording {
                self.write_size()?;
            }
        }
        Ok(())
    }

    fn tick_live(&mut self) {
        let at = self.elapsed();
        if let Some(live) = &mut self.broadcast {
            match live.tick(at) {
                Ok(Some(error)) => {
                    self.live_input.take();
                    self.output
                        .notice(&format!("Live delivery interrupted ({error})"));
                }
                Ok(None) => {}
                Err(error) => self.disable_live(error.to_string()),
            }
        }
    }

    fn write_size(&mut self) -> Result<()> {
        self.emit("r", format!("{}x{}", self.size.cols, self.size.rows))
    }

    fn forward(
        &mut self,
        pty: &mut Pty,
        events: &ShellEvents,
        bytes: &[u8],
        prefix: &mut bool,
        forward_to_shell: bool,
    ) -> Result<bool> {
        let mut pending = Vec::new();
        for &byte in bytes {
            let command = match input_key(byte, prefix, forward_to_shell) {
                Some(InputKey::Shell(byte)) => {
                    pending.push(byte);
                    continue;
                }
                Some(InputKey::Recorder(command)) => command,
                None => continue,
            };
            if !pending.is_empty() {
                pty.input(&pending)?;
                pending.clear();
            }
            match command {
                b'q' => return Ok(true),
                b'p' => self.toggle(pty, events, Mode::Paused)?,
                b'v' => self.toggle(pty, events, Mode::Private)?,
                b'm' if self.mode == Mode::Recording => {
                    self.emit("m", "Operator mark")?;
                    self.output.notice("Added a mark to the recording.");
                }
                b'm' => self.output.notice("Resume capture before adding a mark."),
                b's' => self.status(),
                _ => self.output.notice(
                    "After Ctrl+] use s, p, v, m or q. Press Ctrl+] twice to send it to the shell.",
                ),
            }
        }
        if !pending.is_empty() {
            pty.input(&pending)?;
        }
        Ok(false)
    }

    fn toggle(&mut self, pty: &mut Pty, events: &ShellEvents, target: Mode) -> Result<()> {
        let previous = self.mode;
        if previous == target {
            let mut discarded = [0; 8192];
            // Drain output already waiting in the PTY before opening the capture gap.
            // If output keeps arriving, leave capture paused until the operator retries.
            for _ in 0..64 {
                if !pty.readiness(false, 0)?.terminal {
                    if pty.pending_input() {
                        self.output.notice("Capture remains paused while the terminal is still receiving private input.");
                        return Ok(());
                    }
                    events.drain()?;
                    events.hint_visibility(true)?;
                    if let Some(watcher) = &mut self.watcher {
                        watcher.gap();
                    }
                    self.mode = Mode::Recording;
                    if let Some(live_input) = &mut self.live_input {
                        live_input.gap_transition();
                    }
                    self.emit(
                        "m",
                        match previous {
                            Mode::Paused => "Capture resumed",
                            Mode::Private => "Private interval ended",
                            Mode::Recording => unreachable!(),
                        },
                    )?;
                    self.write_size()?;
                    self.status();
                    return Ok(());
                }
                let count = pty.output(&mut discarded)?;
                if count == 0 {
                    return Ok(());
                }
                self.display(&discarded[..count])?;
            }
            self.output.notice("Capture remains paused while the terminal is still writing. Try again after it settles.");
            return Ok(());
        }
        if previous != Mode::Recording {
            self.output
                .notice("End the current capture gap before opening another one.");
            return Ok(());
        }
        events.hint_visibility(false)?;
        if let Some(watcher) = &mut self.watcher {
            watcher.gap();
        }
        self.decoder = Utf8::default();
        self.mode = target;
        if let Some(live) = &mut self.broadcast {
            live.screen_gap();
        }
        if let Some(live_input) = &mut self.live_input {
            live_input.gap_transition();
        }
        self.emit(
            "m",
            if target == Mode::Paused {
                PAUSE_START
            } else {
                PRIVATE_START
            },
        )?;
        self.status();
        Ok(())
    }

    fn status(&self) {
        self.output.notice(&format!(
            "{} | {:.1}s | {} cast events | {}",
            self.mode.name(),
            self.elapsed(),
            self.frame_count,
            self.path.display(),
        ));
    }

    fn display(&self, bytes: &[u8]) -> Result<()> {
        if self.output.json {
            let mut terminal = io::stderr().lock();
            terminal.write_all(bytes)?;
            terminal.flush()?;
        } else {
            let mut terminal = io::stdout().lock();
            terminal.write_all(bytes)?;
            terminal.flush()?;
        }
        Ok(())
    }

    fn finish(mut self, status: Option<i32>) -> Result<()> {
        self.live_input.take();
        if self.mode == Mode::Recording {
            if let Some(watcher) = self.watcher.take() {
                match watcher.finish() {
                    Ok(markers) => {
                        for marker in markers {
                            self.emit("m", marker)?;
                        }
                    }
                    Err(error) => self
                        .output
                        .notice(&format!("Could not finish watching files ({error})")),
                }
            }
            let tail = self.decoder.finish();
            if !tail.is_empty() {
                self.emit("o", tail)?;
            }
        } else {
            self.emit(
                "m",
                format!(
                    "Recording ended while {}",
                    self.mode.name().to_ascii_lowercase()
                ),
            )?;
        }
        if let Some(code) = status {
            self.emit("m", format!("Recording shell exit status {code}"))?;
        }
        if let Some(file) = &self.file {
            file.sync_all()
                .map_err(|error| format!("Cannot synchronize {} ({error})", self.path.display()))?;
        }

        if let Some(live) = self.broadcast.take() {
            if let Err(error) = live.finish(self.elapsed()) {
                self.live_error = Some(error.to_string());
            }
        }
        self.output.event(
            json!({
                "type": "recording",
                "path": self.file.as_ref().map(|_|self.path),
                "frames": self.frame_count,
                "childStatus": status,
                "liveError": &self.live_error,
            }),
            &if self.file.is_none() && self.live_error.is_some() {
                "Account recording incomplete".to_owned()
            } else {
                format!(
                    "Saved {} ({} cast events)",
                    self.path.display(),
                    self.frame_count
                )
            },
        )?;
        if let Some(error) = self.live_error {
            return Err(error.into());
        }
        Ok(())
    }
}

#[derive(Default)]
struct Utf8(Vec<u8>);

impl Utf8 {
    fn push(&mut self, bytes: &[u8]) -> String {
        self.0.extend_from_slice(bytes);
        let mut decoded = String::new();
        let mut consumed = 0;
        while consumed < self.0.len() {
            let rest = &self.0[consumed..];
            match std::str::from_utf8(rest) {
                Ok(valid) => {
                    decoded.push_str(valid);
                    consumed = self.0.len();
                }
                Err(error) => {
                    let valid = error.valid_up_to();
                    decoded.push_str(&String::from_utf8_lossy(&rest[..valid]));
                    consumed += valid;
                    if let Some(invalid) = error.error_len() {
                        decoded.push('\u{fffd}');
                        consumed += invalid;
                    } else {
                        break;
                    }
                }
            }
        }
        self.0.drain(..consumed);
        decoded
    }

    fn finish(&mut self) -> String {
        String::from_utf8_lossy(&std::mem::take(&mut self.0)).into_owned()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decoder_keeps_a_utf8_character_split_by_reads() {
        let mut utf8 = Utf8::default();
        assert_eq!(utf8.push(&[b'a', 0xe2, 0x82]), "a");
        assert_eq!(utf8.push(&[0xac, b'b']), "€b");
        assert_eq!(utf8.finish(), "");
    }

    #[test]
    fn shell_marks_cannot_claim_the_file_watcher_prefix() {
        assert!(shell_mark(r#"Edit file {"path":"config","diff":"+sensitive"}"#).is_none());
        assert!(shell_mark(" \x1b[31mEdit file fake patch").is_none());
        assert_eq!(shell_mark("File config").as_deref(), Some("File config"));
        assert_eq!(
            shell_mark("Checkpoint before the edit").as_deref(),
            Some("Checkpoint before the edit")
        );
    }

    #[test]
    fn exited_command_finishes_after_idle_even_if_the_terminal_remains_open() {
        let exited = Instant::now();
        let status = ExitStatus::from_raw(23 << 8);
        let mut drain = ExitDrain::new(status, exited);
        assert_eq!(drain.finished(exited, true, false), None);
        assert_eq!(
            drain.finished(exited + EXIT_DRAIN_IDLE, true, false),
            Some(status)
        );
    }

    #[test]
    fn slow_delivery_restarts_the_idle_period_before_the_fixed_limit() {
        let exited = Instant::now();
        let status = ExitStatus::from_raw(0);
        let mut drain = ExitDrain::new(status, exited);
        let first = exited + Duration::from_millis(450);
        let final_chunk = first + Duration::from_millis(450);
        assert!(!drain.limit_reached(first));
        assert_eq!(drain.finished(first, true, true), None);
        assert_eq!(drain.finished(final_chunk, true, true), None);
        assert_eq!(
            drain.finished(final_chunk + EXIT_DRAIN_IDLE, true, false),
            Some(status)
        );

        let mut drain = ExitDrain::new(status, exited);
        assert_eq!(drain.finished(exited, false, false), Some(status));
    }

    #[test]
    fn background_output_every_100_ms_cannot_extend_the_fixed_exit_limit() {
        let exited = Instant::now();
        let status = ExitStatus::from_raw(23 << 8);
        let mut drain = ExitDrain::new(status, exited);
        for milliseconds in (100..2_000).step_by(100) {
            let now = exited + Duration::from_millis(milliseconds);
            assert!(!drain.limit_reached(now));
            assert_eq!(drain.finished(now, true, true), None);
        }
        let deadline = exited + Duration::from_secs(2);
        assert_eq!(drain.finished(deadline, true, true), None);
        assert!(drain.limit_reached(deadline));
        assert_eq!(drain.status.code(), Some(23));
    }

    #[test]
    fn stop_shortcut_is_recognized_when_shell_input_is_disabled_during_drain() {
        let mut prefix = false;
        assert_eq!(input_key(b'q', &mut prefix, false), None);
        assert_eq!(input_key(PREFIX, &mut prefix, false), None);
        assert_eq!(
            input_key(b'q', &mut prefix, false),
            Some(InputKey::Recorder(b'q'))
        );
        assert!(!prefix);
        assert_eq!(input_key(PREFIX, &mut prefix, false), None);
        assert_eq!(input_key(PREFIX, &mut prefix, false), None);

        assert_eq!(input_key(PREFIX, &mut prefix, true), None);
        assert_eq!(
            input_key(PREFIX, &mut prefix, true),
            Some(InputKey::Shell(PREFIX))
        );
    }
}

use std::env;
use std::fs::{self, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::net::IpAddr;
use std::os::fd::AsRawFd;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use nix::libc;
use serde::{Deserialize, Serialize};
use serde_json::json;
use ureq::http::Uri;

use crate::api::{encode, server_address, Api, SearchResponse};
use crate::args::HintCommand;
use crate::redact::plain_text;
use crate::state::{config_dir, epoch_ms, State};
use crate::{Output, Result};

const RATE_LIMIT_MS: u64 = 30_000;
const REPEAT_WINDOW_MS: u64 = 300_000;
const MAX_COMMAND: usize = 1024;

#[derive(Deserialize, Serialize)]
#[serde(default)]
pub struct Settings {
    automatic_disabled: bool,
    repeat_only: bool,
    snooze_until_ms: u64,
    muted_folders: Vec<PathBuf>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            automatic_disabled: false,
            repeat_only: true,
            snooze_until_ms: 0,
            muted_folders: Vec::new(),
        }
    }
}

impl Settings {
    fn permitted(&self, cwd: &Path, now: u64) -> bool {
        now >= self.snooze_until_ms
            && !self
                .muted_folders
                .iter()
                .any(|folder| cwd.starts_with(folder))
    }
}

pub fn settings(command: HintCommand, output: Output) -> Result<()> {
    let mut state = State::load()?;
    let settings = &mut state.hints;
    let save = !matches!(&command, HintCommand::Status);
    match command {
        HintCommand::Automatic { state } => settings.automatic_disabled = !bool::from(state),
        HintCommand::Repeat { state } => settings.repeat_only = state.into(),
        HintCommand::MuteFolder { path } => {
            let folder = fs::canonicalize(path.unwrap_or_else(|| ".".into()))?;
            if !folder.is_dir() {
                return Err("Choose a directory to mute".into());
            }
            if !settings.muted_folders.contains(&folder) {
                settings.muted_folders.push(folder);
            }
        }
        HintCommand::UnmuteFolder { path } => {
            let folder = path.unwrap_or_else(|| ".".into());
            let folder = fs::canonicalize(&folder)
                .or_else(|_| env::current_dir().map(|cwd| cwd.join(folder)))?;
            settings.muted_folders.retain(|entry| entry != &folder);
        }
        HintCommand::Snooze { minutes } => {
            if !(1..=1440).contains(&minutes) {
                return Err("Choose a snooze between 1 and 1440 minutes".into());
            }
            settings.snooze_until_ms = epoch_ms() as u64 + minutes * 60_000;
        }
        HintCommand::Wake => settings.snooze_until_ms = 0,
        HintCommand::Status => {}
    }
    if save {
        state.save()?;
    }
    let settings = &state.hints;
    let folders = settings
        .muted_folders
        .iter()
        .map(|path| path.display().to_string())
        .collect::<Vec<_>>();
    let remaining_minutes = settings
        .snooze_until_ms
        .saturating_sub(epoch_ms() as u64)
        .div_ceil(60_000);
    output.event(
        json!({ "type": "hintSettings", "quiet": state.quiet, "muted": state.muted, "settings": settings }),
        &format!(
            "Automatic hints {} | repeat only {} | muted {} | quiet {} | snooze {} min\nMuted folders {}",
            if settings.automatic_disabled { "off" } else { "allowed in opted-in shells" },
            settings.repeat_only,
            state.muted,
            state.quiet,
            remaining_minutes,
            if folders.is_empty() { "none".to_owned() } else { folders.join(", ") },
        ),
    )
}

fn ticket_now() -> Option<String> {
    if env::var_os("AUTODOCS_HINT_PRIVATE").is_some() {
        return None;
    }
    if env::var_os("AUTODOCS_CONTEXT_SOCKET").is_none() {
        return Some("outside".to_owned());
    }
    let path = env::var_os("AUTODOCS_HINT_STATE")?;
    let ticket = fs::read_to_string(path).ok()?;
    let ticket = ticket.strip_suffix('\n')?;
    let generation = ticket.strip_prefix("public:")?;
    generation.parse::<u64>().ok()?;
    Some(ticket.to_owned())
}

pub fn permitted(state: &State) -> bool {
    ticket_now().is_some()
        && !state.muted
        && env::current_dir()
            .and_then(fs::canonicalize)
            .is_ok_and(|cwd| state.hints.permitted(&cwd, epoch_ms() as u64))
}

pub fn automatic(server: &str, status: i32, ticket: &str) -> Result<()> {
    if status <= 0 || ticket_now().as_deref() != Some(ticket) {
        return Ok(());
    }
    let base = server_address(server)?;
    if !loopback(&base) {
        return Ok(());
    }
    let mut command = String::new();
    io::stdin()
        .take((MAX_COMMAND + 1) as u64)
        .read_to_string(&mut command)?;
    let Some(signature) = safe_signature(&command) else {
        return Ok(());
    };
    let cwd = fs::canonicalize(env::current_dir()?)?;
    let state = State::load()?;
    if state.hints.automatic_disabled || !permitted(&state) {
        return Ok(());
    }
    let api = Api::direct(&base, state.token_for(&base)?, 2)?;
    if !rate_permits(&cwd, &signature, state.hints.repeat_only || state.quiet)? {
        return Ok(());
    }
    let still_allowed = || {
        ticket_now().as_deref() == Some(ticket)
            && State::load().is_ok_and(|state| !state.hints.automatic_disabled && permitted(&state))
    };
    if !still_allowed() {
        return Ok(());
    }
    let response: SearchResponse = api.get_limited(
        &format!("/search?mode=hint&q={}", encode(&signature)),
        256 * 1024,
    )?;
    if still_allowed() {
        if let Some(line) = hint_line(&base, &response) {
            let mut stdout = io::stdout().lock();
            writeln!(stdout, "{line}")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

fn loopback(base: &str) -> bool {
    base.parse::<Uri>()
        .ok()
        .and_then(|uri| {
            uri.host()
                .and_then(|host| host.trim_matches(['[', ']']).parse::<IpAddr>().ok())
        })
        .is_some_and(|ip| ip.is_loopback())
}

fn safe_signature(command: &str) -> Option<String> {
    if command.is_empty()
        || command.len() > MAX_COMMAND
        || command.starts_with([' ', '\t'])
        || !command
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_. \t".contains(&byte))
    {
        return None;
    }

    let mut words = command.split_ascii_whitespace();
    let first = words.next()?;
    let (prefix, program) = if matches!(first, "sudo" | "doas") {
        (
            if first == "sudo" { "sudo " } else { "doas " },
            words.next()?,
        )
    } else {
        ("", first)
    };
    let safe_args: &[&str] = match program {
        "nginx" => &["-t"],
        "git" => &[
            "status", "diff", "log", "commit", "push", "pull", "checkout", "merge", "rebase",
            "fetch",
        ],
        "cargo" | "bun" | "npm" | "pnpm" | "yarn" => {
            &["build", "check", "test", "run", "install", "lint", "clippy"]
        }
        "docker" => &["build", "compose", "run", "logs", "ps"],
        "kubectl" => &["apply", "get", "describe", "logs"],
        "systemctl" => &["start", "stop", "restart", "status", "enable"],
        "cmake" | "make" | "pytest" | "python" | "python3" | "node" | "rustc" | "gcc" | "clang"
        | "curl" | "ssh" | "journalctl" => &[],
        _ => return None,
    };
    // Only the program and a recognized public subcommand or flag can leave the shell.
    let mut signature = format!("{prefix}{program}");
    if let Some(word) = words.next().filter(|word| safe_args.contains(word)) {
        signature.push(' ');
        signature.push_str(word);
    }
    Some(signature)
}

fn hint_line(base: &str, response: &SearchResponse) -> Option<String> {
    let hit = response.hits.first()?;
    let uri: Uri = base.parse().ok()?;
    let origin = format!("{}://{}", uri.scheme_str()?, uri.authority()?.as_str());
    let link = if hit.url.starts_with('/') && !hit.url.starts_with("//") {
        format!("{origin}{}", hit.url)
    } else if hit
        .url
        .strip_prefix(origin.as_str())
        .is_some_and(|path| path.starts_with('/'))
    {
        hit.url.clone()
    } else {
        return None;
    };
    if link
        .chars()
        .any(|ch| ch.is_whitespace() || ch.is_control() || ch == '\\')
    {
        return None;
    }
    let reviewed = hit
        .text
        .lines()
        .find_map(|line| line.trim().strip_prefix("Reviewed note: "));
    let repeated = hit
        .text
        .lines()
        .find_map(|line| line.trim().strip_prefix("Repeated at "));
    let headline = if let Some(reviewed) = reviewed.filter(|text| !text.trim().is_empty()) {
        format!("Review the recorded fix: {reviewed}")
    } else if let Some(repeated) = repeated {
        let at = repeated.split_once(". ").map_or(repeated, |(time, _)| time);
        format!("Review the repeated check at {}.", at.trim_end_matches('.'))
    } else if response.answer.trim_start().starts_with('[') {
        "Review the matching repair.".to_owned()
    } else {
        response
            .answer
            .lines()
            .find(|line| !line.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| "Review the matching repair.".to_owned())
    };
    let headline = plain_text(&headline)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    let available = 140_usize.checked_sub(link.chars().count() + "AutoDocs:  ".len())?;
    if available < 12 || headline.is_empty() {
        return None;
    }
    let mut action: String = headline.chars().take(available).collect();
    if headline.chars().count() > available {
        if let Some(offset) = action.rfind(' ').filter(|offset| *offset > 9) {
            action.truncate(offset);
        } else {
            action.pop();
        }
        action.push('…');
    }
    Some(format!("AutoDocs: {action} {link}"))
}

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
struct Rate {
    last_request_ms: Option<u64>,
    last_failure: Option<Failure>,
}

#[derive(Deserialize, Serialize)]
struct Failure {
    cwd: PathBuf,
    signature: String,
    timestamp_ms: u64,
}

impl Rate {
    fn record(&mut self, now: u64, cwd: &Path, signature: &str, repeat_only: bool) -> bool {
        let repeated = self.last_failure.as_ref().is_some_and(|failure| {
            failure.cwd == cwd
                && failure.signature == signature
                && now.saturating_sub(failure.timestamp_ms) <= REPEAT_WINDOW_MS
        });
        self.last_failure = Some(Failure {
            cwd: cwd.to_owned(),
            signature: signature.to_owned(),
            timestamp_ms: now,
        });
        if (repeat_only && !repeated)
            || self
                .last_request_ms
                .is_some_and(|prior| now.saturating_sub(prior) < RATE_LIMIT_MS)
        {
            return false;
        }
        self.last_request_ms = Some(now);
        true
    }
}

fn rate_permits(cwd: &Path, signature: &str, repeat_only: bool) -> Result<bool> {
    let directory = config_dir()?;
    fs::create_dir_all(&directory)?;
    let mut file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(directory.join("hint-rate.json"))?;
    if !file.metadata()?.is_file() {
        return Ok(false);
    }
    // A competing background worker can skip this request rather than wait.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Ok(false);
    }
    let mut data = Vec::new();
    (&mut file).take(16 * 1024).read_to_end(&mut data)?;
    let mut rate: Rate = serde_json::from_slice(&data).unwrap_or_default();
    let permitted = rate.record(epoch_ms() as u64, cwd, signature, repeat_only);
    file.seek(SeekFrom::Start(0))?;
    file.set_len(0)?;
    serde_json::to_writer(&mut file, &rate)?;
    file.sync_data()?;
    Ok(permitted)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn signatures_exclude_leading_space_private_commands_and_arbitrary_arguments() {
        assert_eq!(
            safe_signature("sudo nginx -t").as_deref(),
            Some("sudo nginx -t")
        );
        assert_eq!(
            safe_signature("git push private-handle").as_deref(),
            Some("git push")
        );
        assert_eq!(safe_signature(" sudo nginx -t"), None);
        assert_eq!(
            safe_signature("curl https://user:password@example.org"),
            None
        );
        assert_eq!(safe_signature("nginx -t; echo SECRET"), None);
    }

    #[test]
    fn repeat_rate_limit_and_descendant_mutes_are_scoped() {
        let folder = Path::new("/work/app");
        let settings = Settings {
            muted_folders: vec![folder.into()],
            ..Settings::default()
        };
        assert!(!settings.permitted(&folder.join("sub"), 1));
        assert!(settings.permitted(Path::new("/work/application"), 1));
        let mut rate = Rate::default();
        assert!(!rate.record(1, folder, "sudo nginx -t", true));
        assert!(rate.record(2, folder, "sudo nginx -t", true));
        assert!(!rate.record(3, folder, "sudo nginx -t", true));
    }

    #[test]
    fn automatic_requests_accept_only_literal_loopback_addresses() {
        assert!(loopback("http://127.0.0.1:4178"));
        assert!(loopback("http://[::1]:4178"));
        assert!(!loopback("https://localhost.example.org"));
        assert!(!loopback("https://127.0.0.1.example.org"));
    }

    #[test]
    fn automatic_hint_is_one_bounded_line_with_a_same_service_link() {
        let mut response = SearchResponse {
            answer: "Check the terminator in the last listen directive before retrying nginx -t. "
                .repeat(3),
            hits: vec![crate::api::Hit {
                session_id: "room-id".into(),
                title: "Check nginx".into(),
                at: 4.0,
                text: "A reviewed check".into(),
                url: "/sessions/room-id?at=4".into(),
            }],
        };
        let line = hint_line("http://127.0.0.1:4178", &response).unwrap();
        assert!(line.chars().count() <= 140);
        assert!(line.ends_with("http://127.0.0.1:4178/sessions/room-id?at=4"));
        response.answer = "[1] Check nginx · 00:04\nsudo nginx -t".into();
        response.hits[0].text = "sudo nginx -t\nReviewed note: Add the semicolon to the listen directive.\nRepeated at 00:12.".into();
        let line = hint_line("http://127.0.0.1:4178", &response).unwrap();
        assert!(line.starts_with("AutoDocs: Review the recorded fix: Add the semicolon"));
        response.hits[0].url = "https://example.org/hint".into();
        assert!(hint_line("http://127.0.0.1:4178", &response).is_none());
    }
}

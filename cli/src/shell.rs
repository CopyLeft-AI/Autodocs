use std::cell::Cell;
use std::env;
use std::fs::{self, DirBuilder};
use std::io;
use std::os::unix::fs::DirBuilderExt;
use std::os::unix::net::UnixDatagram;
use std::path::PathBuf;
use std::process::Command;

use serde::{Deserialize, Serialize};

use crate::args::Shell;
use crate::state::epoch_ms;
use crate::Result;

const CONTROL: &str = "AUTODOCS_CONTEXT_SOCKET";
const MAX_MESSAGE: usize = 4096;

const COMMON_HOOK: &str = r#"
autodocs_hint() { command autodocs hint "$*"; }
autodocs_mark() { command autodocs mark "$*"; }
autodocs_file() { command autodocs context --file "$1"; }
"#;

const HINT_STAMP: &str = r#"
_autodocs_hint_ticket() {
    local ticket
    [[ -z "${AUTODOCS_HINT_PRIVATE+x}" ]] || return 1
    if [[ -z "${AUTODOCS_CONTEXT_SOCKET:-}" ]]; then
        printf '%s\n' outside
        return
    fi
    [[ -n "${AUTODOCS_HINT_STATE:-}" ]] || return 1
    IFS= read -r ticket 2>/dev/null < "$AUTODOCS_HINT_STATE" || return 1
    [[ "$ticket" == public:* ]] && printf '%s\n' "$ticket"
}
"#;

const BASH_HINT: &str = r#"
case ":${HISTCONTROL:-}:" in
    *:ignorespace:*|*:ignoreboth:*) ;;
    *) HISTCONTROL="${HISTCONTROL:+$HISTCONTROL:}ignorespace" ;;
esac
_autodocs_hint_after_prompt() {
    local previous="$1" entry ticket raw
    entry="$(HISTTIMEFORMAT= builtin history 1)"
    ticket="$(_autodocs_hint_ticket)" || ticket=
    if [[ "$previous" != 0 && -n "$ticket" && "$ticket" == "${_autodocs_previous_ticket:-}" &&
          -n "${_autodocs_previous_history+x}" && "$entry" != "$_autodocs_previous_history" &&
          "$entry" =~ ^[[:blank:]]*[0-9]+[[:blank:]][[:blank:]](.*)$ ]]; then
        raw="${BASH_REMATCH[1]}"
        if [[ -n "$raw" && "$raw" != [[:space:]]* ]]; then
            ( { printf '%s' "$raw" | command autodocs auto-hint --status "$previous" --ticket "$ticket"; } 2>/dev/null & )
        fi
    fi
    return 0
}
_autodocs_hint_save_baseline() {
    local previous=$?
    _autodocs_previous_history="$(HISTTIMEFORMAT= builtin history 1)"
    _autodocs_previous_ticket="$(_autodocs_hint_ticket)" || _autodocs_previous_ticket=
    return "$previous"
}
"#;

const ZSH_HINT: &str = r#"
_autodocs_hint_before_command() {
    _autodocs_previous_ticket="$(_autodocs_hint_ticket)" || _autodocs_previous_ticket=
    _autodocs_previous_command=
    if [[ -n "$_autodocs_previous_ticket" ]]; then
        _autodocs_previous_command="$1"
    fi
    return 0
}
_autodocs_hint_after_prompt() {
    local previous="$1" raw="${_autodocs_previous_command:-}" ticket
    ticket="$(_autodocs_hint_ticket)" || ticket=
    if [[ "$previous" != 0 && -n "$ticket" && "$ticket" == "${_autodocs_previous_ticket:-}" &&
          -n "$raw" && "$raw" != [[:space:]]* ]]; then
        { printf '%s' "$raw" | command autodocs auto-hint --status "$previous" --ticket "$ticket"; } 2>/dev/null &!
    fi
    unset _autodocs_previous_command _autodocs_previous_ticket
    return 0
}
autoload -Uz add-zsh-hook
add-zsh-hook preexec _autodocs_hint_before_command
"#;

pub fn hook(shell: Shell, auto_hints: bool) -> String {
    let code = match shell {
        Shell::Bash => {
            r#"
_autodocs_context_prompt() {
    local previous=$?
    if [ "${AUTODOCS_CONTEXT_METADATA:-}" = 1 ]; then
        command autodocs context --status "$previous" --cwd "$PWD" >/dev/null 2>&1
    fi
    if declare -F _autodocs_hint_after_prompt >/dev/null; then
        _autodocs_hint_after_prompt "$previous"
    fi
    return "$previous"
}
if [ "${_AUTODOCS_PROMPT_INSTALLED:-}" != 1 ]; then
    _AUTODOCS_PROMPT_INSTALLED=1
    if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then
        PROMPT_COMMAND=(_autodocs_context_prompt "${PROMPT_COMMAND[@]}")
    else
        PROMPT_COMMAND="_autodocs_context_prompt${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
    fi
fi
if declare -F _autodocs_hint_save_baseline >/dev/null && [ "${_AUTODOCS_HINT_BASELINE_INSTALLED:-}" != 1 ]; then
    _AUTODOCS_HINT_BASELINE_INSTALLED=1
    if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a"* ]]; then
        PROMPT_COMMAND+=(_autodocs_hint_save_baseline)
    else
        PROMPT_COMMAND="${PROMPT_COMMAND}"$'\n''_autodocs_hint_save_baseline'
    fi
fi
"#
        }
        Shell::Zsh => {
            r#"
_autodocs_context_prompt() {
    local previous=$?
    if [ "${AUTODOCS_CONTEXT_METADATA:-}" = 1 ]; then
        command autodocs context --status "$previous" --cwd "$PWD" >/dev/null 2>&1
    fi
    if (( $+functions[_autodocs_hint_after_prompt] )); then
        _autodocs_hint_after_prompt "$previous"
    fi
    return 0
}
autoload -Uz add-zsh-hook
add-zsh-hook precmd _autodocs_context_prompt
"#
        }
    };
    let automatic = match shell {
        Shell::Bash => BASH_HINT,
        Shell::Zsh => ZSH_HINT,
    };
    if auto_hints {
        format!("{COMMON_HOOK}{HINT_STAMP}{automatic}{code}")
    } else {
        format!("{COMMON_HOOK}{code}")
    }
}

#[derive(Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Event {
    Mark {
        text: String,
    },
    Context {
        status: Option<i32>,
        cwd: Option<PathBuf>,
        file: Option<PathBuf>,
    },
}

impl Event {
    fn line(self, metadata: bool) -> Option<String> {
        match self {
            Self::Mark { text } => Some(text),
            Self::Context { status, cwd, file } if metadata => {
                let mut fields = Vec::new();
                if let Some(status) = status {
                    fields.push(format!("Exit status {status}"));
                }
                if let Some(cwd) = cwd {
                    fields.push(format!("Directory {}", cwd.display()));
                }
                if let Some(file) = file {
                    fields.push(format!("File {}", file.display()));
                }
                let line = fields.join(" | ");
                (!line.is_empty()).then_some(line)
            }
            Self::Context { .. } => None,
        }
    }
}

struct SocketPath(PathBuf);

impl Drop for SocketPath {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("events"));
        let _ = fs::remove_file(self.0.join("hint-state"));
        let _ = fs::remove_dir(&self.0);
    }
}

pub struct ShellEvents {
    socket: UnixDatagram,
    directory: SocketPath,
    metadata: bool,
    hint_generation: Cell<u64>,
}

impl ShellEvents {
    pub fn bind(metadata: bool) -> Result<Self> {
        let path = env::temp_dir().join(format!("autodocs-{}-{}", std::process::id(), epoch_ms()));
        DirBuilder::new().mode(0o700).create(&path)?;
        let directory = SocketPath(path);
        let socket = UnixDatagram::bind(directory.0.join("events"))?;
        socket.set_nonblocking(true)?;
        let events = Self {
            socket,
            directory,
            metadata,
            hint_generation: Cell::new(0),
        };
        events.hint_visibility(true)?;
        Ok(events)
    }

    pub fn configure(&self, child: &mut Command) {
        child.env(CONTROL, self.directory.0.join("events"));
        child.env("AUTODOCS_HINT_STATE", self.directory.0.join("hint-state"));
        if self.metadata {
            child.env("AUTODOCS_CONTEXT_METADATA", "1");
        } else {
            child.env_remove("AUTODOCS_CONTEXT_METADATA");
        }
    }

    pub fn hint_visibility(&self, public: bool) -> Result<()> {
        let next = self
            .hint_generation
            .get()
            .checked_add(1)
            .ok_or("Hint privacy generation exhausted")?;
        self.hint_generation.set(next);
        let mode = if public { "public" } else { "blocked" };
        fs::write(
            self.directory.0.join("hint-state"),
            format!("{mode}:{next}\n"),
        )?;
        Ok(())
    }

    pub fn drain(&self) -> Result<Vec<String>> {
        let mut lines = Vec::new();
        let mut buffer = [0; MAX_MESSAGE + 1];
        for _ in 0..32 {
            let n = match self.socket.recv(&mut buffer) {
                Ok(n) => n,
                Err(error) if error.kind() == io::ErrorKind::WouldBlock => break,
                Err(error) => return Err(error.into()),
            };
            if n > MAX_MESSAGE {
                continue;
            }
            if let Ok(event) = serde_json::from_slice::<Event>(&buffer[..n]) {
                lines.extend(event.line(self.metadata));
            }
        }
        Ok(lines)
    }
}

pub fn send(event: Event) -> Result<()> {
    let target =
        env::var_os(CONTROL).ok_or("This terminal was not started by 'autodocs record'")?;
    if matches!(&event, Event::Context { .. })
        && !env::var("AUTODOCS_CONTEXT_METADATA").is_ok_and(|value| value == "1")
    {
        return Err(
            "Start the recording with --context to add directory, status or file marks".into(),
        );
    }
    let bytes = serde_json::to_vec(&event)?;
    if bytes.len() > MAX_MESSAGE {
        return Err("A local mark must fit in 4096 bytes".into());
    }
    UnixDatagram::unbound()?.send_to(&bytes, target)?;
    Ok(())
}

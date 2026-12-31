use std::ffi::OsString;
use std::path::PathBuf;

use clap::{Args, Parser, Subcommand, ValueEnum};

#[derive(Parser)]
#[command(version, about)]
pub struct Cli {
    /// AutoDocs account server.
    #[arg(
        long,
        global = true,
        env = "AUTODOCS_SERVER",
        default_value = "http://127.0.0.1:4178"
    )]
    pub server: String,
    /// Write structured results as JSON lines.
    #[arg(long, global = true)]
    pub json: bool,
    #[command(subcommand)]
    pub command: Command,
}

#[derive(Subcommand)]
pub enum Command {
    /// Sign in and save the account token for this server.
    Login {
        email: String,
        /// Read the password from standard input.
        #[arg(long)]
        password_stdin: bool,
    },
    /// Connect a terminal using a token from Account settings. Works with single sign-on.
    Connect {
        #[arg(long)]
        token_stdin: bool,
    },
    /// Forget the stored token for this server.
    Logout,
    /// List your account's sessions.
    List,
    /// Capture an interactive terminal to a cast file, a live room, or both.
    Record(RecordArgs),
    /// Redact an asciicast v1, v2 or v3 file and upload it.
    #[command(visible_alias = "upload")]
    Import(ImportArgs),
    /// Download a recording from your account.
    Download {
        session: String,
        #[arg(short, long)]
        output: PathBuf,
        #[arg(long, value_enum, default_value = "clean")]
        mode: CastMode,
    },
    /// Export a session in the selected format.
    Export {
        session: String,
        #[arg(value_enum)]
        format: ExportFormat,
        #[arg(short, long)]
        output: Option<PathBuf>,
    },
    /// Add a note to a recording's time range.
    Annotate {
        session: String,
        #[arg(long)]
        start: f64,
        #[arg(long)]
        end: Option<f64>,
        #[arg(long)]
        kind: Option<String>,
        text: String,
    },
    /// Find results in your account's sessions.
    Search(QueryArgs),
    /// Ask a question and show its source results.
    Ask(QueryArgs),
    /// Request a hint. The suggestion is never run as a command.
    Hint(QueryArgs),
    /// Set whether hints use a single line by default.
    Quiet {
        #[arg(value_enum)]
        state: Toggle,
    },
    /// Mute or unmute account hints.
    Mute {
        #[arg(value_enum)]
        state: Toggle,
    },
    /// Configure automatic hints, folder mutes, or snooze.
    Hints {
        #[command(subcommand)]
        command: HintCommand,
    },
    /// Print optional Bash or Zsh shell functions.
    Hook {
        #[arg(value_enum)]
        shell: Shell,
        /// Install automatic hints for failed commands in this shell.
        #[arg(long)]
        auto_hints: bool,
    },
    #[command(hide = true)]
    AutoHint {
        #[arg(long)]
        status: i32,
        #[arg(long)]
        ticket: String,
    },
    /// Bridge Model Context Protocol requests from standard input to AutoDocs.
    Mcp,
    /// Add a mark from inside a recorded shell.
    Mark { text: String },
    /// Mark shell status, working directory or a changed file during capture.
    Context {
        #[arg(long)]
        status: Option<i32>,
        #[arg(long)]
        cwd: Option<PathBuf>,
        #[arg(long)]
        file: Option<PathBuf>,
    },
    /// Watch local playback without running any captured command.
    Play(PlayArgs),
    /// Play a recording and stop at each mark until you press Enter.
    Practice(PlayArgs),
    /// Preview or explicitly rehearse a reviewed Bash export in a local container.
    Rehearse {
        path: PathBuf,
        /// Local Docker image with Bash, timeout, and optional /fixtures.
        #[arg(long)]
        image: String,
        /// Require this literal text in standard output.
        #[arg(long, required_if_eq("execute", "true"))]
        expect: Option<String>,
        /// Execute inside a disposable, offline container. Default is preview only.
        #[arg(long)]
        execute: bool,
    },
    /// Check cast structure and timing, and count events by type.
    Verify { path: PathBuf },
    /// Open live room details, exchange messages, or resume a broadcast.
    Live {
        #[command(subcommand)]
        command: LiveCommand,
    },
}

#[derive(Args)]
pub struct RecordArgs {
    /// Destination cast file. An existing file is never overwritten.
    #[arg(short, long)]
    pub output: Option<PathBuf>,
    #[arg(long, default_value = "Terminal session")]
    pub title: String,
    /// Publish redacted output to a live account room.
    #[arg(long)]
    pub live: bool,
    /// Record only to AutoDocs. No cast or recovery file is written locally.
    #[arg(long, conflicts_with = "output")]
    pub account: bool,
    /// Use a file containing one additional literal secret per line.
    #[arg(long)]
    pub redact_file: Option<PathBuf>,
    /// Record redacted changes to an explicitly selected text file.
    #[arg(long, value_name = "PATH")]
    pub watch_file: Vec<PathBuf>,
    /// Enable explicit directory, file and shell status marks.
    #[arg(long)]
    pub context: bool,
    /// Run this command in the terminal instead of starting your interactive shell.
    #[arg(last = true, value_name = "COMMAND")]
    pub command: Vec<OsString>,
}

#[derive(Args)]
pub struct ImportArgs {
    pub path: PathBuf,
    #[arg(long)]
    pub title: Option<String>,
    /// Keep a copy of the transmitted redacted cast on the server.
    #[arg(long)]
    pub retain_original: bool,
    #[arg(long)]
    pub source: Option<String>,
    #[arg(long)]
    pub consent: Option<String>,
    #[arg(long)]
    pub license: Option<String>,
    #[arg(long)]
    pub redact_file: Option<PathBuf>,
    /// Write the redacted cast here instead of uploading it.
    #[arg(long)]
    pub preview: Option<PathBuf>,
}

#[derive(Args)]
pub struct QueryArgs {
    pub query: String,
    #[arg(long)]
    pub session: Option<String>,
}

#[derive(Subcommand)]
pub enum HintCommand {
    /// Enable or disable automatic hints in shells that installed the opt-in hook.
    Automatic {
        #[arg(value_enum)]
        state: Toggle,
    },
    /// Limit automatic hints to repeated failures of the same command signature.
    Repeat {
        #[arg(value_enum)]
        state: Toggle,
    },
    /// Suppress hints in this folder and its descendants.
    MuteFolder { path: Option<PathBuf> },
    /// Remove an existing folder mute.
    UnmuteFolder { path: Option<PathBuf> },
    /// Suppress hints for this many minutes.
    Snooze { minutes: u64 },
    /// Clear a hint snooze.
    Wake,
    /// Show hint preferences.
    Status,
}

#[derive(Args)]
pub struct PlayArgs {
    pub path: PathBuf,
    #[arg(long, default_value_t = 1.0)]
    pub speed: f64,
    /// Cap pauses between events to this many seconds.
    #[arg(long, default_value_t = 2.0)]
    pub idle_limit: f64,
    /// Replay terminal escape sequences. Use only with recordings you trust.
    #[arg(long)]
    pub terminal: bool,
}

#[derive(Subcommand)]
pub enum LiveCommand {
    /// Print the browser join URL and optionally open it.
    Join {
        url: String,
        #[arg(long)]
        open: bool,
    },
    /// List messages and viewer marks for a live room.
    Messages { room: String },
    /// Send a chat message to a live room.
    Chat {
        room: String,
        text: String,
        #[arg(long, default_value_t = 0.0)]
        at: f64,
    },
    /// Send a labelled mark to a live room.
    Mark {
        room: String,
        text: String,
        #[arg(long)]
        at: f64,
    },
    /// Send pending batches from the live recovery file.
    Resume { spool: PathBuf },
}

#[derive(Clone, Copy, ValueEnum)]
pub enum CastMode {
    Original,
    Annotated,
    Clean,
}

#[derive(Clone, Copy, ValueEnum)]
pub enum ExportFormat {
    Markdown,
    Bash,
    Dockerfile,
    Incident,
    Jsonl,
    Xml,
    Training,
    Session,
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Shell {
    Bash,
    Zsh,
}

#[derive(Clone, Copy, ValueEnum)]
pub enum Toggle {
    On,
    Off,
}

impl From<Toggle> for bool {
    fn from(state: Toggle) -> Self {
        matches!(state, Toggle::On)
    }
}

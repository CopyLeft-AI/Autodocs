use std::fs;
use std::path::Path;

use crate::Result;

pub(crate) const REDACTED: &str = "[redacted]";
const LINE_LIMIT: usize = 64 * 1024;

#[derive(Clone, Default)]
pub struct Redactor {
    literals: Vec<String>,
}

impl Redactor {
    pub fn load(path: Option<&Path>) -> Result<Self> {
        let Some(path) = path else {
            return Ok(Self::default());
        };
        let data = fs::read_to_string(path)?;
        if data.len() > LINE_LIMIT {
            return Err("The literal redaction file must be at most 64 KiB".into());
        }
        let mut literals: Vec<String> = data
            .lines()
            .filter(|line| !line.is_empty())
            .map(str::to_owned)
            .collect();
        literals.sort_by_key(|literal| std::cmp::Reverse(literal.len()));
        literals.dedup();
        Ok(Self { literals })
    }

    pub fn text(&self, text: &str) -> String {
        let mut filter = Lines::new(self.clone());
        let mut result = filter.push(text);
        result.push_str(&filter.finish());
        result
    }
}

pub struct Lines {
    terminal: TerminalText,
    redactor: Redactor,
    pending: String,
    oversized: bool,
    private_key: Option<String>,
}

impl Lines {
    pub fn new(redactor: Redactor) -> Self {
        Self {
            terminal: TerminalText::default(),
            redactor,
            pending: String::new(),
            oversized: false,
            private_key: None,
        }
    }

    pub fn push(&mut self, data: &str) -> String {
        let mut ready = String::new();
        for ch in data.chars() {
            let Some(ch) = self.terminal.accept(ch) else {
                continue;
            };
            if ch == '\n' {
                self.write_line(&mut ready);
                ready.push('\n');
            } else if !self.oversized {
                if self.pending.len() + ch.len_utf8() > LINE_LIMIT {
                    self.pending.clear();
                    self.oversized = true;
                } else {
                    self.pending.push(ch);
                }
            }
        }
        ready
    }

    pub fn finish(&mut self) -> String {
        let mut ready = String::new();
        self.write_line(&mut ready);
        ready
    }

    /// Share a recognizable shell prompt without flushing arbitrary partial output.
    pub fn take_prompt(&mut self) -> String {
        if self.oversized
            || self.private_key.is_some()
            || !matches!(self.terminal.0, Control::Text)
            || !self
                .pending
                .strip_suffix(' ')
                .is_some_and(|text| text.ends_with(['$', '#', '%', '>']))
            || self.redactor.text(&self.pending) != self.pending
        {
            return String::new();
        }
        std::mem::take(&mut self.pending)
    }

    pub fn discard_partial(&mut self) {
        self.pending.clear();
        self.oversized = false;
        self.terminal = TerminalText::default();
    }

    fn write_line(&mut self, output: &mut String) {
        let line = std::mem::take(&mut self.pending).replace('\r', "");
        let lower = line.to_ascii_lowercase();
        let inside_key = self.mask_key_block(&lower);

        if std::mem::take(&mut self.oversized) || inside_key || sensitive_line(&lower) {
            output.push_str(REDACTED);
            return;
        }
        let mut line = line;
        for literal in &self.redactor.literals {
            line = line.replace(literal, REDACTED);
        }
        output.push_str(&line);
    }

    fn mask_key_block(&mut self, line: &str) -> bool {
        let new_key = line
            .match_indices("-----begin ")
            .find_map(|(start, prefix)| {
                let (label, rest) = line[start + prefix.len()..].split_once("-----")?;
                (label.ends_with("private key") || label == "pgp private key block")
                    .then_some((label, rest))
            });
        if let Some(label) = &self.private_key {
            if line.contains(&format!("-----end {label}-----")) {
                self.private_key = None;
            }
            return true;
        }
        let Some((label, rest)) = new_key else {
            return false;
        };
        if !rest.contains(&format!("-----end {label}-----")) {
            self.private_key = Some(label.to_owned());
        }
        true
    }
}

fn sensitive_line(lower: &str) -> bool {
    const PREFIXES: &[&str] = &[
        "ghp_",
        "github_pat_",
        "sk-",
        "xoxb-",
        "xoxp-",
        "akia",
        "bearer ",
    ];
    const LABELS: &[&str] = &[
        "password",
        "passwd",
        "passphrase",
        "secret",
        "token",
        "authorization",
        "api_key",
        "api-key",
        "apikey",
        "credential",
    ];

    PREFIXES.iter().any(|prefix| lower.contains(prefix))
        || LABELS.iter().any(|label| {
            lower.match_indices(label).any(|(start, _)| {
                let rest =
                    lower[start + label.len()..].trim_start_matches([' ', '\t', '\r', '\'', '"']);
                rest.starts_with(['=', ':']) || (lower[..start].ends_with("--") && !rest.is_empty())
            })
        })
        || lower.split_whitespace().any(|word| {
            word.split_once("://").is_some_and(|(_, tail)| {
                tail.split('/').next().is_some_and(|authority| {
                    authority
                        .split_once('@')
                        .is_some_and(|(userinfo, _)| userinfo.contains(':'))
                })
            })
        })
}

#[derive(Default)]
pub struct TerminalText(Control);

#[derive(Clone, Copy, Default)]
enum Control {
    #[default]
    Text,
    Escape,
    Intermediate,
    Sequence,
    String,
    EndString,
}

impl TerminalText {
    pub fn filter(&mut self, text: &str) -> String {
        text.chars().filter_map(|ch| self.accept(ch)).collect()
    }

    fn accept(&mut self, ch: char) -> Option<char> {
        use Control::*;
        self.0 = match self.0 {
            Text => match ch {
                '\x1b' => Escape,
                '\u{9b}' => Sequence,
                '\u{90}' | '\u{98}' | '\u{9d}' | '\u{9e}' | '\u{9f}' => String,
                '\n' | '\t' => return Some(ch),
                '\r' => return Some(ch),
                ch if !ch.is_control() => return Some(ch),
                _ => Text,
            },
            Escape => match ch {
                '[' => Sequence,
                ']' | 'P' | 'X' | '^' | '_' => String,
                '\x20'..='\x2f' => Intermediate,
                _ => Text,
            },
            Intermediate => match ch {
                '\x20'..='\x2f' => Intermediate,
                _ => Text,
            },
            Sequence => match ch {
                '@'..='~' => Text,
                '\x1b' => Escape,
                _ => Sequence,
            },
            String => match ch {
                '\x07' | '\u{9c}' => Text,
                '\x1b' => EndString,
                _ => String,
            },
            EndString => match ch {
                '\\' | '\x07' | '\u{9c}' => Text,
                '\x1b' => EndString,
                _ => String,
            },
        };
        None
    }
}

pub fn plain_text(text: &str) -> String {
    TerminalText::default().filter(text).replace('\r', "")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn live_prompts_never_flush_unfinished_secrets_or_key_blocks() {
        let mut lines = Lines::new(Redactor::default());
        assert_eq!(lines.push("operator$ "), "");
        assert_eq!(lines.take_prompt(), "operator$ ");
        assert_eq!(lines.push("pwd\r\n"), "pwd\n");
        assert_eq!(lines.push("password=secret$ "), "");
        assert_eq!(lines.take_prompt(), "");
        assert_eq!(
            lines.push("\n-----BEGIN PRIVATE KEY-----\n"),
            "[redacted]\n[redacted]\n"
        );
        assert_eq!(lines.push("key material$ "), "");
        assert_eq!(lines.take_prompt(), "");
    }

    #[test]
    fn splits_escape_sequences_and_secrets_across_frames() {
        let mut lines = Lines::new(Redactor::default());
        assert_eq!(lines.push("pass\x1b["), "");
        assert_eq!(
            lines.push("31mword=hunter2\x1b[0m\r\nnext\n"),
            "[redacted]\nnext\n"
        );
    }

    #[test]
    fn suppresses_pem_until_end_and_then_recovers() {
        let result = Redactor::default().text(
            "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nsecret body\n-----END OPENSSH PRIVATE KEY-----\nafter",
        );
        assert_eq!(result, "before\n[redacted]\n[redacted]\n[redacted]\nafter");
    }

    #[test]
    fn suppresses_pgp_armor_and_body_across_output_frames() {
        let mut lines = Lines::new(Redactor::default());
        assert_eq!(lines.push("-----BEGIN PGP PRIVATE "), "");
        assert_eq!(
            lines.push("KEY BLOCK-----\nVersion: OpenPGP\n\nkey data\n-----END PRIVATE KEY-----\n"),
            "[redacted]\n[redacted]\n[redacted]\n[redacted]\n[redacted]\n",
        );
        assert_eq!(
            lines.push("more key data\n-----END PGP PRIVATE KEY BLOCK-----\npublic\n"),
            "[redacted]\n[redacted]\npublic\n",
        );
    }

    #[test]
    fn a_private_gap_discards_the_incomplete_line() {
        let mut lines = Lines::new(Redactor::default());
        assert_eq!(lines.push("pending output"), "");
        lines.discard_partial();
        assert_eq!(lines.push("public\n"), "public\n");
    }
}

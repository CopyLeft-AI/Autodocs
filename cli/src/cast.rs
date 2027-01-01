use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufRead, Read, Write};
use std::path::Path;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::args::PlayArgs;
use crate::redact::{plain_text, Lines, Redactor, TerminalText};
use crate::watch::{public_marker, EDIT_PREFIX};
use crate::Result;

const MAX_CAST_BYTES: u64 = 128 * 1024 * 1024;
pub const PAUSE_START: &str = "Capture paused";
pub const PRIVATE_START: &str = "Private interval started";

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Frame(pub f64, pub String, pub String);

impl Frame {
    pub fn new(time: f64, kind: &str, data: impl Into<String>) -> Self {
        Self(time, kind.to_owned(), data.into())
    }
}

pub struct Cast {
    pub version: u64,
    pub header: Value,
    pub frames: Vec<Frame>,
}

impl Cast {
    pub fn read(path: &Path) -> Result<Self> {
        let mut bytes = String::new();
        File::open(path)
            .map_err(|error| format!("Cannot open {} ({error})", path.display()))?
            .take(MAX_CAST_BYTES + 1)
            .read_to_string(&mut bytes)?;
        if bytes.len() as u64 > MAX_CAST_BYTES {
            return Err("The cast exceeds the 128 MiB local import limit".into());
        }
        Self::parse(&bytes)
    }

    fn parse(text: &str) -> Result<Self> {
        let mut lines = text.trim_start_matches('\u{feff}').lines();
        let first = lines.next().ok_or("The cast is empty")?;
        let first_object = serde_json::from_str::<Value>(first);
        let header = match first_object {
            Ok(header) => header,
            Err(_) => serde_json::from_str(text.trim_start_matches('\u{feff}'))
                .map_err(|error| format!("Invalid cast header ({error})"))?,
        };
        let version = header
            .get("version")
            .and_then(Value::as_u64)
            .ok_or("Missing cast version")?;
        let mut frames = Vec::new();
        let mut last_time = 0.0;

        match version {
            1 => {
                if lines.any(|line| !line.trim().is_empty())
                    && serde_json::from_str::<Value>(first).is_ok()
                {
                    return Err("An asciicast v1 file must contain one JSON object".into());
                }
                let stdout = header["stdout"]
                    .as_array()
                    .ok_or("Missing v1 stdout frames")?;
                for (index, item) in stdout.iter().enumerate() {
                    let (delay, data): (f64, String) = serde_json::from_value(item.clone())
                        .map_err(|error| format!("Invalid v1 frame {} ({error})", index + 1))?;
                    last_time = event_time(last_time, delay, true)?;
                    frames.push(Frame::new(last_time, "o", data));
                }
            }
            2 | 3 => {
                for (index, line) in lines.enumerate() {
                    let line = line.trim();
                    if line.is_empty() || (version == 3 && line.starts_with('#')) {
                        continue;
                    }
                    let mut frame: Frame = serde_json::from_str(line).map_err(|error| {
                        format!("Invalid cast event on line {} ({error})", index + 2)
                    })?;
                    if frame.1.is_empty() {
                        return Err(format!("Missing event type on line {}", index + 2).into());
                    }
                    if frame.1 == "r" && resize_dimensions(&frame.2).is_none() {
                        return Err(format!(
                            "Invalid terminal size on line {}. Expected COLSxROWS.",
                            index + 2
                        )
                        .into());
                    }
                    last_time = event_time(last_time, frame.0, version == 3)?;
                    frame.0 = last_time;
                    frames.push(frame);
                }
            }
            _ => return Err(format!("Unsupported asciicast version {version}").into()),
        }

        let dimensions = if version == 3 {
            (&header["term"]["cols"], &header["term"]["rows"])
        } else {
            (&header["width"], &header["height"])
        };
        for dimension in [dimensions.0, dimensions.1] {
            if !matches!(dimension.as_u64(), Some(1..=65535)) {
                return Err("The cast header must give positive terminal dimensions".into());
            }
        }

        Ok(Self {
            version,
            header,
            frames,
        })
    }

    pub fn duration(&self) -> f64 {
        let observed = self.frames.last().map_or(0.0, |frame| frame.0);
        self.header["duration"]
            .as_f64()
            .unwrap_or(observed)
            .max(observed)
    }

    pub fn summary(&self) -> Value {
        let mut types = BTreeMap::<&str, usize>::new();
        for Frame(_, kind, _) in &self.frames {
            *types.entry(kind.as_str()).or_default() += 1;
        }
        json!({
            "version": self.version,
            "duration": self.duration(),
            "frames": self.frames.len(),
            "eventTypes": types,
        })
    }

    pub fn redacted(&self, redactor: Redactor, title: &str) -> Result<String> {
        let mut filter = PublicCast::new(redactor);
        let mut frames = Vec::new();
        for frame in &self.frames {
            frames.extend(filter.frame(frame));
        }
        let last_output = self
            .frames
            .iter()
            .rev()
            .find(|frame| frame.1 == "o")
            .map_or(0.0, |frame| frame.0);
        let last_public_event = frames.last().map_or(0.0, |frame| frame.0);
        frames.extend(filter.finish(last_output.max(last_public_event)));

        let duration = self.duration();
        if duration > frames.last().map_or(0.0, |frame| frame.0) {
            // Some cast consumers derive the duration from the last event.
            frames.push(Frame::new(duration, "o", ""));
        }
        let mut header = json!({ "version": self.version, "title": title, "duration": duration });
        for field in ["timestamp", "idle_time_limit"] {
            if self.header[field].is_number() {
                header[field] = self.header[field].clone();
            }
        }

        if self.version == 3 {
            header["term"] = json!({
                "cols": self.header["term"]["cols"],
                "rows": self.header["term"]["rows"],
            });
        } else {
            header["width"] = self.header["width"].clone();
            header["height"] = self.header["height"].clone();
        }

        let mut previous = 0.0;
        if self.version == 1 {
            let stdout: Vec<_> = frames
                .into_iter()
                .map(|Frame(at, _, data)| {
                    let elapsed = at - previous;
                    previous = at;
                    (elapsed, data)
                })
                .collect();
            header["stdout"] = serde_json::to_value(stdout)?;
            return Ok(serde_json::to_string(&header)?);
        }

        let mut bytes = Vec::new();
        write_line(&mut bytes, &header)?;
        for mut frame in frames {
            if self.version == 3 {
                let now = frame.0;
                frame.0 -= previous;
                previous = now;
            }
            write_line(&mut bytes, &frame)?;
        }
        Ok(String::from_utf8(bytes)?)
    }
}

fn event_time(last: f64, time: f64, relative: bool) -> Result<f64> {
    let absolute = if relative { last + time } else { time };
    if time < 0.0 || absolute < last || !absolute.is_finite() {
        return Err("Cast event time must be finite and cannot move backwards".into());
    }
    Ok(absolute)
}

pub fn write_line(writer: &mut impl Write, value: &impl Serialize) -> Result<()> {
    serde_json::to_writer(&mut *writer, value)?;
    writer.write_all(b"\n")?;
    Ok(())
}

pub struct PublicCast {
    lines: Lines,
    redactor: Redactor,
}

impl PublicCast {
    pub fn new(redactor: Redactor) -> Self {
        Self {
            lines: Lines::new(redactor.clone()),
            redactor,
        }
    }

    pub fn frame(&mut self, Frame(at, kind, data): &Frame) -> Option<Frame> {
        let public_data = match kind.as_str() {
            "o" => self.lines.push(data),
            "m" if data.starts_with(EDIT_PREFIX) => {
                return public_marker(data, &self.redactor)
                    .map(|marker| Frame::new(*at, kind, marker));
            }
            "m" => {
                if matches!(data.as_str(), PAUSE_START | PRIVATE_START) {
                    self.lines.discard_partial();
                }
                return Some(Frame::new(*at, kind, self.redactor.text(data)));
            }
            "r" if resize_dimensions(data).is_some() => data.clone(),
            "x" if data.parse::<i32>().is_ok() => data.clone(),
            _ => return None,
        };
        (!public_data.is_empty()).then(|| Frame::new(*at, kind, public_data))
    }

    pub fn finish(&mut self, at: f64) -> Option<Frame> {
        let remainder = self.lines.finish();
        (!remainder.is_empty()).then(|| Frame::new(at, "o", remainder))
    }

    pub fn prompt(&mut self, at: f64) -> Option<Frame> {
        let prompt = self.lines.take_prompt();
        (!prompt.is_empty()).then(|| Frame::new(at, "o", prompt))
    }
}

fn resize_dimensions(size: &str) -> Option<(u16, u16)> {
    let (cols, rows) = size.split_once('x')?;
    let dimension = |text: &str| {
        if !text.bytes().all(|byte| byte.is_ascii_digit()) {
            return None;
        }
        text.parse::<u16>().ok().filter(|value| *value > 0)
    };
    Some((dimension(cols)?, dimension(rows)?))
}

fn terminal_resize(output: &mut impl Write, size: &str) -> Result<()> {
    let (cols, rows) = resize_dimensions(size).ok_or("Invalid terminal resize event")?;
    write!(output, "\x1b[8;{rows};{cols}t")?;
    output.flush()?;
    Ok(())
}

pub fn play(args: PlayArgs, practice: bool) -> Result<()> {
    if !args.speed.is_finite()
        || args.speed <= 0.0
        || !args.idle_limit.is_finite()
        || !(0.0..=60.0).contains(&args.idle_limit)
    {
        return Err(
            "Playback speed must be positive, and idle limit must be between 0 and 60 seconds"
                .into(),
        );
    }
    let cast = Cast::read(&args.path)?;
    let stdout = std::io::stdout();
    let mut output = stdout.lock();
    let mut terminal = TerminalText::default();
    let mut previous = 0.0;
    for Frame(at, kind, data) in cast.frames {
        let wait = ((at - previous) / args.speed).min(args.idle_limit);
        std::thread::sleep(Duration::from_secs_f64(wait));
        previous = at;
        match kind.as_str() {
            "o" => {
                let data = if args.terminal {
                    data
                } else {
                    terminal.filter(&data).replace('\r', "")
                };
                output.write_all(data.as_bytes())?;
                output.flush()?;
            }
            "r" if args.terminal => terminal_resize(&mut output, &data)?,
            "m" if practice => {
                writeln!(output, "\n[{}] Press Enter to continue.", plain_text(&data))?;
                output.flush()?;
                let mut answer = String::new();
                if std::io::stdin().lock().read_line(&mut answer)? == 0 {
                    break;
                }
            }
            _ => {}
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_one_delay_is_relative() {
        let cast = Cast::parse(
            r#"{
                "version": 1,"width": 80,"height": 24,"stdout": [[1,"one"],[2,"two"]]
            }"#,
        )
        .unwrap();
        assert_eq!(cast.frames[1].0, 3.0);
    }

    #[test]
    fn version_three_redaction_preserves_elapsed_time_and_removes_input() {
        let data = r#"{"version":3,"term":{"cols":80,"rows":24}}
# this comment need not be transmitted
[1,"o","password="]
[1,"i","typed"]
[1,"o","foo\n"]
[2,"r","100x45"]
"#;
        let cast = Cast::parse(data).unwrap();
        let scrubbed = cast.redacted(Redactor::default(), "Demo").unwrap();
        let cast = Cast::parse(&scrubbed).unwrap();
        assert_eq!(cast.version, 3);
        assert_eq!(cast.frames.len(), 2);
        assert_eq!(cast.frames[0].0, 3.0);
        assert_eq!(cast.frames[0].2, "[redacted]\n");
        assert_eq!(cast.frames[1].0, 5.0);
    }

    #[test]
    fn version_two_rejects_reversed_times() {
        let cast = Cast::parse(
            "{\"version\":2,\"width\":80,\"height\":24}\n[2,\"o\",\"a\"]\n[1,\"o\",\"b\"]",
        );
        assert!(cast.is_err());
    }

    #[test]
    fn redaction_keeps_trailing_time_across_cast_versions() {
        let inputs = [
            "{\"version\":1,\"width\":80,\"height\":24,\"duration\":61,\"stdout\":[[1,\"first\\n\"]]}",
            "{\"version\":2,\"width\":80,\"height\":24}\n[1,\"o\",\"first\"]\n[61,\"i\",\"private\"]",
            "{\"version\":3,\"term\":{\"cols\":80,\"rows\":24}}\n[1,\"o\",\"first\\n\"]\n[60,\"i\",\"private\"]",
        ];
        for input in inputs {
            let cast = Cast::parse(input).unwrap();
            let output = cast.redacted(Redactor::default(), "Demo").unwrap();
            let redacted = Cast::parse(&output).unwrap();
            assert_eq!(redacted.duration(), 61.0);
            assert_eq!(redacted.frames[0].0, 1.0);
            assert_eq!(redacted.frames.last().unwrap().0, 61.0);
            assert!(!output.contains("private"));
        }
    }

    #[test]
    fn validates_resize_data_and_uses_rows_then_columns_in_terminal_requests() {
        let header = "{\"version\":2,\"width\":80,\"height\":24}";
        for size in ["", "+100x45", "100x0", "junkx45", "100x45x5", "65536x1"] {
            let input = format!("{header}\n[1,\"r\",\"{size}\"]");
            assert!(Cast::parse(&input).is_err(), "{size}");
        }
        assert!(Cast::parse(&format!("{header}\n[1,\"r\",\"100x45\"]")).is_ok());
        let mut output = Vec::new();
        terminal_resize(&mut output, "100x45").unwrap();
        assert_eq!(output.as_slice(), b"\x1b[8;45;100t");
    }
}

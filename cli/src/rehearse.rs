//! Explicit, offline rehearsal. Never mount the project or expose user credentials.
use crate::{plain_text, Output, Result};
use serde_json::json;
use std::io::{Read, Write};
use std::path::Path;
use std::process::{Command, Stdio};

const LIMIT: usize = 2 * 1024 * 1024;

fn valid_image(image: &str) -> bool {
    !image.is_empty()
        && image.len() <= 300
        && !image.starts_with('-')
        && image
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"./_:-@".contains(&c))
}

fn read_output(mut reader: impl Read) -> std::io::Result<Vec<u8>> {
    let mut buffer = vec![0_u8; 8192];
    let mut output = Vec::new();
    loop {
        let n = reader.read(&mut buffer)?;
        if n == 0 {
            return Ok(output);
        }
        output.extend_from_slice(&buffer[..n.min((LIMIT + 1).saturating_sub(output.len()))]);
    }
}

pub fn run(
    path: &Path,
    image: &str,
    expected: Option<&str>,
    execute: bool,
    output: Output,
) -> Result<()> {
    if !valid_image(image) {
        return Err("Supply a local Docker image name".into());
    }
    let file = std::fs::File::open(path)?;
    if !file.metadata()?.is_file() {
        return Err("Choose a regular Bash export".into());
    }
    let mut script = String::new();
    file.take((LIMIT + 1) as u64).read_to_string(&mut script)?;
    if script.len() > LIMIT
        || !script.starts_with("#!/usr/bin/env bash\nset -euo pipefail\nDRY_RUN=")
    {
        return Err("Choose an AutoDocs Bash export under 2 MiB".into());
    }
    if !execute {
        let preview = script
            .lines()
            .map(plain_text)
            .collect::<Vec<_>>()
            .join("\n");
        return output.event(
            json!({"type":"preview","image":image,"script":preview,"executed":false}),
            &format!(
                "Preview only. Review the script before using --execute with --expect.\n{preview}"
            ),
        );
    }
    let needle = expected
        .filter(|s| !s.trim().is_empty())
        .ok_or("Provide --expect with the output to check")?;
    let mut child = Command::new("docker")
        .args([
            "--host",
            "unix:///var/run/docker.sock",
            "run",
            "--rm",
            "-i",
            "--pull=never",
            "--network=none",
            "--read-only",
            "--cap-drop=ALL",
            "--security-opt=no-new-privileges",
            "--user=65534:65534",
            "--pids-limit=64",
            "--memory=256m",
            "--cpus=1",
            "--tmpfs=/work:rw,nosuid,nodev,size=64m,mode=1777",
            "--tmpfs=/tmp:rw,nosuid,nodev,size=32m,mode=1777",
            "--workdir=/work",
            "--env=DRY_RUN=0",
            "--entrypoint=/usr/bin/timeout",
            image,
            "--kill-after=3",
            "60",
            "/bin/bash",
            "--noprofile",
            "--norc",
            "-ec",
            "if [[ -d /fixtures ]]; then cp -R /fixtures/. /work/; fi; exec /bin/bash -s",
        ])
        .env_remove("DOCKER_CONTEXT")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let stdout = child.stdout.take().ok_or("Missing container output")?;
    let stderr = child.stderr.take().ok_or("Missing container diagnostics")?;
    let out = std::thread::spawn(move || read_output(stdout));
    let err = std::thread::spawn(move || read_output(stderr));
    let sent = child
        .stdin
        .take()
        .ok_or("Missing script input")?
        .write_all(script.as_bytes());
    let status = child.wait()?;
    let bytes = out.join().map_err(|_| "Output reader stopped")??;
    let errors = err.join().map_err(|_| "Diagnostic reader stopped")??;
    if !status.success() {
        let details = plain_text(&String::from_utf8_lossy(&errors[..errors.len().min(2048)]));
        return Err(format!("Rehearsal failed ({status}). {details}").into());
    }
    sent?;
    if bytes.len() > LIMIT || errors.len() > LIMIT {
        return Err("Rehearsal output exceeded 2 MiB".into());
    }
    let result = String::from_utf8_lossy(&bytes);
    let matched = result.contains(needle);
    output.event(json!({"type":"rehearsal","image":image,"matched":matched,"exit":status.code(),"output":result}),
        &result.lines().map(plain_text).collect::<Vec<_>>().join("\n"))?;
    if !matched {
        return Err("The script exited successfully but the expected output was missing".into());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_image_references_are_accepted() {
        assert!(valid_image("local/example:checked"));
        assert!(!valid_image("--privileged"));
        assert!(!valid_image("two words"));
        assert!(!valid_image(""));
    }
    #[test]
    fn bounded_output_is_detectable() {
        let data = vec![0; LIMIT + 2048];
        assert_eq!(read_output(data.as_slice()).unwrap().len(), LIMIT + 1);
    }
}

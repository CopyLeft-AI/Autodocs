use std::fs;
use std::path::PathBuf;
use std::process::Command;

use serde_json::Value;

struct Scratch(PathBuf);

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_file(self.0.join("account.json"));
        let _ = fs::remove_file(self.0.join("local.cast"));
        let _ = fs::remove_dir(&self.0);
    }
}

fn local_cast_survives_account_error(name: &str, malformed_config: bool, diagnostic: &str) {
    let path = std::env::temp_dir().join(format!("autodocs-{name}-{}", std::process::id()));
    fs::create_dir(&path).unwrap();
    let scratch = Scratch(path);
    if malformed_config {
        fs::write(scratch.0.join("account.json"), b"{corrupt JSON").unwrap();
    }
    let cast = scratch.0.join("local.cast");
    let output = Command::new(env!("CARGO_BIN_EXE_autodocs"))
        .env("AUTODOCS_CONFIG_DIR", &scratch.0)
        .env_remove("AUTODOCS_TOKEN")
        .args([
            "--server",
            "http://127.0.0.1:4178",
            "record",
            "--live",
            "--output",
        ])
        .arg(&cast)
        .args(["--", "/bin/sh", "-c", "printf 'local output survived\\n'"])
        .output()
        .unwrap();

    assert!(!output.status.success());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("Local recording will continue"), "{stderr}");
    assert!(stderr.contains(diagnostic), "{stderr}");

    let source = fs::read_to_string(&cast).unwrap();
    let mut lines = source.lines();
    let header: Value = serde_json::from_str(lines.next().unwrap()).unwrap();
    assert_eq!(header["version"].as_u64(), Some(2));
    let output: String = lines
        .map(|line| serde_json::from_str::<(f64, String, String)>(line).unwrap())
        .filter(|(_, kind, _)| kind == "o")
        .map(|(_, _, data)| data)
        .collect();
    assert!(output.contains("local output survived"));
}

#[test]
fn records_locally_when_live_session_has_no_login() {
    local_cast_survives_account_error("missing-login", false, "Sign in to this AutoDocs server");
}

#[test]
fn records_locally_when_saved_account_settings_are_invalid() {
    local_cast_survives_account_error("invalid-account", true, "key must be a string");
}

#[test]
fn account_only_never_falls_back_to_disk_or_starts_the_shell_without_a_login() {
    let path = std::env::temp_dir().join(format!("autodocs-account-only-{}", std::process::id()));
    fs::create_dir(&path).unwrap();
    let scratch = Scratch(path);
    let attempt = Command::new(env!("CARGO_BIN_EXE_autodocs"))
        .current_dir(&scratch.0)
        .env("AUTODOCS_CONFIG_DIR", &scratch.0)
        .env_remove("AUTODOCS_TOKEN")
        .args([
            "--server",
            "http://127.0.0.1:48276",
            "record",
            "--account",
            "--",
            "/bin/sh",
            "-c",
            "touch local.cast",
        ])
        .output()
        .unwrap();
    assert!(!attempt.status.success());
    let message = String::from_utf8_lossy(&attempt.stderr);
    assert!(message.contains("Sign in"), "{message}");
    assert_eq!(fs::read_dir(&scratch.0).unwrap().count(), 0);
}

#[test]
fn account_only_rejects_an_explicit_file_before_contacting_the_server() {
    let attempt = Command::new(env!("CARGO_BIN_EXE_autodocs"))
        .env_remove("AUTODOCS_TOKEN")
        .args([
            "record",
            "--account",
            "--output",
            "local.cast",
            "--",
            "/bin/true",
        ])
        .output()
        .unwrap();
    assert_eq!(attempt.status.code(), Some(2));
    let message = String::from_utf8_lossy(&attempt.stderr);
    assert!(
        message.contains("--account") && message.contains("--output"),
        "{message}"
    );
}

#[test]
fn shared_control_requires_the_explicit_live_flag() {
    let result = Command::new(env!("CARGO_BIN_EXE_autodocs"))
        .args(["record", "--control", "--account", "--", "/bin/true"])
        .output()
        .unwrap();
    assert_eq!(result.status.code(), Some(2));
    assert!(String::from_utf8_lossy(&result.stderr).contains("--live"));
}

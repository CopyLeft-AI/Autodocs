use std::env;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Write};
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::Result;

#[derive(Default, Deserialize, Serialize)]
#[serde(default)]
pub struct State {
    pub server: String,
    pub token: String,
    pub quiet: bool,
    pub muted: bool,
    pub hints: crate::hints::Settings,
}

pub fn config_dir() -> Result<PathBuf> {
    let directory = env::var_os("AUTODOCS_CONFIG_DIR")
        .map(PathBuf::from)
        .or_else(|| env::var_os("XDG_CONFIG_HOME").map(|path| PathBuf::from(path).join("autodocs")))
        .or_else(|| env::var_os("HOME").map(|path| PathBuf::from(path).join(".config/autodocs")))
        .ok_or("Set AUTODOCS_CONFIG_DIR to a directory for AutoDocs account settings")?;
    Ok(directory)
}

fn path() -> Result<PathBuf> {
    Ok(config_dir()?.join("account.json"))
}

impl State {
    pub fn load() -> Result<Self> {
        match fs::read(path()?) {
            Ok(data) => Ok(serde_json::from_slice(&data)?),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(Self::default()),
            Err(error) => Err(error.into()),
        }
    }

    pub fn token_for(&self, server: &str) -> Result<String> {
        if let Ok(token) = env::var("AUTODOCS_TOKEN") {
            if !token.is_empty() {
                return Ok(token);
            }
        }
        if self.server == server && !self.token.is_empty() {
            return Ok(self.token.clone());
        }
        Err("Sign in to this AutoDocs server with 'autodocs login EMAIL'".into())
    }

    pub fn save(&self) -> Result<()> {
        let path = path()?;
        let directory = path.parent().ok_or("Invalid account settings path")?;
        fs::create_dir_all(directory)?;
        let temporary = directory.join(format!(
            ".account-{}-{}.tmp",
            std::process::id(),
            epoch_ms()
        ));
        let mut file = create_private(&temporary)?;
        let result = (|| -> Result<()> {
            serde_json::to_writer(&mut file, self)?;
            file.write_all(b"\n")?;
            file.sync_all()?;
            fs::rename(&temporary, &path)?;
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temporary);
        }
        result
    }
}

pub fn create_private(path: &Path) -> io::Result<File> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
}

pub fn write_new(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = create_private(path)
        .map_err(|error| format!("Cannot create {} ({error})", path.display()))?;
    if let Err(error) = file.write_all(bytes).and_then(|_| file.sync_all()) {
        return Err(format!(
            "Writing {} failed ({error}). The file may be incomplete",
            path.display()
        )
        .into());
    }
    Ok(())
}

pub fn epoch_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

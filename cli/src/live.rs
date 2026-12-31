use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, BufReader, Write};
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, SyncSender, TrySendError};
use std::sync::Arc;
use std::thread::{self, JoinHandle};

use nix::libc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::api::{encode, join_address, Api};
use crate::cast::{write_line, Frame, PublicCast};
use crate::redact::Redactor;
use crate::state::create_private;
use crate::Result;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct Room {
    pub id: String,
    pub url: String,
}

#[derive(Deserialize, Serialize)]
pub struct Message {
    pub name: String,
    pub text: String,
    pub at: f64,
}

#[derive(Deserialize, Serialize)]
struct Recovery {
    room: Room,
    server: String,
}

#[derive(Deserialize, Serialize)]
struct Batch {
    seq: u64,
    frames: Vec<Frame>,
    done: bool,
}

struct PendingBatch {
    seq: u64,
    json: Vec<u8>,
}

#[derive(Deserialize)]
struct Ack {
    next: u64,
}

pub struct Broadcast {
    pub room: Room,
    path: PathBuf,
    spool: Option<File>,
    sender: Option<SyncSender<PendingBatch>>,
    worker: Option<JoinHandle<std::result::Result<(), String>>>,
    cancel: Arc<AtomicBool>,
    failure: Option<String>,
    failure_shown: bool,
    filter: PublicCast,
    frames: Vec<Frame>,
    frame_bytes: usize,
    next: u64,
}

impl Broadcast {
    pub fn start(
        api: Api,
        server: &str,
        title: &str,
        header: &Value,
        recovery: Option<PathBuf>,
        redactor: Redactor,
    ) -> Result<Self> {
        let mut spool = if let Some(path) = recovery.as_ref() {
            let file = create_private(path).map_err(|error| {
                format!(
                    "Cannot create live recovery file {} ({error})",
                    path.display()
                )
            })?;
            lock_spool(&file)?;
            Some(file)
        } else {
            None
        };
        let worker_spool = spool.as_ref().map(File::try_clone).transpose()?;
        let room: Room = match api.post("/live", json!({ "title": title, "header": header })) {
            Ok(room) => room,
            Err(error) => {
                drop(spool);
                if let Some(path) = recovery {
                    let _ = fs::remove_file(path);
                }
                return Err(error);
            }
        };
        join_address(&room.url)?;
        if let Some(file) = &mut spool {
            write_line(
                file,
                &Recovery {
                    server: server.to_owned(),
                    room: room.clone(),
                },
            )?;
            file.sync_data()?;
        }

        let (sender, receiver) = mpsc::sync_channel::<PendingBatch>(32);
        let cancel = Arc::new(AtomicBool::new(false));
        let stopped = Arc::clone(&cancel);
        let route = room_path(&room.id);
        let worker = thread::spawn(move || {
            // Hold the same open-file lock while any queued request can still run.
            let _spool_lock = worker_spool;
            for batch in receiver {
                if stopped.load(Ordering::Relaxed) {
                    break;
                }
                send(&api, &route, batch.seq, &batch.json, false)
                    .map_err(|error| error.to_string())?;
            }
            Ok(())
        });

        Ok(Self {
            room,
            path: recovery.unwrap_or_default(),
            spool,
            sender: Some(sender),
            worker: Some(worker),
            cancel,
            failure: None,
            failure_shown: false,
            filter: PublicCast::new(redactor),
            frames: Vec::new(),
            frame_bytes: 0,
            next: 0,
        })
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn frame(&mut self, frame: &Frame) -> Result<()> {
        if let Some(frame) = self.filter.frame(frame) {
            if self.frame_bytes + frame.2.len() > 96 * 1024 {
                self.flush(false)?;
            }
            self.frame_bytes += frame.2.len();
            self.frames.push(frame);
        }
        if self.frames.len() >= 32 {
            self.flush(false)?;
        }
        Ok(())
    }

    pub fn tick(&mut self) -> Result<Option<String>> {
        self.flush(false)?;
        if self.worker.as_ref().is_some_and(JoinHandle::is_finished) {
            self.collect_worker();
        }
        if !self.failure_shown {
            if let Some(message) = &self.failure {
                self.failure_shown = true;
                return Ok(Some(message.clone()));
            }
        }
        Ok(None)
    }

    pub fn finish(mut self, at: f64) -> Result<()> {
        if let Some(frame) = self.filter.finish(at) {
            self.frames.push(frame);
        }
        self.flush(true)?;
        if let Some(file) = &self.spool {
            file.sync_data()?;
        }
        self.sender.take();
        self.collect_worker();
        if let Some(error) = self.failure {
            if self.spool.is_none() {
                return Err(format!(
                    "Live room incomplete ({error}). Account-only mode kept no local file."
                )
                .into());
            }
            return Err(format!(
                "Live room may be incomplete ({error}). Resume with 'autodocs live resume {}'",
                self.path.display(),
            )
            .into());
        }
        Ok(())
    }

    fn flush(&mut self, done: bool) -> Result<()> {
        if self.frames.is_empty() && !done {
            return Ok(());
        }
        let batch = Batch {
            seq: self.next,
            frames: std::mem::take(&mut self.frames),
            done,
        };
        let json = serde_json::to_vec(&batch)?;
        if let Some(file) = &mut self.spool {
            file.write_all(&json)?;
            file.write_all(b"\n")?;
        }
        self.frame_bytes = 0;
        self.next += 1;

        if let Some(sender) = &self.sender {
            match sender.try_send(PendingBatch {
                seq: batch.seq,
                json,
            }) {
                Ok(()) => {}
                Err(TrySendError::Full(_)) => {
                    self.failure = Some(if self.spool.is_some(){
                        "The live connection fell behind. Saving pending batches locally."
                    }else{
                        "The live connection fell behind. Capture is incomplete and no recovery file exists."
                    }.to_owned());
                    self.cancel.store(true, Ordering::Relaxed);
                    self.sender.take();
                }
                Err(TrySendError::Disconnected(_)) => {
                    self.sender.take();
                }
            }
        }
        Ok(())
    }

    fn collect_worker(&mut self) {
        if let Some(worker) = self.worker.take() {
            self.sender.take();
            let result = worker
                .join()
                .unwrap_or_else(|_| Err("The live sending thread stopped unexpectedly".to_owned()));
            if let Err(message) = result {
                self.failure.get_or_insert(message);
            }
        }
    }
}

fn send(api: &Api, route: &str, seq: u64, json: &[u8], replay: bool) -> Result<u64> {
    let expected = seq.checked_add(1).ok_or("Live sequence is out of range")?;
    let mut last_error = String::new();
    for _ in 0..3 {
        match api.post_serialized::<Ack>(route, json) {
            Ok(ack) if ack.next == expected || (replay && ack.next > expected) => {
                return Ok(ack.next);
            }
            Ok(ack) => {
                return Err(format!(
                    "Live room acknowledged next batch {} after sending batch {}, expected {}",
                    ack.next, seq, expected,
                )
                .into())
            }
            Err(error) => {
                last_error = error.to_string();
                if last_error.contains("HTTP 4") {
                    break;
                }
            }
        }
    }
    Err(last_error.into())
}

pub struct ResumedRoom {
    pub room: Room,
    pub acknowledged: u64,
    pub complete: bool,
    pub truncated: bool,
}

pub fn resume(api: &Api, server: &str, path: &Path) -> Result<ResumedRoom> {
    let file = match OpenOptions::new().read(true).write(true).open(path) {
        Ok(file) => file,
        // Prefer a writable descriptor for filesystems that require one for
        // flock. Local filesystems can generally also lock a read-only file.
        Err(error)
            if error.kind() == io::ErrorKind::PermissionDenied
                || error.raw_os_error() == Some(libc::EROFS) =>
        {
            File::open(path)?
        }
        Err(error) => return Err(error.into()),
    };
    lock_spool(&file)?;
    let mut reader = BufReader::new(file);
    let mut header = String::new();
    if reader.read_line(&mut header)? == 0 {
        return Err("Live recovery file is empty".into());
    }
    let recovery: Recovery = serde_json::from_str(&header)?;
    if recovery.server != server {
        return Err(format!(
            "This broadcast belongs to {}. Select that AutoDocs server before resuming.",
            recovery.server
        )
        .into());
    }
    join_address(&recovery.room.url)?;
    let route = room_path(&recovery.room.id);
    let progress = replay(&mut reader, |batch, json| {
        send(api, &route, batch.seq, json, true)
    })?;
    Ok(ResumedRoom {
        room: recovery.room,
        acknowledged: progress.acknowledged,
        complete: progress.complete,
        truncated: progress.truncated,
    })
}

fn lock_spool(file: &File) -> Result<()> {
    // Both recording and recovery lock the open spool file until their sends finish.
    if unsafe { libc::flock(file.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } == 0 {
        return Ok(());
    }
    let error = io::Error::last_os_error();
    if error.kind() == io::ErrorKind::WouldBlock {
        return Err("The live recovery file is in use by a recorder or another recovery".into());
    }
    Err(format!("Cannot lock the live recovery file ({error})").into())
}

struct ReplayProgress {
    acknowledged: u64,
    complete: bool,
    truncated: bool,
}

fn replay(
    reader: &mut impl BufRead,
    mut send_batch: impl FnMut(&Batch, &[u8]) -> Result<u64>,
) -> Result<ReplayProgress> {
    let mut expected = 0;
    let mut acknowledged = 0_u64;
    let mut complete = false;
    let mut truncated = false;
    let mut line = Vec::new();
    while reader.read_until(b'\n', &mut line)? != 0 {
        let batch: Batch = match serde_json::from_slice(&line) {
            Ok(batch) => batch,
            Err(_) if !line.ends_with(b"\n") => {
                truncated = true;
                break;
            }
            Err(error) => return Err(format!("Invalid recovery batch {expected} ({error})").into()),
        };
        if batch.seq != expected || complete {
            return Err(
                format!("Recovery batches are out of sequence near batch {expected}").into(),
            );
        }
        // A cumulative acknowledgement only proves a sequence exists. Replay
        // the actual batch so the server can reject any conflicting payload.
        let json = line.strip_suffix(b"\n").unwrap_or(&line);
        acknowledged = acknowledged.max(send_batch(&batch, json)?);
        line.clear();
        complete = batch.done;
        expected = batch
            .seq
            .checked_add(1)
            .ok_or("Live sequence is out of range")?;
    }
    Ok(ReplayProgress {
        acknowledged,
        complete,
        truncated,
    })
}

pub fn room_path(id: &str) -> String {
    format!("/live/{}", encode(id))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct ScratchFile(PathBuf);

    impl Drop for ScratchFile {
        fn drop(&mut self) {
            let _ = fs::remove_file(&self.0);
        }
    }

    #[test]
    fn recovery_cannot_take_a_spool_owned_by_the_recorder_or_its_sender() {
        let path = std::env::temp_dir().join(format!(
            "autodocs-lock-test-{}-{}",
            std::process::id(),
            crate::state::epoch_ms(),
        ));
        let recorder = create_private(&path).unwrap();
        let path = ScratchFile(path);
        lock_spool(&recorder).unwrap();
        let sender = recorder.try_clone().unwrap();
        let recovery = OpenOptions::new()
            .read(true)
            .write(true)
            .open(&path.0)
            .unwrap();
        assert!(lock_spool(&recovery).is_err());
        drop(recorder);
        assert!(lock_spool(&recovery).is_err());
        drop(sender);
        lock_spool(&recovery).unwrap();
    }

    #[test]
    fn recovery_only_replays_persisted_batches_and_never_adopts_an_eof_as_done() {
        let mut bytes =
            &b"{\"seq\":0,\"frames\":[[1,\"o\",\"visible\"]],\"done\":false}\n{\"seq\":"[..];
        let mut sent = Vec::new();
        let progress = replay(&mut bytes, |batch, _| {
            sent.push((batch.seq, batch.done));
            Ok(1)
        })
        .unwrap();
        assert_eq!(sent.as_slice(), &[(0, false)]);
        assert_eq!(progress.acknowledged, 1);
        assert!(!progress.complete);
        assert!(progress.truncated);
    }

    #[test]
    fn recovery_replays_a_final_batch_verbatim_even_after_a_cumulative_ack() {
        let mut bytes =
            &b"{\"seq\":0,\"frames\":[],\"done\":false}\n{\"seq\":1,\"frames\":[],\"done\":true}\n"
                [..];
        let mut sent = Vec::new();
        let progress = replay(&mut bytes, |batch, _| {
            sent.push((batch.seq, batch.done));
            Ok(2)
        })
        .unwrap();
        assert_eq!(sent.as_slice(), &[(0, false), (1, true)]);
        assert_eq!(progress.acknowledged, 2);
        assert!(progress.complete);
        assert!(!progress.truncated);
    }

    #[test]
    fn recovery_sends_the_stored_json_without_reserializing_timestamps() {
        let stored =
            &b"{\"seq\":0,\"frames\":[[1.25000000000000000,\"o\",\"visible\"]],\"done\":true}\n"[..];
        let expected = stored.strip_suffix(b"\n").unwrap();
        let mut bytes = stored;
        let progress = replay(&mut bytes, |_, json| {
            assert_eq!(json, expected);
            Ok(1)
        })
        .unwrap();
        assert!(progress.complete);
    }
}

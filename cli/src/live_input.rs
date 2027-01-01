use std::collections::VecDeque;
use std::io;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, SyncSender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::Duration;

use serde::Deserialize;

use crate::api::Api;
use crate::live::room_path;
use crate::pty::Pty;

const POLL_INTERVAL: Duration = Duration::from_millis(75);
const RETRY_INTERVAL: Duration = Duration::from_millis(350);
const MAX_REPLY: u64 = 2 * 1024 * 1024;
const CLOSED: u64 = u64::MAX;

#[derive(Deserialize)]
struct Packet {
    cursor: u64,
    data: String,
}

struct Batch {
    generation: u64,
    packets: VecDeque<Packet>,
    offset: usize,
}

pub struct LiveInput {
    generation: Arc<AtomicU64>,
    receiver: Receiver<Batch>,
    acknowledged: Sender<()>,
    current: Option<Batch>,
    worker: Option<JoinHandle<Result<(), String>>>,
}

impl LiveInput {
    pub fn start(api: Api, id: &str) -> Self {
        let route = format!("{}/input?after=", room_path(id));
        let (sender, receiver) = mpsc::sync_channel(1);
        let (acknowledged, delivered) = mpsc::channel();
        let generation = Arc::new(AtomicU64::new(0));
        let gate = Arc::clone(&generation);
        let worker = thread::spawn(move || poll(&api, &route, &gate, &sender, &delivered));
        Self {
            generation,
            receiver,
            acknowledged,
            current: None,
            worker: Some(worker),
        }
    }

    // Both entering and leaving a gap invalidate outstanding network replies.
    pub fn gap_transition(&mut self) {
        self.generation.fetch_add(1, Ordering::Release);
        self.discard_current();
    }

    fn discard_current(&mut self) {
        if self.current.take().is_some() {
            let _ = self.acknowledged.send(());
        }
    }

    pub fn relay(&mut self, pty: &mut Pty) -> io::Result<()> {
        if self.current.is_none() {
            self.current = self.receiver.try_recv().ok();
        }
        let Some(batch) = &mut self.current else {
            return Ok(());
        };
        let generation = self.generation.load(Ordering::Acquire);
        if generation % 2 != 0 || batch.generation != generation {
            self.discard_current();
            return Ok(());
        }
        // Consume a bounded amount per turn so local controls and output stay responsive.
        let mut budget = 8192;
        while let Some(packet) = batch.packets.front() {
            let bytes = &packet.data.as_bytes()[batch.offset..];
            let count = pty.guest_input(&bytes[..bytes.len().min(budget)])?;
            if count == 0 {
                return Ok(());
            }
            budget -= count;
            batch.offset += count;
            if batch.offset == packet.data.len() {
                batch.packets.pop_front();
                batch.offset = 0;
            }
            if budget == 0 && !batch.packets.is_empty() {
                return Ok(());
            }
        }
        self.discard_current();
        Ok(())
    }

    pub fn failure(&mut self) -> Option<String> {
        if self.worker.as_ref().is_some_and(JoinHandle::is_finished) {
            return self
                .worker
                .take()?
                .join()
                .unwrap_or_else(|_| {
                    Err("The shared terminal input thread stopped unexpectedly".to_owned())
                })
                .err();
        }
        None
    }
}

impl Drop for LiveInput {
    fn drop(&mut self) {
        self.generation.store(CLOSED, Ordering::Release);
    }
}

fn poll(
    api: &Api,
    route: &str,
    gate: &AtomicU64,
    sender: &SyncSender<Batch>,
    delivered: &Receiver<()>,
) -> Result<(), String> {
    let mut cursor = 0;
    let mut armed = 0;
    loop {
        let generation = gate.load(Ordering::Acquire);
        if generation == CLOSED {
            return Ok(());
        }
        let packets = match api.get_limited::<Vec<Packet>>(&format!("{route}{cursor}"), MAX_REPLY) {
            Ok(packets) => packets,
            Err(error) => {
                let message = error.to_string();
                if message.contains("HTTP 4") && !message.contains("HTTP 429") {
                    return Err(message);
                }
                thread::sleep(RETRY_INTERVAL);
                continue;
            }
        };
        let current = gate.load(Ordering::Acquire);
        if current == CLOSED {
            return Ok(());
        }
        if packets.is_empty() {
            if current == generation && generation % 2 == 0 {
                armed = generation;
            }
            thread::sleep(POLL_INTERVAL);
            continue;
        }
        let last = last_cursor(&packets, cursor)?;
        if current == generation && armed == generation {
            let batch = Batch {
                generation,
                packets: packets.into(),
                offset: 0,
            };
            if sender.send(batch).is_err() || !wait_for_delivery(gate, delivered) {
                return Ok(());
            }
        }
        // On resume, discard the backlog until a fresh request finds the queue empty.
        cursor = last;
    }
}

fn last_cursor(packets: &[Packet], mut cursor: u64) -> Result<u64, String> {
    for packet in packets {
        if packet.cursor <= cursor || packet.data.is_empty() {
            return Err("The shared terminal sent an invalid input batch".to_owned());
        }
        cursor = packet.cursor;
    }
    Ok(cursor)
}

fn wait_for_delivery(gate: &AtomicU64, delivered: &Receiver<()>) -> bool {
    while gate.load(Ordering::Acquire) != CLOSED {
        match delivered.recv_timeout(POLL_INTERVAL) {
            Ok(()) => return true,
            Err(RecvTimeoutError::Disconnected) => return false,
            Err(RecvTimeoutError::Timeout) => continue,
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use std::process::Command;
    use std::time::Instant;

    use crate::pty::Size;

    use super::*;

    #[test]
    fn remote_controls_go_to_the_pty_and_private_batches_are_discarded() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "stty raw -echo; printf READY; od -An -tx1 -N4"]);
        let (mut pty, mut child) = Pty::spawn(command, Size { cols: 80, rows: 24 }).unwrap();
        let (sender, receiver) = mpsc::sync_channel(1);
        let (acknowledged, delivered) = mpsc::channel();
        let mut input = LiveInput {
            generation: Arc::new(AtomicU64::new(0)),
            receiver,
            acknowledged,
            current: None,
            worker: None,
        };
        let mut output = Vec::new();
        let mut buffer = [0; 128];
        let start = Instant::now();
        while !output.ends_with(b"READY") && start.elapsed() < Duration::from_secs(2) {
            if pty.readiness(false, 50).unwrap().terminal {
                let count = pty.output(&mut buffer).unwrap();
                output.extend_from_slice(&buffer[..count]);
            }
        }

        let send = |generation, data: &str| {
            sender
                .send(Batch {
                    generation,
                    packets: VecDeque::from([Packet {
                        cursor: 1,
                        data: data.to_owned(),
                    }]),
                    offset: 0,
                })
                .unwrap();
        };
        input.gap_transition();
        send(0, "stale");
        input.relay(&mut pty).unwrap();
        assert!(delivered.try_recv().is_ok());
        send(1, "private");
        input.gap_transition();
        input.relay(&mut pty).unwrap();
        assert!(delivered.try_recv().is_ok());
        send(2, "\x1dq\x03\n");
        input.relay(&mut pty).unwrap();
        assert!(delivered.try_recv().is_ok());

        let start = Instant::now();
        let mut eof = false;
        while start.elapsed() < Duration::from_secs(2) {
            if pty.readiness(false, 50).unwrap().terminal {
                let count = pty.output(&mut buffer).unwrap();
                if count == 0 {
                    eof = true;
                    break;
                }
                output.extend_from_slice(&buffer[..count]);
            }
        }
        if !eof {
            let _ = child.kill();
        }
        assert!(child.wait().unwrap().success());
        assert!(eof);
        assert_eq!(
            String::from_utf8(output).unwrap().trim(),
            "READY 1d 71 03 0a"
        );
    }
}

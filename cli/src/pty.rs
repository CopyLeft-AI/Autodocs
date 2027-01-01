use std::collections::VecDeque;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::process::CommandExt;
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicI32, Ordering};

use nix::libc;
use nix::pty::openpty;
use nix::sys::termios::{cfmakeraw, tcgetattr, tcsetattr, SetArg, Termios};

use crate::Result;

pub struct TerminalMode(Option<Termios>);

impl TerminalMode {
    pub fn raw() -> Result<Self> {
        Self::change(cfmakeraw)
    }

    pub fn no_echo() -> Result<Self> {
        Self::change(|attributes| {
            attributes
                .local_flags
                .remove(nix::sys::termios::LocalFlags::ECHO);
        })
    }

    fn change(update: impl FnOnce(&mut Termios)) -> Result<Self> {
        let stdin = io::stdin();
        if !io::IsTerminal::is_terminal(&stdin) {
            return Ok(Self(None));
        }
        let original = tcgetattr(&stdin)?;
        let mut modified = original.clone();
        update(&mut modified);
        tcsetattr(&stdin, SetArg::TCSANOW, &modified)?;
        Ok(Self(Some(original)))
    }
}

impl Drop for TerminalMode {
    fn drop(&mut self) {
        if let Some(original) = &self.0 {
            let _ = tcsetattr(io::stdin(), SetArg::TCSANOW, original);
        }
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Size {
    pub cols: u16,
    pub rows: u16,
}

impl Size {
    pub fn current() -> Self {
        let mut size = libc::winsize {
            ws_row: 0,
            ws_col: 0,
            ws_xpixel: 0,
            ws_ypixel: 0,
        };
        for fd in [libc::STDIN_FILENO, libc::STDOUT_FILENO] {
            // The ioctl writes a winsize into the supplied storage.
            if unsafe { libc::ioctl(fd, libc::TIOCGWINSZ, &mut size) } == 0
                && size.ws_row > 0
                && size.ws_col > 0
            {
                return Self {
                    cols: size.ws_col,
                    rows: size.ws_row,
                };
            }
        }
        Self { cols: 80, rows: 24 }
    }

    fn libc(self) -> libc::winsize {
        libc::winsize {
            ws_row: self.rows,
            ws_col: self.cols,
            ws_xpixel: 0,
            ws_ypixel: 0,
        }
    }
}

pub struct Pty {
    master: File,
    pending: VecDeque<u8>,
}

impl Pty {
    pub fn spawn(mut command: Command, size: Size) -> Result<(Self, Child)> {
        let term = tcgetattr(io::stdin()).ok();
        let tty = openpty(Some(&size.libc()), term.as_ref())?;
        let master = File::from(tty.master);
        let slave = File::from(tty.slave);
        for fd in [master.as_raw_fd(), slave.as_raw_fd()] {
            // The process must not retain an extra PTY descriptor after exec.
            if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
                return Err(io::Error::last_os_error().into());
            }
        }
        // The relay handles PTY output and input on one thread. A full input
        // queue must not block reads from a child that is still writing.
        if unsafe { libc::fcntl(master.as_raw_fd(), libc::F_SETFL, libc::O_NONBLOCK) } < 0 {
            return Err(io::Error::last_os_error().into());
        }
        command
            .stdin(Stdio::from(slave.try_clone()?))
            .stdout(Stdio::from(slave.try_clone()?))
            .stderr(Stdio::from(slave));

        // This runs in the child immediately before exec, using only syscalls.
        unsafe {
            command.pre_exec(|| {
                if libc::setsid() < 0 || libc::ioctl(libc::STDIN_FILENO, libc::TIOCSCTTY, 0) < 0 {
                    return Err(io::Error::last_os_error());
                }
                Ok(())
            });
        }
        let child = command.spawn()?;
        // Command keeps its Stdio handles for possible reuse after spawning.
        // The parent must release these slave handles before waiting for PTY EOF.
        drop(command);
        Ok((
            Self {
                master,
                pending: VecDeque::new(),
            },
            child,
        ))
    }

    pub fn resize(&self, size: Size) -> io::Result<()> {
        // The ioctl only reads the initialized winsize for this call.
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::TIOCSWINSZ, &size.libc()) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }

    pub fn input(&mut self, data: &[u8]) -> io::Result<()> {
        self.pending.extend(data);
        self.flush_input()
    }

    /// Leave unaccepted guest bytes with the caller so a private interval can discard them.
    pub fn guest_input(&mut self, data: &[u8]) -> io::Result<usize> {
        if self.pending_input() {
            return Ok(0);
        }
        match self.master.write(data) {
            Err(error)
                if matches!(
                    error.kind(),
                    io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                ) || error.raw_os_error() == Some(libc::EIO) =>
            {
                Ok(0)
            }
            result => result,
        }
    }

    pub fn pending_input(&self) -> bool {
        !self.pending.is_empty()
    }

    pub fn discard_input(&mut self) {
        self.pending.clear();
    }

    fn flush_input(&mut self) -> io::Result<()> {
        while !self.pending.is_empty() {
            let (bytes, _) = self.pending.as_slices();
            match self.master.write(bytes) {
                Ok(0) => break,
                Ok(count) => {
                    self.pending.drain(..count);
                }
                Err(error)
                    if matches!(
                        error.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::Interrupted
                    ) =>
                {
                    break
                }
                Err(error) if error.raw_os_error() == Some(libc::EIO) => {
                    self.pending.clear();
                    break;
                }
                Err(error) => return Err(error),
            }
        }
        Ok(())
    }

    pub fn output(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        match self.master.read(buffer) {
            // On Linux the master typically reports EIO once the last slave closes.
            Err(error) if error.raw_os_error() == Some(libc::EIO) => Ok(0),
            result => result,
        }
    }

    pub fn queued_output(&self) -> io::Result<usize> {
        let mut bytes: libc::c_int = 0;
        // The ioctl reports the bytes the master can read immediately.
        if unsafe { libc::ioctl(self.master.as_raw_fd(), libc::FIONREAD, &mut bytes) } == 0 {
            return Ok(bytes.max(0) as usize);
        }
        let error = io::Error::last_os_error();
        if error.raw_os_error() == Some(libc::EIO) {
            return Ok(0);
        }
        Err(error)
    }

    pub fn readiness(&mut self, stdin: bool, milliseconds: i32) -> io::Result<Ready> {
        let accept_stdin = stdin && self.pending.len() < 64 * 1024;
        let master_events = if self.pending.is_empty() {
            libc::POLLIN
        } else {
            libc::POLLIN | libc::POLLOUT
        };
        let mut fds = [
            libc::pollfd {
                fd: self.master.as_raw_fd(),
                events: master_events,
                revents: 0,
            },
            libc::pollfd {
                fd: if accept_stdin { libc::STDIN_FILENO } else { -1 },
                events: libc::POLLIN,
                revents: 0,
            },
        ];
        // poll updates the two initialized descriptors for the duration of this call.
        let result =
            unsafe { libc::poll(fds.as_mut_ptr(), fds.len() as libc::nfds_t, milliseconds) };
        if result < 0 {
            let error = io::Error::last_os_error();
            if error.kind() == io::ErrorKind::Interrupted {
                return Ok(Ready {
                    terminal: false,
                    stdin: false,
                });
            }
            return Err(error);
        }
        if fds[0].revents & libc::POLLOUT != 0 {
            self.flush_input()?;
        }
        let terminal = fds[0].revents & (libc::POLLIN | libc::POLLHUP | libc::POLLERR) != 0;
        Ok(Ready {
            terminal,
            stdin: fds[1].revents != 0,
        })
    }
}

pub fn read_input(buffer: &mut [u8]) -> io::Result<usize> {
    // Read exactly once after poll. StdIn's own buffer can retain bytes poll cannot see.
    let n = unsafe { libc::read(libc::STDIN_FILENO, buffer.as_mut_ptr().cast(), buffer.len()) };
    if n < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(n as usize)
}

pub struct Ready {
    pub terminal: bool,
    pub stdin: bool,
}

static STOP: AtomicI32 = AtomicI32::new(0);

extern "C" fn request_stop(signal: libc::c_int) {
    STOP.store(signal, Ordering::Relaxed);
}

pub struct Interrupts(Vec<(libc::c_int, libc::sighandler_t)>);

impl Interrupts {
    pub fn install() -> Result<Self> {
        STOP.store(0, Ordering::Relaxed);
        let mut handlers = Self(Vec::new());
        for signal in [libc::SIGTERM, libc::SIGHUP, libc::SIGINT, libc::SIGQUIT] {
            // The handler writes only an atomic flag. Save each previous handler for Drop.
            let previous =
                unsafe { libc::signal(signal, request_stop as *const () as libc::sighandler_t) };
            if previous == libc::SIG_ERR {
                return Err(io::Error::last_os_error().into());
            }
            handlers.0.push((signal, previous));
        }
        Ok(handlers)
    }

    pub fn signal(&self) -> Option<i32> {
        let signal = STOP.load(Ordering::Relaxed);
        (signal != 0).then_some(signal)
    }
}

impl Drop for Interrupts {
    fn drop(&mut self) {
        for &(signal, previous) in &self.0 {
            // These are the previous process handlers for the same signals.
            unsafe { libc::signal(signal, previous) };
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::{Duration, Instant};

    use super::*;

    #[test]
    fn master_drains_output_and_gets_eof_after_child_closes_the_slave() {
        let mut command = Command::new("/bin/sh");
        command.args(["-c", "printf final-output"]);
        let (mut pty, mut child) = Pty::spawn(command, Size { cols: 80, rows: 24 }).unwrap();
        let mut output = Vec::new();
        let mut buffer = [0; 128];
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
        assert_eq!(output.as_slice(), b"final-output");
    }
}

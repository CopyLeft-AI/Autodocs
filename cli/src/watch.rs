use std::collections::HashSet;
use std::env;
use std::ffi::CString;
use std::fmt::Write as _;
use std::fs::File;
use std::io::{self, Read};
use std::os::fd::{AsRawFd, FromRawFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, SyncSender};
use std::sync::Arc;
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use aho_corasick::AhoCorasick;
use nix::libc;
use serde::{Deserialize, Serialize};

use crate::redact::{Redactor, REDACTED};
use crate::Result;

pub const EDIT_PREFIX: &str = "Edit file ";
const MAX_FILES: usize = 8;
const MAX_FILE_BYTES: u64 = 64 * 1024;
const MAX_PATCH_BYTES: usize = 96 * 1024;
const MAX_PROTECTED_BYTES: usize = 512 * 1024;
const MAX_PROTECTED_FRAGMENTS: usize = 16_384;
const SCAN_INTERVAL: Duration = Duration::from_millis(500);

#[derive(Deserialize, Serialize)]
struct Edit {
    path: String,
    diff: String,
}

struct WatchedFile {
    source: PathBuf,
    label: String,
    baseline: Snapshot,
    pending_private_baseline: bool,
}

struct FileText {
    raw: String,
    clean: String,
}

impl FileText {
    fn new(raw: String, redactor: &Redactor) -> Self {
        let clean = redactor.text(&raw);
        Self { raw, clean }
    }

    fn lines(&self) -> FileLines<'_> {
        FileLines {
            raw: self.raw.split_inclusive('\n').collect(),
            clean: self.clean.split_inclusive('\n').collect(),
        }
    }
}

struct FileLines<'a> {
    raw: Vec<&'a str>,
    clean: Vec<&'a str>,
}

impl FileLines<'_> {
    fn protected(&self, index: usize, privacy: &PrivateText) -> bool {
        self.raw
            .get(index)
            .is_some_and(|line| privacy.contains(line))
            || self
                .clean
                .get(index)
                .is_some_and(|line| privacy.contains(line))
    }
}

struct Snapshot {
    text: FileText,
    private: Vec<bool>,
}

impl Snapshot {
    fn new(text: FileText) -> Self {
        let private = vec![false; text.clean.split_inclusive('\n').count()];
        Self { text, private }
    }

    fn touches_private(&self, next: &FileText, privacy: &PrivateText) -> bool {
        let old = self.text.lines();
        let new = next.lines();
        [
            Hunk::between(&old.raw, &new.raw),
            Hunk::between(&old.clean, &new.clean),
        ]
        .into_iter()
        .any(|hunk| {
            (hunk.prefix..hunk.old_end).any(|line| {
                self.private.get(line).copied().unwrap_or(false) || old.protected(line, privacy)
            }) || (hunk.prefix..hunk.new_end).any(|line| new.protected(line, privacy))
        })
    }

    fn apply(
        &mut self,
        next: FileText,
        path: &str,
        private_change: bool,
        privacy: &PrivateText,
    ) -> Option<String> {
        let old = self.text.lines();
        let new = next.lines();
        let hunk = Hunk::between(&old.clean, &new.clean);
        let masked: Vec<_> = self
            .private
            .iter()
            .enumerate()
            .map(|(line, private)| *private || old.protected(line, privacy))
            .collect();
        let diff = if private_change || self.text.clean == next.clean || privacy.contains(path) {
            None
        } else {
            unified_patch(path, &old.clean, &new.clean, &masked, hunk)
        };
        let mut private = masked[..hunk.prefix].to_vec();
        private.resize(hunk.new_end, private_change);
        private.extend_from_slice(&masked[hunk.old_end..]);
        *self = Self {
            text: next,
            private,
        };
        diff
    }
}

#[derive(Default)]
struct PrivateText {
    fragments: HashSet<String>,
    bytes: usize,
    matcher: Option<AhoCorasick>,
    saturated: bool,
}

impl PrivateText {
    fn remember_changes(&mut self, old: &FileText, new: &FileText) {
        let old = old.lines();
        let new = new.lines();
        let raw = Hunk::between(&old.raw, &new.raw);
        let clean = Hunk::between(&old.clean, &new.clean);
        // A masked token can leave the adjacent private text readable, even
        // when the change no longer looks like a change in the cleaned file.
        for index in (raw.prefix..raw.new_end).chain(clean.prefix..clean.new_end) {
            for line in [new.raw.get(index), new.clean.get(index)]
                .into_iter()
                .flatten()
            {
                self.remember(line.trim());
                if let Some((_, value)) = line.split_once(['=', ':']) {
                    self.remember(value.trim().trim_matches(['\'', '"']));
                }
            }
        }
    }

    fn remember(&mut self, text: &str) {
        if self.saturated || text.is_empty() || text == REDACTED || self.fragments.contains(text) {
            return;
        }
        if self.bytes + text.len() > MAX_PROTECTED_BYTES
            || self.fragments.len() >= MAX_PROTECTED_FRAGMENTS
        {
            // An overrun cannot silently turn tracking into an unprotected capture.
            self.saturated = true;
            return;
        }
        self.bytes += text.len();
        self.fragments.insert(text.to_owned());
    }

    fn refresh(&mut self, previous_count: usize) {
        if !self.saturated && self.fragments.len() != previous_count {
            match AhoCorasick::new(self.fragments.iter().map(String::as_str)) {
                Ok(matcher) => self.matcher = Some(matcher),
                Err(_) => self.saturated = true,
            }
        }
    }

    fn contains(&self, text: &str) -> bool {
        self.saturated
            || self
                .matcher
                .as_ref()
                .is_some_and(|matcher| matcher.is_match(text))
    }
}

fn inspect_samples(
    files: &mut [WatchedFile],
    mut samples: Vec<Option<FileText>>,
    privacy: &mut PrivateText,
    redactor: &Redactor,
) -> Vec<String> {
    let previous_count = privacy.fragments.len();
    for (file, sample) in files.iter_mut().zip(&mut samples) {
        if file.pending_private_baseline {
            if let Some(next) = sample.take() {
                privacy.remember_changes(&file.baseline.text, &next);
                file.baseline.apply(next, &file.label, true, privacy);
                file.pending_private_baseline = false;
            }
        }
    }
    privacy.refresh(previous_count);
    // A file that could not be read may still hold private text copied into
    // another watched file. Wait for every pending baseline before publishing.
    if files.iter().any(|file| file.pending_private_baseline) {
        return Vec::new();
    }

    // Learn every replacement of protected text before emitting any patch.
    // Iterate because one suppressed edit may add another protected value.
    let mut hidden = vec![false; files.len()];
    for _ in 0..files.len() {
        let previous_count = privacy.fragments.len();
        for ((file, sample), hidden) in files.iter().zip(&samples).zip(&mut hidden) {
            if let Some(next) = sample {
                if !*hidden && file.baseline.touches_private(next, privacy) {
                    privacy.remember_changes(&file.baseline.text, next);
                    *hidden = true;
                }
            }
        }
        privacy.refresh(previous_count);
        if privacy.fragments.len() == previous_count {
            break;
        }
    }
    files
        .iter_mut()
        .zip(samples)
        .zip(hidden)
        .filter_map(|((file, sample), hidden)| {
            let next = sample?;
            let diff =
                file.baseline
                    .apply(next, &file.label, hidden || privacy.saturated, privacy)?;
            let edit = Edit {
                path: file.label.clone(),
                diff,
            };
            let data = serde_json::to_string(&edit).ok()?;
            public_marker(&format!("{EDIT_PREFIX}{data}"), redactor)
        })
        .collect()
}

struct Scan {
    generation: u64,
    finish: bool,
}

struct Changes {
    generation: u64,
    markers: Vec<String>,
}

pub struct Watcher {
    sender: SyncSender<Scan>,
    receiver: Receiver<Changes>,
    worker: JoinHandle<()>,
    generation: u64,
    active_generation: Arc<AtomicU64>,
    next_scan: Instant,
}

impl Watcher {
    pub fn start(paths: &[PathBuf], redactor: Redactor) -> Result<Self> {
        if paths.len() > MAX_FILES {
            return Err("Select no more than eight text files to watch".into());
        }
        let cwd = env::current_dir()?;
        let mut files: Vec<WatchedFile> = Vec::new();
        for path in paths {
            let source = cwd.join(path);
            if files.iter().any(|entry| entry.source == source) {
                continue;
            }
            let baseline = snapshot(&source, &redactor)
                .map_err(|error| format!("Cannot watch {} ({error})", path.display()))?;
            let label = file_label(&source, &cwd, &files, &redactor);
            files.push(WatchedFile {
                source,
                label,
                baseline: Snapshot::new(baseline),
                pending_private_baseline: false,
            });
        }
        let (sender, jobs) = mpsc::sync_channel::<Scan>(1);
        let (changes, receiver) = mpsc::channel::<Changes>();
        let active_generation = Arc::new(AtomicU64::new(0));
        let worker_generation = Arc::clone(&active_generation);
        let worker = thread::spawn(move || {
            let mut generation = 0;
            let mut privacy = PrivateText::default();
            for scan in jobs {
                if worker_generation.load(Ordering::SeqCst) != scan.generation {
                    continue;
                }
                let samples = files
                    .iter()
                    .map(|file| snapshot(&file.source, &redactor).ok())
                    .collect();
                // A scan started in public may complete after a gap begins.
                // A stale sample cannot update the baseline.
                if worker_generation.load(Ordering::SeqCst) != scan.generation {
                    continue;
                }
                if generation != scan.generation {
                    generation = scan.generation;
                    for file in &mut files {
                        file.pending_private_baseline = true;
                    }
                }
                let markers = inspect_samples(&mut files, samples, &mut privacy, &redactor);
                if changes
                    .send(Changes {
                        generation,
                        markers,
                    })
                    .is_err()
                    || scan.finish
                {
                    break;
                }
            }
        });
        Ok(Self {
            sender,
            receiver,
            worker,
            generation: 0,
            active_generation,
            next_scan: Instant::now() + SCAN_INTERVAL,
        })
    }

    pub fn gap(&mut self) {
        self.generation = self.generation.saturating_add(1);
        self.active_generation
            .store(self.generation, Ordering::SeqCst);
        self.next_scan = Instant::now();
    }

    pub fn poll(&mut self) -> Vec<String> {
        let now = Instant::now();
        if now >= self.next_scan {
            let _ = self.sender.try_send(Scan {
                generation: self.generation,
                finish: false,
            });
            self.next_scan = now + SCAN_INTERVAL;
        }
        collect(self.generation, &self.receiver)
    }

    pub fn finish(self) -> Result<Vec<String>> {
        self.sender
            .send(Scan {
                generation: self.generation,
                finish: true,
            })
            .map_err(|_| "File watcher stopped before its final snapshot")?;
        self.worker
            .join()
            .map_err(|_| "File watcher stopped unexpectedly")?;
        Ok(collect(self.generation, &self.receiver))
    }
}

fn collect(generation: u64, receiver: &Receiver<Changes>) -> Vec<String> {
    receiver
        .try_iter()
        .filter(|changes| changes.generation == generation)
        .flat_map(|changes| changes.markers)
        .collect()
}

fn snapshot(path: &Path, redactor: &Redactor) -> Result<FileText> {
    let file = open_without_links(path)?;
    let before = file.metadata()?;
    if !before.is_file() || before.len() > MAX_FILE_BYTES {
        return Err("Only regular text files of at most 64 KiB can be watched".into());
    }
    let mut text = String::new();
    (&file).take(MAX_FILE_BYTES + 1).read_to_string(&mut text)?;
    let after = file.metadata()?;
    if before.len() != after.len() || before.modified()? != after.modified()? {
        return Err("The file changed during the snapshot".into());
    }
    if text.len() as u64 > MAX_FILE_BYTES
        || text
            .chars()
            .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\r' | '\t'))
    {
        return Err("The watched file is too large or contains binary data".into());
    }
    Ok(FileText::new(text, redactor))
}

fn open_without_links(path: &Path) -> io::Result<File> {
    let mut components = path.components().peekable();
    if components.next() != Some(Component::RootDir) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "expected an absolute path",
        ));
    }
    let mut directory = File::open("/")?;
    while let Some(component) = components.next() {
        let name = CString::new(component.as_os_str().as_bytes()).map_err(|_| {
            io::Error::new(io::ErrorKind::InvalidInput, "path contains a null byte")
        })?;
        let mut flags = libc::O_RDONLY | libc::O_CLOEXEC | libc::O_NOFOLLOW | libc::O_NONBLOCK;
        if components.peek().is_some() {
            flags |= libc::O_DIRECTORY;
            // Traversal needs search permission, even on a directory we cannot list.
            #[cfg(target_os = "linux")]
            {
                flags |= libc::O_PATH;
            }
        }
        // Open each component relative to the already-open parent. This also
        // rejects an intermediate directory replaced by a symlink.
        let fd = unsafe { libc::openat(directory.as_raw_fd(), name.as_ptr(), flags) };
        if fd < 0 {
            return Err(io::Error::last_os_error());
        }
        directory = unsafe { File::from_raw_fd(fd) };
    }
    Ok(directory)
}

fn file_label(source: &Path, cwd: &Path, files: &[WatchedFile], redactor: &Redactor) -> String {
    let candidate = source
        .strip_prefix(cwd)
        .ok()
        .and_then(Path::to_str)
        .filter(|label| valid_label(label))
        .or_else(|| {
            source
                .file_name()
                .and_then(|name| name.to_str())
                .filter(|label| valid_label(label))
        });
    candidate
        .filter(|label| redactor.text(label) == *label)
        .filter(|label| !files.iter().any(|file| file.label == *label))
        .map(str::to_owned)
        .unwrap_or_else(|| {
            (1..)
                .map(|index| format!("watched-file-{index}"))
                .find(|label| !files.iter().any(|file| file.label == *label))
                .expect("there are fewer than nine watched files")
        })
}

fn valid_label(label: &str) -> bool {
    !label.is_empty()
        && label.len() <= 240
        && label
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"-_./".contains(&byte))
        && label
            .split('/')
            .all(|part| !matches!(part, "" | "." | ".."))
}

#[derive(Clone, Copy)]
struct Hunk {
    prefix: usize,
    old_end: usize,
    new_end: usize,
}

impl Hunk {
    fn between(old: &[&str], new: &[&str]) -> Self {
        let prefix = old
            .iter()
            .zip(new)
            .take_while(|(left, right)| left == right)
            .count();
        let suffix = old[prefix..]
            .iter()
            .rev()
            .zip(new[prefix..].iter().rev())
            .take_while(|(left, right)| left == right)
            .count();
        Self {
            prefix,
            old_end: old.len() - suffix,
            new_end: new.len() - suffix,
        }
    }
}

fn unified_patch(
    path: &str,
    old: &[&str],
    new: &[&str],
    private: &[bool],
    hunk: Hunk,
) -> Option<String> {
    let Hunk {
        prefix,
        old_end: old_change_end,
        new_end: new_change_end,
    } = hunk;
    let preceding = private[..prefix]
        .iter()
        .rev()
        .take(3)
        .take_while(|flag| !**flag)
        .count();
    let start = prefix - preceding;
    let context = private[old_change_end..]
        .iter()
        .take(3)
        .take_while(|flag| !**flag)
        .count();
    let old_count = old_change_end + context - start;
    let new_count = new_change_end + context - start;
    let old_start = if old_count == 0 { start } else { start + 1 };
    let new_start = if new_count == 0 { start } else { start + 1 };
    let mut patch = format!(
        "--- a/{path}\n+++ b/{path}\n@@ -{old_start},{old_count} +{new_start},{new_count} @@\n"
    );
    for (lines, prefix) in [
        (&old[start..prefix], ' '),
        (&old[prefix..old_change_end], '-'),
        (&new[prefix..new_change_end], '+'),
        (&old[old_change_end..old_change_end + context], ' '),
    ] {
        for line in lines {
            let _ = write!(patch, "{prefix}{line}");
            if !line.ends_with('\n') {
                patch.push_str("\n\\ No newline at end of file\n");
            }
            if patch.len() > MAX_PATCH_BYTES {
                return None;
            }
        }
    }
    Some(patch)
}

pub fn public_marker(data: &str, redactor: &Redactor) -> Option<String> {
    let edit: Edit = serde_json::from_str(data.strip_prefix(EDIT_PREFIX)?).ok()?;
    // The local watcher has already scrubbed the two file snapshots. Recheck
    // parsed marker fields, and drop a patch if applying the current policy
    // would alter or break its structure.
    if !valid_label(&edit.path)
        || edit.diff.len() > MAX_PATCH_BYTES
        || redactor.text(&edit.path) != edit.path
        || redactor.text(&edit.diff) != edit.diff
    {
        return None;
    }
    serde_json::to_string(&edit)
        .ok()
        .map(|json| format!("{EDIT_PREFIX}{json}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text(raw: &str) -> FileText {
        FileText::new(raw.to_owned(), &Redactor::default())
    }

    fn watched(label: &str, raw: &str) -> WatchedFile {
        WatchedFile {
            source: label.into(),
            label: label.to_owned(),
            baseline: Snapshot::new(text(raw)),
            pending_private_baseline: false,
        }
    }

    fn literal_redactor(case: &str) -> Redactor {
        use std::{fs, io::Write as _};

        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                let _ = fs::remove_file(&self.0);
            }
        }

        let path = env::temp_dir().join(format!(
            "autodocs-watch-redaction-{case}-{}-{}",
            std::process::id(),
            crate::state::epoch_ms(),
        ));
        let mut file = crate::state::create_private(&path).unwrap();
        let scratch = Scratch(path);
        file.write_all(b"tag-example\n").unwrap();
        Redactor::load(Some(&scratch.0)).unwrap()
    }

    #[test]
    fn unified_patch_retains_context_and_missing_newline_marker() {
        let mut initial = Snapshot::new(text("before\ndiscarded"));
        let privacy = PrivateText::default();
        let diff = initial
            .apply(text("before\ninserted\n"), "src/file", false, &privacy)
            .unwrap();
        assert_eq!(diff, "--- a/src/file\n+++ b/src/file\n@@ -1,2 +1,2 @@\n before\n-discarded\n\\ No newline at end of file\n+inserted\n");
    }

    #[test]
    fn diff_redaction_is_checked_as_fields_on_the_wire() {
        let marker = format!(
            "{EDIT_PREFIX}{}",
            serde_json::json!({
                "path": "config.env", "diff": "--- a/config.env\n+++ b/config.env\n+password=example\n"
            })
        );
        assert!(public_marker(&marker, &Redactor::default()).is_none());
        let safe = format!(
            "{EDIT_PREFIX}{}",
            serde_json::json!({
                "path": "config.env", "diff": "--- a/config.env\n+++ b/config.env\n+[redacted]\n"
            })
        );
        assert!(public_marker(&safe, &Redactor::default()).is_some());
    }

    #[test]
    fn invalidation_discards_patches_computed_before_a_private_gap() {
        let (sender, receiver) = mpsc::channel();
        sender
            .send(Changes {
                generation: 0,
                markers: vec!["old patch".into()],
            })
            .unwrap();
        sender
            .send(Changes {
                generation: 2,
                markers: vec!["new patch".into()],
            })
            .unwrap();
        assert_eq!(collect(2, &receiver), vec!["new patch".to_owned()]);
    }

    #[test]
    fn private_lines_are_neither_patch_context_nor_public_replacements() {
        let mut files = [watched("file", "first\nold\nlast\n")];
        files[0].pending_private_baseline = true;
        let mut privacy = PrivateText::default();
        let redactor = Redactor::default();
        assert!(inspect_samples(
            &mut files,
            vec![Some(text("first\nprivate value\nlast\n"))],
            &mut privacy,
            &redactor,
        )
        .is_empty());
        let patches = inspect_samples(
            &mut files,
            vec![Some(text("first\nprivate value\nchanged\n"))],
            &mut privacy,
            &redactor,
        );
        assert_eq!(patches.len(), 1);
        assert!(patches[0].contains("+changed"));
        assert!(!patches[0].contains("private value"));
        assert!(inspect_samples(
            &mut files,
            vec![Some(text("first\nprivate value extended\nchanged\n"))],
            &mut privacy,
            &redactor,
        )
        .is_empty());
    }

    #[test]
    fn watches_share_private_values_even_when_the_copy_has_prefixes_and_suffixes() {
        // Put the export first to ensure privacy does not depend on scan order.
        let mut files = [
            watched("export", "start\n"),
            watched("settings", "password=initial\n"),
            watched("public", "old\n"),
        ];
        for file in &mut files {
            file.pending_private_baseline = true;
        }
        let mut privacy = PrivateText::default();
        let redactor = Redactor::default();
        assert!(inspect_samples(
            &mut files,
            vec![
                Some(text("start\n")),
                Some(text("password=hidden credentials\n")),
                Some(text("old\n"))
            ],
            &mut privacy,
            &redactor,
        )
        .is_empty());
        let patches = inspect_samples(
            &mut files,
            vec![
                Some(text("prefix [hidden credentials] suffix\n")),
                None,
                Some(text("new\n")),
            ],
            &mut privacy,
            &redactor,
        );
        assert_eq!(patches.len(), 1);
        assert!(patches[0].contains("+new"));
        assert!(!patches[0].contains("hidden credentials"));
        assert!(files[0].baseline.private[0]);
    }

    #[test]
    fn literal_redaction_preserves_protection_for_raw_and_already_cleaned_copies() {
        let redactor = literal_redactor("copy");
        let sample = |value: &str| Some(FileText::new(value.to_owned(), &redactor));
        let mut files = [
            watched("raw-export", "initial\n"),
            watched("clean-export", "initial\n"),
            watched("source", "private budget details [redacted]\n"),
            watched("public", "old\n"),
        ];
        for file in &mut files {
            file.pending_private_baseline = true;
        }

        let mut privacy = PrivateText::default();
        let private = "private budget details tag-example\n";
        assert!(inspect_samples(
            &mut files,
            vec![
                sample("initial\n"),
                sample("initial\n"),
                sample(private),
                sample("old\n")
            ],
            &mut privacy,
            &redactor,
        )
        .is_empty());
        assert!(privacy.contains(private));
        assert!(privacy.contains("private budget details [redacted]"));

        let patches = inspect_samples(
            &mut files,
            vec![
                sample(private),
                sample("copy: private budget details [redacted] (archived)\n"),
                None,
                sample("new\n"),
            ],
            &mut privacy,
            &redactor,
        );
        assert_eq!(patches.len(), 1);
        assert!(patches[0].contains("+new"));
        assert!(!patches[0].contains("private budget details"));
        assert!(files[0].baseline.private[0] && files[1].baseline.private[0]);
    }

    #[test]
    fn raw_line_matches_suppress_changed_and_context_lines_after_literal_redaction() {
        let redactor = literal_redactor("context");
        let sample = |value: &str| FileText::new(value.to_owned(), &redactor);
        let mut privacy = PrivateText::default();
        privacy.remember("private budget details tag-example");
        privacy.refresh(0);

        let baseline = Snapshot::new(sample("unrelated line\n"));
        assert!(baseline.touches_private(&sample("private budget details tag-example\n"), &privacy));
        let mut context = Snapshot::new(sample("private budget details tag-example\nold\n"));
        let patch = context
            .apply(
                sample("private budget details tag-example\nnew\n"),
                "public",
                false,
                &privacy,
            )
            .unwrap();
        assert!(patch.contains("+new"));
        assert!(!patch.contains("private budget details"));
    }

    #[test]
    fn transient_public_failure_preserves_the_previous_baseline() {
        let mut files = [watched("file", "original\n")];
        let mut privacy = PrivateText::default();
        let redactor = Redactor::default();
        assert!(inspect_samples(&mut files, vec![None], &mut privacy, &redactor).is_empty());
        assert_eq!(files[0].baseline.text.clean, "original\n");
        let patches = inspect_samples(
            &mut files,
            vec![Some(text("replacement\n"))],
            &mut privacy,
            &redactor,
        );
        assert_eq!(patches.len(), 1);
        assert!(patches[0].contains("-original"));
        assert!(patches[0].contains("+replacement"));
    }

    #[test]
    fn unreadable_private_baseline_holds_back_other_files_until_the_scan_recovers() {
        let mut files = [watched("export", "empty\n"), watched("source", "old\n")];
        for file in &mut files {
            file.pending_private_baseline = true;
        }
        let mut privacy = PrivateText::default();
        let redactor = Redactor::default();
        assert!(inspect_samples(
            &mut files,
            vec![Some(text("empty\n")), None],
            &mut privacy,
            &redactor,
        )
        .is_empty());
        assert!(files[1].pending_private_baseline);
        assert_eq!(files[1].baseline.text.clean, "old\n");
        assert!(inspect_samples(
            &mut files,
            vec![Some(text("prefix private value suffix\n")), None],
            &mut privacy,
            &redactor,
        )
        .is_empty());
        assert_eq!(files[0].baseline.text.clean, "empty\n");
        assert!(inspect_samples(
            &mut files,
            vec![
                Some(text("prefix private value suffix\n")),
                Some(text("private value\n"))
            ],
            &mut privacy,
            &redactor,
        )
        .is_empty());
        assert!(!files[1].pending_private_baseline);
        assert!(files[0].baseline.private[0]);
    }

    #[test]
    fn watcher_rejects_a_symlink_in_the_file_or_its_parent_directories() {
        use std::{fs, os::unix::fs::symlink};

        struct Scratch(PathBuf);
        impl Drop for Scratch {
            fn drop(&mut self) {
                for name in ["file-link", "parent-link", "text"] {
                    let _ = fs::remove_file(self.0.join(name));
                }
                let _ = fs::remove_dir(&self.0);
            }
        }

        let root = env::temp_dir()
            .canonicalize()
            .unwrap()
            .join(format!("autodocs-watch-test-{}", std::process::id()));
        fs::create_dir(&root).unwrap();
        let scratch = Scratch(root);
        let path = scratch.0.join("text");
        fs::write(&path, "public text\n").unwrap();
        symlink(&path, scratch.0.join("file-link")).unwrap();
        symlink(&scratch.0, scratch.0.join("parent-link")).unwrap();
        let redactor = Redactor::default();
        assert!(snapshot(&scratch.0.join("file-link"), &redactor).is_err());
        assert!(snapshot(&scratch.0.join("parent-link/text"), &redactor).is_err());
        assert_eq!(snapshot(&path, &redactor).unwrap().clean, "public text\n");
    }
}

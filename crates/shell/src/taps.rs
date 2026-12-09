//! One run's output that never reaches its own stdout (what crosses its
//! pipes, what it redirects into files), readable during and after the run.
//!
//! `cargo build 2>&1 | tail -5` shows nothing until `cargo` exits: `tail`
//! holds its input back. With [`PipeTaps`] on a run (see
//! [`ShellRunOptions::pipe_taps`](crate::ShellRunOptions)), every `|` the run
//! spawns is mirrored through the engine's pipe tap
//! ([`crate::bash::Host::pipe_tap`]), and the bytes `cargo` has
//! written so far stay readable here as stream 1.
//!
//! `cargo build > build.log 2>&1` prints nothing at all. The tap is told of
//! every regular file a redirection opens for writing
//! ([`crate::bash::PipeTap::file`]) and lists it as a stream too, read from
//! the file itself: nothing is copied.
//!
//! On a run that also folds a [`RunTrace`](crate::bash::trace::RunTrace),
//! each stream names its writer's node in the trace
//! ([`PipeStreamInfo::node`]): the run links the two through
//! [`PipeTaps::open_pipe`] and [`PipeTaps::add_file`]. Without a trace (the
//! [`PipeTap`] impl) streams name none.

use std::{
	collections::VecDeque,
	fs::{self, File},
	io,
	path::{Path, PathBuf},
	sync::Arc,
	time::SystemTime,
};

use bstr::{BStr, ByteSlice};
use parking_lot::Mutex;

use crate::bash::{PipeMirror, PipeTap, TapSite, trace::viz::model::NodeKey};

/// Bytes kept per stream: its most recent output.
const RETAINED_BYTES: usize = 1 << 20;
/// Streams one run keeps, open and finished together; pipes past this many
/// open ones stay untapped.
const MAX_STREAMS: usize = 16;
/// Finished streams one run keeps, newest first, so a loop of short
/// pipelines (`for f in *; do cat "$f" | wc -l; done`) holds a few, not all.
const MAX_FINISHED_STREAMS: usize = 4;
/// Redirected files one run keeps, newest first, so a loop writing a file per
/// item (`for f in *; do sort "$f" > "$f.sorted"; done`) holds a few.
const MAX_FILES: usize = 8;

/// One file scan indexes at most this many new bytes.
const SCAN_BUDGET: u64 = 64 << 20;
const INDEX_STRIDE: u64 = 1024;
const IO_CHUNK: usize = 32 << 10;

/// What produced a stream.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StreamKind {
	/// The background unit's own captured stdout and stderr.
	Output,
	/// Bytes crossing a pipeline.
	Pipe,
	/// A command's redirected output.
	File,
}

/// The tapped pipes and redirected files of one shell run, numbered together
/// from 1 in the order the run opened them.
#[derive(Default)]
pub struct PipeTaps {
	inner: Mutex<TapsInner>,
}

#[derive(Default)]
struct TapsInner {
	/// Ids handed out so far; the next stream is `opened + 1`.
	opened:  u32,
	streams: Vec<Arc<PipeStream>>,
	/// Files the run redirected output into, oldest first.
	files:   Vec<Arc<FileStream>>,
	/// [`PipeTaps::end`] was called: the run writes its files no more.
	ended:   bool,
}

/// One opened file generation, not a path to reopen on each read.
struct FileStream {
	id:      u32,
	command: String,
	path:    PathBuf,
	node:    Option<NodeKey>,
	handle:  Arc<File>,
	/// Absolute file offset of stream byte 0.
	base:    u64,
	index:   Mutex<FileIndex>,
}

#[derive(Default)]
struct FileIndex {
	/// Stream-relative offset of the next byte to index.
	indexed:    u64,
	lfs:        u64,
	last_start: u64,
	binary:     bool,
	/// Start offsets of lines 1025, 2049, … (line 1 always starts at 0).
	sparse:     Vec<u64>,
	/// Recent starts, including the incomplete line (if any).
	recent:     VecDeque<u64>,
	closed:     Option<ClosedFile>,
	/// Byte boundary at end of the run. A later append must not change a
	/// fragment already published as the final complete line.
	sealed:     Option<(u64, SystemTime)>,
}

/// The old inode survives a rename, but not a truncate in place.
struct ClosedFile {
	next:     u32,
	size:     u64,
	modified: SystemTime,
	readable: bool,
}

/// One tapped pipe: the producing and consuming stages and the tail of what
/// crossed it.
pub struct PipeStream {
	id:       u32,
	producer: String,
	consumer: String,
	node:     Option<NodeKey>,
	state:    Mutex<StreamState>,
}

struct StreamState {
	/// Absolute byte offsets of line starts not yet evicted (including EOF after
	/// an LF).
	starts:     VecDeque<u64>,
	lfs:        u64,
	last_start: u64,
	binary:     bool,
	/// The last [`RETAINED_BYTES`] bytes written.
	tail:       VecDeque<u8>,
	/// Every byte ever written, retained or not.
	total:      u64,
	open:       bool,
	/// When the last bytes were written; when the pipe opened before any.
	modified:   SystemTime,
}

/// A tapped pipe or redirected file as [`PipeTaps::list`] reports it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipeStreamInfo {
	pub id:              u32,
	/// Source text of the stage writing into the pipe, or of the command
	/// whose redirection opened the file.
	pub producer:        String,
	/// Source text of the stage reading from the pipe, or the file's
	/// absolute path.
	pub consumer:        String,
	/// Bytes written so far, including those no longer retained; a file's
	/// size excluding bytes that predate an append.
	pub total:           u64,
	/// Whether bytes may still arrive; for a file, whether the run goes on.
	pub open:            bool,
	/// Job output, pipeline, or redirected file.
	pub kind:            StreamKind,
	/// Absolute watermark of complete lines.
	pub lines:           u64,
	/// A trailing fragment has not completed yet.
	pub partial:         bool,
	/// Smallest line whose start is retained.
	pub first_kept_line: u64,
	/// At least one byte was NUL.
	pub binary:          bool,
	/// Id of the new file generation, if any.
	pub replaced_by:     Option<u32>,
	/// More file bytes remain to be indexed by a later scan.
	pub indexing_behind: bool,
	/// Trace key of the stage writing into the pipe, or of the command whose
	/// redirection opened the file; `None` without a trace to resolve it in.
	pub node:            Option<NodeKey>,
	/// When it was last written: a pipe's last write (its opening before
	/// any), a file's modification time (the epoch when unreadable).
	pub modified:        SystemTime,
}

/// Retained bytes of one stream, as stream offsets `start..end`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PipeStreamRead {
	pub start: u64,
	pub end:   u64,
	pub data:  Vec<u8>,
	pub open:  bool,
}

/// Complete lines and their absolute positions at the time of a read.
#[derive(Debug, PartialEq, Eq)]
pub struct PipeStreamLines {
	/// Stream number.
	pub id:              u32,
	/// Number of the first returned line.
	pub from:            u64,
	/// Text without LF.
	pub lines:           Vec<String>,
	/// Absolute numbers of clipped lines.
	pub clipped:         Vec<u64>,
	/// First line whose start is retained.
	pub first_kept_line: u64,
	/// Complete line watermark.
	pub total:           u64,
	/// The stream ends in a still-open fragment.
	pub partial:         bool,
	/// Bytes may still arrive.
	pub open:            bool,
	/// Binary streams return no text.
	pub binary:          bool,
}

#[derive(Clone, Copy)]
struct Watermark {
	total:   u64,
	first:   u64,
	partial: bool,
	binary:  bool,
}

impl Watermark {
	fn new(lfs: u64, has_tail: bool, final_bytes: bool, first: u64, binary: bool) -> Self {
		Self {
			total: lfs + u64::from(has_tail && final_bytes),
			first,
			partial: has_tail && !final_bytes,
			binary,
		}
	}

	fn range(self, id: u32, from: u64, max: u32, newest: bool, open: bool) -> PipeStreamLines {
		let mut from = from.max(self.first);
		if newest {
			from = from.max(self.total.saturating_sub(u64::from(max)) + 1);
		}
		PipeStreamLines {
			id,
			from,
			lines: Vec::new(),
			clipped: Vec::new(),
			first_kept_line: self.first,
			total: self.total,
			partial: self.partial,
			open,
			binary: self.binary,
		}
	}
}

impl PipeStreamLines {
	/// `prefix` contains at most `limit` bytes; `cut` means more bytes follow
	/// it.
	fn push(&mut self, mut prefix: &[u8], cut: bool, limit: usize) {
		if cut {
			// A cut through a scalar is not a malformed byte in the source.
			if let Some(chunk) = prefix.utf8_chunks().last()
				&& !chunk.invalid().is_empty()
				&& std::str::from_utf8(chunk.invalid()).is_err_and(|e| e.error_len().is_none())
			{
				prefix = &prefix[..prefix.len() - chunk.invalid().len()];
			}
		}
		let mut text = String::from_utf8_lossy(prefix);
		if cut || text.len() > limit {
			self.clipped.push(self.from + self.lines.len() as u64);
			if text.len() > limit {
				let end = text.floor_char_boundary(limit);
				text.to_mut().truncate(end);
			}
		}
		self.lines.push(text.into_owned());
	}
}

impl PipeStream {
	fn new(id: u32, producer: String, consumer: String, node: Option<NodeKey>) -> Arc<Self> {
		Arc::new(Self {
			id,
			producer,
			consumer,
			node,
			state: Mutex::new(StreamState {
				starts:     VecDeque::from([0]),
				lfs:        0,
				last_start: 0,
				binary:     false,
				tail:       VecDeque::new(),
				total:      0,
				open:       true,
				modified:   SystemTime::now(),
			}),
		})
	}

	fn info(&self) -> PipeStreamInfo {
		let state = self.state.lock();
		let mark = state.watermark();
		PipeStreamInfo {
			id:              self.id,
			producer:        self.producer.clone(),
			consumer:        self.consumer.clone(),
			kind:            if self.id == 0 {
				StreamKind::Output
			} else {
				StreamKind::Pipe
			},
			total:           state.total,
			open:            state.open,
			node:            self.node,
			modified:        state.modified,
			lines:           mark.total,
			partial:         mark.partial,
			first_kept_line: mark.first,
			binary:          mark.binary,
			replaced_by:     None,
			indexing_behind: false,
		}
	}
}

impl StreamState {
	fn watermark(&self) -> Watermark {
		Watermark::new(
			self.lfs,
			self.total > self.last_start,
			!self.open,
			self.lfs + 2 - self.starts.len() as u64,
			self.binary,
		)
	}

	fn read_lines(
		&self,
		id: u32,
		from: u64,
		max: u32,
		newest: bool,
		limit: usize,
	) -> PipeStreamLines {
		let mark = self.watermark();
		let mut out = mark.range(id, from, max, newest, self.open);
		if out.binary {
			return out;
		}
		let base = self.total - self.tail.len() as u64;
		let (left, right) = self.tail.as_slices();
		for n in (out.from..=out.total).take(max as usize) {
			let i = (n - mark.first) as usize;
			let start = self.starts[i];
			let end = self.starts.get(i + 1).map_or(self.total, |next| next - 1);
			let cut = end - start > limit as u64;
			let lo = (start - base) as usize;
			let hi = lo + ((end - start) as usize).min(limit);
			if hi <= left.len() {
				out.push(&left[lo..hi], cut, limit);
			} else if lo >= left.len() {
				out.push(&right[lo - left.len()..hi - left.len()], cut, limit);
			} else {
				let mut bytes = Vec::with_capacity(hi - lo);
				bytes.extend_from_slice(&left[lo..]);
				bytes.extend_from_slice(&right[..hi - left.len()]);
				out.push(&bytes, cut, limit);
			}
		}
		out
	}
}

impl PipeTaps {
	#[must_use]
	pub fn new() -> Self {
		Self::default()
	}

	/// Every retained stream, oldest first.
	#[must_use]
	pub fn list(&self) -> Vec<PipeStreamInfo> {
		let (streams, files, ended) = {
			let inner = self.inner.lock();
			(inner.streams.clone(), inner.files.clone(), inner.ended)
		};
		let mut list: Vec<_> = streams.iter().map(|stream| stream.info()).collect();
		list.extend(files.iter().map(|file| file.info(ended)));
		list.sort_unstable_by_key(|stream| stream.id);
		list
	}

	/// Index new file bytes before listing line watermarks.
	pub fn scan(&self) -> Vec<PipeStreamInfo> {
		let files = self.inner.lock().files.clone();
		let mut budget = SCAN_BUDGET;
		for (i, file) in files.iter().enumerate() {
			budget -= self.index_file(file, budget / (files.len() - i) as u64);
		}
		self.list()
	}

	/// Complete lines from `from`, clamped to retention; `newest` selects the
	/// last `max`.
	pub fn read_lines(
		&self,
		id: u32,
		from: u64,
		max: u32,
		newest: bool,
		max_line_bytes: u32,
	) -> Option<PipeStreamLines> {
		let inner = self.inner.lock();
		if let Some(stream) = inner.streams.iter().find(|stream| stream.id == id).cloned() {
			drop(inner);
			return Some(stream.state.lock().read_lines(
				id,
				from,
				max,
				newest,
				max_line_bytes as usize,
			));
		}
		let file = inner.files.iter().find(|file| file.id == id)?.clone();
		drop(inner);
		self.index_file(&file, SCAN_BUDGET);
		let ended = self.inner.lock().ended;
		Some(file.read_lines(ended, from, max, newest, max_line_bytes as usize))
	}

	fn index_file(&self, file: &FileStream, budget: u64) -> u64 {
		let mut index = file.index.lock();
		let (size, modified) = file.metadata(&index);
		if index.closed.is_none() && size < file.base + index.indexed {
			let next = {
				let mut inner = self.inner.lock();
				// A scan's snapshot can outlive an evicted stream. Don't resurrect
				// it.
				if !inner.files.iter().any(|entry| entry.id == file.id) {
					return 0;
				}
				inner.insert_file(
					file.command.clone(),
					file.path.clone(),
					file.node,
					Arc::clone(&file.handle),
					0,
				)
			};
			index.closed = Some(ClosedFile {
				next: next.id,
				size: file.base + index.indexed,
				modified,
				readable: false,
			});
			drop(index);
			return self.index_file(&next, budget);
		}
		let end = size
			.saturating_sub(file.base)
			.min(index.indexed.saturating_add(budget));
		if index.indexed >= end || index.closed.as_ref().is_some_and(|old| !old.readable) {
			return 0;
		}
		let mut bytes = 0;
		#[expect(
			clippy::large_stack_arrays,
			reason = "one 32 KiB read buffer per call; no heap allocation per tail read"
		)]
		let mut buf = [0; IO_CHUNK];
		while index.indexed < end {
			let want = (end - index.indexed).min(IO_CHUNK as u64) as usize;
			let Ok(n) = read_at(&file.handle, &mut buf[..want], file.base + index.indexed) else {
				break;
			};
			if n == 0 {
				break;
			}
			index.extend(&buf[..n]);
			bytes += n as u64;
			// A synchronous listing or another incremental scan need not wait for
			// the entire budget, even in a dense multi-megabyte log.
			drop(index);
			index = file.index.lock();
			if index.closed.as_ref().is_some_and(|old| !old.readable) {
				break;
			}
		}
		bytes
	}

	/// Install stream 0 when starting a unit, before opening its pipelines.
	/// Its ring allocates only when bytes arrive.
	pub fn open_output(&self) -> Arc<dyn PipeMirror> {
		let mut inner = self.inner.lock();
		if let Some(stream) = inner.streams.first().filter(|stream| stream.id == 0) {
			return stream.clone();
		}
		let stream = PipeStream::new(0, String::new(), String::new(), None);
		inner.streams.insert(0, Arc::clone(&stream));
		stream
	}

	/// The run ended: its redirected files report closed from now on. Pipes
	/// close on their own, when their last writer or reader goes.
	pub fn end(&self) {
		let files = {
			let mut inner = self.inner.lock();
			if inner.ended {
				return;
			}
			inner.ended = true;
			inner.files.clone()
		};
		for file in files {
			let mut index = file.index.lock();
			if index.closed.is_none() {
				index.sealed = Some(file.metadata(&index));
			}
		}
	}

	/// Retained bytes of stream `id` from stream offset `from` on (clamped to
	/// what is still retained), or all of them without `from`. `None` for an
	/// id this run never opened or no longer keeps.
	///
	/// A file's retained bytes are its last [`RETAINED_BYTES`]; a `from` past
	/// its end means it was rewritten since, and reads them all again. A file
	/// that is gone or unreadable reads as empty.
	#[must_use]
	pub fn read(&self, id: u32, from: Option<u64>) -> Option<PipeStreamRead> {
		let stream = {
			let inner = self.inner.lock();
			if let Some(file) = inner.files.iter().find(|file| file.id == id) {
				let (file, ended) = (Arc::clone(file), inner.ended);
				drop(inner);
				return Some(file.read_bytes(from, ended));
			}
			inner
				.streams
				.iter()
				.find(|stream| stream.id == id)
				.cloned()?
		};
		let state = stream.state.lock();
		let retained_from = state.total - state.tail.len() as u64;
		let start = from.map_or(retained_from, |from| from.clamp(retained_from, state.total));
		let skip = usize::try_from(start - retained_from).unwrap_or(usize::MAX);
		Some(PipeStreamRead {
			start,
			end: state.total,
			data: state.tail.iter().skip(skip).copied().collect(),
			open: state.open,
		})
	}

	/// Tap a new pipe from stage `producer` to stage `consumer` (their source
	/// text), written by the trace node `node`: [`PipeTap::open`] with the
	/// writer's node already resolved. `None` once every slot is taken by an
	/// open stream.
	pub fn open_pipe(
		&self,
		producer: &BStr,
		consumer: &BStr,
		node: Option<NodeKey>,
	) -> Option<Arc<dyn PipeMirror>> {
		let mut inner = self.inner.lock();
		let mut finished = inner
			.streams
			.iter()
			.filter(|stream| stream.id != 0 && !stream.state.lock().open)
			.count();
		// Make room by dropping the oldest finished streams: a slot for the new
		// stream, and room for it to finish without exceeding
		// MAX_FINISHED_STREAMS.
		while finished > 0 && (inner.streams.len() >= MAX_STREAMS || finished >= MAX_FINISHED_STREAMS)
		{
			let oldest = inner
				.streams
				.iter()
				.position(|stream| stream.id != 0 && !stream.state.lock().open)?;
			inner.streams.remove(oldest);
			finished -= 1;
		}
		if inner.streams.len() >= MAX_STREAMS {
			return None;
		}
		inner.opened += 1;
		let stream = PipeStream::new(inner.opened, producer.to_string(), consumer.to_string(), node);
		inner.streams.push(Arc::clone(&stream));
		Some(stream)
	}

	/// List the regular file at the absolute `path` that a redirection of
	/// `command` (its source text), trace node `node`, opened:
	/// [`PipeTap::file`] with the writer's node already resolved. A path
	/// opened again for append stays the same stream unless replaced.
	pub fn add_file(&self, command: &BStr, path: &BStr, append: bool, node: Option<NodeKey>) {
		let path = path.to_path_lossy();
		// Avoid opening a fifo for reading, which could block the VM.
		if !fs::metadata(&path).is_ok_and(|m| m.is_file()) {
			return;
		}
		let Ok(handle) = open_regular(&path) else {
			return;
		};
		let Ok(meta) = handle.metadata() else { return };
		if !meta.is_file() {
			return;
		}
		let base = if append { meta.len() } else { 0 };
		let handle = Arc::new(handle);
		loop {
			let mut inner = self.inner.lock();
			let Some(previous) = inner.files.iter().rev().find(|f| f.path == *path).cloned() else {
				inner.insert_file(command.to_string(), path.into_owned(), node, handle, base);
				return;
			};
			drop(inner);
			let mut index = previous.index.lock();
			// A scan already rotated this generation; inspect its successor.
			if index.closed.is_some() {
				continue;
			}
			let same = same_file(&previous.handle, &handle);
			let (old_size, modified) = previous.metadata(&index);
			if same && append && old_size >= previous.base + index.indexed {
				return;
			}
			let next = self.inner.lock().insert_file(
				command.to_string(),
				path.into_owned(),
				node,
				handle,
				if same { 0 } else { base },
			);
			index.closed = Some(ClosedFile {
				next: next.id,
				size: if same {
					previous.base + index.indexed
				} else {
					old_size
				},
				modified,
				readable: !same,
			});
			return;
		}
	}
}

impl TapsInner {
	fn insert_file(
		&mut self,
		command: String,
		path: PathBuf,
		node: Option<NodeKey>,
		handle: Arc<File>,
		base: u64,
	) -> Arc<FileStream> {
		if self.files.len() >= MAX_FILES {
			self.files.remove(0);
		}
		self.opened += 1;
		let sealed = self.ended.then(|| {
			handle
				.metadata()
				.map_or((base, SystemTime::UNIX_EPOCH), |meta| {
					(meta.len(), meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))
				})
		});
		let file = Arc::new(FileStream {
			id: self.opened,
			command,
			path,
			node,
			handle,
			base,
			index: Mutex::new(FileIndex { sealed, ..FileIndex::default() }),
		});
		self.files.push(Arc::clone(&file));
		file
	}
}

impl FileIndex {
	fn extend(&mut self, bytes: &[u8]) {
		self.binary = self.binary || bytes.contains(&0);
		for pos in bytes.find_iter(b"\n") {
			self.lfs += 1;
			self.last_start = self.indexed + pos as u64 + 1;
			if self.lfs.is_multiple_of(INDEX_STRIDE) {
				self.sparse.push(self.last_start);
			}
			if self.recent.len() == INDEX_STRIDE as usize {
				self.recent.pop_front();
			}
			self.recent.push_back(self.last_start);
		}
		self.indexed += bytes.len() as u64;
	}

	/// A known start at or before `line`. The most recent page needs no LF
	/// search.
	fn checkpoint(&self, line: u64) -> (u64, u64) {
		let first = self.lfs + 2 - self.recent.len() as u64;
		if line >= first {
			return (line, self.recent[(line - first) as usize]);
		}
		let page = (line - 1) / INDEX_STRIDE;
		(
			page * INDEX_STRIDE + 1,
			if page == 0 {
				0
			} else {
				self.sparse[page as usize - 1]
			},
		)
	}

	fn watermark(&self, size: u64, open: bool) -> Watermark {
		Watermark::new(
			self.lfs,
			self.indexed > self.last_start,
			!open && self.indexed >= size,
			1,
			self.binary,
		)
	}
}

impl FileStream {
	/// The pinned handle, not the current occupant of `path`, owns these bytes.
	fn metadata(&self, index: &FileIndex) -> (u64, SystemTime) {
		if let Some(old) = &index.closed {
			return (old.size, old.modified);
		}
		let fallback = index
			.sealed
			.unwrap_or((self.base + index.indexed, SystemTime::UNIX_EPOCH));
		self.handle.metadata().map_or(fallback, |meta| {
			let size = meta.len();
			if let Some(sealed) = index.sealed
				&& size >= sealed.0
			{
				return sealed;
			}
			(size, meta.modified().unwrap_or(SystemTime::UNIX_EPOCH))
		})
	}

	fn info(&self, ended: bool) -> PipeStreamInfo {
		let index = self.index.lock();
		let (size, modified) = self.metadata(&index);
		let total = size.saturating_sub(self.base);
		let open = !ended && index.closed.is_none();
		let mark = index.watermark(total, open);
		PipeStreamInfo {
			id: self.id,
			producer: self.command.clone(),
			consumer: native_path(&self.path),
			total,
			open,
			kind: StreamKind::File,
			node: self.node,
			modified,
			lines: mark.total,
			partial: mark.partial,
			first_kept_line: 1,
			binary: mark.binary,
			replaced_by: index.closed.as_ref().map(|old| old.next),
			indexing_behind: index.indexed < total,
		}
	}

	fn read_bytes(&self, from: Option<u64>, ended: bool) -> PipeStreamRead {
		let index = self.index.lock();
		let open = !ended && index.closed.is_none();
		let total = self.metadata(&index).0.saturating_sub(self.base);
		if index.closed.as_ref().is_some_and(|old| !old.readable) {
			return PipeStreamRead { start: total, end: total, data: Vec::new(), open };
		}
		drop(index);
		let oldest = total.saturating_sub(RETAINED_BYTES as u64);
		let start = from.filter(|n| *n <= total).unwrap_or(oldest).max(oldest);
		let mut data = vec![0; (total - start) as usize];
		let mut read = 0;
		while read < data.len() {
			let Ok(n) = read_at(&self.handle, &mut data[read..], self.base + start + read as u64)
			else {
				break;
			};
			if n == 0 {
				break;
			}
			read += n;
		}
		data.truncate(read);
		PipeStreamRead { start, end: start + read as u64, data, open }
	}

	fn read_lines(
		&self,
		ended: bool,
		from: u64,
		max: u32,
		newest: bool,
		limit: usize,
	) -> PipeStreamLines {
		let index = self.index.lock();
		let open = !ended && index.closed.is_none();
		let size = self.metadata(&index).0.saturating_sub(self.base);
		let mark = index.watermark(size, open);
		let mut out = mark.range(self.id, from, max, newest, open);
		if max == 0
			|| out.binary
			|| out.from > out.total
			|| index.closed.as_ref().is_some_and(|old| !old.readable)
		{
			return out;
		}
		let (mut line, mut pos) = index.checkpoint(out.from);
		let end = index.indexed;
		let final_fragment = mark.total > index.lfs;
		// Keep neither the generation nor the registry locked across historical
		// reads: listing and observing another watermark remain synchronous.
		drop(index);
		#[expect(
			clippy::large_stack_arrays,
			reason = "one 32 KiB read buffer per call; no heap allocation per tail read"
		)]
		let mut buf = [0; IO_CHUNK];
		let mut prefix = Vec::new();
		let mut cut = false;
		let last = out.total.min(out.from.saturating_add(u64::from(max) - 1));
		while pos < end {
			let want = (end - pos).min(IO_CHUNK as u64) as usize;
			let Ok(n) = read_at(&self.handle, &mut buf[..want], self.base + pos) else {
				break;
			};
			if n == 0 {
				break;
			}
			pos += n as u64;
			for part in buf[..n].split_inclusive(|&byte| byte == b'\n') {
				let full = part.last() == Some(&b'\n');
				let content = &part[..part.len() - usize::from(full)];
				if line >= out.from {
					let keep = content.len().min(limit - prefix.len());
					prefix.extend_from_slice(&content[..keep]);
					cut |= keep < content.len();
					if cut && !full {
						// No more of a clipped line will be returned. Recent starts
						// (and sparse checkpoints) let us seek over a giant line
						// rather than reread its discarded body on every tail poll.
						if line == last {
							out.push(&prefix, true, limit);
							return out;
						}
						let (next, offset) = self.index.lock().checkpoint(line + 1);
						if next == line + 1 && offset >= pos {
							out.push(&prefix, true, limit);
							prefix.clear();
							cut = false;
							line = next;
							pos = offset;
							break;
						}
					}
				}
				if full {
					if line >= out.from {
						out.push(&prefix, cut, limit);
						if line == out.total || out.lines.len() >= max as usize {
							return out;
						}
						prefix.clear();
						cut = false;
					}
					line += 1;
				}
			}
		}
		if pos == end && final_fragment && line == mark.total && line >= out.from {
			out.push(&prefix, cut, limit);
		}
		out
	}
}

#[cfg(unix)]
fn open_regular(path: &Path) -> io::Result<File> {
	use std::os::unix::fs::OpenOptionsExt;
	// A regular path may have become a FIFO between metadata and open.
	File::options()
		.read(true)
		.custom_flags(libc::O_NONBLOCK)
		.open(path)
}

#[cfg(windows)]
fn open_regular(path: &Path) -> io::Result<File> {
	File::open(path)
}

#[cfg(unix)]
fn same_file(a: &File, b: &File) -> bool {
	use std::os::unix::fs::MetadataExt;
	let identity = |f: &File| f.metadata().ok().map(|m| (m.dev(), m.ino()));
	identity(a).zip(identity(b)).is_some_and(|(a, b)| a == b)
}

#[cfg(windows)]
fn same_file(a: &File, b: &File) -> bool {
	use std::{mem::MaybeUninit, os::windows::io::AsRawHandle};

	use windows_sys::Win32::Storage::FileSystem::{
		BY_HANDLE_FILE_INFORMATION, GetFileInformationByHandle,
	};
	let identity = |f: &File| {
		let mut info = MaybeUninit::<BY_HANDLE_FILE_INFORMATION>::uninit();
		// SAFETY: the live file owns this handle; a successful call initializes
		// `info`.
		if unsafe { GetFileInformationByHandle(f.as_raw_handle(), info.as_mut_ptr()) } == 0 {
			return None;
		}
		// SAFETY: the successful call above initialized the output structure.
		let info = unsafe { info.assume_init() };
		Some((info.dwVolumeSerialNumber, info.nFileIndexHigh, info.nFileIndexLow))
	};
	identity(a).zip(identity(b)).is_some_and(|(a, b)| a == b)
}

fn read_at(file: &File, buf: &mut [u8], offset: u64) -> io::Result<usize> {
	loop {
		#[cfg(unix)]
		let read = std::os::unix::fs::FileExt::read_at(file, buf, offset);
		#[cfg(windows)]
		let read = std::os::windows::fs::FileExt::seek_read(file, buf, offset);
		match read {
			Err(e) if e.kind() == io::ErrorKind::Interrupted => {},
			result => return result,
		}
	}
}

/// [`native_path`] on `windows`: the engine joins a relative target onto its
/// cwd with `/`, so a Windows path can carry both separators.
fn native_path_on(path: &Path, windows: bool) -> String {
	let text = path.to_string_lossy();
	if windows && text.contains('/') {
		text.replace('/', "\\")
	} else {
		text.into_owned()
	}
}

/// A redirected file's path as its host spells it. Only the reported text
/// changes; reads always use the handle pinned at tap time.
fn native_path(path: &Path) -> String {
	native_path_on(path, cfg!(windows))
}

/// Streams of a run without a trace: no stream names its writer's node.
impl PipeTap for PipeTaps {
	fn open(&self, producer: TapSite<'_>, consumer: &BStr) -> Option<Arc<dyn PipeMirror>> {
		self.open_pipe(producer.text, consumer, None)
	}

	fn file(&self, command: TapSite<'_>, path: &BStr, append: bool) {
		self.add_file(command.text, path, append, None);
	}
}

impl PipeMirror for PipeStream {
	fn write(&self, bytes: &[u8]) {
		let mut state = self.state.lock();
		let start = state.total;
		state.total += bytes.len() as u64;
		state.modified = SystemTime::now();
		state.binary = state.binary || bytes.contains(&0);
		let oldest = state.total.saturating_sub(RETAINED_BYTES as u64);
		while state.starts.front().is_some_and(|&offset| offset < oldest) {
			state.starts.pop_front();
		}
		for pos in bytes.find_iter(b"\n") {
			state.lfs += 1;
			let next = start + pos as u64 + 1;
			state.last_start = next;
			if next >= oldest {
				state.starts.push_back(next);
			}
		}
		let kept = &bytes[bytes.len().saturating_sub(RETAINED_BYTES)..];
		let overflow = (state.tail.len() + kept.len()).saturating_sub(RETAINED_BYTES);
		state.tail.drain(..overflow);
		state.tail.extend(kept);
	}

	fn close(&self) {
		self.state.lock().open = false;
	}
}

impl std::fmt::Debug for PipeTaps {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		let inner = self.inner.lock();
		f.debug_struct("PipeTaps")
			.field("streams", &inner.streams.len())
			.field("files", &inner.files.len())
			.finish()
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	fn finish(taps: &PipeTaps, bytes: &[u8]) -> u32 {
		let mirror = taps
			.open_pipe(BStr::new("producer"), BStr::new("consumer"), None)
			.expect("a free slot");
		mirror.write(bytes);
		mirror.close();
		taps.list().last().expect("the stream just opened").id
	}

	// Failure mode: a long-running producer grows the retained copy without
	// bound, or a reader resuming from its last offset gets bytes twice.
	#[test]
	fn keeps_the_newest_bytes_and_resumes_from_an_offset() {
		let taps = PipeTaps::new();
		let mirror = taps
			.open_pipe(BStr::new("yes"), BStr::new("head"), None)
			.expect("a free slot");
		mirror.write(&vec![b'a'; RETAINED_BYTES]);
		mirror.write(b"tail");

		let all = taps.read(1, None).expect("stream 1");
		assert_eq!(all.start, 4);
		assert_eq!(all.end, RETAINED_BYTES as u64 + 4);
		assert_eq!(all.data.len(), RETAINED_BYTES);
		assert!(all.data.ends_with(b"tail"));
		assert!(all.open);

		let since = taps.read(1, Some(all.end - 2)).expect("stream 1");
		assert_eq!(since.data, b"il");
		// An offset older than the retained bytes starts at the oldest kept.
		assert_eq!(taps.read(1, Some(0)).expect("stream 1").start, 4);
	}

	// A byte ring starting halfway through line 2 must not renumber lines
	// 3 and 4 or let the consumer advance over the pending fifth line.
	#[test]
	fn line_numbers_and_ranges_survive_a_ring_wrap() {
		let taps = PipeTaps::new();
		let mirror = taps.open_output();
		mirror.write(b"old\n");
		mirror.write(&vec![b'x'; RETAINED_BYTES - 13]);
		mirror.write(b"\nkept\ntwo\nfrag");
		let info = &taps.list()[0];
		assert_eq!(
			(info.kind, info.id, info.lines, info.first_kept_line),
			(StreamKind::Output, 0, 4, 3)
		);
		assert!(info.partial);
		let page = taps.read_lines(0, 1, 10, false, 4096).expect("unit output");
		assert_eq!((page.from, page.total, page.first_kept_line), (3, 4, 3));
		assert_eq!(page.lines, ["kept", "two"]);
		let newest = taps
			.read_lines(0, 1, 1, true, 2)
			.expect("last complete line");
		assert_eq!(
			(newest.from, newest.lines, newest.clipped),
			(4, vec![String::from("tw")], vec![4])
		);
		mirror.close();
		let final_line = taps
			.read_lines(0, 5, 1, false, 4096)
			.expect("last fragment");
		assert_eq!((final_line.total, final_line.partial, final_line.open), (5, false, false));
		assert_eq!(final_line.lines, ["frag"]);
	}

	// Cutting inside a multibyte scalar must not display a bogus replacement
	// character, and even an evicted NUL still disqualifies a binary stream.
	#[test]
	fn clipped_utf8_and_evicted_binary_bytes() {
		let taps = PipeTaps::new();
		let mirror = taps.open_output();
		mirror.write("xé\n".as_bytes());
		let line = taps.read_lines(0, 1, 1, false, 2).expect("UTF-8 line");
		assert_eq!(line.lines, ["x"]);
		assert_eq!(line.clipped, [1]);
		mirror.write(b"\0");
		mirror.write(&vec![b'x'; RETAINED_BYTES]);
		mirror.write(b"\ntext\n");
		let binary = taps.read_lines(0, 1, 2, true, 4096).expect("binary stream");
		assert!(binary.binary && binary.lines.is_empty());
		assert_eq!(binary.total, 3);
	}

	// Failure mode: a log read by offset repeats or drops lines once its file
	// is rewritten, or a command appending to one log lists it once per write.
	#[test]
	fn reads_a_redirected_file_from_disk_and_again_once_it_is_rewritten() {
		let dir = tempfile::tempdir().expect("log directory");
		let path = dir.path().join("build.log");
		fs::write(&path, "one\ntwo\n").expect("write log");
		let name = path.to_string_lossy().into_owned();
		let taps = PipeTaps::new();
		taps.add_file(BStr::new("make > build.log"), BStr::new(&name), false, None);
		taps.add_file(BStr::new("make >> build.log"), BStr::new(&name), true, None);
		let streams = taps.scan();
		assert_eq!(streams.len(), 1);
		let file = &streams[0];
		assert_eq!(file.kind, StreamKind::File);
		assert_eq!(file.consumer, name);
		assert_eq!((file.id, file.total, file.lines), (1, 8, 2));
		let all = taps.read(1, None).expect("stream 1");
		assert_eq!((all.start, all.end, all.data.as_slice()), (0, 8, b"one\ntwo\n".as_slice()));

		let mut log = File::options().append(true).open(&path).expect("open log");
		io::Write::write_all(&mut log, b"three\n").expect("append");
		assert_eq!(taps.read(1, Some(all.end)).expect("stream 1").data, b"three\n");
		assert_eq!(taps.read_lines(1, 3, 1, false, 4096).expect("append").lines, ["three"]);
		fs::write(&path, "new\n").expect("rewrite log");
		let streams = taps.scan();
		assert_eq!(streams[0].replaced_by, Some(2));
		assert!(!streams[0].open);
		assert!(
			taps
				.read_lines(1, 1, 3, false, 4096)
				.expect("old stream")
				.lines
				.is_empty()
		);
		let page = taps.read_lines(2, 1, 3, false, 4096).expect("new stream");
		assert_eq!(page.lines, ["new"]);
		assert_eq!((page.from, page.total), (1, 1));

		taps.end();
		assert!(!taps.list()[1].open);
		assert!(!taps.read(2, None).expect("stream 2").open);
	}

	// The path's replacement and the bytes predating `>>` must never be
	// mistaken for output of this job.
	#[test]
	fn append_view_survives_rename_and_excludes_existing_bytes() {
		let dir = tempfile::tempdir().expect("log directory");
		let path = dir.path().join("job.log");
		fs::write(&path, b"before\n").expect("old log");
		let name = path.to_string_lossy();
		let taps = PipeTaps::new();
		taps.add_file(BStr::new("cmd"), BStr::new(name.as_bytes()), true, None);
		let mut log = File::options()
			.append(true)
			.open(&path)
			.expect("log writer");
		fs::rename(&path, dir.path().join("saved")).expect("rotate");
		fs::write(&path, "unrelated\n").expect("new occupant");
		io::Write::write_all(&mut log, b"job\nfinal").expect("job output");
		assert_eq!(taps.read(1, None).expect("bytes").data, b"job\nfinal");
		assert_eq!(taps.read_lines(1, 1, 3, false, 4096).expect("lines").lines, ["job"]);
		taps.end();
		let page = taps.read_lines(1, 1, 3, false, 4096).expect("closed file");
		assert_eq!(page.lines, ["job", "final"]);
		assert_eq!((page.from, page.total, page.partial), (1, 2, false));
		io::Write::write_all(&mut log, b" elsewhere\n").expect("post-boundary append");
		let stable = taps
			.read_lines(1, 2, 1, false, 4096)
			.expect("final line stays closed");
		assert_eq!(stable.lines, ["final"]);
	}

	// Failure mode: `2>/dev/null`, a directory or a provider's path the host
	// cannot read back shows up as a stream that never carries anything.
	#[test]
	fn lists_only_regular_host_files() {
		let dir = tempfile::tempdir().expect("directory");
		let taps = PipeTaps::new();
		for path in ["/dev/null", "skill://notes/out.txt", &dir.path().to_string_lossy()] {
			taps.add_file(BStr::new("cmd"), BStr::new(path), false, None);
		}
		assert!(taps.list().is_empty(), "listed: {:?}", taps.list());
	}

	// Failure mode: on Windows a target `make >out.log` joined onto a cwd
	// spelled `C:\project` is listed as `C:\project/out.log`.
	#[test]
	fn spells_a_redirected_files_path_with_the_hosts_separators() {
		// The join the engine makes: one separator as `/`, the rest as Windows
		// spells them.
		assert_eq!(native_path_on(Path::new("C:\\project/out.log"), true), "C:\\project\\out.log");
		// A pipe's consumer is command text, not a path: the listing keeps it as
		// written.
		let taps = PipeTaps::new();
		taps
			.open_pipe(BStr::new("make"), BStr::new("cat C:\\project/out.log"), None)
			.expect("a free slot");
		assert_eq!(taps.list()[0].consumer, "cat C:\\project/out.log");
	}

	// Failure mode: a loop of short pipelines either exhausts memory or, once
	// full, stops tapping the pipeline that is running now.
	#[test]
	fn drops_old_finished_streams_but_keeps_tapping_new_ones() {
		let taps = PipeTaps::new();
		let ids: Vec<u32> = (0..10).map(|_| finish(&taps, b"x")).collect();
		let kept: Vec<u32> = taps.list().iter().map(|stream| stream.id).collect();
		assert_eq!(kept, ids[ids.len() - MAX_FINISHED_STREAMS..]);
		assert!(taps.read(ids[0], None).is_none());
	}

	// Failure mode: open streams get evicted while still being read, or the
	// run spawns relays without limit.
	#[test]
	fn leaves_pipes_untapped_once_every_slot_is_open() {
		let taps = PipeTaps::new();
		let open: Vec<_> = (0..MAX_STREAMS)
			.map(|_| {
				taps
					.open_pipe(BStr::new("a"), BStr::new("b"), None)
					.expect("a free slot")
			})
			.collect();
		assert!(
			taps
				.open_pipe(BStr::new("a"), BStr::new("b"), None)
				.is_none()
		);
		open[0].close();
		assert!(
			taps
				.open_pipe(BStr::new("a"), BStr::new("b"), None)
				.is_some()
		);
		assert_eq!(taps.list().len(), MAX_STREAMS);
	}
}

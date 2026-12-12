//! Host files shared by the opens of one unit of work.
//!
//! A [`Pool`] belongs to a [`crate::Fs::begin_changes`] view and its clones.
//! A regular host file opened through the view stays open in the pool, and
//! opening the same path again reuses it: one `stat`, to make sure the path
//! still names that file with the same owner and mode, instead of an `open`
//! and a `close`. A path renamed over, removed or replaced since, by anyone,
//! opens afresh, as does one whose owner or mode changed.
//!
//! Every open keeps the position and access a separate `open` would give it
//! ([`Opened`]) and reads and writes at that position (`pread`/`pwrite`), so
//! the opens of one file never move each other and one opened for reading
//! cannot write. A truncating open truncates the shared file, as `O_TRUNC`
//! does; an open needing more access than the pooled file has opens it again
//! for both, which replaces it. Exclusive creates always reach the
//! filesystem. Appending opens, opens with custom flags, and anything but a
//! regular file are never pooled.
//!
//! An open whose descriptor is wanted itself ([`crate::File::native`],
//! [`crate::File::into_native`]: locks, `mmap`, a child's stdio) first takes
//! one of its own ([`Opened::claim`]), so its locks and offset are nobody
//! else's and closing it releases them.
//!
//! A pool holds at most [`POOL_FILES`] files and lets go of the oldest
//! first; a file it let go of closes once its last open is closed.

use std::{
	fmt,
	io::{self, Read, Seek, SeekFrom, Write},
	path::{Path, PathBuf},
	sync::{Arc, OnceLock, Weak},
};

use parking_lot::{Mutex, MutexGuard};

use crate::{
	error::{bad_descriptor, invalid_argument},
	file::{HostCancel, append_utf8, host, read_host, read_to_end_sized},
	native,
	options::OpenOptions,
	types::FileTime,
};

/// Most files one pool holds open.
const POOL_FILES: usize = 32;

/// The directions an open moves data in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Access {
	read:  bool,
	write: bool,
}

impl Access {
	/// What an open with `options` does, when a pool may serve it: it reads or
	/// writes, does not append, passes no custom flags, and creates or
	/// truncates only for writing (std refuses the rest).
	pub(crate) fn of(options: &OpenOptions) -> Option<Self> {
		let access = Self { read: options.is_read(), write: options.is_write() };
		let plain = !options.is_append() && options.get_custom_flags() == 0;
		let reshapes = options.is_truncate() || options.is_create() || options.is_create_new();
		(plain && (access.read || access.write) && (access.write || !reshapes)).then_some(access)
	}

	/// Whether a file open for `self` serves an open for `other`.
	pub(crate) const fn covers(self, other: Self) -> bool {
		(self.read || !other.read) && (self.write || !other.write)
	}

	pub(crate) const fn union(self, other: Self) -> Self {
		Self { read: self.read || other.read, write: self.write || other.write }
	}

	/// `base` opening for exactly this access.
	pub(crate) fn options(self, base: &OpenOptions) -> OpenOptions {
		let mut options = base.clone();
		options.read(self.read).write(self.write);
		options
	}
}

/// A regular host file a pool holds open for the opens it serves.
pub(crate) struct Description {
	file:   std::fs::File,
	path:   PathBuf,
	/// What `path` named when the file was opened.
	stamp:  native::Stamp,
	access: Access,
	pool:   Weak<Pool>,
}

impl Description {
	pub(crate) const fn access(&self) -> Access {
		self.access
	}

	/// Truncates the file as an open with `O_TRUNC` does, which marks its
	/// times even when it was already empty.
	pub(crate) fn truncate(&self) -> io::Result<()> {
		self.file.set_len(0)?;
		native::file_set_times(&self.file, FileTime::Now, FileTime::Now)
	}
}

/// The host files one unit of work holds open, by the path they were opened
/// at.
#[derive(Default)]
pub(crate) struct Pool {
	/// At most one per path, oldest first.
	files: Mutex<Vec<Arc<Description>>>,
}

impl fmt::Debug for Pool {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		f.debug_struct("Pool")
			.field("files", &self.files.lock().len())
			.finish()
	}
}

impl Pool {
	/// The file pooled for `path`, if `path` still names it with the same
	/// owner and mode; one it no longer does is let go of.
	pub(crate) fn find(&self, path: &Path) -> Option<Arc<Description>> {
		let found = self
			.files
			.lock()
			.iter()
			.find(|file| file.path.as_os_str() == path.as_os_str())
			.cloned()?;
		if native::stamp(path) == Some(found.stamp) {
			return Some(found);
		}
		self.forget(&found);
		None
	}

	/// Pools `file`, just opened at `path` for `access`, in place of the file
	/// pooled for `path` before; gives it back unless it is a regular file.
	pub(crate) fn adopt(
		self: &Arc<Self>,
		file: std::fs::File,
		path: &Path,
		access: Access,
	) -> Result<Arc<Description>, std::fs::File> {
		let Some(stamp) = native::regular_stamp(&file) else {
			return Err(file);
		};
		let pooled = Arc::new(Description {
			file,
			path: path.to_path_buf(),
			stamp,
			access,
			pool: Arc::downgrade(self),
		});
		let mut files = self.files.lock();
		let replaced = match files
			.iter()
			.position(|file| file.path.as_os_str() == path.as_os_str())
		{
			Some(at) => Some(files.remove(at)),
			None => (files.len() == POOL_FILES).then(|| files.remove(0)),
		};
		files.push(Arc::clone(&pooled));
		// The file let go of may close here: after the lock.
		drop(files);
		drop(replaced);
		Ok(pooled)
	}

	/// Lets go of the files opened at `path` or below it.
	pub(crate) fn forget_below(&self, path: &Path) {
		let released: Vec<_> = self
			.files
			.lock()
			.extract_if(.., |file| file.path.starts_with(path))
			.collect();
		// They may close here: after the lock.
		drop(released);
	}

	/// Lets go of `file` if it is still pooled. The caller's reference keeps
	/// it open past the lock.
	fn forget(&self, file: &Arc<Description>) {
		self
			.files
			.lock()
			.retain(|pooled| !Arc::ptr_eq(pooled, file));
	}
}

/// One open of a pooled file: its own position and access, as a separate
/// `open` of the file would have. Clones of the [`crate::File`] share it, as
/// `dup`s share an open file description.
pub(crate) struct Opened {
	file:   Arc<Description>,
	access: Access,
	/// Where reads and writes at an offset start; unused once `own` is set.
	cursor: Mutex<u64>,
	/// The descriptor this open took for itself; see [`Opened::claim`].
	own:    OnceLock<Own>,
}

/// The descriptor an open took for itself.
enum Own {
	/// The pooled one: no other open shared it, or opening the file afresh
	/// failed.
	Pooled,
	/// The file opened afresh.
	Fresh(std::fs::File),
}

/// Where an open's next read or write goes.
enum Position<'a> {
	/// At the offset of the descriptor it took for itself.
	Own(&'a std::fs::File),
	/// At the cursor, on the pooled descriptor.
	At(&'a std::fs::File, MutexGuard<'a, u64>),
}

impl Opened {
	pub(crate) const fn new(file: Arc<Description>, access: Access) -> Self {
		Self { file, access, cursor: Mutex::new(0), own: OnceLock::new() }
	}

	pub(crate) fn path(&self) -> &Path {
		&self.file.path
	}

	/// The descriptor for operations that ignore positions (`fstat`, `fsync`,
	/// timestamps): every descriptor of this open names the same file.
	pub(crate) fn host(&self) -> &std::fs::File {
		self
			.own
			.get()
			.map_or(&self.file.file, |own| self.descriptor(own))
	}

	fn descriptor<'a>(&'a self, own: &'a Own) -> &'a std::fs::File {
		match own {
			Own::Pooled => &self.file.file,
			Own::Fresh(file) => file,
		}
	}

	fn position(&self) -> Position<'_> {
		let cursor = self.cursor.lock();
		match self.own.get() {
			Some(own) => Position::Own(self.descriptor(own)),
			None => Position::At(&self.file.file, cursor),
		}
	}

	/// Takes a descriptor for this open alone, for callers that work on it
	/// directly; reads and writes go through it and its offset from then on,
	/// starting at this open's position. The pooled descriptor serves when no
	/// other open shares it and has this open's access, and the pool lets go
	/// of it; else the file is opened afresh. Should that fail (the path no
	/// longer names the file), the pooled descriptor serves, shared.
	pub(crate) fn claim(&self) -> io::Result<&std::fs::File> {
		let cursor = self.cursor.lock();
		if self.own.get().is_none() {
			let own = self.take();
			host(self.descriptor(&own)).seek(SeekFrom::Start(*cursor))?;
			// Only claims set it, and they hold `cursor`.
			self.own.get_or_init(|| own);
		}
		drop(cursor);
		Ok(self.host())
	}

	fn take(&self) -> Own {
		if let Some(pool) = self.file.pool.upgrade() {
			pool.forget(&self.file);
		}
		// Out of the pool, nothing can share the file any more but the opens
		// already holding it.
		if Arc::strong_count(&self.file) == 1 && self.access == self.file.access {
			return Own::Pooled;
		}
		self.reopen().map_or(Own::Pooled, Own::Fresh)
	}

	/// The file opened afresh for this open's access; `None` when that fails
	/// or the path names another file by now.
	fn reopen(&self) -> Option<std::fs::File> {
		let file = self
			.access
			.options(&OpenOptions::new())
			.to_std()
			.open(&self.file.path)
			.ok()?;
		(native::regular_stamp(&file) == Some(self.file.stamp)).then_some(file)
	}

	fn allows(allowed: bool) -> io::Result<()> {
		if allowed {
			Ok(())
		} else {
			Err(bad_descriptor())
		}
	}

	/// Runs `read` at this open's position; reads observe `cancel`.
	pub(crate) fn reading<T>(
		&self,
		cancel: Option<&HostCancel>,
		read: impl FnOnce(&mut dyn Read) -> io::Result<T>,
	) -> io::Result<T> {
		Self::allows(self.access.read)?;
		match self.position() {
			Position::Own(file) => read_host(file, cancel, read),
			Position::At(file, mut cursor) => {
				read(&mut Positioned { file, cursor: &mut cursor, cancel })
			},
		}
	}

	/// Runs `write` at this open's position.
	pub(crate) fn writing<T>(
		&self,
		write: impl FnOnce(&mut dyn Write) -> io::Result<T>,
	) -> io::Result<T> {
		Self::allows(self.access.write)?;
		match self.position() {
			Position::Own(file) => write(&mut host(file)),
			Position::At(file, mut cursor) => {
				write(&mut Positioned { file, cursor: &mut cursor, cancel: None })
			},
		}
	}

	pub(crate) fn seek(&self, pos: SeekFrom) -> io::Result<u64> {
		match self.position() {
			Position::Own(file) => host(file).seek(pos),
			Position::At(file, mut cursor) => {
				Positioned { file, cursor: &mut cursor, cancel: None }.seek(pos)
			},
		}
	}

	pub(crate) fn set_len(&self, size: u64) -> io::Result<()> {
		Self::allows(self.access.write)?;
		self.host().set_len(size)
	}

	/// The descriptor [`Self::claim`] takes, owned: moved out when nothing
	/// else holds it, else duplicated (`dup`). Gives the open back when that
	/// fails.
	pub(crate) fn into_native(self: Arc<Self>) -> Result<std::fs::File, Arc<Self>> {
		if self.claim().is_err() {
			return Err(self);
		}
		let opened = match Arc::try_unwrap(self) {
			Ok(opened) => opened,
			Err(shared) => return shared.host().try_clone().map_err(|_| shared),
		};
		let Self { file, access, cursor, own } = opened;
		if let Some(Own::Fresh(fresh)) = own.into_inner() {
			return Ok(fresh);
		}
		match Arc::try_unwrap(file) {
			Ok(pooled) => Ok(pooled.file),
			Err(file) => file
				.file
				.try_clone()
				.map_err(|_| Arc::new(Self { file, access, cursor, own: OnceLock::from(Own::Pooled) })),
		}
	}

	/// Closes what this open alone holds, reporting the errors dropping would
	/// lose.
	pub(crate) fn close(self: Arc<Self>) -> io::Result<()> {
		let Ok(opened) = Arc::try_unwrap(self) else {
			return Ok(());
		};
		let fresh = match opened.own.into_inner() {
			Some(Own::Fresh(file)) => native::close(file),
			_ => Ok(()),
		};
		let pooled = Arc::try_unwrap(opened.file).map_or(Ok(()), |pooled| native::close(pooled.file));
		fresh.and(pooled)
	}
}

/// Reads, writes and seeks on a pooled descriptor at one open's cursor.
struct Positioned<'a> {
	file:   &'a std::fs::File,
	cursor: &'a mut u64,
	cancel: Option<&'a HostCancel>,
}

impl Read for Positioned<'_> {
	fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
		if let Some(cancel) = self.cancel {
			cancel.check()?;
		}
		let read = native::read_at(self.file, buf, *self.cursor)?;
		*self.cursor += read as u64;
		Ok(read)
	}

	fn read_to_end(&mut self, buf: &mut Vec<u8>) -> io::Result<usize> {
		let left = self
			.file
			.metadata()
			.ok()
			.map(|meta| meta.len().saturating_sub(*self.cursor));
		read_to_end_sized(self, left, buf)
	}

	fn read_to_string(&mut self, buf: &mut String) -> io::Result<usize> {
		let mut bytes = Vec::new();
		self.read_to_end(&mut bytes)?;
		append_utf8(buf, bytes)
	}
}

impl Write for Positioned<'_> {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		let written = native::write_at(self.file, buf, *self.cursor)?;
		*self.cursor += written as u64;
		Ok(written)
	}

	fn flush(&mut self) -> io::Result<()> {
		Ok(())
	}
}

impl Seek for Positioned<'_> {
	fn seek(&mut self, pos: SeekFrom) -> io::Result<u64> {
		let (base, offset) = match pos {
			SeekFrom::Start(to) => (to, 0),
			SeekFrom::Current(offset) => (*self.cursor, offset),
			SeekFrom::End(offset) => (self.file.metadata()?.len(), offset),
		};
		*self.cursor = base
			.checked_add_signed(offset)
			.ok_or_else(invalid_argument)?;
		Ok(*self.cursor)
	}
}

use std::{
	io::{self, Read, Seek, Write},
	path::Path,
	time::SystemTime,
};

use omp_vfs::{File, Metadata};

use super::{Options, diff_pair, is_binary, report_differ, report_identical};
use crate::host::{Host, strip_errno};

const BLOCK_BYTES: usize = 64 * 1024;

/// The operand's display name, resolved path, and classification metadata.
#[derive(Clone, Copy)]
pub(super) struct NamedFile<'a> {
	pub(super) name: &'a Path,
	pub(super) path: &'a Path,
	pub(super) meta: &'a Metadata,
}

impl NamedFile<'_> {
	/// Read through the VFS without seeking a descriptor or changing provider calls.
	pub(super) fn read(
		self,
		host: &Host,
		opts: Options<'_>,
	) -> Result<(Vec<u8>, Option<SystemTime>), String> {
		opts.check_cancel()?;
		let bytes = checked(host.fs().read(self.path), self.name, opts)?;
		Ok((bytes, self.meta.modified().ok()))
	}
}

#[derive(Clone, Copy)]
enum Input<'a> {
	File(NamedFile<'a>),
	Absent(&'a Path),
}

impl<'a> Input<'a> {
	fn name(self) -> &'a Path {
		match self {
			Self::File(file) => file.name,
			Self::Absent(name) => name,
		}
	}

	fn can_stream(self, host: &Host) -> bool {
		match self {
			// The host resolves shell descriptors to either VFS mounts or
			// native /dev/fd aliases. Some kernels share the latter's offset.
			Self::File(file) => {
				file.meta.is_file()
					&& !file.path.starts_with("/dev/fd")
					&& host.fs().is_native_local(file.path)
			},
			Self::Absent(_) => true,
		}
	}

	fn read(self, host: &Host, opts: Options<'_>) -> Result<(Vec<u8>, Option<SystemTime>), String> {
		match self {
			Self::File(file) => file.read(host, opts),
			Self::Absent(_) => Ok((Vec::new(), Some(SystemTime::UNIX_EPOCH))),
		}
	}

	fn open(self, host: &Host, opts: Options<'_>) -> Result<Stream<'a>, String> {
		opts.check_cancel()?;
		let (file, capacity) = match self {
			Self::File(file) => (
				Some(checked(host.fs().open(file.path), file.name, opts)?),
				file.meta.len().min(BLOCK_BYTES as u64) as usize,
			),
			Self::Absent(_) => (None, 0),
		};
		Ok(Stream { name: self.name(), file, block: Vec::with_capacity(capacity) })
	}
}

/// Compare a pair of existing files with bounded I/O buffers when possible.
pub(super) fn compare(
	a: NamedFile<'_>,
	b: NamedFile<'_>,
	opts: Options<'_>,
	prefix: Option<&str>,
	host: &Host,
	out: &mut impl Write,
) -> Result<bool, String> {
	compare_inputs(Input::File(a), Input::File(b), opts, prefix, host, out)
}

/// Which operand names the existing file in a `-N` comparison.
pub(super) enum Side {
	First,
	Second,
}

/// Compare an existing file against the empty input implied by `-N`.
pub(super) fn compare_absent(
	file: NamedFile<'_>,
	absent: &Path,
	side: Side,
	opts: Options<'_>,
	prefix: Option<&str>,
	host: &Host,
	out: &mut impl Write,
) -> Result<bool, String> {
	let (present, absent) = (Input::File(file), Input::Absent(absent));
	let (a, b) = match side {
		Side::First => (present, absent),
		Side::Second => (absent, present),
	};
	compare_inputs(a, b, opts, prefix, host, out)
}

fn compare_inputs(
	a: Input<'_>,
	b: Input<'_>,
	opts: Options<'_>,
	prefix: Option<&str>,
	host: &Host,
	out: &mut impl Write,
) -> Result<bool, String> {
	if !a.can_stream(host) || !b.can_stream(host) {
		let (bytes_a, mtime_a) = a.read(host, opts)?;
		let (bytes_b, mtime_b) = b.read(host, opts)?;
		return diff_pair(a.name(), &bytes_a, mtime_a, b.name(), &bytes_b, mtime_b, opts, prefix, out);
	}

	let (mut a, mut b) = (a.open(host, opts)?, b.open(host, opts)?);
	let (mut first, mut binary) = (true, false);
	loop {
		a.read_block(opts)?;
		b.read_block(opts)?;
		if first {
			// Fill both sniff windows before classifying a mismatch. A short OS
			// read or different metadata sizes need not mean different bytes.
			binary = is_binary(&a.block) || is_binary(&b.block);
		}
		if a.block != b.block {
			if binary || opts.brief && opts.exact() {
				report_differ(a.name, b.name, binary, opts, out)?;
				return Ok(true);
			}
			break;
		}
		if a.block.len() < BLOCK_BYTES {
			report_identical(a.name, b.name, opts, out)?;
			return Ok(false);
		}
		first = false;
	}

	let (name_a, name_b) = (a.name, b.name);
	let (bytes_a, mtime_a) = a.finish(first, opts)?;
	let (bytes_b, mtime_b) = b.finish(first, opts)?;
	diff_pair(name_a, &bytes_a, mtime_a, name_b, &bytes_b, mtime_b, opts, prefix, out)
}

struct Stream<'a> {
	name:  &'a Path,
	file:  Option<File>,
	block: Vec<u8>,
}

impl Stream<'_> {
	fn read_block(&mut self, opts: Options<'_>) -> Result<(), String> {
		opts.check_cancel()?;
		self.block.clear();
		if let Some(file) = &mut self.file {
			checked(file.take(BLOCK_BYTES as u64).read_to_end(&mut self.block), self.name, opts)?;
		}
		Ok(())
	}

	fn finish(
		mut self,
		first: bool,
		opts: Options<'_>,
	) -> Result<(Vec<u8>, Option<SystemTime>), String> {
		opts.check_cancel()?;
		let Some(mut file) = self.file else {
			return Ok((self.block, Some(SystemTime::UNIX_EPOCH)));
		};
		if !first {
			// The prefix no longer fits in the block. Rewind the same open
			// file, not its path, which could now name a different object.
			checked(file.rewind(), self.name, opts)?;
			self.block.clear();
		}
		if !first || self.block.len() == BLOCK_BYTES {
			// VFS reads the rest in cancellable chunks, reserving from the
			// open file's size when available.
			checked(file.read_to_end(&mut self.block), self.name, opts)?;
		}
		let mtime = file.metadata().ok().and_then(|meta| meta.modified().ok());
		Ok((self.block, mtime))
	}
}

fn checked<T>(result: io::Result<T>, name: &Path, opts: Options<'_>) -> Result<T, String> {
	opts.check_cancel()?;
	result.map_err(|err| {
		if omp_vfs::is_cancelled(&err) {
			"interrupted".to_owned()
		} else {
			format!("{}: {}", name.display(), strip_errno(&err))
		}
	})
}

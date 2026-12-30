//! Bounded stdout for synchronous search sinks on explicitly named inputs.

use std::{
	io::{self, Write},
	panic::{AssertUnwindSafe, catch_unwind, resume_unwind},
	thread,
};

use tokio::{runtime::Handle, sync::oneshot};
use tokio_util::sync::CancellationToken;

use crate::{host::Host, stdio::AsyncOut};

const BATCH_BYTES: usize = 64 * 1024;

/// The stdout destination and cancellation scope of a named-file search.
pub(crate) struct SearchOutput {
	stdout: AsyncOut,
	cancel: CancellationToken,
}

impl SearchOutput {
	/// Runs a synchronous sink on its own thread, still using async I/O for input and output.
	/// The Tokio blocking pool may be full of downstream commands waiting for these bytes.
	pub async fn run<T: Send + 'static>(
		host: &Host,
		search: impl AsyncFnOnce(&Self) -> T + Send + 'static,
	) -> io::Result<T> {
		let cancel = CancellationToken::new();
		let _cancel_on_drop = cancel.clone().drop_guard();
		let output = Self { stdout: host.async_stdout(), cancel };
		let runtime = Handle::current();
		let (done, result) = oneshot::channel();
		thread::Builder::new().name("omp-search".into()).spawn(move || {
			let result = catch_unwind(AssertUnwindSafe(|| {
				runtime.block_on(async {
					tokio::select! {
						biased;
						() = output.cancel.cancelled() => Err(omp_vfs::cancelled()),
						result = async {
							let result = search(&output).await;
							output.deliver().await?;
							Ok(result)
						} => result,
					}
				})
			}));
			let _ = done.send(result);
		})?;
		match result.await.expect("search thread reports its result") {
			Ok(result) => result,
			Err(panic) => resume_unwind(panic),
		}
	}

	/// Hands the next batch to the destination before reading more input.
	pub async fn deliver(&self) -> io::Result<()> {
		tokio::select! {
			biased;
			() = self.cancel.cancelled() => Err(omp_vfs::cancelled()),
			result = self.stdout.drain_on_search_worker() => result,
		}
	}

	/// Writes at most one batch at a time; a specified record terminator also flushes.
	pub fn writer(&self, terminator: Option<u8>) -> SearchWriter<'_> {
		SearchWriter { output: self, stdout: self.stdout.clone(), remaining: BATCH_BYTES, terminator }
	}
}

/// A synchronous search sink's bounded writer. A single match can exceed a batch.
pub(crate) struct SearchWriter<'a> {
	output:     &'a SearchOutput,
	stdout:     AsyncOut,
	remaining:  usize,
	terminator: Option<u8>,
}

impl Write for SearchWriter<'_> {
	fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
		let bytes = &buf[..buf.len().min(self.remaining)];
		self.stdout.write_all(bytes)?;
		self.remaining -= bytes.len();
		if self.remaining == 0 || self.terminator.is_some_and(|term| memchr::memchr(term, bytes).is_some()) {
			self.flush()?;
		}
		Ok(bytes.len())
	}

	fn flush(&mut self) -> io::Result<()> {
		self.remaining = BATCH_BYTES;
		// This thread cannot return to its outer poll while the sink is in
		// `write`, so the drain must not wait for that poll's budget to reset.
		futures::executor::block_on(tokio::task::unconstrained(self.output.deliver()))
	}
}

#[cfg(all(test, feature = "util.rg"))]
mod tests {
	use std::{
		io::{self, SeekFrom},
		sync::{Arc, atomic::{AtomicUsize, Ordering}},
		time::Duration,
	};

	use omp_vfs::{File, FileHandle, FileKind, FileType, Fs, Metadata, Permissions};
	use parking_lot::Mutex;

	use crate::{grep::Grep, host::{AsyncUtility, Invocation, SIGPIPE_EXIT_CODE, run_async_utility}, openfile::Fd, rg::Rg};

	#[derive(Debug)]
	struct Input {
		bytes: Vec<u8>,
		reads: Arc<AtomicUsize>,
	}

	#[async_trait::async_trait]
	impl FileHandle for Input {
		async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
			if self.reads.fetch_add(1, Ordering::Relaxed) != 0 {
				return Ok(0);
			}
			buf[..self.bytes.len()].copy_from_slice(&self.bytes);
			Ok(self.bytes.len())
		}

		async fn write(&self, _: &[u8]) -> io::Result<usize> {
			Err(io::ErrorKind::PermissionDenied.into())
		}

		async fn seek(&self, _: SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		async fn metadata(&self) -> io::Result<Metadata> {
			Ok(Metadata::new(FileType::from_kind(FileKind::File), self.bytes.len() as u64, Permissions::from_mode(0o644)))
		}
	}

	#[derive(Debug)]
	struct ClosedReader(Arc<Mutex<Option<(usize, Vec<u8>)>>>);

	#[async_trait::async_trait]
	impl FileHandle for ClosedReader {
		async fn read(&self, _: &mut [u8]) -> io::Result<usize> {
			Err(io::ErrorKind::PermissionDenied.into())
		}

		async fn write(&self, bytes: &[u8]) -> io::Result<usize> {
			tokio::task::yield_now().await;
			self.0.lock().get_or_insert_with(|| (bytes.len(), bytes[..bytes.len().min(64)].to_vec()));
			Err(io::ErrorKind::BrokenPipe.into())
		}

		async fn seek(&self, _: SeekFrom) -> io::Result<u64> {
			Err(io::ErrorKind::Unsupported.into())
		}

		async fn metadata(&self) -> io::Result<Metadata> {
			Err(io::ErrorKind::Unsupported.into())
		}
	}

	async fn assert_stops_on_first_write<U: AsyncUtility>(flag: &str, bytes: Vec<u8>, first_record: &[u8]) {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path().canonicalize().unwrap();
		let reads = Arc::new(AtomicUsize::new(0));
		let fs = Fs::native().mount_file(root.join("input"), File::from_handle(Input {
			bytes,
			reads: Arc::clone(&reads),
		}));
		let writes = Arc::new(Mutex::new(None));
		let mut invocation = Invocation::new([U::NAME, flag, "hit", "input"].map(Into::into).into(), root, fs);
		invocation.stdio[1] = Fd::Vfs(File::from_handle(ClosedReader(Arc::clone(&writes))));

		let status = tokio::time::timeout(Duration::from_secs(5), run_async_utility::<U>(invocation)).await.unwrap();
		let (bytes, prefix) = writes.lock().take().expect("search tried to deliver the first record");
		assert_eq!(status, SIGPIPE_EXIT_CODE);
		assert_eq!(reads.load(Ordering::Relaxed), 1, "read past the first batch after the pipe closed");
		assert!(prefix.starts_with(first_record), "{prefix:?}");
		assert!(bytes <= 64 * 1024, "handed {bytes} bytes to a reader that had already exited");
	}

	#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
	async fn named_searches_stop_when_the_reader_closes() {
		assert_stops_on_first_write::<Grep>("-n", b"hit one\n".to_vec(), b"1:hit one\n").await;
		assert_stops_on_first_write::<Rg>("--json", b"hit one\n".to_vec(), br#"{"type":"begin""#).await;
	}

	#[tokio::test(flavor = "multi_thread", worker_threads = 1)]
	async fn vimgrep_bounds_output_even_with_many_matches_on_one_line() {
		let mut line = b"hit word ".repeat(1024);
		line.push(b'\n');
		assert_stops_on_first_write::<Rg>("--vimgrep", line, b"input:1:1:hit word ").await;
	}
}

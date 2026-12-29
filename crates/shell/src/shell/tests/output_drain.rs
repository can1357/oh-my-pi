//! Unix only (`next_read`): the Windows readers stop at a cancel.

use std::io::Write as _;

use super::*;

/// What the command under test wrote before it ended. The pipe's writer stays
/// open, as a background job keeps it, so the reader sees no end of file.
const WRITTEN: &str = "written before the end\n";

/// A pipe holding [`WRITTEN`], with its writer still open, and a cancel that
/// already fired: the post-exit wait cancels a reader once the pipe has been
/// quiet for 250 ms, and on a loaded machine that can come before the reader
/// has run at all.
fn written_and_cancelled() -> (fs::File, fs::File, CancellationToken) {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	writer.write_all(WRITTEN.as_bytes()).expect("write");
	let cancel = CancellationToken::new();
	cancel.cancel();
	(reader, writer, cancel)
}

/// What the pipe of `file` can hold: `F_GETPIPE_SZ` on Linux; elsewhere
/// 64 KiB, the most a macOS or BSD pipe's buffer grows to.
fn pipe_capacity(file: &fs::File) -> usize {
	#[cfg(target_os = "linux")]
	{
		use std::os::fd::AsRawFd as _;
		// SAFETY: `F_GETPIPE_SZ` only reads the pipe's size, and `file` keeps
		// its descriptor open for the call.
		let size = unsafe { libc::fcntl(file.as_raw_fd(), libc::F_GETPIPE_SZ) };
		usize::try_from(size).expect("F_GETPIPE_SZ")
	}
	#[cfg(not(target_os = "linux"))]
	{
		let _ = file;
		64 * 1024
	}
}

/// The streaming reader keeps what the pipe held when it was cancelled.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_streaming_reader_keeps_what_the_pipe_holds() {
	let (reader, _writer, cancel) = written_and_cancelled();
	let (tx, rx) = flume::unbounded::<String>();
	let (activity, _seen) = flume::bounded::<()>(1);
	read_output(reader, Some(tx), cancel, activity).await;
	assert_eq!(rx.drain().collect::<String>(), WRITTEN);
}

/// The buffered reader keeps what the pipe held when it was cancelled, in its
/// capture and in what it streamed.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_buffered_reader_keeps_what_the_pipe_holds() {
	let (reader, _writer, cancel) = written_and_cancelled();
	let (tx, rx) = flume::unbounded::<String>();
	let (activity, _seen) = flume::bounded::<()>(1);
	let output = read_output_buffered(reader, Some(tx), cancel, activity, 1 << 20).await;
	assert_eq!((output.text.as_str(), output.input_bytes), (WRITTEN, WRITTEN.len()));
	assert_eq!(rx.drain().collect::<String>(), WRITTEN);
}

/// The byte reader of `execute_shell_streams` keeps what the pipe held when it
/// was cancelled.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_byte_reader_keeps_what_the_pipe_holds() {
	let (reader, _writer, cancel) = written_and_cancelled();
	let (tx, rx) = flume::unbounded::<Bytes>();
	let (activity, _seen) = flume::bounded::<()>(1);
	// The still-open writer makes this a cutoff, even after draining all queued
	// bytes.
	assert!(!read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::ClosePipe).await);
	let read: Vec<u8> = rx.drain().flat_map(|chunk| chunk.to_vec()).collect();
	assert_eq!(read, WRITTEN.as_bytes());
}

/// A reader cancelled while its sink was slow still ends complete when the
/// writer has closed the pipe.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_byte_reader_is_complete_at_end_of_file() {
	let (reader, writer, cancel) = written_and_cancelled();
	drop(writer);
	let (tx, rx) = flume::unbounded::<Bytes>();
	let (activity, _seen) = flume::bounded::<()>(1);
	assert!(read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::Drain).await);
	let read: Vec<u8> = rx.drain().flat_map(|chunk| chunk.to_vec()).collect();
	assert_eq!(read, WRITTEN.as_bytes());
}

/// A failed read must flag lost output even if the writer exited successfully.
#[tokio::test(flavor = "current_thread")]
async fn byte_reader_marks_eio_incomplete() {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	writer.write_all(WRITTEN.as_bytes()).expect("write");
	drop(writer);
	assert_incomplete_on_eio(reader, CancellationToken::new()).await;
}

/// Cancellation must not mask an error reading bytes already in the pipe.
#[tokio::test(flavor = "current_thread")]
async fn cancelled_byte_reader_marks_drain_eio_incomplete() {
	let (reader, _writer, cancel) = written_and_cancelled();
	assert_incomplete_on_eio(reader, cancel).await;
}

async fn assert_incomplete_on_eio(reader: fs::File, cancel: CancellationToken) {
	let (tx, _rx) = flume::unbounded();
	let (activity, _seen) = flume::bounded(1);
	let complete = INJECT_PIPE_EIO
		.scope((), read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::ClosePipe))
		.await;
	assert!(!complete, "EIO was reported as a clean end of output");
}

/// A cancelled reader stops at what the pipe held at the cancel: a writer
/// that keeps writing after it (a background `yes`) does not keep it reading.
#[tokio::test(flavor = "current_thread")]
async fn a_cancelled_reader_stops_at_what_the_pipe_held() {
	let (reader, mut writer) = pipe_to_files("output").expect("pipe");
	let capacity = pipe_capacity(&reader);
	let cancel = CancellationToken::new();
	cancel.cancel();
	let stop = Arc::new(AtomicBool::new(false));
	let writing = std::thread::spawn({
		let stop = stop.clone();
		move || {
			while !stop.load(Ordering::Relaxed) {
				if writer.write_all(&[b'y'; 4096]).is_err() {
					break;
				}
			}
		}
	});
	let (tx, rx) = flume::unbounded::<Bytes>();
	let (activity, _seen) = flume::bounded::<()>(1);
	read_output_bytes(reader, Some(tx), cancel, activity, OnDisconnect::ClosePipe).await;
	stop.store(true, Ordering::Relaxed);
	// The reader returned while the writer still writes; the writer's next
	// write then fails on the closed pipe and it ends.
	writing.join().expect("writer");
	let read: usize = rx.drain().map(|chunk| chunk.len()).sum();
	assert!(read <= capacity, "read {read} bytes, more than the pipe holds ({capacity})");
}

/// A reader parked on a consumer that stopped taking chunks never sees the
/// post-exit cancel; the run aborts it once `READER_SHUTDOWN_TIMEOUT` has
/// passed instead of waiting for it for ever.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_ends_when_its_consumer_stops_reading() {
	// Full, and never read: the reader's first send parks.
	let (tx, _unread) = flume::bounded::<String>(1);
	tx.send(String::new()).expect("fill the channel");
	let options = ShellExecuteOptions { command: "echo parked".to_string(), ..Default::default() };
	let run = execute_shell(options, Some(tx), CancelToken::default());
	let result = time::timeout(Duration::from_secs(30), run)
		.await
		.expect("the run waited for a consumer that stopped reading")
		.expect("execute should succeed");
	assert_eq!(result.exit_code, Some(0));
}

/// The same for `execute_shell_streams`, whose byte reader must park on its
/// full sink, not block the runtime thread under it. The run gets a runtime
/// and thread of its own, and the deadline lives on this thread, as in
/// `capture_on_runtime`: a blocked runtime thread would keep a timeout on
/// that runtime, and the runtime's shutdown, from ever ending.
#[test]
fn a_streams_run_ends_when_its_consumer_stops_reading() {
	let (done_tx, done) = std::sync::mpsc::channel();
	std::thread::spawn(move || {
		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.enable_all()
			.build()
			.expect("single-worker runtime");
		// Full, and never read: the reader's first send parks.
		let (tx, _unread) = flume::bounded::<Bytes>(1);
		tx.send(Bytes::new()).expect("fill the channel");
		let options =
			ShellExecuteOptions { command: "echo parked".to_string(), ..Default::default() };
		let streams = StreamSinks { stdout: Some(tx), stderr: None };
		let run = execute_shell_streams(options, streams, CancelToken::default());
		let _ = done_tx.send(runtime.block_on(run).map(|result| result.exit_code));
	});
	let exit_code = done
		.recv_timeout(Duration::from_secs(30))
		.expect("the run waited for a consumer that stopped reading")
		.expect("execute should succeed");
	assert_eq!(exit_code, Some(0));
}

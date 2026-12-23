//! Windows console input mode for a TUI that owns stdin.
//!
//! Raw mode (libuv's `ENABLE_WINDOW_INPUT` alone, which Bun's `setRawMode`
//! sets) makes the console report modified keys as console events that lose
//! their modifiers: Shift+Tab arrives as Tab. With
//! `ENABLE_VIRTUAL_TERMINAL_INPUT` it sends them as VT sequences (`CSI Z`)
//! instead.
//!
//! [`ConsoleInputReader`] then reads that input on its own thread, a batch of
//! records per wakeup. libuv's console reader (Bun's and Node's
//! `process.stdin`) takes about 1 KiB per ~10 ms through `ConPTY`, so a
//! terminal paste streamed in as input (an OSC 5522 image, ~1 MB) took seconds;
//! batched reads take it in well under a second.

use napi::threadsafe_function::ThreadsafeFunction;
use napi_derive::napi;

/// One batch of console input: the text typed or pasted, and the window size
/// when the batch resized the console.
#[napi(object)]
pub struct ConsoleInputChunk {
	/// Characters the batch typed, in order; empty for a resize alone.
	pub text:    String,
	/// The console window's new column count; absent unless it resized.
	pub columns: Option<u32>,
	/// The console window's new row count; absent unless it resized.
	pub rows:    Option<u32>,
}

/// Reads the stdin console's input on a native thread until stopped.
#[napi]
pub struct ConsoleInputReader {
	#[cfg(windows)]
	inner: Option<sys::Reader>,
}

#[napi]
impl ConsoleInputReader {
	/// Stop reading. Input not yet read stays in the console for the next
	/// reader (another program after a handoff). Idempotent.
	#[napi]
	#[allow(clippy::missing_const_for_fn, reason = "napi macro is incompatible with const fn")]
	pub fn stop(&mut self) {
		#[cfg(windows)]
		if let Some(reader) = self.inner.take() {
			reader.stop();
		}
	}
}

impl Drop for ConsoleInputReader {
	fn drop(&mut self) {
		self.stop();
	}
}

/// Start reading the stdin console's input in batches, `callback` hearing each.
///
/// Call after `enableConsoleVtInput`: without VT input the console reports
/// keys without the sequences a terminal sends. `null` when stdin is not a
/// console, and always off Windows; stop the reader before anything else reads
/// stdin.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "napi macro is incompatible with const fn")]
pub fn start_console_input_reader(
	#[napi(ts_arg_type = "(err: null | Error, chunk: ConsoleInputChunk) => void")]
	callback: ThreadsafeFunction<ConsoleInputChunk>,
) -> Option<ConsoleInputReader> {
	#[cfg(windows)]
	{
		sys::Reader::start(callback).map(|reader| ConsoleInputReader { inner: Some(reader) })
	}
	#[cfg(not(windows))]
	{
		let _ = callback;
		None
	}
}

/// Add `ENABLE_VIRTUAL_TERMINAL_INPUT` to the stdin console's mode.
///
/// Call after entering raw mode, which clears it. Returns the mode found, for
/// `restoreConsoleInputMode`; `null` when stdin is not a console or the
/// console refuses VT input, and always off Windows.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "napi macro is incompatible with const fn")]
pub fn enable_console_vt_input() -> Option<u32> {
	#[cfg(windows)]
	{
		sys::enable_vt_input()
	}
	#[cfg(not(windows))]
	{
		None
	}
}

/// Put back a stdin console mode `enableConsoleVtInput` returned. False when
/// stdin is no longer a console or refuses the mode; always false off Windows.
#[napi]
#[allow(clippy::missing_const_for_fn, reason = "napi macro is incompatible with const fn")]
pub fn restore_console_input_mode(mode: u32) -> bool {
	#[cfg(windows)]
	{
		sys::stdin().is_some_and(|stdin| sys::set_mode(stdin, mode))
	}
	#[cfg(not(windows))]
	{
		let _ = mode;
		false
	}
}

#[cfg(windows)]
mod sys {
	use std::thread::JoinHandle;

	use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
	use windows_sys::Win32::{
		Foundation::{CloseHandle, HANDLE, INVALID_HANDLE_VALUE, WAIT_OBJECT_0},
		System::{
			Console::{
				CONSOLE_MODE, CONSOLE_SCREEN_BUFFER_INFO, ENABLE_VIRTUAL_TERMINAL_INPUT,
				GetConsoleMode, GetConsoleScreenBufferInfo, GetNumberOfConsoleInputEvents,
				GetStdHandle, INPUT_RECORD, KEY_EVENT, ReadConsoleInputW, STD_INPUT_HANDLE,
				STD_OUTPUT_HANDLE, SetConsoleMode, WINDOW_BUFFER_SIZE_EVENT,
			},
			Threading::{CreateEventW, INFINITE, SetEvent, WaitForMultipleObjects},
		},
	};

	use super::ConsoleInputChunk;

	/// Records taken per read: a 1 MB paste arrives in a few hundred reads.
	const BATCH: usize = 8192;
	/// `VK_MENU`: Alt+Numpad composition types its character on the Alt release.
	const VK_MENU: u16 = 0x12;

	/// A console or event handle moved to the reader thread. Console and event
	/// handles are process-wide kernel objects, usable from any thread.
	#[derive(Clone, Copy)]
	struct SendHandle(HANDLE);
	// SAFETY: see the type's docs; the handles are only passed to kernel calls.
	unsafe impl Send for SendHandle {}

	pub(super) struct Reader {
		stop:   SendHandle,
		thread: JoinHandle<()>,
	}

	impl Reader {
		pub(super) fn start(callback: ThreadsafeFunction<super::ConsoleInputChunk>) -> Option<Self> {
			let stdin = stdin()?;
			let mut mode: CONSOLE_MODE = 0;
			// SAFETY: stdin is a live standard handle and mode is valid storage.
			if unsafe { GetConsoleMode(stdin, &raw mut mode) } == 0 {
				return None;
			}
			// SAFETY: an unnamed manual-reset event, initially unset.
			let stop = unsafe { CreateEventW(std::ptr::null(), 1, 0, std::ptr::null()) };
			if stop.is_null() {
				return None;
			}
			let (input, stop) = (SendHandle(stdin), SendHandle(stop));
			let thread = std::thread::Builder::new()
				.name("console-input".into())
				.spawn(move || read_loop(input, stop, &callback));
			if let Ok(thread) = thread {
				Some(Self { stop, thread })
			} else {
				// SAFETY: the event created above, owned by nobody else.
				unsafe { CloseHandle(stop.0) };
				None
			}
		}

		pub(super) fn stop(self) {
			// SAFETY: the reader's own event, open until closed below.
			unsafe { SetEvent(self.stop.0) };
			// The thread blocks only in the wait the event ends: it reads only
			// records it saw queued.
			let _ = self.thread.join();
			// SAFETY: the thread is gone, so nothing waits on the event anymore.
			unsafe { CloseHandle(self.stop.0) };
		}
	}

	fn read_loop(
		input: SendHandle,
		stop: SendHandle,
		callback: &ThreadsafeFunction<ConsoleInputChunk>,
	) {
		// The stop event first: a wait on both reports the lowest signaled
		// handle, so stop wins over queued input.
		let handles = [stop.0, input.0];
		let mut records = vec![INPUT_RECORD::default(); BATCH];
		let mut units: Vec<u16> = Vec::with_capacity(BATCH);
		loop {
			// SAFETY: both handles stay open while this thread runs (stop joins it
			// first).
			let woke = unsafe { WaitForMultipleObjects(2, handles.as_ptr(), 0, INFINITE) };
			if woke == WAIT_OBJECT_0 {
				return;
			}
			if woke != WAIT_OBJECT_0 + 1 {
				return fail(callback, "waiting for console input failed");
			}
			let mut queued = 0u32;
			// SAFETY: input is a live console handle and queued valid storage.
			if unsafe { GetNumberOfConsoleInputEvents(input.0, &raw mut queued) } == 0 {
				return fail(callback, "counting console input failed");
			}
			// A signaled console with nothing queued: never block in the read, or
			// stop could not end it.
			if queued == 0 {
				continue;
			}
			let mut read = 0u32;
			// SAFETY: records holds BATCH records; at least one is queued, so the
			// read does not block.
			if unsafe { ReadConsoleInputW(input.0, records.as_mut_ptr(), BATCH as u32, &raw mut read) }
				== 0
			{
				return fail(callback, "reading console input failed");
			}
			let mut resized = false;
			for record in &records[..read as usize] {
				match u32::from(record.EventType) {
					KEY_EVENT => {
						// SAFETY: a KEY_EVENT record carries KeyEvent.
						let key = unsafe { record.Event.KeyEvent };
						// SAFETY: UnicodeChar is the W API's member of the union.
						let unit = unsafe { key.uChar.UnicodeChar };
						if unit == 0 {
							continue;
						}
						if key.bKeyDown != 0 {
							let repeat = key.wRepeatCount.max(1);
							units.extend(std::iter::repeat_n(unit, usize::from(repeat)));
						} else if key.wVirtualKeyCode == VK_MENU {
							units.push(unit);
						}
					},
					WINDOW_BUFFER_SIZE_EVENT => resized = true,
					_ => {},
				}
			}
			// A high surrogate whose low half the next batch brings stays for it.
			let keep = units
				.last()
				.is_some_and(|unit| (0xd800..0xdc00).contains(unit));
			let complete = if keep { units.len() - 1 } else { units.len() };
			let text = String::from_utf16_lossy(&units[..complete]);
			units.drain(..complete);
			let size = if resized { window_size() } else { None };
			if text.is_empty() && size.is_none() {
				continue;
			}
			callback.call(
				Ok(ConsoleInputChunk {
					text,
					columns: size.map(|(columns, _)| columns),
					rows: size.map(|(_, rows)| rows),
				}),
				ThreadsafeFunctionCallMode::NonBlocking,
			);
		}
	}

	/// Report that the reader stopped on a failed console call: no input comes
	/// anymore.
	fn fail(callback: &ThreadsafeFunction<ConsoleInputChunk>, what: &str) {
		let error = std::io::Error::last_os_error();
		callback.call(
			Err(napi::Error::from_reason(format!("{what}: {error}"))),
			ThreadsafeFunctionCallMode::NonBlocking,
		);
	}

	/// The stdout console's visible window, in cells.
	fn window_size() -> Option<(u32, u32)> {
		// SAFETY: plain query of the process's own standard handle.
		let stdout = unsafe { GetStdHandle(STD_OUTPUT_HANDLE) };
		let mut info = CONSOLE_SCREEN_BUFFER_INFO::default();
		// SAFETY: info is valid storage; a non-console handle fails without
		// writing.
		if unsafe { GetConsoleScreenBufferInfo(stdout, &raw mut info) } == 0 {
			return None;
		}
		let window = info.srWindow;
		let columns = u32::try_from(i32::from(window.Right) - i32::from(window.Left) + 1).ok()?;
		let rows = u32::try_from(i32::from(window.Bottom) - i32::from(window.Top) + 1).ok()?;
		(columns > 0 && rows > 0).then_some((columns, rows))
	}

	/// The process's stdin handle; `None` when it has none.
	pub(super) fn stdin() -> Option<HANDLE> {
		// SAFETY: plain query of the process's own standard handle.
		let handle = unsafe { GetStdHandle(STD_INPUT_HANDLE) };
		(!handle.is_null() && handle != INVALID_HANDLE_VALUE).then_some(handle)
	}

	pub(super) fn enable_vt_input() -> Option<CONSOLE_MODE> {
		let stdin = stdin()?;
		let mut mode: CONSOLE_MODE = 0;
		// SAFETY: stdin is a live standard handle and mode is valid storage;
		// a handle that is not a console fails without writing.
		if unsafe { GetConsoleMode(stdin, &raw mut mode) } == 0 {
			return None;
		}
		let vt = mode | ENABLE_VIRTUAL_TERMINAL_INPUT;
		(vt == mode || set_mode(stdin, vt)).then_some(mode)
	}

	pub(super) fn set_mode(stdin: HANDLE, mode: CONSOLE_MODE) -> bool {
		// SAFETY: stdin is a live standard handle and the mode a flag word;
		// failure leaves the console as it was.
		unsafe { SetConsoleMode(stdin, mode) != 0 }
	}
}

//! Off-main-thread speculative startup prompt for POSIX TTYs.
//!
//! While Bun evaluates the `main.ts` module graph on the JavaScript main thread,
//! this module renders a bounded two-line prompt (`omp v<version> · <cwd> ·
//! starting session…` + `❯ <draft>`) and polls stdin on a dedicated OS thread.
//! Terminal ownership is bound to a numeric lease token and serialized across
//! start/stop/atexit so early exits and concurrent calls never leak raw mode.

use napi::bindgen_prelude::Buffer;
use napi_derive::napi;

/// Result returned when stopping the native speculative prompt.
#[napi(object)]
pub struct NativePrepaintResult {
	/// Editable unsubmitted draft text typed before handoff (excluding submitted prompts and deferred raw paste/keys).
	pub text: String,
	/// UTF-16 code-unit caret offset inside `text` at handoff.
	pub cursor_offset: u32,
	/// Frozen prompts submitted with Enter during native prepaint, in FIFO order.
	pub submitted_prompts: Vec<String>,
	/// True when at least one prompt was submitted with Enter before handoff.
	pub submitted: bool,
	/// Raw terminal bytes starting at the first paste (bracketed `\x1b[200~` or
	/// wrapped unbracketed multiline burst), capturing pastes and subsequent keys
	/// in exact arrival order for replay through the live TUI stdin decoder.
	pub deferred_raw_input: Option<Buffer>,
}

#[cfg(unix)]
mod imp {
	use std::{
		io::Write,
		os::fd::RawFd,
		sync::{
			Mutex, Once,
			atomic::{AtomicBool, AtomicU32, Ordering},
		},
		thread::{self, JoinHandle},
		time::{Duration, Instant},
	};

	use super::NativePrepaintResult;

	struct SavedTermios {
		fd: RawFd,
		termios: libc::termios,
	}

	struct PrepaintSession {
		lease_id: u32,
		stop: std::sync::Arc<AtomicBool>,
		join: Option<JoinHandle<SessionOutcome>>,
		saved: SavedTermios,
	}

	struct SessionOutcome {
		text: String,
		cursor_offset: u32,
		submitted_prompts: Vec<String>,
		deferred_raw_input: Option<Vec<u8>>,
		aborted_exit_code: Option<i32>,
	}

	static STATE: Mutex<Option<PrepaintSession>> = Mutex::new(None);
	static NEXT_LEASE_ID: AtomicU32 = AtomicU32::new(1);
	static ATEXIT_REGISTERED: Once = Once::new();

	// Dedicated signal/atexit snapshot so an abrupt exit(0) can restore cooked
	// mode even if a lock is held elsewhere.
	static ACTIVE_SAVED: Mutex<Option<SavedTermios>> = Mutex::new(None);

	extern "C" fn prepaint_atexit_restore() {
		if let Ok(mut guard) = ACTIVE_SAVED.try_lock()
			&& let Some(saved) = guard.take()
		{
			// On abnormal/early process exit, restore terminal modes without moving
			// the cursor up or erasing lines that may hold fatal startup diagnostics.
			restore_termios_only(&saved);
		}
	}

	fn write_all_fd(fd: RawFd, mut data: &[u8]) {
		while !data.is_empty() {
			// SAFETY: fd is a valid open file descriptor and data points to valid memory.
			let written = unsafe { libc::write(fd, data.as_ptr().cast::<libc::c_void>(), data.len()) };
			if written <= 0 {
				break;
			}
			data = &data[written as usize..];
		}
	}

	fn restore_termios_only(saved: &SavedTermios) {
		write_all_fd(libc::STDOUT_FILENO, b"\x1b[?2004l\x1b[?25h");
		// SAFETY: saved.termios was captured by tcgetattr on saved.fd.
		unsafe {
			let _ = libc::tcsetattr(saved.fd, libc::TCSANOW, &saved.termios);
		}
	}

	fn clear_prompt_keep_raw() {
		// Clear the two owned rows and show cursor while keeping raw mode and
		// bracketed paste active across the handoff into the live TUI reader.
		write_all_fd(libc::STDOUT_FILENO, b"\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[?25h");
	}

	fn restore_termios_and_clear(saved: &SavedTermios) {
		// Disable bracketed paste, clear the two owned rows, show cursor.
		write_all_fd(
			libc::STDOUT_FILENO,
			b"\x1b[?2004l\r\x1b[2K\x1b[1A\r\x1b[2K\x1b[?25h",
		);
		// SAFETY: saved.termios was captured by tcgetattr on saved.fd.
		unsafe {
			let _ = libc::tcsetattr(saved.fd, libc::TCSANOW, &saved.termios);
		}
	}

	pub fn restore_saved_termios() {
		if let Ok(saved_guard) = ACTIVE_SAVED.lock()
			&& let Some(saved) = saved_guard.as_ref()
		{
			// Restore only the saved OS termios (without touching cursor/paste
			// escape sequences already managed by the TUI driver), keeping the
			// snapshot armed so repeated suspend/resume cycles and final exit
			// all restore the true original canonical baseline.
			// SAFETY: saved.termios was captured by tcgetattr on saved.fd.
			unsafe {
				let _ = libc::tcsetattr(saved.fd, libc::TCSANOW, &saved.termios);
			}
		}
	}

	const MIN_PREPAINT_COLS: usize = 12;

	fn query_terminal_cols() -> Option<usize> {
		// SAFETY: zero-initialized winsize populated by TIOCGWINSZ ioctl.
		unsafe {
			let mut ws: libc::winsize = std::mem::zeroed();
			if libc::ioctl(libc::STDOUT_FILENO, libc::TIOCGWINSZ, &mut ws) == 0 && ws.ws_col > 0 {
				return Some(usize::from(ws.ws_col));
			}
		}
		None
	}

	fn terminal_cols() -> usize {
		query_terminal_cols().unwrap_or(80)
	}

	/// Display width in terminal cells via the crate's shared `text`/`xutf` implementation.
	#[cfg(test)]
	fn char_display_width(ch: char) -> usize {
		if ch.is_control() {
			return 0;
		}
		crate::text::char_width_corrected(ch)
	}

	fn str_display_width(s: &str) -> usize {
		xutf::graphemes_str(s)
			.map(|g| crate::text::grapheme_width_str(g, crate::text::DEFAULT_TAB_WIDTH))
			.sum()
	}

	/// Truncate `s` on grapheme boundaries so its display width does not exceed `max_cells`.
	fn truncate_to_cells(s: &str, max_cells: usize) -> String {
		let mut out = String::new();
		let mut used = 0;
		for g in xutf::graphemes_str(s) {
			let w = crate::text::grapheme_width_str(g, crate::text::DEFAULT_TAB_WIDTH);
			if used + w > max_cells {
				break;
			}
			out.push_str(g);
			used += w;
		}
		out
	}

	/// Strip control characters (C0, DEL, C1) so untrusted strings such as cwd
	/// can never emit terminal escape sequences or move the cursor.
	fn sanitize_terminal_text(raw: &str) -> String {
		let mut out = String::with_capacity(raw.len());
		let mut chars = raw.chars().peekable();
		while let Some(ch) = chars.next() {
			if ch == '\x1b' {
				// Skip CSI (`ESC [ ... final`) or OSC (`ESC ] ... BEL/ST`) payload if present.
				match chars.peek().copied() {
					Some('[') => {
						chars.next();
						for c in chars.by_ref() {
							if ('@'..='~').contains(&c) {
								break;
							}
						}
					},
					Some(']') => {
						chars.next();
						while let Some(c) = chars.next() {
							if c == '\x07' {
								break;
							}
							if c == '\x1b' && chars.peek() == Some(&'\\') {
								chars.next();
								break;
							}
						}
					},
					_ => {},
				}
				continue;
			}
			if ch.is_control() {
				out.push(' ');
			} else {
				out.push(ch);
			}
		}
		out
	}

	fn shorten_cwd(cwd: &str) -> String {
		let abbreviated = if let Ok(home) = std::env::var("HOME")
			&& !home.is_empty()
		{
			if cwd == home {
				"~".to_string()
			} else if let Some(rest) = cwd.strip_prefix(&home)
				&& rest.starts_with('/')
			{
				format!("~{rest}")
			} else {
				cwd.to_string()
			}
		} else {
			cwd.to_string()
		};
		sanitize_terminal_text(&abbreviated)
	}

	/// Byte offset of the grapheme cluster immediately preceding `cursor` (byte offset).
	fn prev_grapheme_boundary(s: &str, cursor: usize) -> usize {
		xutf::graphemes_str(&s[..cursor])
			.last()
			.map_or(0, |g| cursor - g.len())
	}

	/// Byte offset of the grapheme cluster immediately following `cursor` (byte offset).
	fn next_grapheme_boundary(s: &str, cursor: usize) -> usize {
		xutf::graphemes_str(&s[cursor..])
			.next()
			.map_or(s.len(), |g| cursor + g.len())
	}

	struct EditorState {
		/// UTF-8 draft text; `cursor` is always a UTF-8 grapheme boundary byte offset.
		buf: String,
		cursor: usize,
		submitted_prompts: Vec<String>,
		in_paste: bool,
		deferring: bool,
		deferred_raw: Vec<u8>,
	}

	impl EditorState {
		const fn new() -> Self {
			Self {
				buf: String::new(),
				cursor: 0,
				submitted_prompts: Vec::new(),
				in_paste: false,
				deferring: false,
				deferred_raw: Vec::new(),
			}
		}

		fn has_any_input(&self) -> bool {
			!self.buf.is_empty() || !self.submitted_prompts.is_empty() || !self.deferred_raw.is_empty()
		}

		fn clear_all(&mut self) {
			self.buf.clear();
			self.cursor = 0;
			self.submitted_prompts.clear();
			self.in_paste = false;
			self.deferring = false;
			self.deferred_raw.clear();
		}

		fn cursor_utf16_offset(&self) -> u32 {
			self.buf[..self.cursor].encode_utf16().count() as u32
		}

		fn render_line(&self, out: &mut Vec<u8>, cols: usize) {
			// Prompt prefix `❯ ` occupies 2 cells; leave 1 cell slack to avoid auto-wrap.
			if cols <= 1 {
				out.extend_from_slice(b"\r\x1b[2K\x1b[36m\xe2\x9d\xaf\x1b[0m");
				return;
			}
			let max_draft_cells = cols.saturating_sub(3);
			out.extend_from_slice(b"\r\x1b[2K\x1b[36m\xe2\x9d\xaf\x1b[0m ");
			if max_draft_cells == 0 {
				return;
			}

			if self.deferring {
				let notice = truncate_to_cells("[input queued for handoff…]", max_draft_cells);
				out.extend_from_slice(b"\x1b[2m");
				out.extend_from_slice(notice.as_bytes());
				out.extend_from_slice(b"\x1b[0m");
				return;
			}

			// Compute a grapheme-aligned horizontal window containing `self.cursor` whose width <= max_draft_cells.
			let graphemes: Vec<(&str, usize, usize)> = {
				let mut v = Vec::new();
				let mut off = 0usize;
				for g in xutf::graphemes_str(&self.buf) {
					let w = crate::text::grapheme_width_str(g, crate::text::DEFAULT_TAB_WIDTH);
					v.push((g, off, w));
					off += g.len();
				}
				v
			};
			let cursor_g_idx = graphemes
				.iter()
				.position(|&(_, off, _)| off >= self.cursor)
				.unwrap_or(graphemes.len());

			let mut start_g = 0usize;
			let mut cursor_cells: usize = graphemes[..cursor_g_idx].iter().map(|&(_, _, w)| w).sum();
			while start_g < cursor_g_idx && cursor_cells > max_draft_cells {
				cursor_cells = cursor_cells.saturating_sub(graphemes[start_g].2);
				start_g += 1;
			}

			let mut used_cells = 0usize;
			let mut end_g = start_g;
			while end_g < graphemes.len() {
				let w = graphemes[end_g].2;
				if used_cells + w > max_draft_cells {
					break;
				}
				used_cells += w;
				end_g += 1;
			}

			for &(g, _, _) in &graphemes[start_g..end_g] {
				out.extend_from_slice(g.as_bytes());
			}
			if !self.submitted_prompts.is_empty() && self.buf.is_empty() {
				let suffix = format!("({} queued…)", self.submitted_prompts.len());
				if used_cells + str_display_width(&suffix) <= max_draft_cells {
					out.extend_from_slice(b"\x1b[2m");
					out.extend_from_slice(suffix.as_bytes());
					out.extend_from_slice(b"\x1b[0m");
				}
			}
			// Position cursor at exact measured terminal cell column (1-based).
			let target_col = 3 + cursor_cells;
			let _ = write!(out, "\x1b[{target_col}G");
		}
	}

	/// Detect an unbracketed multiline paste arriving in a single `read()` burst,
	/// matching `InputTokenizer.isMultilineBurst()` exactly: no ESC bytes, at least
	/// two completed CR/LF breaks (with `\r\n` counted as one) followed by a
	/// non-CR/LF byte.
	fn is_unbracketed_multiline_burst(chunk: &[u8]) -> bool {
		if chunk.len() < 3 || chunk.contains(&0x1b) {
			return false;
		}
		let mut breaks = 0usize;
		let mut i = 0usize;
		while i < chunk.len() {
			let b = chunk[i];
			if b == b'\r' {
				breaks += 1;
				if i + 1 < chunk.len() && chunk[i + 1] == b'\n' {
					i += 1;
				}
			} else if b == b'\n' {
				breaks += 1;
			} else if breaks >= 2 {
				return true;
			}
			i += 1;
		}
		false
	}

	/// Mirror `InputTokenizer.endsWithTypedEnter`: a final CR when every earlier
	/// line break in the burst is LF (Enter typed immediately after an LF paste).
	fn ends_with_typed_enter(chunk: &[u8]) -> bool {
		let Some((&last, init)) = chunk.split_last() else {
			return false;
		};
		last == b'\r' && !init.contains(&b'\r') && init.contains(&b'\n')
	}

	fn wrap_unbracketed_burst(ed: &mut EditorState, chunk: &[u8]) {
		ed.deferring = true;
		ed.deferred_raw.extend_from_slice(b"\x1b[200~");
		if ends_with_typed_enter(chunk) {
			ed.deferred_raw.extend_from_slice(&chunk[..chunk.len() - 1]);
			ed.deferred_raw.extend_from_slice(b"\x1b[201~\r");
		} else {
			ed.deferred_raw.extend_from_slice(chunk);
			ed.deferred_raw.extend_from_slice(b"\x1b[201~");
		}
	}

	fn paint_initial(version: &str, cwd: &str) {
		let cols = terminal_cols();
		let clean_version = sanitize_terminal_text(version);
		let banner_text = truncate_to_cells(
			&format!("omp v{clean_version} · {} · starting session…", shorten_cwd(cwd)),
			cols.saturating_sub(1).max(8),
		);
		let mut out = Vec::with_capacity(256);
		// Enable bracketed paste and render the bounded 2-line prompt.
		out.extend_from_slice(b"\x1b[?2004h\r\x1b[2K\x1b[2m");
		out.extend_from_slice(banner_text.as_bytes());
		out.extend_from_slice(b"\x1b[0m\r\n\r\x1b[2K\x1b[36m\xe2\x9d\xaf\x1b[0m ");
		write_all_fd(libc::STDOUT_FILENO, &out);
	}

	fn drain_pending_bytes(
		ed: &mut EditorState,
		pending_bytes: &mut Vec<u8>,
		esc_deadline: &mut Option<Instant>,
		esc_timeout: Duration,
	) -> Result<bool, SessionOutcome> {
		let mut dirty = false;
		let mut idx = 0usize;
		while idx < pending_bytes.len() {
			// Inside a bracketed paste: preserve every byte verbatim (including
			// `\x1b[201~`) so the live TUI stdin decoder replays the exact paste.
			if ed.in_paste {
				let slice = &pending_bytes[idx..];
				if let Some(pos) = find_subslice(slice, b"\x1b[201~") {
					ed.deferred_raw.extend_from_slice(&slice[..pos + 6]);
					idx += pos + 6;
					ed.in_paste = false;
					dirty = true;
					continue;
				}
				// Keep up to 5 trailing bytes in case `\x1b[201~` is split across reads;
				// any remaining bytes are flushed verbatim into `deferred_raw` on stop.
				let safe_len = slice.len().saturating_sub(5);
				if safe_len > 0 {
					ed.deferred_raw.extend_from_slice(&slice[..safe_len]);
					idx += safe_len;
				}
				break;
			}

			let b = pending_bytes[idx];

			// Check for bracketed paste start `\x1b[200~`.
			if b == 0x1b {
				let rem = &pending_bytes[idx..];
				if rem.starts_with(b"\x1b[200~") {
					ed.in_paste = true;
					ed.deferring = true;
					ed.deferred_raw.extend_from_slice(b"\x1b[200~");
					idx += 6;
					dirty = true;
					continue;
				}
				if b"\x1b[200~".starts_with(rem) {
					// Incomplete prefix (including lone ESC); wait briefly for follow-up bytes.
					if rem.len() == 1 {
						*esc_deadline = Some(Instant::now() + esc_timeout);
					}
					break;
				}
			}

			// Ctrl+C always clears draft/deferred or aborts (130), even when deferring.
			if b == 0x03 {
				idx += 1;
				if ed.has_any_input() {
					ed.clear_all();
					dirty = true;
					continue;
				}
				return Err(SessionOutcome {
					text: String::new(),
					cursor_offset: 0,
					submitted_prompts: Vec::new(),
					deferred_raw_input: None,
					aborted_exit_code: Some(130),
				});
			}

			// Ctrl+D exits (0) when empty, even when deferring.
			if b == 0x04 && !ed.has_any_input() {
				return Err(SessionOutcome {
					text: String::new(),
					cursor_offset: 0,
					submitted_prompts: Vec::new(),
					deferred_raw_input: None,
					aborted_exit_code: Some(0),
				});
			}

			// Once deferring, forward all subsequent raw bytes verbatim in arrival order.
			if ed.deferring {
				ed.deferred_raw.push(b);
				idx += 1;
				continue;
			}

			if b == 0x1b {
				if idx + 1 >= pending_bytes.len() {
					*esc_deadline = Some(Instant::now() + esc_timeout);
					break;
				}
				let next = pending_bytes[idx + 1];
				if next == b'[' {
					let mut j = idx + 2;
					while j < pending_bytes.len() && !(0x40..=0x7E).contains(&pending_bytes[j]) {
						j += 1;
					}
					if j >= pending_bytes.len() {
						// Incomplete CSI sequence; wait for more bytes.
						break;
					}
					let final_b = pending_bytes[j];
					let params = &pending_bytes[idx + 2..j];
					match final_b {
						b'D' if params.is_empty() => {
							if ed.cursor > 0 {
								ed.cursor = prev_grapheme_boundary(&ed.buf, ed.cursor);
								dirty = true;
							}
						},
						b'C' if params.is_empty() => {
							if ed.cursor < ed.buf.len() {
								ed.cursor = next_grapheme_boundary(&ed.buf, ed.cursor);
								dirty = true;
							}
						},
						b'H' if params.is_empty() => {
							ed.cursor = 0;
							dirty = true;
						},
						b'F' if params.is_empty() => {
							ed.cursor = ed.buf.len();
							dirty = true;
						},
						b'~' if params == b"3" => {
							if ed.cursor < ed.buf.len() {
								let next_b = next_grapheme_boundary(&ed.buf, ed.cursor);
								ed.buf.drain(ed.cursor..next_b);
								dirty = true;
							}
						},
						b'~' if params == b"1" || params == b"7" => {
							ed.cursor = 0;
							dirty = true;
						},
						b'~' if params == b"4" || params == b"8" => {
							ed.cursor = ed.buf.len();
							dirty = true;
						},
						_ => {
							// Modified arrows (e.g. Ctrl/Shift+Left), Up/Down history,
							// CSI-u keys, etc.: defer verbatim to the live TUI decoder.
							ed.deferring = true;
							ed.deferred_raw.extend_from_slice(&pending_bytes[idx..=j]);
							dirty = true;
						},
					}
					idx = j + 1;
					continue;
				}
				if next == b'O' {
					if idx + 2 >= pending_bytes.len() {
						// Incomplete SS3 sequence (`ESC O`); wait for its final byte.
						break;
					}
					match pending_bytes[idx + 2] {
						b'H' => {
							ed.cursor = 0;
							dirty = true;
						},
						b'F' => {
							ed.cursor = ed.buf.len();
							dirty = true;
						},
						_ => {
							ed.deferring = true;
							ed.deferred_raw.extend_from_slice(&pending_bytes[idx..idx + 3]);
							dirty = true;
						},
					}
					idx += 3;
					continue;
				}
				// Alt+key or other ESC sequence: defer verbatim to the live TUI decoder.
				ed.deferring = true;
				ed.deferred_raw.extend_from_slice(&pending_bytes[idx..idx + 2]);
				dirty = true;
				idx += 2;
				continue;
			}

			match b {
				0x04 => {
					// Ctrl+D with non-empty draft: forward delete one grapheme cluster.
					if ed.cursor < ed.buf.len() {
						let next_b = next_grapheme_boundary(&ed.buf, ed.cursor);
						ed.buf.drain(ed.cursor..next_b);
						dirty = true;
					}
					idx += 1;
				},
				b'\r' => {
					if !ed.buf.is_empty() {
						// Freeze the completed prompt in FIFO order and clear the
						// active buffer so subsequent typing starts a fresh prompt
						// without mutating or merging earlier submissions.
						ed.submitted_prompts.push(std::mem::take(&mut ed.buf));
						ed.cursor = 0;
						dirty = true;
					}
					idx += 1;
				},
				b'\n' => {
					// On raw POSIX terminals, LF is Ctrl+J (insert newline in the
					// multiline composer), not Enter. Defer it and subsequent bytes
					// verbatim to the live TUI stdin decoder instead of submitting.
					ed.deferring = true;
					ed.deferred_raw.push(b'\n');
					dirty = true;
					idx += 1;
				},
				0x7f => {
					// DEL Backspace: delete the entire preceding grapheme cluster (e.g. `e\u{0301}` or ZWJ emoji).
					// Leave `0x08` (BS / Ctrl+H) to the fallback deferral path so terminal-aware
					// `rawBackspaceIsCtrl()` (Windows Terminal/WSL, `PI_TUI_RAW_BACKSPACE_IS_CTRL=1`)
					// applies Ctrl+Backspace word deletion in the live decoder.
					if ed.cursor > 0 {
						let prev_b = prev_grapheme_boundary(&ed.buf, ed.cursor);
						ed.buf.drain(prev_b..ed.cursor);
						ed.cursor = prev_b;
						dirty = true;
					}
					idx += 1;
				},
				0x01 => {
					ed.cursor = 0;
					dirty = true;
					idx += 1;
				},
				0x05 => {
					ed.cursor = ed.buf.len();
					dirty = true;
					idx += 1;
				},
				b if b >= 0x20 && b < 0x7f => {
					ed.buf.insert(ed.cursor, b as char);
					ed.cursor += 1;
					dirty = true;
					idx += 1;
				},
				b if b >= 0x80 => {
					let rem = &pending_bytes[idx..];
					match std::str::from_utf8(rem) {
						Ok(s) => {
							if let Some(ch) = s.chars().next() {
								if !ch.is_control() {
									ed.buf.insert(ed.cursor, ch);
									ed.cursor += ch.len_utf8();
									dirty = true;
								}
								idx += ch.len_utf8();
							} else {
								idx += 1;
							}
						},
						Err(e) => {
							if e.valid_up_to() > 0 {
								// Consume only the next single Unicode scalar so any following
								// ASCII control bytes (e.g. Backspace, Enter) are dispatched
								// normally on the next iteration.
								if let Ok(valid) = std::str::from_utf8(&rem[..e.valid_up_to()])
									&& let Some(ch) = valid.chars().next()
								{
									if !ch.is_control() {
										ed.buf.insert(ed.cursor, ch);
										ed.cursor += ch.len_utf8();
										dirty = true;
									}
									idx += ch.len_utf8();
								} else {
									idx += 1;
								}
							} else if e.error_len().is_none() {
								// Incomplete UTF-8 sequence at end of buffer; wait for next read.
								break;
							} else {
								idx += e.error_len().unwrap_or(1);
							}
						},
					}
				},
				_ => {
					// Unhandled control keys (Ctrl+B/F/K/U/V/W, Tab, etc.): defer
					// verbatim with all subsequent bytes to the live TUI editor so
					// kill-ring, word boundaries, and editor keybindings match exactly.
					ed.deferring = true;
					ed.deferred_raw.push(b);
					dirty = true;
					idx += 1;
				},
			}
		}

		if idx > 0 {
			pending_bytes.drain(..idx);
		}
		Ok(dirty)
	}

	fn run_reader_loop(stop: std::sync::Arc<AtomicBool>) -> SessionOutcome {
		const ESC_TIMEOUT: Duration = Duration::from_millis(50);
		const BURST_TIMEOUT: Duration = Duration::from_millis(50);

		let mut ed = EditorState::new();
		let mut raw_buf = [0u8; 512];
		let mut pending_bytes: Vec<u8> = Vec::new();
		let mut burst_buf: Vec<u8> = Vec::new();
		let mut out_buf: Vec<u8> = Vec::with_capacity(256);
		let mut esc_deadline: Option<Instant> = None;
		let mut burst_deadline: Option<Instant> = None;

		while !stop.load(Ordering::Relaxed) {
			let mut pfd = libc::pollfd { fd: libc::STDIN_FILENO, events: libc::POLLIN, revents: 0 };
			let mut poll_ms: i32 = 25;
			let now = Instant::now();
			for deadline in [esc_deadline, burst_deadline].into_iter().flatten() {
				let rem = deadline.saturating_duration_since(now).as_millis();
				poll_ms = poll_ms.min(rem.min(25) as i32);
			}
			// SAFETY: pfd points to a valid pollfd on the stack.
			let ready = unsafe { libc::poll(&mut pfd, 1, poll_ms) };
			if ready < 0 {
				let err = std::io::Error::last_os_error();
				if err.raw_os_error() == Some(libc::EINTR) {
					continue;
				}
				break;
			}
			let now = Instant::now();
			let mut dirty = false;
			// Expire a lone ESC (matching `InputTokenizer`'s `keyTimeout`): emit an
			// unambiguous CSI-u Escape (`\x1b[27u`) and defer subsequent keys so
			// Vim Normal-mode commands (`ESC`, pause, `dd`) work in the live editor
			// while non-Vim keys (`ESC`, pause, `X`) are never swallowed as `Alt+X`.
			if let Some(deadline) = esc_deadline
				&& now >= deadline
			{
				esc_deadline = None;
				if pending_bytes == [0x1b] && !ed.in_paste {
					ed.deferring = true;
					ed.deferred_raw.extend_from_slice(b"\x1b[27u");
					pending_bytes.clear();
					dirty = true;
				}
			}
			// Expire a held single-break candidate on its fixed 50 ms deadline
			// (matching `InputTokenizer.#feedBurst()`), even while stdin stays
			// continuously readable, so ordinary typed Enters are never folded
			// into a single paste by subsequent spaced typing.
			if let Some(deadline) = burst_deadline
				&& now >= deadline
			{
				burst_deadline = None;
				if !burst_buf.is_empty() {
					pending_bytes.extend_from_slice(&burst_buf);
					burst_buf.clear();
					match drain_pending_bytes(&mut ed, &mut pending_bytes, &mut esc_deadline, ESC_TIMEOUT) {
						Ok(d) => dirty |= d,
						Err(outcome) => return outcome,
					}
				}
			}
			if ready == 0 {
				if dirty {
					out_buf.clear();
					ed.render_line(&mut out_buf, terminal_cols());
					write_all_fd(libc::STDOUT_FILENO, &out_buf);
				}
				continue;
			}
			if (pfd.revents & (libc::POLLHUP | libc::POLLERR | libc::POLLNVAL)) != 0
				&& (pfd.revents & libc::POLLIN) == 0
			{
				break;
			}
			// SAFETY: raw_buf is valid writable memory.
			let n = unsafe {
				libc::read(
					libc::STDIN_FILENO,
					raw_buf.as_mut_ptr().cast::<libc::c_void>(),
					raw_buf.len(),
				)
			};
			if n <= 0 {
				break;
			}
			esc_deadline = None;
			let chunk = &raw_buf[..n as usize];
			// Accumulate unbracketed CR/LF burst candidates across reads (matching
			// `InputTokenizer.#feedBurst()`): pastes larger than the 512-byte read
			// buffer accumulate until two completed breaks + following text confirm
			// a paste, or the 50 ms window expires for an ordinary typed Enter.
			if !ed.deferring && pending_bytes.is_empty() {
				if !chunk.contains(&0x1b)
					&& !chunk.contains(&0x03)
					&& (!burst_buf.is_empty() || chunk.iter().any(|&b| b == b'\r' || b == b'\n'))
				{
					burst_buf.extend_from_slice(chunk);
					burst_deadline.get_or_insert_with(|| Instant::now() + BURST_TIMEOUT);
					if is_unbracketed_multiline_burst(&burst_buf) {
						wrap_unbracketed_burst(&mut ed, &burst_buf);
						burst_buf.clear();
						burst_deadline = None;
						dirty = true;
					}
					if dirty {
						out_buf.clear();
						ed.render_line(&mut out_buf, terminal_cols());
						write_all_fd(libc::STDOUT_FILENO, &out_buf);
					}
					continue;
				}
				if !burst_buf.is_empty() {
					burst_deadline = None;
					pending_bytes.extend_from_slice(&burst_buf);
					burst_buf.clear();
				}
			}
			pending_bytes.extend_from_slice(chunk);

			match drain_pending_bytes(&mut ed, &mut pending_bytes, &mut esc_deadline, ESC_TIMEOUT) {
				Ok(d) => dirty |= d,
				Err(outcome) => return outcome,
			}
			if dirty {
				out_buf.clear();
				ed.render_line(&mut out_buf, terminal_cols());
				write_all_fd(libc::STDOUT_FILENO, &out_buf);
			}
		}

		// Flush any break-bearing candidate still held when handoff stops the reader:
		// never promote an unexpired break-bearing candidate into a submitted prompt,
		// because the rest of an unbracketed paste may still be queued in the TTY.
		if !burst_buf.is_empty() {
			if is_unbracketed_multiline_burst(&burst_buf) {
				wrap_unbracketed_burst(&mut ed, &burst_buf);
			} else {
				ed.deferred_raw.extend_from_slice(&burst_buf);
			}
		}

		// Always preserve any buffered trailing bytes (split UTF-8 scalars, incomplete
		// CSI/paste openers, lone ESC, or an unfinished bracketed paste) so handoff
		// never drops input. Encode a trailing lone ESC as `\x1b[27u` so it cannot
		// fuse with the first live keystroke after handoff.
		if pending_bytes == [0x1b] && !ed.in_paste {
			ed.deferred_raw.extend_from_slice(b"\x1b[27u");
		} else if !pending_bytes.is_empty() {
			ed.deferred_raw.extend_from_slice(&pending_bytes);
		}
		let deferred_raw_input = if ed.deferred_raw.is_empty() {
			None
		} else {
			Some(ed.deferred_raw)
		};
		let cursor_offset = ed.cursor_utf16_offset();

		SessionOutcome {
			text: ed.buf,
			cursor_offset,
			submitted_prompts: ed.submitted_prompts,
			deferred_raw_input,
			aborted_exit_code: None,
		}
	}

	fn find_subslice(haystack: &[u8], needle: &[u8]) -> Option<usize> {
		if needle.is_empty() || haystack.len() < needle.len() {
			return None;
		}
		haystack.windows(needle.len()).position(|w| w == needle)
	}

	pub fn start(version: String, cwd: String) -> u32 {
		// SAFETY: isatty on standard file descriptors is always safe.
		unsafe {
			if libc::isatty(libc::STDIN_FILENO) != 1 || libc::isatty(libc::STDOUT_FILENO) != 1 {
				return 0;
			}
		}
		// Skip native prepaint on ultra-narrow terminals (< 12 columns) where the
		// two-row banner/prompt layout cannot fit without wrapping extra rows.
		if let Some(cols) = query_terminal_cols()
			&& cols < MIN_PREPAINT_COLS
		{
			return 0;
		}

		let Ok(mut guard) = STATE.lock() else {
			return 0;
		};
		if guard.is_some() {
			return 0;
		}

		// SAFETY: tcgetattr/tcsetattr on verified TTY fd.
		let orig = unsafe {
			let mut t: libc::termios = std::mem::zeroed();
			if libc::tcgetattr(libc::STDIN_FILENO, &mut t) != 0 {
				return 0;
			}
			let mut raw = t;
			libc::cfmakeraw(&mut raw);
			raw.c_oflag |= libc::OPOST | libc::ONLCR;
			if libc::tcsetattr(libc::STDIN_FILENO, libc::TCSANOW, &raw) != 0 {
				return 0;
			}
			t
		};

		ATEXIT_REGISTERED.call_once(|| {
			// SAFETY: prepaint_atexit_restore is a valid extern "C" fn with no unwinding.
			unsafe {
				libc::atexit(prepaint_atexit_restore);
			}
		});
		if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
			*saved_guard = Some(SavedTermios { fd: libc::STDIN_FILENO, termios: orig });
		}

		paint_initial(&version, &cwd);

		let mut lease_id = NEXT_LEASE_ID.fetch_add(1, Ordering::Relaxed);
		if lease_id == 0 {
			lease_id = NEXT_LEASE_ID.fetch_add(1, Ordering::Relaxed);
		}
		let stop = std::sync::Arc::new(AtomicBool::new(false));
		let stop_thread = std::sync::Arc::clone(&stop);
		let saved_for_abort = SavedTermios { fd: libc::STDIN_FILENO, termios: orig };

		let join = match thread::Builder::new().name("omp-prepaint".to_string()).spawn(move || {
			let outcome = run_reader_loop(stop_thread);
			if let Some(code) = outcome.aborted_exit_code {
				if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
					saved_guard.take();
				}
				restore_termios_and_clear(&saved_for_abort);
				// SAFETY: terminal has been restored before exiting with standard status.
				unsafe {
					libc::_exit(code);
				}
			}
			outcome
		}) {
			Ok(handle) => handle,
			Err(_) => {
				if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
					saved_guard.take();
				}
				restore_termios_and_clear(&SavedTermios { fd: libc::STDIN_FILENO, termios: orig });
				return 0;
			},
		};

		*guard = Some(PrepaintSession {
			lease_id,
			stop,
			join: Some(join),
			saved: SavedTermios { fd: libc::STDIN_FILENO, termios: orig },
		});
		lease_id
	}

	/// Stop the active native prepaint session. When `lease_id` is `Some(id)`,
	/// only stops the session if the active lease matches `id` so unrelated
	/// callers cannot steal another launch's terminal ownership or draft.
	/// When `keep_raw` is `true`, clears the two prompt rows while leaving stdin
	/// in raw mode (with `ACTIVE_SAVED` still armed for `restore_saved_termios`
	/// and `atexit`) so an in-flight paste never hits cooked-mode line discipline
	/// before the live TUI takes over.
	pub fn stop(lease_id: Option<u32>, keep_raw: bool, clear_rows: bool) -> Option<NativePrepaintResult> {
		let Ok(mut guard) = STATE.lock() else {
			return None;
		};
		if let Some(expected) = lease_id {
			match guard.as_ref() {
				Some(active) if active.lease_id == expected => {},
				_ => return None,
			}
		}
		let mut session = guard.take()?;
		session.stop.store(true, Ordering::Relaxed);
		let outcome = session.join.take().and_then(|h| h.join().ok());
		if keep_raw {
			if clear_rows {
				clear_prompt_keep_raw();
			}
		} else {
			if let Ok(mut saved_guard) = ACTIVE_SAVED.lock() {
				saved_guard.take();
			}
			if clear_rows {
				restore_termios_and_clear(&session.saved);
			} else {
				restore_termios_only(&session.saved);
			}
		}
		drop(guard);

		let outcome = outcome?;
		let submitted = !outcome.submitted_prompts.is_empty();
		Some(NativePrepaintResult {
			text: outcome.text,
			cursor_offset: outcome.cursor_offset,
			submitted_prompts: outcome.submitted_prompts,
			submitted,
			deferred_raw_input: outcome.deferred_raw_input.map(Into::into),
		})
	}

	#[cfg(test)]
	pub(super) fn sanitize_terminal_text_for_test(raw: &str) -> String {
		sanitize_terminal_text(raw)
	}

	#[cfg(test)]
	pub(super) fn char_display_width_for_test(ch: char) -> usize {
		char_display_width(ch)
	}

	#[cfg(test)]
	pub(super) fn truncate_to_cells_for_test(s: &str, max_cells: usize) -> String {
		truncate_to_cells(s, max_cells)
	}
}

#[cfg(not(unix))]
mod imp {
	use super::NativePrepaintResult;

	pub fn start(_version: String, _cwd: String) -> u32 {
		0
	}

	pub fn stop(_lease_id: Option<u32>, _keep_raw: bool, _clear_rows: bool) -> Option<NativePrepaintResult> {
		None
	}

	pub fn restore_saved_termios() {}
}

/// Start the native off-main-thread speculative startup prompt on POSIX TTYs.
/// Returns a non-zero lease id when started, or `0` when skipped/unavailable.
#[napi]
pub fn start_native_prepaint(version: String, cwd: String) -> u32 {
	imp::start(version, cwd)
}

/// Stop the native speculative prompt (if owned by `lease_id`, or unconditionally
/// when `lease_id` is omitted), optionally clear the two-line prompt (default
/// `true`; pass `false` from exit hooks so fatal diagnostics are not erased),
/// optionally keep raw mode active for an immediate TUI handoff, and return any
/// captured draft or deferred raw input.
#[napi]
pub fn stop_native_prepaint(
	lease_id: Option<u32>,
	keep_raw: Option<bool>,
	clear_rows: Option<bool>,
) -> Option<NativePrepaintResult> {
	imp::stop(lease_id, keep_raw.unwrap_or(false), clear_rows.unwrap_or(true))
}

/// Restore the original cooked termios saved before `start_native_prepaint`
/// when `stop_native_prepaint(..., true)` kept raw mode across a TUI handoff.
#[napi]
pub fn restore_native_prepaint_termios() {
	imp::restore_saved_termios();
}

#[cfg(all(test, unix))]
mod tests {
	use super::imp::*;

	#[test]
	fn sanitizes_escape_and_control_characters_in_cwd() {
		let dirty = "/tmp/foo\x1b[31mbar\x1b]0;evil\x07\nbaz\x7f";
		let clean = sanitize_terminal_text_for_test(dirty);
		assert!(!clean.contains('\x1b'));
		assert!(!clean.contains('\x07'));
		assert!(!clean.contains('\n'));
		assert!(!clean.contains('\x7f'));
		assert!(clean.contains("foo"));
		assert!(clean.contains("bar"));
		assert!(clean.contains("baz"));
	}

	#[test]
	fn measures_wide_cells_and_clamps_narrow_viewport() {
		assert_eq!(char_display_width_for_test('a'), 1);
		assert_eq!(char_display_width_for_test('中'), 2);
		assert_eq!(char_display_width_for_test('⌚'), 2);
		assert_eq!(char_display_width_for_test('\u{0301}'), 0);
		let clamped = truncate_to_cells_for_test("中中中中中", 5);
		assert_eq!(clamped, "中中");
		assert_eq!(truncate_to_cells_for_test("⌚⌚⌚⌚⌚", 5), "⌚⌚");
	}
}

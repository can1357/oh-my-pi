//! Native crash diagnostics.
//!
//! Installs Rust-side panic and allocation-error hooks the first time the
//! native module loads, so any crash inside `omp-natives` writes an actionable
//! record (thread, payload, backtrace) to disk and to stderr before the host
//! process exits.
//!
//! Without these hooks, Bun receives only the bare
//! `memory allocation of N bytes failed` line and aborts with no stack —
//! see issue #2211 ("Windows crash: Rust allocator failure after tasklist.exe
//! popup"). The cdylib builds with `panic = "unwind"`, so a panic in vendored
//! uutils code unwinds to the shell boundary and is recovered as a failed
//! command, and a panic in a `task::blocking` worker is caught at the napi
//! boundary and surfaces as a rejected JS Promise; such recoverable panics are
//! logged to disk only, while fatal crashes (allocation failure, or panics
//! with no active recovery scope) still get the stderr dump + process exit.
//! Either way the record stays diagnosable.
//!
//! Notes:
//! - Backtraces are captured via [`Backtrace::force_capture`], so they work
//!   regardless of `RUST_BACKTRACE`.
//! - The crash log path mirrors the JS side (`packages/utils/src/dirs.ts`):
//!   `$XDG_STATE_HOME/omp/logs/` on Linux / macOS when the user has migrated to
//!   XDG (i.e. that directory already exists and `PI_CODING_AGENT_DIR` isn't
//!   pointed somewhere custom), otherwise `<home>/<PI_CONFIG_DIR>/logs/`
//!   (defaulting to `~/.omp/logs/`).
//! - This crate's own unit-test build writes to a per-user temp dir instead
//!   (see `test_logs_dir`). The release addon a `bun test` process loads is not
//!   a test build, so its crash reports still go to the path above while that
//!   process's JS logs go to the temp dir.
//! - Hook installation is idempotent across repeated module loads.

use std::{
	alloc::Layout,
	backtrace::Backtrace,
	cell::Cell,
	ffi::OsStr,
	fmt::{NumBuffer, Write as _},
	fs::{self, OpenOptions},
	io::Write as _,
	path::{Path, PathBuf},
	process,
	sync::{
		Once,
		atomic::{AtomicBool, Ordering},
	},
	thread,
	time::{SystemTime, UNIX_EPOCH},
};

/// Default directory name for OMP's per-user state (overridable via
/// `PI_CONFIG_DIR`, matching `packages/utils/src/dirs.ts`).
const DEFAULT_CONFIG_DIR: &str = ".omp";

/// App name used as the XDG-root subdirectory (`$XDG_STATE_HOME/omp/`),
/// matching `APP_NAME` in `packages/utils/src/dirs.ts`.
#[cfg(any(target_os = "linux", target_os = "macos"))]
const APP_NAME: &str = "omp";

static INSTALL: Once = Once::new();
static ALLOC_HOOK_ACTIVE: AtomicBool = AtomicBool::new(false);

thread_local! {
	/// Active `task::blocking` panic recovery frames on this thread.
	///
	/// The panic hook runs before [`std::panic::catch_unwind`] returns. A
	/// borrow-free `Cell` lets the hook recognize panics that are already inside
	/// a known recovery boundary without touching potentially borrowed task
	/// state while the stack is unwinding.
	static BLOCKING_TASK_PANIC_SCOPE_DEPTH: Cell<usize> = const { Cell::new(0) };
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum PanicDisposition {
	/// No recovery boundary is active: persist the report, echo it to stderr,
	/// and chain to the default hook (which ends the process).
	Fatal,
	/// The panic will be caught and mapped to a failed command / rejected
	/// Promise: persist the report to the crash log for diagnosis, but keep
	/// stderr quiet and do not chain to the default hook.
	LoggedRecoverable,
}

/// Install the panic and allocation-error hooks. Idempotent.
pub fn install() {
	INSTALL.call_once(|| {
		let prev_panic = std::panic::take_hook();
		std::panic::set_hook(Box::new(move |info| match panic_disposition() {
			PanicDisposition::LoggedRecoverable => {
				let report = format_panic_report(info);
				persist(&report, CrashKind::Panic, false);
			},
			PanicDisposition::Fatal => {
				let report = format_panic_report(info);
				persist(&report, CrashKind::Panic, true);
				prev_panic(info);
			},
		}));

		std::alloc::set_alloc_error_hook(|layout| {
			// Print the canonical line before doing anything allocation-prone.
			// Capture raw IPs onto the stack up front so a secondary allocation
			// failure inside `Backtrace::force_capture` or `String` formatting can
			// still emit module+RVA frames to stderr before aborting.
			write_alloc_failure_line(std::io::stderr(), layout.size());
			let mut raw_ips = [0usize; MAX_RAW_FRAMES];
			let raw_len = capture_raw_frames(&mut raw_ips);
			if ALLOC_HOOK_ACTIVE.swap(true, Ordering::AcqRel) {
				write_raw_frames_io(std::io::stderr(), &raw_ips[..raw_len]);
				process::abort();
			}
			let report = format_alloc_report_with_frames(layout, &raw_ips[..raw_len]);
			persist(&report, CrashKind::Alloc, true);
			process::abort();
		});
	});
}

/// Run `f` inside a `task::blocking` panic recovery boundary.
///
/// The global panic hook checks this thread-local scope before reporting a
/// panic. When a blocking worker closure panics, [`std::panic::catch_unwind`]
/// will turn it into a rejected JS Promise, so the hook downgrades the panic
/// to [`PanicDisposition::LoggedRecoverable`]: the report (location +
/// backtrace) is still persisted to the crash log, but nothing is echoed to
/// stderr and the default hook is not chained.
pub(crate) fn blocking_task_panic_scope<R>(f: impl FnOnce() -> R) -> R {
	struct Guard;

	impl Drop for Guard {
		fn drop(&mut self) {
			BLOCKING_TASK_PANIC_SCOPE_DEPTH.update(|d| d.saturating_sub(1));
		}
	}

	BLOCKING_TASK_PANIC_SCOPE_DEPTH.update(|d| d + 1);
	let _guard = Guard;
	f()
}

fn blocking_task_panic_scope_active() -> bool {
	BLOCKING_TASK_PANIC_SCOPE_DEPTH.with(|d| d.get() > 0)
}

fn panic_disposition() -> PanicDisposition {
	if blocking_task_panic_scope_active() || omp_shell::panic_scope_active() {
		PanicDisposition::LoggedRecoverable
	} else {
		PanicDisposition::Fatal
	}
}

#[derive(Clone, Copy)]
enum CrashKind {
	Panic,
	Alloc,
}

impl CrashKind {
	const fn as_str(self) -> &'static str {
		match self {
			Self::Panic => "panic",
			Self::Alloc => "alloc",
		}
	}
}

const MAX_RAW_FRAMES: usize = 64;

fn format_panic_report(info: &std::panic::PanicHookInfo<'_>) -> String {
	let mut raw_ips = [0usize; MAX_RAW_FRAMES];
	let raw_len = capture_raw_frames(&mut raw_ips);
	let bt = Backtrace::force_capture();
	let location = info.location().map_or_else(
		|| String::from("<unknown>"),
		|l| format!("{}:{}:{}", l.file(), l.line(), l.column()),
	);
	let mut out = report_header(CrashKind::Panic);
	let _ = writeln!(out, "location: {location}");
	let _ = writeln!(out, "message:  {}", panic_payload(info.payload()));
	append_raw_frames_str(&mut out, &raw_ips[..raw_len]);
	let _ = writeln!(out, "backtrace:\n{bt}");
	out
}

#[cfg(test)]
fn format_alloc_report(layout: Layout) -> String {
	let mut raw_ips = [0usize; MAX_RAW_FRAMES];
	let raw_len = capture_raw_frames(&mut raw_ips);
	format_alloc_report_with_frames(layout, &raw_ips[..raw_len])
}

fn format_alloc_report_with_frames(layout: Layout, raw_ips: &[usize]) -> String {
	// Capturing a backtrace allocates. If the global allocator is in a state
	// where small allocations keep failing this will recurse into the hook —
	// `Backtrace::force_capture` swallows the secondary failure internally and
	// returns an empty backtrace, while `raw_ips` was already captured onto the
	// stack with zero heap allocations.
	let bt = Backtrace::force_capture();
	let mut out = report_header(CrashKind::Alloc);
	let _ = writeln!(out, "size:      {} bytes", layout.size());
	let _ = writeln!(out, "alignment: {} bytes", layout.align());
	append_raw_frames_str(&mut out, raw_ips);
	let _ = writeln!(out, "backtrace:\n{bt}");
	out
}

fn report_header(kind: CrashKind) -> String {
	let thread_name = thread::current().name().unwrap_or("<unnamed>").to_owned();
	let now_ms = unix_millis();
	let mut out = format!(
		"omp-natives {kind} crash\npid:       {pid}\nthread:    {thread_name}\ntimestamp: {now_ms} \
		 (unix ms)\n",
		kind = kind.as_str(),
		pid = process::id(),
	);
	if let Some(m) = resolve_module((install as *const ()).addr()) {
		let _ = writeln!(out, "module:    {} (base {:#x})", m.name(), m.base);
	}
	out
}

/// Stack-allocated module identity (`name` + load `base`) so resolution works
/// inside the OOM hook without touching the heap.
struct ResolvedModule {
	name_buf: [u8; 256],
	name_len: usize,
	base:     usize,
}

impl ResolvedModule {
	fn from_bytes(bytes: &[u8], base: usize) -> Self {
		let mut name_buf = [0u8; 256];
		let mut len = 0;
		for &b in bytes.iter().take(name_buf.len()) {
			name_buf[len] = if b.is_ascii_graphic() || b == b' ' {
				b
			} else {
				b'?'
			};
			len += 1;
		}
		if len == 0 {
			let fallback = b"<unknown>";
			name_buf[..fallback.len()].copy_from_slice(fallback);
			len = fallback.len();
		}
		Self { name_buf, name_len: len, base }
	}

	#[cfg(windows)]
	fn from_utf16_lossy(units: &[u16], base: usize) -> Self {
		let mut raw = [0u8; 256];
		let mut len = 0;
		for &u in units.iter().take(raw.len()) {
			raw[len] = u8::try_from(u)
				.ok()
				.filter(|b| b.is_ascii_graphic() || *b == b' ')
				.unwrap_or(b'?');
			len += 1;
		}
		Self::from_bytes(&raw[..len], base)
	}

	fn name(&self) -> &str {
		// Guaranteed ASCII by `from_bytes`.
		std::str::from_utf8(&self.name_buf[..self.name_len]).unwrap_or("<unknown>")
	}
}

#[cfg(unix)]
fn basename_bytes(path: &[u8]) -> &[u8] {
	path
		.iter()
		.rposition(|&b| b == b'/')
		.map_or(path, |idx| &path[idx + 1..])
}

#[cfg(unix)]
fn resolve_module(addr: usize) -> Option<ResolvedModule> {
	if addr == 0 {
		return None;
	}
	// SAFETY: `Dl_info` is a plain C struct of pointers safe to zero-initialize.
	let mut info: libc::Dl_info = unsafe { std::mem::zeroed() };
	// SAFETY: `dladdr` inspects dynamic-linker tables for `addr` and writes only
	// to `info`.
	let ok = unsafe {
		libc::dladdr(std::ptr::with_exposed_provenance::<std::ffi::c_void>(addr), &raw mut info)
	};
	if ok == 0 || info.dli_fbase.is_null() {
		return None;
	}
	let base = info.dli_fbase.addr();
	if addr < base {
		return None;
	}
	let bytes = if info.dli_fname.is_null() {
		b"<unknown>".as_slice()
	} else {
		// SAFETY: `dladdr` sets `dli_fname` to a valid NUL-terminated C string
		// when non-null.
		let raw = unsafe { std::ffi::CStr::from_ptr(info.dli_fname) }.to_bytes();
		basename_bytes(raw)
	};
	Some(ResolvedModule::from_bytes(bytes, base))
}

#[cfg(windows)]
fn resolve_module(addr: usize) -> Option<ResolvedModule> {
	const GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT: u32 = 0x0000_0002;
	const GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS: u32 = 0x0000_0004;
	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn GetModuleHandleExW(
			dw_flags: u32,
			lp_module_name: *const u16,
			ph_module: *mut *mut std::ffi::c_void,
		) -> i32;
		fn GetModuleFileNameW(
			h_module: *mut std::ffi::c_void,
			lp_filename: *mut u16,
			n_size: u32,
		) -> u32;
	}
	if addr == 0 {
		return None;
	}
	let mut module: *mut std::ffi::c_void = std::ptr::null_mut();
	// SAFETY: `FROM_ADDRESS | UNCHANGED_REFCOUNT` queries the PEB loader table
	// for the module containing `addr` without altering reference counts.
	let ok = unsafe {
		GetModuleHandleExW(
			GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
			std::ptr::with_exposed_provenance::<u16>(addr),
			&raw mut module,
		)
	};
	if ok == 0 || module.is_null() {
		return None;
	}
	let base = module.addr();
	if addr < base {
		return None;
	}
	let mut wide = [0u16; 512];
	// SAFETY: `wide` is a valid writable stack buffer of `wide.len()` UTF-16
	// code units.
	let len = unsafe { GetModuleFileNameW(module, wide.as_mut_ptr(), wide.len() as u32) } as usize;
	let slice = &wide[..len.min(wide.len())];
	let start = slice
		.iter()
		.rposition(|&c| c == u16::from(b'\\') || c == u16::from(b'/'))
		.map_or(0, |idx| idx + 1);
	Some(ResolvedModule::from_utf16_lossy(&slice[start..], base))
}

#[cfg(unix)]
fn capture_raw_frames(buf: &mut [usize; MAX_RAW_FRAMES]) -> usize {
	// `_Unwind_Reason_Code` is a C enum, but unwinders return values beyond the
	// two used here (libgcc reports `_URC_FATAL_PHASE1_ERROR` when the callback
	// stops the walk early), so model it as a plain `c_int` rather than a Rust
	// enum, where an unlisted discriminant would be undefined behavior.
	type UnwindReasonCode = std::ffi::c_int;
	const URC_NO_REASON: UnwindReasonCode = 0;
	const URC_END_OF_STACK: UnwindReasonCode = 5;
	unsafe extern "C" {
		fn _Unwind_Backtrace(
			trace: extern "C" fn(*mut std::ffi::c_void, *mut std::ffi::c_void) -> UnwindReasonCode,
			trace_argument: *mut std::ffi::c_void,
		) -> UnwindReasonCode;
		fn _Unwind_GetIP(ctx: *mut std::ffi::c_void) -> usize;
	}
	struct WalkState<'a> {
		buf:  &'a mut [usize; MAX_RAW_FRAMES],
		len:  usize,
		skip: usize,
	}
	extern "C" fn step(ctx: *mut std::ffi::c_void, arg: *mut std::ffi::c_void) -> UnwindReasonCode {
		// SAFETY: `arg` points to `WalkState` on `capture_raw_frames`'s stack
		// frame.
		let state = unsafe { &mut *arg.cast::<WalkState<'_>>() };
		// SAFETY: `ctx` is the active frame context supplied by
		// `_Unwind_Backtrace`.
		let ip = unsafe { _Unwind_GetIP(ctx) };
		if state.skip > 0 {
			state.skip -= 1;
			return URC_NO_REASON;
		}
		if ip != 0 {
			if state.len >= MAX_RAW_FRAMES {
				return URC_END_OF_STACK;
			}
			state.buf[state.len] = ip;
			state.len += 1;
		}
		URC_NO_REASON
	}
	let mut state = WalkState { buf, len: 0, skip: 1 };
	// SAFETY: `step` does not unwind and only mutates `state` for the duration
	// of the call.
	unsafe {
		let _ = _Unwind_Backtrace(step, (&raw mut state).cast::<std::ffi::c_void>());
	}
	state.len
}

#[cfg(windows)]
fn capture_raw_frames(buf: &mut [usize; MAX_RAW_FRAMES]) -> usize {
	#[link(name = "kernel32")]
	unsafe extern "system" {
		fn RtlCaptureStackBackTrace(
			frames_to_skip: u32,
			frames_to_capture: u32,
			back_trace: *mut *mut std::ffi::c_void,
			back_trace_hash: *mut u32,
		) -> u16;
	}
	// SAFETY: `usize` and `*mut c_void` have identical size and alignment, and
	// `buf` has `MAX_RAW_FRAMES` elements.
	let count = unsafe {
		RtlCaptureStackBackTrace(
			1,
			MAX_RAW_FRAMES as u32,
			buf.as_mut_ptr().cast::<*mut std::ffi::c_void>(),
			std::ptr::null_mut(),
		)
	} as usize;
	count.min(MAX_RAW_FRAMES)
}

fn append_raw_frames_str(out: &mut String, ips: &[usize]) {
	let _ = writeln!(out, "raw_frames:");
	for (idx, &ip) in ips.iter().enumerate() {
		if let Some(m) = resolve_module(ip) {
			let rva = ip - m.base;
			let _ = writeln!(out, "  {idx:2}: {ip:#x} ({}+{rva:#x})", m.name());
		} else {
			let _ = writeln!(out, "  {idx:2}: {ip:#x}");
		}
	}
}

fn format_hex_usize(buf: &mut [u8; 18], mut value: usize) -> &[u8] {
	const HEX: &[u8; 16] = b"0123456789abcdef";
	let mut pos = buf.len();
	if value == 0 {
		pos -= 1;
		buf[pos] = b'0';
	} else {
		while value > 0 {
			pos -= 1;
			buf[pos] = HEX[value & 0xf];
			value >>= 4;
		}
	}
	pos -= 1;
	buf[pos] = b'x';
	pos -= 1;
	buf[pos] = b'0';
	&buf[pos..]
}

fn write_raw_frames_io(mut out: impl std::io::Write, ips: &[usize]) {
	let _ = out.write_all(b"raw_frames:\n");
	let mut hex_ip = [0u8; 18];
	let mut hex_rva = [0u8; 18];
	for (idx, &ip) in ips.iter().enumerate() {
		let _ = out.write_all(b"  ");
		let mut dec = NumBuffer::new();
		let idx_bytes = idx.format_into(&mut dec);
		if idx_bytes.len() < 2 {
			let _ = out.write_all(b" ");
		}
		let _ = out.write_all(idx_bytes.as_bytes());
		let _ = out.write_all(b": ");
		let _ = out.write_all(format_hex_usize(&mut hex_ip, ip));
		if let Some(m) = resolve_module(ip) {
			let rva = ip - m.base;
			let _ = out.write_all(b" (");
			let _ = out.write_all(m.name().as_bytes());
			let _ = out.write_all(b"+");
			let _ = out.write_all(format_hex_usize(&mut hex_rva, rva));
			let _ = out.write_all(b")");
		}
		let _ = out.write_all(b"\n");
	}
}
fn write_alloc_failure_line(mut out: impl std::io::Write, size: usize) {
	let _ = out.write_all(b"memory allocation of ");
	let _ = out.write_all(size.format_into(&mut NumBuffer::new()).as_bytes());
	let _ = out.write_all(b" bytes failed\n");
}

/// Extract a printable message from a panic payload captured by
/// [`std::panic::catch_unwind`] or handed to the panic hook. Handles the two
/// shapes `panic!` produces — `&'static str` (literal) and `String`
/// (formatted) — and degrades to a sentinel for arbitrary
/// [`panic_any`](std::panic::panic_any) payloads.
pub(crate) fn panic_payload(payload: &(dyn std::any::Any + Send)) -> String {
	if let Some(s) = payload.downcast_ref::<&'static str>() {
		(*s).to_owned()
	} else if let Some(s) = payload.downcast_ref::<String>() {
		s.clone()
	} else {
		String::from("<non-string panic payload>")
	}
}

fn persist(report: &str, kind: CrashKind, echo_stderr: bool) {
	// Echo to stderr so the user sees something even when the file write fails
	// (read-only home, missing $HOME, …). Suppressed for recoverable panics
	// (uutils shell boundary, `task::blocking` workers), which surface as a
	// failed command / rejected Promise instead of a crash.
	if echo_stderr {
		let _ = writeln!(std::io::stderr(), "{report}");
	}

	let Some(path) = crash_log_path(kind) else {
		return;
	};
	if let Some(parent) = path.parent() {
		let _ = fs::create_dir_all(parent);
	}
	if let Ok(mut f) = OpenOptions::new().create(true).append(true).open(&path) {
		let _ = f.write_all(report.as_bytes());
		let _ = f.flush();
		let _ = f.sync_data();
		if echo_stderr {
			let _ =
				writeln!(std::io::stderr(), "omp-natives crash report written to {}", path.display());
		}
	}
}

fn crash_log_path(kind: CrashKind) -> Option<PathBuf> {
	// Unit tests panic, many on purpose; keep their reports out of the
	// developer's real logs dir.
	let dir = if cfg!(test) {
		test_logs_dir()
	} else {
		logs_dir()?
	};
	Some(build_crash_log_path(&dir, kind, process::id(), unix_millis()))
}

/// Crash-report directory of the unit-test build. On Unix the uid suffix keeps
/// users of a shared `/tmp` from owning each other's directory; Windows' temp
/// dir is already per-user.
fn test_logs_dir() -> PathBuf {
	#[cfg(unix)]
	// SAFETY: getuid takes no arguments and cannot fail.
	let name = format!("pi-natives-test-logs-{}", unsafe { libc::getuid() });
	#[cfg(not(unix))]
	let name = String::from("pi-natives-test-logs");
	std::env::temp_dir().join(name)
}

fn build_crash_log_path(dir: &Path, kind: CrashKind, pid: u32, now_ms: u128) -> PathBuf {
	dir.join(format!("native-{}-{pid}-{now_ms}.log", kind.as_str()))
}

fn logs_dir() -> Option<PathBuf> {
	let home = home_dir()?;
	let config_override = std::env::var_os("PI_CONFIG_DIR");
	let xdg_logs = xdg_state_logs_from_env(&home, config_override.as_deref());
	Some(resolve_logs_dir(&home, config_override.as_deref(), xdg_logs))
}

fn resolve_logs_dir(
	home: &Path,
	config_dir_override: Option<&OsStr>,
	xdg_state_logs: Option<PathBuf>,
) -> PathBuf {
	// XDG takes precedence so users who migrated to `$XDG_STATE_HOME/omp/logs/`
	// see native crash reports in the same directory the JS logger rotates.
	if let Some(p) = xdg_state_logs {
		return p;
	}
	let config_dir = config_dir_override
		.filter(|s| !s.is_empty())
		.unwrap_or_else(|| OsStr::new(DEFAULT_CONFIG_DIR));
	let base = config_root_dir(home, config_dir);
	base.join("logs")
}

/// Compute the XDG-state logs dir if the runtime environment matches the
/// JS-side eligibility rules in `packages/utils/src/dirs.ts`: linux/macos,
/// `$XDG_STATE_HOME` set, `$XDG_STATE_HOME/omp` exists on disk, and
/// `PI_CODING_AGENT_DIR` is unset or pointing at the default agent dir.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn xdg_state_logs_from_env(home: &Path, config_dir_override: Option<&OsStr>) -> Option<PathBuf> {
	let default_agent_dir = default_agent_dir(home, config_dir_override);
	let agent_override = std::env::var_os("PI_CODING_AGENT_DIR");
	let xdg_state_home = std::env::var_os("XDG_STATE_HOME");
	xdg_state_logs(
		xdg_state_home.as_deref(),
		agent_override.as_deref(),
		&default_agent_dir,
		Path::exists,
	)
}

#[cfg(not(any(target_os = "linux", target_os = "macos")))]
#[allow(clippy::missing_const_for_fn, reason = "windows/non-xdg platforms keep the signature")]
fn xdg_state_logs_from_env(_home: &Path, _config_dir_override: Option<&OsStr>) -> Option<PathBuf> {
	None
}

/// Pure XDG-eligibility computation extracted for unit testing — no env
/// reads, no fs reads. `omp_dir_exists` decides whether the candidate
/// `<xdg_state_home>/omp` actually lives on disk.
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn xdg_state_logs(
	xdg_state_home: Option<&OsStr>,
	agent_dir_override: Option<&OsStr>,
	default_agent_dir: &Path,
	omp_dir_exists: impl FnOnce(&Path) -> bool,
) -> Option<PathBuf> {
	if let Some(ov) = agent_dir_override.filter(|s| !s.is_empty()) {
		// `path.resolve(value)` on the JS side: make absolute against cwd
		// without touching the filesystem. Anything that diverges from the
		// default agent dir disables XDG, matching `isDefault === false`.
		let resolved = std::path::absolute(Path::new(ov)).ok()?;
		if resolved != default_agent_dir {
			return None;
		}
	}
	let xdg = xdg_state_home.filter(|s| !s.is_empty())?;
	let omp_dir = Path::new(xdg).join(APP_NAME);
	if !omp_dir_exists(&omp_dir) {
		return None;
	}
	Some(omp_dir.join("logs"))
}
#[cfg(any(target_os = "linux", target_os = "macos"))]
fn default_agent_dir(home: &Path, config_dir_override: Option<&OsStr>) -> PathBuf {
	let config_dir = config_dir_override
		.filter(|s| !s.is_empty())
		.unwrap_or_else(|| OsStr::new(DEFAULT_CONFIG_DIR));
	let base = config_root_dir(home, config_dir);
	base.join("agent")
}

fn config_root_dir(home: &Path, config_dir: &OsStr) -> PathBuf {
	let path = Path::new(config_dir);
	// Qualified absolute override (JS `isFullyQualifiedPath` gate: POSIX
	// absolute, or drive-qualified/UNC on Windows): used as-is.
	if is_qualified_root(path) {
		return normalize_absolute(path);
	}
	// `~` and `~/...`: current user's home (JS `expandTilde`). The component
	// strip below cannot see a `~\...` prefix (single component on POSIX),
	// so handle the backslash form explicitly first. JS concatenates
	// (`home + rest`, no separator inserted, no normalization), so replicate
	// it byte-for-byte with an OsString append: `home.join()` would insert a
	// separator (`$HOME/\state` on POSIX) and disagree with JS (`$HOME\state`).
	if let Some(rest) = config_dir.to_str().filter(|s| s.starts_with("~\\")) {
		let mut base = home.as_os_str().to_os_string();
		base.push(&rest[1..]);
		return normalize_absolute(&PathBuf::from(base));
	}
	if let Ok(rest) = path.strip_prefix("~") {
		return normalize_absolute(&home.join(rest));
	}
	// `~user/...`: sibling of home (JS `expandTilde` rule).
	if let Some(sibling) = tilde_user_dir(home, config_dir) {
		return normalize_absolute(&sibling);
	}
	// Everything else (bare names, `~name` literals, drive-relative Windows
	// paths): resolve against home, exactly as before.
	let mut base = PathBuf::from(home);
	push_normalized(&mut base, path);
	base
}

/// Mirrors the JS `isFullyQualifiedPath` gate: a leading prefix alone is not
/// enough — a drive-relative `C:foo` carries `Prefix(Disk)` but no root, and
/// JS home-joins it. Require the root too so both sides agree.
fn is_qualified_root(path: &Path) -> bool {
	#[cfg(windows)]
	{
		matches!(path.components().next(), Some(std::path::Component::Prefix(_))) && path.has_root()
	}
	#[cfg(not(windows))]
	{
		path.is_absolute()
	}
}

/// Push components with home-relative semantics, skipping roots and
/// prefixes and resolving `.`/`..` lexically.
fn push_normalized(base: &mut PathBuf, path: &Path) {
	for component in path.components() {
		match component {
			std::path::Component::Prefix(_) | std::path::Component::RootDir => {},
			std::path::Component::CurDir => {},
			std::path::Component::ParentDir => {
				base.pop();
			},
			std::path::Component::Normal(part) => base.push(part),
		}
	}
}

/// Rebuild an absolute path component-wise so `..` resolves lexically.
fn normalize_absolute(path: &Path) -> PathBuf {
	let mut base = PathBuf::new();
	for component in path.components() {
		match component {
			std::path::Component::Prefix(prefix) => base.push(prefix.as_os_str()),
			std::path::Component::RootDir => base.push(std::path::MAIN_SEPARATOR_STR),
			std::path::Component::CurDir => {},
			std::path::Component::ParentDir => {
				base.pop();
			},
			std::path::Component::Normal(part) => base.push(part),
		}
	}
	base
}

/// `~user/...` resolves under a sibling of home, mirroring JS `expandTilde`.
fn tilde_user_dir(home: &Path, config_dir: &OsStr) -> Option<PathBuf> {
	let after_tilde = config_dir.to_str()?.strip_prefix('~')?;
	let (user, rest) = after_tilde.split_once('/')?;
	if user.is_empty() {
		return None;
	}
	let mut base = home
		.parent()
		.map(PathBuf::from)
		.unwrap_or_else(|| PathBuf::from("/"));
	base.push(user);
	// On Windows a leading `\` is a rooted separator (`push` would reset to
	// the drive root), so strip it for parity with JS `path.join`. On POSIX
	// `\` is a literal filename character that JS keeps, so keep it here too.
	#[cfg(windows)]
	let rest = rest.trim_start_matches(['/', '\\']);
	#[cfg(not(windows))]
	let rest = rest.trim_start_matches('/');
	base.push(rest);
	Some(base)
}

fn home_dir() -> Option<PathBuf> {
	#[cfg(unix)]
	{
		std::env::var_os("HOME").map(PathBuf::from)
	}
	#[cfg(windows)]
	{
		if let Some(profile) = std::env::var_os("USERPROFILE") {
			return Some(PathBuf::from(profile));
		}
		let drive = std::env::var_os("HOMEDRIVE")?;
		let path = std::env::var_os("HOMEPATH")?;
		let mut combined = drive;
		combined.push(path);
		Some(PathBuf::from(combined))
	}
}

fn unix_millis() -> u128 {
	SystemTime::now()
		.duration_since(UNIX_EPOCH)
		.map_or(0, |d| d.as_millis())
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn blocking_task_panic_scope_downgrades_to_logged_recoverable() {
		assert_eq!(panic_disposition(), PanicDisposition::Fatal);
		blocking_task_panic_scope(|| {
			assert_eq!(panic_disposition(), PanicDisposition::LoggedRecoverable);
		});
		assert_eq!(panic_disposition(), PanicDisposition::Fatal);
	}

	#[test]
	fn blocking_task_panic_scope_restores_after_unwind() {
		// Silence the process-global hook for the injected panic (and serialize
		// the swap with every other hook-mutating test — see `crate::testing`).
		let _silence = crate::testing::SilenceHook::new();
		let unwound = std::panic::catch_unwind(|| blocking_task_panic_scope(|| panic!("boom")));

		assert!(unwound.is_err(), "panic propagated to catch_unwind");
		assert_eq!(panic_disposition(), PanicDisposition::Fatal);
	}

	#[test]
	fn alloc_report_contains_size_alignment_module_rvas_and_backtrace() {
		let layout = Layout::from_size_align(7714, 8).unwrap();
		let report = format_alloc_report(layout);
		assert!(report.contains("omp-natives alloc crash"), "report missing header: {report}");
		assert!(report.contains("module:    "), "report missing module base header: {report}");
		assert!(report.contains("(base 0x"), "report missing module hex base: {report}");
		assert!(report.contains("size:      7714 bytes"), "report missing size: {report}");
		assert!(report.contains("alignment: 8 bytes"), "report missing alignment: {report}");
		assert!(report.contains("raw_frames:\n"), "report missing raw_frames section: {report}");
		let m = resolve_module((install as *const ()).addr()).expect("current module resolves");
		assert!(
			report.contains(&format!("({}+0x", m.name())),
			"raw_frames missing module+RVA entry for {}: {report}",
			m.name()
		);
		assert!(report.contains("backtrace:"), "report missing backtrace section: {report}");
		assert!(
			report.contains(&format!("pid:       {}", process::id())),
			"report missing pid: {report}"
		);
		assert!(report.contains("thread:"), "report missing thread: {report}");
	}

	#[test]
	fn stack_only_raw_frame_writer_matches_string_rva_format() {
		let ip = (install as *const ()).addr();
		let m = resolve_module(ip).expect("current module resolves");
		let rva = ip - m.base;
		let mut buf = Vec::new();
		write_raw_frames_io(&mut buf, &[ip, 0]);
		let text = String::from_utf8(buf).unwrap();
		let mut expected = String::new();
		append_raw_frames_str(&mut expected, &[ip, 0]);
		assert_eq!(text, expected);
		assert!(text.contains(&format!("({}+{rva:#x})", m.name())), "unexpected output: {text}");
	}

	#[test]
	fn raw_frame_capture_stops_at_cap_on_deep_stacks() {
		#[inline(never)]
		fn recurse(depth: usize, buf: &mut [usize; MAX_RAW_FRAMES]) -> usize {
			if depth == 0 {
				return capture_raw_frames(buf);
			}
			std::hint::black_box(recurse(std::hint::black_box(depth - 1), buf))
		}
		let mut buf = [0usize; MAX_RAW_FRAMES];
		let len = recurse(MAX_RAW_FRAMES * 2, &mut buf);
		assert_eq!(len, MAX_RAW_FRAMES);
		assert!(buf.iter().all(|&ip| ip != 0), "captured a null frame: {buf:x?}");
	}

	#[test]
	fn alloc_failure_line_matches_rust_default_text_without_heap_formatting() {
		let mut buf = Vec::new();
		write_alloc_failure_line(&mut buf, 7714);
		assert_eq!(buf, b"memory allocation of 7714 bytes failed\n");
		buf.clear();
		write_alloc_failure_line(&mut buf, usize::MAX);
		assert_eq!(buf, format!("memory allocation of {} bytes failed\n", usize::MAX).as_bytes());
	}

	#[test]
	fn panic_payload_handles_str_string_and_other() {
		let static_str: Box<dyn std::any::Any + Send> = Box::new("static panic");
		assert_eq!(panic_payload(&*static_str), "static panic");

		let owned: Box<dyn std::any::Any + Send> = Box::new(String::from("owned panic"));
		assert_eq!(panic_payload(&*owned), "owned panic");

		let other: Box<dyn std::any::Any + Send> = Box::new(42u32);
		assert_eq!(panic_payload(&*other), "<non-string panic payload>");
	}

	#[test]
	fn resolve_logs_dir_defaults_under_dot_omp() {
		let dir = resolve_logs_dir(Path::new("/tmp/pi-natives-test-home"), None, None);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/.omp/logs"));
	}

	#[test]
	fn resolve_logs_dir_honors_relative_pi_config_dir() {
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new(".omp-dev")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/.omp-dev/logs"));
	}

	#[cfg(not(windows))]
	#[test]
	fn resolve_logs_dir_honors_absolute_pi_config_dir() {
		// Mirrors the JS `getBaseConfigRoot`: a qualified absolute PI_CONFIG_DIR
		// is used as-is. POSIX-only: on Windows a rooted-but-not-qualified
		// path is deliberately home-joined (see the Windows case below).
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("/var/tmp/pi-natives-state")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/var/tmp/pi-natives-state/logs"));
	}

	#[cfg(windows)]
	#[test]
	fn resolve_logs_dir_honors_drive_qualified_pi_config_dir() {
		// Windows counterpart: only drive-qualified absolutes (and UNC)
		// pass the `is_qualified_root` gate, so the fixture needs a drive.
		let dir =
			resolve_logs_dir(Path::new(r"C:\Users\tester"), Some(OsStr::new(r"D:\omp-state")), None);
		assert_eq!(dir, PathBuf::from(r"D:\omp-state\logs"));
	}

	#[test]
	fn resolve_logs_dir_normalizes_parent_components_like_path_join() {
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("nested/../.omp-dev")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/.omp-dev/logs"));
	}

	#[test]
	fn resolve_logs_dir_expands_tilde_pi_config_dir() {
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("~/state")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/state/logs"));
	}

	#[test]
	fn resolve_logs_dir_expands_tilde_user_pi_config_dir() {
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("~other/state")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/other/state/logs"));
	}

	#[test]
	fn resolve_logs_dir_expands_tilde_backslash_like_js() {
		// JS `expandTilde` concatenates (`home + rest`, no separator, no
		// normalization), so Rust must too: `$HOME\state`, not
		// `$HOME/state` and not `$HOME/\state` (what `join` would give).
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("~\\state")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home\\state/logs"));
	}

	#[cfg(windows)]
	#[test]
	fn resolve_logs_dir_strips_backslash_root_after_tilde_user_on_windows() {
		// JS `path.join(sibling, '\\state')` strips the rooted separator;
		// Rust `push` must too, or the path resets to the drive root.
		let dir =
			resolve_logs_dir(Path::new(r"C:\Users\alice"), Some(OsStr::new(r"~bob/\state")), None);
		assert_eq!(dir, PathBuf::from(r"C:\Users\bob\state\logs"));
	}

	#[test]
	fn resolve_logs_dir_normalizes_dotdot_after_tilde_expansion() {
		// JS `path.join` normalizes lexically: `~/link/../state` is
		// `$HOME/state`, never `$HOME/link/../state` (which would follow a
		// symlinked `link` outside home at write time).
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("~/link/../state")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/state/logs"));
	}

	#[test]
	fn resolve_logs_dir_normalizes_dotdot_after_tilde_user_expansion() {
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			Some(OsStr::new("~other/link/../state")),
			None,
		);
		assert_eq!(dir, PathBuf::from("/tmp/other/state/logs"));
	}

	#[cfg(windows)]
	#[test]
	fn is_qualified_root_rejects_drive_relative_paths() {
		// Mirrors the JS `isFullyQualifiedPath` gate: only drive-qualified
		// absolutes and UNC paths pass; `C:foo` home-joins on both sides.
		assert!(is_qualified_root(Path::new(r"C:\omp")));
		assert!(is_qualified_root(Path::new(r"\\server\share\omp")));
		assert!(!is_qualified_root(Path::new(r"C:foo")));
		assert!(!is_qualified_root(Path::new(r"\omp")));
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn xdg_state_logs_ignores_empty_agent_dir_override() {
		// An empty PI_CODING_AGENT_DIR is "unset", not a divergent override; it
		// must not disable XDG resolution.
		let dir = xdg_state_logs(
			Some(OsStr::new("/xdg/state")),
			Some(OsStr::new("")),
			Path::new("/tmp/pi-natives-test-home/.omp/agent"),
			|_p| true,
		);
		assert_eq!(dir, Some(PathBuf::from("/xdg/state/omp/logs")));
	}

	#[test]
	fn resolve_logs_dir_ignores_empty_pi_config_dir() {
		let dir =
			resolve_logs_dir(Path::new("/tmp/pi-natives-test-home"), Some(OsStr::new("")), None);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/.omp/logs"));
	}

	#[test]
	fn resolve_logs_dir_prefers_xdg_when_provided() {
		let dir = resolve_logs_dir(
			Path::new("/tmp/pi-natives-test-home"),
			None,
			Some(PathBuf::from("/xdg/state/omp/logs")),
		);
		assert_eq!(dir, PathBuf::from("/xdg/state/omp/logs"));
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn xdg_state_logs_resolves_when_dir_exists_and_no_agent_override() {
		let dir = xdg_state_logs(
			Some(OsStr::new("/xdg/state")),
			None,
			Path::new("/tmp/pi-natives-test-home/.omp/agent"),
			|_p| true,
		);
		assert_eq!(dir, Some(PathBuf::from("/xdg/state/omp/logs")));
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn xdg_state_logs_skipped_when_omp_dir_missing() {
		let dir = xdg_state_logs(
			Some(OsStr::new("/xdg/state")),
			None,
			Path::new("/tmp/pi-natives-test-home/.omp/agent"),
			|_p| false,
		);
		assert_eq!(dir, None);
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn xdg_state_logs_skipped_when_xdg_state_home_unset_or_empty() {
		let default_agent = Path::new("/tmp/pi-natives-test-home/.omp/agent");
		assert_eq!(xdg_state_logs(None, None, default_agent, |_p| true), None);
		assert_eq!(xdg_state_logs(Some(OsStr::new("")), None, default_agent, |_p| true), None);
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn xdg_state_logs_skipped_when_agent_dir_overridden() {
		// `PI_CODING_AGENT_DIR` pointing elsewhere mirrors the JS `isDefault ===
		// false` branch in `packages/utils/src/dirs.ts` and must disable XDG.
		let dir = xdg_state_logs(
			Some(OsStr::new("/xdg/state")),
			Some(OsStr::new("/some/custom/agent")),
			Path::new("/tmp/pi-natives-test-home/.omp/agent"),
			|_p| true,
		);
		assert_eq!(dir, None);
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn xdg_state_logs_honored_when_agent_override_matches_default() {
		let default_agent = std::path::absolute(Path::new("./.omp/agent")).unwrap();
		let dir = xdg_state_logs(
			Some(OsStr::new("/xdg/state")),
			Some(OsStr::new("./.omp/agent")),
			&default_agent,
			|_p| true,
		);
		assert_eq!(dir, Some(PathBuf::from("/xdg/state/omp/logs")));
	}

	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn default_agent_dir_uses_dot_omp_by_default() {
		let dir = default_agent_dir(Path::new("/tmp/pi-natives-test-home"), None);
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/.omp/agent"));
	}
	#[cfg(any(target_os = "linux", target_os = "macos"))]
	#[test]
	fn default_agent_dir_respects_pi_config_dir() {
		let dir =
			default_agent_dir(Path::new("/tmp/pi-natives-test-home"), Some(OsStr::new(".omp-dev")));
		assert_eq!(dir, PathBuf::from("/tmp/pi-natives-test-home/.omp-dev/agent"));
	}

	#[test]
	fn build_crash_log_path_tags_kind_and_pid() {
		let dir = Path::new("/tmp/pi-natives-test-home/.omp/logs");
		let panic_log = build_crash_log_path(dir, CrashKind::Panic, 4242, 1_700_000_000_000);
		assert_eq!(
			panic_log,
			PathBuf::from("/tmp/pi-natives-test-home/.omp/logs/native-panic-4242-1700000000000.log")
		);
		let alloc_log = build_crash_log_path(dir, CrashKind::Alloc, 99, 1);
		assert_eq!(
			alloc_log,
			PathBuf::from("/tmp/pi-natives-test-home/.omp/logs/native-alloc-99-1.log")
		);
	}

	#[test]
	fn unit_test_crash_reports_stay_out_of_the_real_logs_dir() {
		let test_logs = test_logs_dir();
		assert!(test_logs.starts_with(std::env::temp_dir()));
		// SAFETY: getuid takes no arguments and cannot fail.
		#[cfg(unix)]
		assert!(test_logs.ends_with(format!("pi-natives-test-logs-{}", unsafe { libc::getuid() })));
		for kind in [CrashKind::Panic, CrashKind::Alloc] {
			let path = crash_log_path(kind).expect("a test build always has a crash log path");
			assert_eq!(path.parent(), Some(test_logs.as_path()));
		}
	}
}

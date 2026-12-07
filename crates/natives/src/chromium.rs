//! Control of the user's Chromium browser for the browser relay: finding its
//! processes, quitting it the way its own Exit does, and reading the machine id
//! its preference authenticators bind to.
//!
//! # Platform
//! - **Windows**: Toolhelp snapshots and process queries, `WM_COMMAND`, and
//!   `LookupAccountNameW`.
//! - **macOS**: the process table, `NSRunningApplication`, and `IOKit`.
//! - **Linux**: `/proc` and signals; Chrome has no device id there.

use napi_derive::napi;

/// A running process of a Chromium browser.
#[napi(object)]
pub struct ChromiumProcess {
	pub pid:     u32,
	/// Full command line; empty when unreadable.
	pub command: String,
}

/// The caller's processes of the browser installed at `executable`, with
/// their command lines; `binary_name` names the browser's own image (Linux).
///
/// Windows matches processes in the caller's session whose image is
/// `executable` (compared case-insensitively), macOS those whose image lies in
/// its app bundle (helpers included), Linux those whose image is the browser
/// rather than its launcher, and those whose command line names `executable`.
#[napi]
pub fn chromium_processes(executable: String, binary_name: String) -> Vec<ChromiumProcess> {
	imp::processes(&executable, &binary_name)
}

/// Asks every running instance of the browser at `executable` to quit the way
/// its own Exit does; returns how many instances it reached.
///
/// Instances are its processes without `--type=`. Exiting saves every window
/// for session restore first, and "Leave site?" prompts can still hold the
/// browser open. Windows gets Chrome's `IDC_EXIT` command: `WM_CLOSE` would
/// close windows one by one as the user would, dropping all but the last from
/// the session. macOS gets a quit Apple event, Linux SIGTERM.
#[napi]
pub fn chromium_exit(executable: String, binary_name: String) -> u32 {
	let browsers: Vec<u32> = imp::processes(&executable, &binary_name)
		.into_iter()
		.filter(|process| !process.command.contains("--type="))
		.map(|process| process.pid)
		.collect();
	imp::ask_to_quit(&browsers)
}

/// Chrome's device id for preference authenticators
/// (`services/preferences/tracked/device_id_*.cc`).
///
/// The `IOPlatformUUID` on macOS, the machine SID on Windows; empty on Linux,
/// where Chrome has none, and when the lookup fails, as in Chrome.
#[napi]
pub fn chromium_device_id() -> String {
	imp::device_id()
}

#[cfg(windows)]
mod imp {
	use std::{collections::HashSet, ptr, ptr::with_exposed_provenance_mut};

	use omp_builtins::proc_sys as sys;
	use windows_sys::{
		Win32::{
			Foundation::{ERROR_INSUFFICIENT_BUFFER, GetLastError, HWND, LPARAM, LocalFree},
			Globalization::{CSTR_EQUAL, CompareStringOrdinal},
			Security::{
				Authorization::ConvertSidToStringSidW, LookupAccountNameW, SECURITY_MAX_SID_SIZE,
			},
			System::{
				RemoteDesktop::ProcessIdToSessionId,
				SystemInformation::{ComputerNameNetBIOS, GetComputerNameExW},
			},
			UI::WindowsAndMessaging::{
				EnumWindows, GW_OWNER, GetClassNameW, GetWindow, GetWindowThreadProcessId,
				IsWindowVisible, PostMessageW, WM_COMMAND,
			},
		},
		core::{BOOL, PWSTR},
	};

	use super::ChromiumProcess;

	/// `IDC_EXIT` in `chrome/app/chrome_command_ids.h`.
	const IDC_EXIT: usize = 34031;
	/// Window class of Chrome's top-level views widgets: browser windows, and
	/// others (profile picker, picture-in-picture) that ignore browser commands.
	const WIDGET_CLASS: &str = "Chrome_WidgetWin_1";
	/// Longest Win32 path, in UTF-16 units.
	const MAX_PATH_UNITS: usize = 32_768;

	pub fn processes(executable: &str, _binary_name: &str) -> Vec<ChromiumProcess> {
		let wanted: Vec<u16> = executable.encode_utf16().collect();
		let session = session_of(std::process::id());
		let mut image = vec![0u16; MAX_PATH_UNITS];
		sys::processes()
			.filter(|entry| session.is_none_or(|own| session_of(entry.pid) == Some(own)))
			.filter_map(|entry| {
				let process = sys::open_process(entry.pid, sys::PROCESS_QUERY_LIMITED_INFORMATION)?;
				let found = sys::image_path(&process, &mut image)?;
				same_ignoring_case(found, &wanted).then(|| ChromiumProcess {
					pid:     entry.pid,
					command: sys::command_line(&process).unwrap_or_default(),
				})
			})
			.collect()
	}

	fn session_of(pid: u32) -> Option<u32> {
		let mut session = 0;
		// SAFETY: `session` is a valid out-parameter.
		(unsafe { ProcessIdToSessionId(pid, &raw mut session) } != 0).then_some(session)
	}

	fn same_ignoring_case(left: &[u16], right: &[u16]) -> bool {
		let (Ok(left_len), Ok(right_len)) = (i32::try_from(left.len()), i32::try_from(right.len()))
		else {
			return false;
		};
		// SAFETY: both slices are readable for the lengths passed beside them.
		unsafe {
			CompareStringOrdinal(left.as_ptr(), left_len, right.as_ptr(), right_len, BOOL::from(true))
				== CSTR_EQUAL
		}
	}

	/// Posts `IDC_EXIT` to every top-level widget of each of `pids`. Which of
	/// them are browser windows is not visible from outside, and the first
	/// browser window to handle the command quits the whole instance.
	pub fn ask_to_quit(pids: &[u32]) -> u32 {
		struct Search {
			pids:    HashSet<u32>,
			widgets: Vec<(u32, HWND)>,
		}

		unsafe extern "system" fn visit(window: HWND, state: LPARAM) -> BOOL {
			// SAFETY: `state` is the exposed address of the search owned by the
			// enclosing call, which outlives this synchronous enumeration.
			let search = unsafe { &mut *with_exposed_provenance_mut::<Search>(state as usize) };
			let mut pid = 0;
			// SAFETY: `pid` is a valid out-parameter.
			unsafe { GetWindowThreadProcessId(window, &raw mut pid) };
			if search.pids.contains(&pid) && is_top_level_widget(window) {
				search.widgets.push((pid, window));
			}
			BOOL::from(true)
		}

		let mut search = Search { pids: pids.iter().copied().collect(), widgets: Vec::new() };
		if search.pids.is_empty() {
			return 0;
		}
		// SAFETY: `visit` runs only during this synchronous call and receives the
		// address of `search`, which outlives it.
		unsafe { EnumWindows(Some(visit), (&raw mut search).expose_provenance() as LPARAM) };
		let reached: HashSet<u32> = search
			.widgets
			.into_iter()
			// SAFETY: posting takes plain values; a window closed since the
			// enumeration only makes the post fail.
			.filter(|&(_, widget)| unsafe { PostMessageW(widget, WM_COMMAND, IDC_EXIT, 0) } != 0)
			.map(|(pid, _)| pid)
			.collect();
		u32::try_from(reached.len()).unwrap_or(u32::MAX)
	}

	fn is_top_level_widget(window: HWND) -> bool {
		// SAFETY: plain queries on a window EnumWindows just reported.
		let shown = unsafe { IsWindowVisible(window) != 0 && GetWindow(window, GW_OWNER).is_null() };
		if !shown {
			return false;
		}
		let mut class = [0u16; 32];
		// SAFETY: `class` is writable for the length passed.
		let len = unsafe {
			GetClassNameW(window, class.as_mut_ptr(), i32::try_from(class.len()).unwrap_or(0))
		};
		class[..usize::try_from(len).unwrap_or(0)]
			.iter()
			.copied()
			.eq(WIDGET_CLASS.encode_utf16())
	}

	/// The SID `LookupAccountNameW` resolves `GetComputerNameW`'s name to.
	pub fn device_id() -> String {
		machine_sid().unwrap_or_default()
	}

	fn machine_sid() -> Option<String> {
		// GetComputerNameW's name: the NetBIOS name, at most 15 units.
		let mut name = [0u16; 16];
		let mut name_len = u32::try_from(name.len()).ok()?;
		// SAFETY: `name` is writable for `name_len` units; the call
		// NUL-terminates it.
		if unsafe { GetComputerNameExW(ComputerNameNetBIOS, name.as_mut_ptr(), &raw mut name_len) }
			== 0
		{
			return None;
		}
		let mut sid = [0u8; SECURITY_MAX_SID_SIZE as usize];
		let mut domain = vec![0u16; 128];
		loop {
			let mut sid_len = SECURITY_MAX_SID_SIZE;
			let mut domain_len = u32::try_from(domain.len()).ok()?;
			let mut kind = 0;
			// SAFETY: `name` is NUL-terminated and every buffer is writable for
			// the length passed beside it.
			let found = unsafe {
				LookupAccountNameW(
					ptr::null(),
					name.as_ptr(),
					sid.as_mut_ptr().cast(),
					&raw mut sid_len,
					domain.as_mut_ptr(),
					&raw mut domain_len,
					&raw mut kind,
				)
			};
			if found != 0 {
				break;
			}
			// The domain name outgrew its buffer: the lookup reported the size it
			// needs. SAFETY: reads this thread's last error.
			if unsafe { GetLastError() } != ERROR_INSUFFICIENT_BUFFER
				|| domain_len as usize <= domain.len()
			{
				return None;
			}
			domain.resize(domain_len as usize, 0);
		}
		let mut text: PWSTR = ptr::null_mut();
		// SAFETY: `sid` holds the SID just looked up; `text` receives a string
		// allocated with LocalAlloc, freed below.
		if unsafe { ConvertSidToStringSidW(sid.as_mut_ptr().cast(), &raw mut text) } == 0 {
			return None;
		}
		let mut len = 0;
		// SAFETY: ConvertSidToStringSidW returned a NUL-terminated string.
		while unsafe { *text.add(len) } != 0 {
			len += 1;
		}
		// SAFETY: the `len` units before the terminator are initialized.
		let sid = String::from_utf16(unsafe { std::slice::from_raw_parts(text, len) }).ok();
		// SAFETY: `text` came from LocalAlloc and is not used afterwards.
		unsafe { LocalFree(text.cast()) };
		sid
	}
}

#[cfg(target_os = "macos")]
mod imp {
	use std::{
		ffi::{c_char, c_void},
		ptr::{self, NonNull},
	};

	use objc2_app_kit::NSRunningApplication;
	use objc2_core_foundation::{CFRetained, CFString, CFType};
	use omp_builtins::proc_sys::{self as sys, PATH_CAPACITY};
	use omp_shell::sys::proc::{self, ProcState};

	use super::ChromiumProcess;

	#[link(name = "IOKit", kind = "framework")]
	unsafe extern "C" {
		fn IOServiceMatching(name: *const c_char) -> *mut c_void;
		fn IOServiceGetMatchingService(main_port: u32, matching: *mut c_void) -> u32;
		fn IORegistryEntryCreateCFProperty(
			entry: u32,
			key: &CFString,
			allocator: *const c_void,
			options: u32,
		) -> *mut CFType;
		fn IOObjectRelease(object: u32) -> i32;
	}

	pub fn processes(executable: &str, _binary_name: &str) -> Vec<ChromiumProcess> {
		// Helpers run from apps nested in the browser's own bundle.
		const BUNDLE_END: &str = ".app/";
		let bundle = executable
			.find(BUNDLE_END)
			.map(|end| &executable[..end + BUNDLE_END.len()]);
		// SAFETY: getuid cannot fail.
		let uid = unsafe { libc::getuid() };
		let mut image = [0u8; PATH_CAPACITY];
		proc::list()
			.unwrap_or_default()
			.into_iter()
			.filter(|p| p.state != ProcState::Zombie)
			.filter(|p| sys::short_bsdinfo(p.pid).is_some_and(|info| info.pbsi_uid == uid))
			.filter(|p| {
				sys::executable_path(p.pid, &mut image).is_some_and(|found| match bundle {
					Some(bundle) => found.starts_with(bundle.as_bytes()),
					None => found == executable.as_bytes(),
				})
			})
			.filter_map(|p| {
				Some(ChromiumProcess {
					pid:     u32::try_from(p.pid).ok()?,
					command: sys::args(p.pid).join(" "),
				})
			})
			.collect()
	}

	/// Sends each of `pids` the quit Apple event, as the Quit menu item would.
	pub fn ask_to_quit(pids: &[u32]) -> u32 {
		let asked = pids
			.iter()
			.filter_map(|&pid| {
				NSRunningApplication::runningApplicationWithProcessIdentifier(i32::try_from(pid).ok()?)
			})
			.filter(|app| app.terminate())
			.count();
		u32::try_from(asked).unwrap_or(u32::MAX)
	}

	/// The platform expert's `IOPlatformUUID`.
	pub fn device_id() -> String {
		// SAFETY: IOServiceMatching takes a NUL-terminated class name, and
		// IOServiceGetMatchingService consumes the dictionary it returns; port 0
		// is the default main port.
		let expert = unsafe {
			IOServiceGetMatchingService(0, IOServiceMatching(c"IOPlatformExpertDevice".as_ptr()))
		};
		if expert == 0 {
			return String::new();
		}
		let key = CFString::from_static_str("IOPlatformUUID");
		// SAFETY: `expert` is a live registry entry; the property comes back
		// retained (create rule).
		let property = unsafe { IORegistryEntryCreateCFProperty(expert, &key, ptr::null(), 0) };
		// SAFETY: `expert` is released once, after its last use.
		unsafe { IOObjectRelease(expert) };
		let Some(property) = NonNull::new(property) else {
			return String::new();
		};
		// SAFETY: the non-null create-rule result is owned by this call.
		let property = unsafe { CFRetained::from_raw(property) };
		property
			.downcast_ref::<CFString>()
			.map_or_default(ToString::to_string)
	}
}

#[cfg(target_os = "linux")]
mod imp {
	use std::{ffi::OsStr, fs, os::unix::fs::MetadataExt, path::PathBuf};

	use omp_builtins::proc_sys as sys;
	use omp_shell::sys::proc::{self, ProcState};

	use super::ChromiumProcess;

	pub fn processes(executable: &str, binary_name: &str) -> Vec<ChromiumProcess> {
		// SAFETY: getuid cannot fail.
		let uid = unsafe { libc::getuid() };
		proc::list()
			.unwrap_or_default()
			.into_iter()
			.filter(|p| p.state != ProcState::Zombie)
			.filter(|p| fs::metadata(format!("/proc/{}", p.pid)).is_ok_and(|meta| meta.uid() == uid))
			.filter_map(|p| {
				let command = sys::cmdline(p.pid)?;
				if !is_browser(executable, binary_name, p.pid, &command) {
					return None;
				}
				Some(ChromiumProcess {
					pid:     u32::try_from(p.pid).ok()?,
					command: command.join(" "),
				})
			})
			.collect()
	}

	/// Whether `pid` is a process of the browser whose launcher is
	/// `executable` and whose own image is `binary_name`.
	///
	/// A launcher is not the browser: `/usr/bin/google-chrome-stable` is a
	/// symlink to a wrapper script beside `/opt/google/chrome/chrome`, and the
	/// path `omp` resolved never appears in a running process's command line.
	/// The image's file name identifies the browser instead. When the launcher
	/// does sit inside the installation, that directory also tells the channels
	/// apart (`/opt/google/chrome` from `/opt/google/chrome-beta`).
	fn is_browser(executable: &str, binary_name: &str, pid: i32, command: &[String]) -> bool {
		if command.iter().any(|arg| arg.contains(executable)) {
			return true;
		}
		let Some(image) = image(pid) else {
			return false;
		};
		if image.file_name() != Some(OsStr::new(binary_name)) {
			return false;
		}
		let launcher = fs::canonicalize(executable).unwrap_or_else(|_| PathBuf::from(executable));
		match launcher.parent() {
			// A launcher in a `bin` directory points into an installation
			// elsewhere, so its own directory says nothing about where the
			// browser's image lives.
			Some(install) if install.file_name() != Some(OsStr::new("bin")) => {
				image.parent() == Some(install)
			},
			_ => true,
		}
	}

	/// A process's own image (`/proc/<pid>/exe`), whatever launcher started it.
	fn image(pid: i32) -> Option<PathBuf> {
		fs::read_link(format!("/proc/{pid}/exe")).ok()
	}

	/// Sends each of `pids` SIGTERM, which Chrome handles as a clean exit.
	pub fn ask_to_quit(pids: &[u32]) -> u32 {
		let asked = pids
			.iter()
			.filter_map(|&pid| i32::try_from(pid).ok())
			// SAFETY: kill takes plain values; a pid that exited only makes it fail.
			.filter(|&pid| unsafe { libc::kill(pid, libc::SIGTERM) } == 0)
			.count();
		u32::try_from(asked).unwrap_or(u32::MAX)
	}

	#[allow(
		clippy::missing_const_for_fn,
		reason = "the macOS and Windows lookups call the OS; const here would make the #[napi] \
		          caller const on Linux only"
	)]
	pub fn device_id() -> String {
		String::new()
	}
}

/// No Chromium is installed on platforms without a browser here (the relay
/// resolves one through `ps`, signals and its own machine id there).
#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
mod imp {
	use super::ChromiumProcess;

	pub const fn processes(_executable: &str, _binary_name: &str) -> Vec<ChromiumProcess> {
		Vec::new()
	}

	pub const fn ask_to_quit(_pids: &[u32]) -> u32 {
		0
	}

	pub const fn device_id() -> String {
		String::new()
	}
}

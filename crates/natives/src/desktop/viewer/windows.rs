use std::{ffi::OsString, os::windows::ffi::OsStringExt, path::PathBuf};

use windows_sys::Win32::{
	Foundation::{CloseHandle, FILETIME, HANDLE, HWND, LPARAM, RECT},
	System::Threading::{
		GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, QueryFullProcessImageNameW,
	},
	UI::{
		Input::KeyboardAndMouse::IsWindowEnabled,
		WindowsAndMessaging::{
			EnumChildWindows, GA_ROOT, GetAncestor, GetClassNameW, GetLastActivePopup, GetWindowRect,
			GetWindowThreadProcessId, IsWindowVisible,
		},
	},
};

use super::{CoreResult, DesktopWindow, Surface, Worker, unsupported};

#[link(name = "kernel32")]
unsafe extern "system" {
	fn GetSystemDirectoryW(buffer: *mut u16, size: u32) -> u32;
}

struct Process(HANDLE);
impl Drop for Process {
	fn drop(&mut self) {
		// SAFETY: uniquely owned valid handle returned by OpenProcess.
		unsafe {
			CloseHandle(self.0);
		}
	}
}
fn owner(hwnd: HWND) -> u32 {
	let mut pid = 0;
	// SAFETY: OS validates opaque HWND; buffer is writable.
	unsafe {
		GetWindowThreadProcessId(hwnd, &raw mut pid);
	}
	pid
}
fn native(window: &DesktopWindow) -> CoreResult<(HWND, u32)> {
	let id = window
		.id
		.parse::<usize>()
		.ok()
		.filter(|id| *id != 0)
		.ok_or_else(unsupported)?;
	let root = std::ptr::with_exposed_provenance_mut(id);
	let pid = owner(root);
	// SAFETY: GetAncestor accepts an opaque HWND and fails on stale handles.
	if pid == 0 || Some(pid) != window.pid || unsafe { GetAncestor(root, GA_ROOT) } != root {
		return Err(unsupported());
	}
	Ok((root, pid))
}
fn open(pid: u32) -> CoreResult<(Process, PathBuf)> {
	// SAFETY: query rights only, checked for null.
	let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
	if process.is_null() {
		return Err(unsupported());
	}
	let proc = Process(process);
	let mut path = [0u16; 1024];
	let mut len = path.len() as u32;
	// SAFETY: path is live for len UTF-16 units; proc remains live.
	if unsafe { QueryFullProcessImageNameW(proc.0, 0, path.as_mut_ptr(), &raw mut len) } == 0 {
		return Err(unsupported());
	}
	Ok((proc, PathBuf::from(OsString::from_wide(&path[..len as usize]))))
}
fn class(hwnd: HWND) -> Option<String> {
	let mut buf = [0u16; 128];
	// SAFETY: buf is writable for the provided length; invalid HWND returns 0.
	let n = unsafe { GetClassNameW(hwnd, buf.as_mut_ptr(), buf.len() as i32) };
	(n > 0 && n < buf.len() as i32 - 1).then(|| String::from_utf16_lossy(&buf[..n as usize]))
}

pub(super) fn is_viewer(_: &mut Worker, window: &DesktopWindow) -> CoreResult<bool> {
	let (hwnd, pid) = native(window)?;
	let (_, path) = open(pid)?;
	let exe = path
		.file_stem()
		.and_then(|s| s.to_str())
		.ok_or_else(unsupported)?;
	Ok(super::suspicious_name(exe)
		|| super::suspicious_name(&window.app)
		|| class(hwnd).as_deref() == Some("TscShellContainerClass"))
}
struct Search {
	pid:     u32,
	output:  Option<usize>,
	input:   Option<usize>,
	valid:   bool,
	visited: u32,
}
// SAFETY: called synchronously by EnumChildWindows with the unique Search
// pointer supplied below. No UI actions and no references escape the callback.
unsafe extern "system" fn child(hwnd: HWND, param: LPARAM) -> i32 {
	// SAFETY: `param` is the unique, live `&mut Search` passed to
	// EnumChildWindows, which calls back synchronously on this thread.
	let search = unsafe { &mut *(param as *mut Search) };
	search.visited += 1;
	if search.visited > 256 {
		search.valid = false;
		return 0;
	}
	// SAFETY: IsWindowVisible only reads window state; a stale handle yields 0.
	if unsafe { IsWindowVisible(hwnd) } == 0 {
		return 1;
	}
	let Some(class) = class(hwnd) else {
		search.valid = false;
		return 0;
	};
	if owner(hwnd) != search.pid
		|| class == "#32770"
		|| class.to_ascii_lowercase().contains("reconnect")
	{
		search.valid = false;
		return 0;
	}
	let slot = match class.as_str() {
		"OPWindowClass" => &mut search.output,
		"IHWindowClass" => &mut search.input,
		_ => return 1,
	};
	if slot.replace(hwnd as usize).is_some() {
		search.valid = false;
		return 0;
	}
	1
}

pub(super) fn surface(
	_: &mut Worker,
	window: &DesktopWindow,
	pid: u32,
) -> CoreResult<(&'static str, u64, Surface)> {
	let (root, _) = native(window)?;
	let (process, path) = open(pid)?;
	let mut dir = [0u16; 1024];
	// SAFETY: OS fills this buffer with at most the provided number of units.
	let n = unsafe { GetSystemDirectoryW(dir.as_mut_ptr(), dir.len() as u32) } as usize;
	if n == 0 || n >= dir.len() {
		return Err(unsupported());
	}
	let system_image = PathBuf::from(OsString::from_wide(&dir[..n])).join("mstsc.exe");
	if !path
		.to_string_lossy()
		.eq_ignore_ascii_case(&system_image.to_string_lossy())
		|| class(root).as_deref() != Some("TscShellContainerClass")
	{
		return Err(unsupported());
	}
	// SAFETY: all functions query state of an OS-validated window handle.
	if unsafe {
		IsWindowVisible(root) == 0 || IsWindowEnabled(root) == 0 || GetLastActivePopup(root) != root
	} {
		return Err(unsupported());
	}
	let mut search = Search { pid, output: None, input: None, valid: true, visited: 0 };
	// SAFETY: callback cannot outlive this call; search is unique until return.
	unsafe {
		EnumChildWindows(root, Some(child), (&raw mut search) as LPARAM);
	}
	if !search.valid {
		return Err(unsupported());
	}
	let (output, input) = search.output.zip(search.input).ok_or_else(unsupported)?;
	let mut rect = RECT::default();
	// SAFETY: writable rect; API validates HWND. A hidden/disconnected or tiny
	// placeholder control cannot establish the visible approved RDP surface.
	if unsafe { GetWindowRect(std::ptr::with_exposed_provenance_mut(output), &raw mut rect) } == 0
		|| i64::from(rect.right) - i64::from(rect.left) < i64::from(window.width) / 2
		|| i64::from(rect.bottom) - i64::from(rect.top) < i64::from(window.height) / 2
	{
		return Err(unsupported());
	}
	let (mut created, mut exit, mut kernel, mut user) =
		(FILETIME::default(), FILETIME::default(), FILETIME::default(), FILETIME::default());
	// SAFETY: four distinct output structs and a live query handle.
	if unsafe {
		GetProcessTimes(process.0, &raw mut created, &raw mut exit, &raw mut kernel, &raw mut user)
	} == 0
	{
		return Err(unsupported());
	}
	let started = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
	Ok(("Remote Desktop Connection", started, Surface::Rdp(output, input)))
}

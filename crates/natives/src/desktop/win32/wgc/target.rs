use std::{
	ffi::c_void,
	os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
};

use windows::Win32::Foundation::HWND;
use windows_sys::Win32::{
	Foundation::{FILETIME, RECT, WAIT_TIMEOUT},
	Graphics::Dwm::{DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS, DwmGetWindowAttribute},
	System::Threading::{
		GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
		WaitForSingleObject,
	},
	UI::WindowsAndMessaging::{
		GA_ROOT, GetAncestor, GetWindowDisplayAffinity, GetWindowThreadProcessId, IsIconic,
		IsWindowVisible, WDA_NONE,
	},
};

use super::super::{
	super::{
		error::{CoreResult, DesktopError},
		types::{DesktopWindow, DisplaySelector},
	},
	session,
};

type Owner = (u32, u32); // PID and window thread ID

fn owner(hwnd: *mut c_void) -> Owner {
	let mut pid = 0;
	// SAFETY: the OS validates the opaque HWND; the process ID output is
	// writable.
	let thread = unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
	(pid, thread)
}

fn check_owner(
	expected_pid: Option<u32>,
	pinned: Owner,
	live: Owner,
	process_running: bool,
) -> CoreResult<()> {
	if pinned.0 == 0
		|| pinned.1 == 0
		|| Some(pinned.0) != expected_pid
		|| live != pinned
		|| !process_running
	{
		return Err(DesktopError::window_unavailable(
			"isolated capture target owner disappeared or changed",
		));
	}
	Ok(())
}

fn check_protection(affinity: Option<u32>, cloaked: Option<u32>) -> CoreResult<()> {
	if affinity != Some(WDA_NONE) {
		return Err(DesktopError::permission_denied(
			"window display affinity prohibits capture or could not be verified",
		));
	}
	if cloaked != Some(0) {
		return Err(DesktopError::window_unavailable(
			"window is cloaked or its visibility could not be verified",
		));
	}
	Ok(())
}

pub(super) struct WindowPin {
	hwnd:               HWND,
	owner:              Owner,
	process:            OwnedHandle,
	pub(super) created: u64,
}

impl WindowPin {
	pub(super) fn new(window: &DesktopWindow) -> CoreResult<Self> {
		let id = window
			.id
			.parse::<u32>()
			.ok()
			.filter(|id| *id != 0)
			.ok_or_else(|| DesktopError::invalid_target("invalid Win32 window id"))?;
		let hwnd = HWND(std::ptr::with_exposed_provenance_mut(id as usize));
		let identity = owner(hwnd.0);
		if identity.0 == 0 || identity.1 == 0 || Some(identity.0) != window.pid {
			return Err(DesktopError::window_unavailable(
				"Win32 window no longer has the selected owner",
			));
		}
		// SAFETY: query lifetime metadata and wait status only, never process
		// memory.
		let process = unsafe {
			OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, identity.0)
		};
		if process.is_null() {
			return Err(DesktopError::permission_denied(
				"could not pin Win32 window owner for capture",
			));
		}
		// SAFETY: OpenProcess returned an owned handle; OwnedHandle releases it.
		let process = unsafe { OwnedHandle::from_raw_handle(process) };
		let mut born = FILETIME::default();
		let mut exit = FILETIME::default();
		let mut kernel = FILETIME::default();
		let mut user = FILETIME::default();
		// SAFETY: this handle has limited-query rights; four distinct writable
		// FILETIMEs.
		if unsafe {
			GetProcessTimes(process.as_raw_handle(), &mut born, &mut exit, &mut kernel, &mut user)
		} == 0
		{
			return Err(DesktopError::permission_denied("could not establish Win32 process lifetime"));
		}
		let created = (u64::from(born.dwHighDateTime) << 32) | u64::from(born.dwLowDateTime);
		if created == 0 {
			return Err(DesktopError::window_unavailable("Win32 owner has no creation timestamp"));
		}
		Ok(Self { hwnd, owner: identity, process, created })
	}

	pub(super) const fn hwnd(&self) -> HWND {
		self.hwnd
	}

	pub(super) fn verify(&self, window: &DesktopWindow) -> CoreResult<()> {
		if session::screen_state(&DisplaySelector::Active).locked {
			return Err(DesktopError::permission_denied(
				"isolated capture requires an unlocked desktop",
			));
		}
		let hwnd = self.hwnd.0;
		// SAFETY: zero-time poll of our owned, waitable process handle.
		let running = unsafe { WaitForSingleObject(self.process.as_raw_handle(), 0) } == WAIT_TIMEOUT;
		check_owner(window.pid, self.owner, owner(hwnd), running)?;
		// SAFETY: these queries validate the opaque handle and do not mutate the
		// window.
		if unsafe {
			GetAncestor(hwnd, GA_ROOT) != hwnd || IsWindowVisible(hwnd) == 0 || IsIconic(hwnd) != 0
		} {
			return Err(DesktopError::window_unavailable(
				"Win32 target is not a visible top-level window",
			));
		}
		let mut affinity = 0;
		let mut cloaked = 0u32;
		let mut rect = RECT::default();
		// SAFETY: all outputs have their declared type, size and alignment. Never
		// infer permission from the default value of an unsuccessful query.
		let (affinity, cloaked, bounds) = unsafe {
			(
				(GetWindowDisplayAffinity(hwnd, &mut affinity) != 0).then_some(affinity),
				(DwmGetWindowAttribute(
					hwnd,
					DWMWA_CLOAKED as u32,
					(&raw mut cloaked).cast(),
					size_of::<u32>() as u32,
				) >= 0)
					.then_some(cloaked),
				DwmGetWindowAttribute(
					hwnd,
					DWMWA_EXTENDED_FRAME_BOUNDS as u32,
					(&raw mut rect).cast(),
					size_of::<RECT>() as u32,
				) >= 0,
			)
		};
		check_protection(affinity, cloaked)?;
		// xcap enumerates Windows in physical DWM extended-frame bounds. Do not
		// compare to a virtualized GetWindowRect, or scale a mismatched WGC item.
		if !bounds
			|| rect.left != window.x
			|| rect.top != window.y
			|| i64::from(rect.right) - i64::from(rect.left) != i64::from(window.width)
			|| i64::from(rect.bottom) - i64::from(rect.top) != i64::from(window.height)
		{
			return Err(DesktopError::invalid_coordinate_frame(
				"Win32 window moved or resized during capture",
			));
		}
		Ok(())
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn recycled_handle_pid_or_thread_and_unpinnable_owners_are_refused() {
		let pinned = (23, 7);
		assert!(check_owner(Some(23), pinned, pinned, true).is_ok());
		for (expected, current, running) in [
			(None, pinned, true),
			(Some(23), (24, 7), true),
			(Some(23), (23, 8), true),
			(Some(23), pinned, false),
			(Some(24), pinned, true),
		] {
			assert!(check_owner(expected, pinned, current, running).is_err());
		}
	}

	#[test]
	fn unreadable_protection_or_visibility_does_not_mean_unprotected() {
		assert!(check_protection(Some(0), Some(0)).is_ok());
		for (affinity, cloak) in [
			(None, Some(0)),
			(Some(1), Some(0)),
			(Some(0x11), Some(0)),
			(Some(0), None),
			(Some(0), Some(2)),
		] {
			assert!(check_protection(affinity, cloak).is_err());
		}
	}
}

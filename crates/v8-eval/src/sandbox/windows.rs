//! Windows two-stage `AppContainer` + `JobObject` broker and worker token /
//! mitigation verification.

mod acl;

use std::{
	env,
	ffi::OsStr,
	io,
	mem::size_of,
	os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
	ptr,
};

use acl::{
	ensure_exe_readable_by_appcontainer, get_or_create_appcontainer_sid, normalize_win32_path,
	to_wide_nul,
};
use windows_sys::Win32::{
	Foundation::{
		ERROR_ACCESS_DENIED, HANDLE, HANDLE_FLAG_INHERIT, INVALID_HANDLE_VALUE, SetHandleInformation,
	},
	Security::{GetTokenInformation, SECURITY_CAPABILITIES, TOKEN_QUERY, TokenIsAppContainer},
	System::{
		Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
		JobObjects::{
			AssignProcessToJobObject, CreateJobObjectW, IsProcessInJob,
			JOB_OBJECT_LIMIT_ACTIVE_PROCESS, JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION,
			JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, JOB_OBJECT_LIMIT_PROCESS_MEMORY,
			JOB_OBJECT_UILIMIT_DESKTOP, JOB_OBJECT_UILIMIT_DISPLAYSETTINGS,
			JOB_OBJECT_UILIMIT_EXITWINDOWS, JOB_OBJECT_UILIMIT_GLOBALATOMS,
			JOB_OBJECT_UILIMIT_HANDLES, JOB_OBJECT_UILIMIT_READCLIPBOARD,
			JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS, JOB_OBJECT_UILIMIT_WRITECLIPBOARD,
			JOBOBJECT_BASIC_UI_RESTRICTIONS, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
			JobObjectBasicUIRestrictions, JobObjectExtendedLimitInformation, SetInformationJobObject,
		},
		SystemInformation::GetSystemDirectoryW,
		Threading::{
			CREATE_NO_WINDOW, CREATE_SUSPENDED, CREATE_UNICODE_ENVIRONMENT, CreateProcessW,
			DeleteProcThreadAttributeList, EXTENDED_STARTUPINFO_PRESENT, GetCurrentProcess,
			GetExitCodeProcess, INFINITE, InitializeProcThreadAttributeList,
			LPPROC_THREAD_ATTRIBUTE_LIST, OpenProcessToken, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
			PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES, PROCESS_INFORMATION,
			ProcessChildProcessPolicy, ProcessExtensionPointDisablePolicy, ProcessFontDisablePolicy,
			ProcessImageLoadPolicy, ProcessStrictHandleCheckPolicy, ResumeThread,
			STARTF_USESTDHANDLES, STARTUPINFOEXW, SetProcessMitigationPolicy, TerminateProcess,
			UpdateProcThreadAttribute, WaitForSingleObject,
		},
	},
};

/// Wrap a freshly-created Win32 kernel `HANDLE` in
/// `std::os::windows::io::OwnedHandle`.
///
/// # Safety
/// `raw` must be either null/`INVALID_HANDLE_VALUE` or a uniquely-owned
/// closeable Win32 handle.
unsafe fn into_owned_handle(raw: HANDLE) -> Option<OwnedHandle> {
	if raw.is_null() || raw == INVALID_HANDLE_VALUE {
		return None;
	}
	// SAFETY: Cannot avoid `unsafe`: converting a raw Win32 FFI `HANDLE` into
	// `std`'s RAII `OwnedHandle` requires `FromRawHandle::from_raw_handle`.
	// Caller guarantees `raw` is non-null, not `INVALID_HANDLE_VALUE`, and
	// uniquely owned.
	Some(unsafe { OwnedHandle::from_raw_handle(raw) })
}

struct ProcThreadAttrList {
	buf: Vec<usize>,
}

impl ProcThreadAttrList {
	fn new(count: u32) -> Result<Self, String> {
		let mut size: usize = 0;
		// SAFETY: Cannot avoid `unsafe`: `InitializeProcThreadAttributeList` is a
		// Win32 FFI call with no `std` wrapper. Passing a null buffer queries the
		// required byte count into `size`.
		unsafe {
			let _ = InitializeProcThreadAttributeList(ptr::null_mut(), count, 0, &raw mut size);
		}
		if size == 0 {
			return Err("InitializeProcThreadAttributeList size query failed".to_string());
		}
		let mut buf = vec![0usize; size.div_ceil(size_of::<usize>())];
		// SAFETY: Cannot avoid `unsafe`: Win32 FFI call; `buf` is pointer-aligned
		// and allocated to at least the `size` bytes requested by the kernel
		// above.
		let ok = unsafe {
			InitializeProcThreadAttributeList(buf.as_mut_ptr().cast(), count, 0, &raw mut size)
		};
		if ok == 0 {
			return Err(format!(
				"InitializeProcThreadAttributeList failed: {}",
				io::Error::last_os_error()
			));
		}
		Ok(Self { buf })
	}

	const fn as_mut_ptr(&mut self) -> LPPROC_THREAD_ATTRIBUTE_LIST {
		self.buf.as_mut_ptr().cast()
	}
}

impl Drop for ProcThreadAttrList {
	fn drop(&mut self) {
		// SAFETY: Cannot avoid `unsafe`: Win32 requires
		// `DeleteProcThreadAttributeList` on an initialized attribute list
		// before freeing its backing buffer. Every constructed
		// `ProcThreadAttrList` was initialized in `new`.
		unsafe {
			DeleteProcThreadAttributeList(self.as_mut_ptr());
		}
	}
}

fn create_sandbox_job(max_heap_mb: u64) -> Result<OwnedHandle, String> {
	// SAFETY: Cannot avoid `unsafe`: Win32 `JobObject` creation and limit
	// configuration have no safe `std` API. Sound because all info structs are
	// `#[repr(C)]` PODs passed with `size_of::<T>()` and the returned handle is
	// immediately wrapped in `std::os::windows::io::OwnedHandle`.
	unsafe {
		let job = into_owned_handle(CreateJobObjectW(ptr::null(), ptr::null()))
			.ok_or_else(|| format!("CreateJobObjectW failed: {}", io::Error::last_os_error()))?;

		let mut ext = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
		ext.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_ACTIVE_PROCESS
			| JOB_OBJECT_LIMIT_PROCESS_MEMORY
			| JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
			| JOB_OBJECT_LIMIT_DIE_ON_UNHANDLED_EXCEPTION;
		ext.BasicLimitInformation.ActiveProcessLimit = 1;
		ext.ProcessMemoryLimit =
			(max_heap_mb.saturating_mul(2).saturating_add(256) as usize).saturating_mul(1024 * 1024);
		if SetInformationJobObject(
			job.as_raw_handle(),
			JobObjectExtendedLimitInformation,
			(&raw const ext).cast(),
			size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
		) == 0
		{
			return Err(format!(
				"SetInformationJobObject(ExtendedLimit) failed: {}",
				io::Error::last_os_error()
			));
		}

		Ok(job)
	}
}

fn apply_job_ui_restrictions(job: &OwnedHandle) -> Result<(), String> {
	let ui = JOBOBJECT_BASIC_UI_RESTRICTIONS {
		UIRestrictionsClass: JOB_OBJECT_UILIMIT_HANDLES
			| JOB_OBJECT_UILIMIT_READCLIPBOARD
			| JOB_OBJECT_UILIMIT_WRITECLIPBOARD
			| JOB_OBJECT_UILIMIT_SYSTEMPARAMETERS
			| JOB_OBJECT_UILIMIT_DISPLAYSETTINGS
			| JOB_OBJECT_UILIMIT_GLOBALATOMS
			| JOB_OBJECT_UILIMIT_DESKTOP
			| JOB_OBJECT_UILIMIT_EXITWINDOWS,
	};
	// SAFETY: Cannot avoid `unsafe`: Win32 `SetInformationJobObject` has no
	// safe `std` wrapper. Sound because `job` is a live `OwnedHandle` and `ui`
	// is a `#[repr(C)]` POD passed with its exact byte size.
	let ok = unsafe {
		SetInformationJobObject(
			job.as_raw_handle(),
			JobObjectBasicUIRestrictions,
			(&raw const ui).cast(),
			size_of::<JOBOBJECT_BASIC_UI_RESTRICTIONS>() as u32,
		)
	};
	if ok == 0 {
		let err = io::Error::last_os_error();
		// Nested parent jobs may deny altering UI restrictions; keep the worker
		// running with extended limits + AppContainer confinement.
		if err.raw_os_error() != Some(ERROR_ACCESS_DENIED as i32) {
			return Err(format!("SetInformationJobObject(BasicUIRestrictions) failed: {err}"));
		}
	}
	Ok(())
}

fn system32_wide_dir() -> Result<Vec<u16>, String> {
	let mut buf = [0u16; 512];
	// SAFETY: Cannot avoid `unsafe`: the host spawns the broker with `env: {}`
	// (so `%SystemRoot%` is unset in `std::env`), and `GetSystemDirectoryW`
	// reads `NtSystemRoot` directly from `KUSER_SHARED_DATA`. Sound because
	// `buf` has capacity for 512 UTF-16 code units.
	let len = unsafe { GetSystemDirectoryW(buf.as_mut_ptr(), buf.len() as u32) } as usize;
	if len == 0 || len >= buf.len() {
		return Err("GetSystemDirectoryW failed".to_string());
	}
	Ok(buf[..=len].to_vec())
}

fn collect_inheritable_stdio_handles() -> Result<(HANDLE, HANDLE, HANDLE, Vec<HANDLE>), String> {
	// SAFETY: Cannot avoid `unsafe`: `PROC_THREAD_ATTRIBUTE_HANDLE_LIST`
	// requires raw `HANDLE` values with `HANDLE_FLAG_INHERIT` set. Sound
	// because `GetStdHandle` reads the current process PEB and only non-null,
	// non-`INVALID_HANDLE_VALUE` unique handles are passed to
	// `SetHandleInformation`.
	unsafe {
		let sin = GetStdHandle(STD_INPUT_HANDLE);
		let sout = GetStdHandle(STD_OUTPUT_HANDLE);
		let serr = GetStdHandle(STD_ERROR_HANDLE);
		let mut unique = Vec::with_capacity(3);
		for h in [sin, sout, serr] {
			if !h.is_null() && h != INVALID_HANDLE_VALUE && !unique.contains(&h) {
				if SetHandleInformation(h, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) == 0 {
					return Err(format!(
						"SetHandleInformation(HANDLE_FLAG_INHERIT) failed: {}",
						io::Error::last_os_error()
					));
				}
				unique.push(h);
			}
		}
		Ok((sin, sout, serr, unique))
	}
}

pub fn run_broker(max_heap_mb: u64) -> Result<u32, String> {
	let exe_path = env::current_exe().map_err(|e| format!("failed to resolve current_exe: {e}"))?;
	let exe_wide = normalize_win32_path(&exe_path);
	let app_sid = get_or_create_appcontainer_sid()?;
	ensure_exe_readable_by_appcontainer(&exe_wide, app_sid.0)?;
	let job = create_sandbox_job(max_heap_mb)?;
	let (stdin_h, stdout_h, stderr_h, inherited_handles) = collect_inheritable_stdio_handles()?;

	let mut sec_caps = SECURITY_CAPABILITIES {
		AppContainerSid: app_sid.0,
		Capabilities:    ptr::null_mut(),
		CapabilityCount: 0,
		Reserved:        0,
	};
	let attr_count = if inherited_handles.is_empty() { 1 } else { 2 };
	let mut attr_list = ProcThreadAttrList::new(attr_count)?;
	// SAFETY: Cannot avoid `unsafe`: `std::process::Command` has no API for
	// `PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES` or `HANDLE_LIST`. Sound
	// because `sec_caps` and `inherited_handles` remain unmodified and outlive
	// both `attr_list` and the `CreateProcessW` call below.
	unsafe {
		if UpdateProcThreadAttribute(
			attr_list.as_mut_ptr(),
			0,
			PROC_THREAD_ATTRIBUTE_SECURITY_CAPABILITIES as usize,
			(&raw mut sec_caps).cast(),
			size_of::<SECURITY_CAPABILITIES>(),
			ptr::null_mut(),
			ptr::null(),
		) == 0
		{
			return Err(format!(
				"UpdateProcThreadAttribute(SECURITY_CAPABILITIES) failed: {}",
				io::Error::last_os_error()
			));
		}
		if !inherited_handles.is_empty()
			&& UpdateProcThreadAttribute(
				attr_list.as_mut_ptr(),
				0,
				PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
				inherited_handles.as_ptr().cast(),
				inherited_handles.len() * size_of::<HANDLE>(),
				ptr::null_mut(),
				ptr::null(),
			) == 0
		{
			return Err(format!(
				"UpdateProcThreadAttribute(HANDLE_LIST) failed: {}",
				io::Error::last_os_error()
			));
		}
	}

	let cmd_str =
		format!("\"{}\" --max-heap-mb {max_heap_mb} --sandboxed-worker", exe_path.display());
	let mut cmd_wide = to_wide_nul(OsStr::new(&cmd_str));
	let sys_dir = system32_wide_dir()?;
	let empty_env: [u16; 2] = [0, 0];

	let mut si_ex = STARTUPINFOEXW::default();
	si_ex.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
	si_ex.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
	si_ex.StartupInfo.hStdInput = stdin_h;
	si_ex.StartupInfo.hStdOutput = stdout_h;
	si_ex.StartupInfo.hStdError = stderr_h;
	si_ex.lpAttributeList = attr_list.as_mut_ptr();

	let mut pi = PROCESS_INFORMATION::default();
	// SAFETY: Cannot avoid `unsafe`: spawning a suspended AppContainer child
	// with `EXTENDED_STARTUPINFO_PRESENT` requires `CreateProcessW`. Sound
	// because `exe_wide`, `cmd_wide`, `sys_dir`, and `empty_env` are properly
	// NUL-terminated UTF-16 buffers (`\0\0` for `CREATE_UNICODE_ENVIRONMENT`),
	// `si_ex.StartupInfo.cb` equals `size_of::<STARTUPINFOEXW>()`, and the
	// returned `hProcess`/`hThread` are wrapped in `OwnedHandle` immediately.
	let (child_proc, child_thread) = unsafe {
		if CreateProcessW(
			exe_wide.as_ptr(),
			cmd_wide.as_mut_ptr(),
			ptr::null(),
			ptr::null(),
			i32::from(!inherited_handles.is_empty()),
			EXTENDED_STARTUPINFO_PRESENT
				| CREATE_SUSPENDED
				| CREATE_NO_WINDOW
				| CREATE_UNICODE_ENVIRONMENT,
			empty_env.as_ptr().cast(),
			sys_dir.as_ptr(),
			(&raw const si_ex).cast(),
			&raw mut pi,
		) == 0
		{
			return Err(format!(
				"CreateProcessW(AppContainer worker) failed: {}",
				io::Error::last_os_error()
			));
		}
		let proc_h = into_owned_handle(pi.hProcess)
			.ok_or_else(|| "CreateProcessW returned invalid process handle".to_string())?;
		let thread_h = into_owned_handle(pi.hThread)
			.ok_or_else(|| "CreateProcessW returned invalid thread handle".to_string())?;
		(proc_h, thread_h)
	};

	// SAFETY: Cannot avoid `unsafe`: assigning the suspended child to `job`
	// and resuming its initial thread require Win32 `AssignProcessToJobObject`
	// and `ResumeThread`. Sound because `job`, `child_proc`, and `child_thread`
	// are live `OwnedHandle`s.
	unsafe {
		if AssignProcessToJobObject(job.as_raw_handle(), child_proc.as_raw_handle()) == 0 {
			let err = io::Error::last_os_error();
			let _ = TerminateProcess(child_proc.as_raw_handle(), 1);
			return Err(format!("AssignProcessToJobObject failed: {err}"));
		}
	}
	if let Err(err) = apply_job_ui_restrictions(&job) {
		// SAFETY: Cannot avoid `unsafe`: `child_proc` is an open suspended
		// process handle that must be terminated if job setup fails.
		unsafe {
			let _ = TerminateProcess(child_proc.as_raw_handle(), 1);
		}
		return Err(err);
	}
	// SAFETY: Cannot avoid `unsafe`: resuming the suspended initial worker
	// thread requires `ResumeThread` on the live `OwnedHandle`.
	unsafe {
		if ResumeThread(child_thread.as_raw_handle()) == u32::MAX {
			let err = io::Error::last_os_error();
			let _ = TerminateProcess(child_proc.as_raw_handle(), 1);
			return Err(format!("ResumeThread failed: {err}"));
		}
	}
	drop(child_thread);

	let mut exit_code: u32 = 1;
	// SAFETY: Cannot avoid `unsafe`: waiting on the raw child `OwnedHandle`
	// while retaining `job` (`KILL_ON_JOB_CLOSE`) requires `WaitForSingleObject`
	// and `GetExitCodeProcess`. Sound because `child_proc` is a valid process
	// handle.
	unsafe {
		let _ = WaitForSingleObject(child_proc.as_raw_handle(), INFINITE);
		let _ = GetExitCodeProcess(child_proc.as_raw_handle(), &raw mut exit_code);
	}
	drop(job);
	Ok(exit_code)
}

pub fn verify_worker_confinement() -> Result<(), String> {
	// SAFETY: Cannot avoid `unsafe`: querying `TokenIsAppContainer` and
	// `IsProcessInJob` on the current process requires Win32 security/job FFI.
	// Sound because `GetCurrentProcess()` returns the pseudo-handle `-1`,
	// `token` is wrapped in `OwnedHandle`, and out-buffers match exact sizes.
	unsafe {
		let mut raw_token: HANDLE = ptr::null_mut();
		if OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &raw mut raw_token) == 0 {
			return Err(format!("OpenProcessToken failed: {}", io::Error::last_os_error()));
		}
		let token = into_owned_handle(raw_token)
			.ok_or_else(|| "OpenProcessToken returned invalid token handle".to_string())?;
		let mut is_appcontainer: u32 = 0;
		let mut ret_len: u32 = 0;
		if GetTokenInformation(
			token.as_raw_handle(),
			TokenIsAppContainer,
			(&raw mut is_appcontainer).cast(),
			size_of::<u32>() as u32,
			&raw mut ret_len,
		) == 0
			|| is_appcontainer == 0
		{
			return Err(
				"refusing to run --sandboxed-worker outside a Windows AppContainer token".to_string(),
			);
		}
		let mut in_job: i32 = 0;
		if IsProcessInJob(GetCurrentProcess(), ptr::null_mut(), &raw mut in_job) == 0 || in_job == 0 {
			return Err(
				"refusing to run --sandboxed-worker outside a confining Windows JobObject".to_string(),
			);
		}
		Ok(())
	}
}

pub fn apply_worker_mitigations() -> Result<(), String> {
	verify_worker_confinement()?;
	// SAFETY: Cannot avoid `unsafe`: `SetProcessMitigationPolicy` is a Win32
	// FFI call with no safe `std` wrapper. Sound because each listed policy
	// expects a 4-byte (`size_of::<u32>()`) bitmask struct.
	unsafe {
		for (policy, flags) in [
			(ProcessStrictHandleCheckPolicy, 0x3u32),
			(ProcessFontDisablePolicy, 0x1u32),
			(ProcessImageLoadPolicy, 0x3u32),
			(ProcessExtensionPointDisablePolicy, 0x1u32),
			(ProcessChildProcessPolicy, 0x1u32),
		] {
			let _ = SetProcessMitigationPolicy(policy, (&raw const flags).cast(), size_of::<u32>());
		}
	}
	Ok(())
}

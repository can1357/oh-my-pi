//! Zero-capability `AppContainer` SID profile management and worker binary DACL
//! inspection/grants on Windows.

use std::{
	collections::hash_map::RandomState,
	ffi::{OsStr, c_void},
	hash::BuildHasher,
	mem::size_of,
	os::windows::ffi::OsStrExt,
	path::Path,
	ptr,
};

use windows_sys::{
	Win32::{
		Foundation::{ERROR_ACCESS_DENIED, LocalFree},
		Security::{
			ACCESS_ALLOWED_ACE, ACL, ACL_SIZE_INFORMATION, AclSizeInformation,
			Authorization::{
				ConvertStringSidToSidW, EXPLICIT_ACCESS_W, GRANT_ACCESS, GetNamedSecurityInfoW,
				SE_FILE_OBJECT, SetEntriesInAclW, SetNamedSecurityInfoW, TRUSTEE_IS_SID,
				TRUSTEE_IS_WELL_KNOWN_GROUP, TRUSTEE_W,
			},
			DACL_SECURITY_INFORMATION, EqualSid, FreeSid, GetAce, GetAclInformation,
			Isolation::DeriveAppContainerSidFromAppContainerName,
			NO_INHERITANCE, PSECURITY_DESCRIPTOR, PSID,
		},
		Storage::FileSystem::{FILE_GENERIC_EXECUTE, FILE_GENERIC_READ},
	},
	core::{PCWSTR, w},
};

const ALL_APP_PACKAGES_SID: PCWSTR = w!("S-1-15-2-1");
const ACCESS_ALLOWED_ACE_TYPE: u8 = 0;
pub(super) struct OwnedSid(pub(super) PSID);

impl Drop for OwnedSid {
	fn drop(&mut self) {
		if !self.0.is_null() {
			// SAFETY: Cannot avoid `unsafe`: AppContainer SIDs must be freed via
			// Win32 `FreeSid`. Sound because `self.0` was allocated by
			// `CreateAppContainerProfile` or
			// `DeriveAppContainerSidFromAppContainerName`.
			unsafe {
				FreeSid(self.0);
			}
		}
	}
}

struct OwnedLocal(*mut c_void);

impl Drop for OwnedLocal {
	fn drop(&mut self) {
		if !self.0.is_null() {
			// SAFETY: Cannot avoid `unsafe`: buffers returned by
			// `GetNamedSecurityInfoW`, `SetEntriesInAclW`, and
			// `ConvertStringSidToSidW` are heap-allocated with Win32 `LocalAlloc`
			// and must be freed via `LocalFree`.
			unsafe {
				let _ = LocalFree(self.0);
			}
		}
	}
}

pub(super) fn to_wide_nul(s: &OsStr) -> Vec<u16> {
	s.encode_wide().chain(std::iter::once(0)).collect()
}

pub(super) fn normalize_win32_path(path: &Path) -> Vec<u16> {
	let raw = path.as_os_str().to_string_lossy();
	if let Some(rest) = raw.strip_prefix(r"\\?\UNC\") {
		return to_wide_nul(OsStr::new(&format!(r"\\{rest}")));
	}
	if let Some(rest) = raw.strip_prefix(r"\\?\") {
		return to_wide_nul(OsStr::new(rest));
	}
	to_wide_nul(path.as_os_str())
}

/// Derive a profileless, ephemeral per-worker AppContainer SID without calling
/// `CreateAppContainerProfile`. Because no on-disk AppContainer profile is
/// created, the worker gets no persistent `%LOCALAPPDATA%\Packages\...\AC`
/// directory or registry hive, and each worker runs in an isolated
/// `AppContainerNamedObjects\<SID>` namespace.
pub(super) fn get_or_create_appcontainer_sid() -> Result<OwnedSid, String> {
	let pid = std::process::id();
	let hi = RandomState::new().hash_one(pid);
	let lo = RandomState::new().hash_one(hi ^ u64::from(pid));
	let name = format!("oh-my-pi.v8-eval.{pid}.{hi:016x}{lo:016x}");
	let wide_name = to_wide_nul(OsStr::new(&name));
	let mut sid: PSID = ptr::null_mut();
	// SAFETY: Cannot avoid `unsafe`: Win32 `userenv.dll` AppContainer API has no
	// safe `std` wrapper. Sound because `wide_name` is NUL-terminated and `sid`
	// is a valid stack out-pointer.
	let derive_hr =
		unsafe { DeriveAppContainerSidFromAppContainerName(wide_name.as_ptr(), &raw mut sid) };
	if derive_hr < 0 || sid.is_null() {
		return Err(format!("DeriveAppContainerSidFromAppContainerName failed (0x{derive_hr:08x})"));
	}
	Ok(OwnedSid(sid))
}

/// Check whether `dacl` (owned by a live security descriptor) already grants
/// `FILE_GENERIC_READ | FILE_GENERIC_EXECUTE` to `app_sid` or `S-1-15-2-1`
/// (`ALL APPLICATION PACKAGES`), avoiding redundant DACL writes.
fn dacl_already_grants_rx(dacl: *const ACL, app_sid: PSID) -> bool {
	if dacl.is_null() {
		return true;
	}
	let mut info = ACL_SIZE_INFORMATION::default();
	// SAFETY: Cannot avoid `unsafe`: Win32 ACL inspection (`GetAclInformation`,
	// `ConvertStringSidToSidW`, `GetAce`, `EqualSid`) has no safe `std` API.
	// Sound because `dacl` points to the live `SECURITY_DESCRIPTOR` in the
	// caller and `info` matches `ACL_SIZE_INFORMATION`.
	let has_info = unsafe {
		GetAclInformation(
			dacl,
			(&raw mut info).cast(),
			size_of::<ACL_SIZE_INFORMATION>() as u32,
			AclSizeInformation,
		)
	};
	if has_info == 0 {
		return false;
	}
	let mut all_pkg_sid: PSID = ptr::null_mut();
	// SAFETY: `ALL_APP_PACKAGES_SID` is a static NUL-terminated SID literal.
	let _ = unsafe { ConvertStringSidToSidW(ALL_APP_PACKAGES_SID, &raw mut all_pkg_sid) };
	let _all_pkg_guard = OwnedLocal(all_pkg_sid);
	let required = FILE_GENERIC_READ | FILE_GENERIC_EXECUTE;

	for idx in 0..info.AceCount {
		let mut ace_ptr: *mut c_void = ptr::null_mut();
		// SAFETY: `idx < info.AceCount` on valid `dacl`.
		if unsafe { GetAce(dacl, idx, &raw mut ace_ptr) } == 0 || ace_ptr.is_null() {
			continue;
		}
		// SAFETY: Every Win32 ACE begins with `ACE_HEADER`, and when
		// `AceType == ACCESS_ALLOWED_ACE_TYPE` (0) its layout is
		// `ACCESS_ALLOWED_ACE` with trailing inline SID starting at `SidStart`.
		let ace = unsafe { &*ace_ptr.cast::<ACCESS_ALLOWED_ACE>() };
		if ace.Header.AceType != ACCESS_ALLOWED_ACE_TYPE || (ace.Mask & required) != required {
			continue;
		}
		let ace_sid: PSID = (&raw const ace.SidStart).cast_mut().cast();
		// SAFETY: `ace_sid`, `app_sid`, and (when non-null) `all_pkg_sid` are
		// valid initialized Win32 `SID` structures.
		let matches = unsafe {
			EqualSid(ace_sid, app_sid) != 0
				|| (!all_pkg_sid.is_null() && EqualSid(ace_sid, all_pkg_sid) != 0)
		};
		if matches {
			return true;
		}
	}
	false
}

pub(super) fn ensure_exe_readable_by_appcontainer(
	exe_path: &Path,
	app_sid: PSID,
) -> Result<(), String> {
	let wide_path = normalize_win32_path(exe_path);
	let mut old_dacl: *mut ACL = ptr::null_mut();
	let mut sd: PSECURITY_DESCRIPTOR = ptr::null_mut();
	// SAFETY: Cannot avoid `unsafe`: NTFS DACL read/update on the single worker
	// executable requires Win32 `advapi32` security APIs. Sound because
	// `wide_path` is NUL-terminated and `sd` is freed by `_sd_guard`.
	let rc = unsafe {
		GetNamedSecurityInfoW(
			wide_path.as_ptr(),
			SE_FILE_OBJECT,
			DACL_SECURITY_INFORMATION,
			ptr::null_mut(),
			ptr::null_mut(),
			&raw mut old_dacl,
			ptr::null_mut(),
			&raw mut sd,
		)
	};
	if rc != 0 {
		return Err(format!("GetNamedSecurityInfoW on worker binary failed ({rc})"));
	}
	let _sd_guard = OwnedLocal(sd);
	if dacl_already_grants_rx(old_dacl, app_sid) {
		return Ok(());
	}

	// Grant read+execute to `ALL APPLICATION PACKAGES` (`S-1-15-2-1`) rather
	// than the ephemeral per-worker SID so repeated worker spawns never grow
	// the binary's NTFS DACL.
	let mut all_pkg_sid: PSID = ptr::null_mut();
	// SAFETY: `ALL_APP_PACKAGES_SID` is a static NUL-terminated SID literal.
	let _ = unsafe { ConvertStringSidToSidW(ALL_APP_PACKAGES_SID, &raw mut all_pkg_sid) };
	let _all_pkg_guard = OwnedLocal(all_pkg_sid);
	let grant_sid = if all_pkg_sid.is_null() {
		app_sid
	} else {
		all_pkg_sid
	};
	let ea = EXPLICIT_ACCESS_W {
		grfAccessPermissions: FILE_GENERIC_READ | FILE_GENERIC_EXECUTE,
		grfAccessMode:        GRANT_ACCESS,
		grfInheritance:       NO_INHERITANCE,
		Trustee:              TRUSTEE_W {
			pMultipleTrustee:         ptr::null_mut(),
			MultipleTrusteeOperation: 0,
			TrusteeForm:              TRUSTEE_IS_SID,
			TrusteeType:              TRUSTEE_IS_WELL_KNOWN_GROUP,
			ptstrName:                grant_sid.cast(),
		},
	};
	let mut new_dacl: *mut ACL = ptr::null_mut();
	// SAFETY: Cannot avoid `unsafe`: Win32 `SetEntriesInAclW` FFI call; `ea` is
	// stack-valid and `old_dacl` stays live via `_sd_guard`.
	let acl_rc = unsafe { SetEntriesInAclW(1, &raw const ea, old_dacl, &raw mut new_dacl) };
	if acl_rc != 0 {
		return Err(format!("SetEntriesInAclW on worker binary failed ({acl_rc})"));
	}
	let _new_dacl_guard = OwnedLocal(new_dacl.cast());
	// SAFETY: Cannot avoid `unsafe`: Win32 `SetNamedSecurityInfoW` FFI call;
	// `wide_path` is NUL-terminated and `new_dacl` stays live via
	// `_new_dacl_guard`.
	let set_rc = unsafe {
		SetNamedSecurityInfoW(
			wide_path.as_ptr(),
			SE_FILE_OBJECT,
			DACL_SECURITY_INFORMATION,
			ptr::null_mut(),
			ptr::null_mut(),
			new_dacl,
			ptr::null(),
		)
	};
	if set_rc != 0 && set_rc != ERROR_ACCESS_DENIED {
		return Err(format!("SetNamedSecurityInfoW on worker binary failed ({set_rc})"));
	}
	Ok(())
}

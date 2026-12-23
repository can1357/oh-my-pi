//! Cross-process advisory locks backed by platform ownership primitives.
//!
//! Windows uses named mutexes, so it leaves no filesystem artifact. Unix
//! platforms lock a persistent sidecar: Linux takes an open-file-description
//! record lock, other Unix platforms `flock(2)`. Linux also treats a path as
//! held while an older build still binds its abstract-socket name.

use std::{io, path::Path};

use napi::JsString;
use napi_derive::napi;

use crate::js;

#[cfg(target_os = "linux")]
mod legacy_abstract;
#[cfg(unix)]
mod unix;
#[cfg(target_os = "windows")]
mod windows;

#[cfg(unix)]
use unix as platform;
#[cfg(target_os = "windows")]
use windows as platform;

#[cfg(not(any(unix, target_os = "windows")))]
compile_error!("omp-natives file locks require Unix or Windows");

#[cfg(any(target_os = "linux", target_os = "windows"))]
fn memory_lock_name(path: &str) -> String {
	const HIGH_SEED: u64 = 0x4f4d_502d_4c4f_434b;
	const LOW_SEED: u64 = 0x5049_2d46_494c_454c;
	let bytes = path.as_bytes();
	let high = xxhash_rust::xxh64::xxh64(bytes, HIGH_SEED);
	let low = xxhash_rust::xxh64::xxh64(bytes, LOW_SEED);
	format!("omp-file-lock-{high:016x}{low:016x}")
}

/// Process-owned cross-platform advisory lock.
///
/// `tryAcquire()` is non-blocking; its returned handle reports whether it won
/// through `acquired`. Ownership ends on `release()`, garbage collection, or
/// process exit; `release()` is idempotent.
#[napi(js_name = "FileLock")]
pub struct FileLock {
	inner: Option<platform::PlatformFileLock>,
}

#[napi]
impl FileLock {
	/// Try to acquire a lock directly from native Rust code.
	///
	/// This is crate-only so native subsystems share the same kernel-backed
	/// ownership primitive without exposing another JavaScript API.
	pub(crate) fn try_acquire_path(path: &Path) -> io::Result<Self> {
		let path = path.to_str().ok_or_else(|| {
			io::Error::new(io::ErrorKind::InvalidInput, "lock path is not valid UTF-8")
		})?;
		let inner = platform::try_acquire(path)?;
		#[cfg(target_os = "linux")]
		let inner = if inner.is_some() && legacy_abstract::is_bound(path)? {
			None
		} else {
			inner
		};
		Ok(Self { inner })
	}

	pub(crate) fn is_held_path(path: &str) -> io::Result<bool> {
		let held = platform::is_held(path)?;
		#[cfg(target_os = "linux")]
		let held = held || legacy_abstract::is_bound(path)?;
		Ok(held)
	}

	/// Try to acquire `path` without blocking.
	#[napi(factory)]
	pub fn try_acquire(path: JsString) -> napi::Result<Self> {
		let path = js::utf8(path)?;
		Self::try_acquire_path(Path::new(&*path)).map_err(|error| {
			napi::Error::from_reason(format!(
				"Failed to acquire native file lock for {}: {error}",
				&*path
			))
		})
	}

	/// Whether any handle, in any process including this one, holds `path`.
	///
	/// Observes without taking the lock: an `F_OFD_GETLK` query plus a
	/// `connect(2)` probe of the older abstract-socket name on Linux, an
	/// `F_GETLK` query on other Unix platforms, a `\BaseNamedObjects` directory
	/// listing on Windows. A concurrent `tryAcquire()` never meets it.
	#[napi]
	pub fn is_held(path: JsString) -> napi::Result<bool> {
		let path = js::utf8(path)?;
		Self::is_held_path(&path).map_err(|error| {
			napi::Error::from_reason(format!(
				"Failed to probe native file lock for {}: {error}",
				&*path
			))
		})
	}

	/// Whether this handle owns the requested lock.
	#[napi(getter)]
	#[allow(clippy::missing_const_for_fn, reason = "napi method signature")]
	pub fn acquired(&self) -> bool {
		self.is_acquired()
	}

	/// Whether this native handle owns the requested lock.
	pub(crate) const fn is_acquired(&self) -> bool {
		self.inner.is_some()
	}

	/// Release this handle's ownership without affecting a successor.
	#[napi]
	pub fn release(&mut self) -> napi::Result<()> {
		self.release_native().map_err(|error| {
			napi::Error::from_reason(format!("Failed to release native file lock: {error}"))
		})
	}

	/// Release native ownership while preserving the handle on failure.
	pub(crate) fn release_native(&mut self) -> io::Result<()> {
		let Some(mut inner) = self.inner.take() else {
			return Ok(());
		};
		if let Err(error) = inner.release() {
			self.inner = Some(inner);
			return Err(error);
		}
		Ok(())
	}
}

impl Drop for FileLock {
	fn drop(&mut self) {
		if let Some(inner) = self.inner.as_mut() {
			let _ = inner.release();
		}
	}
}

// Android has no probe (`unix::is_held` reports Unsupported).
#[cfg(all(test, not(target_os = "android")))]
mod tests {
	use std::time::{SystemTime, UNIX_EPOCH};

	use super::platform::{is_held, try_acquire};

	fn unique_lock_path(label: &str) -> String {
		let nonce = SystemTime::now()
			.duration_since(UNIX_EPOCH)
			.expect("system clock")
			.as_nanos();
		let path =
			std::env::temp_dir().join(format!("omp-file-lock-{label}-{}-{nonce}", std::process::id()));
		path.to_str().expect("utf-8 temp path").to_owned()
	}

	#[test]
	fn probe_sees_holder_without_taking_the_lock() {
		let path = unique_lock_path("probe");
		let path = path.as_str();
		assert!(!is_held(path).expect("probe unlocked path"));
		let mut lease = try_acquire(path).expect("acquire").expect("free lease");
		assert!(is_held(path).expect("probe held path"));
		lease.release().expect("release");
		assert!(!is_held(path).expect("probe released path"));
		// A probe never leaves the path held for the next acquirer.
		let mut successor = try_acquire(path)
			.expect("reacquire")
			.expect("probe left the lease free");
		successor.release().expect("release successor");
		let _ = std::fs::remove_file(path);
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn lock_held_by_an_older_build_is_respected() {
		use std::{
			os::{
				linux::net::SocketAddrExt,
				unix::net::{SocketAddr, UnixDatagram},
			},
			path::Path,
		};

		use super::FileLock;

		let path = unique_lock_path("legacy");
		let name = super::memory_lock_name(&path);
		let address = SocketAddr::from_abstract_name(name.as_bytes()).expect("abstract name");
		let older_build = UnixDatagram::bind_addr(&address).expect("bind the older build's name");

		let refused = FileLock::try_acquire_path(Path::new(&path)).expect("acquire attempt");
		assert!(!refused.is_acquired());
		assert!(FileLock::is_held_path(&path).expect("probe while the older build holds it"));

		drop(older_build);
		assert!(!FileLock::is_held_path(&path).expect("probe after the older build exits"));
		let mut lock = FileLock::try_acquire_path(Path::new(&path)).expect("acquire");
		assert!(lock.is_acquired());
		lock.release_native().expect("release");
		let _ = std::fs::remove_file(&path);
	}

	/// Makes every later `socket(2)` of the calling thread fail with `EPERM`, as
	/// a sandbox's seccomp policy does.
	#[cfg(target_os = "linux")]
	fn deny_sockets_on_this_thread() {
		const fn op(code: u32, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
			libc::sock_filter { code: code as u16, jt, jf, k }
		}

		let mut filter = [
			// `seccomp_data.nr` is at offset 0.
			op(libc::BPF_LD | libc::BPF_W | libc::BPF_ABS, 0, 0, 0),
			op(libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K, 0, 1, libc::SYS_socket as u32),
			op(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ERRNO | libc::EPERM as u32),
			op(libc::BPF_RET | libc::BPF_K, 0, 0, libc::SECCOMP_RET_ALLOW),
		];
		let program = libc::sock_fprog { len: filter.len() as u16, filter: filter.as_mut_ptr() };
		// SAFETY: `program` and the filter it points to outlive the calls, which
		// copy them; both settings apply to the calling thread only.
		let installed = unsafe {
			libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) == 0
				&& libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &raw const program) == 0
		};
		assert!(installed, "install the filter: {}", std::io::Error::last_os_error());
	}

	#[cfg(target_os = "linux")]
	#[test]
	fn lock_works_where_a_sandbox_denies_socket_creation() {
		use std::{io::ErrorKind, os::unix::net::UnixDatagram, path::Path};

		use super::FileLock;

		let path = unique_lock_path("no-sockets");
		std::thread::scope(|scope| {
			scope.spawn(|| {
				deny_sockets_on_this_thread();
				let denied = UnixDatagram::unbound().expect_err("the filter denies sockets");
				assert_eq!(denied.kind(), ErrorKind::PermissionDenied);

				assert!(!FileLock::is_held_path(&path).expect("probe the free path"));
				let mut lock = FileLock::try_acquire_path(Path::new(&path)).expect("acquire");
				assert!(lock.is_acquired());
				assert!(FileLock::is_held_path(&path).expect("probe the held path"));
				let rival = FileLock::try_acquire_path(Path::new(&path)).expect("rival attempt");
				assert!(!rival.is_acquired());
				lock.release_native().expect("release");
			});
		});
		let _ = std::fs::remove_file(&path);
	}

	/// A child that another thread forks while the lock is held keeps a copy
	/// of its descriptor until the child execs; a release frees the lock at
	/// once all the same. The child stops before its `exec` only until the
	/// test has released, probed and taken the lock again.
	#[cfg(unix)]
	#[test]
	fn release_frees_the_lock_while_a_child_forked_meanwhile_has_not_exec_d() {
		use std::{
			io::{PipeWriter, Read as _, Write as _},
			os::{fd::AsRawFd as _, unix::process::CommandExt as _},
			process::Command,
		};

		/// Lets the child go on to its `exec`, also when an assertion fails.
		struct LetGo(PipeWriter);

		impl Drop for LetGo {
			fn drop(&mut self) {
				let _ = self.0.write_all(b"g");
			}
		}

		let path = unique_lock_path("forked");
		let path = path.as_str();
		let mut lease = try_acquire(path).expect("acquire").expect("free lease");
		let (mut forked, tell) = std::io::pipe().expect("pipe");
		let (wait, go) = std::io::pipe().expect("pipe");
		let go = LetGo(go);
		let spawner = std::thread::spawn(move || {
			let (tell_fd, wait_fd) = (tell.as_raw_fd(), wait.as_raw_fd());
			let mut command = Command::new("true");
			// SAFETY: write(2) and read(2) are async-signal-safe, and the child
			// has its own copies of `tell_fd` and `wait_fd` from the fork.
			unsafe {
				command.pre_exec(move || {
					libc::write(tell_fd, b"f".as_ptr().cast(), 1);
					let mut byte = 0u8;
					libc::read(wait_fd, (&raw mut byte).cast(), 1);
					Ok(())
				});
			}
			let status = command.status().expect("run the child");
			drop((tell, wait));
			status
		});
		forked
			.read_exact(&mut [0; 1])
			.expect("the child has forked");
		lease.release().expect("release");
		assert!(!is_held(path).expect("probe"), "the child forked meanwhile kept the lock");
		let mut successor = try_acquire(path)
			.expect("reacquire")
			.expect("the lock is free");
		successor.release().expect("release successor");
		drop(go);
		assert!(spawner.join().expect("spawner").success());
		let _ = std::fs::remove_file(path);
	}
}

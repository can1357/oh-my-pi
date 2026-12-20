//! The POSIX spellings Git for Windows' bash accepts for Windows files,
//! resolved in one place so the shell engine and its utilities agree on what a
//! path names.
//!
//! [`native`] maps an alias to its Windows path: `/dev/null`, MSYS drive paths
//! (`/c/x`), `/tmp`, and the root `/` of a Git for Windows installation
//! (`/usr/bin/env`, `/etc/profile`). [`with_exe`] lets a lookup of `name` find
//! `name.exe`, as Cygwin does. The mapping logic is platform-neutral, so it is
//! tested everywhere; only [`native`] and [`git_roots`] read the host.

use std::{
	ffi::OsStr,
	io,
	path::{Path, PathBuf},
};

use crate::path::msys_drive;

/// The MSYS2 top-level directories a Git for Windows root holds, which its
/// bash serves at `/`. Only these are mapped: a directory beside them in the
/// install (or a drive root mistaken for one) keeps its drive meaning.
const MOUNTS: [&str; 10] =
	["bin", "clang64", "clangarm64", "cmd", "etc", "mingw32", "mingw64", "ucrt64", "usr", "var"];

/// A Git for Windows installation: its root and which of [`MOUNTS`] it has.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GitRoot {
	pub path: PathBuf,
	dirs:     Vec<&'static str>,
}

impl GitRoot {
	/// The installation at `path`, or `None` when it is no MSYS root (no
	/// `usr\bin`): a `git.exe` shim (Scoop, winget) or a bare `git.exe` in a
	/// drive's `bin` leads elsewhere.
	pub fn read(path: PathBuf) -> Option<Self> {
		if !path.join("usr").join("bin").is_dir() {
			return None;
		}
		let dirs = MOUNTS
			.into_iter()
			.filter(|dir| path.join(dir).is_dir())
			.collect();
		Some(Self { path, dirs })
	}

	#[cfg(test)]
	fn with_dirs(path: &str, dirs: &[&'static str]) -> Self {
		Self { path: PathBuf::from(path), dirs: dirs.to_vec() }
	}

	fn has_dir(&self, name: &str) -> bool {
		self.dirs.iter().any(|dir| dir.eq_ignore_ascii_case(name))
	}
}

/// The Windows path the POSIX alias `path` names, or `None` when it is no
/// alias (relative, already a Windows path, or under no mapped root):
///
/// - `/dev/null` → `NUL`;
/// - `/c/x`, `/mnt/c/x` → `C:\x`;
/// - `/tmp/x` → `x` under `temp` ([`tmp_alias_in`]);
/// - `/<dir>/x` → `<root>\<dir>\x` for the first Git installation in `git` that
///   has the MSYS top-level directory `<dir>` ([`MOUNTS`]).
///
/// A `//host/…` or `/\host\…` path is a UNC path, never an alias. `temp` is
/// asked only for a `/tmp` path.
pub fn native_in(path: &[u8], temp: impl FnOnce() -> PathBuf, git: &[GitRoot]) -> Option<PathBuf> {
	if path == b"/dev/null" {
		return Some(PathBuf::from("NUL"));
	}
	if is_unc(path) {
		return None;
	}
	let text = std::str::from_utf8(path).ok()?;
	if let Some((letter, tail)) = msys_drive(path) {
		// `tail` is a suffix of `text` cut after an ASCII `/`.
		let tail = &text[text.len() - tail.len()..];
		return Some(windows_path(
			PathBuf::from(format!("{}:\\", char::from(letter))),
			tail.split('/'),
		));
	}
	if let Some(temp) = tmp_alias_in(path, temp) {
		return Some(temp);
	}
	let names = posix_names(text.strip_prefix('/')?)?;
	let first = *names.first()?;
	let root = git.iter().find(|root| root.has_dir(first))?;
	Some(windows_path(root.path.clone(), names.iter().copied()))
}

/// The path under `temp` the POSIX alias `/tmp/x` names, or `None` otherwise.
///
/// `.` and `..` resolve as POSIX would, so `/tmp/../x` is no alias; neither
/// is a UNC path, a drive alias (`/c/../tmp` stays on drive C, as in
/// [`native_in`]), nor one with a name holding a colon (a drive or an NTFS
/// stream). `temp` is asked only for a `/tmp` path.
pub fn tmp_alias_in(path: &[u8], temp: impl FnOnce() -> PathBuf) -> Option<PathBuf> {
	if is_unc(path) || msys_drive(path).is_some() {
		return None;
	}
	let names = posix_names(std::str::from_utf8(path).ok()?.strip_prefix('/')?)?;
	let (&first, inner) = names.split_first()?;
	(first == "tmp").then(|| windows_path(temp(), inner.iter().copied()))
}

/// [`tmp_alias_in`] with this process's temporary directory, the one the
/// shell's `/tmp` names, so every tool resolves `/tmp` to the same place.
#[cfg(windows)]
pub fn tmp_alias(path: &[u8]) -> Option<PathBuf> {
	if path.first() != Some(&b'/') {
		return None;
	}
	tmp_alias_in(path, std::env::temp_dir)
}

/// Two leading separators of either kind name a UNC path on Windows.
fn is_unc(path: &[u8]) -> bool {
	path.starts_with(b"//") || path.starts_with(b"/\\")
}

/// [`native_in`] with this process's temporary directory and Git
/// installations ([`git_roots`]).
#[cfg(windows)]
pub fn native(path: &[u8]) -> Option<PathBuf> {
	// Only a POSIX absolute path can be an alias; skip the lookups otherwise.
	if path.first() != Some(&b'/') {
		return None;
	}
	native_in(path, std::env::temp_dir, git_roots())
}

/// The names of `rest` (a path after its leading `/`), `.` and `..` resolved
/// as POSIX would; `None` when a name holds a drive colon.
fn posix_names(rest: &str) -> Option<Vec<&str>> {
	let mut names: Vec<&str> = Vec::new();
	for name in rest.split(['/', '\\']) {
		match name {
			"" | "." => {},
			".." => {
				names.pop();
			},
			name if name.contains(':') => return None,
			name => names.push(name),
		}
	}
	Some(names)
}

fn windows_path<'a>(mut base: PathBuf, names: impl Iterator<Item = &'a str>) -> PathBuf {
	base.extend(names.filter(|name| !name.is_empty()));
	base
}

/// Runs the lookup `op` on `path`, or on `name.exe` when `name` is missing.
///
/// Windows only, and only when the name does not already end in `.exe`: Git
/// for Windows' bash resolves `java` to `java.exe` the same way. Only for
/// lookups (stat, access, a read-only open): writes, creates and removals
/// name the exact file.
pub fn with_exe<T>(path: &Path, op: impl Fn(&Path) -> io::Result<T>) -> io::Result<T> {
	exe_fallback(cfg!(windows), path, op)
}

fn exe_fallback<T>(
	enabled: bool,
	path: &Path,
	op: impl Fn(&Path) -> io::Result<T>,
) -> io::Result<T> {
	let error = match op(path) {
		Err(error) if enabled && error.kind() == io::ErrorKind::NotFound => error,
		result => return result,
	};
	let Some(name) = path.file_name().and_then(OsStr::to_str) else {
		return Err(error);
	};
	if name.len().checked_sub(4).is_some_and(|at| {
		name
			.get(at..)
			.is_some_and(|ext| ext.eq_ignore_ascii_case(".exe"))
	}) {
		return Err(error);
	}
	let mut exe = path.as_os_str().to_owned();
	exe.push(".exe");
	op(Path::new(&exe)).map_err(|_| error)
}

/// This process's Git for Windows installations that are MSYS roots
/// ([`GitRoot::read`]), from [`discovered_git_roots`].
#[cfg(windows)]
pub fn git_roots() -> &'static [GitRoot] {
	static ROOTS: std::sync::LazyLock<Vec<GitRoot>> = std::sync::LazyLock::new(|| {
		discovered_git_roots()
			.iter()
			.cloned()
			.filter_map(GitRoot::read)
			.collect()
	});
	&ROOTS
}

/// The Git for Windows installation roots the registry and `where git`
/// report, in that order, without duplicates; discovered once per process.
#[cfg(windows)]
pub fn discovered_git_roots() -> &'static [PathBuf] {
	static ROOTS: std::sync::LazyLock<Vec<PathBuf>> = std::sync::LazyLock::new(|| {
		discover_git_roots_with(registry_install_path, where_install_path)
	});
	&ROOTS
}

/// The roots the `registry` and `where_git` sources report, in that order,
/// without duplicates (each source queried once; see [`discovered_git_roots`]).
pub fn discover_git_roots_with(
	registry: impl FnOnce() -> Option<String>,
	where_git: impl FnOnce() -> Option<String>,
) -> Vec<PathBuf> {
	let mut roots: Vec<PathBuf> = Vec::new();
	let mut seen = Vec::new();
	for install in [registry(), where_git()].into_iter().flatten() {
		let root = PathBuf::from(install.trim().trim_matches('"'));
		if root.as_os_str().is_empty() {
			continue;
		}
		let key = root
			.canonicalize()
			.unwrap_or_else(|_| root.components().collect());
		if !seen.contains(&key) {
			seen.push(key);
			roots.push(root);
		}
	}
	roots
}

#[cfg(windows)]
fn registry_install_path() -> Option<String> {
	use winreg::{RegKey, enums::HKEY_LOCAL_MACHINE};
	let hklm = RegKey::predef(HKEY_LOCAL_MACHINE);
	["SOFTWARE\\GitForWindows", "SOFTWARE\\WOW6432Node\\GitForWindows"]
		.into_iter()
		.find_map(|key| {
			let path: String = hklm.open_subkey(key).ok()?.get_value("InstallPath").ok()?;
			(!path.is_empty()).then_some(path)
		})
}

#[cfg(windows)]
fn where_install_path() -> Option<String> {
	let output = std::process::Command::new("where")
		.arg("git")
		.output()
		.ok()?;
	if !output.status.success() {
		return None;
	}
	let stdout = String::from_utf8_lossy(&output.stdout);
	let git = Path::new(stdout.lines().next()?.trim());
	Some(git_install_root(git)?.to_string_lossy().into_owned())
}

/// The installation root of a `git` executable: the parent of its `cmd` or
/// `bin` directory, or of `usr\bin`/`mingw64\bin`/`mingw32\bin`.
pub fn git_install_root(git: &Path) -> Option<PathBuf> {
	let dir = git.parent()?;
	let name = dir.file_name()?.to_string_lossy();
	let mut root = dir.parent()?;
	if name.eq_ignore_ascii_case("bin")
		&& root.file_name().is_some_and(|parent| {
			["usr", "mingw64", "mingw32"]
				.iter()
				.any(|nested| parent.eq_ignore_ascii_case(nested))
		}) {
		root = root.parent()?;
	}
	Some(root.to_path_buf())
}

#[cfg(test)]
mod tests {
	use std::path::{Path, PathBuf};

	use super::*;

	fn translate(path: &str) -> Option<PathBuf> {
		native_in(path.as_bytes(), || PathBuf::from("T"), &[
			GitRoot::with_dirs("G1", &["cmd", "mingw64"]),
			GitRoot::with_dirs("G2", &["usr", "bin", "etc", "mingw64"]),
		])
	}

	#[test]
	fn drive_aliases_become_drive_paths() {
		assert_eq!(translate("/c/Users/x"), Some(Path::new("C:\\").join("Users").join("x")));
		assert_eq!(translate("/mnt/d/a/b"), Some(Path::new("D:\\").join("a").join("b")));
		assert_eq!(translate("/c"), Some(PathBuf::from("C:\\")));
		assert_eq!(translate("relative/c"), None);
	}

	#[test]
	fn tmp_maps_under_the_temp_dir() {
		assert_eq!(translate("/tmp/f"), Some(Path::new("T").join("f")));
		assert_eq!(translate("/tmp/../tmp/f"), Some(Path::new("T").join("f")));
		assert_eq!(translate("/tmp"), Some(PathBuf::from("T")));
		assert_eq!(translate("/var/tmp"), None);
		assert_eq!(translate("/tmpfoo/f"), None);
		assert_eq!(translate("/tmp/../opt/f"), None);
	}

	#[test]
	fn unc_and_colon_paths_are_no_tmp_alias() {
		// Both separators spell a UNC root: `/\tmp\share` is `\\tmp\share`.
		assert_eq!(translate("//tmp/share/f"), None);
		assert_eq!(translate("/\\tmp\\share\\f"), None);
		// An NTFS stream (or a drive) is never under the temp dir.
		assert_eq!(translate("/tmp/f:stream"), None);
		assert_eq!(tmp_alias_in(b"/\\tmp/f", || PathBuf::from("T")), None);
		assert_eq!(tmp_alias_in(b"/tmp/f", || PathBuf::from("T")), Some(Path::new("T").join("f")));
		assert_eq!(tmp_alias_in(b"/usr/bin", || PathBuf::from("T")), None);
	}

	#[test]
	fn a_drive_alias_wins_over_tmp() {
		assert_eq!(tmp_alias_in(b"/c/../tmp/f", || PathBuf::from("T")), None);
		assert_eq!(tmp_alias_in(b"/mnt/c/../tmp/f", || PathBuf::from("T")), None);
		assert_eq!(
			translate("/c/../tmp/f"),
			Some(Path::new("C:\\").join("..").join("tmp").join("f"))
		);
	}

	#[test]
	fn dev_null_is_the_null_device() {
		assert_eq!(translate("/dev/null"), Some(PathBuf::from("NUL")));
		assert_eq!(translate("/dev/nullx"), None);
	}

	#[test]
	fn git_top_level_directories_map_into_the_first_installation_that_has_them() {
		assert_eq!(
			translate("/usr/bin/env"),
			Some(Path::new("G2").join("usr").join("bin").join("env"))
		);
		assert_eq!(translate("/MINGW64/bin"), Some(Path::new("G1").join("MINGW64").join("bin")));
		assert_eq!(translate("/etc/../bin/sh"), Some(Path::new("G2").join("bin").join("sh")));
		// Not under a mapped root: left to the caller (the current drive's root).
		assert_eq!(translate("/opt/x"), None);
		assert_eq!(translate("/"), None);
		// `//host/share` is UNC, even when the host is named like a mount.
		assert_eq!(translate("//usr/share"), None);
	}

	#[test]
	fn only_an_msys_root_maps_and_only_its_msys_directories() {
		let base = std::env::temp_dir().join(format!("omp-vfs-msys-{}", std::process::id()));
		let scoop = base.join("scoop");
		let git = base.join("git");
		for dir in
			[scoop.join("apps"), scoop.join("shims"), git.join("usr").join("bin"), git.join("apps")]
		{
			std::fs::create_dir_all(dir).unwrap();
		}
		// A shim directory's parent (Scoop, winget) has no `usr\bin`: no root.
		assert_eq!(GitRoot::read(scoop), None);
		let roots = [GitRoot::read(git.clone()).unwrap()];
		let map = |path: &str| native_in(path.as_bytes(), || PathBuf::from("T"), &roots);
		assert_eq!(map("/usr/bin"), Some(git.join("usr").join("bin")));
		// A directory beside the MSYS ones keeps its drive meaning.
		assert_eq!(map("/apps/x"), None);
		std::fs::remove_dir_all(base).unwrap();
	}

	#[test]
	fn exe_fallback_finds_name_exe_only_when_name_is_missing() {
		let found = |exists: &'static [&'static str]| {
			move |path: &Path| {
				let name = path.to_str().unwrap();
				if exists.contains(&name) {
					Ok(name.to_owned())
				} else {
					Err(io::Error::from(io::ErrorKind::NotFound))
				}
			}
		};
		assert_eq!(exe_fallback(true, Path::new("java"), found(&["java.exe"])).unwrap(), "java.exe");
		// The exact name wins over its `.exe` sibling.
		assert_eq!(
			exe_fallback(true, Path::new("java"), found(&["java", "java.exe"])).unwrap(),
			"java"
		);
		assert!(exe_fallback(true, Path::new("tool.EXE"), found(&["tool.EXE.exe"])).is_err());
		// Other errors and other platforms keep the exact result.
		assert!(exe_fallback(false, Path::new("java"), found(&["java.exe"])).is_err());
		let denied =
			|_: &Path| -> io::Result<()> { Err(io::Error::from(io::ErrorKind::PermissionDenied)) };
		assert_eq!(
			exe_fallback(true, Path::new("java"), denied)
				.unwrap_err()
				.kind(),
			io::ErrorKind::PermissionDenied
		);
	}

	#[test]
	fn git_install_root_strips_the_launcher_directory() {
		let root = |git: &str| git_install_root(Path::new(git));
		assert_eq!(root("G/cmd/git.exe"), Some(PathBuf::from("G")));
		assert_eq!(root("G/bin/git.exe"), Some(PathBuf::from("G")));
		assert_eq!(root("G/usr/bin/git.exe"), Some(PathBuf::from("G")));
		assert_eq!(root("G/mingw64/bin/git.exe"), Some(PathBuf::from("G")));
	}

	#[test]
	fn discovered_roots_keep_source_order_without_duplicates() {
		let roots = discover_git_roots_with(|| Some("A".into()), || Some(" \"A\" ".into()));
		assert_eq!(roots, vec![PathBuf::from("A")]);
		let roots = discover_git_roots_with(|| Some("A".into()), || Some("B".into()));
		assert_eq!(roots, vec![PathBuf::from("A"), PathBuf::from("B")]);
	}
}

//! `mkdir` builtin: create directories.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	ffi::OsString,
	fmt,
	io::{self, Write},
	path::{Path, PathBuf},
};

use clap::{Arg, ArgAction, ArgMatches, Command, builder::ValueParser, parser::ValuesRef};
use omp_vfs::{DirOptions, is_virtual_path, parent_path};
use uucore::{display::Quotable, fs};
#[cfg(not(windows))]
use uucore::mode;

use crate::host::{Host, Utility, format_usage, matches_parser, strip_errno};

const DEFAULT_PERM: u32 = 0o777;

mod options {
	pub const MODE: &str = "mode";
	pub const PARENTS: &str = "parents";
	pub const VERBOSE: &str = "verbose";
	pub const DIRS: &str = "dirs";
	pub const SECURITY_CONTEXT: &str = "z";
	pub const CONTEXT: &str = "context";
}

struct Config {
	recursive: bool,
	/// The `-m` mode, if given.
	mode:      Option<ExplicitMode>,
	verbose:   bool,
}

/// A parsed `-m` mode.
#[derive(Clone, Copy)]
struct ExplicitMode {
	/// The mode applied to `0o777`.
	bits:     u32,
	/// The mode bits the mode sets or clears (all of `rwx` and sticky for
	/// `777`, the setgid bit for `g-s`, `o` read for `o+r`). After creation
	/// these are set from [`ExplicitMode::bits`]; the others keep what the
	/// kernel gave the directory (a default ACL's permissions, a setgid
	/// parent's bit), as GNU mkdir keeps them.
	#[cfg(not(windows))]
	affected: u32,
}

#[cfg(windows)]
fn get_mode(_matches: &ArgMatches, _umask: u32) -> Result<Option<ExplicitMode>, String> {
	Ok(None)
}

#[cfg(not(windows))]
fn get_mode(matches: &ArgMatches, umask: u32) -> Result<Option<ExplicitMode>, String> {
	let Some(mode_arg) = matches.get_one::<String>(options::MODE) else {
		return Ok(None);
	};
	let bits = mode::parse_chmod(DEFAULT_PERM, mode_arg, true, umask)?;
	// A bit the mode leaves alone carries over from the starting mode, so it
	// differs between these two parses; a bit it sets or clears does not.
	let from_none = mode::parse_chmod(0, mode_arg, true, umask)?;
	let from_all = mode::parse_chmod(0o7777, mode_arg, true, umask)?;
	Ok(Some(ExplicitMode { bits, affected: !(from_none ^ from_all) & 0o7777 }))
}

#[derive(Debug)]
enum MkdirError {
	Message(String),
	Io(io::Error),
}

impl fmt::Display for MkdirError {
	fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Message(message) => formatter.write_str(message),
			Self::Io(source) => formatter.write_str(&strip_errno(source)),
		}
	}
}

/// Parsed `mkdir` invocation.
pub(crate) struct Mkdir {
	matches: ArgMatches,
}

matches_parser!(Mkdir, app);

impl Utility for Mkdir {
	const NAME: &'static str = "mkdir";

	fn run(self, host: &mut Host) -> i32 {
		let dirs = self
			.matches
			.get_many::<OsString>(options::DIRS)
			.unwrap_or_default();
		let config = match get_mode(&self.matches, host.umask()) {
			Ok(mode) => Config {
				recursive: self.matches.get_flag(options::PARENTS),
				mode,
				verbose: self.matches.get_flag(options::VERBOSE),
			},
			Err(message) => {
				host.error(message, 1);
				return 1;
			},
		};

		exec(dirs, &config, host);
		host.exit_code()
	}
}

fn app() -> Command {
	Command::new(Mkdir::NAME)
		.version("0.8.0")
		.about("Create the given DIRECTORY(ies) if they do not exist")
		.override_usage(format_usage("mkdir [OPTION]... DIRECTORY..."))
		.infer_long_args(true)
		.after_help("Each MODE is of the form [ugoa]*([-+=]([rwxXst]*|[ugo]))+|[-+=]?[0-7]+.")
		.arg(
			Arg::new(options::MODE)
				.short('m')
				.long(options::MODE)
				.help("set file mode (not implemented on windows)")
				.allow_hyphen_values(true)
				.num_args(1),
		)
		.arg(
			Arg::new(options::PARENTS)
				.short('p')
				.long(options::PARENTS)
				.help("make parent directories as needed")
				.overrides_with(options::PARENTS)
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::VERBOSE)
				.short('v')
				.long(options::VERBOSE)
				.help("print a message for each printed directory")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::SECURITY_CONTEXT)
				.short('Z')
				.help("set SELinux security context of each created directory to the default type")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::CONTEXT)
				.long(options::CONTEXT)
				.value_name("CTX")
				.help(
					"like -Z, or if CTX is specified then set the SELinux or SMACK security context to \
					 CTX",
				),
		)
		.arg(
			Arg::new(options::DIRS)
				.action(ArgAction::Append)
				.num_args(1..)
				.required(true)
				.value_parser(ValueParser::os_string())
				.value_hint(clap::ValueHint::DirPath),
		)
}

fn exec(dirs: ValuesRef<'_, OsString>, config: &Config, host: &mut Host) {
	for dir in dirs {
		if let Err(error) = mkdir(Path::new(dir), config, host) {
			host.error(error, 1);
		}
	}
}

/// Creates a directory at `path`, including parents when requested.
fn mkdir(path: &Path, config: &Config, host: &mut Host) -> Result<(), MkdirError> {
	if path.is_empty() {
		return Err(MkdirError::Message(
			"cannot create directory '': No such file or directory".into(),
		));
	}
	// `mkdir -p foo/.` succeeds, although `std::fs::create_dir("foo/.")` does not.
	let path = strip_dot_for_creation(path);
	create_dir(&path, false, config, host)
}

/// Drops trailing `/.` components so the directory itself is created.
///
/// URL operands keep their `scheme://` root, which component-based stripping
/// would collapse to `scheme:/`.
fn strip_dot_for_creation(path: &Path) -> PathBuf {
	if !is_virtual_path(path) {
		return fs::dir_strip_dot_for_creation(path);
	}
	let Some(mut spelled) = path.to_str() else {
		return path.to_path_buf();
	};
	while let Some(stripped) = spelled.strip_suffix("/.").or_else(|| spelled.strip_suffix("/./")) {
		if stripped.ends_with(":/") {
			// `scheme://.` names the root itself.
			break;
		}
		spelled = stripped;
	}
	PathBuf::from(spelled)
}

/// Creates `path`; with `-p`, also its missing ancestors.
fn create_dir(
	path: &Path,
	is_parent: bool,
	config: &Config,
	host: &mut Host,
) -> Result<(), MkdirError> {
	if !config.recursive {
		if host.fs().exists(host.resolve(path)) {
			return Err(MkdirError::Message(format!("{}: File exists", path.maybe_quote())));
		}
		return create_single_dir(path, is_parent, config, host);
	}

	// A `..` component names a directory only once the one before it exists,
	// and Windows folds it away before looking, so such a path is created
	// ancestor by ancestor, as GNU does.
	let has_parent_dir = path
		.components()
		.any(|component| matches!(component, std::path::Component::ParentDir));
	if !has_parent_dir {
		// `mkdir -p` of a directory that exists, the common case, takes one
		// stat; GNU prints nothing for it, even with -v.
		if path.is_empty() || host.fs().is_dir(host.resolve(path)) {
			return Ok(());
		}
		// The leaf is tried first; its ancestors are looked at only when it
		// reports one missing.
		match create_single_dir(path, is_parent, config, host) {
			Err(MkdirError::Io(source)) if source.kind() == io::ErrorKind::NotFound => {},
			result => return result,
		}
	}

	// Iterative rather than recursive, so deep nesting cannot overflow the
	// stack.
	let mut dirs_to_create = Vec::with_capacity(16);
	let mut current = path;
	while let Some(parent) = parent_path(current) {
		if parent.is_empty() {
			break;
		}
		dirs_to_create.push(parent);
		current = parent;
	}
	for dir in dirs_to_create.iter().rev() {
		if !host.fs().exists(host.resolve(dir)) {
			create_single_dir(dir, true, config, host)?;
		}
	}
	create_single_dir(path, is_parent, config, host)
}

fn create_single_dir(
	path: &Path,
	is_parent: bool,
	config: &Config,
	host: &mut Host,
) -> Result<(), MkdirError> {
	let filesystem = host.fs().clone();
	let fs_path = host.resolve(path);

	// As GNU mkdir: `-p` parents get `0o777` under the umask less `u+wx`, and
	// `-m` its mode under no umask; host directories go through a view with
	// that mask, so a parent's default ACL and setgid bit apply as `mkdir(2)`
	// applies them. Providers apply the mode as given.
	#[cfg(unix)]
	let (filesystem, create_mode) = {
		let umask = host.umask();
		let (mode, mask) = match config.mode {
			_ if is_parent => (DEFAULT_PERM, umask & !0o300),
			Some(mode) => (mode.bits, 0),
			None => (DEFAULT_PERM, umask),
		};
		if filesystem.is_native_local(&fs_path) {
			(filesystem.with_creation_mask(Some(mask)), mode)
		} else {
			(filesystem, mode & !mask)
		}
	};
	#[cfg(not(unix))]
	let create_mode = config.mode.map_or(DEFAULT_PERM, |mode| mode.bits);

	match filesystem.create_dir_with(&fs_path, &DirOptions::new().mode(create_mode)) {
		Ok(()) => {
			// `mkdir(2)` takes the permissions from a parent's default ACL
			// and sets a setgid parent's bit whatever the mode says; the bits
			// `-m` names are applied after, as GNU mkdir applies them.
			#[cfg(unix)]
			if let Some(mode) = config.mode
				&& !is_parent
				&& mode.affected != 0
				&& filesystem.is_native_local(&fs_path)
			{
				apply_explicit_mode(&filesystem, &fs_path, mode).map_err(|source| {
					MkdirError::Message(format!(
						"cannot set permissions {}: {}",
						path.quote(),
						strip_errno(&source)
					))
				})?;
			}
			if config.verbose {
				writeln!(host.stdout, "mkdir: created directory {}", path.quote())
					.map_err(MkdirError::Io)?;
			}
			Ok(())
		},
		// A missing ancestor cannot leave `path` a directory; `-p` creates it.
		Err(source) if source.kind() != io::ErrorKind::NotFound && filesystem.is_dir(&fs_path) => {
			let ends_with_parent_dir =
				matches!(path.components().next_back(), Some(std::path::Component::ParentDir));
			if config.verbose && is_parent && config.recursive && !ends_with_parent_dir {
				writeln!(host.stdout, "mkdir: created directory {}", path.quote())
					.map_err(MkdirError::Io)?;
			}
			Ok(())
		},
		Err(source) => Err(MkdirError::Io(source)),
	}
}

/// Sets the bits `mode` names on the new directory at `fs_path`, leaving its
/// other bits as created.
#[cfg(unix)]
fn apply_explicit_mode(
	filesystem: &omp_vfs::BlockingFs,
	fs_path: &Path,
	mode: ExplicitMode,
) -> io::Result<()> {
	let current = filesystem.metadata(fs_path)?.mode() & 0o7777;
	let wanted = (current & !mode.affected) | (mode.bits & mode.affected);
	if wanted == current {
		return Ok(());
	}
	filesystem.set_permissions(fs_path, omp_vfs::Permissions::from_mode(wanted))
}

#[cfg(test)]
mod tests {
	use super::Mkdir;
	use crate::host::run_util;

	#[test]
	fn creates_relative_operand_under_host_cwd() {
		let cwd = tempfile::tempdir().unwrap();
		let (code, capture) = run_util::<Mkdir>(&["child"], "", cwd.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert!(cwd.path().join("child").is_dir());
	}

	#[test]
	fn parents_creates_the_whole_path() {
		let cwd = tempfile::tempdir().unwrap();
		let (code, capture) = run_util::<Mkdir>(&["-p", "a/b/c"], "", cwd.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert!(cwd.path().join("a/b/c").is_dir());
	}

	#[test]
	fn verbose_uses_the_user_supplied_path() {
		let cwd = tempfile::tempdir().unwrap();
		let (code, capture) = run_util::<Mkdir>(&["-v", "shown"], "", cwd.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(capture.out(), "mkdir: created directory 'shown'\n");
	}

	#[test]
	fn reports_existing_directory_and_continues() {
		let cwd = tempfile::tempdir().unwrap();
		std::fs::create_dir(cwd.path().join("exists")).unwrap();
		let (code, capture) = run_util::<Mkdir>(&["exists", "created"], "", cwd.path());
		assert_eq!(code, 1);
		assert_eq!(capture.err(), "mkdir: exists: File exists\n");
		assert!(cwd.path().join("created").is_dir());
	}

	/// `EEXIST` prints the OS's text, `File exists`, as GNU's `mkdir` does,
	/// not `Already exists`. A dangling symbolic link passes the existence
	/// check, which follows it, and `mkdir(2)` then refuses its name with
	/// `EEXIST`.
	#[cfg(unix)]
	#[test]
	fn eexist_from_mkdir_is_file_exists() {
		let cwd = tempfile::tempdir().unwrap();
		std::os::unix::fs::symlink("missing", cwd.path().join("link")).unwrap();
		let (code, capture) = run_util::<Mkdir>(&["link"], "", cwd.path());
		let err = capture.err();
		assert_eq!(code, 1);
		assert!(err.ends_with(": File exists\n"), "{err}");
	}

	#[cfg(unix)]
	#[test]
	fn explicit_mode_applies_to_leaf_but_parents_keep_owner_write_and_search() {
		use std::os::unix::fs::PermissionsExt;

		let cwd = tempfile::tempdir().unwrap();
		let (code, capture) = run_util::<Mkdir>(&["-p", "-m", "000", "parent/leaf"], "", cwd.path());
		assert_eq!(code, 0, "{}", capture.err());
		let leaf_mode = std::fs::metadata(cwd.path().join("parent/leaf"))
			.unwrap()
			.permissions()
			.mode()
			& 0o777;
		assert_eq!(leaf_mode, 0o000);
		let parent_mode = std::fs::metadata(cwd.path().join("parent"))
			.unwrap()
			.permissions()
			.mode()
			& 0o777;
		assert_eq!(parent_mode & 0o300, 0o300);
	}

	#[cfg(unix)]
	fn mode(path: &std::path::Path) -> u32 {
		use std::os::unix::fs::PermissionsExt;
		std::fs::metadata(path).unwrap().permissions().mode() & 0o7777
	}

	/// Under a parent's default ACL the kernel derives the mode from the ACL,
	/// as for `/usr/bin/mkdir`; no setuid, setgid, or sticky bit appears. A
	/// `-m` mode overrides the bits it names.
	#[cfg(target_os = "linux")]
	#[test]
	fn default_acl_sets_the_mode_without_special_bits() {
		use std::os::unix::fs::{MetadataExt, PermissionsExt};

		let cwd = tempfile::tempdir().unwrap();
		let parent = cwd.path().join("shared");
		std::fs::create_dir(&parent).unwrap();
		std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o700)).unwrap();
		let uid = std::fs::metadata(&parent).unwrap().uid();
		// u::rwx,u:<uid>:rwx,g::---,m::rwx,o::---, as `setfacl -d -m u:<me>:rwx`
		// writes it on a 0700 directory.
		let mut acl = 2u32.to_le_bytes().to_vec();
		for (tag, perm, id) in
			[(1u16, 7u16, u32::MAX), (2, 7, uid), (4, 0, u32::MAX), (0x10, 7, u32::MAX), (0x20, 0, u32::MAX)]
		{
			acl.extend(tag.to_le_bytes());
			acl.extend(perm.to_le_bytes());
			acl.extend(id.to_le_bytes());
		}
		if omp_vfs::BlockingFs::native()
			.set_xattr(&parent, "system.posix_acl_default", &acl, true)
			.is_err()
		{
			// The filesystem has no POSIX ACLs.
			return;
		}

		let (code, capture) = run_util::<Mkdir>(&["-p", "shared/a/b"], "", cwd.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(mode(&parent.join("a")), 0o770);
		assert_eq!(mode(&parent.join("a/b")), 0o770);

		for (mode_arg, dir, expected) in [("777", "all", 0o777), ("o+r", "other", 0o774)] {
			let (code, capture) =
				run_util::<Mkdir>(&["-m", mode_arg, &format!("shared/{dir}")], "", cwd.path());
			assert_eq!(code, 0, "{}", capture.err());
			assert_eq!(mode(&parent.join(dir)), expected, "-m {mode_arg}");
		}
	}

	/// New directories keep the setgid bit the kernel inherits from a setgid
	/// parent.
	#[cfg(unix)]
	#[test]
	fn setgid_parent_passes_its_bit_on() {
		use std::os::unix::fs::PermissionsExt;

		let cwd = tempfile::tempdir().unwrap();
		let parent = cwd.path().join("shared");
		std::fs::create_dir(&parent).unwrap();
		std::fs::set_permissions(&parent, std::fs::Permissions::from_mode(0o2775)).unwrap();
		if mode(&parent) & 0o2000 == 0 {
			// Not a member of the directory's group.
			return;
		}

		let (code, capture) = run_util::<Mkdir>(&["-p", "shared/a/b"], "", cwd.path());
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(mode(&parent.join("a")) & 0o7000, 0o2000);
		assert_eq!(mode(&parent.join("a/b")) & 0o7000, 0o2000);

		// A `-m` mode keeps the bit unless it clears it, as GNU mkdir.
		for (mode_arg, dir, expected) in
			[("755", "keep", 0o2755), ("g-s", "symbolic", 0o777), ("00755", "numeric", 0o755)]
		{
			let (code, capture) =
				run_util::<Mkdir>(&["-m", mode_arg, &format!("shared/{dir}")], "", cwd.path());
			assert_eq!(code, 0, "{}", capture.err());
			assert_eq!(mode(&parent.join(dir)), expected, "-m {mode_arg}");
		}
	}
}

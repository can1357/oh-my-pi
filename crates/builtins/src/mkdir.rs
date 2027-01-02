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
#[cfg(target_os = "linux")]
use omp_vfs::BlockingFs;
use omp_vfs::{DirOptions, is_virtual_path, parent_path};
use uucore::{display::Quotable, fs};
#[cfg(not(windows))]
use uucore::mode;

use crate::host::{Host, INTERRUPTED_EXIT_CODE, Utility, format_usage, matches_parser, strip_errno};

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
	mode:      u32,
	verbose:   bool,
}

#[cfg(windows)]
fn get_mode(_matches: &ArgMatches, _umask: u32) -> Result<u32, String> {
	Ok(DEFAULT_PERM)
}

#[cfg(not(windows))]
fn get_mode(matches: &ArgMatches, umask: u32) -> Result<u32, String> {
	if let Some(mode_arg) = matches.get_one::<String>(options::MODE) {
		mode::parse_chmod(DEFAULT_PERM, mode_arg, true, umask)
	} else {
		// If no mode argument is specified, return the mode derived from umask.
		Ok(!umask & DEFAULT_PERM)
	}
}

#[derive(Debug)]
enum MkdirError {
	Message(String),
	Io { context: Option<String>, source: io::Error },
}

impl MkdirError {
	fn io(source: io::Error) -> Self {
		Self::Io { context: None, source }
	}

	#[cfg(all(unix, target_os = "linux"))]
	fn io_with_context(source: io::Error, context: String) -> Self {
		Self::Io { context: Some(context), source }
	}
}

impl fmt::Display for MkdirError {
	fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::Message(message) => formatter.write_str(message),
			Self::Io { context, source } => {
				if let Some(context) = context {
					write!(formatter, "{context}: ")?;
				}
				formatter.write_str(&strip_errno(source))
			},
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
		if host.is_cancelled() {
			return INTERRUPTED_EXIT_CODE;
		}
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
		if host.is_cancelled() {
			return;
		}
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

#[cfg(all(unix, target_os = "linux"))]
fn chmod(
	filesystem: &BlockingFs,
	fs_path: &Path,
	display_path: &Path,
	mode: u32,
) -> Result<(), MkdirError> {
	filesystem
		.set_permissions(fs_path, omp_vfs::Permissions::from_mode(mode))
		.map_err(|source| {
			MkdirError::io_with_context(
				source,
				format!("cannot set permissions {}", display_path.quote()),
			)
		})
}

/// Permission bits inherited from the `system.posix_acl_default` ACL on `path`,
/// or 0 when it has none.
///
/// The xattr value is a 4 byte header followed by `posix_acl_entry` records
/// (`e_tag: u16, e_perm: u16, e_id: u32`) separated by `0xFFFFFFFF`; see
/// `include/uapi/linux/posix_acl_xattr.h`.
#[cfg(all(unix, target_os = "linux"))]
fn acl_default_perm_bits(filesystem: &BlockingFs, path: &Path) -> u32 {
	let Ok(Some(value)) = filesystem.get_xattr(path, "system.posix_acl_default", false) else {
		return 0;
	};
	if value.len() < 3 {
		return 0;
	}
	let entries: Vec<u8> = value[3..].iter().copied().filter(|&byte| byte != 255).collect();
	entries.as_chunks::<4>().0.iter().fold(0, |perm, &[_, _, lo, hi]| {
		(perm << 3) | u32::from(lo) | u32::from(hi)
	})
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
			Err(MkdirError::Io { source, .. }) if source.kind() == io::ErrorKind::NotFound => {},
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
		if host.is_cancelled() {
			return Ok(());
		}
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

	#[cfg(unix)]
	let create_mode = if is_parent {
		// Parents made by `-p` use the umask-derived mode with `u+wx` restored.
		(!host.umask() & 0o777) | 0o300
	} else {
		config.mode
	};
	#[cfg(not(unix))]
	let create_mode = config.mode;

	match filesystem.create_dir_with(&fs_path, &DirOptions::new().mode(create_mode)) {
		Ok(()) => {
			// The effective umask (the shell's, which the filesystem applies,
			// or else the host's, which the kernel applies) cleared bits that
			// `-m` and `-p` parents must keep. The host umask is shared with
			// every thread of the host, so it is never changed; the directory
			// is `chmod`ed instead, as GNU mkdir does for `-m`. Providers apply
			// the mode as given.
			#[cfg(unix)]
			if filesystem.is_native_local(&fs_path) && create_mode & host.umask() != 0 {
				filesystem
					.set_permissions(&fs_path, omp_vfs::Permissions::from_mode(create_mode))
					.map_err(|source| MkdirError::Io {
						context: Some(format!("cannot set permissions {}", path.quote())),
						source,
					})?;
			}

			if config.verbose {
				writeln!(host.stdout, "mkdir: created directory {}", path.quote())
					.map_err(MkdirError::io)?;
			}
			// Reaching here proves the directory is new.
			#[cfg(all(unix, target_os = "linux"))]
			{
				let acl_perm_bits = acl_default_perm_bits(&filesystem, &fs_path);
				if acl_perm_bits != 0 {
					chmod(&filesystem, &fs_path, path, create_mode | acl_perm_bits)?;
				}
			}

			Ok(())
		},
		// A missing ancestor cannot leave `path` a directory; `-p` creates it.
		Err(source) if source.kind() != io::ErrorKind::NotFound && filesystem.is_dir(&fs_path) => {
			let ends_with_parent_dir =
				matches!(path.components().next_back(), Some(std::path::Component::ParentDir));
			if config.verbose && is_parent && config.recursive && !ends_with_parent_dir {
				writeln!(host.stdout, "mkdir: created directory {}", path.quote())
					.map_err(MkdirError::io)?;
			}
			Ok(())
		},
		Err(source) => Err(MkdirError::io(source)),
	}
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

	#[test]
	fn cancellation_stops_before_creating_remaining_dirs() {
		use std::sync::atomic::{AtomicBool, Ordering};
		use crate::host::{Host, Utility as _};

		let cwd = tempfile::tempdir().unwrap();
		let names: Vec<String> = (0..500).map(|i| format!("d{i:03}")).collect();
		let first = cwd.path().join(&names[0]);
		let last = cwd.path().join(&names[names.len() - 1]);
		let (mut host, _capture) = Host::for_test(Mkdir::NAME, "", cwd.path());
		let cancel = host.cancel_flag_for_test();
		let done = AtomicBool::new(false);
		let argv: Vec<String> = std::iter::once("mkdir".to_owned())
			.chain(names.iter().cloned())
			.collect();
		let cmd = <Mkdir as clap::Parser>::try_parse_from(argv).unwrap();

		let code = std::thread::scope(|scope| {
			scope.spawn(|| {
				while !first.exists() && !done.load(Ordering::Relaxed) {}
				cancel.store(true, Ordering::Relaxed);
			});
			let code = cmd.run(&mut host);
			done.store(true, Ordering::Relaxed);
			code
		});

		assert_eq!(code, crate::host::INTERRUPTED_EXIT_CODE);
		assert!(!last.exists());
	}
}

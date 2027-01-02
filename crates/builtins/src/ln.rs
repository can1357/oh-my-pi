//! `ln` builtin: make hard and symbolic links.
//!
//! Ported from uutils coreutils 0.8.0.

use std::{
	borrow::Cow,
	collections::HashSet,
	ffi::OsString,
	io::{self, Read, Write},
	path::{Path, PathBuf},
};

use clap::{Arg, ArgAction, ArgMatches, Command};
use omp_vfs::{
	BlockingFs, CanonicalizeOptions, MissingHandling, ResolveMode, SymlinkKind, child_path,
	file_name, is_virtual_path, join_path, normalize_lexically, parent_path, relative_path,
};
use thiserror::Error;
use uucore::{
	backup_control::{self, BackupMode},
	display::Quotable,
};

use crate::{
	file_backup::{backup_display, backup_path},
	host::{Host, INTERRUPTED_EXIT_CODE, Utility, format_usage, matches_parser, strip_errno},
};

struct Settings {
	overwrite:      OverwriteMode,
	backup:         BackupMode,
	suffix:         OsString,
	symbolic:       bool,
	relative:       bool,
	logical:        bool,
	target_dir:     Option<PathBuf>,
	no_target_dir:  bool,
	no_dereference: bool,
	verbose:        bool,
}

#[derive(Clone, Debug, Eq, PartialEq)]
enum OverwriteMode {
	NoClobber,
	Interactive,
	Force,
}

#[derive(Error, Debug)]
enum LnError {
	#[error("target {} is not a directory", _0.quote())]
	TargetIsNotADirectory(PathBuf),

	#[error("")]
	SomeLinksFailed,

	#[error("{} and {} are the same file", _0.quote(), _1.quote())]
	SameFile(PathBuf, PathBuf),

	#[error("missing destination file operand after {}", _0.quote())]
	MissingDestination(PathBuf),

	#[error("extra operand {}\nTry '{} --help' for more information.", _0.quote(), _1)]
	ExtraOperand(OsString, String),

	#[error("{}: hard link not allowed for directory", _0.display())]
	FailedToCreateHardLinkDir(PathBuf),

	#[error("{0}")]
	Message(String),

	#[error("{0}")]
	Io(#[from] std::io::Error),
}


mod options {
	pub const FORCE: &str = "force";
	//pub const DIRECTORY: &str = "directory";
	pub const INTERACTIVE: &str = "interactive";
	pub const NO_DEREFERENCE: &str = "no-dereference";
	pub const SYMBOLIC: &str = "symbolic";
	pub const LOGICAL: &str = "logical";
	pub const PHYSICAL: &str = "physical";
	pub const TARGET_DIRECTORY: &str = "target-directory";
	pub const NO_TARGET_DIRECTORY: &str = "no-target-directory";
	pub const RELATIVE: &str = "relative";
	pub const VERBOSE: &str = "verbose";
}

static ARG_FILES: &str = "files";

/// Parsed `ln` invocation.
pub(crate) struct Ln {
	matches: ArgMatches,
}

matches_parser!(Ln, uu_app);

type LnResult<T> = Result<T, LnError>;

fn show_error(host: &mut Host, msg: impl std::fmt::Display) {
	let rendered = msg.to_string();
	if !rendered.is_empty() {
		let _ = writeln!(host.stderr, "ln: {rendered}");
	}
}

fn read_yes(host: &mut Host) -> bool {
	let mut buf = [0u8; 1];
	let mut first = None;
	loop {
		match host.stdin.read(&mut buf) {
			Ok(0) => break,
			Ok(_) => {
				if buf[0] == b'\n' {
					break;
				}
				if first.is_none() {
					first = Some(buf[0]);
				}
			},
			Err(_) => return false,
		}
	}
	matches!(first, Some(b'y' | b'Y'))
}

fn prompt_yes(host: &mut Host, prompt: impl std::fmt::Display) -> bool {
	let _ = write!(host.stderr, "ln: {prompt} ");
	let _ = host.stderr.flush();
	read_yes(host)
}

impl Utility for Ln {
	const NAME: &'static str = "ln";

	fn run(self, host: &mut Host) -> i32 {
		match ln_main(&self.matches, host) {
			Ok(()) if host.is_cancelled() => INTERRUPTED_EXIT_CODE,
			Ok(()) => host.exit_code(),
			Err(_) if host.is_cancelled() => INTERRUPTED_EXIT_CODE,
			Err(err) => {
				show_error(host, err);
				1
			},
		}
	}
}

fn ln_main(matches: &ArgMatches, host: &mut Host) -> LnResult<()> {
	/* the list of files */

	let paths: Vec<PathBuf> = matches
		.get_many::<OsString>(ARG_FILES)
		.unwrap()
		.map(PathBuf::from)
		.collect();

	let symbolic = matches.get_flag(options::SYMBOLIC);

	let overwrite_mode = if matches.get_flag(options::FORCE) {
		OverwriteMode::Force
	} else if matches.get_flag(options::INTERACTIVE) {
		OverwriteMode::Interactive
	} else {
		OverwriteMode::NoClobber
	};

	let backup_mode = backup_control::determine_backup_mode(matches)
		.map_err(|error| LnError::Message(error.to_string()))?;
	let backup_suffix = backup_control::determine_backup_suffix(matches);

	// When we have "-L" or "-L -P", false otherwise
	let logical = matches.get_flag(options::LOGICAL);

	let settings = Settings {
		overwrite: overwrite_mode,
		backup: backup_mode,
		suffix: OsString::from(backup_suffix),
		symbolic,
		logical,
		relative: matches.get_flag(options::RELATIVE),
		target_dir: matches
			.get_one::<OsString>(options::TARGET_DIRECTORY)
			.map(PathBuf::from),
		no_target_dir: matches.get_flag(options::NO_TARGET_DIRECTORY),
		no_dereference: matches.get_flag(options::NO_DEREFERENCE),
		verbose: matches.get_flag(options::VERBOSE),
	};

	exec(host, &paths[..], &settings)
}

fn uu_app() -> Command {
	let after_help = format!(
		"In the 1st form, create a link to TARGET with the name LINK_NAME.\nIn the 2nd form, create \
		 a link to TARGET in the current directory.\nIn the 3rd and 4th forms, create links to each \
		 TARGET in DIRECTORY.\nCreate hard links by default, symbolic links with --symbolic.\nBy \
		 default, each destination (name of new link) should not already exist.\nWhen creating hard \
		 links, each TARGET must exist. Symbolic links\ncan hold arbitrary text; if later resolved, \
		 a relative link is\ninterpreted in relation to its parent directory.\n\n{}",
		backup_control::BACKUP_CONTROL_LONG_HELP
	);

	Command::new("ln")
		.version("0.8.0")
		.about("Make links between files.")
		.override_usage(format_usage(
			"ln [OPTION]... [-T] TARGET LINK_NAME\nln [OPTION]... TARGET\nln [OPTION]... TARGET... \
			 DIRECTORY\nln [OPTION]... -t DIRECTORY TARGET...",
		))
		.infer_long_args(true)
		// Free `-h` for the BSD `--no-dereference` alias; `--help` remains.
		.disable_help_flag(true)
		.arg(
			Arg::new("help")
				.long("help")
				.help("Print help information")
				.action(ArgAction::Help),
		)
		.after_help(after_help)
		.arg(backup_control::arguments::backup())
		.arg(backup_control::arguments::backup_no_args())
		/*.arg(
			Arg::new(options::DIRECTORY)
				.short('d')
				.long(options::DIRECTORY)
				.help("allow users with appropriate privileges to attempt to make hard links to directories")
		)*/
		.arg(
			Arg::new(options::FORCE)
				.short('f')
				.long(options::FORCE)
				.help("remove existing destination files")
				.overrides_with(options::INTERACTIVE)
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::INTERACTIVE)
				.short('i')
				.long(options::INTERACTIVE)
				.help("prompt whether to remove existing destination files")
				.overrides_with(options::FORCE)
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::NO_DEREFERENCE)
				.short('n')
				// BSD/macOS spells `--no-dereference` as `-h`.
				.short_alias('h')
				.long(options::NO_DEREFERENCE)
				.help("treat LINK_NAME as a normal file if it is a\nsymbolic link to a directory")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::LOGICAL)
				.short('L')
				.long(options::LOGICAL)
				.help("follow TARGETs that are symbolic links")
				.overrides_with(options::PHYSICAL)
				.action(ArgAction::SetTrue),
		)
		.arg(
			// Not implemented yet
			Arg::new(options::PHYSICAL)
				.short('P')
				.long(options::PHYSICAL)
				.help("make hard links directly to symbolic links")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::SYMBOLIC)
				.short('s')
				.long(options::SYMBOLIC)
				.help("make symbolic links instead of hard links")
				// override added for https://github.com/uutils/coreutils/issues/2359
				.overrides_with(options::SYMBOLIC)
				.action(ArgAction::SetTrue),
		)
		.arg(backup_control::arguments::suffix())
		.arg(
			Arg::new(options::TARGET_DIRECTORY)
				.short('t')
				.long(options::TARGET_DIRECTORY)
				.help("specify the DIRECTORY in which to create the links")
				.value_name("DIRECTORY")
				.value_hint(clap::ValueHint::DirPath)
				.value_parser(clap::value_parser!(OsString))
				.conflicts_with(options::NO_TARGET_DIRECTORY),
		)
		.arg(
			Arg::new(options::NO_TARGET_DIRECTORY)
				.short('T')
				.long(options::NO_TARGET_DIRECTORY)
				.help("treat LINK_NAME as a normal file always")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::RELATIVE)
				.short('r')
				.long(options::RELATIVE)
				.help("create symbolic links relative to link location")
				.requires(options::SYMBOLIC)
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(options::VERBOSE)
				.short('v')
				.long(options::VERBOSE)
				.help("print name of each linked file")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(ARG_FILES)
				.action(ArgAction::Append)
				.value_hint(clap::ValueHint::AnyPath)
				.value_parser(clap::value_parser!(OsString))
				.required(true)
				.num_args(1..),
		)
}

fn exec(host: &mut Host, files: &[PathBuf], settings: &Settings) -> LnResult<()> {
	// Handle cases where we create links in a directory first.
	if let Some(target_path) = &settings.target_dir {
		// 4th form: a directory is specified by -t.
		return link_files_in_dir(host, files, target_path, settings);
	}
	if !settings.no_target_dir {
		if files.len() == 1 {
			// 2nd form: the target directory is the current directory.
			return link_files_in_dir(host, files, &PathBuf::from("."), settings);
		}
		let last_file = &PathBuf::from(files.last().unwrap());

		if files.len() > 2 || host.fs().is_dir(host.resolve(last_file)) {
			// 3rd form: create links in the last argument.
			return link_files_in_dir(host, &files[0..files.len() - 1], last_file, settings);
		}
	}

	// 1st form. Now there should be only two operands, but if -T is
	// specified we may have a wrong number of operands.
	if files.len() == 1 {
		return Err(LnError::MissingDestination(files[0].clone()).into());
	}
	if files.len() > 2 {
		return Err(LnError::ExtraOperand(files[2].clone().into(), "ln".to_string()));
	}
	assert!(!files.is_empty());

	link(host, &files[0], &files[1], settings)
}

fn link_files_in_dir(
	host: &mut Host,
	files: &[PathBuf],
	target_dir: &Path,
	settings: &Settings,
) -> LnResult<()> {
	// Keep the operand spelling for diagnostics and link-name construction.
	let filesystem = host.fs().clone();
	let target_dir_fs = host.resolve(target_dir);
	if !filesystem.is_dir(&target_dir_fs) {
		return Err(LnError::TargetIsNotADirectory(target_dir.to_owned()).into());
	}
	// remember the linked destinations for further usage
	let mut linked_destinations: HashSet<PathBuf> = HashSet::with_capacity(files.len());

	let mut all_successful = true;
	for srcpath in files {
		if host.is_cancelled() {
			return Ok(());
		}
		let targetpath = if settings.no_dereference && filesystem.is_symlink(&target_dir_fs) {
			let remove_target = |host: &mut Host| {
				// In that case, we don't want to do link resolution.
				if filesystem.is_file(&target_dir_fs)
					&& let Err(e) = filesystem.remove_file(&target_dir_fs)
				{
					show_error(host, format_args!("Could not update {}: {e}", target_dir.quote()));
				}
				#[cfg(windows)]
				if filesystem.is_dir(&target_dir_fs) {
					// On Windows a directory symlink can be considered a directory.
					if let Err(e) = filesystem.remove_dir(&target_dir_fs) {
						show_error(host, format_args!("Could not update {}: {e}", target_dir.quote()));
					}
				}
			};
			match settings.overwrite {
				OverwriteMode::NoClobber => {},
				OverwriteMode::Interactive => {
					if prompt_yes(host, format_args!("replace {}?", target_dir.quote())) {
						remove_target(host);
					}
				},
				OverwriteMode::Force => {
					remove_target(host);
				},
			}
			target_dir.to_path_buf()
		} else if let Some(name) = srcpath.as_os_str().to_str() {
			match file_name(Path::new(name)) {
				Some(basename) => child_path(target_dir, &basename),
				// This can be None only for "." or "..". Trying
				// to create a link with such name will fail with
				// EEXIST, which agrees with the behavior of GNU
				// coreutils.
				None => join_path(target_dir, Path::new(name)),
			}
		} else {
			show_error(host, format_args!("cannot stat {}: No such file or directory", srcpath.quote()));
			all_successful = false;
			continue;
		};

		if linked_destinations.contains(&targetpath) {
			// If the target file was already created in this ln call, do not overwrite
			show_error(host, format_args!(
				"will not overwrite just-created {} with {}",
				targetpath.quote(),
				srcpath.quote()
			));
			all_successful = false;
		} else if let Err(e) = link(host, srcpath, &targetpath, settings) {
			show_error(host, format_args!("{e}"));
			all_successful = false;
		}

		linked_destinations.insert(targetpath.clone());
	}
	all_successful.ok_or_else(|| LnError::SomeLinksFailed.into())
}

/// Physical canonicalization that tolerates missing components (`-m`).
fn canonical_missing() -> CanonicalizeOptions {
	CanonicalizeOptions::new(MissingHandling::Missing, ResolveMode::Physical)
}

/// The `-r` link text for `src` as seen from the directory holding `dst`.
///
/// When the two live under different roots (another `scheme://`, or a URL
/// and a host path) no relative spelling can reach `src`, so its canonical
/// absolute path is used instead.
fn relative_target<'a>(host: &Host, src: &'a Path, dst: &Path) -> Cow<'a, Path> {
	// Resolve before canonicalizing so `-r` computes against the shell cwd.
	let Some(dst_parent) = parent_path(dst) else {
		return src.into();
	};
	let filesystem = host.fs();
	let options = canonical_missing();
	if let Ok(src_abs) = filesystem.canonicalize_with(host.resolve(src), &options)
		&& let Ok(dst_abs) = filesystem.canonicalize_with(host.resolve(dst_parent), &options)
	{
		return relative_path(&src_abs, &dst_abs).unwrap_or(src_abs).into();
	}
	src.into()
}

/// Whether `a` and `b`, both followed, are the same file. Unreadable paths
/// and files without identity never match.
fn paths_refer_to_same_file(filesystem: &BlockingFs, a: &Path, b: &Path) -> bool {
	match (filesystem.metadata(a), filesystem.metadata(b)) {
		(Ok(a), Ok(b)) => a.same_file(&b),
		_ => false,
	}
}

/// Whether removing `dst` would remove `src` itself: both name the same
/// directory entry.
///
/// Spelling and canonical paths decide first, so a provider without file
/// identity cannot let `ln -f a a` delete its only copy; file identity
/// decides only when the paths cannot be canonicalized.
fn is_same_entry(filesystem: &BlockingFs, src: &Path, dst: &Path) -> bool {
	if normalize_lexically(src) == normalize_lexically(dst) {
		return true;
	}
	let options = canonical_missing();
	match (filesystem.canonicalize_with(src, &options), filesystem.canonicalize_with(dst, &options)) {
		(Ok(src), Ok(dst)) => src == dst,
		_ => paths_refer_to_same_file(filesystem, src, dst),
	}
}

/// The text a symbolic link to `src` stores at `dst_fs`.
///
/// The operating system resolves a host symlink and cannot read a URL, so a
/// URL source that aliases a host file is stored as that file's path. Every
/// other source is stored as spelled.
fn symlink_target<'a>(filesystem: &BlockingFs, src: &'a Path, dst_fs: &Path) -> Cow<'a, Path> {
	if is_virtual_path(src)
		&& filesystem.is_native_local(dst_fs)
		&& let Ok(Some(backing)) = filesystem.backing_path(src)
	{
		return backing.into();
	}
	src.into()
}

fn link(host: &mut Host, src: &Path, dst: &Path, settings: &Settings) -> LnResult<()> {
	let mut backup = None;
	// Resolve both filesystem operands, but never resolve `source` against the
	// shell: it is the text stored inside a symbolic link.
	let filesystem = host.fs().clone();
	let src_fs = host.resolve(src);
	let dst_fs = host.resolve(dst);
	let target = if settings.symbolic {
		symlink_target(&filesystem, src, &dst_fs)
	} else {
		src.into()
	};
	let source: Cow<'_, Path> = if settings.relative {
		relative_target(host, &target, dst)
	} else {
		Cow::Borrowed(&*target)
	};

	if filesystem.is_symlink(&dst_fs) || filesystem.exists(&dst_fs) {
		// Probe numbered backups from the resolved destination.
		backup = backup_path(&filesystem, settings.backup, &dst_fs, &settings.suffix);
		if settings.backup == BackupMode::Existing && !settings.symbolic {
			// when ln --backup f f, it should detect that it is the same file
			if paths_refer_to_same_file(&filesystem, &src_fs, &dst_fs) {
				return Err(LnError::SameFile(src.to_owned(), dst.to_owned()).into());
			}
		}
		if let Some(p) = &backup {
			filesystem
				.rename(&dst_fs, p)
				.map_err(|e| LnError::Message(format!("cannot backup {}: {e}", dst.quote())))?;
		}
		match settings.overwrite {
			OverwriteMode::NoClobber => {},
			OverwriteMode::Interactive => {
				if !prompt_yes(host, format_args!("replace {}?", dst.quote())) {
					return Err(LnError::SomeLinksFailed.into());
				}

				let _ = filesystem.remove_file(&dst_fs);
				// In case of error, don't do anything
			},
			OverwriteMode::Force => {
				// Even in force overwrite mode, verify we are not targeting the same entry and
				// return a SameFile error if so
				if !filesystem.is_symlink(&dst_fs) && is_same_entry(&filesystem, &src_fs, &dst_fs) {
					return Err(LnError::SameFile(src.to_owned(), dst.to_owned()).into());
				}
				let _ = filesystem.remove_file(&dst_fs);
				// In case of error, don't do anything
			},
		}
	}

	let res: LnResult<()> = if settings.symbolic {
		make_symlink(host, &source, &target, &dst_fs).map_err(|e| {
			LnError::Message(format!(
				"failed to create symbolic link {}: {}",
				dst.quote(),
				strip_errno(&e)
			))
		})
	} else {
		// Hard links dereference their target, so syscalls get the resolved source.
		let source_fs = host.resolve(&source);
		let p = if settings.logical && filesystem.is_symlink(&source_fs) {
			filesystem.canonicalize(&source_fs).map_err(|e| {
				LnError::Message(format!("failed to access {}: {e}", source.quote()))
			})?
		} else {
			source_fs
		};
		match filesystem.hard_link(&p, &dst_fs) {
			Ok(()) => Ok(()),
			Err(_) if filesystem.is_dir(&p) => {
				Err(LnError::FailedToCreateHardLinkDir(source.to_path_buf()).into())
			},
			Err(e) => Err(LnError::Message(format!(
				"failed to create hard link {} => {}: {}",
				source.quote(),
				dst.quote(),
				strip_errno(&e)
			))),
		}
	};

	if let Err(e) = res {
		if let Some(p) = &backup {
			filesystem
				.rename(p, &dst_fs)
				.map_err(|e| LnError::Message(format!("cannot backup {}: {e}", dst.quote())))?;
		}
		return Err(e);
	}

	if settings.verbose {

		let out = &mut host.stdout;
		write!(out, "{} -> {}", dst.quote(), source.quote())?;
		match backup {
			Some(path) => {
				// Rebuild a display path from the operand because the backup path is resolved.
				writeln!(out, " (backup: {})", backup_display(dst, &path).quote())?;
			},
			None => writeln!(out)?,
		}
	}
	Ok(())
}

/// Creates the symbolic link `link` holding the literal text `text`, which
/// names `target` (the same path before `-r` made it relative).
fn make_symlink(host: &Host, text: &Path, target: &Path, link: &Path) -> io::Result<()> {
	// Windows needs the link kind up front; it follows the target as named
	// from the shell working directory, never the `-r` text, which is
	// relative to the link's directory.
	#[cfg(windows)]
	let kind = if host.fs().is_dir(host.resolve(target)) {
		SymlinkKind::Dir
	} else {
		SymlinkKind::File
	};
	// Other platforms pick the kind when the link is followed.
	#[cfg(not(windows))]
	let (kind, _) = (SymlinkKind::Auto, target);
	host.fs().symlink_with(text, link, kind)
}

#[cfg(test)]
mod tests {
	use std::{fs, path::PathBuf};

	use super::Ln;
	use crate::host::run_util;

	fn run_in(cwd: PathBuf, args: &[&str]) -> (i32, String, String) {
		let (code, capture) = run_util::<Ln>(args, "", cwd);
		(code, capture.out(), capture.err())
	}

	#[cfg(unix)]
	fn run_with_stdin(cwd: PathBuf, args: &[&str], stdin: &str) -> (i32, String, String) {
		let (code, capture) = run_util::<Ln>(args, stdin, cwd);
		(code, capture.out(), capture.err())
	}

	/// Canonicalized temp dir (macOS tempdirs live behind /var -> /private/var).
	fn canonical_tempdir() -> (tempfile::TempDir, PathBuf) {
		let dir = tempfile::tempdir().unwrap();
		let canon = fs::canonicalize(dir.path()).unwrap();
		(dir, canon)
	}

	#[cfg(unix)]
	#[test]
	fn relative_symlink_target_is_literal_while_link_path_resolves() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root.clone(), &["-s", "../a", "b"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read_link(root.join("b")).unwrap(), PathBuf::from("../a"));
	}

	/// `-r` text is relative to the link's directory; the Windows link kind
	/// must come from the target itself, or a directory gets a file link.
	#[cfg(windows)]
	#[test]
	fn relative_symlink_to_directory_from_another_directory_is_a_directory_link() {
		let (_dir, root) = canonical_tempdir();
		fs::create_dir_all(root.join("dir")).unwrap();
		fs::write(root.join("dir/file"), b"payload").unwrap();
		fs::create_dir(root.join("sub")).unwrap();
		if let Err(err) = std::os::windows::fs::symlink_dir("dir", root.join("probe")) {
			// Creating symlinks needs Developer Mode or the symlink privilege.
			eprintln!("skipping: cannot create directory symlink: {err}");
			return;
		}
		let (code, stdout, stderr) = run_in(root.clone(), &["-sr", "dir", "sub/link"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read(root.join("sub/link/file")).unwrap(), b"payload");
	}

	#[cfg(unix)]
	#[test]
	fn bsd_dash_h_replaces_symlink_to_directory() {
		let (_dir, root) = canonical_tempdir();
		fs::create_dir(root.join("dir_a")).unwrap();
		fs::create_dir(root.join("dir_b")).unwrap();
		std::os::unix::fs::symlink("dir_a", root.join("cur")).unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &["-sfh", "dir_b", "cur"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read_link(root.join("cur")).unwrap(), PathBuf::from("dir_b"));
		assert!(!root.join("dir_a").join("dir_b").exists());
	}

	#[cfg(unix)]
	#[test]
	fn hard_link_shares_inode() {
		use std::os::unix::fs::MetadataExt;

		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("a"), b"payload").unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &["a", "b"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read(root.join("b")).unwrap(), b"payload");
		assert_eq!(fs::metadata(root.join("a")).unwrap().nlink(), 2);
		assert_eq!(
			fs::metadata(root.join("a")).unwrap().ino(),
			fs::metadata(root.join("b")).unwrap().ino()
		);
	}

	#[cfg(unix)]
	#[test]
	fn existing_destination_without_force_fails_with_file_exists() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("link"), b"old").unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &["-s", "target", "link"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert_eq!(stderr, "ln: failed to create symbolic link 'link': File exists\n");
		assert_eq!(fs::read(root.join("link")).unwrap(), b"old");
	}

	#[cfg(unix)]
	#[test]
	fn force_overwrites_existing_destination() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("link"), b"old").unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &["-sf", "target", "link"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read_link(root.join("link")).unwrap(), PathBuf::from("target"));
	}

	#[cfg(unix)]
	#[test]
	fn verbose_symlink_prints_mapping_to_stdout() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root, &["-sv", "target", "link"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "'link' -> 'target'\n", ""));
	}

	#[cfg(unix)]
	#[test]
	fn interactive_prompt_reads_host_stdin() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("link"), b"old").unwrap();
		let (code, stdout, stderr) =
			run_with_stdin(root.clone(), &["-si", "target", "link"], "n\n");
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (1, "", "ln: replace 'link'? "));
		assert!(!root.join("link").is_symlink());
		let (code, _, stderr) =
			run_with_stdin(root.clone(), &["-si", "target", "link"], "y\n");
		assert_eq!((code, stderr.as_str()), (0, "ln: replace 'link'? "));
		assert_eq!(fs::read_link(root.join("link")).unwrap(), PathBuf::from("target"));
	}

	#[cfg(unix)]
	#[test]
	fn relative_flag_computes_link_text_against_host_cwd() {
		let (_dir, root) = canonical_tempdir();
		fs::write(root.join("target"), b"x").unwrap();
		fs::create_dir(root.join("sub")).unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &["-sr", "target", "sub/link"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read_link(root.join("sub/link")).unwrap(), PathBuf::from("../target"));
	}

	#[cfg(unix)]
	#[test]
	fn target_directory_flag_places_links_in_directory() {
		let (_dir, root) = canonical_tempdir();
		fs::create_dir(root.join("d")).unwrap();
		let (code, stdout, stderr) = run_in(root.clone(), &["-s", "-t", "d", "x"]);
		assert_eq!((code, stdout.as_str(), stderr.as_str()), (0, "", ""));
		assert_eq!(fs::read_link(root.join("d/x")).unwrap(), PathBuf::from("x"));
	}

	#[test]
	fn missing_destination_is_an_error() {
		let (_dir, root) = canonical_tempdir();
		let (code, stdout, stderr) = run_in(root, &["-T", "only"]);
		assert_eq!(code, 1);
		assert_eq!(stdout, "");
		assert!(stderr.contains("missing destination file operand after 'only'"));
	}

	#[test]
	fn help_renders_to_host_stdout() {
		let (code, capture) = run_util::<Ln>(&["--help"], "", ".");
		assert_eq!(code, 0);
		assert!(capture.out().contains("Usage:"));
		assert!(capture.out().contains("Make links between files."));
		assert_eq!(capture.err(), "");
	}

	#[cfg(unix)]
	#[test]
	fn cancellation_stops_before_linking_remaining_files() {
		use std::sync::atomic::{AtomicBool, Ordering};
		use crate::host::{Host, Utility as _};

		let (_dir, root) = canonical_tempdir();
		let dst = root.join("dst");
		fs::create_dir(&dst).unwrap();
		let names: Vec<String> = (0..500).map(|i| format!("f{i:03}")).collect();
		for name in &names {
			fs::write(root.join(name), b"x").unwrap();
		}
		let first_dst = dst.join(&names[0]);
		let last_dst = dst.join(&names[names.len() - 1]);
		let (mut host, _capture) = Host::for_test(Ln::NAME, "", &root);
		let cancel = host.cancel_flag_for_test();
		let done = AtomicBool::new(false);
		let argv: Vec<String> = ["ln", "-s"]
			.into_iter()
			.map(String::from)
			.chain(names.iter().cloned())
			.chain(std::iter::once("dst".to_owned()))
			.collect();
		let cmd = <Ln as clap::Parser>::try_parse_from(argv).unwrap();

		let code = std::thread::scope(|scope| {
			scope.spawn(|| {
				while fs::symlink_metadata(&first_dst).is_err() && !done.load(Ordering::Relaxed) {}
				cancel.store(true, Ordering::Relaxed);
			});
			let code = cmd.run(&mut host);
			done.store(true, Ordering::Relaxed);
			code
		});

		assert_eq!(code, crate::host::INTERRUPTED_EXIT_CODE);
		assert!(fs::symlink_metadata(&last_dst).is_err());
	}
}

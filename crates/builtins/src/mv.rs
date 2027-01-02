//! `mv` builtin: move files and directories.
//!
//! Ported from uutils coreutils 0.8.0. Also takes BSD's `-h`, which scripts
//! written for macOS use to replace a link to a directory (`mv -fh new link`),
//! so help is `--help` only.

use std::{
	ffi::OsString,
	fmt,
	io::{self, Write},
	path::{Path, PathBuf},
};

use clap::{Arg, ArgAction, ArgMatches, Command, builder::ValueParser, error::ErrorKind};
use omp_vfs::{
	BlockingFs, CanonicalizeOptions, MissingHandling, ResolveMode, child_path, file_name,
	is_virtual_path, parent_path,
};
use rustc_hash::FxHashSet;
use thiserror::Error;
#[cfg(unix)]
use uucore::fs::display_permissions_unix;
use uucore::{
	backup_control::{self, BackupMode, source_is_target_backup},
	display::Quotable,
	fs::path_ends_with_terminator,
	update_control::{self, UpdateMode},
};

use crate::{
	cp::{CpError, MoveCopier},
	file_backup::{backup_display, backup_path, determine_backup_mode, determine_backup_suffix},
	host::{Host, INTERRUPTED_EXIT_CODE, Utility, format_usage, matches_parser},
};

#[derive(Debug, Error)]
enum MvError {
	#[error("cannot stat {0}: No such file or directory")]
	NoSuchFile(String),
	#[error("cannot stat {0}: Not a directory")]
	CannotStatNotADirectory(String),
	#[error("{0} and {1} are the same file")]
	SameFile(String, String),
	#[error("cannot move {0} to a subdirectory of itself, {1}")]
	SelfTargetSubdirectory(String, String),
	#[error("cannot overwrite directory {0} with non-directory")]
	DirectoryToNonDirectory(String),
	#[error("cannot overwrite non-directory {1} with directory {0}")]
	NonDirectoryToDirectory(String, String),
	#[error("target {0}: Not a directory")]
	NotADirectory(String),
	#[error("target directory {0}: Not a directory")]
	TargetNotADirectory(String),
	#[error("failed to access {0}: Not a directory")]
	FailedToAccessNotADirectory(String),
}

#[derive(Debug, Error)]
enum MvFailure {
	#[error(transparent)]
	Move(#[from] MvError),
	#[error(transparent)]
	Io(#[from] io::Error),
	#[error("{0}")]
	Message(String),
}

type MvResult<T> = Result<T, MvFailure>;

/// A move that failed after its diagnostics were printed: the copy between
/// filesystems reports each entry it could not copy as it goes.
#[derive(Debug, Error)]
#[error("")]
struct Reported;

/// Parsed `mv` invocation.
pub(crate) struct Mv {
	matches: ArgMatches,
}

matches_parser!(Mv, app);

/// Options contains all the possible behaviors and flags for mv.
///
/// All options are public so that the options can be programmatically
/// constructed by other crates, such as nushell. That means that this struct is
/// part of our public API. It should therefore not be changed without good
/// reason.
///
/// The fields are documented with the arguments that determine their value.
#[derive(Debug, Clone, Eq, PartialEq)]
pub struct Options {
	/// specifies overwrite behavior
	/// '-n' '--no-clobber'
	/// '-i' '--interactive'
	/// '-f' '--force'
	pub overwrite: OverwriteMode,

	/// `--backup[=CONTROL]`, `-b`
	pub backup: BackupMode,

	/// '-S' --suffix' backup suffix
	pub suffix: String,

	/// Available update mode "--update-mode=all|none|older"
	pub update: UpdateMode,

	/// Specifies target directory
	/// '-t, --target-directory=DIRECTORY'
	pub target_dir: Option<OsString>,

	/// Treat destination as a normal file
	/// '-T, --no-target-directory
	pub no_target_dir: bool,

	/// Replace a destination that is a symbolic link to a directory instead of
	/// moving into the directory (BSD `-h`)
	/// '-h'
	pub no_follow_target: bool,

	/// '-v, --verbose'
	pub verbose: bool,

	/// '--strip-trailing-slashes'
	pub strip_slashes: bool,

	/// `--debug`
	pub debug: bool,

	/// `-Z, --context`
	pub context: Option<String>,
}

impl Default for Options {
	fn default() -> Self {
		Self {
			overwrite:     OverwriteMode::default(),
			backup:        BackupMode::default(),
			suffix:        backup_control::DEFAULT_BACKUP_SUFFIX.to_owned(),
			update:        UpdateMode::default(),
			target_dir:    None,
			no_target_dir: false,
			no_follow_target: false,
			verbose:       false,
			strip_slashes: false,
			debug:         false,
			context:       None,
		}
	}
}

/// specifies behavior of the overwrite flag
#[derive(Clone, Debug, Eq, PartialEq, Default)]
pub enum OverwriteMode {
	/// No flag specified - prompt for unwriteable files when stdin is TTY
	#[default]
	Default,
	/// '-n' '--no-clobber'   do not overwrite
	NoClobber,
	/// '-i' '--interactive'  prompt before overwrite
	Interactive,
	///'-f' '--force'         overwrite without prompt
	Force,
}

static OPT_FORCE: &str = "force";
static OPT_INTERACTIVE: &str = "interactive";
static OPT_NO_CLOBBER: &str = "no-clobber";
static OPT_STRIP_TRAILING_SLASHES: &str = "strip-trailing-slashes";
static OPT_TARGET_DIRECTORY: &str = "target-directory";
static OPT_NO_TARGET_DIRECTORY: &str = "no-target-directory";
/// `-h`: BSD's, with no long spelling; it takes `-h` from `--help`.
static OPT_NO_FOLLOW_TARGET: &str = "no-follow-target";
static OPT_HELP: &str = "help";
static OPT_VERBOSE: &str = "verbose";
static ARG_FILES: &str = "files";
static OPT_DEBUG: &str = "debug";
static OPT_CONTEXT: &str = "context";
static OPT_SELINUX: &str = "selinux";
impl Utility for Mv {
	const NAME: &'static str = "mv";

	fn run(self, host: &mut Host) -> i32 {
		let files_len = self.matches.get_many::<OsString>(ARG_FILES).map_or(0, |v| v.len());
		if files_len == 1 && !self.matches.contains_id(OPT_TARGET_DIRECTORY) {
			let err = app().error(
				ErrorKind::TooFewValues,
				format!(
					"The argument '<{ARG_FILES}>...' requires at least 2 values, but only 1 was provided"
				),
			);
			let _ = write!(host.stderr, "{err}");
			return 1;
		}

		match run_matches(&self.matches, host) {
			Ok(()) if host.is_cancelled() => INTERRUPTED_EXIT_CODE,
			Ok(()) => host.exit_code(),
			Err(_) if host.is_cancelled() => INTERRUPTED_EXIT_CODE,
			Err(err) => {
				let _ = writeln!(host.stderr, "{}: {err}", Self::NAME);
				1
			},
		}
	}
}

fn show(host: &mut Host, err: impl fmt::Display) {
	host.error(err, 1);
}

fn run_matches(matches: &ArgMatches, host: &mut Host) -> MvResult<()> {
	let files: Vec<OsString> = matches
		.get_many::<OsString>(ARG_FILES)
		.unwrap_or_default()
		.cloned()
		.collect();

	let overwrite_mode = determine_overwrite_mode(matches);
	let backup_mode = determine_backup_mode(matches, host).map_err(MvFailure::Message)?;
	let update_mode = update_control::determine_update_mode(matches);

	if backup_mode != BackupMode::None
		&& (overwrite_mode == OverwriteMode::NoClobber
			|| update_mode == UpdateMode::None
			|| update_mode == UpdateMode::NoneFail)
	{
		return Err(MvFailure::Message(
			"cannot combine --backup with -n/--no-clobber or --update=none-fail".to_string(),
		));
	}

	let backup_suffix = determine_backup_suffix(matches, host);
	let target_dir = matches.get_one::<OsString>(OPT_TARGET_DIRECTORY).cloned();
	if let Some(maybe_dir) = &target_dir
		&& !host.fs().is_dir(host.resolve(Path::new(maybe_dir)))
	{
		return Err(MvError::TargetNotADirectory(maybe_dir.quote().to_string()).into());
	}

	let context = if matches.get_flag(OPT_SELINUX) {
		Some(String::new())
	} else {
		matches.get_one::<String>(OPT_CONTEXT).cloned()
	};

	let opts = Options {
		overwrite: overwrite_mode,
		backup: backup_mode,
		suffix: backup_suffix,
		update: update_mode,
		target_dir,
		no_target_dir: matches.get_flag(OPT_NO_TARGET_DIRECTORY),
		no_follow_target: matches.get_flag(OPT_NO_FOLLOW_TARGET),
		verbose: matches.get_flag(OPT_VERBOSE) || matches.get_flag(OPT_DEBUG),
		strip_slashes: matches.get_flag(OPT_STRIP_TRAILING_SLASHES),
		debug: matches.get_flag(OPT_DEBUG),
		context,
	};

	mv(host, &files, &opts)
}

fn app() -> Command {
	Command::new("mv")
		.version("0.8.0")
		.about("Move SOURCE to DEST, or multiple SOURCE(s) to DIRECTORY.")
		.override_usage(format_usage(
			"mv [OPTION]... [-T] SOURCE DEST\nmv [OPTION]... SOURCE... DIRECTORY\nmv [OPTION]... -t \
			 DIRECTORY SOURCE...",
		))
		.after_help(format!(
			"{}\n\n{}",
			"When specifying more than one of -i, -f, -n, only the final one will take effect.\n\nDo \
			 not move a non-directory that has an existing destination with the same or newer \
			 modification timestamp;\ninstead, silently skip the file without failing. If the move \
			 is across file system boundaries, the comparison is\nto the source timestamp truncated \
			 to the resolutions of the destination file system and of the system calls used\nto \
			 update timestamps; this avoids duplicate work if several mv -u commands are executed \
			 with the same source\nand destination. This option is ignored if the -n or --no-clobber \
			 option is also specified. which gives more control\nover which existing files in the \
			 destination are replaced, and its value can be one of the following:\n\n- all This is \
			 the default operation when an --update option is not specified, and results in all \
			 existing files in the destination being replaced.\n- none This is similar to the \
			 --no-clobber option, in that no files in the destination are replaced, but also \
			 skipping a file does not induce a failure.\n- older This is the default operation when \
			 --update is specified, and results in files being replaced if they're older than the \
			 corresponding source file.",
			backup_control::BACKUP_CONTROL_LONG_HELP
		))
		.infer_long_args(true)
		.disable_help_flag(true)
		.arg(
			Arg::new(OPT_HELP)
				.long(OPT_HELP)
				.help("Print help")
				.action(ArgAction::Help),
		)
		.arg(
			Arg::new(OPT_FORCE)
				.short('f')
				.long(OPT_FORCE)
				.help("do not prompt before overwriting")
				.overrides_with_all([OPT_INTERACTIVE, OPT_NO_CLOBBER])
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_INTERACTIVE)
				.short('i')
				.long(OPT_INTERACTIVE)
				.help("prompt before override")
				.overrides_with_all([OPT_FORCE, OPT_NO_CLOBBER])
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_NO_CLOBBER)
				.short('n')
				.long(OPT_NO_CLOBBER)
				.help("do not overwrite an existing file")
				.overrides_with_all([OPT_FORCE, OPT_INTERACTIVE])
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_STRIP_TRAILING_SLASHES)
				.long(OPT_STRIP_TRAILING_SLASHES)
				.help("remove any trailing slashes from each SOURCE argument")
				.action(ArgAction::SetTrue),
		)
		.arg(backup_control::arguments::backup())
		.arg(backup_control::arguments::backup_no_args())
		.arg(backup_control::arguments::suffix())
		.arg(update_control::arguments::update())
		.arg(update_control::arguments::update_no_args())
		.arg(
			Arg::new(OPT_TARGET_DIRECTORY)
				.short('t')
				.long(OPT_TARGET_DIRECTORY)
				.help("move all SOURCE arguments into DIRECTORY")
				.value_name("DIRECTORY")
				.value_hint(clap::ValueHint::DirPath)
				.conflicts_with(OPT_NO_TARGET_DIRECTORY)
				.value_parser(ValueParser::os_string()),
		)
		.arg(
			Arg::new(OPT_NO_TARGET_DIRECTORY)
				.short('T')
				.long(OPT_NO_TARGET_DIRECTORY)
				.help("treat DEST as a normal file")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_NO_FOLLOW_TARGET)
				.short('h')
				.help("replace DEST if it is a symbolic link to a directory, not move into it")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_VERBOSE)
				.short('v')
				.long(OPT_VERBOSE)
				.help("explain what is being done")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_SELINUX)
				.short('Z')
				.help("set SELinux security context of destination file to default type")
				.action(ArgAction::SetTrue),
		)
		.arg(
			Arg::new(OPT_CONTEXT)
				.long(OPT_CONTEXT)
				.value_name("CTX")
				.value_parser(clap::value_parser!(String))
				.help("like -Z, or if CTX is specified then set the SELinux security context to CTX")
				.num_args(0..=1)
				.require_equals(true)
				.default_missing_value(""),
		)
		.arg(
			Arg::new(ARG_FILES)
				.action(ArgAction::Append)
				.num_args(1..)
				.required(true)
				.value_parser(ValueParser::os_string())
				.value_hint(clap::ValueHint::AnyPath),
		)
		.arg(
			Arg::new(OPT_DEBUG)
				.long(OPT_DEBUG)
				.help("explain how a file is copied. Implies -v")
				.action(ArgAction::SetTrue),
		)
}

fn determine_overwrite_mode(matches: &ArgMatches) -> OverwriteMode {
	// This does not exactly match the GNU implementation:
	// The GNU mv defaults to Force, but if more than one of the
	// overwrite options are supplied, only the last takes effect.
	// To default to no-clobber in that situation seems safer:
	//
	if matches.get_flag(OPT_NO_CLOBBER) {
		OverwriteMode::NoClobber
	} else if matches.get_flag(OPT_INTERACTIVE) {
		OverwriteMode::Interactive
	} else if matches.get_flag(OPT_FORCE) {
		OverwriteMode::Force
	} else {
		OverwriteMode::Default
	}
}

fn parse_paths(files: &[OsString], opts: &Options) -> Vec<PathBuf> {
	let paths = files.iter().map(Path::new);

	if opts.strip_slashes {
		paths
			.map(|p| {
				// A virtual root keeps the `//` of its `scheme://` spelling.
				if is_virtual_path(p) && parent_path(p).is_none() {
					p.to_owned()
				} else {
					p.components().as_path().to_owned()
				}
			})
			.collect::<Vec<PathBuf>>()
	} else {
		paths.map(ToOwned::to_owned).collect::<Vec<PathBuf>>()
	}
}

fn handle_two_paths(host: &mut Host, source: &Path, target: &Path, opts: &Options) -> MvResult<()> {
	if opts.backup == BackupMode::Simple && source_is_target_backup(source, target, &opts.suffix) {
		return Err(
			io::Error::new(
				io::ErrorKind::NotFound,
				format!(
					"backing up {} might destroy source;  {} not moved",
					target.quote(),
					source.quote()
				),
			)
			.into(),
		);
	}

	let filesystem = host.fs().clone();
	let source_fs = host.resolve(source);
	let target_fs = host.resolve(target);

	if filesystem.symlink_metadata(&source_fs).is_err() {
		return Err(if path_ends_with_terminator(source) {
			MvError::CannotStatNotADirectory(source.quote().to_string()).into()
		} else {
			MvError::NoSuchFile(source.quote().to_string()).into()
		});
	}

	let source_is_dir = filesystem.is_dir(&source_fs) && !filesystem.is_symlink(&source_fs);
	// With `-h`, a link is replaced like a file; `link/` still names the
	// directory, as on the BSDs.
	let target_is_dir = if filesystem.is_symlink(&target_fs) {
		(!opts.no_follow_target || path_ends_with_terminator(target))
			&& filesystem
				.canonicalize(&target_fs)
				.is_ok_and(|p| filesystem.is_dir(p))
	} else {
		filesystem.is_dir(&target_fs)
	};

	if path_ends_with_terminator(target)
		&& (!target_is_dir && !source_is_dir)
		&& !opts.no_target_dir
		&& opts.update != UpdateMode::IfOlder
	{
		return Err(MvError::FailedToAccessNotADirectory(target.quote().to_string()).into());
	}

	assert_not_same_file(host, source, target, target_is_dir, opts)?;

	if target_is_dir {
		if !opts.no_target_dir {
			return move_files_into_dir(host, &[source.to_path_buf()], target, opts);
		}
		if !filesystem.is_dir(&source_fs) {
			return Err(MvError::DirectoryToNonDirectory(target.quote().to_string()).into());
		}
	} else if filesystem.exists(&target_fs) && source_is_dir {
		match opts.overwrite {
			OverwriteMode::NoClobber => return Ok(()),
			OverwriteMode::Interactive => prompt_overwrite(host, target, None)?,
			OverwriteMode::Force => {},
			OverwriteMode::Default => {
				let (writable, mode) = is_writable(host, target);
				if !writable && stdin_is_terminal(host) {
					prompt_overwrite(host, target, mode)?;
				}
			},
		}
		return Err(
			MvError::NonDirectoryToDirectory(source.quote().to_string(), target.quote().to_string())
				.into(),
		);
	}

	match rename(host, source, target, opts, &mut MoveCopier::new(opts.verbose)) {
		Ok(()) => Ok(()),
		Err(e) if e.get_ref().is_some_and(|e| e.is::<Reported>()) => {
			host.fail(1);
			Ok(())
		},
		Err(e) if target_is_dir => Err(MvFailure::Message(format!(
			"cannot move {} to {}: {e}",
			source.quote(),
			target.quote()
		))),
		Err(e) => Err(MvFailure::Message(e.to_string())),
	}
}

fn assert_not_same_file(
	host: &mut Host,
	source: &Path,
	target: &Path,
	target_is_dir: bool,
	opts: &Options,
) -> MvResult<()> {
	let filesystem = host.fs().clone();
	let source_abs = host.resolve(source);
	let target_abs = host.resolve(target);
	let logical = CanonicalizeOptions::new(MissingHandling::Normal, ResolveMode::Logical);

	// we'll compare canonicalized_source and canonicalized_target for same file
	// detection
	let canonicalized_source = match filesystem.canonicalize_with(&source_abs, &logical) {
		Ok(source) if filesystem.exists(&source) => source,
		_ => source_abs.clone(), /* file or symlink target doesn't exist but its absolute path
		                          * is still used for comparison */
	};

	// special case if the target exists, is a directory, and the `-T` flag wasn't
	// used
	let target_is_dir = target_is_dir && !opts.no_target_dir;
	let canonicalized_target = if target_is_dir {
		// `mv source_file target_dir` => target_dir/source_file
		// canonicalize the path that exists (target directory) and join the source file
		// name
		child_path(
			&filesystem.canonicalize_with(&target_abs, &logical)?,
			&file_name(source).unwrap_or_default(),
		)
	} else {
		// `mv source target_dir/target` => target_dir/target
		// we canonicalize target_dir and join /target
		match parent_path(&target_abs) {
			Some(parent) if !parent.is_empty() => child_path(
				&filesystem.canonicalize_with(parent, &logical)?,
				&file_name(target).unwrap_or_default(),
			),
			// the parent is empty or missing if there's no parent
			_ => target_abs.clone(), /* absolute paths should always have a parent, but we'll fall
			                          * back just in case */
		}
	};

	let same_file = (canonicalized_source.eq(&canonicalized_target)
		|| are_hardlinks_to_same_file(&filesystem, &source_abs, &target_abs)
		|| are_hardlinks_or_one_way_symlink_to_same_file(&filesystem, &source_abs, &target_abs))
		&& opts.backup == BackupMode::None;

	// get the expected target path to show in errors
	// this is based on the argument and not canonicalized
	let target_display = match file_name(source) {
		// A virtual root keeps the `//` of its `scheme://` spelling.
		Some(file_name) if target_is_dir && is_virtual_path(target) && parent_path(target).is_none() => {
			child_path(target, &file_name).quote().to_string()
		},
		Some(file_name) if target_is_dir => {
			// join target_dir/source_file in a platform-independent manner
			let mut path = target
				.display()
				.to_string()
				.trim_end_matches('/')
				.to_owned();

			path.push('/');
			path.push_str(&file_name.to_string_lossy());

			path.quote().to_string()
		},
		_ => target.quote().to_string(),
	};

	if same_file
		&& (canonicalized_source.eq(&canonicalized_target)
			|| source.eq(Path::new("."))
			|| source.ends_with("/.")
			|| filesystem.is_file(&source_abs))
	{
		return Err(MvError::SameFile(source.quote().to_string(), target_display).into());
	} else if (same_file || canonicalized_target.starts_with(&canonicalized_source))
        // don't error if we're moving a symlink of a directory into itself
        && !filesystem.is_symlink(&source_abs)
	{
		return Err(
			MvError::SelfTargetSubdirectory(source.quote().to_string(), target_display).into(),
		);
	}
	Ok(())
}

/// Whether `source` and `target` are hard links to the same file, without
/// following either.
fn are_hardlinks_to_same_file(filesystem: &BlockingFs, source: &Path, target: &Path) -> bool {
	let (Ok(source), Ok(target)) =
		(filesystem.symlink_metadata(source), filesystem.symlink_metadata(target))
	else {
		return false;
	};
	source.same_file(&target)
}

/// Whether `source`, followed, is the same file as `target`, unfollowed: hard
/// links, or a symlink `source` that resolves to `target`.
fn are_hardlinks_or_one_way_symlink_to_same_file(
	filesystem: &BlockingFs,
	source: &Path,
	target: &Path,
) -> bool {
	let (Ok(source), Ok(target)) =
		(filesystem.metadata(source), filesystem.symlink_metadata(target))
	else {
		return false;
	};
	source.same_file(&target)
}

fn handle_multiple_paths(host: &mut Host, paths: &[PathBuf], opts: &Options) -> MvResult<()> {
	if opts.no_target_dir {
		return Err(MvFailure::Message(format!("mv: extra operand {}", paths.last().unwrap().quote()),
		));
	}
	let target_dir = paths.last().unwrap();
	let sources = &paths[..paths.len() - 1];

	move_files_into_dir(host, sources, target_dir, opts)
}

/// Execute the mv command. This moves 'source' to 'target', where
/// 'target' is a directory. If 'target' does not exist, and source is a single
/// file or directory, then 'source' will be renamed to 'target'.
fn mv(host: &mut Host, files: &[OsString], opts: &Options) -> MvResult<()> {
	let paths = parse_paths(files, opts);

	if let Some(name) = &opts.target_dir {
		return move_files_into_dir(host, &paths, &PathBuf::from(name), opts);
	}

	match paths.len() {
		2 => handle_two_paths(host, &paths[0], &paths[1], opts),
		_ => handle_multiple_paths(host, &paths, opts),
	}
}

#[allow(clippy::cognitive_complexity)]
fn move_files_into_dir(host: &mut Host, files: &[PathBuf], target_dir: &Path, options: &Options) -> MvResult<()> {
	// remember the moved destinations for further usage
	let mut moved_destinations: FxHashSet<PathBuf> =
		FxHashSet::with_capacity_and_hasher(files.len(), rustc_hash::FxBuildHasher);
	// Hard links among the moved files survive a move between filesystems.
	let mut copier = MoveCopier::new(options.verbose);

	if !host.fs().is_dir(host.resolve(target_dir)) {
		return Err(MvError::NotADirectory(target_dir.quote().to_string()).into());
	}

	for sourcepath in files {
		if host.is_cancelled() {
			return Ok(());
		}
		if host.fs().symlink_metadata(host.resolve(sourcepath)).is_err() {
			show(host, &MvError::NoSuchFile(sourcepath.quote().to_string()));
			continue;
		}

		let targetpath = if let Some(name) = file_name(sourcepath) {
			child_path(target_dir, &name)
		} else {
			show(host, &MvError::NoSuchFile(sourcepath.quote().to_string()));
			continue;
		};

		if moved_destinations.contains(&targetpath) && options.backup != BackupMode::Numbered {
			// If the target file was already created in this mv call, do not overwrite
			show(host, format!(
					"will not overwrite just-created {} with {}",
					targetpath.quote(),
					sourcepath.quote()
				),
			);
			continue;
		}

		// Check if we have mv dir1 dir2 dir2
		// And generate an error if this is the case
		if let Err(e) = assert_not_same_file(host, sourcepath, target_dir, true, options) {
			show(host, e);
			continue;
		}

		match rename(host, sourcepath, &targetpath, options, &mut copier) {
			Err(e) if e.to_string().is_empty() => host.fail(1),
			Err(e) => {
				let e = format!("cannot move {} to {}: {e}", sourcepath.quote(), targetpath.quote());
				show(host, e);
			},
			Ok(()) => (),
		}
		moved_destinations.insert(targetpath.clone());
	}
	Ok(())
}

fn rename(
	host: &mut Host,
	from: &Path,
	to: &Path,
	opts: &Options,
	copier: &mut MoveCopier,
) -> io::Result<()> {
	let mut backup = None;

	// filesystem checks; keep `from`/`to` for display.
	let filesystem = host.fs().clone();
	let from_fs = host.resolve(from);
	let to_fs = host.resolve(to);

	if filesystem.exists(&to_fs) {
		if opts.update == UpdateMode::None {
			if opts.debug {
				let _ = writeln!(host.stdout, "skipped {}", to.quote());
			}
			return Ok(());
		}

		if (opts.update == UpdateMode::IfOlder)
			&& filesystem.metadata(&from_fs)?.modified()? <= filesystem.metadata(&to_fs)?.modified()?
		{
			return Ok(());
		}

		if opts.update == UpdateMode::NoneFail {
			return Err(io::Error::other(format!("not replacing {}", to.quote())));
		}

		match opts.overwrite {
			OverwriteMode::NoClobber => {
				if opts.debug {
					let _ = writeln!(host.stdout, "skipped {}", to.quote());
				}
				return Ok(());
			},
			OverwriteMode::Interactive => prompt_overwrite(host, to, None)?,
			OverwriteMode::Force => {},
			OverwriteMode::Default => {
				// GNU mv prompts when stdin is a TTY and target is not writable
				let (writable, mode) = is_writable(host, to);
				if !writable && stdin_is_terminal(host) {
					prompt_overwrite(host, to, mode)?;
				}
			},
		}

		// numbered-backup probing goes through the injected filesystem.
		backup = backup_path(&filesystem, opts.backup, &to_fs, &opts.suffix);
		if let Some(backup) = &backup {
			// The existing file is only moved aside: its copy, if any, is
			// neither reported nor linked to the moved files.
			rename_with_fallback(host, to, backup, &mut MoveCopier::new(false))?;
		}
	}

	// "to" may no longer exist if it was backed up
	if filesystem.exists(&to_fs) && filesystem.is_dir(&to_fs) && !filesystem.is_symlink(&to_fs) {
		// normalize behavior between *nix and windows
		if filesystem.is_dir(&from_fs) {
			if is_empty_dir(host, to) {
				filesystem.remove_dir(&to_fs)?;
			} else {
				return Err(io::Error::other("Directory not empty"));
			}
		}
	}

	rename_with_fallback(host, from, to, copier)?;

	if opts.verbose {
		let message = if let Some(path) = &backup {
			// rebuild a display path from the operand for the verbose message.
			let backup_display = backup_display(to, path);
			format!("renamed {} -> {} (backup: {})", from.quote(), to.quote(), backup_display.quote())
		} else {
			format!("renamed {} -> {}", from.quote(), to.quote())
		};

		let _ = writeln!(host.stdout, "{message}");
	}
	Ok(())
}

/// Whether a failed rename crossed devices or filesystem providers, so the
/// move may be completed by copying and removing.
fn crosses_devices(error: &io::Error) -> bool {
	error.kind() == io::ErrorKind::CrossesDevices
}

/// A wrapper around `rename`, so that if it fails, we try falling back on
/// copying and removing.
fn rename_with_fallback(
	host: &mut Host,
	from: &Path,
	to: &Path,
	copier: &mut MoveCopier,
) -> io::Result<()> {
	let filesystem = host.fs().clone();
	let from_fs = host.resolve(from);
	let to_fs = host.resolve(to);

	let Err(err) = filesystem.rename(&from_fs, &to_fs) else {
		return Ok(());
	};
	// We will only copy if:
	// 1. Files are on different devices or filesystem providers (EXDEV error)
	// 2. On Windows, if the target file exists and source file is opened by another
	//    process (MoveFileExW fails with "Access Denied" even if the source file
	//    has FILE_SHARE_DELETE permission)
	let should_fallback =
		crosses_devices(&err) || (filesystem.is_file(&from_fs) && can_delete_file(host, &from_fs));
	if !should_fallback {
		return Err(err);
	}
	// Get metadata without following symlinks
	let metadata = filesystem.symlink_metadata(&from_fs)?;
	let file_type = metadata.file_type();
	// Copy and unlink failures of a native file other than a link or a pipe
	// keep this port's plain `Permission denied`; the rest report their own
	// error.
	let plain_denial = !(file_type.is_dir() || file_type.is_symlink() || file_type.is_fifo())
		&& filesystem.is_native_local(&from_fs)
		&& filesystem.is_native_local(&to_fs);
	let describe = |err: io::Error| {
		if plain_denial { io::Error::new(err.kind(), "Permission denied") } else { err }
	};

	// The copy replaces the destination as the rename would have: a
	// directory is not merged into, a file is not written through.
	if file_type.is_dir() {
		if filesystem.exists(&to_fs) {
			filesystem.remove_dir_all(&to_fs)?;
		}
	} else if filesystem.is_symlink(&to_fs) {
		filesystem.remove_file(&to_fs).map_err(|err| {
			let inter_device_msg = format!(
				"inter-device move failed: {} to {}; unable to remove target: {err}",
				from.quote(),
				to.quote()
			);
			io::Error::new(err.kind(), inter_device_msg)
		})?;
	} else if filesystem.exists(&to_fs) {
		filesystem.remove_file(&to_fs)?;
	}

	match copier.copy(host, from, to, metadata) {
		Ok(()) => {},
		Err(CpError::IoErr(error) | CpError::IoErrContext(error, _)) => return Err(describe(error)),
		Err(CpError::Error(message) | CpError::Usage(message)) => {
			return Err(describe(io::Error::other(message)));
		},
		// The source stays: some of it was not copied, as already reported.
		Err(CpError::NotAllFilesCopied | CpError::Skipped(_)) => return Err(io::Error::other(Reported)),
	}

	if file_type.is_dir() {
		filesystem.remove_dir_all(&from_fs)
	} else {
		filesystem.remove_file(&from_fs).map_err(describe)
	}
}

fn is_empty_dir(host: &Host, path: &Path) -> bool {
	host.fs()
		.read_dir(host.resolve(path))
		.is_ok_and(|mut contents| contents.next().is_none())
}

/// Check if file is writable, returning the mode for potential reuse.
#[cfg(unix)]
fn is_writable(host: &Host, path: &Path) -> (bool, Option<u32>) {
	if let Ok(metadata) = host.fs().metadata(host.resolve(path)) {
		let mode = metadata.permissions().mode();
		// Check if user write bit is set
		((mode & 0o200) != 0, Some(mode))
	} else {
		(false, None) // If we can't get metadata, prompt user to be safe
	}
}

/// Check if file is writable.
#[cfg(not(unix))]
fn is_writable(host: &Host, path: &Path) -> (bool, Option<u32>) {
	if let Ok(metadata) = host.fs().metadata(host.resolve(path)) {
		(!metadata.permissions().readonly(), None)
	} else {
		(false, None) // If we can't get metadata, prompt user to be safe
	}
}

#[cfg(unix)]
fn get_interactive_prompt(host: &Host, to: &Path, cached_mode: Option<u32>) -> String {
	// Use cached mode if available, otherwise fetch it
	let mode = cached_mode.or_else(|| {
		host.fs()
			.metadata(host.resolve(to))
			.ok()
			.map(|m| m.permissions().mode())
	});
	if let Some(mode) = mode {
		let file_mode = mode & 0o777;
		// Check if file is not writable by user
		if (mode & 0o200) == 0 {
			let perms = display_permissions_unix(mode, false);
			let mode_info = format!("{file_mode:04o} ({perms})");
			return format!("replace {}, overriding mode {mode_info}?", to.quote());
		}
	}
	format!("overwrite {}?", to.quote())
}

#[cfg(not(unix))]
fn get_interactive_prompt(_host: &Host, to: &Path, _cached_mode: Option<u32>) -> String {
	format!("overwrite {}?", to.quote())
}

/// stdin one byte at a time (no buffering) so consecutive prompts don't
/// over-read into a later prompt's input. Returns true when the first character
/// of the line is `y`/`Y`.
fn read_yes(host: &mut Host) -> bool {
	use std::io::Read as _;
	let stdin = &mut host.stdin;
	let mut buf = [0u8; 1];
	let mut first = None;
	loop {
		match stdin.read(&mut buf) {
			Ok(0) => break, // EOF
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

/// we report "not a terminal" and take GNU mv's non-interactive path (overwrite
/// unwritable targets without prompting) instead of blocking on a read that may
/// never receive input. Explicit `-i` still prompts (it does not consult this).
fn stdin_is_terminal(host: &Host) -> bool {
	host.stdin.file().is_terminal()
}

/// Prompts the user for confirmation and returns an error if declined.
fn prompt_overwrite(host: &mut Host, to: &Path, cached_mode: Option<u32>) -> io::Result<()> {
	let prompt = get_interactive_prompt(host, to, cached_mode);
	{
		let err = &mut host.stderr;
		let _ = write!(err, "mv: {prompt} ");
		let _ = err.flush();
	}
	if !read_yes(host) {
		return Err(io::Error::other(""));
	}
	Ok(())
}

/// Checks if a file can be deleted by attempting to open it with delete
/// permissions.
#[cfg(windows)]
fn can_delete_file(host: &Host, path: &Path) -> bool {
	use std::{
		os::windows::ffi::OsStrExt as _,
		ptr::{null, null_mut},
	};

	use windows_sys::Win32::{
		Foundation::{CloseHandle, INVALID_HANDLE_VALUE},
		Storage::FileSystem::{
			CreateFileW, DELETE, FILE_ATTRIBUTE_NORMAL, FILE_SHARE_DELETE, FILE_SHARE_READ,
			FILE_SHARE_WRITE, OPEN_EXISTING,
		},
	};

	let resolved = host.resolve(path);
	// Only native host files have a Win32 handle to probe.
	if !host.fs().is_native_local(&resolved) {
		return false;
	}
	let wide_path = resolved
		.as_os_str()
		.encode_wide()
		.chain([0])
		.collect::<Vec<u16>>();

	let handle = unsafe {
		CreateFileW(
			wide_path.as_ptr(),
			DELETE,
			FILE_SHARE_DELETE | FILE_SHARE_READ | FILE_SHARE_WRITE,
			null(),
			OPEN_EXISTING,
			FILE_ATTRIBUTE_NORMAL,
			null_mut(),
		)
	};

	if handle == INVALID_HANDLE_VALUE {
		return false;
	}

	unsafe { CloseHandle(handle) };

	true
}

#[cfg(not(windows))]
fn can_delete_file(_host: &Host, _: &Path) -> bool {
	// On non-Windows platforms, always return false to indicate that we don't need
	// to try the copy+delete fallback. This is because on Unix-like systems,
	// rename failing with errors other than EXDEV means the operation cannot
	// succeed even with a copy+delete approach (e.g. permission errors).
	false
}

#[cfg(test)]
mod tests {
	use std::{env, fs};

	use clap::Parser;

	use tempfile::tempdir;

	use super::Mv;
	use crate::host::{Host, Utility, run_util};

	#[test]
	fn relative_rename_uses_host_working_directory() {
		let fixture = tempdir().unwrap();
		assert_ne!(env::current_dir().unwrap(), fixture.path());
		fs::write(fixture.path().join("source"), b"payload").unwrap();

		let (code, capture) = run_util::<Mv>(&["source", "target"], "", fixture.path());

		assert_eq!(code, 0, "{}", capture.err());
		assert!(!fixture.path().join("source").exists());
		assert_eq!(fs::read(fixture.path().join("target")).unwrap(), b"payload");
	}

	#[test]
	fn interactive_decline_preserves_destination() {
		let fixture = tempdir().unwrap();
		fs::write(fixture.path().join("source"), b"new").unwrap();
		fs::write(fixture.path().join("target"), b"old").unwrap();

		let (code, capture) = run_util::<Mv>(&["-i", "source", "target"], "n\n", fixture.path());

		assert_eq!(code, 1);
		assert_eq!(fs::read(fixture.path().join("source")).unwrap(), b"new");
		assert_eq!(fs::read(fixture.path().join("target")).unwrap(), b"old");
		assert_eq!(capture.err(), "mv: overwrite 'target'? mv: \n");
	}

	#[test]
	fn interactive_accept_replaces_destination() {
		let fixture = tempdir().unwrap();
		fs::write(fixture.path().join("source"), b"new").unwrap();
		fs::write(fixture.path().join("target"), b"old").unwrap();

		let (code, capture) = run_util::<Mv>(&["-i", "source", "target"], "y\n", fixture.path());

		assert_eq!(code, 0, "{}", capture.err());
		assert!(!fixture.path().join("source").exists());
		assert_eq!(fs::read(fixture.path().join("target")).unwrap(), b"new");
	}

	#[test]
	fn backup_configuration_uses_host_environment() {
		let fixture = tempdir().unwrap();
		fs::write(fixture.path().join("source"), b"new").unwrap();
		fs::write(fixture.path().join("target"), b"old").unwrap();
		let (mut host, capture) = Host::for_test("mv", "", fixture.path());
		host.set_test_var("VERSION_CONTROL", "simple");
		host.set_test_var("SIMPLE_BACKUP_SUFFIX", ".old");
		let parsed = Mv::try_parse_from(["mv", "-b", "source", "target"]).unwrap();

		let code = parsed.run(&mut host);

		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(fs::read(fixture.path().join("target")).unwrap(), b"new");
		assert_eq!(fs::read(fixture.path().join("target.old")).unwrap(), b"old");
	}

	#[cfg(unix)]
	#[test]
	fn bsd_h_replaces_a_link_to_a_directory_instead_of_moving_into_it() {
		use std::os::unix::fs::symlink;

		let fixture = tempdir().unwrap();
		let root = fixture.path();
		for dir in ["old", "new", "other"] {
			fs::create_dir(root.join(dir)).unwrap();
		}
		symlink(root.join("old"), root.join("current")).unwrap();
		symlink(root.join("new"), root.join("staged")).unwrap();
		symlink(root.join("other"), root.join("another")).unwrap();

		let (code, capture) = run_util::<Mv>(&["-fh", "staged", "current"], "", root);
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(fs::read_link(root.join("current")).unwrap(), root.join("new"));
		assert!(fs::symlink_metadata(root.join("staged")).is_err());
		assert!(!root.join("old/staged").exists());

		// `link/` names the directory itself, so the source moves into it.
		let (code, capture) = run_util::<Mv>(&["-h", "another", "current/"], "", root);
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(fs::read_link(root.join("new/another")).unwrap(), root.join("other"));

		// Without `-h`, a link to a directory is followed, as by GNU `mv`.
		fs::write(root.join("file"), b"payload").unwrap();
		let (code, capture) = run_util::<Mv>(&["file", "current"], "", root);
		assert_eq!(code, 0, "{}", capture.err());
		assert_eq!(fs::read(root.join("new/file")).unwrap(), b"payload");
		assert_eq!(fs::read_link(root.join("current")).unwrap(), root.join("new"));
	}

	#[test]
	fn missing_source_reports_original_operand() {
		let fixture = tempdir().unwrap();
		let (code, capture) = run_util::<Mv>(&["missing", "target"], "", fixture.path());
		assert_eq!(code, 1);
		assert_eq!(capture.err(), "mv: cannot stat 'missing': No such file or directory\n");
	}

	#[test]
	fn cancellation_stops_before_moving_remaining_files() {
		use std::sync::atomic::{AtomicBool, Ordering};

		let fixture = tempdir().unwrap();
		let root = fixture.path();
		let dst = root.join("dst");
		fs::create_dir(&dst).unwrap();
		let names: Vec<String> = (0..500).map(|i| format!("f{i:03}")).collect();
		for name in &names {
			fs::write(root.join(name), b"x").unwrap();
		}
		let first_dst = dst.join(&names[0]);
		let last_src = root.join(&names[names.len() - 1]);
		let (mut host, _capture) = Host::for_test(Mv::NAME, "", root);
		let cancel = host.cancel_flag_for_test();
		let done = AtomicBool::new(false);
		let argv: Vec<String> = std::iter::once("mv".to_owned())
			.chain(names.iter().cloned())
			.chain(std::iter::once("dst".to_owned()))
			.collect();
		let cmd = <Mv as clap::Parser>::try_parse_from(argv).unwrap();

		let code = std::thread::scope(|scope| {
			scope.spawn(|| {
				while !first_dst.exists() && !done.load(Ordering::Relaxed) {}
				cancel.store(true, Ordering::Relaxed);
			});
			let code = cmd.run(&mut host);
			done.store(true, Ordering::Relaxed);
			code
		});

		assert_eq!(code, crate::host::INTERRUPTED_EXIT_CODE);
		assert!(last_src.exists());
	}
}

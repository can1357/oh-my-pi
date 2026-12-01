// Copyright 2017 Google Inc.
//
// Use of this source code is governed by a MIT-style
// license that can be found in the LICENSE file or at
// https://opensource.org/licenses/MIT.

//! `find` builtin ported from uutils findutils.

pub mod matchers {
	// Copyright 2017 Google Inc.
	//
	// Use of this source code is governed by a MIT-style
	// license that can be found in the LICENSE file or at
	// https://opensource.org/licenses/MIT.

	mod access {
		// Copyright 2022 Tavian Barnes
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use super::{Matcher, MatcherIO, WalkEntry};

		/// Matcher for -{read,writ,execut}able.
		pub enum AccessMatcher {
			Readable,
			Writable,
			Executable,
		}

		#[async_trait::async_trait]
		impl Matcher for AccessMatcher {
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				let (read, write, execute) = match self {
					Self::Readable => (true, false, false),
					Self::Writable => (false, true, false),
					Self::Executable => (false, false, true),
				};
				file_info
					.fs()
					.access(file_info.path(), read, write, execute)
					.await
					.is_ok()
			}
		}
	}
	mod delete {
		/*
		 * This file is part of the uutils findutils package.
		 *
		 * (c) Arcterus <arcterus@mail.com>
		 *
		 * For the full copyright and license information, please view the LICENSE
		 * file that was distributed with this source code.
		 */

		use std::io::{self, Write};


		use super::{Matcher, MatcherIO, WalkEntry};

		pub struct DeleteMatcher;

		impl DeleteMatcher {
			pub fn new() -> Self {
				Self
			}

			async fn delete(&self, entry: &WalkEntry) -> io::Result<()> {
				if entry.file_type().await.is_dir() && !entry.path_is_symlink().await {
					entry.fs().remove_dir(entry.path()).await
				} else {
					entry.fs().remove_file(entry.path()).await
				}
			}
		}

		#[async_trait::async_trait]
		impl Matcher for DeleteMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let path = file_info.path();
				let path_str = path.to_string_lossy();

				// This is a quirk in find's traditional semantics probably due to
				// POSIX rmdir() not accepting "." (EINVAL). std::fs::remove_dir()
				// inherits the same behavior, so no reason to buck tradition.
				if path_str == "." {
					return true;
				}

				match self.delete(file_info).await {
					Ok(()) => true,
					Err(e) => {
						matcher_io.set_exit_code(1);
						let _ = writeln!(&mut matcher_io.host().stderr, "Failed to delete {path_str}: {e}");
						false
					},
				}
			}

			fn has_side_effects(&self) -> bool {
				true
			}
		}
	}
	mod empty {
		// Copyright 2021 Collabora, Ltd.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::io::Write;


		use super::{Matcher, MatcherIO, WalkEntry};

		pub struct EmptyMatcher;

		impl EmptyMatcher {
			pub fn new() -> Self {
				Self
			}
		}

		#[async_trait::async_trait]
		impl Matcher for EmptyMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				if file_info.file_type().await.is_file() {
					match file_info.metadata().await {
						Ok(meta) => meta.len() == 0,
						Err(err) => {
							let _ = writeln!(
								&mut matcher_io.host().stderr,
								"Error getting size for {}: {}",
								file_info.path().display(),
								err
							);
							false
						},
					}
				} else if file_info.file_type().await.is_dir() {
					match file_info.fs().read_dir(file_info.path()).await {
						Ok(mut it) => it.next().is_none(),
						Err(err) => {
							let _ = writeln!(
								&mut matcher_io.host().stderr,
								"Error getting contents of {}: {}",
								file_info.path().display(),
								err
							);
							false
						},
					}
				} else {
					false
				}
			}
		}
	}
	mod entry {
		//! Paths encountered during a walk.

		use std::{
			borrow::Cow,
			error::Error,
			ffi::OsStr,
			fmt::{self, Display, Formatter},
			io::{self, ErrorKind},
			path::{Path, PathBuf},
		};

		use omp_vfs::{FileKind, Metadata};
		use tokio::sync::OnceCell;

		use super::Follow;
		use crate::host::forward_slash_display;

		/// File types.
		#[derive(Clone, Copy, Debug, Eq, PartialEq)]
		pub enum FileType {
			Unknown,
			Fifo,
			CharDevice,
			Directory,
			BlockDevice,
			Regular,
			Symlink,
			Socket,
		}

		impl FileType {
			pub fn is_dir(self) -> bool {
				self == Self::Directory
			}

			pub fn is_file(self) -> bool {
				self == Self::Regular
			}

			pub fn is_symlink(self) -> bool {
				self == Self::Symlink
			}
		}

		impl From<omp_vfs::FileType> for FileType {
			fn from(t: omp_vfs::FileType) -> Self {
				match t.kind() {
					FileKind::Dir => Self::Directory,
					FileKind::File => Self::Regular,
					FileKind::Symlink => Self::Symlink,
					FileKind::Fifo => Self::Fifo,
					FileKind::CharDevice => Self::CharDevice,
					FileKind::BlockDevice => Self::BlockDevice,
					FileKind::Socket => Self::Socket,
					_ => Self::Unknown,
				}
			}
		}

		/// An error encountered while walking a file system.
		#[derive(Clone, Debug)]
		pub struct WalkError {
			/// The path that caused the error, if known.
			path:  Option<PathBuf>,
			/// The depth below the root path, if known.
			depth: Option<usize>,
			/// The io::Error::raw_os_error(), if known.
			raw:   Option<i32>,
			/// The io::Error::kind() of the original error.
			kind:  ErrorKind,
			/// Provider error text for errors without an OS error code.
			message: Option<String>,
		}

		impl WalkError {
			/// Get the path this error occurred on, if known.
			pub fn path(&self) -> Option<&Path> {
				self.path.as_deref()
			}

			/// Get the traversal depth when this error occurred, if known.
			pub fn depth(&self) -> Option<usize> {
				self.depth
			}

			/// Get the kind of I/O error.
			pub fn kind(&self) -> ErrorKind {
				self.kind
			}

			/// Check for ErrorKind::{NotFound,NotADirectory}.
			pub fn is_not_found(&self) -> bool {
				if matches!(self.kind, ErrorKind::NotFound | ErrorKind::NotADirectory) {
					return true;
				}

				// NotADirectory is nightly-only
				#[cfg(unix)]
				{
					if self.raw == Some(uucore::libc::ENOTDIR) {
						return true;
					}
				}

				false
			}

			/// Check for ErrorKind::FilesystemLoop.
			pub fn is_loop(&self) -> bool {
				#[cfg(unix)]
				return self.raw == Some(uucore::libc::ELOOP);

				#[cfg(not(unix))]
				return false;
			}
		}

		impl Display for WalkError {
			fn fmt(&self, f: &mut Formatter<'_>) -> Result<(), fmt::Error> {
				let ioe = io::Error::from(self);
				if let Some(path) = &self.path {
					write!(f, "{}: {}", path.display(), ioe)
				} else {
					write!(f, "{}", ioe)
				}
			}
		}

		impl Error for WalkError {}

		impl From<io::Error> for WalkError {
			fn from(e: io::Error) -> Self {
				Self::from(&e)
			}
		}

		impl From<&io::Error> for WalkError {
			fn from(e: &io::Error) -> Self {
				let raw = e.raw_os_error();
				Self {
					path: None,
					depth: None,
					raw,
					kind: e.kind(),
					message: raw.is_none().then(|| e.to_string()),
				}
			}
		}

		impl From<WalkError> for io::Error {
			fn from(e: WalkError) -> Self {
				Self::from(&e)
			}
		}

		impl From<&WalkError> for io::Error {
			fn from(e: &WalkError) -> Self {
				match (e.raw, &e.message) {
					(Some(raw), _) => Self::from_raw_os_error(raw),
					(None, Some(message)) => Self::new(e.kind, message.clone()),
					(None, None) => e.kind.into(),
				}
			}
		}

		/// A path encountered while walking a file system.
		#[derive(Debug)]
		pub struct WalkEntry {
			/// Filesystem that owns `path`; every probe of this entry goes through it.
			/// Shared by the entries of a walk.
			fs:      std::sync::Arc<omp_vfs::Fs>,
			/// Filesystem path for this entry.
			path:    PathBuf,
			/// Depth below the traversal root.
			depth:   usize,
			/// Whether to follow symlinks.
			follow:  Follow,
			/// Cached metadata.
			meta:    OnceCell<Result<Metadata, WalkError>>,
			/// The type the directory listing already reported, when it needs no stat to
			/// trust: a regular file or directory seen without following links.
			known_type: Option<FileType>,
			/// Operand-relative path used for display and path-based matching, when it
			/// differs from the real filesystem path. The shell host roots the walk at
			/// a working-directory-resolved (often absolute) path so stat/exec/delete
			/// target the correct files even though the process cwd differs from the
			/// shell cwd; this preserves the operand-prefixed path GNU find prints and
			/// matches against (e.g. `find .` -> `./a`). `None` falls back to `path()`.
			display: Option<PathBuf>,
		}

		impl WalkEntry {
			/// Create a new WalkEntry for a specific file of `fs`.
			pub fn new(
				fs: std::sync::Arc<omp_vfs::Fs>,
				path: impl Into<PathBuf>,
				depth: usize,
				follow: Follow,
			) -> Self {
				let path = path.into();
				let display = forward_slash_display(&path);
				Self { fs, path, depth, follow, meta: OnceCell::new(), known_type: None, display }
			}

			/// Record the type the directory listing reported, so `-type`,
			/// `-prune` and the like answer without a stat. Only regular files
			/// and directories seen without following links qualify: Windows
			/// listings report every reparse point as a symlink, which needs the
			/// stat to tell.
			#[must_use]
			pub fn with_listed_type(mut self, file_type: omp_xfs::FileType) -> Self {
				if !self.follow() {
					self.known_type = match file_type {
						omp_xfs::FileType::File => Some(FileType::Regular),
						omp_xfs::FileType::Dir => Some(FileType::Directory),
						omp_xfs::FileType::Symlink => None,
					};
				}
				self
			}

			/// Get the filesystem this entry lives on.
			pub fn fs(&self) -> &omp_vfs::Fs {
				&self.fs
			}

			/// Get the path to this entry.
			pub fn path(&self) -> &Path {
				self.path.as_path()
			}


			/// Path used for display (`-print`, `-ls`) and path-based matching
			/// (`-path`, `-regex`, `-printf %p/%h/%P/%H`). Falls back to [`Self::path`]
			/// when no display override was installed (explicit entries, unit tests).
			pub fn display_path(&self) -> &Path {
				self.display.as_deref().unwrap_or_else(|| self.path())
			}

			/// Install an operand-relative display path derived from the original
			/// starting-point `operand` and the `resolved_root` the walk was rooted at.
			/// The real filesystem path is left untouched. When this entry's path is
			/// not under `resolved_root` (e.g. a followed symlink escaping the root)
			/// the override is left unset and display falls back to the real path.
			pub fn set_display_root(&mut self, operand: &Path, resolved_root: &Path) {
				let display = match self.path().strip_prefix(resolved_root) {
					Ok(rel) if rel.is_empty() => operand.to_path_buf(),
					Ok(rel) => omp_vfs::join_path(operand, rel),
					Err(_) => return,
				};
				self.display = Some(forward_slash_display(&display).unwrap_or(display));
			}

			/// [`Self::set_display_root`] for an entry a walk of `resolved_root`
			/// listed at the walk-relative `rel` (`/`-separated): when the path
			/// spells `resolved_root` then `rel`, the display path is built from
			/// `rel` without taking the path apart.
			pub fn set_display_rel(&mut self, operand: &Path, resolved_root: &Path, rel: &[u8]) {
				#[cfg(unix)]
				{
					use std::os::unix::ffi::OsStrExt;
					let (path, root) = (self.path.as_os_str().as_bytes(), resolved_root.as_os_str().as_bytes());
					if let Some(rest) = path.strip_prefix(root)
						&& !omp_vfs::is_virtual_path(&self.path)
						&& !rel.is_empty()
						&& ((root.ends_with(b"/") && rest == rel)
							|| (rest.first() == Some(&b'/') && &rest[1..] == rel))
					{
						self.display = Some(omp_vfs::join_path(operand, Path::new(OsStr::from_bytes(rel))));
						return;
					}
				}
				let _ = rel;
				self.set_display_root(operand, resolved_root);
			}

			/// Get the name of this entry.
			pub fn file_name(&self) -> Cow<'_, OsStr> {
				// A URL root such as `scheme://` names itself, like `/`; URL names decode once.
				if omp_vfs::is_virtual_path(&self.path) {
					return omp_vfs::file_name(&self.path).unwrap_or(Cow::Borrowed(self.path.as_os_str()));
				}
				// The name after the last `/`, unless that is empty, `.` or `..`,
				// which the components below resolve.
				#[cfg(unix)]
				{
					use std::os::unix::ffi::OsStrExt;
					let bytes = self.path.as_os_str().as_bytes();
					if let Some(slash) = memchr::memrchr(b'/', bytes) {
						let name = &bytes[slash + 1..];
						if !matches!(name, b"" | b"." | b"..") {
							return Cow::Borrowed(OsStr::from_bytes(name));
						}
					}
				}
				// Path::file_name() only works if the last component is normal.
				Cow::Borrowed(
					self.path
						.components()
						.next_back()
						.map(|c| c.as_os_str())
						.unwrap_or_else(|| self.path.as_os_str()),
				)
			}

			/// Get the depth of this entry below the root.
			pub fn depth(&self) -> usize {
				self.depth
			}

			/// Get whether symbolic links are followed for this entry.
			pub fn follow(&self) -> bool {
				self.follow.follow_at_depth(self.depth())
			}

			/// Get the metadata on a cache miss.
			async fn get_metadata(&self) -> Result<Metadata, WalkError> {
				self
					.follow
					.metadata_at_depth(&self.fs, &self.path, self.depth)
					.await
			}

			/// Get the [Metadata] for this entry, following symbolic links if
			/// appropriate. Multiple calls to this function will cache and re-use the
			/// same [Metadata].
			pub async fn metadata(&self) -> Result<&Metadata, WalkError> {
				let result = self.meta.get_or_init(|| self.get_metadata()).await;
				result.as_ref().map_err(Clone::clone)
			}

			/// Metadata already fetched by [`Self::metadata`]; an error if it has not
			/// been fetched yet.
			pub fn fetched_metadata(&self) -> Result<&Metadata, WalkError> {
				match self.meta.get() {
					Some(result) => result.as_ref().map_err(Clone::clone),
					None => Err(WalkError::from(io::Error::other("metadata was not fetched"))),
				}
			}

			/// The metadata already fetched for this entry, without any I/O.
			pub fn cached_metadata(&self) -> Option<&Metadata> {
				self.meta.get().and_then(|result| result.as_ref().ok())
			}

			/// The file type when it is known without I/O: reported by the listing or
			/// taken from the cached metadata.
			pub fn known_file_type(&self) -> Option<FileType> {
				self.known_type.or_else(|| {
					self.meta.get().map(|result| {
						result
							.as_ref()
							.map_or(FileType::Unknown, |m| m.file_type().into())
					})
				})
			}

			/// Get the file type of this entry.
			pub async fn file_type(&self) -> FileType {
				if let Some(file_type) = self.known_type {
					return file_type;
				}
				self
					.metadata()
					.await
					.map(|m| m.file_type().into())
					.unwrap_or(FileType::Unknown)
			}

			/// Check whether this entry is a symbolic link, regardless of whether links
			/// are being followed.
			pub async fn path_is_symlink(&self) -> bool {
				if self.follow() {
					self.fs.is_symlink(&self.path).await
				} else {
					self.file_type().await.is_symlink()
				}
			}
		}
	}
	pub mod exec {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::{
			error::Error,
			ffi::OsString,
			io::Write,
			path::{Path, PathBuf},
			sync::{Mutex, PoisonError},
		};

		use super::{Matcher, MatcherIO, WalkEntry};
		use crate::{
			exec_line::ExecLine,
			host::{ShellCommand, command_line_too_long, strip_errno},
		};

		/// `{}` replacement for `-execdir`: the entry name relative to its parent.
		fn execdir_arg(path: &Path) -> PathBuf {
			match omp_vfs::file_name(path) {
				Some(name) => Path::new(".").join(name),
				None => Path::new(".").join(path),
			}
		}

		/// Working directory for running `-execdir` on `path`; `None` keeps the
		/// current directory. Provider directories are fine: builtins run there,
		/// and the shell refuses external programs with its own diagnostic.
		fn execdir_dir(path: &Path) -> Option<&Path> {
			match omp_vfs::parent_path(path) {
				// Root paths like "/" have no parent.  Run them from the root to match GNU
				// find.
				None => Some(path),
				// Paths like "foo" have a parent of "".  Avoid chdir("").
				Some(parent) if parent.is_empty() => None,
				Some(parent) => Some(parent),
			}
		}

		enum Arg {
			FileArg(Vec<OsString>),
			LiteralArg(OsString),
		}

		pub struct SingleExecMatcher {
			executable:         String,
			args:               Vec<Arg>,
			exec_in_parent_dir: bool,
		}

		impl SingleExecMatcher {
			pub fn new(
				executable: &str,
				args: &[&str],
				exec_in_parent_dir: bool,
			) -> Result<Self, Box<dyn Error>> {
				let transformed_args = args
					.iter()
					.map(|&a| {
						let parts = a.split("{}").collect::<Vec<_>>();
						if parts.len() == 1 {
							// No {} present
							Arg::LiteralArg(OsString::from(a))
						} else {
							Arg::FileArg(parts.iter().map(OsString::from).collect())
						}
					})
					.collect();

				Ok(Self { executable: executable.to_string(), args: transformed_args, exec_in_parent_dir })
			}
		}

		#[async_trait::async_trait]
		impl Matcher for SingleExecMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let path_to_file = if self.exec_in_parent_dir {
					execdir_arg(file_info.path())
				} else {
					file_info.display_path().to_path_buf()
				};

				let mut argv = Vec::with_capacity(self.args.len() + 1);
				argv.push(OsString::from(&self.executable));
				for arg in &self.args {
					argv.push(match arg {
						Arg::LiteralArg(a) => a.clone(),
						Arg::FileArg(parts) => parts.join(path_to_file.as_os_str()),
					});
				}
				// GNU runs `-exec` in find's working directory, which is the
				// shell's; `-execdir` moves to the entry's parent.
				let mut command = ShellCommand::new(argv);
				if self.exec_in_parent_dir
					&& let Some(dir) = execdir_dir(file_info.path())
				{
					command = command.current_dir(dir);
				}
				// The child writes to the shared fd directly: flush what find
				// printed so far so its output stays in order.
				let _ = matcher_io
					.deps
					.get_output()
					.lock()
					.unwrap_or_else(PoisonError::into_inner)
					.flush();
				match matcher_io.host().run_command_async(command).await {
					Ok(status) => status.success(),
					Err(e) => {
						let _ = writeln!(&mut matcher_io.host().stderr, "Failed to run {}: {}", self.executable, e);
						false
					},
				}
			}

			fn has_side_effects(&self) -> bool {
				true
			}
		}

		pub struct MultiExecMatcher {
			executable:         String,
			args:               Vec<OsString>,
			exec_in_parent_dir: bool,
			/// Command to build while matching.
			command:            Mutex<Option<ExecLine>>,
		}

		impl MultiExecMatcher {
			pub fn new(
				executable: &str,
				args: &[&str],
				exec_in_parent_dir: bool,
			) -> Result<Self, Box<dyn Error>> {
				let transformed_args = args.iter().map(OsString::from).collect();

				Ok(Self {
					executable: executable.to_string(),
					args: transformed_args,
					exec_in_parent_dir,
					command: Mutex::new(None),
				})
			}

			/// Starts a batch, sized against the system's argument limit;
			/// [`Self::run_command`] runs it through the shell.
			fn new_command(&self) -> ExecLine {
				let mut command = ExecLine::new(&self.executable);
				command.try_args(&self.args).unwrap();
				command
			}

			/// Runs `command` in `dir`: an `-execdir` batch's directory, else
			/// (`-exec ... +`) find's (the shell's) working directory. A line
			/// the system refuses as too long runs again as two halves of its
			/// files, first then second, as GNU xargs retries a line; one file
			/// too long on its own is reported as GNU find reports a command it
			/// cannot start.
			async fn run_command(&self, command: ExecLine, dir: Option<&Path>, matcher_io: &mut MatcherIO<'_>) {
				let argv = command.into_argv();
				// The program and the words before the files, then the files.
				let fixed = 1 + self.args.len();
				// The file ranges still to run, the next one last: a refused
				// range gives way to its halves.
				let mut pending = vec![fixed..argv.len()];
				while let Some(files) = pending.pop() {
					let line = argv[..fixed].iter().chain(&argv[files.clone()]).cloned().collect();
					// Only a refusal of the line as too long comes back as an
					// error, to be split; any other is the shell's diagnostic and
					// status 126.
					let mut shell_command = ShellCommand::new(line).too_long_as_error();
					if let Some(dir) = dir {
						shell_command = shell_command.current_dir(dir);
					}
					// The child writes to the shared fd directly: flush what find
					// printed so far so its output stays in order.
					let _ = matcher_io
						.deps
						.get_output()
						.lock()
						.unwrap_or_else(PoisonError::into_inner)
						.flush();
					match matcher_io.host().run_command_async(shell_command).await {
						Ok(status) => {
							if !status.success() {
								matcher_io.set_exit_code(1);
							}
						},
						Err(e) if files.len() > 1 && command_line_too_long(&e) => {
							let middle = files.start + files.len() / 2;
							pending.push(middle..files.end);
							pending.push(files.start..middle);
						},
						Err(e) if command_line_too_long(&e) => {
							let text = strip_errno(&e);
							let _ = writeln!(&mut matcher_io.host().stderr, "find: ‘{}’: {text}", self.executable);
							matcher_io.set_exit_code(1);
						},
						Err(e) => {
							let _ = writeln!(&mut matcher_io.host().stderr, "Failed to run {}: {}", self.executable, e);
							matcher_io.set_exit_code(1);
						},
					}
				}
			}
		}

		#[async_trait::async_trait]
		impl Matcher for MultiExecMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let path_to_file = if self.exec_in_parent_dir {
					execdir_arg(file_info.path())
				} else {
					file_info.display_path().to_path_buf()
				};
				// Build command, or take it out for dispatch when it is long enough.
				let full = {
					let mut slot = self.command.lock().unwrap_or_else(PoisonError::into_inner);
					let command = slot.get_or_insert_with(|| self.new_command());
					if command.try_arg(path_to_file.as_os_str()).is_err() {
						Some(std::mem::replace(command, self.new_command()))
					} else {
						None
					}
				};
				if let Some(full) = full {
					let dir = self
						.exec_in_parent_dir
						.then(|| execdir_dir(file_info.path()))
						.flatten();
					self.run_command(full, dir, matcher_io).await;

					// Reset command status.
					let fitted = {
						let mut slot = self.command.lock().unwrap_or_else(PoisonError::into_inner);
						slot.get_or_insert_with(|| self.new_command())
							.try_arg(path_to_file.as_os_str())
							.map(drop)
							.map_err(|err| err.to_string())
					};
					if let Err(e) = fitted {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Cannot fit a single argument {}: {}",
							path_to_file.display(),
							e
						);
						matcher_io.set_exit_code(1);
					}
				}
				true
			}

			async fn finished_dir(&self, dir: &Path, matcher_io: &mut MatcherIO) {
				// Dispatch command for -execdir.
				if self.exec_in_parent_dir {
					let taken = self
						.command
						.lock()
						.unwrap_or_else(PoisonError::into_inner)
						.take();
					if let Some(command) = taken {
						self.run_command(command, Some(dir), matcher_io).await;
					}
				}
			}

			async fn finished(&self, matcher_io: &mut MatcherIO) {
				// Dispatch command for -exec.
				if !self.exec_in_parent_dir {
					let taken = self
						.command
						.lock()
						.unwrap_or_else(PoisonError::into_inner)
						.take();
					if let Some(command) = taken {
						self.run_command(command, None, matcher_io).await;
					}
				}
			}

			fn has_side_effects(&self) -> bool {
				true
			}
		}
	}
	pub mod fs {
		// This file is part of the uutils findutils package.
		//
		// For the full copyright and license information, please view the LICENSE
		// file that was distributed with this source code.
		#[cfg(unix)]
		use std::sync::PoisonError;
		use std::{io, io::Write, path::Path, sync::Mutex};

		use omp_vfs::Metadata;

		use super::{Matcher, MatcherIO, WalkEntry};

		/// The latest native mapping from dev_id to fs_type, used for saving mount
		/// info reads.
		#[derive(Default)]
		#[cfg_attr(not(unix), allow(dead_code))]
		pub struct Cache(Mutex<Option<(String, String)>>);

		/// Get the filesystem type name of `path`, whose metadata (per the caller's
		/// symlink policy) is `meta`.
		///
		/// Native Unix paths resolve the device ID against the host mount table,
		/// caching the latest device (GNU find semantics; an unlisted device yields
		/// an empty string). Other paths report the filesystem's `stat_fs` type name.
		///
		/// # Errors
		/// Returns an error if the mount table or provider filesystem information
		/// could not be read, or `Unsupported` when the provider has no type name.
		pub async fn file_system_type(
			fs: &omp_vfs::Fs,
			path: &Path,
			meta: &Metadata,
			cache: &Cache,
		) -> io::Result<String> {
			#[cfg(unix)]
			if fs.is_native_local(path) {
				return native_file_system_type(meta, cache);
			}
			#[cfg(not(unix))]
			let _ = (meta, cache);
			fs.stat_fs(path)
				.await?
				.fs_type_name
				.ok_or_else(|| omp_vfs::unsupported("filesystem type name"))
		}

		#[cfg(unix)]
		fn native_file_system_type(meta: &Metadata, cache: &Cache) -> io::Result<String> {
			let dev_id = meta
				.dev()
				.ok_or_else(|| omp_vfs::unsupported("device id"))?
				.to_string();

			if let Some((cached_dev, fs_type)) = cache
				.0
				.lock()
				.unwrap_or_else(PoisonError::into_inner)
				.as_ref()
				&& *cached_dev == dev_id
			{
				return Ok(fs_type.clone());
			}

			// `read_fs_list` reports failures through uucore's error type; the mount
			// table is either readable or it is not, so flatten it to an io error.
			let fs_list = uucore::fsext::read_fs_list().map_err(|err| io::Error::other(err.to_string()))?;
			let result = fs_list
				.into_iter()
				.find(|fs| fs.dev_id == dev_id)
				.map_or_default(|fs| fs.fs_type);

			// cache the latest query if not a match before
			*cache.0.lock().unwrap_or_else(PoisonError::into_inner) = Some((dev_id, result.clone()));

			Ok(result)
		}

		/// This matcher handles the -fstype argument.
		/// It matches the filesystem type of the file.
		pub struct FileSystemMatcher {
			fs_text: String,
			cache:   Cache,
		}

		impl FileSystemMatcher {
			pub fn new(fs_text: String) -> Self {
				Self { fs_text, cache: Cache::default() }
			}

			async fn file_system_type(&self, file_info: &WalkEntry) -> io::Result<String> {
				let fs = file_info.fs();
				let path = file_info.path();
				// use symlink metadata (lstat) instead of stat so a (broken) symlink
				// reports its own filesystem; this is aligned with GNU find.
				if file_info.follow() {
					file_system_type(fs, path, &fs.symlink_metadata(path).await?, &self.cache).await
				} else {
					file_system_type(fs, path, file_info.metadata().await?, &self.cache).await
				}
			}
		}

		#[async_trait::async_trait]
		impl Matcher for FileSystemMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				match self.file_system_type(file_info).await {
					Ok(result) => result == self.fs_text,
					Err(_) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting filesystem type for {}",
							file_info.path().display()
						);

						false
					},
				}
			}
		}
	}
	mod glob {
		// Copyright 2022 Tavian Barnes
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use onig::{Regex, RegexOptions, Syntax};

		/// Parse a string as a POSIX Basic Regular Expression.
		fn parse_bre(expr: &str, options: RegexOptions) -> Result<Regex, onig::Error> {
			let bre = Syntax::posix_basic();
			Regex::with_options(expr, bre.options() | options, bre)
		}

		/// Push a literal character onto a regex, escaping it if necessary.
		fn regex_push_literal(regex: &mut String, ch: char) {
			// https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap09.html#tag_09_03_03
			if matches!(ch, '.' | '[' | '\\' | '*' | '^' | '$') {
				regex.push('\\');
			}
			regex.push(ch);
		}

		/// Extracts a bracket expression from a glob.
		fn extract_bracket_expr(pattern: &str) -> Option<(String, &str)> {
			// https://pubs.opengroup.org/onlinepubs/9699919799/utilities/V3_chap02.html#tag_18_13_01
			//
			//     If an open bracket introduces a bracket expression as in XBD RE Bracket
			// Expression,     except that the <exclamation-mark> character ( '!' ) shall
			// replace the <circumflex>     character ( '^' ) in its role in a non-matching
			// list in the regular expression notation,     it shall introduce a pattern
			// bracket expression. A bracket expression starting with an     unquoted
			// <circumflex> character produces unspecified results. Otherwise, '[' shall
			// match     the character itself.
			//
			// To check for valid bracket expressions, we scan for the closing bracket and
			// attempt to parse that segment as a regex.  If that fails, we treat the '['
			// literally.

			let mut expr = "[".to_string();

			let mut chars = pattern.chars();
			let mut next = chars.next();

			// https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap09.html#tag_09_03_05
			//
			//     3. A non-matching list expression begins with a <circumflex> ( '^' ) ...
			//
			// (but in a glob, '!' is used instead of '^')
			if next == Some('!') {
				expr.push('^');
				next = chars.next();
			}

			// https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap09.html#tag_09_03_05
			//
			//     1. ... The <right-square-bracket> ( ']' ) shall lose its special meaning
			//        and represent itself in a bracket expression if it occurs first in the
			//        list (after an initial <circumflex> ( '^' ), if any).
			if next == Some(']') {
				expr.push(']');
				next = chars.next();
			}

			while let Some(ch) = next {
				expr.push(ch);

				match ch {
					'[' => {
						// https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap09.html#tag_09_03_05
						//
						//     4. A collating symbol is a collating element enclosed within
						//        bracket-period ( "[." and ".]" ) delimiters. ...
						//
						//     5. An equivalence class expression shall ... be expressed by enclosing
						//        any one of the collating elements in the equivalence class within
						//        bracket- equal ( "[=" and "=]" ) delimiters.
						//
						//     6. ...  A character class expression is expressed as a character class
						//        name enclosed within bracket- <colon> ( "[:" and ":]" ) delimiters.
						next = chars.next();
						if let Some(delim) = next {
							expr.push(delim);

							if matches!(delim, '.' | '=' | ':') {
								let rest = chars.as_str();
								let end = rest.find([delim, ']'])? + 2;
								expr.push_str(&rest[..end]);
								chars = rest[end..].chars();
							}
						}
					},
					']' => {
						// https://pubs.opengroup.org/onlinepubs/9699919799/basedefs/V1_chap09.html#tag_09_03_05
						//
						//     1. ... The <right-square-bracket> ( ']' ) shall ... terminate the bracket
						//        expression, unless it appears in a collating symbol (such as "[.].]" )
						//        or is the ending <right-square-bracket> for a collating symbol,
						//        equivalence class, or character class.
						break;
					},
					_ => {},
				}

				next = chars.next();
			}

			if parse_bre(&expr, RegexOptions::REGEX_OPTION_NONE).is_ok() {
				Some((expr, chars.as_str()))
			} else {
				None
			}
		}

		/// Converts a POSIX glob into a POSIX Basic Regular Expression
		fn glob_to_regex(pattern: &str) -> Option<String> {
			let mut regex = String::new();

			let mut chars = pattern.chars();
			while let Some(ch) = chars.next() {
				// https://pubs.opengroup.org/onlinepubs/9699919799/utilities/V3_chap02.html#tag_18_13
				match ch {
					'?' => regex.push('.'),
					'*' => regex.push_str(".*"),
					'\\' => {
						let ch = chars.next()?;
						regex_push_literal(&mut regex, ch);
					},
					'[' if let Some((expr, rest)) = extract_bracket_expr(chars.as_str()) => {
						regex.push_str(&expr);
						chars = rest.chars();
					},
					_ => regex_push_literal(&mut regex, ch),
				}
			}

			Some(regex)
		}

		/// An fnmatch()-style glob matcher.
		pub struct Pattern {
			regex: Option<Regex>,
			/// For a case-sensitive glob of only literal characters and `*`:
			/// its `*`-separated pieces, matched without the regex.
			pieces: Option<Vec<String>>,
		}

		/// Whether `string` is the `*`-separated `pieces` joined with any
		/// text in place of each `*`.
		fn matches_pieces(pieces: &[String], string: &str) -> bool {
			let (first, rest) = pieces.split_first().expect("a split yields a piece");
			let string = string.as_bytes();
			if string.len() < first.len() || !same_bytes(&string[..first.len()], first.as_bytes()) {
				return false;
			}
			let mut tail = &string[first.len()..];
			let Some((last, middle)) = rest.split_last() else {
				return tail.is_empty();
			};
			for piece in middle {
				match memchr::memmem::find(tail, piece.as_bytes()) {
					Some(at) => tail = &tail[at + piece.len()..],
					None => return false,
				}
			}
			tail.len() >= last.len() && same_bytes(&tail[tail.len() - last.len()..], last.as_bytes())
		}

		/// `a == b` for equally long short slices, compared inline: names and
		/// glob pieces are a few bytes, where a `memcmp` call costs more than
		/// the comparison.
		fn same_bytes(a: &[u8], b: &[u8]) -> bool {
			a.iter().zip(b).all(|(x, y)| x == y)
		}

		impl Pattern {
			/// Parse an fnmatch()-style glob.
			pub fn new(pattern: &str, caseless: bool) -> Self {
				let options = if caseless {
					RegexOptions::REGEX_OPTION_IGNORECASE
				} else {
					RegexOptions::REGEX_OPTION_NONE
				};

				// As long as glob_to_regex() is correct, this should never fail
				let regex = glob_to_regex(pattern).map(|r| parse_bre(&r, options).unwrap());
				let pieces = (!caseless && !pattern.contains(['?', '[', '\\']))
					.then(|| pattern.split('*').map(str::to_owned).collect());
				Self { regex, pieces }
			}

			/// Test if this pattern matches a string.
			pub fn matches(&self, string: &str) -> bool {
				// The regex's `.` stops at a newline, so such names take the regex.
				if let Some(pieces) = &self.pieces
					&& !string.contains('\n')
				{
					return matches_pieces(pieces, string);
				}
				self.regex.as_ref().is_some_and(|r| r.is_match(string))
			}
		}

		#[cfg(test)]
		mod tests {
			use super::Pattern;

			/// Literal-and-`*` globs match exactly as their regex does.
			#[test]
			fn piece_matching_agrees_with_the_regex() {
				let globs = ["*.txt", "a*", "*", "**", "a*b*c", "*ab*ab", "x.y", "", "*.", "a+(b)|{c}$^"];
				let names =
					["a.txt", ".txt", "txt", "a.txt.bak", "abc", "aXbYc", "acb", "abab", "ab", "x.y", "xzy", "", "a+(b)|{c}$^", "a\nb.txt"];
				for glob in globs {
					let pattern = Pattern::new(glob, false);
					assert!(pattern.pieces.is_some(), "{glob:?} takes the piece path");
					let regex = pattern.regex.as_ref().unwrap();
					for name in names {
						assert_eq!(pattern.matches(name), regex.is_match(name), "{glob:?} vs {name:?}");
					}
				}
			}
		}
	}
	mod group {
		// This file is part of the uutils findutils package.
		//
		// For the full copyright and license information, please view the LICENSE
		// file that was distributed with this source code.

		#[cfg(unix)]
		use nix::unistd::Group;
		use omp_vfs::Metadata;

		use super::{ComparableValue, Matcher, MatcherIO, WalkEntry};

		pub struct GroupMatcher {
			gid: ComparableValue,
		}

		impl GroupMatcher {
			#[cfg(unix)]
			pub fn from_group_name(group: &str) -> Option<Self> {
				// get gid from group name
				let group = Group::from_name(group).ok()??;
				let gid = group.gid.as_raw();
				Some(Self::from_gid(gid))
			}

			pub fn from_gid(gid: u32) -> Self {
				Self::from_comparable(ComparableValue::EqualTo(gid as u64))
			}

			pub fn from_comparable(gid: ComparableValue) -> Self {
				Self { gid }
			}

			#[cfg(windows)]
			pub fn from_group_name(_group: &str) -> Option<Self> {
				None
			}

			fn check(&self, metadata: Option<&Metadata>) -> bool {
				metadata
					.and_then(|metadata| metadata.gid())
					.is_some_and(|gid| self.gid.matches(gid.into()))
			}
		}

		#[async_trait::async_trait]
		impl Matcher for GroupMatcher {
			/// Files whose filesystem reports no owning group never match.
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				self.check(file_info.metadata().await.ok())
			}

			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				file_info
					.cached_metadata()
					.map(|metadata| self.check(Some(metadata)))
			}
		}

		pub struct NoGroupMatcher {}

		#[async_trait::async_trait]
		impl Matcher for NoGroupMatcher {
			#[cfg(unix)]
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				use nix::unistd::Gid;

				if file_info.fs().is_symlink(file_info.path()).await {
					return false;
				}

				// No readable metadata or no owning group: no group corresponds.
				let Some(gid) = file_info.metadata().await.ok().and_then(|metadata| metadata.gid()) else {
					return true;
				};

				let Ok(gid) = Group::from_gid(Gid::from_raw(gid)) else {
					return true;
				};

				let Some(_group) = gid else {
					return true;
				};

				false
			}

			#[cfg(windows)]
			async fn matches(&self, _file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				false
			}
		}
	}
	mod lname {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::{io::Write, path::PathBuf};


		use super::{Matcher, MatcherIO, WalkEntry, glob::Pattern};

		async fn read_link_target(
			file_info: &WalkEntry,
			matcher_io: &mut MatcherIO<'_>,
		) -> Option<PathBuf> {
			match file_info.fs().read_link(file_info.path()).await {
				Ok(target) => Some(target),
				Err(err) => {
					// If it's not a symlink, then it's not an error that should be
					// shown.
					if err.kind() != std::io::ErrorKind::InvalidInput {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error reading target of {}: {}",
							file_info.path().display(),
							err
						);
					}

					None
				},
			}
		}

		/// This matcher makes a comparison of the link target against a shell wildcard
		/// pattern. See `glob::Pattern` for details on the exact syntax.
		pub struct LinkNameMatcher {
			pattern: Pattern,
		}

		impl LinkNameMatcher {
			pub fn new(pattern_string: &str, caseless: bool) -> Self {
				let pattern = Pattern::new(pattern_string, caseless);
				Self { pattern }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for LinkNameMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				if let Some(target) = read_link_target(file_info, matcher_io).await {
					self.pattern.matches(&target.to_string_lossy())
				} else {
					false
				}
			}
		}
	}
	mod logical_matchers {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		//! This modules contains the matchers used for combining other matchers and
		//! performing boolean logic on them (and a couple of trivial always-true and
		//! always-false matchers). The design is strongly tied to the precedence rules
		//! when parsing command-line options (e.g. "-foo -o -bar -baz" is equivalent
		//! to "-foo -o ( -bar -baz )", not "( -foo -o -bar ) -baz").
		use std::{error::Error, path::Path};

		use super::{Matcher, MatcherIO, WalkEntry};

		/// This matcher contains a collection of other matchers. A file only matches
		/// if it matches ALL the contained sub-matchers. For sub-matchers that have
		/// side effects, the side effects occur in the same order as the sub-matchers
		/// were pushed into the collection.
		pub struct AndMatcher {
			submatchers: Vec<Box<dyn Matcher>>,
		}

		impl AndMatcher {
			pub fn new(submatchers: Vec<Box<dyn Matcher>>) -> Self {
				Self { submatchers }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for AndMatcher {
			/// Returns true if all sub-matchers return true. Short-circuiting does take
			/// place. If the nth sub-matcher returns false, then we immediately return
			/// and don't make any further calls.
			fn eval_pure(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> Option<bool> {
				for matcher in &self.submatchers {
					if !matcher.eval_pure(dir_entry, matcher_io)? {
						return Some(false);
					}
					if matcher_io.should_quit() {
						break;
					}
				}

				Some(true)
			}

			async fn matches(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				for matcher in &self.submatchers {
					if !matcher.eval(dir_entry, matcher_io).await {
						return false;
					}
					if matcher_io.should_quit() {
						break;
					}
				}

				true
			}

			fn has_side_effects(&self) -> bool {
				self
					.submatchers
					.iter()
					.any(super::Matcher::has_side_effects)
			}

			async fn finished_dir(&self, dir: &Path, matcher_io: &mut MatcherIO) {
				for m in &self.submatchers {
					m.finished_dir(dir, matcher_io).await;
				}
			}

			async fn finished(&self, matcher_io: &mut MatcherIO) {
				for m in &self.submatchers {
					m.finished(matcher_io).await;
				}
			}
		}

		pub struct AndMatcherBuilder {
			submatchers: Vec<Box<dyn Matcher>>,
		}

		impl AndMatcherBuilder {
			pub fn new() -> Self {
				Self { submatchers: Vec::new() }
			}

			pub fn new_and_condition(&mut self, matcher: impl Matcher) {
				self.submatchers.push(matcher.into_box());
			}

			/// Builds a Matcher: consuming the builder in the process.
			pub fn build(mut self) -> Box<dyn Matcher> {
				// special case. If there's only one submatcher, just return that directly
				if self.submatchers.len() == 1 {
					// safe to unwrap: we've just checked the size
					return self.submatchers.pop().unwrap();
				}
				AndMatcher::new(self.submatchers).into_box()
			}
		}

		/// This matcher contains a collection of other matchers. A file matches
		/// if it matches any of the contained sub-matchers. For sub-matchers that have
		/// side effects, the side effects occur in the same order as the sub-matchers
		/// were pushed into the collection.
		pub struct OrMatcher {
			submatchers: Vec<Box<dyn Matcher>>,
		}

		impl OrMatcher {
			pub fn new(submatchers: Vec<Box<dyn Matcher>>) -> Self {
				Self { submatchers }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for OrMatcher {
			/// Returns true if any sub-matcher returns true. Short-circuiting does take
			/// place. If the nth sub-matcher returns true, then we immediately return
			/// and don't make any further calls.
			fn eval_pure(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> Option<bool> {
				for matcher in &self.submatchers {
					if matcher.eval_pure(dir_entry, matcher_io)? {
						return Some(true);
					}
					if matcher_io.should_quit() {
						break;
					}
				}

				Some(false)
			}

			async fn matches(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				for matcher in &self.submatchers {
					if matcher.eval(dir_entry, matcher_io).await {
						return true;
					}
					if matcher_io.should_quit() {
						break;
					}
				}

				false
			}

			fn has_side_effects(&self) -> bool {
				self
					.submatchers
					.iter()
					.any(super::Matcher::has_side_effects)
			}

			async fn finished_dir(&self, dir: &Path, matcher_io: &mut MatcherIO) {
				for m in &self.submatchers {
					m.finished_dir(dir, matcher_io).await;
				}
			}

			async fn finished(&self, matcher_io: &mut MatcherIO) {
				for m in &self.submatchers {
					m.finished(matcher_io).await;
				}
			}
		}

		pub struct OrMatcherBuilder {
			submatchers: Vec<AndMatcherBuilder>,
		}

		impl OrMatcherBuilder {
			pub fn new_and_condition(&mut self, matcher: impl Matcher) {
				// safe to unwrap. submatchers always has at least one member
				self
					.submatchers
					.last_mut()
					.unwrap()
					.new_and_condition(matcher);
			}

			pub fn new_or_condition(&mut self, arg: &str) -> Result<(), Box<dyn Error>> {
				if self.submatchers.last().unwrap().submatchers.is_empty() {
					return Err(From::from(format!(
						"invalid expression; you have used a binary operator '{arg}' with nothing before it."
					)));
				}
				self.submatchers.push(AndMatcherBuilder::new());
				Ok(())
			}

			pub fn new() -> Self {
				let mut o = Self { submatchers: Vec::new() };
				o.submatchers.push(AndMatcherBuilder::new());
				o
			}

			/// Builds a Matcher: consuming the builder in the process.
			pub fn build(mut self) -> Box<dyn Matcher> {
				// Special case: if there's only one submatcher, just return that directly
				if self.submatchers.len() == 1 {
					// safe to unwrap: we've just checked the size
					return self.submatchers.pop().unwrap().build();
				}
				let mut submatchers = vec![];
				for x in self.submatchers {
					submatchers.push(x.build());
				}
				OrMatcher::new(submatchers).into_box()
			}
		}

		/// This matcher contains a collection of other matchers. In contrast to
		/// `OrMatcher` and `AndMatcher`, all the submatcher objects are called
		/// regardless of the results of previous submatchers. This is primarily used
		/// for submatchers with side-effects. For such sub-matchers the side effects
		/// occur in the same order as the sub-matchers were pushed into the collection.
		pub struct ListMatcher {
			submatchers: Vec<Box<dyn Matcher>>,
		}

		impl ListMatcher {
			pub fn new(submatchers: Vec<Box<dyn Matcher>>) -> Self {
				Self { submatchers }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for ListMatcher {
			/// Calls matches on all submatcher objects, with no short-circuiting.
			/// Returns the result of the call to the final submatcher
			async fn matches(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let mut rc = false;
				for matcher in &self.submatchers {
					rc = matcher.eval(dir_entry, matcher_io).await;
					if matcher_io.should_quit() {
						break;
					}
				}
				rc
			}

			fn has_side_effects(&self) -> bool {
				self
					.submatchers
					.iter()
					.any(super::Matcher::has_side_effects)
			}

			async fn finished_dir(&self, dir: &Path, matcher_io: &mut MatcherIO) {
				for m in &self.submatchers {
					m.finished_dir(dir, matcher_io).await;
				}
			}

			async fn finished(&self, matcher_io: &mut MatcherIO) {
				for m in &self.submatchers {
					m.finished(matcher_io).await;
				}
			}
		}

		pub struct ListMatcherBuilder {
			submatchers: Vec<OrMatcherBuilder>,
		}

		impl ListMatcherBuilder {
			pub fn new_and_condition(&mut self, matcher: impl Matcher) {
				// safe to unwrap. submatchers always has at least one member
				self
					.submatchers
					.last_mut()
					.unwrap()
					.new_and_condition(matcher);
			}

			pub fn new_or_condition(&mut self, arg: &str) -> Result<(), Box<dyn Error>> {
				self.submatchers.last_mut().unwrap().new_or_condition(arg)
			}

			pub fn check_new_and_condition(&mut self) -> Result<(), Box<dyn Error>> {
				{
					let child_or_matcher = &self.submatchers.last().unwrap();
					let grandchild_and_matcher = &child_or_matcher.submatchers.last().unwrap();

					if grandchild_and_matcher.submatchers.is_empty() {
						return Err(From::from(
							"invalid expression; you have used a binary operator '-a' with nothing before it.",
						));
					}
				}
				Ok(())
			}

			pub fn new_list_condition(&mut self) -> Result<(), Box<dyn Error>> {
				{
					let child_or_matcher = &self.submatchers.last().unwrap();
					let grandchild_and_matcher = &child_or_matcher.submatchers.last().unwrap();

					if grandchild_and_matcher.submatchers.is_empty() {
						return Err(From::from(
							"invalid expression; you have used a binary operator ',' with nothing before it.",
						));
					}
				}
				self.submatchers.push(OrMatcherBuilder::new());
				Ok(())
			}

			pub fn new() -> Self {
				let mut o = Self { submatchers: Vec::new() };
				o.submatchers.push(OrMatcherBuilder::new());
				o
			}

			/// Builds a Matcher: consuming the builder in the process.
			pub fn build(mut self) -> Box<dyn Matcher> {
				// Special case: if there's only one submatcher, just return that directly
				if self.submatchers.len() == 1 {
					// safe to unwrap: we've just checked the size
					return self.submatchers.pop().unwrap().build();
				}
				let mut submatchers = vec![];
				for x in self.submatchers {
					submatchers.push(x.build());
				}
				Box::new(ListMatcher::new(submatchers))
			}
		}

		/// A simple matcher that always matches.
		pub struct TrueMatcher;

		#[async_trait::async_trait]
		impl Matcher for TrueMatcher {
			fn eval_pure(&self, _dir_entry: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				Some(true)
			}

			async fn matches(&self, _dir_entry: &WalkEntry, _: &mut MatcherIO) -> bool {
				true
			}
		}

		/// A simple matcher that never matches.
		pub struct FalseMatcher;

		#[async_trait::async_trait]
		impl Matcher for FalseMatcher {
			fn eval_pure(&self, _dir_entry: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				Some(false)
			}

			async fn matches(&self, _dir_entry: &WalkEntry, _: &mut MatcherIO) -> bool {
				false
			}
		}

		/// Matcher that wraps another matcher and inverts matching criteria.
		pub struct NotMatcher {
			submatcher: Box<dyn Matcher>,
		}

		impl NotMatcher {
			pub fn new(submatcher: impl Matcher) -> Self {
				Self { submatcher: submatcher.into_box() }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for NotMatcher {
			fn eval_pure(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> Option<bool> {
				self.submatcher.eval_pure(dir_entry, matcher_io).map(|matched| !matched)
			}

			async fn matches(&self, dir_entry: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				!self.submatcher.eval(dir_entry, matcher_io).await
			}

			fn has_side_effects(&self) -> bool {
				self.submatcher.has_side_effects()
			}

			async fn finished_dir(&self, dir: &Path, matcher_io: &mut MatcherIO) {
				self.submatcher.finished_dir(dir, matcher_io).await;
			}

			async fn finished(&self, matcher_io: &mut MatcherIO) {
				self.submatcher.finished(matcher_io).await;
			}
		}
	}
	mod ls {
		// This file is part of the uutils findutils package.
		//
		// For the full copyright and license information, please view the LICENSE
		// file that was distributed with this source code.

		use std::io::Write;

		use jiff::tz::TimeZone;
		use omp_vfs::{File, Metadata};

		use super::{Matcher, MatcherIO, WalkEntry, format_time_in_zone, write_output};

		/// Formats mode bits as `-ls` does: directory/regular/other type marker
		/// followed by the nine rwx permission bits.
		fn format_permissions(mode: u32) -> String {
			const S_IFMT: u32 = 0o170_000;
			const S_IFDIR: u32 = 0o040_000;
			const S_IFREG: u32 = 0o100_000;
			const PERMISSION_BITS: [(u32, char); 9] = [
				(0o400, 'r'),
				(0o200, 'w'),
				(0o100, 'x'),
				(0o040, 'r'),
				(0o020, 'w'),
				(0o010, 'x'),
				(0o004, 'r'),
				(0o002, 'w'),
				(0o001, 'x'),
			];

			let mut text = String::with_capacity(10);
			text.push(match mode & S_IFMT {
				S_IFDIR => 'd',
				S_IFREG => '-',
				_ => '?',
			});
			for (mask, ch) in PERMISSION_BITS {
				text.push(if mode & mask != 0 { ch } else { '-' });
			}
			text
		}

		#[cfg(windows)]
		fn format_attributes(file_attributes: u32) -> String {
			let mut attributes = Vec::new();

			// https://learn.microsoft.com/en-us/windows/win32/fileio/file-attribute-constants
			if file_attributes & 0x0001 != 0 {
				attributes.push("read-only");
			}
			if file_attributes & 0x0002 != 0 {
				attributes.push("hidden");
			}
			if file_attributes & 0x0004 != 0 {
				attributes.push("system");
			}
			if file_attributes & 0x0020 != 0 {
				attributes.push("archive");
			}
			if file_attributes & 0x0040 != 0 {
				attributes.push("compressed");
			}
			if file_attributes & 0x0080 != 0 {
				attributes.push("offline");
			}

			attributes.join(", ")
		}

		fn permission_text(metadata: &Metadata) -> String {
			#[cfg(windows)]
			if let Some(attributes) = metadata.file_attributes() {
				return format_attributes(attributes);
			}
			format_permissions(metadata.mode())
		}

		/// Unknown numeric fields print as `?`, never as a fabricated value.
		fn known<T: ToString>(value: Option<T>) -> String {
			value.map_or_else(|| "?".to_string(), |value| value.to_string())
		}

		#[cfg(unix)]
		fn user_name(uid: u32) -> String {
			use nix::unistd::{Uid, User};
			User::from_uid(Uid::from_raw(uid))
				.ok()
				.flatten()
				.map_or_else(|| uid.to_string(), |user| user.name)
		}

		#[cfg(not(unix))]
		fn user_name(uid: u32) -> String {
			uid.to_string()
		}

		#[cfg(unix)]
		fn group_name(gid: u32) -> String {
			use nix::unistd::{Gid, Group};
			Group::from_gid(Gid::from_raw(gid))
				.ok()
				.flatten()
				.map_or_else(|| gid.to_string(), |group| group.name)
		}

		#[cfg(not(unix))]
		fn group_name(gid: u32) -> String {
			gid.to_string()
		}

		pub struct Ls {
			output_file: Option<File>,
			time_zone: TimeZone,
		}

		impl Ls {
			pub fn new(output_file: Option<File>, time_zone: TimeZone) -> Self {
				Self { output_file, time_zone }
			}

			async fn print(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO<'_>) {
				let print_error_message = self.output_file.is_some();
				let metadata = match file_info.metadata().await {
					Ok(metadata) => metadata,
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting metadata for {}: {}",
							file_info.path().display(),
							e
						);
						matcher_io.set_exit_code(1);
						return;
					},
				};

				let size = metadata.len();
				let number_of_blocks = {
					let number_of_blocks = size / 1024;
					let remainder = number_of_blocks % 4;

					if remainder == 0 {
						if number_of_blocks == 0 {
							4
						} else {
							number_of_blocks
						}
					} else {
						number_of_blocks + (4 - (remainder))
					}
				};
				let last_modified = metadata.modified().ok()
					.and_then(|time| format_time_in_zone(time, &self.time_zone, "%b %e %H:%M").ok())
					.unwrap_or_else(|| "?".to_string());
				let path = file_info.display_path().to_string_lossy();

				let line = format!(
					" {:<4} {:>6} {:<10} {:>3} {:<8} {:<8} {:>8} {} {}\n",
					known(metadata.ino()),
					number_of_blocks,
					permission_text(metadata),
					known(metadata.nlink()),
					metadata.uid().map_or_else(|| "?".to_string(), user_name),
					metadata.gid().map_or_else(|| "?".to_string(), group_name),
					size,
					last_modified,
					path,
				);
				match write_output(matcher_io.deps, self.output_file.as_ref(), line.as_bytes(), false).await {
					Ok(()) => {},
					Err(e) => {
						if print_error_message {
							let _ = writeln!(
								&mut matcher_io.host().stderr,
								"Error writing {:?} for {}",
								file_info.display_path().to_string_lossy(),
								e
							);
							matcher_io.set_exit_code(1);
						}
					},
				}
			}
		}

		#[async_trait::async_trait]
		impl Matcher for Ls {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				self.print(file_info, matcher_io).await;
				true
			}

			fn has_side_effects(&self) -> bool {
				true
			}
		}
	}
	mod name {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use super::{Matcher, MatcherIO, WalkEntry, glob::Pattern};

		/// This matcher makes a comparison of the name against a shell wildcard
		/// pattern. See `glob::Pattern` for details on the exact syntax.
		pub struct NameMatcher {
			pattern: Pattern,
		}

		impl NameMatcher {
			pub fn new(pattern_string: &str, caseless: bool) -> Self {
				let pattern = Pattern::new(pattern_string, caseless);
				Self { pattern }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for NameMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				Some(self.check(file_info))
			}

			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				self.check(file_info)
			}
		}

		impl NameMatcher {
			fn check(&self, file_info: &WalkEntry) -> bool {
				let file_name = file_info.file_name();
				let name =
					file_name.to_str().map_or_else(|| file_name.to_string_lossy(), std::borrow::Cow::Borrowed);

				#[cfg(unix)]
				if name.len() > 1 && name.chars().all(|x| x == '/') {
					self.pattern.matches("/")
				} else {
					self.pattern.matches(&name)
				}

				#[cfg(windows)]
				self.pattern.matches(&name)
			}
		}
	}
	mod path {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use super::{Matcher, MatcherIO, WalkEntry, glob::Pattern};

		/// This matcher makes a comparison of the path against a shell wildcard
		/// pattern. See `glob::Pattern` for details on the exact syntax.
		pub struct PathMatcher {
			pattern: Pattern,
		}

		impl PathMatcher {
			pub fn new(pattern_string: &str, caseless: bool) -> Self {
				let pattern = Pattern::new(pattern_string, caseless);
				Self { pattern }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for PathMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				Some(self.check(file_info))
			}

			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				self.check(file_info)
			}
		}

		impl PathMatcher {
			fn check(&self, file_info: &WalkEntry) -> bool {
				let path = file_info.display_path().to_string_lossy();
				self.pattern.matches(&path)
			}
		}
	}
	mod perm {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		//! find's permission matching uses a very unix-centric approach, that would
		//! be tricky to both implement and use on a windows platform. So we don't
		//! even try.

		use std::{error::Error, io::Write};

		#[cfg(unix)]
		use uucore::mode::{parse_numeric, parse_symbolic};

		use super::{Matcher, MatcherIO, WalkEntry};

		#[derive(Clone, Copy, Debug, Eq, PartialEq)]
		#[cfg(unix)]
		pub enum ComparisonType {
			/// mode bits have to match exactly
			Exact,
			/// all specified mode bits must be set. Others can be as well
			AtLeast,
			/// at least one of the specified bits must be set (or if no bits are
			/// specified then any mode will match)
			AnyOf,
		}

		#[cfg(unix)]
		impl ComparisonType {
			fn mode_bits_match(self, pattern: u32, value: u32) -> bool {
				match self {
					Self::Exact => (0o7777 & value) == pattern,
					Self::AtLeast => (value & pattern) == pattern,
					Self::AnyOf => pattern == 0 || (value & pattern) > 0,
				}
			}
		}

		#[cfg(unix)]
		mod parsing {
			use super::{ComparisonType, Error, parse_numeric, parse_symbolic};

			pub fn split_comparison_type(pattern: &str) -> (ComparisonType, &str) {
				let mut chars = pattern.chars();

				match chars.next() {
					Some('-') => (ComparisonType::AtLeast, chars.as_str()),
					// GNU spells "any of these bits" as /mode; BSD find spells
					// it +mode. Accept both.
					Some('/') | Some('+') => (ComparisonType::AnyOf, chars.as_str()),
					_ => (ComparisonType::Exact, pattern),
				}
			}

			pub fn parse_mode(pattern: &str, for_dir: bool) -> Result<u32, Box<dyn Error>> {
				let mode = if pattern.contains(|c: char| c.is_ascii_digit()) {
					parse_numeric(0, pattern, for_dir)?
				} else {
					let mut mode = 0;
					for chunk in pattern.split(',') {
						mode = parse_symbolic(mode, chunk, 0, for_dir)?;
					}
					mode
				};
				Ok(mode)
			}
		}

		#[cfg(unix)]
		#[derive(Debug)]
		pub struct PermMatcher {
			comparison_type: ComparisonType,
			file_pattern:    u32,
			dir_pattern:     u32,
		}

		#[cfg(not(unix))]
		pub struct PermMatcher {}

		impl PermMatcher {
			#[cfg(unix)]
			fn check(&self, metadata: &omp_vfs::Metadata) -> bool {
				let pattern = if metadata.is_dir() {
					self.dir_pattern
				} else {
					self.file_pattern
				};
				self
					.comparison_type
					.mode_bits_match(pattern, metadata.permissions().mode())
			}

			#[cfg(unix)]
			pub fn new(pattern: &str) -> Result<Self, Box<dyn Error>> {
				let (comparison_type, pattern) = parsing::split_comparison_type(pattern);
				let file_pattern = parsing::parse_mode(pattern, false)?;
				let dir_pattern = parsing::parse_mode(pattern, true)?;
				Ok(Self { comparison_type, file_pattern, dir_pattern })
			}

			#[cfg(not(unix))]
			pub fn new(_dummy_pattern: &str) -> Result<PermMatcher, Box<dyn Error>> {
				Err(From::from("Permission matching is not available on this platform"))
			}
		}

		#[async_trait::async_trait]
		impl Matcher for PermMatcher {
			#[cfg(unix)]
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				file_info.cached_metadata().map(|metadata| self.check(metadata))
			}

			#[cfg(unix)]
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				match file_info.metadata().await {
					Ok(metadata) => self.check(metadata),
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting permissions for {}: {}",
							file_info.path().display(),
							e
						);
						false
					},
				}
			}

			#[cfg(not(unix))]
			async fn matches(&self, _dummy_file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let _ = writeln!(&mut matcher_io.host().stderr, "Permission matching not available on this platform!");
				return false;
			}
		}
	}
	mod printer {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::io::Write;

		use omp_vfs::File;

		use super::{Matcher, MatcherIO, WalkEntry, write_output};

		pub enum PrintDelimiter {
			Newline,
			Null,
		}

		impl std::fmt::Display for PrintDelimiter {
			fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
				match self {
					Self::Newline => writeln!(f),
					Self::Null => write!(f, "\0"),
				}
			}
		}

		/// This matcher just prints the name of the file to stdout.
		pub struct Printer {
			delimiter:   PrintDelimiter,
			output_file: Option<File>,
		}

		impl Printer {
			pub fn new(delimiter: PrintDelimiter, output_file: Option<File>) -> Self {
				Self { delimiter, output_file }
			}

			async fn print(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO<'_>) {
				let path = file_info.display_path();
				let text = match path.to_str() {
					Some(path) => {
						let mut text = String::with_capacity(path.len() + 1);
						text.push_str(path);
						let _ = std::fmt::Write::write_fmt(&mut text, format_args!("{}", self.delimiter));
						text
					},
					None => format!("{}{}", path.display(), self.delimiter),
				};
				match write_output(matcher_io.deps, self.output_file.as_ref(), text.as_bytes(), false).await
				{
					Ok(()) => {},
					Err(e) => {
						if self.output_file.is_some() {
							let _ = writeln!(
								&mut matcher_io.host().stderr,
								"Error writing {:?} for {}",
								file_info.display_path().to_string_lossy(),
								e
							);
							matcher_io.set_exit_code(1);
						}
					},
				}
			}
		}

		#[async_trait::async_trait]
		impl Matcher for Printer {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				self.print(file_info, matcher_io).await;
				true
			}

			fn has_side_effects(&self) -> bool {
				true
			}
		}
	}
	mod printf {
		// Copyright 2021 Collabora, Ltd.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::{
			borrow::Cow,
			error::Error,
			io::{self, Write},
			path::Path,
			time::SystemTime,
		};

		use chrono::format::StrftimeItems;
		use jiff::tz::TimeZone;
		use omp_vfs::{File, Metadata};

		use super::{FileType, Matcher, MatcherIO, WalkEntry, WalkError, format_time_in_zone, fs, write_output};

		/// A directive failure that can cross `.await` points.
		type DynError = Box<dyn Error + Send + Sync>;

		const STANDARD_BLOCK_SIZE: u64 = 512;

		/// Number of 512-byte blocks allocated to the entry; filesystems whose
		/// metadata lacks a block count are asked for the allocated size.
		async fn block_count(file_info: &WalkEntry, meta: &Metadata) -> io::Result<u64> {
			match meta.blocks() {
				Some(blocks) => Ok(blocks),
				None => Ok(file_info
					.fs()
					.allocated_size(file_info.path())
					.await?
					.div_ceil(STANDARD_BLOCK_SIZE)),
			}
		}

		#[derive(Debug, PartialEq, Eq)]
		enum Justify {
			Left,
			Right,
		}

		#[derive(Debug, PartialEq, Eq)]
		enum TimeFormat {
			/// Follow ctime(3).
			Ctime,
			/// Seconds since the epoch, as a float w/ nanosecond part.
			SinceEpoch,
			/// Follow strftime-compatible syntax
			Strftime(String),
		}

		impl TimeFormat {
			fn apply(&self, time: SystemTime, time_zone: &TimeZone) -> Result<Cow<'static, str>, DynError> {
				let formatted = match self {
					Self::SinceEpoch => {
						let duration = time.duration_since(SystemTime::UNIX_EPOCH)?;
						format!("{}.{:09}0", duration.as_secs(), duration.subsec_nanos())
					},
					Self::Ctime => {
						const CTIME_FORMAT: &str = "%a %b %d %H:%M:%S.%f0 %Y";

						format_time_in_zone(time, time_zone, CTIME_FORMAT)?
					},
					Self::Strftime(format) => {
						// Handle a special case
						let custom_format = format.replace("%+", "%Y-%m-%d+%H:%M:%S%.f0");
						format_time_in_zone(time, time_zone, &custom_format)?
					},
				};

				Ok(formatted.into())
			}
		}

		#[derive(Debug, PartialEq, Eq)]
		enum PermissionsFormat {
			Octal,
			// trwxrwxrwx
			Symbolic,
		}

		/// A single % directive in a format string.
		#[derive(Debug, PartialEq, Eq)]
		enum FormatDirective {
			// %a, %Ak
			AccessTime(TimeFormat),
			// %b, %k
			Blocks { large_blocks: bool },
			// %c, %Ck
			ChangeTime(TimeFormat),
			// %d
			Depth,
			// %D
			Device,
			// %f
			Basename,
			// %F
			Filesystem,
			// %g, %G
			Group { as_name: bool },
			// %h
			Dirname,
			// %H
			StartingPoint,
			// %i
			Inode,
			// %l
			SymlinkTarget,
			// %m
			Permissions(PermissionsFormat),
			// %n
			HardlinkCount,
			// %p, %P
			Path { strip_starting_point: bool },
			// %s
			Size,
			// %S
			Sparseness,
			// %t, %Tk
			ModificationTime(TimeFormat),
			// %u, %U
			User { as_name: bool },
			// %y, %Y
			Type { follow_links: bool },
		}

		/// A component in a full format string.
		#[derive(Debug, PartialEq, Eq)]
		enum FormatComponent {
			Literal(String),
			Flush,
			Directive { directive: FormatDirective, width: Option<usize>, justify: Justify },
		}

		struct FormatStringParser<'a> {
			string: &'a str,
		}

		impl FormatStringParser<'_> {
			fn front(&self) -> Result<char, Box<dyn Error>> {
				self
					.string
					.chars()
					.next()
					.ok_or_else(|| "Unexpected EOF".into())
			}

			fn peek(&self, count: usize) -> Result<&str, Box<dyn Error>> {
				if self.string.len() < count {
					return Err("Unexpected EOF".into());
				}

				Ok(&self.string[0..count])
			}

			fn advance_one(&mut self) -> Result<char, Box<dyn Error>> {
				let c = self.front()?;
				self.string = &self.string[1..];
				Ok(c)
			}

			fn advance_by(&mut self, count: usize) -> Result<&str, Box<dyn Error>> {
				self.peek(count)?;

				let skipped = &self.string[0..count];
				self.string = &self.string[count..];
				Ok(skipped)
			}

			fn parse_escape_sequence(&mut self) -> Result<FormatComponent, Box<dyn Error>> {
				const OCTAL_LEN: usize = 3;
				const OCTAL_RADIX: u32 = 8;

				// Try parsing an octal sequence first.
				let first = self.front()?;
				if first.is_digit(OCTAL_RADIX)
					&& let Ok(code) = self.peek(OCTAL_LEN).and_then(|octal| {
						u32::from_str_radix(octal, OCTAL_RADIX).map_err(std::convert::Into::into)
					}) {
					// safe to unwrap: .peek() already succeeded above.
					let octal = self.advance_by(OCTAL_LEN).unwrap();
					return match char::from_u32(code) {
						Some(c) => Ok(FormatComponent::Literal(c.to_string())),
						None => Err(format!("Invalid character value: \\{octal}").into()),
					};
				}

				self.advance_one()?;

				if first == 'c' {
					Ok(FormatComponent::Flush)
				} else {
					let c = match first {
						'a' => "\x07",
						'b' => "\x08",
						'f' => "\x0C",
						'n' => "\n",
						'r' => "\r",
						't' => "\t",
						'v' => "\x0B",
						'0' => "\0",
						'\\' => "\\",
						c => return Err(format!("Invalid escape sequence: \\{c}").into()),
					};

					Ok(FormatComponent::Literal(c.to_string()))
				}
			}

			fn parse_format_width(&mut self) -> Option<usize> {
				let start = self.string;
				let mut digits = 0;

				while self.front().is_ok_and(|c| c.is_ascii_digit()) {
					digits += 1;
					// safe to unwrap: the front() check already succeeded above.
					self.advance_one().unwrap();
				}

				if digits > 0 {
					// safe to unwrap: we already know all the digits are valid due to
					// the above checks.
					Some((start[0..digits]).parse().unwrap())
				} else {
					None
				}
			}

			fn parse_time_specifier(&mut self, first: char) -> Result<TimeFormat, Box<dyn Error>> {
				match self.advance_one()? {
					'@' => Ok(TimeFormat::SinceEpoch),
					'S' => Ok(TimeFormat::Strftime("%S.%f0".to_string())),
					c => {
						// We can't store the parsed items inside TimeFormat, because the items
						// take a reference to the full format string, but we still try to parse
						// it here so that errors get caught early.
						let format = format!("%{c}");
						match StrftimeItems::new(&format).next() {
							None | Some(chrono::format::Item::Error) => {
								Err(format!("Invalid time specifier: %{first}{c}").into())
							},
							Some(_item) => Ok(TimeFormat::Strftime(format)),
						}
					},
				}
			}

			fn parse_format_specifier(&mut self) -> Result<FormatComponent, Box<dyn Error>> {
				let mut justify = Justify::Right;
				loop {
					match self.front()? {
						' ' => (),
						'-' => justify = Justify::Left,
						_ => break,
					}

					// safe to unwrap: .front() already succeeded above.
					self.advance_one().unwrap();
				}

				let width = self.parse_format_width();

				let first = self.advance_one()?;
				if first == '%' {
					return Ok(FormatComponent::Literal("%".to_owned()));
				}

				let directive = match first {
					'a' => FormatDirective::AccessTime(TimeFormat::Ctime),
					'A' => FormatDirective::AccessTime(self.parse_time_specifier(first)?),
					'b' => FormatDirective::Blocks { large_blocks: false },
					'c' => FormatDirective::ChangeTime(TimeFormat::Ctime),
					'C' => FormatDirective::ChangeTime(self.parse_time_specifier(first)?),
					'd' => FormatDirective::Depth,
					'D' => FormatDirective::Device,
					'f' => FormatDirective::Basename,
					'F' => FormatDirective::Filesystem,
					'g' => FormatDirective::Group { as_name: true },
					'G' => FormatDirective::Group { as_name: false },
					'h' => FormatDirective::Dirname,
					'H' => FormatDirective::StartingPoint,
					'k' => FormatDirective::Blocks { large_blocks: true },
					'i' => FormatDirective::Inode,
					'l' => FormatDirective::SymlinkTarget,
					'm' => FormatDirective::Permissions(PermissionsFormat::Octal),
					'M' => FormatDirective::Permissions(PermissionsFormat::Symbolic),
					'n' => FormatDirective::HardlinkCount,
					'p' => FormatDirective::Path { strip_starting_point: false },
					'P' => FormatDirective::Path { strip_starting_point: true },
					's' => FormatDirective::Size,
					'S' => FormatDirective::Sparseness,
					't' => FormatDirective::ModificationTime(TimeFormat::Ctime),
					'T' => FormatDirective::ModificationTime(self.parse_time_specifier(first)?),
					'u' => FormatDirective::User { as_name: true },
					'U' => FormatDirective::User { as_name: false },
					'y' => FormatDirective::Type { follow_links: false },
					'Y' => FormatDirective::Type { follow_links: true },
					// TODO: %Z
					_ => return Ok(FormatComponent::Literal(first.to_string())),
				};

				Ok(FormatComponent::Directive { directive, width, justify })
			}

			pub fn parse(&mut self) -> Result<FormatString, Box<dyn Error>> {
				let mut components = vec![];

				while let Some(i) = self.string.find(['%', '\\']) {
					if i > 0 {
						// safe to unwrap: i is an index into the string, so it cannot
						// be any shorter.
						let literal = self.advance_by(i).unwrap();
						if !literal.is_empty() {
							components.push(FormatComponent::Literal(literal.to_owned()));
						}
					}

					// safe to unwrap: we've only advanced as far as 'i', which is right
					// before the character it identified.
					let component = match self.advance_one().unwrap() {
						'\\' => self.parse_escape_sequence()?,
						'%' => self.parse_format_specifier()?,
						_ => panic!("{}", "Stopped at unexpected character: {self.string}"),
					};
					components.push(component);
				}

				if !self.string.is_empty() {
					components.push(FormatComponent::Literal(self.string.to_owned()));
				}

				Ok(FormatString { components })
			}
		}

		struct FormatString {
			components: Vec<FormatComponent>,
		}

		impl FormatString {
			fn parse(string: &str) -> Result<Self, Box<dyn Error>> {
				FormatStringParser { string }.parse()
			}
		}

		fn get_starting_point(file_info: &WalkEntry) -> &Path {
			let mut path = file_info.display_path();
			for _ in 0..file_info.depth() {
				// safe to unwrap: the file's depth should never be longer than its path
				// (...right?).
				path = omp_vfs::parent_path(path).unwrap();
			}
			path
		}

		fn format_non_link_file_type(file_type: FileType) -> char {
			match file_type {
				FileType::Regular => 'f',
				FileType::Directory => 'd',
				FileType::BlockDevice => 'b',
				FileType::CharDevice => 'c',
				FileType::Fifo => 'p',
				FileType::Socket => 's',
				_ => 'U',
			}
		}

		async fn format_directive<'entry>(
			file_info: &'entry WalkEntry,
			directive: &FormatDirective,
			fs_cache: &fs::Cache,
			time_zone: &TimeZone,
		) -> Result<Cow<'entry, str>, DynError> {
			if !matches!(
				directive,
				FormatDirective::Basename
					| FormatDirective::Depth
					| FormatDirective::Dirname
					| FormatDirective::Path { .. }
					| FormatDirective::StartingPoint
					| FormatDirective::SymlinkTarget
					| FormatDirective::Type { .. }
			) {
				let _ = file_info.metadata().await;
			}
			let meta = || file_info.fetched_metadata();

			// NOTE ON QUOTING:
			// GNU find's man page claims that several directives that print names (like
			// %f) are quoted like ls; however, I could not reproduce this at all in
			// practice, thus the set of rules is undoubtedly very different (if this is
			// still done at all).

			let res: Cow<'entry, str> = match directive {
				FormatDirective::AccessTime(tf) => tf.apply(meta()?.accessed()?, time_zone)?,

				FormatDirective::Basename => file_info.file_name().to_string_lossy().into_owned().into(),

				FormatDirective::Blocks { large_blocks } => {
					let blocks = block_count(file_info, meta()?).await?;

					// GNU find says it returns the number of 512-byte blocks for %b,
					// but in reality it just returns the number of blocks, *regardless
					// of their size on the filesystem*. That behavior is copied here,
					// even though it's arguably not 100% correct.
					if *large_blocks {
						// Ceiling divide in half.
						blocks.div_ceil(2)
					} else {
						blocks
					}
					.to_string()
					.into()
				},

				FormatDirective::ChangeTime(tf) => tf.apply(meta()?.changed()?, time_zone)?,

				FormatDirective::Depth => file_info.depth().to_string().into(),

				FormatDirective::Device => meta()?
					.dev()
					.ok_or_else(|| omp_vfs::unsupported("device id"))?
					.to_string()
					.into(),

				// GNU find's behavior for this is a bit...odd:
				// - Both the root directory and the paths immediately underneath return an empty string
				// - Any path without any slashes (i.e. relative to cwd) returns "."
				// - "." also returns "."
				// - ".." returns "." (???)
				// These are all (thankfully) documented on the find(1) man page.
				FormatDirective::Dirname => match omp_vfs::parent_path(file_info.display_path()) {
					None => "".into(),
					Some(p) if p == "/" => "".into(),
					Some(p) if p.is_empty() => ".".into(),
					Some(parent) => parent.to_string_lossy(),
				},

				FormatDirective::Filesystem => {
					fs::file_system_type(file_info.fs(), file_info.path(), meta()?, fs_cache)
						.await?
						.into()
				},

				FormatDirective::Group { as_name } => {
					let gid = meta()?.gid().ok_or_else(|| omp_vfs::unsupported("group id"))?;
					#[cfg(unix)]
					if *as_name {
						return Ok(uucore::entries::gid2grp(gid)
							.unwrap_or_else(|_| gid.to_string())
							.into());
					}
					#[cfg(not(unix))]
					let _ = as_name;
					gid.to_string().into()
				},

				FormatDirective::HardlinkCount => match meta()?.nlink() {
					Some(nlink) => nlink,
					None => {
						file_info
							.fs()
							.link_count(file_info.path(), file_info.follow())
							.await?
					},
				}
				.to_string()
				.into(),

				FormatDirective::Inode => match meta()?.ino() {
					Some(ino) => ino,
					None => {
						file_info
							.fs()
							.file_id(file_info.path(), file_info.follow())
							.await?
							.ino()
					},
				}
				.to_string()
				.into(),

				FormatDirective::ModificationTime(tf) => tf.apply(meta()?.modified()?, time_zone)?,

				FormatDirective::Path { strip_starting_point } => file_info
					.display_path()
					.strip_prefix(if *strip_starting_point {
						get_starting_point(file_info)
					} else {
						Path::new("")
					})
					// safe to unwrap: the prefix is derived *from* the path to begin
					// with, so it cannot be invalid.
					.unwrap()
					.to_string_lossy(),

				FormatDirective::Permissions(PermissionsFormat::Symbolic) => {
					crate::fsmeta::display_permissions(meta()?, true).into()
				},
				FormatDirective::Permissions(PermissionsFormat::Octal) => {
					format!("{:>03o}", meta()?.mode() & 0o777).into()
				},

				FormatDirective::Size => meta()?.len().to_string().into(),

				FormatDirective::Sparseness => {
					let meta = meta()?;

					if meta.len() > 0 {
						format!(
							"{:.1}",
							// GNU find hardcodes a block size of 512 bytes, regardless
							// of the true filesystem block size.
							(block_count(file_info, meta).await? * STANDARD_BLOCK_SIZE) as f64
								/ (meta.len() as f64)
						)
						.into()
					} else {
						"1.0".into()
					}
				},

				FormatDirective::StartingPoint => get_starting_point(file_info).to_string_lossy(),

				FormatDirective::SymlinkTarget => {
					if file_info.path_is_symlink().await {
						file_info
							.fs()
							.read_link(file_info.path())
							.await?
							.to_string_lossy()
							.into_owned()
							.into()
					} else {
						"".into()
					}
				},

				FormatDirective::Type { follow_links } => if file_info.path_is_symlink().await {
					if *follow_links {
						match file_info
							.fs()
							.metadata(file_info.path())
							.await
							.map_err(WalkError::from)
						{
							Ok(meta) => format_non_link_file_type(meta.file_type().into()),
							Err(e) if e.is_not_found() => 'N',
							Err(e) if e.is_loop() => 'L',
							Err(_) => '?',
						}
					} else {
						'l'
					}
				} else {
					format_non_link_file_type(file_info.file_type().await)
				}
				.to_string()
				.into(),

				FormatDirective::User { as_name } => {
					let uid = meta()?.uid().ok_or_else(|| omp_vfs::unsupported("user id"))?;
					#[cfg(unix)]
					if *as_name {
						return Ok(uucore::entries::uid2usr(uid)
							.unwrap_or_else(|_| uid.to_string())
							.into());
					}
					#[cfg(not(unix))]
					let _ = as_name;
					uid.to_string().into()
				},
			};

			Ok(res)
		}

		/// This matcher prints information about its files to stdout, following GNU
		/// find's printf syntax.
		pub struct Printf {
			format:      FormatString,
			output_file: Option<File>,
			fs_cache:    fs::Cache,
			time_zone:   TimeZone,
		}

		/// Why [`Printf::print`] stopped a line.
		enum PrintError {
			/// A directive could not be rendered.
			Directive(DynError),
			/// The output rejected a write.
			Write(io::Error),
		}

		impl From<io::Error> for PrintError {
			fn from(error: io::Error) -> Self {
				Self::Write(error)
			}
		}

		impl Printf {
			pub fn new(format: &str, output_file: Option<File>, time_zone: TimeZone) -> Result<Self, Box<dyn Error>> {
				Ok(Self { format: FormatString::parse(format)?, output_file, fs_cache: fs::Cache::default(), time_zone })
			}

			/// Prints the format for `file_info`; a directive that cannot be
			/// rendered or a write that fails stops the line and is returned for
			/// the caller to report.
			async fn print(
				&self,
				file_info: &WalkEntry,
				matcher_io: &mut MatcherIO<'_>,
			) -> Result<(), PrintError> {
				let deps = matcher_io.deps;
				let file = self.output_file.as_ref();
				let mut buffer: Vec<u8> = Vec::new();
				for component in &self.format.components {
					match component {
						FormatComponent::Literal(literal) => buffer.extend_from_slice(literal.as_bytes()),
						FormatComponent::Flush => {
							write_output(deps, file, &buffer, true).await?;
							buffer.clear();
						},
						FormatComponent::Directive { directive, width, justify } => {
							match format_directive(file_info, directive, &self.fs_cache, &self.time_zone).await {
								Ok(content) => {
									let text = if let Some(width) = width {
										match justify {
											Justify::Left => format!("{content:<width$}"),
											Justify::Right => format!("{content:>width$}"),
										}
									} else {
										content.into_owned()
									};
									buffer.extend_from_slice(text.as_bytes());
								},
								Err(e) => {
									write_output(deps, file, &buffer, false).await?;
									return Err(PrintError::Directive(e));
								},
							}
						},
					}
				}
				write_output(deps, file, &buffer, false).await?;
				Ok(())
			}
		}

		#[async_trait::async_trait]
		impl Matcher for Printf {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let printed = self.print(file_info, matcher_io).await;
				match printed {
					Ok(()) => {},
					Err(PrintError::Directive(e)) => {
						let _ = writeln!(
							matcher_io.host().stderr,
							"Error processing '{}': {}",
							file_info.path().display(),
							e
						);
					},
					// As with `-print`, a failed stdout write is left to the host's
					// stream guard (a closed reader stops the walk); a failed
					// `-fprintf` file is reported and fails the run.
					Err(PrintError::Write(e)) => {
						if self.output_file.is_some() {
							let _ = writeln!(
								matcher_io.host().stderr,
								"Error writing {:?} for {}",
								file_info.display_path().to_string_lossy(),
								e
							);
							matcher_io.set_exit_code(1);
						}
					},
				}

				true
			}

			fn has_side_effects(&self) -> bool {
				true
			}
		}
	}
	mod prune {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use super::{Matcher, MatcherIO, WalkEntry};

		/// This matcher checks the type of the file.
		pub struct PruneMatcher;

		impl PruneMatcher {
			pub fn new() -> Self {
				Self {}
			}
		}

		#[async_trait::async_trait]
		impl Matcher for PruneMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> Option<bool> {
				if file_info.known_file_type()?.is_dir() {
					matcher_io.mark_current_dir_to_be_skipped();
				}

				Some(true)
			}

			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				if file_info.file_type().await.is_dir() {
					matcher_io.mark_current_dir_to_be_skipped();
				}

				true
			}
		}
	}
	mod quit {
		// Copyright 2017 Tavian Barnes
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use super::{Matcher, MatcherIO, WalkEntry};

		/// This matcher quits the search immediately.
		pub struct QuitMatcher;

		#[async_trait::async_trait]
		impl Matcher for QuitMatcher {
			async fn matches(&self, _: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				matcher_io.quit();
				true
			}
		}
	}
	mod regex {
		// Copyright 2022 Collabora, Ltd.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::{error::Error, fmt, str::FromStr};

		use onig::{Regex, RegexOptions, SearchOptions, Syntax};

		use super::{Matcher, MatcherIO, WalkEntry};

		#[derive(Debug)]
		pub struct ParseRegexTypeError(String);

		impl Error for ParseRegexTypeError {}

		impl fmt::Display for ParseRegexTypeError {
			fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
				write!(
					f,
					"Invalid regex type: {} (must be one of {})",
					self.0,
					RegexType::VALUES
						.iter()
						.map(|t| format!("'{t}'"))
						.collect::<Vec<_>>()
						.join(", ")
				)
			}
		}

		#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
		pub enum RegexType {
			#[default]
			Emacs,
			Grep,
			PosixBasic,
			PosixExtended,
		}

		impl RegexType {
			pub const VALUES: &'static [Self] =
				&[Self::Emacs, Self::Grep, Self::PosixBasic, Self::PosixExtended];
		}

		impl fmt::Display for RegexType {
			fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
				match self {
					Self::Emacs => write!(f, "emacs"),
					Self::Grep => write!(f, "grep"),
					Self::PosixBasic => write!(f, "posix-basic"),
					Self::PosixExtended => write!(f, "posix-extended"),
				}
			}
		}

		impl FromStr for RegexType {
			type Err = ParseRegexTypeError;

			fn from_str(s: &str) -> Result<Self, Self::Err> {
				match s {
					"emacs" => Ok(Self::Emacs),
					"grep" => Ok(Self::Grep),
					"posix-basic" => Ok(Self::PosixBasic),
					"posix-extended" => Ok(Self::PosixExtended),
					// ed and sed are the same as posix-basic
					"ed" | "sed" => Ok(Self::PosixBasic),
					_ => Err(ParseRegexTypeError(s.to_owned())),
				}
			}
		}

		pub struct RegexMatcher {
			regex: Regex,
		}

		impl RegexMatcher {
			pub fn new(
				regex_type: RegexType,
				pattern: &str,
				ignore_case: bool,
			) -> Result<Self, Box<dyn Error>> {
				let syntax = match regex_type {
					RegexType::Emacs => Syntax::emacs(),
					RegexType::Grep => Syntax::grep(),
					RegexType::PosixBasic => Syntax::posix_basic(),
					RegexType::PosixExtended => Syntax::posix_extended(),
				};

				let regex = Regex::with_options(
					pattern,
					if ignore_case {
						RegexOptions::REGEX_OPTION_IGNORECASE
					} else {
						RegexOptions::REGEX_OPTION_NONE
					},
					syntax,
				)?;
				Ok(Self { regex })
			}
		}

		#[async_trait::async_trait]
		impl Matcher for RegexMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				Some(self.check(file_info))
			}

			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				self.check(file_info)
			}
		}

		impl RegexMatcher {
			fn check(&self, file_info: &WalkEntry) -> bool {
				let path = file_info.display_path().to_string_lossy();
				// `-regex` must match the WHOLE path (POSIX/GNU/BSD), not a
				// substring: anchor the match at the start of the path and
				// require it to end at the end of the path (backtracking
				// retries alternatives that stop short).
				self
					.regex
					.match_with_options(path.as_ref(), 0, SearchOptions::SEARCH_OPTION_WHOLE_STRING, None)
					.is_some()
			}
		}
	}
	mod samefile {
		// This file is part of the uutils findutils package.
		//
		// For the full copyright and license information, please view the LICENSE
		// file that was distributed with this source code.

		use std::{error::Error, path::Path};

		use omp_vfs::FileId;

		use super::{Follow, Matcher, MatcherIO, WalkEntry, WalkError};
		use crate::host::Host;

		pub struct SameFileMatcher {
			id: FileId,
		}

		/// Gets the file identity, possibly following symlinks, but falling back on
		/// broken links.
		async fn get_file_id(fs: &omp_vfs::Fs, path: &Path, follow: bool) -> Result<FileId, WalkError> {
			if follow {
				match fs.file_id(path, true).await.map_err(WalkError::from) {
					Ok(id) => return Ok(id),
					Err(e) if !e.is_not_found() => return Err(e),
					_ => {},
				}
			}

			Ok(fs.file_id(path, false).await?)
		}

		impl SameFileMatcher {
			pub async fn new(
				path: impl AsRef<Path>,
				follow: Follow,
				host: &Host,
			) -> Result<Self, Box<dyn Error>> {
				let path = host.resolve(path.as_ref());
				let id = get_file_id(&host.vfs(), &path, follow != Follow::Never)
					.await
					.map_err(std::io::Error::from)?;
				Ok(Self { id })
			}
		}

		#[async_trait::async_trait]
		impl Matcher for SameFileMatcher {
			async fn matches(&self, file_info: &WalkEntry, _matcher_io: &mut MatcherIO) -> bool {
				get_file_id(file_info.fs(), file_info.path(), file_info.follow())
					.await
					.is_ok_and(|id| id == self.id)
			}
		}
	}
	mod size {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::{error::Error, io::Write, str::FromStr};


		use super::{ComparableValue, Matcher, MatcherIO, WalkEntry};

		#[derive(Clone, Copy, Debug)]
		enum Unit {
			Byte,
			TwoByteWord,
			Block,
			KibiByte,
			MebiByte,
			GibiByte,
			TebiByte,
			PebiByte,
		}

		impl FromStr for Unit {
			type Err = Box<dyn Error>;

			fn from_str(s: &str) -> Result<Self, Box<dyn Error>> {
				Ok(match s {
					"c" => Self::Byte,
					"w" => Self::TwoByteWord,
					"" | "b" => Self::Block,
					"k" => Self::KibiByte,
					"M" => Self::MebiByte,
					"G" => Self::GibiByte,
					"T" => Self::TebiByte,
					"P" => Self::PebiByte,
					_ => {
						return Err(From::from(format!(
							"Invalid suffix {s} for -size. Only allowed values are <nothing>, b, c, w, k, M, G, \
							 T or P"
						)));
					},
				})
			}
		}

		fn byte_size_to_unit_size(unit: Unit, byte_size: u64) -> u64 {
			// Short circuit (to avoid a overflow error when subtracting 1 later on)
			if byte_size == 0 {
				return 0;
			}
			let bits_to_shift = match unit {
				Unit::Byte => 0,
				Unit::TwoByteWord => 1,
				Unit::Block => 9,
				Unit::KibiByte => 10,
				Unit::MebiByte => 20,
				Unit::GibiByte => 30,
				Unit::TebiByte => 40,
				Unit::PebiByte => 50,
			};
			// Skip pointless arithmetic.
			if bits_to_shift == 0 {
				return byte_size;
			}
			// We want to round up (e.g. 1 byte - 1024 bytes = 1k.
			// 1025 bytes to 2048 bytes = 2k etc.
			((byte_size - 1) >> bits_to_shift) + 1
		}

		/// Matcher that checks whether a file's size if {less than | equal to | more
		/// than} N units in size.
		pub struct SizeMatcher {
			value_to_match: ComparableValue,
			unit:           Unit,
		}

		impl SizeMatcher {
			pub fn new(
				value_to_match: ComparableValue,
				suffix_string: &str,
			) -> Result<Self, Box<dyn Error>> {
				Ok(Self { unit: suffix_string.parse()?, value_to_match })
			}

			fn check(&self, metadata: &omp_vfs::Metadata) -> bool {
				self
					.value_to_match
					.matches(byte_size_to_unit_size(self.unit, metadata.len()))
			}
		}

		#[async_trait::async_trait]
		impl Matcher for SizeMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				file_info.cached_metadata().map(|metadata| self.check(metadata))
			}

			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				match file_info.metadata().await {
					Ok(metadata) => self.check(metadata),
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting file size for {}: {}",
							file_info.path().display(),
							e
						);
						false
					},
				}
			}
		}
	}
	#[cfg(unix)]
	mod stat {
		// Copyright 2022 Tavian Barnes
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use super::{ComparableValue, Matcher, MatcherIO, WalkEntry};

		/// Inode number matcher.
		pub struct InodeMatcher {
			ino: ComparableValue,
		}

		impl InodeMatcher {
			pub fn new(ino: ComparableValue) -> Self {
				Self { ino }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for InodeMatcher {
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				let ino = match file_info.metadata().await.map(|metadata| metadata.ino()) {
					Ok(Some(ino)) => Some(ino),
					Ok(None) => file_info
						.fs()
						.file_id(file_info.path(), file_info.follow())
						.await
						.ok()
						.map(|id| id.ino()),
					Err(_) => None,
				};
				ino.is_some_and(|ino| self.ino.matches(ino))
			}
		}

		/// Link count matcher.
		pub struct LinksMatcher {
			nlink: ComparableValue,
		}

		impl LinksMatcher {
			pub fn new(nlink: ComparableValue) -> Self {
				Self { nlink }
			}
		}

		#[async_trait::async_trait]
		impl Matcher for LinksMatcher {
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				let nlink = match file_info.metadata().await.map(|metadata| metadata.nlink()) {
					Ok(Some(nlink)) => Some(nlink),
					Ok(None) => file_info
						.fs()
						.link_count(file_info.path(), file_info.follow())
						.await
						.ok(),
					Err(_) => None,
				};
				nlink.is_some_and(|nlink| self.nlink.matches(nlink))
			}
		}
	}
	pub mod time {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::{
			error::Error,
			io::Write,
			time::{SystemTime, UNIX_EPOCH},
		};

		use jiff::{Timestamp, tz::TimeZone};
		use omp_vfs::Metadata;

		use super::{ComparableValue, Follow, Matcher, MatcherIO, WalkEntry};
		use crate::host::Host;

		const SECONDS_PER_DAY: i64 = 60 * 60 * 24;

		fn get_time(matcher_io: &mut MatcherIO, today_start: bool, time_zone: &TimeZone) -> SystemTime {
			if today_start {
				// Resolve midnight in the shell's zone, including offset transitions.
				Timestamp::try_from(matcher_io.now()).unwrap()
					.to_zoned(time_zone.clone()).start_of_day().unwrap().timestamp().into()
			} else {
				matcher_io.now()
			}
		}

		/// This matcher checks whether a file is newer than the file the matcher is
		/// initialized with.
		pub struct NewerMatcher {
			given_modification_time: SystemTime,
		}

		impl NewerMatcher {
			pub async fn new(
				path_to_file: &str,
				follow: Follow,
				host: &Host,
			) -> Result<Self, Box<dyn Error>> {
				let metadata = follow
					.root_metadata(&host.vfs(), host.resolve(path_to_file))
					.await?;
				Ok(Self { given_modification_time: metadata.modified()? })
			}

			/// Implementation of matches that returns a result, allowing use to use try!
			/// to deal with the errors.
			async fn matches_impl(&self, file_info: &WalkEntry) -> Result<bool, Box<dyn Error>> {
				let this_time = file_info.metadata().await?.modified()?;
				// duration_since returns an Ok duration if this_time <= given_modification_time
				// and returns an Err (with a duration) otherwise. So if this_time >
				// given_modification_time (in which case we want to return true) then
				// duration_since will return an error.
				Ok(self
					.given_modification_time
					.duration_since(this_time)
					.is_err())
			}
		}

		#[async_trait::async_trait]
		impl Matcher for NewerMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				match self.matches_impl(file_info).await {
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting modification time for {}: {}",
							file_info.path().display(),
							e
						);
						false
					},
					Ok(t) => t,
				}
			}
		}

		/// `-newerXY` option.
		/// a is meaning Accessed time
		/// B is meaning Birthed time
		/// c is meaning Changed time
		/// m is meaning Modified time
		/// It should be noted that not every file system supports birthed time.
		#[derive(Clone, Copy, Debug)]
		pub enum NewerOptionType {
			Accessed,
			Birthed,
			Changed,
			Modified,
		}

		impl NewerOptionType {
			#[allow(clippy::should_implement_trait)]
			pub fn from_str(option: &str) -> Self {
				match option {
					"a" => Self::Accessed,
					"B" => Self::Birthed,
					"c" => Self::Changed,
					_ => Self::Modified,
				}
			}

			fn get_file_time(self, metadata: &Metadata) -> std::io::Result<SystemTime> {
				match self {
					Self::Accessed => metadata.accessed(),
					Self::Birthed => metadata.created(),
					Self::Changed => metadata.changed(),
					Self::Modified => metadata.modified(),
				}
			}
		}

		/// This matcher checks whether the X timestamp of the file being
		/// considered is newer than the Y timestamp of the reference file,
		/// captured once when the matcher is built (`-newerXY reference`).
		pub struct NewerOptionMatcher {
			x_option:       NewerOptionType,
			reference_time: SystemTime,
		}

		impl NewerOptionMatcher {
			pub async fn new(
				x_option: &str,
				y_option: &str,
				path_to_file: &str,
				host: &Host,
			) -> Result<Self, Box<dyn Error>> {
				let metadata = host.vfs().metadata(host.resolve(path_to_file)).await?;
				let x_option = NewerOptionType::from_str(x_option);
				let y_option = NewerOptionType::from_str(y_option);
				let reference_time = y_option.get_file_time(&metadata)?;
				Ok(Self { x_option, reference_time })
			}

			async fn matches_impl(&self, file_info: &WalkEntry) -> Result<bool, Box<dyn Error>> {
				let x_option_time = self.x_option.get_file_time(file_info.metadata().await?)?;

				// duration_since returns Err when x_option_time is strictly
				// newer than the reference time.
				Ok(self
					.reference_time
					.duration_since(x_option_time)
					.is_err())
			}
		}

		#[async_trait::async_trait]
		impl Matcher for NewerOptionMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				match self.matches_impl(file_info).await {
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting {:?} time for {}: {}",
							self.x_option,
							file_info.path().display(),
							e
						);
						false
					},
					Ok(t) => t,
				}
			}
		}

		/// This matcher checks whether files's accessed|creation|modification time is
		/// newer than the given times.
		pub struct NewerTimeMatcher {
			time:            i64,
			newer_time_type: NewerOptionType,
		}

		impl NewerTimeMatcher {
			pub fn new(newer_time_type: NewerOptionType, time: i64) -> Self {
				Self { time, newer_time_type }
			}

			async fn matches_impl(&self, file_info: &WalkEntry) -> Result<bool, Box<dyn Error>> {
				let this_time = self
					.newer_time_type
					.get_file_time(file_info.metadata().await?)?;
				let timestamp = this_time
					.duration_since(UNIX_EPOCH)
					.unwrap_or_else(|e| e.duration());

				// timestamp.as_millis() return u128 but time is i64
				// This may leave memory implications. :(
				Ok(self.time
					<= timestamp
						.as_millis()
						.try_into()
						.expect("timestamp memory implications"))
			}
		}

		#[async_trait::async_trait]
		impl Matcher for NewerTimeMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				match self.matches_impl(file_info).await {
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting {:?} time for {}: {}",
							self.newer_time_type,
							file_info.path().display(),
							e
						);
						false
					},
					Ok(t) => t,
				}
			}
		}

		#[derive(Clone, Copy, Debug)]
		pub enum FileTimeType {
			Accessed,
			Changed,
			Modified,
		}

		impl FileTimeType {
			fn get_file_time(self, metadata: &Metadata) -> std::io::Result<SystemTime> {
				match self {
					Self::Accessed => metadata.accessed(),
					Self::Changed => metadata.changed(),
					Self::Modified => metadata.modified(),
				}
			}
		}

		/// This matcher checks whether a file's accessed|creation|modification time is
		/// {less than | exactly | more than} N days old.
		pub struct FileTimeMatcher {
			days:           ComparableValue,
			file_time_type: FileTimeType,
			today_start:    bool,
			time_zone:      TimeZone,
		}

		#[async_trait::async_trait]
		impl Matcher for FileTimeMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let start_time = get_time(matcher_io, self.today_start, &self.time_zone);
				match self.matches_impl(file_info, start_time).await {
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting {:?} time for {}: {}",
							self.file_time_type,
							file_info.path().display(),
							e
						);
						false
					},
					Ok(t) => t,
				}
			}
		}

		impl FileTimeMatcher {
			/// Implementation of matches that returns a result, allowing use to use try!
			/// to deal with the errors.
			async fn matches_impl(
				&self,
				file_info: &WalkEntry,
				start_time: SystemTime,
			) -> Result<bool, Box<dyn Error>> {
				let this_time = self
					.file_time_type
					.get_file_time(file_info.metadata().await?)?;
				let mut is_negative = false;
				// durations can't be negative. So duration_since returns a duration
				// wrapped in an error if now < this_time.
				let age = match start_time.duration_since(this_time) {
					Ok(duration) => duration,
					Err(e) => {
						is_negative = true;
						e.duration()
					},
				};
				let age_in_seconds: i64 = age.as_secs() as i64 * if is_negative { -1 } else { 1 };

				// rust division truncates towards zero (see
				// https://github.com/rust-lang/rust/blob/master/src/libcore/ops.rs#L580 )
				// so a simple age_in_seconds / SECONDS_PER_DAY gives the wrong answer
				// for negative ages: a file whose age is 1 second in the future needs to
				// count as -1 day old, not 0.
				// If today_start is true, we should count it as 0 days old.
				// because today is 00:00:00, so we need to subtract 1 day.
				let negative_offset = if is_negative && !self.today_start {
					-1
				} else {
					0
				};

				let age_in_days = age_in_seconds / SECONDS_PER_DAY + negative_offset;
				Ok(self.days.imatches(age_in_days))
			}

			pub fn new(file_time_type: FileTimeType, days: ComparableValue, today_start: bool, time_zone: TimeZone) -> Self {
				Self { days, file_time_type, today_start, time_zone }
			}
		}

		pub struct FileAgeRangeMatcher {
			minutes:        ComparableValue,
			file_time_type: FileTimeType,
			today_start:    bool,
			time_zone:      TimeZone,
		}

		#[async_trait::async_trait]
		impl Matcher for FileAgeRangeMatcher {
			async fn matches(&self, file_info: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
				let start_time = get_time(matcher_io, self.today_start, &self.time_zone);
				match self.matches_impl(file_info, start_time).await {
					Err(e) => {
						let _ = writeln!(
							&mut matcher_io.host().stderr,
							"Error getting {:?} time for {}: {}",
							self.file_time_type,
							file_info.path().display(),
							e
						);
						false
					},
					Ok(t) => t,
				}
			}
		}

		impl FileAgeRangeMatcher {
			async fn matches_impl(
				&self,
				file_info: &WalkEntry,
				start_time: SystemTime,
			) -> Result<bool, Box<dyn Error>> {
				let this_time = self
					.file_time_type
					.get_file_time(file_info.metadata().await?)?;
				let mut is_negative = false;
				let age = match start_time.duration_since(this_time) {
					Ok(duration) => duration,
					Err(e) => {
						is_negative = true;
						e.duration()
					},
				};
				let age_in_seconds: i64 = age.as_secs() as i64 * if is_negative { -1 } else { 1 };
				let age_in_minutes = age_in_seconds / 60 + if is_negative { -1 } else { 0 };
				Ok(self.minutes.imatches(age_in_minutes))
			}

			pub fn new(file_time_type: FileTimeType, minutes: ComparableValue, today_start: bool, time_zone: TimeZone) -> Self {
				Self { minutes, file_time_type, today_start, time_zone }
			}
		}
	}
	mod type_matcher {
		// Copyright 2017 Google Inc.
		//
		// Use of this source code is governed by a MIT-style
		// license that can be found in the LICENSE file or at
		// https://opensource.org/licenses/MIT.

		use std::error::Error;

		use super::{FileType, Follow, Matcher, MatcherIO, WalkEntry};

		/// This matcher checks the type of the file against a list of accepted
		/// types (GNU findutils 4.9+ accepts comma-separated lists, e.g. `f,d`).
		pub struct TypeMatcher {
			file_types: Vec<FileType>,
		}

		/// Parses one type letter. `Ok(None)` means the letter is accepted but
		/// can never match here (BSD `w` — whiteouts don't exist on this
		/// platform's walk results).
		fn parse_one(type_string: &str) -> Result<Option<FileType>, Box<dyn Error>> {
			let file_type = match type_string {
				"f" => FileType::Regular,
				"d" => FileType::Directory,
				"l" => FileType::Symlink,
				"b" => FileType::BlockDevice,
				"c" => FileType::CharDevice,
				"p" => FileType::Fifo, // named pipe (FIFO)
				"s" => FileType::Socket,
				// w: whiteout (BSD); accepted but never produced by the walker
				"w" => return Ok(None),
				// D: door (Solaris)
				"D" => return Err(From::from(format!("Type argument {type_string} not supported yet"))),
				_ => return Err(From::from(format!("Unrecognised type argument {type_string}"))),
			};
			Ok(Some(file_type))
		}

		fn parse(type_string: &str) -> Result<Vec<FileType>, Box<dyn Error>> {
			let mut file_types = Vec::new();
			for part in type_string.split(',') {
				if part.is_empty() {
					return Err(From::from(format!("Unrecognised type argument {type_string}")));
				}
				if let Some(file_type) = parse_one(part)? {
					file_types.push(file_type);
				}
			}
			Ok(file_types)
		}

		impl TypeMatcher {
			pub fn new(type_string: &str) -> Result<Self, Box<dyn Error>> {
				let file_types = parse(type_string)?;
				Ok(Self { file_types })
			}
		}

		#[async_trait::async_trait]
		impl Matcher for TypeMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				Some(self.file_types.contains(&file_info.known_file_type()?))
			}

			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				self.file_types.contains(&file_info.file_type().await)
			}
		}

		/// Like [TypeMatcher], but toggles whether symlinks are followed.
		pub struct XtypeMatcher {
			file_types: Vec<FileType>,
		}

		impl XtypeMatcher {
			pub fn new(type_string: &str) -> Result<Self, Box<dyn Error>> {
				let file_types = parse(type_string)?;
				Ok(Self { file_types })
			}
		}

		#[async_trait::async_trait]
		impl Matcher for XtypeMatcher {
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				let follow = if file_info.follow() {
					Follow::Never
				} else {
					Follow::Always
				};

				let file_type = follow
					.metadata(file_info)
					.await
					.map(|m| m.file_type())
					.map(FileType::from);

				match file_type {
					Ok(file_type) if self.file_types.contains(&file_type) => true,
					// Since GNU find 4.10, ELOOP will match -xtype l
					Err(e) if self.file_types.iter().any(|t| t.is_symlink()) && e.is_loop() => true,
					_ => false,
				}
			}
		}
	}
	mod user {
		// This file is part of the uutils findutils package.
		//
		// For the full copyright and license information, please view the LICENSE
		// file that was distributed with this source code.

		#[cfg(unix)]
		use nix::unistd::User;

		use super::{ComparableValue, Matcher, MatcherIO, WalkEntry};

		pub struct UserMatcher {
			uid: ComparableValue,
		}

		impl UserMatcher {
			#[cfg(unix)]
			pub fn from_user_name(user: &str) -> Option<Self> {
				// get uid from user name
				let user = User::from_name(user).ok()??;
				let uid = user.uid.as_raw();
				Some(Self::from_uid(uid))
			}

			pub fn from_uid(uid: u32) -> Self {
				Self::from_comparable(ComparableValue::EqualTo(uid as u64))
			}

			pub fn from_comparable(uid: ComparableValue) -> Self {
				Self { uid }
			}

			fn check(&self, metadata: Option<&omp_vfs::Metadata>) -> bool {
				metadata
					.and_then(|metadata| metadata.uid())
					.is_some_and(|uid| self.uid.matches(uid.into()))
			}

			#[cfg(windows)]
			pub fn from_user_name(_user: &str) -> Option<Self> {
				None
			}
		}

		#[async_trait::async_trait]
		impl Matcher for UserMatcher {
			fn eval_pure(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> Option<bool> {
				file_info
					.cached_metadata()
					.map(|metadata| self.check(Some(metadata)))
			}

			/// Files whose filesystem reports no owning user never match.
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				self.check(file_info.metadata().await.ok())
			}
		}

		pub struct NoUserMatcher {}

		#[async_trait::async_trait]
		impl Matcher for NoUserMatcher {
			#[cfg(unix)]
			async fn matches(&self, file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				use nix::unistd::Uid;

				if file_info.fs().is_symlink(file_info.path()).await {
					return false;
				}

				// No readable metadata or no owning user: no user corresponds.
				let Some(uid) = file_info.metadata().await.ok().and_then(|metadata| metadata.uid()) else {
					return true;
				};

				let Ok(uid) = User::from_uid(Uid::from_raw(uid)) else {
					return true;
				};

				let Some(_user) = uid else {
					return true;
				};

				false
			}

			#[cfg(windows)]
			async fn matches(&self, _file_info: &WalkEntry, _: &mut MatcherIO) -> bool {
				false
			}
		}
	}

	use std::{
		error::Error,
		io::{self, Write},
		path::Path,
		str::FromStr,
		sync::PoisonError,
		time::SystemTime,
	};

	use ::regex::Regex;
	use chrono::{DateTime, Datelike, NaiveDate, NaiveDateTime, Timelike, Utc};
	pub use entry::{FileType, WalkEntry, WalkError};
	use omp_vfs::{File, Metadata};
	use fs::FileSystemMatcher;
	use ls::Ls;

	#[cfg(unix)]
	use self::stat::{InodeMatcher, LinksMatcher};
	use self::{
		access::AccessMatcher,
		delete::DeleteMatcher,
		empty::EmptyMatcher,
		exec::{MultiExecMatcher, SingleExecMatcher},
		group::{GroupMatcher, NoGroupMatcher},
		lname::LinkNameMatcher,
		logical_matchers::{
			AndMatcherBuilder, FalseMatcher, ListMatcherBuilder, NotMatcher, TrueMatcher,
		},
		name::NameMatcher,
		path::PathMatcher,
		perm::PermMatcher,
		printer::{PrintDelimiter, Printer},
		printf::Printf,
		prune::PruneMatcher,
		quit::QuitMatcher,
		regex::RegexMatcher,
		samefile::SameFileMatcher,
		size::SizeMatcher,
		time::{
			FileAgeRangeMatcher, FileTimeMatcher, FileTimeType, NewerMatcher, NewerOptionMatcher,
			NewerOptionType, NewerTimeMatcher,
		},
		type_matcher::{TypeMatcher, XtypeMatcher},
		user::{NoUserMatcher, UserMatcher},
	};
	use super::{Config, Dependencies};
	use crate::{host::Host, time_zone::shell_time_zone};

	/// Keep chrono's time directives while selecting the shell's time zone.
	fn format_time_in_zone(
		time: SystemTime,
		time_zone: &jiff::tz::TimeZone,
		format: &str,
	) -> Result<String, Box<dyn Error + Send + Sync>> {
		// Chrono can format years outside jiff's range; use UTC for those
		// rather than failing -printf or replacing -ls timestamps with '?'.
		let offset = jiff::Timestamp::try_from(time)
			.map_or(0, |timestamp| time_zone.to_offset(timestamp).seconds());
		let offset = chrono::FixedOffset::east_opt(offset)
			.ok_or("time zone offset is out of range")?;
		let datetime = DateTime::<Utc>::from(time).with_timezone(&offset);
		Ok(datetime.format(format).to_string())
	}

	#[cfg(test)]
	mod time_format_tests {
		use std::fs;

		use chrono::TimeZone as _;
		use clap::Parser as _;

		use super::format_time_in_zone;
		use crate::{find::Find, host::{AsyncUtility, Host}};

		async fn assert_out_of_range_timestamps(printf: bool) {
			for (year, year_text) in [(10000, "+10000"), (-10000, "-10000")] {
				let dir = tempfile::tempdir().unwrap();
				let file = fs::File::create(dir.path().join("dated")).unwrap();
				let Some(time) = crate::time_zone::system_time_at(
					chrono::Utc.with_ymd_and_hms(year, 1, 1, 0, 0, 0).unwrap(),
					123_456_700,
				) else {
					eprintln!("year {year}: SystemTime cannot represent it on this platform; skipping");
					continue;
				};
				let stored = match file.set_times(fs::FileTimes::new().set_modified(time)) {
					Ok(()) if file.metadata().unwrap().modified().unwrap() == time => true,
					Ok(()) => {
						eprintln!("year {year}: filesystem clamped mtime; checking formatting helper");
						false
					},
					Err(error) => {
						eprintln!("year {year}: File::set_times failed ({error}); checking formatting helper");
						false
					},
				};
				let time_zone = jiff::tz::TimeZone::get("Asia/Tokyo").unwrap();
				let (format, expected) = if printf {
					("%Y %H:%M %z", format!("{year_text} 00:00 +0000"))
				} else {
					("%b %e %H:%M", "Jan  1 00:00".to_string())
				};
				assert_eq!(format_time_in_zone(time, &time_zone, format).unwrap(), expected);
				if stored {
					let (mut host, capture) = Host::for_test_async("find", "", dir.path());
					host.set_test_var("TZ", "Asia/Tokyo");
					let args = if printf {
						vec!["find", "dated", "-printf", "%TY %TH:%TM %Tz"]
					} else {
						vec!["find", "dated", "-ls"]
					};
					let parsed = Find::try_parse_from(args).unwrap();
					assert_eq!(parsed.run(&mut host).await, 0, "{}", capture.err());
					assert_eq!(capture.err(), "");
					if printf {
						assert_eq!(capture.out(), expected);
					} else {
						assert!(capture.out().contains(&format!(" {expected} dated\n")), "{}", capture.out());
					}
				}
			}
		}

		#[tokio::test(flavor = "multi_thread")]
		async fn printf_keeps_out_of_range_timestamps() {
			assert_out_of_range_timestamps(true).await;
		}

		#[tokio::test(flavor = "multi_thread")]
		async fn ls_keeps_out_of_range_timestamps() {
			assert_out_of_range_timestamps(false).await;
		}
	}

	/// Symlink following mode.
	#[derive(Clone, Copy, Debug, Eq, PartialEq)]
	pub enum Follow {
		/// Never follow symlinks (-P; default).
		Never,
		/// Follow symlinks on root paths only (-H).
		Roots,
		/// Always follow symlinks (-L).
		Always,
	}

	impl Follow {
		/// Check whether to follow a path of the given depth.
		pub fn follow_at_depth(self, depth: usize) -> bool {
			match self {
				Self::Never => false,
				Self::Roots => depth == 0,
				Self::Always => true,
			}
		}

		/// Get metadata for a [WalkEntry].
		pub async fn metadata(self, entry: &WalkEntry) -> Result<Metadata, WalkError> {
			if self.follow_at_depth(entry.depth()) == entry.follow() {
				// Same follow flag, re-use cached metadata
				entry.metadata().await.cloned()
			} else if !entry.follow() && !entry.file_type().await.is_symlink() {
				// Not a symlink, re-use cached metadata
				entry.metadata().await.cloned()
			} else if entry.follow() && entry.file_type().await.is_symlink() {
				// Broken symlink, re-use cached metadata
				entry.metadata().await.cloned()
			} else {
				self
					.metadata_at_depth(entry.fs(), entry.path(), entry.depth())
					.await
			}
		}

		/// Get metadata for a path from the command line.
		pub async fn root_metadata(
			self,
			fs: &omp_vfs::Fs,
			path: impl AsRef<Path>,
		) -> Result<Metadata, WalkError> {
			self.metadata_at_depth(fs, path, 0).await
		}

		/// Get metadata for a path, following symlinks as necessary.
		pub async fn metadata_at_depth(
			self,
			fs: &omp_vfs::Fs,
			path: impl AsRef<Path>,
			depth: usize,
		) -> Result<Metadata, WalkError> {
			let path = path.as_ref();

			if self.follow_at_depth(depth) {
				match fs.metadata(path).await.map_err(WalkError::from) {
					Ok(meta) => return Ok(meta),
					Err(e) if !e.is_not_found() => return Err(e),
					_ => {},
				}
			}

			Ok(fs.symlink_metadata(path).await?)
		}
	}

	/// Struct holding references to outputs and any inputs that can't be derived
	/// from the file/directory info.
	pub struct MatcherIO<'a> {
		should_skip_dir: bool,
		exit_code:       i32,
		quit:            bool,
		deps:            &'a dyn Dependencies,
		host:            &'a mut Host,
	}

	impl MatcherIO<'_> {
		pub fn new<'a>(deps: &'a dyn Dependencies, host: &'a mut Host) -> MatcherIO<'a> {
			MatcherIO { should_skip_dir: false, exit_code: 0, quit: false, deps, host }
		}

		pub fn host(&mut self) -> &mut Host {
			self.host
		}

		pub fn mark_current_dir_to_be_skipped(&mut self) {
			self.should_skip_dir = true;
		}

		#[must_use]
		pub fn should_skip_current_dir(&self) -> bool {
			self.should_skip_dir
		}

		pub fn set_exit_code(&mut self, code: i32) {
			self.exit_code = code;
		}

		#[must_use]
		pub fn exit_code(&self) -> i32 {
			self.exit_code
		}

		pub fn quit(&mut self) {
			self.quit = true;
		}

		#[must_use]
		pub fn should_quit(&self) -> bool {
			self.quit
		}

		#[must_use]
		pub fn now(&self) -> SystemTime {
			self.deps.now()
		}
	}

	/// A basic interface that can be used to determine whether a directory entry
	/// is what's being searched for. To a first order approximation, find consists
	/// of building a chain of Matcher objects, and then walking a directory tree,
	/// passing each entry to the chain of Matchers.
	#[async_trait::async_trait]
	pub trait Matcher: Send + Sync + 'static {
		/// Boxes this matcher as a trait object.
		fn into_box(self) -> Box<dyn Matcher>
		where
			Self: Sized,
		{
			Box::new(self)
		}

		/// Answers without any I/O when the predicate and everything it needs
		/// are already at hand; `None` defers to [`Matcher::matches`]. Only
		/// matchers without side effects answer here, so evaluating one twice
		/// is harmless.
		fn eval_pure(&self, _entry: &WalkEntry, _matcher_io: &mut MatcherIO) -> Option<bool> {
			None
		}

		/// Returns whether the given file matches the object's predicate.
		async fn matches(&self, entry: &WalkEntry, matcher_io: &mut MatcherIO) -> bool;

		/// Returns whether the matcher has any side-effects (e.g. executing a
		/// command, deleting a file). Iff no such matcher exists in the chain, then
		/// the filename will be printed to stdout. While this is a compile-time
		/// fact for most matchers, it's run-time for matchers that contain a
		/// collection of sub-Matchers.
		fn has_side_effects(&self) -> bool {
			// most matchers don't have side-effects, so supply a default implementation.
			false
		}

		/// Notification that find is leaving a given directory.
		async fn finished_dir(&self, _finished_directory: &Path, _matcher_io: &mut MatcherIO) {}

		/// Notification that find has finished processing all directories -
		/// allowing for any cleanup that isn't suitable for destructors (e.g.
		/// blocking calls, I/O etc.)
		async fn finished(&self, _matcher_io: &mut MatcherIO) {}
	}

	impl<'a> dyn Matcher + 'a {
		/// Evaluates the matcher, answering synchronously when it can.
		pub async fn eval(&self, entry: &WalkEntry, matcher_io: &mut MatcherIO<'_>) -> bool {
			match self.eval_pure(entry, matcher_io) {
				Some(matched) => matched,
				None => self.matches(entry, matcher_io).await,
			}
		}
	}

	#[async_trait::async_trait]
	impl Matcher for Box<dyn Matcher> {
		fn into_box(self) -> Box<dyn Matcher> {
			self
		}

		fn eval_pure(&self, entry: &WalkEntry, matcher_io: &mut MatcherIO) -> Option<bool> {
			(**self).eval_pure(entry, matcher_io)
		}

		async fn matches(&self, entry: &WalkEntry, matcher_io: &mut MatcherIO) -> bool {
			(**self).matches(entry, matcher_io).await
		}

		fn has_side_effects(&self) -> bool {
			(**self).has_side_effects()
		}

		async fn finished_dir(&self, finished_directory: &Path, matcher_io: &mut MatcherIO) {
			(**self).finished_dir(finished_directory, matcher_io).await;
		}

		async fn finished(&self, matcher_io: &mut MatcherIO) {
			(**self).finished(matcher_io).await;
		}
	}

	/// Writes `bytes` to `file`, or to find's shared stdout when there is no file;
	/// `flush` flushes the destination afterwards.
	async fn write_output(
		deps: &dyn Dependencies,
		file: Option<&File>,
		bytes: &[u8],
		flush: bool,
	) -> io::Result<()> {
		match file {
			Some(file) => {
				file.write_all_async(bytes).await?;
				if flush {
					file.flush_async().await?;
				}
				Ok(())
			},
			None => {
				let mut out = deps.get_output().lock().unwrap_or_else(PoisonError::into_inner);
				out.write_all(bytes)?;
				if flush {
					out.flush()?;
				}
				Ok(())
			},
		}
	}

	#[derive(Debug, Eq, PartialEq)]
	pub enum ComparableValue {
		MoreThan(u64),
		EqualTo(u64),
		LessThan(u64),
	}

	impl ComparableValue {
		fn matches(&self, value: u64) -> bool {
			match *self {
				Self::MoreThan(limit) => value > limit,
				Self::EqualTo(limit) => value == limit,
				Self::LessThan(limit) => value < limit,
			}
		}

		/// same as matches, but takes a signed value
		fn imatches(&self, value: i64) -> bool {
			match *self {
				Self::MoreThan(limit) => value >= 0 && (value as u64) > limit,
				Self::EqualTo(limit) => value >= 0 && (value as u64) == limit,
				Self::LessThan(limit) => value < 0 || (value as u64) < limit,
			}
		}
	}

	/// Builds a single `AndMatcher` containing the Matcher objects corresponding
	/// to the passed in predicate arguments.
	pub async fn build_top_level_matcher(
		args: &[&str],
		config: &mut Config,
		now: SystemTime,
		host: &mut Host,
	) -> Result<Box<dyn Matcher>, Box<dyn Error>> {
		let (_, top_level_matcher) = build_matcher_tree(args, config, 0, false, now, host).await?;

		// if the matcher doesn't have any side-effects, then we default to printing
		if !top_level_matcher.has_side_effects() {
			let mut new_and_matcher = AndMatcherBuilder::new();
			new_and_matcher.new_and_condition(top_level_matcher);
			new_and_matcher.new_and_condition(Printer::new(PrintDelimiter::Newline, None));
			return Ok(new_and_matcher.build());
		}
		Ok(top_level_matcher)
	}

	/// Helper function for `build_matcher_tree`.
	fn are_more_expressions(args: &[&str], index: usize) -> bool {
		(index < args.len() - 1) && args[index + 1] != ")"
	}

	fn convert_arg_to_number(
		option_name: &str,
		value_as_string: &str,
	) -> Result<usize, Box<dyn Error>> {
		match value_as_string.parse::<usize>() {
			Ok(val) => Ok(val),
			_ => Err(From::from(format!(
				"Expected a positive decimal integer argument to {option_name}, but got \
				 `{value_as_string}'"
			))),
		}
	}

	/// Parses a decimal count, using the first sign for comparison and allowing a second sign.
	fn parse_comparable_prefix(value: &str) -> Option<(ComparableValue, &str)> {
		let unsigned = value.strip_prefix(['+', '-']).unwrap_or(value);
		let digits = unsigned.strip_prefix(['+', '-']).unwrap_or(unsigned);
		let end = digits.as_bytes().iter().take_while(|b| b.is_ascii_digit()).count();
		let (number, suffix) = digits.split_at(end);
		let val = number.parse().ok()?;
		let comparison = match value.as_bytes()[0] {
			b'+' => ComparableValue::MoreThan(val),
			b'-' => ComparableValue::LessThan(val),
			_ => ComparableValue::EqualTo(val),
		};
		Some((comparison, suffix))
	}

	/// Parses an entire optionally signed count such as `+10`.
	fn convert_arg_to_comparable_value(
		option_name: &str,
		value_as_string: &str,
	) -> Result<ComparableValue, Box<dyn Error>> {
		if let Some((comparison, "")) = parse_comparable_prefix(value_as_string) {
			return Ok(comparison);
		}
		Err(From::from(format!(
			"Expected a decimal integer (with optional + or - prefix) argument to {option_name}, but \
				 got `{value_as_string}'"
		)))
	}

	/// Parses the first optionally signed count and its suffix on the final line.
	fn convert_arg_to_comparable_value_and_suffix<'a>(
		option_name: &str,
		value_as_string: &'a str,
	) -> Result<(ComparableValue, &'a str), Box<dyn Error>> {
		let line = value_as_string.rsplit_once('\n').map_or(value_as_string, |(_, line)| line);
		let bytes = line.as_bytes();
		if let Some(digit) = bytes.iter().position(u8::is_ascii_digit) {
			let mut start = digit;
			while start > digit.saturating_sub(2) && matches!(bytes[start - 1], b'+' | b'-') {
				start -= 1;
			}
			if let Some(value) = parse_comparable_prefix(&line[start..]) {
				return Ok(value);
			}
		}
		Err(From::from(format!(
			"Expected a decimal integer (with optional + or - prefix) and (optional suffix) argument to \
				 {option_name}, but got `{value_as_string}'"
		)))
	}

	/// Parse a `-newerXt` reference time into milliseconds since the epoch.
	fn parse_date_str_to_timestamps(date_str: &str, now: &jiff::Zoned) -> Option<i64> {
		if let Ok((parsed, _)) = crate::date_parser::parse_date(date_str, now) {
			return Some(parsed.timestamp().as_millisecond());
		}

		// Preserve absolute forms previously accepted by find.
		if let Some(epoch) = date_str.strip_prefix('@')
			&& let Ok(seconds) = epoch.parse::<f64>()
		{
			return Some((seconds * 1000.0) as i64);
		}

		if let Ok(datetime) = DateTime::parse_from_rfc3339(date_str) {
			return Some(datetime.timestamp_millis());
		}

		let naive = NaiveDate::parse_from_str(date_str, "%Y-%m-%d")
			.ok()
			.and_then(|date| date.and_hms_opt(0, 0, 0))
			.or_else(|| NaiveDateTime::parse_from_str(date_str, "%Y-%m-%d %H:%M:%S").ok())
			.or_else(|| NaiveDateTime::parse_from_str(date_str, "%Y-%m-%dT%H:%M:%S").ok())
			.or_else(|| NaiveDateTime::parse_from_str(date_str, "%Y-%m-%d %H:%M").ok())
			.or_else(|| NaiveDateTime::parse_from_str(date_str, "%Y-%m-%dT%H:%M").ok());
		let naive = if let Some(naive) = naive {
			naive
		} else {
			let regex_pattern =
				r"^(?P<month_day>\w{3} \d{2})?(?:, (?P<year>\d{4}))?(?: (?P<time>\d{2}:\d{2}:\d{2}))?$";
			let re = Regex::new(regex_pattern).ok()?;
			let captures = re.captures(date_str)?;
			let month_day = captures
				.get(1)
				.map_or_else(|| now.strftime("%b %d").to_string(), |m| m.as_str().to_string());
			// If no year input.
			let year = captures
				.get(2)
				.map_or(i32::from(now.year()), |m| m.as_str().parse().unwrap());
			// If the user does not enter a specific time, it will be filled with 0
			let time_str = captures.get(3).map_or("00:00:00", |m| m.as_str());
			let date_time_str = format!("{month_day}, {year} {time_str}");
			NaiveDateTime::parse_from_str(&date_time_str, "%b %d, %Y %H:%M:%S").ok()?
		};
		if !(-9999..=9999).contains(&naive.year()) {
			return Some(naive.and_utc().timestamp_millis());
		}
		let datetime = jiff::civil::DateTime::new(
			naive.year() as i16,
			naive.month() as i8,
			naive.day() as i8,
			naive.hour() as i8,
			naive.minute() as i8,
			naive.second() as i8,
			0,
		).ok()?;
		let timestamp = now.time_zone().to_ambiguous_timestamp(datetime);
		// Preserve chrono's earliest-fold choice and rejection of nonexistent times.
		if matches!(timestamp.offset(), jiff::tz::AmbiguousOffset::Gap { .. }) {
			None
		} else {
			Some(timestamp.earlier().ok()?.as_millisecond())
		}
	}

	/// Parses `-newerXY` time selectors or the `-anewer`, `-cnewer` and `-newer` aliases.
	fn parse_str_to_newer_args(input: &str) -> Option<(&str, &str)> {
		match input {
			"-newer" => return Some(("m", "m")),
			"-anewer" => return Some(("a", "m")),
			"-cnewer" => return Some(("c", "m")),
			_ => {},
		}
		for at in memchr::memmem::find_iter(input.as_bytes(), b"-newer") {
			let start = at + b"-newer".len();
			if let Some([b'a' | b'B' | b'c' | b'm', b'a' | b'B' | b'c' | b'm' | b't']) =
				input.as_bytes().get(start..start + 2)
			{
				return Some((&input[start..start + 1], &input[start + 1..start + 2]));
			}
		}
		None
	}

	/// Creates a file if it doesn't exist.
	/// If it does exist, it will be overwritten.
	///
	/// A handle clone is kept in `config` so the file is explicitly closed (and
	/// write-back failures reported) once the whole search finishes.
	async fn get_or_create_file(
		path: &str,
		config: &mut Config,
		host: &Host,
	) -> Result<File, Box<dyn Error>> {
		let file = host.vfs().create(host.resolve(path)).await?;
		config.output_files.push((path.to_string(), file.try_clone()?));
		Ok(file)
	}

	/// The main "translate command-line args into a matcher" function. Will call
	/// itself recursively if it encounters an opening bracket. A successful return
	/// consists of a tuple containing the new index into the args array to use (if
	/// called recursively) and the resulting matcher.
	async fn build_matcher_tree(
		args: &[&str],
		config: &mut Config,
		arg_index: usize,
		mut expecting_bracket: bool,
		now: SystemTime,
		host: &mut Host,
	) -> Result<(usize, Box<dyn Matcher>), Box<dyn Error>> {
		let mut top_level_matcher = ListMatcherBuilder::new();

		let mut regex_type = regex::RegexType::default();

		// can't use getopts for a variety or reasons:
		// order of arguments is important
		// arguments can start with + as well as -
		// multiple-character flags don't start with a double dash
		let mut i = arg_index;
		let mut invert_next_matcher = false;
		while i < args.len() {
			let possible_submatcher = match args[i] {
				"-print" => Some(Printer::new(PrintDelimiter::Newline, None).into_box()),
				"-print0" => Some(Printer::new(PrintDelimiter::Null, None).into_box()),
				"-printf" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(Printf::new(args[i], None, shell_time_zone(host))?.into_box())
				},
				"-fprint" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;

					let file = get_or_create_file(args[i], config, host).await?;
					Some(Printer::new(PrintDelimiter::Newline, Some(file)).into_box())
				},
				"-fprintf" => {
					if i >= args.len() - 2 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}

					// Action: -fprintf file format
					// Args + 1: output file path
					// Args + 2: format string
					i += 1;
					let file = get_or_create_file(args[i], config, host).await?;
					i += 1;
					Some(Printf::new(args[i], Some(file), shell_time_zone(host))?.into_box())
				},
				"-fprint0" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;

					let file = get_or_create_file(args[i], config, host).await?;
					Some(Printer::new(PrintDelimiter::Null, Some(file)).into_box())
				},
				"-ls" => Some(Ls::new(None, shell_time_zone(host)).into_box()),
				"-fls" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;

					let file = get_or_create_file(args[i], config, host).await?;
					Some(Ls::new(Some(file), shell_time_zone(host)).into_box())
				},
				"-true" => Some(TrueMatcher.into_box()),
				"-false" => Some(FalseMatcher.into_box()),
				"-lname" | "-ilname" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(LinkNameMatcher::new(args[i], args[i - 1].starts_with("-i")).into_box())
				},
				"-name" | "-iname" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(NameMatcher::new(args[i], args[i - 1].starts_with("-i")).into_box())
				},
				"-path" | "-ipath" | "-wholename" | "-iwholename" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(PathMatcher::new(args[i], args[i - 1].starts_with("-i")).into_box())
				},
				"-readable" => Some(AccessMatcher::Readable.into_box()),
				"-regextype" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					regex_type = regex::RegexType::from_str(args[i])?;
					Some(TrueMatcher.into_box())
				},
				"-regex" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(RegexMatcher::new(regex_type, args[i], false)?.into_box())
				},
				"-iregex" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(RegexMatcher::new(regex_type, args[i], true)?.into_box())
				},
				"-type" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(TypeMatcher::new(args[i])?.into_box())
				},
				"-xtype" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(XtypeMatcher::new(args[i])?.into_box())
				},
				"-fstype" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(FileSystemMatcher::new(args[i].to_string()).into_box())
				},
				"-delete" => {
					// -delete implicitly requires -depth
					config.depth_first = true;
					Some(DeleteMatcher::new().into_box())
				},
				"-newer" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(NewerMatcher::new(args[i], config.follow, host).await?.into_box())
				},
				"-mtime" | "-atime" | "-ctime" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let file_time_type = match args[i] {
						"-atime" => FileTimeType::Accessed,
						"-ctime" => FileTimeType::Changed,
						"-mtime" => FileTimeType::Modified,
						// This shouldn't be possible. We've already checked the value
						// is one of those three values.
						_ => unreachable!("Encountered unexpected value {}", args[i]),
					};
					let days = convert_arg_to_comparable_value(args[i], args[i + 1])?;
					i += 1;
					Some(FileTimeMatcher::new(file_time_type, days, config.today_start, shell_time_zone(host)).into_box())
				},
				"-amin" | "-cmin" | "-mmin" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let file_time_type = match args[i] {
						"-amin" => FileTimeType::Accessed,
						"-cmin" => FileTimeType::Changed,
						"-mmin" => FileTimeType::Modified,
						_ => unreachable!("Encountered unexpected value {}", args[i]),
					};
					let minutes = convert_arg_to_comparable_value(args[i], args[i + 1])?;
					i += 1;
					Some(FileAgeRangeMatcher::new(file_time_type, minutes, config.today_start, shell_time_zone(host)).into_box())
				},
				"-size" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let (size, unit) = convert_arg_to_comparable_value_and_suffix(args[i], args[i + 1])?;
					i += 1;
					Some(SizeMatcher::new(size, unit)?.into_box())
				},
				"-empty" => Some(EmptyMatcher::new().into_box()),
				"-exec" | "-execdir" => {
					let mut arg_index = i + 1;
					while arg_index < args.len()
						&& args[arg_index] != ";"
						&& (args[arg_index - 1] != "{}" || args[arg_index] != "+")
					{
						arg_index += 1;
					}
					let required_arg = if arg_index < args.len() && args[arg_index] == "+" {
						3
					} else {
						2
					};
					if arg_index < i + required_arg || arg_index == args.len() {
						// at the minimum we need the executable and the ';'
						// or the executable and the '{} +'
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let expression = args[i];
					let executable = args[i + 1];
					let exec_args = &args[i + 2..arg_index];
					i = arg_index;
					match args[arg_index] {
						";" => Some(
							SingleExecMatcher::new(executable, exec_args, expression == "-execdir")?
								.into_box(),
						),
						"+" => {
							if exec_args.iter().filter(|x| matches!(**x, "{}")).count() == 1 {
								Some(
									MultiExecMatcher::new(
										executable,
										&exec_args[0..exec_args.len() - 1],
										expression == "-execdir",
									)?
									.into_box(),
								)
							} else {
								return Err(From::from(
									"Only one instance of {} is supported with -execdir ... +",
								));
							}
						},
						_ => unreachable!("Encountered unexpected value {}", args[arg_index]),
					}
				},
				#[cfg(unix)]
				"-inum" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let inum = convert_arg_to_comparable_value(args[i], args[i + 1])?;
					i += 1;
					Some(InodeMatcher::new(inum).into_box())
				},
				#[cfg(not(unix))]
				"-inum" => {
					return Err(From::from("Inode numbers are not available on this platform"));
				},
				#[cfg(unix)]
				"-links" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let inum = convert_arg_to_comparable_value(args[i], args[i + 1])?;
					i += 1;
					Some(LinksMatcher::new(inum).into_box())
				},
				#[cfg(not(unix))]
				"-links" => {
					return Err(From::from("Link counts are not available on this platform"));
				},
				"-samefile" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					let path = args[i];
					let matcher = SameFileMatcher::new(path, config.follow, host)
						.await
						.map_err(|e| format!("{path}: {e}"))?;
					Some(matcher.into_box())
				},
				"-user" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}

					let user = args[i + 1];

					if user.is_empty() {
						return Err(From::from("The argument to -user should not be empty"));
					}

					i += 1;
					let matcher = UserMatcher::from_user_name(user)
						.or_else(|| Some(UserMatcher::from_uid(user.parse::<u32>().ok()?)))
						.ok_or_else(|| format!("{user} is not the name of a known user"))?;
					Some(matcher.into_box())
				},
				"-nouser" => Some(NoUserMatcher {}.into_box()),
				"-uid" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					// check if the argument is a number
					let uid = convert_arg_to_comparable_value(args[i], args[i + 1])?;
					i += 1;
					Some(UserMatcher::from_comparable(uid).into_box())
				},
				"-group" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}

					let group = args[i + 1];

					if group.is_empty() {
						return Err(From::from("Argument to -group is empty, but should be a group name"));
					}

					i += 1;
					let matcher = GroupMatcher::from_group_name(group)
						.or_else(|| Some(GroupMatcher::from_gid(group.parse::<u32>().ok()?)))
						.ok_or_else(|| format!("{group} is not the name of an existing group"))?;
					Some(matcher.into_box())
				},
				"-nogroup" => Some(NoGroupMatcher {}.into_box()),
				"-gid" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					// check if the argument is a number
					let gid = convert_arg_to_comparable_value(args[i], args[i + 1])?;
					i += 1;
					Some(GroupMatcher::from_comparable(gid).into_box())
				},
				"-executable" => Some(AccessMatcher::Executable.into_box()),
				"-perm" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					i += 1;
					Some(PermMatcher::new(args[i])?.into_box())
				},
				"-prune" => Some(PruneMatcher::new().into_box()),
				"-quit" => Some(QuitMatcher.into_box()),
				"-writable" => Some(AccessMatcher::Writable.into_box()),
				"-not" | "!" => {
					if !are_more_expressions(args, i) {
						return Err(From::from(format!("expected an expression after {}", args[i])));
					}
					invert_next_matcher = !invert_next_matcher;
					None
				},
				"-and" | "-a" => {
					if !are_more_expressions(args, i) {
						return Err(From::from(format!("expected an expression after {}", args[i])));
					}
					top_level_matcher.check_new_and_condition()?;
					None
				},
				"-or" | "-o" => {
					if !are_more_expressions(args, i) {
						return Err(From::from(format!("expected an expression after {}", args[i])));
					}
					top_level_matcher.new_or_condition(args[i])?;
					None
				},
				"," => {
					if !are_more_expressions(args, i) {
						return Err(From::from(format!("expected an expression after {}", args[i])));
					}
					top_level_matcher.new_list_condition()?;
					None
				},
				"(" => {
					let (new_arg_index, sub_matcher) =
						Box::pin(build_matcher_tree(args, config, i + 1, true, now, host)).await?;
					i = new_arg_index;
					Some(sub_matcher)
				},
				")" => {
					if !expecting_bracket {
						return Err(From::from(
							"invalid expression: expected expression before closing parentheses ')'.",
						));
					}

					let bracket = args[i - 1];
					if bracket == "(" {
						return Err(From::from("invalid expression; empty parentheses are not allowed."));
					}

					return Ok((i, top_level_matcher.build()));
				},
				"-follow" => {
					// This option affects multiple matchers.
					// 1. It will use noleaf by default. (but -noleaf No change of behavior)
					// Unless -L or -H is specified:
					// 2. changes the behaviour of the -newer predicate.
					// 3. consideration applies to -newerXY, -anewer and -cnewer
					// 4. -type predicate will always match against the type of the file that a
					//    symbolic link points to rather than the link itself.
					//
					// 5. causes the -lname and -ilname predicates always to return false. (unless
					//    they happen to match broken symbolic links)
					config.follow = Follow::Always;
					config.no_leaf_dirs = true;
					Some(TrueMatcher.into_box())
				},
				"-daystart" => {
					config.today_start = true;
					Some(TrueMatcher.into_box())
				},
				"-noleaf" => {
					// No change of behavior
					config.no_leaf_dirs = true;
					Some(TrueMatcher.into_box())
				},
				"-d" | "-depth" => {
					// TODO add warning if it appears after actual testing criterion
					config.depth_first = true;
					Some(TrueMatcher.into_box())
				},
				"-mount" | "-xdev" => {
					// TODO add warning if it appears after actual testing criterion
					config.same_file_system = true;
					Some(TrueMatcher.into_box())
				},
				"-sorted" => {
					// TODO add warning if it appears after actual testing criterion
					config.sorted_output = true;
					Some(TrueMatcher.into_box())
				},
				"-allow-root" => {
					config.allow_root = true;
					Some(TrueMatcher.into_box())
				},
				"-maxdepth" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					config.max_depth = convert_arg_to_number(args[i], args[i + 1])?;
					i += 1;
					Some(TrueMatcher.into_box())
				},
				"-mindepth" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					config.min_depth = convert_arg_to_number(args[i], args[i + 1])?;
					i += 1;
					Some(TrueMatcher.into_box())
				},
				"-help" | "--help" => {
					config.help_requested = true;
					None
				},
				"-version" | "--version" => {
					config.version_requested = true;
					None
				},
				"-files0-from" => {
					if i >= args.len() - 1 {
						return Err(From::from(format!("missing argument to {}", args[i])));
					}
					let _ = config.files0_argument.insert(args[i + 1].to_string());
					i += 1;
					Some(TrueMatcher.into_box())
				},

				_ => {
					match parse_str_to_newer_args(args[i]) {
						Some((x_option, y_option)) => {
							if i >= args.len() - 1 {
								return Err(From::from(format!("missing argument to {}", args[i])));
							}
							#[cfg(target_os = "linux")]
							if x_option == "B" {
								return Err(From::from(
									"find: This system does not provide a way to find the birth time of a \
									 file.",
								));
							}
							if y_option == "t" {
								let time = args[i + 1];
								let newer_time_type = NewerOptionType::from_str(x_option);
								// Convert args to unix timestamps. (expressed in numeric types)
								let comparable_time = jiff::Timestamp::try_from(now).ok().and_then(|now| {
									parse_date_str_to_timestamps(time, &now.to_zoned(shell_time_zone(host)))
								});
								let Some(comparable_time) = comparable_time else {
									return Err(From::from(format!(
										"find: I cannot figure out how to interpret ‘{}’ as a date or time",
										args[i + 1]
									)));
								};
								i += 1;
								Some(NewerTimeMatcher::new(newer_time_type, comparable_time).into_box())
							} else {
								let file_path = args[i + 1];
								i += 1;
								Some(
									NewerOptionMatcher::new(x_option, y_option, file_path, host)
										.await?
										.into_box(),
								)
							}
						},
						None => return Err(From::from(format!("Unrecognized flag: '{}'", args[i]))),
					}
				},
			};
			i += 1;
			if config.help_requested || config.version_requested {
				// Ignore anything, even invalid expressions, after -help/-version
				expecting_bracket = false;
				break;
			}
			if let Some(submatcher) = possible_submatcher {
				if invert_next_matcher {
					top_level_matcher.new_and_condition(NotMatcher::new(submatcher));
					invert_next_matcher = false;
				} else {
					top_level_matcher.new_and_condition(submatcher);
				}
			}
		}
		if expecting_bracket {
			return Err(From::from(
				"invalid expression; I was expecting to find a ')' somewhere but did not see one.",
			));
		}
		if config.files0_argument.is_some() {
			parse_files0_args(config, host).await?;
		}
		Ok((i, top_level_matcher.build()))
	}

	// https://www.gnu.org/software/findutils/manual/html_node/find_html/Starting-points.html
	// This allows users to take the entry point for find from stdin (eg. pipe) or
	// from a text file. eg. dummy | find -files0-from -
	// eg. find -files0-from rust.txt -name "cargo"
	async fn parse_files0_args(config: &mut Config, host: &mut Host) -> Result<(), Box<dyn Error>> {
		let mode = config.files0_argument.as_ref().unwrap();
		let mut buffer = Vec::new();
		let new_paths = config.new_paths.insert(Vec::new());

		if mode == "-" {
			host.read_stdin_to_end(&mut buffer, usize::MAX).await?;
		} else {
			buffer = host
				.vfs()
				.read(host.resolve(mode))
				.await
				.map_err(|e| format!("cannot open '{}' for reading: {}", mode, e))?;
		}

		let mut buffer_split: Vec<&[u8]> = buffer.split(|&b| b == 0).collect();
		// if the pipe/file ends with ASCII NULL
		if buffer_split.last().is_some_and(|s| s.is_empty()) {
			buffer_split.remove(buffer_split.len() - 1);
		}

		let mut string_segments: Vec<String> = buffer_split
			.iter()
			.filter_map(|s| std::str::from_utf8(s).ok())
			.map(|s| s.to_string())
			.collect();
		// empty starting point checker
		if string_segments.iter().any(|s| s.is_empty()) {
			let _ = writeln!(host.stderr, "find: invalid zero-length file name");
			// remove the empty ones so as to avoid file not found error
			string_segments.retain(|s| !s.is_empty());
		}

		new_paths.extend(string_segments);
		Ok(())
	}
}

use std::{
	error::Error,
	io::Write,
	path::{Path, PathBuf},
	sync::{Arc, Mutex, PoisonError},
	time::SystemTime,
};

use clap::{Arg, ArgAction, ArgMatches, Command, builder::OsStringValueParser};

use crate::{
	host::{AsyncUtility, Host, matches_parser},
	root_guard,
};
use matchers::{Follow, WalkEntry};

/// `find`'s spelling of the [`root_guard`] escape hatches.
const ROOT_FLAGS: root_guard::Flags = root_guard::Flags { allow: "-allow-root", depth: Some("-maxdepth") };

pub struct Config {
	same_file_system:  bool,
	depth_first:       bool,
	min_depth:         usize,
	max_depth:         usize,
	sorted_output:     bool,
	help_requested:    bool,
	version_requested: bool,
	today_start:       bool,
	no_leaf_dirs:      bool,
	follow:            Follow,
	new_paths:         Option<Vec<String>>,
	/// `-allow-root`: permits walking a filesystem root deeper than
	/// [`root_guard::SHALLOW_DEPTH`], which [`run_find`] otherwise refuses.
	allow_root:        bool,
	files0_argument:   Option<String>,
	/// `-fprint`/`-fprintf`/`-fprint0`/`-fls` outputs, closed after the search.
	output_files:      Vec<(String, omp_vfs::File)>,
}

impl Default for Config {
	fn default() -> Self {
		Self {
			same_file_system:  false,
			depth_first:       false,
			min_depth:         0,
			max_depth:         usize::MAX,
			sorted_output:     false,
			help_requested:    false,
			version_requested: false,
			today_start:       false,
			// Directory information and traversal are handled by omp_xfs,
			// and this configuration field exists as a compatibility item for
			// GNU findutils.
			no_leaf_dirs:      false,
			follow:            Follow::Never,
			new_paths:         None, // This option exclusively for -files0-from argument.
			files0_argument:   None, //This option also is used for file0-from
			allow_root:        false,
			output_files:      Vec::new(),
		}
	}
}

/// Trait that encapsulates various dependencies (output, clocks, etc.) that we
/// might want to fake out for unit tests.
pub trait Dependencies: Send + Sync {
	fn get_output(&self) -> &Mutex<dyn Write + Send>;
	fn now(&self) -> SystemTime;
}

/// Struct that holds the dependencies we use when run as the real executable.
struct StandardDependencies {
	output: Arc<Mutex<dyn Write + Send>>,
	now:    SystemTime,
}

impl StandardDependencies {
	#[must_use]
	fn new(host: &Host) -> Self {
		// Line-buffered on pipes (one write per printed path), block-buffered
		// for files, and shared with stderr under 2>&1 so diagnostics stay in
		// order.
		Self { output: Arc::new(Mutex::new(host.stdout_writer())), now: SystemTime::now() }
	}
}


impl Dependencies for StandardDependencies {
	fn get_output(&self) -> &Mutex<dyn Write + Send> {
		self.output.as_ref()
	}

	fn now(&self) -> SystemTime {
		self.now
	}
}

/// The result of parsing the command-line arguments into useful forms.
struct ParsedInfo {
	matcher: Box<dyn self::matchers::Matcher>,
	paths:   Vec<String>,
	config:  Config,
}

/// Function to generate a `ParsedInfo` from the strings supplied on the
/// command-line.
async fn parse_args(args: &[&str], now: SystemTime, host: &mut Host) -> Result<ParsedInfo, Box<dyn Error>> {
	let mut paths = vec![];
	let mut i = 0;
	let mut config = Config::default();
	let mut extended_regex = false;

	while i < args.len() {
		match args[i] {
			"-O0" | "-O1" | "-O2" | "-O3" => {
				// GNU find optimization level flag (ignored)
			},
			"-H" => config.follow = Follow::Roots,
			"-L" => config.follow = Follow::Always,
			"-P" => config.follow = Follow::Never,
			// BSD find leading flags (macOS muscle memory).
			"-E" => extended_regex = true,
			// -x is the BSD spelling of -xdev.
			"-x" => config.same_file_system = true,
			// -s sorts output lexicographically.
			"-s" => config.sorted_output = true,
			"--" => {
				// End of flags
				i += 1;
				break;
			},
			_ => break,
		}

		i += 1;
	}

	let paths_start = i;
	while i < args.len()
		&& (args[i] == "-" || !args[i].starts_with('-'))
		&& args[i] != "!"
		&& args[i] != "("
	{
		paths.push(args[i].to_string());
		i += 1;
	}
	if i == paths_start {
		paths.push(".".to_string());
	}
	let matcher = if extended_regex {
		// BSD -E selects POSIX extended regular expressions; GNU spells that
		// -regextype posix-extended, which must precede any -regex/-iregex.
		let mut expression = Vec::with_capacity(args.len() - i + 2);
		expression.extend(["-regextype", "posix-extended"]);
		expression.extend_from_slice(&args[i..]);
		matchers::build_top_level_matcher(&expression, &mut config, now, host).await?
	} else {
		matchers::build_top_level_matcher(&args[i..], &mut config, now, host).await?
	};
	if let Some(new_paths) = &config.new_paths {
		if paths.len() == 1 && paths[0] == "." {
			paths = new_paths.to_vec();
		} else {
			return Err(From::from(format!(
				"extra operand '{}'\nfile operands cannot be combined with -files0-from",
				paths[0]
			)));
		}
	}
	Ok(ParsedInfo { matcher, paths, config })
}

#[allow(clippy::too_many_arguments)]
async fn apply_find_entry(
	mut entry: WalkEntry,
	rel: &[u8],
	operand: &Path,
	resolved_root: &Path,
	deps: &dyn Dependencies,
	host: &mut Host,
	matcher: &dyn matchers::Matcher,
	current_dir: &mut Option<PathBuf>,
	ret: &mut i32,
) -> (bool, bool) {
	entry.set_display_rel(operand, resolved_root, rel);
	let mut matcher_io = matchers::MatcherIO::new(deps, host);

	// Allocated only when the directory changes, not for every entry. Every
	// path comes from one walk, so the same directory is spelled the same.
	let new_dir = omp_vfs::parent_path(entry.path());
	if new_dir.map(Path::as_os_str) != current_dir.as_deref().map(Path::as_os_str) {
		if let Some(dir) = current_dir.take() {
			matcher.finished_dir(dir.as_path(), &mut matcher_io).await;
		}
		*current_dir = new_dir.map(Path::to_path_buf);
	}

	matcher.eval(&entry, &mut matcher_io).await;
	match matcher_io.exit_code() {
		0 => {},
		code => *ret = code,
	}
	(matcher_io.should_quit(), matcher_io.should_skip_current_dir())
}

async fn finish_find_walk(
	deps: &dyn Dependencies,
	host: &mut Host,
	matcher: &dyn matchers::Matcher,
	current_dir: &mut Option<PathBuf>,
	ret: &mut i32,
) {
	let mut matcher_io = matchers::MatcherIO::new(deps, host);
	if let Some(dir) = current_dir.take() {
		matcher.finished_dir(dir.as_path(), &mut matcher_io).await;
	}
	matcher.finished(&mut matcher_io).await;
	// This is implemented for exec +.
	match matcher_io.exit_code() {
		0 => {},
		code => *ret = code,
	}
}

fn find_tree_options(config: &Config) -> omp_xfs::walk::TreeOptions {
	omp_xfs::walk::TreeOptions {
		hidden: true,
		follow: match config.follow {
			Follow::Never => omp_xfs::walk::Follow::Never,
			Follow::Roots => omp_xfs::walk::Follow::Roots,
			Follow::Always => omp_xfs::walk::Follow::Always,
		},
		order: if config.sorted_output {
			omp_xfs::walk::Order::Names
		} else {
			omp_xfs::walk::Order::Listing
		},
		emit_root: true,
		min_depth: config.min_depth,
		max_depth: (config.max_depth != usize::MAX).then_some(config.max_depth),
		contents_first: config.depth_first,
		same_file_system: config.same_file_system,
		..omp_xfs::walk::TreeOptions::default()
	}
}

async fn process_dir_walk_request(
	config: &Config,
	deps: &dyn Dependencies,
	host: &mut Host,
	matcher: &dyn matchers::Matcher,
	quit: &mut bool,
	resolved_root: &Path,
	operand: &Path,
) -> i32 {
	let fs = Arc::new(host.vfs());
	let layer = omp_xfs::Fs::new(&fs, resolved_root);
	let mut current_dir = None;
	let mut ret = 0;
	let tree_options = find_tree_options(config);
	match omp_xfs::walk::Tree::new(&layer, resolved_root, &tree_options).await {
		Err(omp_xfs::walk::WalkError::Root { path, error }) => {
			ret = 1;
			let _ = writeln!(host.stderr, "Error: {}: {error}", path.display());
		},
		Ok(mut tree) => {
			let mut pace = host.output_pace();
			while let Some(event) = tree.next().await {
				match event {
					omp_xfs::walk::Event::Entry(entry) => {
						let walk_entry =
							WalkEntry::new(Arc::clone(&fs), entry.abs.to_path_buf(), entry.depth, config.follow)
								.with_listed_type(entry.file_type);
						let (should_quit, should_skip_current_dir) = apply_find_entry(
							walk_entry,
							entry.path,
							operand,
							resolved_root,
							deps,
							host,
							matcher,
							&mut current_dir,
							&mut ret,
						)
						.await;
						// A provider tree's next listing may wait, so its
						// output is delivered per entry.
						let _ = if layer.is_native() {
							host.pace_output(&mut pace).await
						} else {
							host.flush_output().await
						};
						if host.sigpipe_hit() {
							break;
						}
						if should_quit {
							*quit = true;
							break;
						}
						if should_skip_current_dir {
							tree.skip_dir();
						}
					},
					omp_xfs::walk::Event::Error(error) => {
						ret = 1;
						let _ = writeln!(host.stderr, "Error: {}: {}", error.path.display(), error.error);
						let _ = host.flush_output().await;
					},
				}
			}
		},
	}
	finish_find_walk(deps, host, matcher, &mut current_dir, &mut ret).await;
	ret
}

async fn process_dir(
	dir: &str,
	config: &Config,
	deps: &dyn Dependencies,
	host: &mut Host,
	matcher: &dyn matchers::Matcher,
	quit: &mut bool,
) -> i32 {
	let resolved_root = host.resolve(dir);
	let operand = Path::new(dir);
	if config.min_depth > config.max_depth {
		let mut current_dir = None;
		let mut ret = 0;
		finish_find_walk(deps, host, matcher, &mut current_dir, &mut ret).await;
		return ret;
	}
	process_dir_walk_request(config, deps, host, matcher, quit, &resolved_root, operand).await
}

async fn do_find(
	args: &[&str],
	deps: &dyn Dependencies,
	host: &mut Host,
) -> Result<i32, Box<dyn Error>> {
	let ParsedInfo { matcher, paths, mut config } = parse_args(args, deps.now(), host).await?;
	let mut ret = run_find(&*matcher, &paths, &config, deps, host).await;
	// The matchers hold the other clones of each output file; release them so
	// closing the kept clone closes the file and reports write-back errors.
	drop(matcher);
	for (name, file) in config.output_files.drain(..) {
		if let Err(error) = file.close_async().await {
			let _ = writeln!(host.stderr, "find: {name}: {error}");
			ret = 1;
		}
	}
	Ok(ret)
}

async fn run_find(
	matcher: &dyn matchers::Matcher,
	paths: &[String],
	config: &Config,
	deps: &dyn Dependencies,
	host: &mut Host,
) -> i32 {
	if config.help_requested {
		print_help(host);
		return 0;
	}
	if config.version_requested {
		print_version(host);
		return 0;
	}

	if !config.allow_root
		&& let Err(refusal) =
			root_guard::check(paths.iter().map(|path| host.resolve(path)), Some(config.max_depth), ROOT_FLAGS)
	{
		let _ = writeln!(host.stderr, "find: {refusal}");
		return 1;
	}

	let mut ret = 0;
	let mut quit = false;
	for path in paths {
		let dir_ret = process_dir(path, config, deps, host, matcher, &mut quit).await;
		if dir_ret != 0 {
			ret = dir_ret;
		}
		if quit {
			break;
		}
	}

	ret
}

fn print_help(host: &mut Host) {
	let _ = writeln!(
		&mut host.stdout,
		r"Usage: find [path...] [expression]

If no path is supplied then the current working directory is used by default.

Early alpha implementation. Currently the only expressions supported are
 -print
 -print0
 -printf
 -name case-sensitive_filename_pattern
 -lname case-sensitive_filename_pattern
 -iname case-insensitive_filename_pattern
 -ilname case-insensitive_filename_pattern
 -regextype type
 -files0-from
 -regex pattern
 -iregex pattern
 -type type_char[,type_char...]
    type_char is one of f d l b c p s w
 -size [+-]N[bcwkMGTP]
 -delete
 -prune
 -not
 -a
 -o[r]
 ,
 ()
 -true
 -false
 -maxdepth N
 -mindepth N
 -d[epth]
 -xdev
 -ctime [+-]N
 -atime [+-]N
 -mtime [+-]N
 -perm [-/+]{{octal|u=rwx,go=w}}
 -newer path_to_file
 -exec[dir] executable [args] [{{}}] [more args] ;
 -sorted
    a non-standard extension that sorts directory contents by name before
    processing them. Less efficient, but allows for deterministic output.
 -allow-root
    a non-standard extension that permits searching a filesystem root such
    as / deeper than -maxdepth 2. Without it such searches are refused: a
    whole-disk walk can take hours to days.
"
	);
}

fn print_version(host: &mut Host) {
	let _ = writeln!(host.stdout, "find (Rust) 0.8.0");
}

/// pi-uutils: BSD `find -E` compatibility (macOS muscle memory).
///
/// BSD `-E` selects POSIX extended regular expressions before the path list;
/// GNU find rejects it, but supports the equivalent `-regextype
/// posix-extended`. Rewriting is limited to otherwise-unparseable invocations:
/// a valid GNU expression may use `-E` as an operand, so it must retain its
/// existing meaning. The inserted setting starts the expression, before every
/// `-regex`/`-iregex`, because matcher construction applies the current regex
/// type as it encounters those predicates.
async fn rewrite_bsd_invocation(args: &[&str], now: SystemTime, host: &mut Host) -> Option<Vec<String>> {
	if !args.contains(&"-E") {
		return None;
	}
	let Err(error) = parse_args(args, now, host).await else {
		return None;
	};
	if !error.to_string().contains("Unrecognized flag: '-E'") {
		return None;
	}

	let mut rewritten: Vec<String> = args
		.iter()
		.filter(|arg| **arg != "-E")
		.map(|arg| (*arg).to_string())
		.collect();

	let mut i = 0;
	while i < rewritten.len() {
		match rewritten[i].as_str() {
			"-O0" | "-O1" | "-O2" | "-O3" | "-H" | "-L" | "-P" | "-x" | "-s" => i += 1,
			"--" => {
				i += 1;
				break;
			},
			_ => break,
		}
	}
	while i < rewritten.len()
		&& (rewritten[i] == "-" || !rewritten[i].starts_with('-'))
		&& rewritten[i] != "!"
		&& rewritten[i] != "("
	{
		i += 1;
	}
	rewritten.splice(i..i, ["-regextype".to_string(), "posix-extended".to_string()]);
	Some(rewritten)
}

/// Parsed `find` invocation.
pub(crate) struct Find {
	matches: ArgMatches,
}

matches_parser!(Find, app);

fn app() -> Command {
	Command::new("find").version("0.8.0").arg(
		Arg::new("args")
			.action(ArgAction::Append)
			.num_args(0..)
			.allow_hyphen_values(true)
			.trailing_var_arg(true)
			.value_parser(OsStringValueParser::new()),
	)
}

impl AsyncUtility for Find {
	const NAME: &'static str = "find";
	const RUNS_COMMANDS: bool = true;

	async fn run(self, host: &mut Host) -> i32 {
		let deps = StandardDependencies::new(host);
		let owned: Vec<String> = self
			.matches
			.get_many::<std::ffi::OsString>("args")
			.into_iter()
			.flatten()
			.map(|arg| arg.to_string_lossy().into_owned())
			.collect();
		let raw: Vec<&str> = owned.iter().map(String::as_str).collect();
		let rewritten = rewrite_bsd_invocation(&raw, deps.now(), host).await;
		let args: Vec<&str> = match &rewritten {
			Some(args) => args.iter().map(String::as_str).collect(),
			None => raw,
		};
		let code = match do_find(&args, &deps, host).await {
			Ok(code) => code,
			Err(error) => {
				let _ = deps
					.get_output()
					.lock()
					.unwrap_or_else(PoisonError::into_inner)
					.flush();
				let _ = writeln!(host.stderr, "Error: {error}");
				1
			},
		};
		// Like the per-entry writes before it, a failed stdout flush is not
		// reported.
		let _ = deps
			.get_output()
			.lock()
			.unwrap_or_else(PoisonError::into_inner)
			.flush();
		let _ = host.flush_output().await;
		code
	}
}

#[cfg(test)]
mod tests {
	use std::{fs, path::{Path, PathBuf}, time::{Duration, UNIX_EPOCH}};

	use clap::Parser as _;

	use super::Find;
	use crate::host::{AsyncUtility, Capture, Host, run_async_util};

	fn fixture() -> (tempfile::TempDir, PathBuf) {
		let dir = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(dir.path()).unwrap();
		for file in ["a.txt", "b.md", "c.rs"] {
			fs::write(root.join(file), b"x").unwrap();
		}
		(dir, root)
	}

	async fn run(root: &PathBuf, args: &[String]) -> (i32, crate::host::Capture) {
		let args: Vec<&str> = args.iter().map(String::as_str).collect();
		run_async_util::<Find>(&args, "", root).await
	}

	async fn run_in_time_zone(root: &Path, args: &[&str], time_zone: &str) -> (i32, Capture) {
		let (mut host, capture) = Host::for_test_async("find", "", root);
		host.set_test_var("TZ", time_zone);
		let parsed = Find::try_parse_from(std::iter::once("find").chain(args.iter().copied())).unwrap();
		let code = parsed.run(&mut host).await;
		(code, capture)
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn printf_times_use_the_shell_time_zone() {
		let (_dir, root) = fixture();
		let time = UNIX_EPOCH + Duration::from_secs(1_700_000_000);
		fs::File::options().write(true).open(root.join("a.txt")).unwrap()
			.set_times(fs::FileTimes::new().set_accessed(time).set_modified(time)).unwrap();

		let format = "%TH:%TM %Tz %TZ|%AH:%AM %Az|%t|%a|%T@|%A@";
		let (code, capture) = run_in_time_zone(&root, &["a.txt", "-printf", format], "Asia/Tokyo").await;
		assert_eq!((code, capture.err().as_str()), (0, ""));
		assert_eq!(
			capture.out(),
			"07:13 +0900 +09:00|07:13 +0900|Wed Nov 15 07:13:20.0000000000 2023|Wed Nov 15 07:13:20.0000000000 2023|1700000000.0000000000|1700000000.0000000000",
		);
		#[cfg(unix)]
		{
			// Native status-change time is unavailable on non-Unix hosts.
			let (code, capture) = run_in_time_zone(&root, &["a.txt", "-printf", "%Cz"], "Asia/Tokyo").await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "+0900", ""));
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn ls_uses_the_shell_time_zone() {
		let (_dir, root) = fixture();
		fs::File::options().write(true).open(root.join("a.txt")).unwrap()
			.set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))).unwrap();

		let (code, capture) = run_in_time_zone(&root, &["a.txt", "-ls"], "Asia/Tokyo").await;
		assert_eq!((code, capture.err().as_str()), (0, ""));
		let stdout = capture.out();
		assert!(stdout.contains(" Nov 15 07:13 a.txt\n"), "got: {stdout}");
	}

	async fn assert_daystart_uses_the_shell_time_zone(predicate: &str, age: &str) {
		let (_dir, root) = fixture();
		// 2023-11-13 12:00 UTC: 27 hours before Tokyo midnight,
		// but only 12 hours before UTC midnight on the pinned date.
		fs::File::options().write(true).open(root.join("a.txt")).unwrap()
			.set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_699_876_800))).unwrap();
		let (mut host, capture) = Host::for_test_async("find", "", &root);
		host.set_test_var("TZ", "Asia/Tokyo");
		let deps = super::StandardDependencies {
			now: UNIX_EPOCH + Duration::from_secs(1_700_000_000),
			..super::StandardDependencies::new(&host)
		};
		let parsed = super::parse_args(&["a.txt", "-daystart", predicate, age], deps.now, &mut host).await.unwrap();
		let code = super::run_find(parsed.matcher.as_ref(), &parsed.paths, &parsed.config, &deps, &mut host).await;
		// Calling run_find directly bypasses AsyncUtility::run's final drain.
		host.flush_output().await.unwrap();
		assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "a.txt\n", ""));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn daystart_days_use_the_shell_time_zone() {
		assert_daystart_uses_the_shell_time_zone("-mtime", "1").await;
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn daystart_minutes_use_the_shell_time_zone() {
		assert_daystart_uses_the_shell_time_zone("-mmin", "1620").await;
	}

	async fn assert_newermt_uses_the_shell_time_zone(dates: &[&str]) {
		let (_dir, root) = fixture();
		fs::File::options().write(true).open(root.join("a.txt")).unwrap()
			.set_times(fs::FileTimes::new().set_modified(UNIX_EPOCH + Duration::from_secs(1_700_000_000))).unwrap();
		for date in dates {
			let (code, capture) = run_in_time_zone(&root, &["a.txt", "-newermt", date], "Asia/Tokyo").await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "a.txt\n", ""), "date: {date}");
		}
		// An explicit offset or epoch is absolute, regardless of the shell zone.
		for (date, expected) in [
			("2023-11-15T07:00:00+09:00", "a.txt\n"),
			("2023-11-15T00:00:00Z", ""),
			("@1699999999", "a.txt\n"),
			("@1700000001", ""),
		] {
			let (code, capture) = run_in_time_zone(&root, &["a.txt", "-newermt", date], "Asia/Tokyo").await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, expected, ""), "date: {date}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn newermt_naive_dates_use_the_shell_time_zone() {
		assert_newermt_uses_the_shell_time_zone(&[
			"2023-11-15", "2023-11-15 07:00", "2023-11-15T07:00",
			"2023-11-15 07:00:00", "2023-11-15T07:00:00",
		]).await;
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn newermt_named_dates_use_the_shell_time_zone() {
		assert_newermt_uses_the_shell_time_zone(&["Nov 15, 2023", "Nov 15, 2023 07:00:00"]).await;
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn newermt_accepts_relative_and_absolute_reference_times() {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		let now = std::time::SystemTime::now();
		for (name, modified) in [
			("recent", now - Duration::from_secs(120)),
			("old", UNIX_EPOCH + Duration::from_secs(946_684_799)),
		] {
			fs::File::create(root.join(name))
				.unwrap()
				.set_times(fs::FileTimes::new().set_modified(modified))
				.unwrap();
		}

		for date in ["-10 minutes", "10 minutes ago", "yesterday", "@946684800", "2000-01-01"] {
			let (code, capture) =
				run_in_time_zone(root, &[".", "-type", "f", "-newermt", date], "UTC").await;
			assert_eq!(
				(code, capture.out().as_str(), capture.err().as_str()),
				(0, "./recent\n", ""),
				"date: {date}",
			);
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn newermt_rejects_an_invalid_reference_time() {
		let (_dir, root) = fixture();
		let (code, capture) = run_in_time_zone(&root, &[".", "-newermt", "not-a-date"], "UTC").await;
		assert_eq!(code, 1);
		assert_eq!(capture.out(), "");
		assert_eq!(
			capture.err(),
			"Error: find: I cannot figure out how to interpret ‘not-a-date’ as a date or time\n",
		);
	}

	/// A chain as deep as path syscalls reach must be walked, in both visit
	/// orders, not overflow the stack of the thread the shell runs on.
	#[tokio::test(flavor = "multi_thread")]
	async fn walks_a_directory_chain_deeper_than_the_stack() {
		let (_dir, root) = fixture();
		// Stay under the host's PATH_MAX: every level adds "/d".
		#[cfg(unix)]
		let path_max = usize::try_from(libc::PATH_MAX).expect("PATH_MAX is positive");
		#[cfg(not(unix))]
		let path_max = 4096;
		let depth = (path_max - 96 - root.join("deep/f").as_os_str().len()) / 2;
		let mut chain = PathBuf::from("deep");
		for _ in 0..depth {
			chain.push("d");
		}
		fs::create_dir_all(root.join(&chain)).unwrap();
		let leaf = chain.join("f");
		fs::write(root.join(&leaf), b"x").unwrap();

		let runtime = tokio::runtime::Builder::new_multi_thread()
			.worker_threads(1)
			.thread_stack_size(256 * 1024)
			.enable_all()
			.build()
			.unwrap();
		let find = |args: &'static [&'static str]| {
			let root = root.clone();
			runtime.spawn(async move {
				let (code, capture) = run_async_util::<Find>(args, "", &root).await;
				(code, capture.out(), capture.err())
			})
		};
		// find joins operand and names with '/', not the OS separator (Windows `display()` uses '\').
		let leaf = format!("deep{}/f", "/d".repeat(depth));

		let (code, out, err) = find(&["deep", "-name", "f"]).await.unwrap();
		assert_eq!((code, out, err.as_str()), (0, format!("{leaf}\n"), ""));

		let (code, out, err) = find(&["deep", "-depth"]).await.unwrap();
		assert_eq!((code, err.as_str()), (0, ""));
		let lines: Vec<&str> = out.lines().collect();
		assert_eq!(lines.len(), depth + 2);
		assert_eq!((lines[0], lines[depth + 1]), (leaf.as_str(), "deep"));
		runtime.shutdown_background();
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn bsd_dash_e_selects_posix_extended_regexes() {
		let (_dir, root) = fixture();
		let (code, capture) = run(
			&root,
			&[
				"-E".into(),
				root.display().to_string(),
				"-regex".into(),
				r".*\.(txt|md)".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		let mut matches: Vec<PathBuf> = capture.out().lines().map(PathBuf::from).collect();
		matches.sort();
		assert_eq!(matches, vec![root.join("a.txt"), root.join("b.md")]);
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn default_regex_syntax_does_not_treat_groups_as_extended() {
		let (_dir, root) = fixture();
		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-regex".into(),
				r".*\.(txt|md)".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), "");
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn valid_gnu_expression_can_use_dash_e_as_an_operand() {
		let (_dir, root) = fixture();
		fs::write(root.join("-E"), b"x").unwrap();
		let (code, capture) = run(
			&root,
			&[root.display().to_string(), "-name".into(), "-E".into()],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), format!("{}\n", root.join("-E").display()));
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn resolves_relative_walk_roots_against_shell_cwd() {
		let (_dir, root) = fixture();
		let (code, capture) = run(&root, &[".".into(), "-name".into(), "a.txt".into()]).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), "./a.txt\n");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn exec_uses_shell_cwd_and_captures_child_stdout() {
		let (_dir, root) = fixture();
		let (code, out, err) =
			crate::host::run_extra(&["find", ".", "-maxdepth", "0", "-exec", "/bin/pwd", ";"], "", &root, &[])
				.await;
		assert_eq!(code, 0, "stderr: {err}");
		assert_eq!(err, "");
		assert_eq!(out, format!("{}\n", root.display()));
	}

	/// Contract: `-execdir` runs each command from the entry's directory and
	/// `-exec ... +` batches from the shell's, whether the command is a builtin
	/// or a program.
	#[tokio::test(flavor = "multi_thread")]
	async fn exec_variants_run_builtins_in_their_directories() {
		let (_dir, root) = fixture();
		fs::create_dir(root.join("sub")).unwrap();
		fs::write(root.join("sub/d.txt"), b"x").unwrap();
		let (code, out, err) =
			crate::host::run_extra(&["find", ".", "-name", "d.txt", "-execdir", "pwd", ";"], "", &root, &[]).await;
		assert_eq!(code, 0, "stderr: {err}");
		assert_eq!(out, format!("{}\n", root.join("sub").display()));
		let (code, out, err) =
			crate::host::run_extra(&["find", "sub", "-name", "d.txt", "-exec", "wc", "-c", "{}", "+"], "", &root, &[])
				.await;
		assert_eq!(code, 0, "stderr: {err}");
		assert_eq!(out, "1 sub/d.txt\n");
	}

	/// Failure mode: `find /` walked the whole disk for hours. A filesystem
	/// root, however it is spelled, is refused unless the walk stays within
	/// `-maxdepth 2` or `-allow-root` is passed.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn filesystem_root_is_refused_unless_shallow_or_allowed() {
		let (_dir, root) = fixture();
		// `-quit` stops a regression at the first entry instead of walking the disk.
		for (cwd, operand) in [(root.as_path(), "/"), (root.as_path(), "/usr/.."), (Path::new("/"), ".")] {
			let (code, capture) =
				run_async_util::<Find>(&[operand, "-maxdepth", "3", "-print", "-quit"], "", cwd).await;
			assert_eq!((code, capture.out().as_str()), (1, ""), "operand: {operand}");
			assert!(capture.err().contains("-allow-root"), "stderr: {}", capture.err());
		}
		for args in [&["/", "-maxdepth", "2", "-print", "-quit"][..], &["/", "-allow-root", "-print", "-quit"]] {
			let (code, capture) = run_async_util::<Find>(args, "", &root).await;
			assert_eq!((code, capture.out().as_str(), capture.err().as_str()), (0, "/\n", ""), "{args:?}");
		}
	}

	/// Runs `find many -type f -exec /bin/sh -c SHOW_ARGS sh {} +` from
	/// `root` with `env` added to the environment its commands get: status,
	/// stderr, and the files of each line, in order
	/// ([`crate::host::lines_run`]).
	#[cfg(target_os = "linux")]
	async fn files_run(root: &Path, env: &[(&str, &str)]) -> (i32, String, Vec<Vec<String>>) {
		let argv = ["find", "many", "-type", "f", "-exec", "/bin/sh", "-c", crate::host::SHOW_ARGS, "sh", "{}", "+"];
		let (code, out, err) = crate::host::run_extra(&argv, "", root, env).await;
		let ran = crate::host::lines_run(&out)
			.into_iter()
			.map(|files| files.into_iter().map(str::to_owned).collect())
			.collect();
		(code, err, ran)
	}

	/// `-exec ... {} +` sizes its batches against the process's environment,
	/// but its commands get the shell's: a large exported variable the
	/// process lacks can make the kernel refuse a full batch, which then runs
	/// again as two halves, as GNU xargs retries a line. Every file still
	/// goes to a command once, in find's order; a line that fits (a short
	/// last one) is left whole.
	///
	/// Whether the kernel refuses the full batch is the kernel's rule
	/// ([`crate::host::exec_refusal`]): Linux counts the variable and a
	/// pointer per word, and refuses; gVisor counts the environment apart
	/// from the arguments and no pointers, and runs it. So after the run the
	/// test asks the kernel about the full batch itself, with the same
	/// program, environment and directory, and holds find to the answer:
	/// split when refused, run whole when not. It says on stderr which it
	/// saw. The halving itself is proved on any kernel by
	/// `exec_plus_halves_a_refused_line`.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn exec_plus_runs_a_batch_the_kernel_refuses_as_halves() {
		let (_dir, root) = fixture();
		fs::create_dir(root.join("many")).unwrap();
		// More file arguments, of about 260 bytes each, than one line holds.
		let count = unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize / 250;
		for i in 0..count {
			fs::write(root.join("many").join(format!("{i:06}{}", "f".repeat(240))), b"").unwrap();
		}
		// The lines find builds, from `echo`, which the test runner runs
		// in-process: no exec limit refuses it.
		let (code, out, err) =
			crate::host::run_extra(&["find", "many", "-type", "f", "-exec", "echo", "{}", "+"], "", &root, &[])
				.await;
		assert_eq!((code, err.as_str()), (0, ""));
		let echoed: Vec<Vec<&str>> = out.lines().map(|line| line.split(' ').collect()).collect();
		// A full line for this command holds as many files, or one fewer: its
		// words take less room than one more file.
		let full = echoed[0].len();

		let pad = "x".repeat(16 * 1024);
		let (code, err, ran) = files_run(&root, &[("FIND_TEST_PAD", &pad)]).await;
		assert_eq!((code, err.as_str()), (0, ""), "every line runs, and nothing is reported");
		assert!(ran.concat() == echoed.concat(), "the files did not each run once, in find's order");
		// The kernel's answer for the full batch, asked as the test runner
		// asked it (`run_extra`: this process's environment and the pad).
		let line: Vec<&str> = ["/bin/sh", "-c", crate::host::SHOW_ARGS, "sh"]
			.into_iter()
			.chain(echoed[0].iter().copied())
			.collect();
		let strings: usize = line.iter().map(|word| word.len() + 1).sum();
		let mut env: std::collections::HashMap<String, String> = std::env::vars().collect();
		env.insert("FIND_TEST_PAD".into(), pad.clone());
		let limits = crate::host::exec_limits();
		// Past libtest's capture, so a passing run's log says which it saw.
		use std::io::Write as _;
		let mut said = std::io::stderr().lock();
		if crate::host::exec_refusal(&line, &env, &root).is_some() {
			assert!(
				ran[0].len() + 1 < full,
				"{limits}: the kernel refuses the full line, which was not split: {} of about {full} files ran first",
				ran[0].len()
			);
			let mut pieces = 0;
			assert!(
				ran.iter().any(|line| {
					pieces += line.len();
					pieces + 1 >= full && pieces <= full
				}),
				"the first lines run are not the pieces of the refused one"
			);
			let _ = writeln!(
				said,
				"{limits}: the kernel refused the full line of {full} files ({strings} bytes of strings, with a {}-byte \
				 variable find does not count) with E2BIG, and find ran it as halves",
				pad.len()
			);
		} else {
			assert!(
				ran[0].len() + 1 >= full,
				"{limits}: the kernel runs the full line, so find must run it whole: {} of about {full} files ran first",
				ran[0].len()
			);
			let _ = writeln!(
				said,
				"{limits}: the kernel ran the full line of {full} files ({strings} bytes of strings, with a {}-byte \
				 variable find does not count) whole: it counts less than find does (gVisor counts the environment \
				 apart and no pointers), so nothing was split",
				pad.len()
			);
		}
	}

	/// A line of one file the kernel refuses is reported once, as GNU find
	/// reports a command it cannot start, and find exits 1.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn exec_plus_reports_a_single_file_the_kernel_refuses() {
		let (_dir, root) = fixture();
		fs::create_dir(root.join("many")).unwrap();
		fs::write(root.join("many/only"), b"").unwrap();
		// An environment as large as the whole limit leaves no room for any line.
		let pad = "x".repeat(unsafe { libc::sysconf(libc::_SC_ARG_MAX) } as usize);
		let (code, err, ran) = files_run(&root, &[("FIND_TEST_PAD", &pad)]).await;
		assert_eq!((code, err.as_str(), ran.len()), (1, "find: ‘/bin/sh’: Argument list too long\n", 0));
	}

	/// Runs `find many -type f -exec true {} +` over the files `1` to `10`
	/// against a system that refuses lines of more than `most` of them with
	/// `errno` ([`crate::host::Refusing`]): status, stderr, the file counts of
	/// the lines tried, and the files that ran, sorted.
	#[cfg(unix)]
	async fn refused_above(most: usize, errno: i32) -> (i32, String, Vec<usize>, Vec<String>) {
		let (_dir, root) = fixture();
		fs::create_dir(root.join("many")).unwrap();
		for n in 1..=10 {
			fs::write(root.join("many").join(n.to_string()), b"").unwrap();
		}
		let argv = ["find", "many", "-type", "f", "-exec", "true", "{}", "+"];
		let (runner, seen) = crate::host::Refusing::new(1, most, errno);
		let (code, _, err) = crate::host::run_extra_with(&argv, "", &root, &[], Box::new(runner)).await;
		let mut seen = std::mem::take(&mut *seen.lock());
		seen.ran.sort_by_key(|path| path["many/".len()..].parse::<u32>().unwrap());
		(code, err, seen.tried, seen.ran)
	}

	/// `E2BIG` splits a `-exec ... {} +` line in halves until each half runs.
	/// A file refused on its own is reported, as GNU find reports a command
	/// it cannot start, and the other files still run: find exits 1.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn exec_plus_halves_a_refused_line() {
		let files: Vec<String> = (1..=10).map(|n| format!("many/{n}")).collect();
		let (code, err, tried, ran) = refused_above(3, libc::E2BIG).await;
		assert_eq!((code, err.as_str()), (0, ""));
		assert_eq!(tried, [10, 5, 2, 3, 5, 2, 3]);
		assert_eq!(ran, files);
		let (code, err, tried, ran) = refused_above(0, libc::E2BIG).await;
		assert_eq!((code, err), (1, "find: ‘true’: Argument list too long\n".repeat(10)));
		assert_eq!(tried.iter().filter(|&&files| files == 1).count(), 10, "{tried:?}");
		assert!(ran.is_empty(), "{ran:?}");
	}

	/// Any other refusal of a `-exec ... {} +` line is the shell's
	/// diagnostic and status 126: find writes nothing of its own, exits 1,
	/// and does not split the line. So is `ENAMETOOLONG`, a path's error.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn exec_plus_does_not_split_other_refusals() {
		for errno in [libc::EACCES, libc::ENOEXEC, libc::ENOMEM, libc::ETXTBSY, libc::ENAMETOOLONG] {
			let (code, err, tried, ran) = refused_above(0, errno).await;
			assert_eq!((code, err.as_str()), (1, ""), "errno {errno}");
			assert_eq!(tried, [10], "errno {errno}");
			assert!(ran.is_empty(), "errno {errno}: {ran:?}");
		}
	}

	#[tokio::test(flavor = "multi_thread")]
	async fn files0_from_stdin_resolves_roots_against_shell_cwd() {
		let (_dir, root) = fixture();
		fs::create_dir(root.join("sub")).unwrap();
		let (code, capture) =
			run_async_util::<Find>(&["-files0-from", "-", "-maxdepth", "0"], "sub\0", &root).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), "sub\n");
	}

	/// Failure mode: `-newerXY ref` compared both X and Y timestamps of the
	/// CANDIDATE against the reference's mtime, instead of comparing the
	/// candidate's X timestamp against the reference's Y timestamp.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn newer_xy_compares_candidate_x_against_reference_y() {
		use std::{
			fs::FileTimes,
			time::{Duration, SystemTime},
		};

		let dir = tempfile::tempdir().unwrap();
		let root = fs::canonicalize(dir.path()).unwrap();
		let now = SystemTime::now();
		let old = now - Duration::from_secs(2000);
		let mid = now - Duration::from_secs(1000);

		let write_with_times = |name: &str, accessed: SystemTime, modified: SystemTime| {
			let path = root.join(name);
			fs::write(&path, b"x").unwrap();
			let file = fs::File::options().write(true).open(&path).unwrap();
			file
				.set_times(FileTimes::new().set_accessed(accessed).set_modified(modified))
				.unwrap();
		};

		write_with_times("ref", mid, mid);
		// atime newer than ref's mtime, but mtime older: -neweram must match.
		// (The old code also demanded a newer mtime and rejected this file.)
		write_with_times("hit", now, old);
		// atime older than ref's mtime: -neweram must not match.
		write_with_times("miss", old, now);

		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-type".into(),
				"f".into(),
				"-neweram".into(),
				"ref".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), format!("{}\n", root.join("hit").display()));
	}

	/// Failure mode: `-newermt` rejected ISO dates like `2026-01-01` with
	/// "cannot figure out how to interpret ... as a date or time".
	#[tokio::test(flavor = "multi_thread")]
	async fn newermt_accepts_iso_dates() {
		let (_dir, root) = fixture();
		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-name".into(),
				"a.txt".into(),
				"-newermt".into(),
				"2000-01-01".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), format!("{}\n", root.join("a.txt").display()));

		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-newermt".into(),
				"3000-01-01".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), "");
	}

	/// Failure mode: BSD `-perm +mode` (any of the bits set) was parsed as an
	/// exact-mode pattern and failed with a parse error.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn perm_plus_mode_matches_any_set_bits() {
		use std::os::unix::fs::PermissionsExt;

		let (_dir, root) = fixture();
		fs::set_permissions(root.join("a.txt"), fs::Permissions::from_mode(0o755)).unwrap();
		fs::set_permissions(root.join("b.md"), fs::Permissions::from_mode(0o644)).unwrap();
		fs::set_permissions(root.join("c.rs"), fs::Permissions::from_mode(0o600)).unwrap();
		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-type".into(),
				"f".into(),
				"-perm".into(),
				"+111".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), format!("{}\n", root.join("a.txt").display()));
	}

	/// Failure mode: GNU `-type f,d` lists were rejected with "Unrecognised
	/// type argument f,d".
	#[tokio::test(flavor = "multi_thread")]
	async fn type_accepts_comma_separated_list() {
		let (_dir, root) = fixture();
		fs::create_dir(root.join("sub")).unwrap();
		let (code, capture) =
			run(&root, &[root.display().to_string(), "-type".into(), "f,d".into()]).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		let mut matches: Vec<PathBuf> = capture.out().lines().map(PathBuf::from).collect();
		matches.sort();
		assert_eq!(matches, vec![
			root.clone(),
			root.join("a.txt"),
			root.join("b.md"),
			root.join("c.rs"),
			root.join("sub"),
		]);
	}

	/// Failure mode: BSD `-type w` (whiteout) errored instead of parsing and
	/// matching nothing.
	#[tokio::test(flavor = "multi_thread")]
	async fn type_w_parses_and_matches_nothing() {
		let (_dir, root) = fixture();
		let (code, capture) =
			run(&root, &[root.display().to_string(), "-type".into(), "w".into()]).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), "");
	}

	/// Failure mode: `-regex` matched substrings of the path instead of
	/// requiring the pattern to span the whole path.
	#[tokio::test(flavor = "multi_thread")]
	async fn regex_matches_whole_path_only() {
		let (_dir, root) = fixture();
		let (code, capture) =
			run(&root, &[root.display().to_string(), "-regex".into(), r".*\.rs".into()]).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.out(), format!("{}\n", root.join("c.rs").display()));

		let (code, capture) =
			run(&root, &[root.display().to_string(), "-regex".into(), r"c\.rs".into()]).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.out(), "");
	}

	/// Failure mode: an alternation whose shorter branch matches a path prefix
	/// would win and the full-path match was missed (no backtracking retry).
	#[tokio::test(flavor = "multi_thread")]
	async fn regex_full_match_prefers_longest_alternative() {
		let (_dir, root) = fixture();
		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-regextype".into(),
				"posix-extended".into(),
				"-regex".into(),
				// The fixture root is native (`\\?\C:\…` on Windows), so match either separator.
				r".*[/\\]c|.*[/\\]c\.rs".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), format!("{}\n", root.join("c.rs").display()));
	}

	/// Failure mode: `-size` rejected the `T` and `P` suffixes accepted by
	/// modern GNU and BSD find.
	#[tokio::test(flavor = "multi_thread")]
	async fn size_accepts_t_and_p_suffixes() {
		let (_dir, root) = fixture();
		let (code, capture) = run(
			&root,
			&[
				root.display().to_string(),
				"-type".into(),
				"f".into(),
				"-size".into(),
				"-2T".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		let mut matches: Vec<PathBuf> = capture.out().lines().map(PathBuf::from).collect();
		matches.sort();
		assert_eq!(matches, vec![root.join("a.txt"), root.join("b.md"), root.join("c.rs")]);

		let (code, capture) =
			run(&root, &[root.display().to_string(), "-size".into(), "+1P".into()]).await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		assert_eq!(capture.out(), "");
	}

	/// Failure mode: BSD leading flags `-x` and `-s` were treated as unknown
	/// predicates and the invocation failed to parse.
	#[tokio::test(flavor = "multi_thread")]
	async fn bsd_leading_flags_x_and_s_parse() {
		let (_dir, root) = fixture();
		let (code, capture) = run(
			&root,
			&[
				"-s".into(),
				"-x".into(),
				root.display().to_string(),
				"-type".into(),
				"f".into(),
			],
		)
		.await;
		assert_eq!(code, 0, "stderr: {}", capture.err());
		assert_eq!(capture.err(), "");
		// -s guarantees lexicographically sorted output.
		let matches: Vec<PathBuf> = capture.out().lines().map(PathBuf::from).collect();
		assert_eq!(matches, vec![root.join("a.txt"), root.join("b.md"), root.join("c.rs")]);
	}

	/// `-exec {}` receives the display path, so on Unix it must keep non-UTF-8
	/// name bytes instead of replacing them with U+FFFD.
	#[cfg(unix)]
	#[test]
	fn display_root_keeps_non_utf8_name_bytes() {
		use std::{ffi::OsStr, os::unix::ffi::OsStrExt, path::Path};

		use super::matchers::{Follow, WalkEntry};

		let file = Path::new(OsStr::from_bytes(b"/r/bad\xffname"));
		let mut entry = WalkEntry::new(std::sync::Arc::new(omp_vfs::Fs::native()), file, 1, Follow::Never);
		entry.set_display_root(Path::new("."), Path::new("/r"));
		assert_eq!(entry.display_path().as_os_str().as_bytes(), b"./bad\xffname");
	}

	/// Runs `find` through [`AsyncUtility::run`] directly, outside the panic
	/// boundary of a registered builtin, so a panic fails the test instead of
	/// becoming an exit status.
	#[cfg(unix)]
	async fn run_unguarded(host: &mut crate::host::Host, args: &[&str]) -> std::thread::Result<i32> {
		use futures::FutureExt;

		use crate::host::AsyncUtility;

		let argv = std::iter::once("find").chain(args.iter().copied());
		let parsed = <Find as clap::Parser>::try_parse_from(argv).unwrap();
		std::panic::AssertUnwindSafe(parsed.run(host)).catch_unwind().await
	}

	/// Failure mode: `-printf` unwrapped its writes, so a reader that went
	/// away (`find . -printf '%p\n' | head -1`) panicked the builtin instead of
	/// stopping it the way SIGPIPE stops GNU find.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn printf_into_closed_pipe_stops_without_panicking() {
		use crate::openfile::OpenFile;

		let (_dir, root) = fixture();
		let (mut host, capture) = crate::host::Host::for_test("find", "", &root);
		let (reader, writer) = std::io::pipe().unwrap();
		drop(reader);
		host.set_test_stdout(OpenFile::from(writer));

		let outcome = run_unguarded(&mut host, &[".", "-printf", "%p\n"]).await;
		assert!(outcome.is_ok(), "find panicked writing to a closed pipe");
		assert!(host.sigpipe_hit());
		assert_eq!(capture.err(), "");
	}

	/// Failure mode: diagnostics were unwrapped as well, so a closed reader on
	/// stderr (`find . -exec … 2>&1 >/dev/null | head -1`) panicked on the
	/// next diagnostic.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn diagnostic_into_closed_pipe_does_not_panic() {
		use crate::openfile::OpenFile;

		use crate::host::StreamWriter;

		let (_dir, root) = fixture();
		let (mut host, _capture) = crate::host::Host::for_test("find", "", &root);
		let (reader, writer) = std::io::pipe().unwrap();
		drop(reader);
		host.stderr = StreamWriter::line(OpenFile::from(writer));

		// The test host cannot run commands, so `-exec` reports a diagnostic.
		let outcome =
			run_unguarded(&mut host, &[".", "-maxdepth", "0", "-exec", "true", ";"]).await;
		assert!(outcome.is_ok(), "find panicked writing a diagnostic to a closed pipe");
	}

	/// Failure mode: a failed `-fprintf` write panicked and surfaced as
	/// `find: internal error`; like `-fprint`, it is reported and fails the
	/// run.
	#[cfg(target_os = "linux")]
	#[tokio::test(flavor = "multi_thread")]
	async fn fprintf_write_error_is_reported() {
		let (_dir, root) = fixture();
		let (code, capture) = run(&root, &[
			".".into(),
			"-maxdepth".into(),
			"0".into(),
			"-fprintf".into(),
			"/dev/full".into(),
			"%p\n".into(),
		])
		.await;
		assert_eq!(code, 1);
		assert!(capture.err().contains("No space left on device"), "stderr: {}", capture.err());
		assert!(!capture.err().contains("internal error"), "stderr: {}", capture.err());
	}
}

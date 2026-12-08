//! The engine-neutral core of pi's `git` layers over the git binary.
//!
//! It provides the shared-checkout [`guard`] and in-process `git worktree add`
//! ([`AddRequest`]). The shell adapter (the engine's `git` tool,
//! [`crate::tools`]) runs these and falls back to
//! the git binary for everything a layer does not take.
//!
//! A layer is on through a variable truthy in the session or process
//! environment ([`GitLayers::from_env`]):
//!
//! - `PI_SMART_GIT`: `git worktree add` creates linked worktrees through
//!   [`omp_vcs`], described below.
//! - `PI_GIT_GUARD`: commands that discard or move work are refused in a
//!   checkout other sessions may share, and run after saving what they discard
//!   in a worktree of one's own; see [`guard`].
//!
//! `git worktree add` checks out every file of the target commit. omp-vcs
//! instead copy-on-write clones the source checkout (APFS `clonefile`, Linux
//! reflinks, Windows block cloning), registers the worktree metadata, and
//! rewrites only the paths that differ from the target commit, so ignored build
//! caches come along for free. Without a working clone backend it falls back to
//! an in-process checkout.
//!
//! Arguments are parsed the way git's parse-options does: bundled short flags
//! (`-qd`, `-qbname`), unique long-option abbreviations, `--no-` negations,
//! `--opt=value`, options mixed with operands, and `--`/`--end-of-options`.
//! The builtin serves `-f`, `-b`, `-B`, `-d`, `--checkout`, `--lock`,
//! `--reason`, `-q`, `--no-track`, `--[no-]guess-remote`, and
//! `--no-relative-paths`. Everything else — other subcommands and global
//! options, `--orphan`, `--no-checkout`, `--track`, `--relative-paths`, start
//! points that set up an upstream, bare/reftable/submodule repositories, env
//! redirection, and any invocation git would reject — runs the git binary with
//! the original arguments, so git keeps reporting its own errors.

pub mod guard;

use std::{
	io,
	path::{Path, PathBuf},
};

use omp_vcs::{WorktreeAddOptions, WorktreeClone, git::GitRepo};

/// Exit status of a git `fatal:` error.
pub const FATAL_EXIT: u8 = 128;

/// Git variables that pin a repository location to the launch checkout.
///
/// Forwarding them into a shell makes `git` ignore the command's working
/// directory and mutate the wrong worktree or index, so the shell rediscovers
/// the repository from `cwd` instead. Mirrors the `env_remove` list in
/// `crates/vcs/src/git/cli.rs`.
pub const GIT_REPO_LOCATION_ENV_VARS: [&str; 6] = [
	"GIT_DIR",
	"GIT_COMMON_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_OBJECT_DIRECTORY",
	"GIT_ALTERNATE_OBJECT_DIRECTORIES",
];

/// Whether `key` is one of [`GIT_REPO_LOCATION_ENV_VARS`]. Windows
/// environment lookups are case-insensitive, so `git_dir` binds there exactly
/// like `GIT_DIR`; POSIX names are case-sensitive.
#[cfg(windows)]
pub fn is_git_repo_location_var(key: &str) -> bool {
	GIT_REPO_LOCATION_ENV_VARS
		.iter()
		.any(|name| key.eq_ignore_ascii_case(name))
}

/// Whether `key` is one of [`GIT_REPO_LOCATION_ENV_VARS`]. Windows
/// environment lookups are case-insensitive, so `git_dir` binds there exactly
/// like `GIT_DIR`; POSIX names are case-sensitive.
#[cfg(not(windows))]
pub fn is_git_repo_location_var(key: &str) -> bool {
	GIT_REPO_LOCATION_ENV_VARS.contains(&key)
}

/// Whether a switch variable's value turns it on: present and not `""`,
/// `"0"` or `"false"` (any case).
pub fn flag_on(value: Option<&str>) -> bool {
	matches!(value, Some(value) if !value.is_empty() && value != "0" && !value.eq_ignore_ascii_case("false"))
}

/// Whether the command environment (the names of its exported variables)
/// points git at another repository or injects config; the in-process
/// `worktree add` reads neither.
pub fn env_redirected<'a>(mut exported: impl Iterator<Item = &'a str>) -> bool {
	exported.any(|name| {
		is_git_repo_location_var(name)
			|| name
				.get(..10)
				.is_some_and(|prefix| prefix.eq_ignore_ascii_case("GIT_CONFIG"))
	})
}

/// Lock reason git records for `--lock` without `--reason`.
const DEFAULT_LOCK_REASON: &str = "added with --lock";

/// Long options of `git worktree add`; each also has a `--no-` form.
const LONG_OPTIONS: [&str; 10] = [
	"force",
	"orphan",
	"detach",
	"checkout",
	"lock",
	"reason",
	"quiet",
	"track",
	"guess-remote",
	"relative-paths",
];

/// Behavior the `git` builtin layers over the binary.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct GitLayers {
	/// Serve `git worktree add` through copy-on-write clones (`PI_SMART_GIT`).
	pub smart_worktree: bool,
	/// Refuse commands that discard or move shared work (`PI_GIT_GUARD`).
	pub guard:          bool,
}

impl GitLayers {
	/// The layers `var` (an environment lookup) turns on ([`flag_on`]).
	pub fn from_env<'a>(var: impl Fn(&str) -> Option<&'a str>) -> Self {
		Self {
			smart_worktree: flag_on(var("PI_SMART_GIT")),
			guard:          flag_on(var("PI_GIT_GUARD")),
		}
	}

	/// Whether any layer is on.
	pub const fn any(self) -> bool {
		self.smart_worktree || self.guard
	}
}

/// A parsed `git [-C <dir>]… worktree add` invocation.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct AddRequest {
	/// `-C` directories, applied in order.
	dirs:           Vec<String>,
	path:           String,
	commit_ish:     Option<String>,
	/// Branch named by `-b`/`-B`.
	new_branch:     Option<String>,
	/// `-B`: reset `new_branch` when it exists instead of refusing.
	reset:          bool,
	detach:         bool,
	quiet:          bool,
	/// `--lock` reason, written to the worktree's `locked` file.
	lock:           Option<String>,
	/// `--[no-]track`; `None` defers to `branch.autoSetupMerge`.
	track:          Option<bool>,
	/// `--[no-]guess-remote`; `None` defers to `worktree.guessRemote`.
	guess_remote:   Option<bool>,
	/// `--[no-]relative-paths`; `None` defers to `worktree.useRelativePaths`.
	relative_paths: Option<bool>,
}

impl AddRequest {
	/// Parses git's argv; `None` for anything but a well-formed `worktree add`
	/// without `--orphan` or `--no-checkout`.
	pub fn parse(args: &[String]) -> Option<Self> {
		let mut args = args.iter();
		let mut request = Self::default();
		loop {
			match args.next()?.as_str() {
				"-C" => request.dirs.push(args.next()?.clone()),
				// Pagers never start without a terminal; the rest only affect
				// advice and optional index refreshes.
				"-P" | "--no-pager" | "-p" | "--paginate" | "--no-optional-locks" | "--no-advice" => {},
				"worktree" => break,
				_ => return None,
			}
		}
		if args.next()? != "add" {
			return None;
		}

		let mut parsed = parse_worktree_add_args(args.as_slice())?;
		parsed.request.dirs = request.dirs;

		// git rejects these combinations; `--orphan` and `--no-checkout` leave
		// states omp-vcs does not produce.
		let modes = usize::from(parsed.create_branch.is_some())
			+ usize::from(parsed.reset_branch.is_some())
			+ usize::from(parsed.request.detach);
		if modes > 1 || parsed.orphan || !parsed.checkout || (parsed.reason.is_some() && !parsed.lock)
		{
			return None;
		}
		parsed.request.reset = parsed.reset_branch.is_some();
		parsed.request.new_branch = parsed.create_branch.or(parsed.reset_branch);
		parsed.request.lock = parsed.lock.then(|| {
			parsed
				.reason
				.unwrap_or_else(|| DEFAULT_LOCK_REASON.to_owned())
		});

		let mut operands = parsed.operands.into_iter();
		parsed.request.path = operands.next()?;
		parsed.request.commit_ish = operands.next();
		operands.next().is_none().then_some(parsed.request)
	}

	/// Creates the worktree in-process, or reports that git must. `native`
	/// tells whether a path is a plain host filesystem object (omp-vfs
	/// `Fs::is_native_local`): omp-vcs works on those only.
	///
	/// Planning and cloning are synchronous filesystem work: run it off the
	/// shell's thread. It is not abandoned on cancellation: a
	/// half-registered worktree is worse than a late one.
	pub fn create(self, cwd: &Path, native: &dyn Fn(&Path) -> bool) -> Outcome {
		let Ok(Some(plan)) = self.plan(cwd, native) else {
			return Outcome::External;
		};
		// A failed branch update changes nothing, so git can report the refusal
		// (invalid name, concurrent update) in its own words.
		if let Some(branch) = &plan.branch
			&& plan
				.repo
				.create_branch(&plan.target, &branch.start, branch.reset)
				.is_err()
		{
			return Outcome::External;
		}
		match plan.add() {
			Ok(created) => Outcome::Created(created),
			Err(err) => Outcome::Failed(err.to_string()),
		}
	}

	/// Decides how omp-vcs reproduces this request; `None` hands it to git.
	fn plan(self, cwd: &Path, native: &dyn Fn(&Path) -> bool) -> omp_vcs::Result<Option<Plan>> {
		// `-` and `@{…}` name branches through reflogs, which git expands itself.
		if self.track == Some(true)
			|| self
				.commit_ish
				.as_deref()
				.is_some_and(|rev| rev == "-" || rev.contains("@{"))
		{
			return Ok(None);
		}
		let dir = self
			.dirs
			.iter()
			.fold(cwd.to_owned(), |dir, next| dir.join(next));
		let Some(path) = physical_path(&dir.join(&self.path)) else {
			return Ok(None);
		};
		if !dir.is_dir() || !native(&dir) || !native(&path) || !vacant(&path) {
			return Ok(None);
		}
		let Some(repo) = GitRepo::discover(&dir)? else {
			return Ok(None);
		};
		if repo.is_reftable()
			|| !native(repo.root())
			// A cloned submodule keeps a `.git` pointer that is wrong from the
			// new location; git leaves submodules unpopulated instead.
			|| repo.root().join(".gitmodules").exists()
			|| config_true(&repo, "core.bare")?
			|| resolve_flag(&repo, self.relative_paths, "worktree.useRelativePaths")?
		{
			return Ok(None);
		}
		let worktrees = repo.worktrees()?;
		// A registered worktree whose directory is gone needs git's `-f`
		// handling.
		if worktrees.iter().any(|entry| entry.path == path) {
			return Ok(None);
		}
		let checked_out = |branch: &str| {
			let full = format!("refs/heads/{branch}");
			worktrees
				.iter()
				.any(|entry| entry.branch.as_deref() == Some(full.as_str()))
		};
		let branch_exists = |branch: &str| repo.ref_exists(&format!("refs/heads/{branch}"));
		// Whether creating a branch at `start` stays untracked, as omp-vcs
		// creates it.
		let untracked = |start: &str| match self.track {
			Some(false) => Ok(true),
			_ => creates_untracked_branch(&repo, start),
		};

		let (branch, target, detach, preparing) = if let Some(name) = self.new_branch {
			let start = self.commit_ish.unwrap_or_else(|| "HEAD".to_owned());
			let was = if branch_exists(&name)? {
				if !self.reset || checked_out(&name) {
					return Ok(None);
				}
				Some(repo.short_id(&format!("refs/heads/{name}"))?)
			} else {
				None
			};
			if !untracked(&start)? {
				return Ok(None);
			}
			let preparing = match was {
				Some(was) => Preparing::Resetting { branch: name.clone(), was },
				None => Preparing::NewBranch(name.clone()),
			};
			let reset = matches!(preparing, Preparing::Resetting { .. });
			(Some(BranchStep { start, reset }), name, false, preparing)
		} else if self.detach {
			(None, self.commit_ish.unwrap_or_else(|| "HEAD".to_owned()), true, Preparing::Detached)
		} else if let Some(commit_ish) = self.commit_ish {
			if branch_exists(&commit_ish)? {
				if checked_out(&commit_ish) {
					return Ok(None);
				}
				(None, commit_ish.clone(), false, Preparing::Checkout(commit_ish))
			} else {
				// Not a local branch: git detaches at the commit, or DWIMs a
				// remote-tracking branch of that name when nothing resolves.
				(None, commit_ish, true, Preparing::Detached)
			}
		} else {
			// git names the branch after the worktree directory as spelled.
			let Some(name) = Path::new(&self.path)
				.file_name()
				.and_then(|name| name.to_str())
			else {
				return Ok(None);
			};
			let name = name.to_owned();
			if branch_exists(&name)? {
				if checked_out(&name) {
					return Ok(None);
				}
				(None, name.clone(), false, Preparing::Checkout(name))
			} else {
				if resolve_flag(&repo, self.guess_remote, "worktree.guessRemote")?
					|| !untracked("HEAD")?
				{
					return Ok(None);
				}
				let branch = BranchStep { start: "HEAD".to_owned(), reset: false };
				(Some(branch), name.clone(), false, Preparing::NewBranch(name))
			}
		};
		// Covers unborn HEAD and names that are not commits (trees, blobs,
		// typos).
		let start = branch
			.as_ref()
			.map_or(target.as_str(), |branch| branch.start.as_str());
		if repo.commit_details(start).is_err() {
			return Ok(None);
		}
		Ok(Some(Plan {
			repo,
			path,
			branch,
			target,
			detach,
			preparing,
			lock: self.lock,
			quiet: self.quiet,
		}))
	}
}

/// Resolves a long option spelling — exact, or a unique abbreviation as git's
/// parse-options accepts — among `options` to its name and whether it was
/// negated.
fn long_option(options: &[&'static str], spelled: &str) -> Option<(&'static str, bool)> {
	let spellings = || {
		options.iter().copied().flat_map(|option| {
			[(option, false), (option, true)].map(|(option, negated)| {
				let name = if negated {
					format!("no-{option}")
				} else {
					option.to_owned()
				};
				(name, option, negated)
			})
		})
	};
	if let Some((_, option, negated)) = spellings().find(|(name, ..)| name == spelled) {
		return Some((option, negated));
	}
	let mut prefixed =
		spellings().filter(|(name, ..)| !spelled.is_empty() && name.starts_with(spelled));
	let (_, option, negated) = prefixed.next()?;
	prefixed.next().is_none().then_some((option, negated))
}

/// What the builtin did with a `worktree add` request.
pub enum Outcome {
	/// Not reproducible in-process; the git binary runs instead.
	External,
	/// omp-vcs failed after starting; reported as a git `fatal:` error
	/// ([`FATAL_EXIT`]).
	Failed(String),
	/// Created: print [`Created::report`], then run [`Created::hook_args`].
	Created(Created),
}

/// Branch update preceding the worktree, as `git branch [-f]` would make it.
struct BranchStep {
	start: String,
	/// `-B` on an existing branch: move it rather than create it.
	reset: bool,
}

/// A resolved in-process `worktree add`.
struct Plan {
	repo:      GitRepo,
	path:      PathBuf,
	branch:    Option<BranchStep>,
	/// Branch to check out, or the commit-ish to detach at.
	target:    String,
	detach:    bool,
	preparing: Preparing,
	lock:      Option<String>,
	quiet:     bool,
}

impl Plan {
	/// Creates and optionally locks the worktree.
	fn add(self) -> omp_vcs::Result<Created> {
		self
			.repo
			.worktree_add(&self.path, &self.target, WorktreeAddOptions {
				detach:       self.detach,
				clone:        WorktreeClone::Auto,
				keep_changes: false,
			})?;
		let linked = GitRepo::require(&self.path)?;
		if let Some(reason) = &self.lock {
			// git's `write_file` terminates non-empty content with a newline.
			let content = if reason.is_empty() {
				String::new()
			} else {
				format!("{reason}\n")
			};
			std::fs::write(linked.info().git_dir.join("locked"), content)?;
		}
		Ok(Created {
			head:      linked.head_sha()?.unwrap_or_default(),
			oneline:   linked.log_onelines(1)?.pop().unwrap_or_default(),
			hook:      linked.hook_path("post-checkout")?,
			path:      self.path,
			preparing: self.preparing,
			quiet:     self.quiet,
		})
	}
}

/// Parenthesized detail of git's `Preparing worktree (…)` line.
enum Preparing {
	NewBranch(String),
	Resetting { branch: String, was: String },
	Checkout(String),
	Detached,
}

/// A worktree omp-vcs created, awaiting git's report and hook.
pub struct Created {
	path:      PathBuf,
	preparing: Preparing,
	/// Full id of the new worktree's HEAD.
	head:      String,
	/// `<short-id> <subject>` of the new worktree's HEAD.
	oneline:   String,
	hook:      Option<PathBuf>,
	quiet:     bool,
}

/// What `git worktree add` prints for a [`Created`] worktree.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Report {
	/// The `Preparing worktree (…)` line.
	pub stderr: String,
	/// The `HEAD is now at …` line.
	pub stdout: String,
}

impl Created {
	/// Path of the newly created worktree.
	pub fn path(&self) -> &Path {
		&self.path
	}

	/// What `git worktree add` prints (nothing under `-q`). The shell prints
	/// it, then runs [`Created::hook_args`].
	pub fn report(&self) -> Report {
		if self.quiet {
			return Report::default();
		}
		let detail = match &self.preparing {
			Preparing::NewBranch(branch) => format!("new branch '{branch}'"),
			Preparing::Resetting { branch, was } => {
				format!("resetting branch '{branch}'; was at {was}")
			},
			Preparing::Checkout(branch) => format!("checking out '{branch}'"),
			Preparing::Detached => {
				format!("detached HEAD {}", self.oneline.split(' ').next().unwrap_or_default())
			},
		};
		Report {
			stderr: format!("Preparing worktree ({detail})\n"),
			stdout: format!("HEAD is now at {}\n", self.oneline),
		}
	}

	/// git's arguments (without `git`) that run `post-checkout` as git does,
	/// in the new worktree; `None` without a hook (status 0). The shell runs
	/// them with stdout sent to stderr, and their status becomes the
	/// command's.
	pub fn hook_args(self) -> Option<Vec<String>> {
		self.hook.as_ref()?;
		let null_oid = "0".repeat(self.head.len());
		Some(vec![
			"-C".to_owned(),
			self.path.to_string_lossy().into_owned(),
			"hook".to_owned(),
			"run".to_owned(),
			"--ignore-missing".to_owned(),
			"post-checkout".to_owned(),
			"--".to_owned(),
			null_oid,
			self.head,
			"1".to_owned(),
		])
	}
}

/// Returns true when `argv` (including `argv[0]`, `"git"`) invokes the
/// `worktree add` subcommand after any leading git global options.
pub fn is_worktree_add_subcommand(argv: &[bstr::BString]) -> bool {
	let Some(args) = argv.get(1..) else {
		return false;
	};
	if !args.iter().any(|arg| arg.as_slice() == b"worktree") {
		return false;
	}
	let owned: Vec<String> = args
		.iter()
		.map(|arg| String::from_utf8_lossy(arg.as_slice()).into_owned())
		.collect();
	scan_git_global_dirs(Path::new(""), &owned).is_some_and(|(_, rest)| {
		rest.first().map(String::as_str) == Some("worktree")
			&& rest.get(1).map(String::as_str) == Some("add")
	})
}

/// Target worktree path from a `git [global-opts] worktree add [opts] <path>`
/// call. Resolves relative paths against `cwd` (after any leading `-C <dir>`).
pub fn parse_worktree_add_target(cwd: &Path, args: &[String]) -> Option<PathBuf> {
	if !args.iter().any(|arg| arg == "worktree") {
		return None;
	}
	let (base, rest) = scan_git_global_dirs(cwd, args)?;
	if rest.first().map(String::as_str) != Some("worktree")
		|| rest.get(1).map(String::as_str) != Some("add")
	{
		return None;
	}
	let parsed = parse_worktree_add_args(&rest[2..])?;
	let path = parsed.operands.first()?;
	Some(base.join(path))
}

struct ParsedWorktreeAdd {
	request:       AddRequest,
	create_branch: Option<String>,
	reset_branch:  Option<String>,
	checkout:      bool,
	lock:          bool,
	orphan:        bool,
	reason:        Option<String>,
	operands:      Vec<String>,
}

fn parse_worktree_add_args(args: &[String]) -> Option<ParsedWorktreeAdd> {
	let mut args = args.iter();
	let mut request = AddRequest::default();
	let mut create_branch = None;
	let mut reset_branch = None;
	let (mut checkout, mut lock, mut orphan) = (true, false, false);
	let mut reason = None;
	let mut operands = Vec::new();
	while let Some(arg) = args.next() {
		if arg == "--" || arg == "--end-of-options" {
			operands.extend(args.by_ref().cloned());
		} else if let Some(long) = arg.strip_prefix("--") {
			let (name, inline) = match long.split_once('=') {
				Some((name, value)) => (name, Some(value)),
				None => (long, None),
			};
			let (option, negated) = long_option(&LONG_OPTIONS, name)?;
			if option == "reason" && !negated {
				reason = Some(match inline {
					Some(value) => value.to_owned(),
					None => args.next()?.clone(),
				});
				continue;
			}
			if inline.is_some() {
				return None;
			}
			match option {
				// Force only matters for targets already in use, which git
				// handles.
				"force" => {},
				"orphan" => orphan = !negated,
				"detach" => request.detach = !negated,
				"checkout" => checkout = !negated,
				"lock" => lock = !negated,
				"reason" => reason = None,
				"quiet" => request.quiet = !negated,
				"track" => request.track = Some(!negated),
				"guess-remote" => request.guess_remote = Some(!negated),
				"relative-paths" => request.relative_paths = Some(!negated),
				_ => unreachable!("LONG_OPTIONS entry without a handler"),
			}
		} else if let Some(shorts) = arg.strip_prefix('-').filter(|shorts| !shorts.is_empty()) {
			for (at, flag) in shorts.char_indices() {
				match flag {
					'f' => {},
					'd' => request.detach = true,
					'q' => request.quiet = true,
					'b' | 'B' => {
						let rest = &shorts[at + 1..];
						let name = if rest.is_empty() {
							args.next()?.clone()
						} else {
							rest.to_owned()
						};
						*(if flag == 'b' {
							&mut create_branch
						} else {
							&mut reset_branch
						}) = Some(name);
						break;
					},
					_ => return None,
				}
			}
		} else {
			operands.push(arg.clone());
		}
	}
	Some(ParsedWorktreeAdd {
		request,
		create_branch,
		reset_branch,
		checkout,
		lock,
		orphan,
		reason,
		operands,
	})
}

fn scan_git_global_dirs<'a>(cwd: &Path, args: &'a [String]) -> Option<(PathBuf, &'a [String])> {
	let mut base = cwd.to_path_buf();
	let mut i = 0;
	while i < args.len() {
		let arg = args[i].as_str();
		if arg == "--" {
			i += 1;
			break;
		}
		if !arg.starts_with('-') {
			break;
		}
		match arg {
			"-C" => {
				base = base.join(args.get(i + 1)?);
				i += 2;
			},
			"-c" | "--git-dir" | "--work-tree" | "--namespace" | "--super-prefix" | "--config-env"
			| "--attr-source" => {
				args.get(i + 1)?;
				i += 2;
			},
			"--exec-path" | "--html-path" | "--man-path" | "--info-path" | "--version" | "-v"
			| "--help" | "-h" | "--list-cmds" => return None,
			a if a.starts_with("--list-cmds=") => return None,
			_ => {
				if let Some(dir) = arg.strip_prefix("-C") {
					base = base.join(dir);
				}
				i += 1;
			},
		}
	}
	Some((base, &args[i..]))
}

/// Whether git creates a branch from `start` without upstream tracking,
/// which is all `GitRepo::create_branch` does.
fn creates_untracked_branch(repo: &GitRepo, start: &str) -> omp_vcs::Result<bool> {
	if matches!(repo.config_get("branch.autoSetupMerge")?.as_deref(), Some("always" | "inherit")) {
		return Ok(false);
	}
	// `@{upstream}` forms and remote-tracking branches set up tracking by
	// default.
	Ok(!start.contains("@{")
		&& !start.starts_with("refs/remotes/")
		&& !repo.ref_exists(&format!("refs/remotes/{start}"))?)
}

/// A command-line switch when given, else the git boolean `key`.
fn resolve_flag(repo: &GitRepo, flag: Option<bool>, key: &str) -> omp_vcs::Result<bool> {
	flag.map_or_else(|| config_true(repo, key), Ok)
}

/// Reads a git boolean; valueless and unparsable entries count as unset.
fn config_true(repo: &GitRepo, key: &str) -> omp_vcs::Result<bool> {
	Ok(repo.config_get(key)?.is_some_and(|value| {
		matches!(value.to_ascii_lowercase().as_str(), "true" | "yes" | "on")
			|| value.parse::<i64>().is_ok_and(|number| number != 0)
	}))
}

/// Whether git may create a worktree at `path`: missing, or an empty directory.
fn vacant(path: &Path) -> bool {
	match std::fs::read_dir(path) {
		Ok(mut entries) => entries.next().is_none(),
		Err(err) => err.kind() == io::ErrorKind::NotFound,
	}
}

/// The absolute, symlink-free spelling git records for a worktree: the
/// deepest existing ancestor canonicalized, the missing tail appended.
/// `None` when the missing tail climbs (`missing/../x`).
#[cfg(not(windows))]
fn physical_path(path: &Path) -> Option<PathBuf> {
	let mut tail = Vec::new();
	for ancestor in path.ancestors() {
		if let Ok(real) = std::fs::canonicalize(ancestor) {
			return Some(tail.iter().rev().fold(real, |path, name| path.join(name)));
		}
		match ancestor.components().next_back()? {
			std::path::Component::Normal(name) => tail.push(name),
			_ => return None,
		}
	}
	None
}

/// Windows `canonicalize` yields verbatim (`\\?\`) paths git never writes;
/// `absolute` resolves `.` and `..` the way git's own normalization does.
#[cfg(windows)]
fn physical_path(path: &Path) -> Option<PathBuf> {
	std::path::absolute(path).ok()
}

#[cfg(test)]
mod tests {
	use super::*;

	fn parse(line: &str) -> Option<AddRequest> {
		AddRequest::parse(&line.split(' ').map(str::to_owned).collect::<Vec<_>>())
	}

	fn request(path: &str) -> AddRequest {
		AddRequest { path: path.to_owned(), ..AddRequest::default() }
	}

	#[test]
	fn parses_worktree_add_like_git() {
		assert_eq!(parse("worktree add ../wt"), Some(request("../wt")));
		assert_eq!(
			parse("-C repo --no-pager worktree add -qfbfeat ../wt main"),
			Some(AddRequest {
				dirs: vec!["repo".to_owned()],
				commit_ish: Some("main".to_owned()),
				new_branch: Some("feat".to_owned()),
				quiet: true,
				..request("../wt")
			})
		);
		// Options may follow operands; abbreviations and negations resolve;
		// the last of a repeated option wins.
		assert_eq!(
			parse("worktree add ../wt --det --no-q -B x -B y --no-detach"),
			Some(AddRequest { new_branch: Some("y".to_owned()), reset: true, ..request("../wt") })
		);
		assert_eq!(
			parse("worktree add --lo --reas=busy --no-guess ../wt"),
			Some(AddRequest {
				lock: Some("busy".to_owned()),
				guess_remote: Some(false),
				..request("../wt")
			})
		);
		assert_eq!(
			parse("worktree add --lock --reason x --no-reason --no-track ../wt"),
			Some(AddRequest {
				lock: Some(DEFAULT_LOCK_REASON.to_owned()),
				track: Some(false),
				..request("../wt")
			})
		);
		// `--` and `--end-of-options` make dash-led operands literal.
		assert_eq!(parse("worktree add -- -wt"), Some(request("-wt")));
		assert_eq!(parse("worktree add --end-of-options -wt"), Some(request("-wt")));
	}

	/// Every form below has behavior omp-vcs does not reproduce, or is an
	/// error git must report itself.
	#[test]
	fn leaves_other_invocations_to_git() {
		for line in [
			"status",
			"worktree list",
			"-c core.abbrev=12 worktree add ../wt",
			"--git-dir=.git worktree add ../wt",
			"worktree add",
			"worktree add ../wt main extra",
			"worktree add --orphan ../wt",
			"worktree add --no-checkout ../wt",
			"worktree add --reason x ../wt",
			"worktree add --r x ../wt",
			"worktree add --detach=yes ../wt",
			"worktree add -h",
			"worktree add -qx ../wt",
			"worktree add -b x --detach ../wt",
			"worktree add -b x -B y ../wt",
			"worktree add -b",
		] {
			assert_eq!(parse(line), None, "{line}");
		}
	}

	/// Runs `git` reading the same config sources the builtin's gix does: the
	/// real global/system files at their default paths (gix ignores
	/// `GIT_CONFIG_GLOBAL`/`SYSTEM`/`NOSYSTEM`, ignoring these matches it),
	/// and never `GIT_CONFIG_PARAMETERS` (gix does not read it at all).
	/// `GIT_CONFIG_COUNT`/`KEY_n`/`VALUE_n` are left alone: gix reads those
	/// from the process environment, so the helper must see them too.
	#[cfg(unix)]
	pub(super) fn git(dir: &Path, args: &[&str]) -> String {
		let output = std::process::Command::new("git")
			.args(args)
			.current_dir(dir)
			.env_remove("GIT_CONFIG_GLOBAL")
			.env_remove("GIT_CONFIG_SYSTEM")
			.env_remove("GIT_CONFIG_NOSYSTEM")
			.env_remove("GIT_CONFIG_PARAMETERS")
			.output()
			.expect("run git");
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).expect("utf8 git output")
	}

	/// Repository with one commit, an ignored build cache, and a
	/// `post-checkout` hook that records its arguments and directory.
	#[cfg(unix)]
	pub(super) fn fixture() -> (tempfile::TempDir, PathBuf) {
		let temp = tempfile::tempdir().expect("tempdir");
		let repo = std::fs::canonicalize(temp.path())
			.expect("canonical tempdir")
			.join("repo");
		std::fs::create_dir(&repo).expect("create repo");
		git(&repo, &["init", "-q", "-b", "main"]);
		git(&repo, &["config", "user.name", "t"]);
		git(&repo, &["config", "user.email", "t@t"]);
		// Pin what a developer's global config would change, locally so the
		// builtin's gix reads see it too: signing makes `git commit` and
		// `git tag` need a key (and a tag a message), and a global
		// `core.hooksPath` would skip the hook below. Absolute, because
		// `hook_path` joins a relative one onto the linked worktree's root.
		let hooks = repo.join(".git/hooks");
		git(&repo, &["config", "commit.gpgSign", "false"]);
		git(&repo, &["config", "tag.gpgSign", "false"]);
		git(&repo, &["config", "core.hooksPath", &hooks.to_string_lossy()]);
		// The builtin hands a form to git when these change worktree or branch
		// behavior, so the parity cases below need git's defaults.
		git(&repo, &["config", "worktree.useRelativePaths", "false"]);
		git(&repo, &["config", "worktree.guessRemote", "false"]);
		git(&repo, &["config", "branch.autoSetupMerge", "true"]);
		std::fs::write(repo.join(".gitignore"), "cache/\n").expect("write gitignore");
		std::fs::write(repo.join("tracked.txt"), "tracked\n").expect("write tracked");
		git(&repo, &["add", "."]);
		git(&repo, &["commit", "-q", "-m", "first commit"]);
		std::fs::create_dir(repo.join("cache")).expect("create cache");
		std::fs::write(repo.join("cache/blob"), "warm").expect("write cache");
		let hook = hooks.join("post-checkout");
		crate::testkit::program::write(
			&hook,
			"#!/bin/sh\necho \"$* $PWD\" > ../hook.log\necho hook-out\n",
			0o755,
		);
		(temp, repo)
	}

	/// Runs `command` in a one-shot shell with the builtin layers whose
	/// variables (`PI_SMART_GIT`, `PI_GIT_GUARD`) are in `layers` on, the
	/// others off.
	///
	/// The shell exports the test process's environment, where any
	/// `GIT_CONFIG*` variable would hand every `git` call to the binary and
	/// leave the builtin untested, so the command unsets them first. Setting
	/// the process environment instead would race the other tests' threads.
	#[cfg(unix)]
	pub(super) async fn run_with(
		repo: &Path,
		command: &str,
		layers: &[&str],
	) -> (Option<i32>, String) {
		use std::{
			io::{Read as _, Seek as _},
			os::unix::ffi::OsStrExt as _,
		};

		use bstr::BString;

		use crate::session::{RunOptions, RunStdio, Session, SessionConfig};

		let mut env: Vec<(BString, BString)> = std::env::vars_os()
			.filter(|(name, _)| {
				!["PI_SMART_GIT", "PI_GIT_GUARD", "PI_GIT_GUARD_OVNFS"]
					.contains(&name.to_str().unwrap_or(""))
			})
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		env.push(("PI_GIT_GUARD_OVNFS".into(), "".into()));
		for name in ["PI_SMART_GIT", "PI_GIT_GUARD"] {
			let on = if layers.contains(&name) { "1" } else { "0" };
			env.push((name.into(), on.into()));
		}
		let mut session = Session::new(SessionConfig {
			env,
			cwd: BString::from(repo.as_os_str().as_bytes()),
			fs: Box::new(crate::sys::StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			extras: None,
			output_decoding: None,
		})
		.expect("session");
		// stdout and stderr share one file (and its offset), so the
		// transcript keeps their order.
		let mut out = tempfile::tempfile().expect("transcript");
		let stdio = RunStdio {
			stdin:  Some(std::fs::File::open("/dev/null").expect("/dev/null")),
			stdout: Some(out.try_clone().expect("clone transcript")),
			stderr: Some(out.try_clone().expect("clone transcript")),
		};
		let options = RunOptions::new(format!("unset -v \"${{!GIT_CONFIG@}}\"; {command}"));
		let outcome = session
			.run_with(options, stdio, tokio_util::sync::CancellationToken::new())
			.await
			.expect("run");
		out.rewind().expect("rewind transcript");
		let mut text = String::new();
		out.read_to_string(&mut text).expect("read transcript");
		(Some(outcome.status), text)
	}

	#[cfg(unix)]
	async fn run(repo: &Path, command: &str) -> (Option<i32>, String) {
		run_with(repo, command, &["PI_SMART_GIT"]).await
	}

	/// Without `PI_SMART_GIT`, `git` is the plain binary: no clone, so the
	/// ignored cache stays behind.
	#[cfg(target_os = "macos")]
	#[tokio::test(flavor = "multi_thread")]
	async fn worktree_add_is_plain_git_unless_opted_in() {
		let (_temp, repo) = fixture();
		let (code, output) = run_with(&repo, "git worktree add ../wt", &[]).await;
		assert_eq!(code, Some(0), "{output}");
		let wt = repo.parent().expect("parent").join("wt");
		assert!(wt.join("tracked.txt").exists(), "git checked out the worktree");
		assert!(!wt.join("cache/blob").exists(), "git never copies ignored files");
	}

	/// Only the copy-on-write clone carries ignored files; git never does. The
	/// macOS temp dir is APFS, where the clone always works.
	#[cfg(unix)]
	fn assert_cloned(worktree: &Path) {
		if cfg!(target_os = "macos") {
			assert_eq!(
				std::fs::read_to_string(worktree.join("cache/blob")).expect("cloned cache"),
				"warm"
			);
		}
	}

	/// The in-process path must leave a worktree git itself accepts, print
	/// git's report, and run `post-checkout` like git does.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn worktree_add_creates_git_compatible_worktree() {
		let (_temp, repo) = fixture();
		let (code, output) = run(&repo, "git worktree add ../wt").await;
		assert_eq!(code, Some(0), "{output}");

		let wt = repo.parent().expect("parent").join("wt");
		let head = git(&repo, &["rev-parse", "HEAD"]);
		let head = head.trim();
		let short = git(&repo, &["rev-parse", "--short", "HEAD"]);
		assert!(output.contains("Preparing worktree (new branch 'wt')"), "{output}");
		assert!(
			output.contains(&format!("HEAD is now at {} first commit", short.trim())),
			"{output}"
		);
		assert!(output.contains("hook-out"), "hook stdout reaches the transcript: {output}");

		let listed = git(&repo, &["worktree", "list", "--porcelain"]);
		assert!(
			listed.contains(&format!("worktree {}\nHEAD {head}\nbranch refs/heads/wt", wt.display())),
			"{listed}"
		);
		assert_eq!(git(&wt, &["status", "--porcelain"]), "");
		let hook_log = std::fs::read_to_string(repo.parent().expect("parent").join("hook.log"))
			.expect("post-checkout ran");
		assert_eq!(hook_log.trim(), format!("{} {head} 1 {}", "0".repeat(head.len()), wt.display()));
		assert_cloned(&wt);
	}

	/// Detaching at a tag, checking out an existing branch, resetting one with
	/// `-B`, and locking are distinct git outcomes the builtin must reproduce.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn worktree_add_reproduces_git_target_forms() {
		let (_temp, repo) = fixture();
		git(&repo, &["branch", "side"]);
		git(&repo, &["branch", "old"]);
		git(&repo, &["tag", "v1"]);
		let was = git(&repo, &["rev-parse", "--short", "old"]);
		git(&repo, &["commit", "-q", "--allow-empty", "-m", "second"]);

		let (code, output) = run(
			&repo,
			"git worktree add -q ../tagged v1 && git worktree add ../side side && git worktree add \
			 --lock --reason busy -B old ../old",
		)
		.await;
		assert_eq!(code, Some(0), "{output}");
		assert!(!output.contains("detached HEAD"), "-q silences the report: {output}");
		assert!(output.contains("Preparing worktree (checking out 'side')"), "{output}");
		assert!(
			output.contains(&format!(
				"Preparing worktree (resetting branch 'old'; was at {})",
				was.trim()
			)),
			"{output}"
		);

		let parent = repo.parent().expect("parent");
		assert_eq!(
			git(&parent.join("tagged"), &["rev-parse", "--abbrev-ref", "HEAD"]).trim(),
			"HEAD"
		);
		assert_eq!(git(&parent.join("side"), &["symbolic-ref", "--short", "HEAD"]).trim(), "side");
		assert!(git(&repo, &["branch", "--list", "v1"]).is_empty(), "a tag must not become a branch");
		assert_eq!(git(&repo, &["rev-parse", "old"]), git(&repo, &["rev-parse", "HEAD"]));
		assert!(
			git(&repo, &["reflog", "-1", "--format=%gs", "old"]).starts_with("branch: Reset to HEAD"),
			"-B records a reset, not a creation"
		);
		let listed = git(&repo, &["worktree", "list", "--porcelain"]);
		assert!(listed.contains("branch refs/heads/old\nlocked busy\n"), "{listed}");
		assert_cloned(&parent.join("old"));
	}

	/// Anything the builtin does not serve still reaches git with its
	/// arguments, output, and exit status intact.
	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn unsupported_invocations_run_the_git_binary() {
		let (_temp, repo) = fixture();
		let (code, output) =
			run(&repo, "git worktree add --no-checkout ../bare-wt && git rev-parse --abbrev-ref HEAD")
				.await;
		assert_eq!(code, Some(0), "{output}");
		assert!(output.ends_with("main\n"), "{output}");
		let wt = repo.parent().expect("parent").join("bare-wt");
		assert!(!wt.join("tracked.txt").exists(), "--no-checkout handled by git");

		// Branch already checked out: git's own fatal error and status. Git
		// 2.43 says "is already used by worktree at"; git 2.39 (Debian
		// bookworm) says "is already checked out at".
		let (code, output) = run(&repo, "git worktree add ../again main").await;
		assert_eq!(code, Some(128), "{output}");
		assert!(
			output.contains("fatal: 'main' is already used by worktree at")
				|| output.contains("fatal: 'main' is already checked out at"),
			"{output}"
		);
	}

	#[test]
	fn parses_worktree_add_targets_across_git_option_forms() {
		let cwd = Path::new("/repo");
		let target = |line: &str| {
			let args: Vec<String> = line.split(' ').map(str::to_owned).collect();
			parse_worktree_add_target(cwd, &args)
		};
		assert_eq!(target("status"), None);
		assert_eq!(target("worktree list"), None);
		assert_eq!(target("worktree add"), None);
		assert_eq!(target("worktree add ../wt"), Some(PathBuf::from("/repo/../wt")));
		assert_eq!(target("-C sub --no-pager --exec-path worktree add -qfbfeat ../wt main"), None);
		assert_eq!(
			target("-C sub --no-pager --exec-path=/custom worktree add -qfbfeat ../wt main"),
			Some(PathBuf::from("/repo/sub/../wt"))
		);
		assert_eq!(target("--git-dir worktree -c"), None);
		assert_eq!(target("--git-dir worktree --git-dir"), None);
		assert!(!is_worktree_add_subcommand(&[
			"git".into(),
			"--git-dir".into(),
			"worktree".into(),
			"-c".into(),
		]));
		assert!(!is_worktree_add_subcommand(&["git".into(), "worktree".into(), "list".into(),]));
		assert!(is_worktree_add_subcommand(&[
			"git".into(),
			"worktree".into(),
			"add".into(),
			"../wt".into(),
		]));
		assert_eq!(
			target("-Csub --attr-source HEAD worktree add -B feat --reas why ../wt"),
			Some(PathBuf::from("/repo/sub/../wt"))
		);
		assert_eq!(
			target("worktree add --reason=busy --end-of-options -dash-wt"),
			Some(PathBuf::from("/repo/-dash-wt"))
		);
		assert_eq!(target("worktree add -- -dash-wt"), Some(PathBuf::from("/repo/-dash-wt")));
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn created_worktrees_report_smart_git_and_isolate_background_runs() {
		use std::os::unix::ffi::OsStrExt as _;

		use bstr::BString;

		use crate::session::{RunOptions, RunStdio, Session, SessionConfig};

		let (_temp, repo) = fixture();
		let mut env: Vec<(BString, BString)> = std::env::vars_os()
			.filter(|(name, _)| {
				!["PI_SMART_GIT", "PI_GIT_GUARD", "PI_GIT_GUARD_OVNFS"]
					.contains(&name.to_str().unwrap_or(""))
			})
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		env.push(("PI_SMART_GIT".into(), "1".into()));
		let mut session = Session::new(SessionConfig {
			env,
			cwd: BString::from(repo.as_os_str().as_bytes()),
			fs: Box::new(crate::sys::StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			output_decoding: None,
			extras: None,
		})
		.expect("session");
		let run_cmd = async |session: &mut Session, cmd: &str| {
			let stdio = RunStdio {
				stdin:  Some(std::fs::File::open("/dev/null").expect("/dev/null")),
				stdout: None,
				stderr: None,
			};
			session
				.run_with(
					RunOptions::new(format!("unset -v \"${{!GIT_CONFIG@}}\"; {cmd}")),
					stdio,
					tokio_util::sync::CancellationToken::new(),
				)
				.await
				.expect("run")
		};
		let smart = run_cmd(&mut session, "git worktree add ../smart-wt").await;
		assert_eq!(smart.status, 0);
		assert_eq!(smart.created_worktrees, vec![
			repo
				.parent()
				.expect("parent")
				.join("smart-wt")
				.to_string_lossy()
				.into_owned()
		]);

		// Background worktree creation from a prior run must not leak into the
		// next foreground command.
		let _bg = run_cmd(&mut session, "{ /bin/sleep 0.05; git worktree add ../bg-wt; } &").await;
		let fg = run_cmd(&mut session, "/bin/sleep 0.15; git status >/dev/null").await;
		assert_eq!(fg.status, 0);
		assert!(fg.created_worktrees.is_empty(), "{:?}", fg.created_worktrees);

		let parent = repo.parent().expect("parent");
		let subshell = run_cmd(&mut session, "(git worktree add ../subshell-wt)").await;
		assert_eq!(subshell.status, 0);
		assert_eq!(subshell.created_worktrees, vec![
			parent.join("subshell-wt").to_string_lossy().into_owned()
		]);

		let pipe = run_cmd(&mut session, "git worktree add ../pipe-wt | cat").await;
		assert_eq!(pipe.status, 0);
		assert_eq!(pipe.created_worktrees, vec![
			parent.join("pipe-wt").to_string_lossy().into_owned()
		]);

		let timeout = run_cmd(&mut session, "timeout 10 git worktree add ../timeout-wt").await;
		assert_eq!(timeout.status, 0);
		assert_eq!(timeout.created_worktrees, vec![
			parent.join("timeout-wt").to_string_lossy().into_owned()
		]);

		// Synchronized background worktree creation must not be attributed to
		// the foreground run even after waiting for it to finish.
		let bg_sync = run_cmd(&mut session, "{ git worktree add ../bg-sync-wt; } & wait").await;
		assert_eq!(bg_sync.status, 0);
		assert!(bg_sync.created_worktrees.is_empty(), "{:?}", bg_sync.created_worktrees);
		assert!(parent.join("bg-sync-wt/.git").is_file());
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn smart_git_records_created_worktree_when_post_checkout_hook_fails() {
		use std::os::unix::{ffi::OsStrExt as _, fs::PermissionsExt as _};

		use bstr::BString;

		use crate::session::{RunOptions, RunStdio, Session, SessionConfig};

		let (_temp, repo) = fixture();
		let hooks_dir = repo.join(".git/hooks");
		std::fs::create_dir_all(&hooks_dir).expect("hooks dir");
		let hook = hooks_dir.join("post-checkout");
		std::fs::write(&hook, "#!/bin/sh\nexit 7\n").expect("write hook");
		let mut perms = std::fs::metadata(&hook).expect("hook meta").permissions();
		perms.set_mode(0o755);
		std::fs::set_permissions(&hook, perms).expect("chmod hook");

		let mut env: Vec<(BString, BString)> = std::env::vars_os()
			.filter(|(name, _)| {
				!["PI_SMART_GIT", "PI_GIT_GUARD", "PI_GIT_GUARD_OVNFS"]
					.contains(&name.to_str().unwrap_or(""))
			})
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		env.push(("PI_SMART_GIT".into(), "1".into()));
		let mut session = Session::new(SessionConfig {
			env,
			cwd: BString::from(repo.as_os_str().as_bytes()),
			fs: Box::new(crate::sys::StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			output_decoding: None,
			extras: None,
		})
		.expect("session");
		let stdio = RunStdio {
			stdin:  Some(std::fs::File::open("/dev/null").expect("/dev/null")),
			stdout: None,
			stderr: None,
		};
		let out = session
			.run_with(
				RunOptions::new("unset -v \"${!GIT_CONFIG@}\"; git worktree add ../hook-fail-wt"),
				stdio,
				tokio_util::sync::CancellationToken::new(),
			)
			.await
			.expect("run");
		assert_eq!(out.status, 7);
		assert_eq!(out.created_worktrees, vec![
			repo
				.parent()
				.expect("parent")
				.join("hook-fail-wt")
				.to_string_lossy()
				.into_owned()
		]);
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn type_and_command_v_resolve_git_from_path_when_layers_are_off() {
		use std::os::unix::ffi::OsStrExt as _;

		use bstr::BString;

		use crate::session::{RunOptions, RunStdio, Session, SessionConfig};

		let (_temp, repo) = fixture();
		let env: Vec<(BString, BString)> = std::env::vars_os()
			.filter(|(name, _)| {
				!["PI_SMART_GIT", "PI_GIT_GUARD", "PI_GIT_GUARD_OVNFS"]
					.contains(&name.to_str().unwrap_or(""))
			})
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		let mut session = Session::new(SessionConfig {
			env,
			cwd: BString::from(repo.as_os_str().as_bytes()),
			fs: Box::new(crate::sys::StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			output_decoding: None,
			extras: None,
		})
		.expect("session");

		let run_capture = async |session: &mut Session, cmd: &str| {
			let (r, w) = std::io::pipe().expect("pipe");
			let stdio = RunStdio {
				stdin:  Some(std::fs::File::open("/dev/null").expect("/dev/null")),
				stdout: Some(std::fs::File::from(std::os::fd::OwnedFd::from(
					w.try_clone().expect("clone"),
				))),
				stderr: Some(std::fs::File::from(std::os::fd::OwnedFd::from(w))),
			};
			let out = session
				.run_with(RunOptions::new(cmd), stdio, tokio_util::sync::CancellationToken::new())
				.await
				.expect("run");
			let mut buf = String::new();
			std::io::Read::read_to_string(&mut { r }, &mut buf).expect("read");
			(out.status, buf)
		};

		let (status, out) = run_capture(&mut session, "type -t git").await;
		assert_eq!(status, 0, "{out}");
		assert_eq!(out.trim(), "file");

		let (status, out) = run_capture(&mut session, "command -v git").await;
		assert_eq!(status, 0, "{out}");
		assert!(out.trim().ends_with("/git"), "{out}");

		let (status, out) = run_capture(&mut session, "PATH=/nonexistent type -t git").await;
		assert_ne!(status, 0, "{out}");
		assert!(out.trim().is_empty(), "{out}");

		let (status, out) = run_capture(&mut session, "PATH=/nonexistent command -v git").await;
		assert_ne!(status, 0, "{out}");
		assert!(out.trim().is_empty(), "{out}");
	}

	#[cfg(unix)]
	#[tokio::test(flavor = "multi_thread")]
	async fn created_worktrees_report_external_git_when_layers_are_off() {
		use std::os::unix::ffi::OsStrExt as _;

		use bstr::BString;

		use crate::session::{RunOptions, RunStdio, Session, SessionConfig};

		let (_temp, repo) = fixture();
		let env: Vec<(BString, BString)> = std::env::vars_os()
			.filter(|(name, _)| {
				!["PI_SMART_GIT", "PI_GIT_GUARD", "PI_GIT_GUARD_OVNFS"]
					.contains(&name.to_str().unwrap_or(""))
			})
			.map(|(k, v)| (BString::from(k.as_bytes()), BString::from(v.as_bytes())))
			.collect();
		let mut session = Session::new(SessionConfig {
			env,
			cwd: BString::from(repo.as_os_str().as_bytes()),
			fs: Box::new(crate::sys::StdFs::default()),
			vfs: None,
			runtime: tokio::runtime::Handle::current(),
			output_decoding: None,
			extras: None,
		})
		.expect("session");
		let run_cmd = async |session: &mut Session, cmd: &str| {
			let stdio = RunStdio {
				stdin:  Some(std::fs::File::open("/dev/null").expect("/dev/null")),
				stdout: None,
				stderr: None,
			};
			session
				.run_with(
					RunOptions::new(format!("unset -v \"${{!GIT_CONFIG@}}\"; {cmd}")),
					stdio,
					tokio_util::sync::CancellationToken::new(),
				)
				.await
				.expect("run")
		};
		let parent = repo.parent().expect("parent");
		let canon = |name: &str| {
			std::fs::canonicalize(parent.join(name))
				.expect("canonicalize")
				.to_string_lossy()
				.into_owned()
		};

		let ext = run_cmd(&mut session, "git worktree add ../ext-wt").await;
		assert_eq!(ext.status, 0);
		assert_eq!(ext.created_worktrees, vec![canon("ext-wt")]);

		let failed = run_cmd(&mut session, "git worktree add ../ext-wt").await;
		assert_ne!(failed.status, 0);
		assert!(failed.created_worktrees.is_empty(), "{:?}", failed.created_worktrees);

		let env_wt = run_cmd(&mut session, "env FOO=1 git worktree add ../env-wt").await;
		assert_eq!(env_wt.status, 0);
		assert_eq!(env_wt.created_worktrees, vec![canon("env-wt")]);

		let bash_wt = run_cmd(&mut session, "bash -c 'git worktree add ../bash-wt'").await;
		assert_eq!(bash_wt.status, 0);
		assert_eq!(bash_wt.created_worktrees, vec![canon("bash-wt")]);

		let nohup_wt =
			run_cmd(&mut session, "nohup git worktree add ../nohup-wt >/dev/null 2>&1 &").await;
		assert_eq!(nohup_wt.status, 0);
		assert!(nohup_wt.created_worktrees.is_empty(), "{:?}", nohup_wt.created_worktrees);
	}
}

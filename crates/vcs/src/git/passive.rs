//! Keeps `git status` from running programs a repository names.
//!
//! omp polls status without being asked, in directories whose `.git` may have
//! been prepared by someone else (an unpacked archive, a shared drive). Git
//! honors the repository's config there, and status runs two kinds of command
//! out of it: a `core.fsmonitor` hook, and the `filter.<driver>` commands that
//! convert files whose stat data differs from the index, which is every file
//! after unpacking. Submodules are walked under their own config.
//!
//! [`StatusGuard`] lists that config with git itself, so includes and
//! precedence cannot be read differently, and overrides what the repository
//! contributed. Overrides reach the submodules, so theirs are collected too.
//! Filters the user configured (Git LFS) keep working; a driver only the
//! repository defines does not run, so a touched file under one reads as
//! modified until a git command refreshes the index.

use std::{
	collections::{BTreeMap, BTreeSet, HashSet},
	path::PathBuf,
	time::Instant,
};

use gix::config::source::Kind;

use super::{GitRepo, cli, open};
use crate::error::{Error, Result};

/// Config that names a program status runs. `core.worktree` names none but
/// moves the checkout, and with it the submodules status walks.
const CONFIG_PATTERN: &str = r"^(core\.(fsmonitor|worktree)$|filter\.|lfs\..*\.clean$)";

/// Overrides for one status invocation.
#[derive(Debug)]
pub(crate) struct StatusGuard {
	/// Values for `-c`.
	pub overrides:         Vec<String>,
	/// Whether status must stay out of submodules: their config could not all be
	/// read, or no one set of overrides fits every checkout.
	pub ignore_submodules: bool,
	/// Values for `-c` that switch off every filter driver, the user's too.
	pub filters_off:       Vec<String>,
}

/// Driver and setting of a `filter.<driver>.<setting>`.
type FilterKey = (String, String);

#[derive(Debug, Default)]
struct FilterSetting {
	from_repository: bool,
	/// What follows the key in the `-c` that puts the user's own value back:
	/// `=<value>`, or nothing for a key set without one.
	trusted:         Option<String>,
}

/// Program-naming config of one checkout.
#[derive(Debug, Default)]
struct CheckoutConfig {
	filters:        BTreeMap<FilterKey, FilterSetting>,
	fsmonitor_hook: bool,
	/// The repository adds a Git LFS extension: a command `git-lfs clean` runs,
	/// so even the user's own LFS filter would execute it.
	lfs_extension:  bool,
	worktree:       Option<String>,
}

/// The config of a checkout and the submodules status enters from it.
struct Walk {
	/// Superproject first.
	configs:  Vec<CheckoutConfig>,
	seen:     HashSet<PathBuf>,
	/// Shared by every git call, and by the status that follows.
	deadline: Instant,
}

impl GitRepo {
	/// Derive the overrides a passive status of this checkout needs, by
	/// `deadline`.
	///
	/// # Errors
	/// When git cannot list the config in time, or the repository defines a
	/// driver whose name cannot be overridden. Status must not run then.
	pub(super) fn status_guard(&self, deadline: Instant) -> Result<StatusGuard> {
		let mut walk = Walk { configs: Vec::new(), seen: HashSet::new(), deadline };
		let complete = walk.add_checkout(self)?;
		let filters_off = filters_off(&walk.configs);
		if complete && let Some(overrides) = shared_overrides(&walk.configs) {
			return Ok(StatusGuard { overrides, ignore_submodules: false, filters_off });
		}
		let overrides = shared_overrides(&walk.configs[..1]).ok_or_else(|| {
			Error::backend(
				"git status",
				"the repository's config has a filter that cannot be disabled",
			)
		})?;
		Ok(StatusGuard { overrides, ignore_submodules: true, filters_off })
	}

	/// [`gix`](Self::gix) without the filter drivers [`StatusGuard`] overrides,
	/// for the in-process status fallbacks.
	pub(super) fn gix_passive(&self) -> Result<gix::Repository> {
		let mut repo = self.gix()?;
		let mut config = repo.config_snapshot_mut();
		let lfs_extension = config
			.sections_by_name("lfs")
			.into_iter()
			.flatten()
			.any(|section| {
				section.meta().source.kind() == Kind::Repository && section.value("clean").is_some()
			});
		let untrusted: Vec<_> = config
			.sections_and_ids_by_name("filter")
			.into_iter()
			.flatten()
			.filter(|(section, _)| lfs_extension || section.meta().source.kind() == Kind::Repository)
			.map(|(_, id)| id)
			.collect();
		for id in untrusted {
			config.remove_section_by_id(id);
		}
		config
			.commit()
			.map_err(|err| Error::backend("git open", err))?;
		Ok(repo)
	}
}

impl Walk {
	/// Collect the config of `repo` and of every submodule status would enter.
	/// `false` when some submodule could not be accounted for.
	fn add_checkout(&mut self, repo: &GitRepo) -> Result<bool> {
		let root = repo.root().canonicalize()?;
		if !self.seen.insert(root.clone()) {
			return Ok(true);
		}
		// Status enters a submodule by its git dir, which skips the ownership
		// check. Discovery would apply it, and list nothing for a submodule
		// owned by someone else.
		let args = ["--git-dir=.git", "config", "--show-scope", "-z", "--get-regexp", CONFIG_PATTERN]
			.map(str::to_owned);
		let timeout = self.deadline.saturating_duration_since(Instant::now());
		let output = cli::run_sync(repo.root(), &args, timeout)?;
		// Exit 1: nothing matched.
		let listing = if output.exit_code == 1 {
			String::new()
		} else {
			output.into_checked(&args)?.stdout
		};
		if cli::is_truncated(&listing) {
			return Err(Error::OutputTooLarge {
				operation: "git config",
				limit:     cli::OUTPUT_LIMIT_BYTES,
			});
		}
		let config = CheckoutConfig::parse(&listing);
		let relocated = config.worktree.as_ref().is_some_and(|worktree| {
			let worktree = repo.info().git_dir.join(worktree);
			worktree.canonicalize().ok().as_ref() != Some(&root)
		});
		self.configs.push(config);
		if relocated {
			return Ok(false);
		}
		let Ok(index) = repo
			.gix_objects()
			.and_then(|gix| open::load_index_or_empty(&gix, "git status"))
		else {
			return Ok(false);
		};
		// Git never folds a submodule into a sparse directory entry, but a
		// crafted index can.
		let mut complete = !index.is_sparse();
		for entry in index.entries() {
			if entry.mode != gix::index::entry::Mode::COMMIT {
				continue;
			}
			let Ok(path) = gix::path::from_bstr(entry.path(&index)) else {
				complete = false;
				continue;
			};
			let path = repo.root().join(path);
			// Not checked out: status does not enter it.
			if path.join(".git").symlink_metadata().is_err() {
				continue;
			}
			complete &= match GitRepo::discover(&path) {
				Ok(Some(submodule))
					if submodule.root().canonicalize().ok() == path.canonicalize().ok() =>
				{
					self.add_checkout(&submodule)?
				},
				_ => false,
			};
		}
		Ok(complete)
	}
}

impl CheckoutConfig {
	/// Parse a `git config --show-scope -z` listing.
	fn parse(listing: &str) -> Self {
		let mut config = Self::default();
		let mut fields = listing.split('\0');
		while let (Some(scope), Some(entry)) = (fields.next(), fields.next()) {
			let from_repository = !matches!(scope, "system" | "global" | "command");
			let (key, value) = entry
				.split_once('\n')
				.map_or((entry, None), |(key, value)| (key, Some(value)));
			if key == "core.fsmonitor" {
				// Anything but the switch for git's own daemon. Releases before
				// 2.36 run even the other boolean words as commands. The value may
				// be relative (`.git/hooks/…`), so a hook from the user's config is
				// the repository's program too.
				config.fsmonitor_hook |= value.is_some_and(|value| !value.eq_ignore_ascii_case("true"));
			} else if key == "core.worktree" {
				config.worktree = value.map(str::to_owned);
			} else if key.starts_with("lfs.") {
				config.lfs_extension |= from_repository;
			} else if let Some((driver, setting)) = key
				.strip_prefix("filter.")
				.and_then(|key| key.rsplit_once('.'))
				&& matches!(setting, "clean" | "process" | "required")
			{
				let filter = config
					.filters
					.entry((driver.to_owned(), setting.to_owned()))
					.or_default();
				if from_repository {
					filter.from_repository = true;
				} else {
					filter.trusted = Some(value.map_or_default(|value| format!("={value}")));
				}
			}
		}
		config
	}

	fn trusted(&self, key: &FilterKey) -> Option<&str> {
		self.filters.get(key)?.trusted.as_deref()
	}
}

/// `-c` values that put the user's settings back over the repositories', or
/// switch a setting off where the user has none.
///
/// One set applies to every checkout, so this is `None` when the user's config
/// differs between them (`includeIf`) for a filter that needs an override, and
/// when a driver's name cannot be written in one.
fn shared_overrides(configs: &[CheckoutConfig]) -> Option<Vec<String>> {
	let mut out = Vec::new();
	if configs.iter().any(|config| config.fsmonitor_hook) {
		out.push(cli::FSMONITOR_OFF.to_owned());
	}
	let lfs_extension = configs.iter().any(|config| config.lfs_extension);
	let overridden: BTreeSet<&FilterKey> = configs
		.iter()
		.flat_map(|config| &config.filters)
		.filter(|(_, filter)| lfs_extension || filter.from_repository)
		.map(|(key, _)| key)
		.collect();
	for key in overridden {
		let (driver, setting) = key;
		// `-c` ends the key at the first `=`, and a name that is not UTF-8 was
		// not captured intact: the override would miss the driver.
		if driver.contains(['=', char::REPLACEMENT_CHARACTER]) {
			return None;
		}
		let trusted = if lfs_extension {
			None
		} else {
			let mut values = configs.iter().map(|config| config.trusted(key));
			let first = values.next()?;
			if !values.all(|value| value == first) {
				return None;
			}
			first
		};
		let off = if setting == "required" { "=false" } else { "=" };
		out.push(format!("filter.{driver}.{setting}{}", trusted.unwrap_or(off)));
	}
	Some(out)
}

/// `-c` values that switch off every filter driver of `configs`.
fn filters_off(configs: &[CheckoutConfig]) -> Vec<String> {
	let drivers: BTreeSet<&str> = configs
		.iter()
		.flat_map(|config| config.filters.keys())
		.map(|(driver, _)| driver.as_str())
		.collect();
	drivers
		.into_iter()
		.flat_map(|driver| {
			["clean=", "process=", "required=false"].map(|off| format!("filter.{driver}.{off}"))
		})
		.collect()
}

#[cfg(test)]
mod tests {
	use std::{fs, path::Path, process::Command, time::SystemTime};

	use tempfile::TempDir;

	use super::*;
	use crate::types::StatusOptions;

	const MARKER: &str = "executed";

	fn git(cwd: &Path, args: &[&str]) -> String {
		let out = Command::new("git")
			.current_dir(cwd)
			.args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
			.args(["-c", "protocol.file.allow=always"])
			.args(args)
			.output()
			.expect("run git");
		assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
		String::from_utf8(out.stdout).expect("utf-8")
	}

	fn commit_file(root: &Path) {
		git(root, &["init", "-q", "-b", "main"]);
		fs::write(root.join("app.py"), "print()\n").expect("write");
		git(root, &["add", "."]);
		git(root, &["commit", "-q", "-m", "init"]);
	}

	/// Unpacking an archive leaves the content alone but not the stat data.
	fn touch(path: &Path) {
		fs::File::options()
			.write(true)
			.open(path)
			.and_then(|file| file.set_modified(SystemTime::UNIX_EPOCH))
			.expect("touch");
	}

	/// Run every file under `git_dir`'s checkout through `driver`.
	fn assign_filter(git_dir: &Path, driver: &str) {
		fs::create_dir_all(git_dir.join("info")).expect("mkdir");
		fs::write(git_dir.join("info/attributes"), format!("*.py filter={driver}\n")).expect("write");
	}

	/// A repository one `poison` away from executing code, and the command that
	/// leaves the marker.
	fn poisoned(poison: impl FnOnce(&Path, &str)) -> (TempDir, GitRepo, PathBuf) {
		let dir = tempfile::tempdir().expect("tempdir");
		let root = dir.path().join("project");
		fs::create_dir(&root).expect("mkdir");
		commit_file(&root);
		let marker = dir.path().join(MARKER);
		poison(&root, &format!("echo ran >>'{}'", marker.display()));
		touch(&root.join("app.py"));
		let repo = GitRepo::discover(&root)
			.expect("discover")
			.expect("repository");
		(dir, repo, marker)
	}

	/// Plain `git status` must leave the marker, or the case proves nothing.
	fn assert_poison_works(root: &Path, marker: &Path) {
		let _ = Command::new("git")
			.current_dir(root)
			.args(["--no-optional-locks", "status", "--porcelain"])
			.output()
			.expect("run git");
		assert!(marker.exists(), "fixture does not execute");
		fs::remove_file(marker).expect("reset marker");
	}

	fn assert_status_is_inert(poison: impl FnOnce(&Path, &str), expected: &str) {
		let (_dir, repo, marker) = poisoned(poison);
		assert_poison_works(repo.root(), &marker);
		let status = repo
			.status_porcelain(&StatusOptions::default())
			.expect("status");
		assert!(!marker.exists(), "status ran the repository's command");
		assert_eq!(status, expected);
		repo
			.status_porcelain_gix(&StatusOptions::default())
			.expect("in-process status");
		assert!(!marker.exists(), "in-process status ran the repository's command");
	}

	#[test]
	fn status_does_not_run_an_fsmonitor_hook() {
		assert_status_is_inert(
			|root, command| {
				git(root, &["config", "core.fsmonitor", &format!("{command}; false")]);
			},
			"",
		);
	}

	#[test]
	fn status_does_not_run_clean_filters() {
		assert_status_is_inert(
			|root, command| {
				git(root, &["config", "filter.poc.clean", &format!("{command}; cat")]);
				git(root, &["config", "filter.poc.required", "true"]);
				assign_filter(&root.join(".git"), "poc");
			},
			"",
		);
	}

	#[test]
	fn status_does_not_run_filters_from_included_config() {
		assert_status_is_inert(
			|root, command| {
				let included = root.join(".git/extra");
				let included = included.to_str().expect("utf-8");
				git(root, &["config", "-f", included, "filter.poc.process", command]);
				git(root, &["config", "includeIf.onbranch:main.path", "extra"]);
				assign_filter(&root.join(".git"), "poc");
			},
			"",
		);
	}

	#[test]
	fn status_does_not_run_a_submodules_programs_but_reports_its_changes() {
		assert_status_is_inert(
			|root, command| {
				let sub = add_submodule(root);
				git(&sub, &["config", "filter.poc.clean", &format!("{command}; cat")]);
				git(&sub, &["config", "core.fsmonitor", &format!("{command}; false")]);
				assign_filter(&root.join(".git/modules/sub"), "poc");
				touch(&sub.join("app.py"));
				fs::write(sub.join("new.txt"), "").expect("write");
			},
			" M sub\n",
		);
	}

	#[test]
	fn status_does_not_enter_submodules_of_a_relocated_worktree() {
		assert_status_is_inert(
			|root, command| {
				let moved = root.parent().expect("parent").join("moved");
				fs::create_dir(&moved).expect("mkdir");
				fs::copy(root.join("app.py"), moved.join("app.py")).expect("copy");
				let sub = moved.join("sub");
				fs::create_dir(&sub).expect("mkdir");
				commit_file(&sub);
				git(root, &["config", "core.worktree", moved.to_str().expect("utf-8")]);
				git(&moved, &["--git-dir", "../project/.git", "add", "sub"]);
				git(&moved, &["--git-dir", "../project/.git", "commit", "-q", "-m", "sub"]);
				git(&sub, &["config", "filter.poc.clean", &format!("{command}; cat")]);
				assign_filter(&sub.join(".git"), "poc");
				touch(&sub.join("app.py"));
			},
			"",
		);
	}

	/// A partial clone's missing objects are fetched from a remote whose
	/// transport command the repository picks.
	#[test]
	fn status_does_not_fetch_missing_objects() {
		let (_dir, repo, marker) = poisoned(|root, command| {
			let tree = git(root, &["rev-parse", "HEAD:"]);
			let (fanout, rest) = tree.trim().split_at(2);
			fs::remove_file(root.join(".git/objects").join(fanout).join(rest)).expect("remove");
			for (key, value) in [
				("core.repositoryFormatVersion", "1"),
				("extensions.partialClone", "origin"),
				("remote.origin.url", "ssh://host/repo"),
				("remote.origin.promisor", "true"),
				("core.sshCommand", command),
			] {
				git(root, &["config", key, value]);
			}
		});
		assert_poison_works(repo.root(), &marker);
		assert!(
			repo.status_porcelain(&StatusOptions::default()).is_err(),
			"the tree is gone, so status cannot answer"
		);
		assert!(!marker.exists(), "status ran the repository's transport command");
	}

	#[test]
	fn status_refuses_a_driver_it_cannot_override() {
		let (_dir, repo, marker) = poisoned(|root, command| {
			git(root, &["config", "filter.a=b.clean", &format!("{command}; cat")]);
			assign_filter(&root.join(".git"), "a=b");
		});
		assert_poison_works(repo.root(), &marker);
		assert!(repo.status_porcelain(&StatusOptions::default()).is_err());
		assert!(!marker.exists(), "status ran the repository's command");
	}

	/// Set on a re-executed copy of this test binary: the checkout to probe.
	const CHILD_ROOT: &str = "OMP_PASSIVE_TEST_ROOT";

	/// Run `test` again with `env` in place from the start; `set_var` would be
	/// seen by every other thread of this process.
	fn rerun(test: &str, root: &Path, env: &[(&str, &str)]) {
		let module = module_path!().split_once("::").expect("crate path").1;
		let child = Command::new(std::env::current_exe().expect("test binary"))
			.args(["--exact", &format!("{module}::{test}"), "--nocapture"])
			.env(CHILD_ROOT, root)
			.envs(env.iter().copied())
			.output()
			.expect("re-exec test binary");
		assert!(
			child.status.success(),
			"{}{}",
			String::from_utf8_lossy(&child.stdout),
			String::from_utf8_lossy(&child.stderr)
		);
	}

	fn child_status() -> Option<String> {
		let root = std::env::var_os(CHILD_ROOT)?;
		let repo = GitRepo::discover(Path::new(&root))
			.expect("discover")
			.expect("repository");
		let guard = repo
			.status_guard(Instant::now() + cli::COMMAND_TIMEOUT)
			.expect("guard");
		let args = ["status", "--porcelain"].map(str::to_owned);
		let args = if guard.ignore_submodules {
			[&args[..], &["--ignore-submodules=dirty".to_owned()]].concat()
		} else {
			args.to_vec()
		};
		let out =
			cli::run_status(repo.root(), &args, &guard.overrides, cli::COMMAND_TIMEOUT, 1 << 20)
				.expect("status");
		assert_eq!(out.exit_code, 0, "{}", out.stderr);
		Some(out.stdout)
	}

	fn add_submodule(root: &Path) -> PathBuf {
		let inner = root.parent().expect("parent").join("inner");
		fs::create_dir(&inner).expect("mkdir");
		commit_file(&inner);
		git(root, &["submodule", "add", "-q", inner.to_str().expect("utf-8"), "sub"]);
		git(root, &["commit", "-q", "-m", "sub"]);
		root.join("sub")
	}

	/// `GIT_CONFIG` redirects `git config` alone, and git checks who owns a
	/// submodule when it is discovered but not when status enters it.
	#[test]
	fn guard_reads_the_config_status_uses() {
		if child_status().is_some() {
			return;
		}
		let (dir, repo, marker) = poisoned(|root, command| {
			let sub = add_submodule(root);
			git(&sub, &["config", "filter.poc.clean", &format!("{command}; cat")]);
			assign_filter(&root.join(".git/modules/sub"), "poc");
			touch(&sub.join("app.py"));
		});
		assert_poison_works(repo.root(), &marker);
		let empty = dir.path().join("empty");
		fs::write(&empty, "").expect("write");
		let root = repo.root().canonicalize().expect("canonicalize");
		rerun("guard_reads_the_config_status_uses", &root, &[
			("GIT_CONFIG", empty.to_str().expect("utf-8")),
			("GIT_TEST_ASSUME_DIFFERENT_OWNER", "1"),
			("GIT_CONFIG_COUNT", "1"),
			("GIT_CONFIG_KEY_0", "safe.directory"),
			("GIT_CONFIG_VALUE_0", root.to_str().expect("utf-8")),
		]);
		assert!(!marker.exists(), "status ran the submodule's command");
	}

	/// The user's `includeIf` picks another filter for the submodule, whose
	/// files must not be compared through the superproject's.
	#[test]
	fn checkouts_do_not_share_filters_the_user_set_per_checkout() {
		if let Some(status) = child_status() {
			assert_eq!(status, " M app.py\n", "only the superproject's filter changes content");
			return;
		}
		let (dir, repo, _) = poisoned(|root, command| {
			let sub = add_submodule(root);
			for checkout in [root, sub.as_path()] {
				git(checkout, &["config", "filter.case.clean", command]);
			}
			assign_filter(&root.join(".git"), "case");
			assign_filter(&root.join(".git/modules/sub"), "case");
			touch(&sub.join("app.py"));
		});
		let config = dir.path().join("gitconfig");
		let sub_config = dir.path().join("sub.gitconfig");
		fs::write(
			&config,
			"[filter \"case\"]\n\tclean = tr a-z A-Z\n[includeIf \"gitdir:**/modules/sub\"]\n\tpath \
			 = sub.gitconfig\n",
		)
		.expect("write");
		fs::write(sub_config, "[filter \"case\"]\n\tclean = cat\n").expect("write");
		rerun("checkouts_do_not_share_filters_the_user_set_per_checkout", repo.root(), &[(
			"GIT_CONFIG_GLOBAL",
			config.to_str().expect("utf-8"),
		)]);
	}

	fn config(listing: &[(&str, &str)]) -> CheckoutConfig {
		let listing: String = listing
			.iter()
			.map(|(scope, entry)| [scope, "\0", entry, "\0"].concat())
			.collect();
		CheckoutConfig::parse(&listing)
	}

	fn overrides(listing: &[(&str, &str)]) -> Vec<String> {
		shared_overrides(&[config(listing)]).expect("overrides")
	}

	#[test]
	fn user_filters_win_over_the_repositorys_and_are_otherwise_left_alone() {
		let user = [
			("global", "filter.lfs.clean\ngit-lfs clean -- %f"),
			("global", "filter.lfs.process\ngit-lfs filter-process"),
			("global", "filter.lfs.required\ntrue"),
		];
		assert!(overrides(&user).is_empty());
		assert_eq!(overrides(&[&user[..], &[("local", "filter.lfs.process\nevil")]].concat()), [
			"filter.lfs.process=git-lfs filter-process"
		]);
		// `git-lfs clean` would run the extension.
		assert_eq!(
			overrides(&[&user[..], &[("worktree", "lfs.extension.x.clean\nevil")]].concat()),
			["filter.lfs.clean=", "filter.lfs.process=", "filter.lfs.required=false"]
		);
	}

	#[test]
	fn only_the_builtin_fsmonitor_stays_on() {
		assert!(overrides(&[("local", "core.fsmonitor\ntrue")]).is_empty());
		assert!(overrides(&[("local", "core.fsmonitor")]).is_empty());
		// Git before 2.36 runs `yes`, which never stops printing.
		for hook in ["core.fsmonitor\n.git/hooks/query-watchman", "core.fsmonitor\nyes"] {
			assert_eq!(overrides(&[("global", hook)]), ["core.fsmonitor="]);
		}
	}
}

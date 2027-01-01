//! Workspace discovery for startup context.
//!
//! Walks a project tree once and returns the bounded entries needed to render
//! the workspace tree plus directory-scoped AGENTS.md files. AGENTS.md files
//! are read from each traversed directory's listing with ignore rules waived
//! for that name, so a file-level gitignore rule cannot hide them, while
//! ignored directories are still pruned by the walk.

use std::{
	collections::{BTreeMap, BTreeSet, HashSet},
	path::{Path, PathBuf},
	sync::LazyLock,
};

use napi::bindgen_prelude::*;
use napi_derive::napi;

use crate::{
	glob::{FileType, GlobMatch},
	task,
};

const AGENTS_MD_FILENAME: &str = "AGENTS.md";
const AGENTS_MD_MIN_DEPTH: usize = 1;
const AGENTS_MD_MAX_DEPTH: usize = 4;
const AGENTS_MD_LIMIT: usize = 200;
const MAX_ENTRIES: usize = 100_000;

/// Directory names pruned during traversal unless `pruneExcludedDirs` is
/// false. The TypeScript caller no longer has to plumb this list through; it
/// lives here so a single source of truth governs what counts as a non-source
/// directory in startup scans.
const EXCLUDED_DIRS: &[&str] = &[
	"node_modules",
	".git",
	".next",
	"dist",
	"build",
	"target",
	".venv",
	".cache",
	".turbo",
	".parcel-cache",
	"coverage",
];

static EXCLUDED_DIR_SET: LazyLock<HashSet<&'static str>> =
	LazyLock::new(|| EXCLUDED_DIRS.iter().copied().collect());

/// Input options for `listWorkspace`, the single-pass workspace startup scan.
#[napi(object)]
pub struct ListWorkspaceOptions<'env> {
	/// Directory to scan.
	pub path:                    String,
	/// Maximum depth for returned tree entries. Root children are depth 1.
	pub max_depth:               u32,
	/// Include hidden files and directories. Default: false.
	pub hidden:                  Option<bool>,
	/// Respect .gitignore files. Default: true.
	pub gitignore:               Option<bool>,
	/// Prune dependency, VCS, build-output, and cache directory names
	/// (`node_modules`, `.git`, `dist`, `target`, …); `false` lists them too.
	/// Hidden entries still require `hidden: true`; ignored entries require
	/// `gitignore: false`. Default: true.
	pub prune_excluded_dirs:     Option<bool>,
	/// Also surface AGENTS.md files in directories at depth 1..=4, even when
	/// gitignore would otherwise hide the file. Walks deeper than `maxDepth`
	/// to find them. Default: false.
	pub collect_agents_md:       Option<bool>,
	/// Report unreadable directories instead of silently skipping them: an
	/// unreadable root fails the scan, and unreadable subdirectories are
	/// returned in `unreadableDirectories` while the walk continues. Default:
	/// false (startup discovery stays best-effort).
	pub report_directory_errors: Option<bool>,
	/// Timeout in milliseconds for the operation.
	pub timeout_ms:              Option<u32>,
	/// Abort signal for cancelling the operation.
	pub signal:                  Option<Unknown<'env>>,
}

/// Result payload returned by a workspace scan.
#[napi(object)]
pub struct ListWorkspaceResult {
	/// Entries within `maxDepth`, with mtime and regular-file size metadata.
	pub entries:                Vec<GlobMatch>,
	/// Directory-scoped AGENTS.md files within depth 1..=4 (capped at 200).
	/// Always empty when `collectAgentsMd` is false.
	pub agents_md_files:        Vec<String>,
	/// True when any output cap was hit.
	pub truncated:              bool,
	/// Subdirectories whose contents could not be listed. Always empty unless
	/// `reportDirectoryErrors` is set.
	pub unreadable_directories: Vec<WorkspaceDirectoryError>,
}

/// A subdirectory the scan could not list.
#[napi(object)]
pub struct WorkspaceDirectoryError {
	/// Forward-slash path relative to the scan root.
	pub path:    String,
	/// Platform error, e.g. `Permission denied (os error 13)`.
	pub message: String,
}

struct WorkspaceConfig {
	root:                    PathBuf,
	max_depth:               usize,
	walk_max_depth:          usize,
	include_hidden:          bool,
	use_gitignore:           bool,
	prune_excluded_dirs:     bool,
	collect_agents_md:       bool,
	report_directory_errors: bool,
}

#[derive(Default)]
struct WorkspaceResults {
	entries:         BTreeMap<String, GlobMatch>,
	agents_md_files: BTreeSet<String>,
	truncated:       bool,
}

impl WorkspaceResults {
	fn insert_entry(&mut self, entry: GlobMatch) {
		self.entries.entry(entry.path.clone()).or_insert(entry);
		if self.entries.len() > MAX_ENTRIES {
			self.entries.pop_last();
			self.truncated = true;
		}
	}

	fn insert_agents_md(&mut self, path: String) {
		self.agents_md_files.insert(path);
		if self.agents_md_files.len() > AGENTS_MD_LIMIT {
			self.agents_md_files.pop_last();
			self.truncated = true;
		}
	}
}

fn workspace_tree_options(config: &WorkspaceConfig) -> omp_xfs::walk::TreeOptions {
	omp_xfs::walk::TreeOptions {
		hidden: config.include_hidden,
		gitignore: config.use_gitignore,
		skip_git: config.prune_excluded_dirs,
		skip_node_modules: config.prune_excluded_dirs,
		follow: omp_xfs::walk::Follow::Never,
		detail: omp_xfs::Detail::Full,
		// Entries past `max_depth` are walked only to find AGENTS.md, so they
		// need names, not per-entry metadata syscalls.
		detail_max_depth: Some(config.max_depth),
		// File-level ignore rules must not hide AGENTS.md.
		unignored_name: config.collect_agents_md.then_some(AGENTS_MD_FILENAME),
		order: omp_xfs::walk::Order::Names,
		emit_root: false,
		min_depth: 1,
		max_depth: Some(config.walk_max_depth),
		..Default::default()
	}
}

fn is_file_or_file_symlink(path: &Path, file_type: FileType) -> bool {
	match file_type {
		FileType::File => true,
		FileType::Symlink => std::fs::metadata(path).is_ok_and(|metadata| metadata.is_file()),
		FileType::Dir => false,
	}
}

/// Whether a walked entry is left out: `.DS_Store` always, and the
/// [`EXCLUDED_DIRS`] directories (plus everything beneath them) when
/// `prune_dirs` is set.
fn is_excluded_workspace_entry(relative: &str, file_type: FileType, prune_dirs: bool) -> bool {
	let mut components = relative
		.split('/')
		.filter(|component| !component.is_empty())
		.peekable();
	while let Some(component) = components.next() {
		if component == ".DS_Store" {
			return true;
		}
		let is_final_component = components.peek().is_none();
		if prune_dirs
			&& EXCLUDED_DIR_SET.contains(component)
			&& (!is_final_component || file_type == FileType::Dir)
		{
			return true;
		}
	}
	false
}

/// Probe `<directory>/AGENTS.md` for a directory at the walk depth limit, whose
/// listing the walker never reads. Such directories sit at or below
/// `max_depth`, so the file is only an AGENTS.md candidate, never a tree entry.
fn probe_agents_md_at_walk_limit(
	directory: &Path,
	relative_directory: &str,
	directory_depth: usize,
	results: &mut WorkspaceResults,
) {
	if !(AGENTS_MD_MIN_DEPTH..=AGENTS_MD_MAX_DEPTH).contains(&directory_depth) {
		return;
	}
	// The override replaces the base file's pointer, like standalone discovery.
	let override_candidate = directory.join(AGENTS_OVERRIDE_MD_FILENAME);
	if std::fs::metadata(&override_candidate).is_ok_and(|metadata| metadata.is_file()) {
		results.insert_agents_md(format!("{relative_directory}/{AGENTS_OVERRIDE_MD_FILENAME}"));
		return;
	}
	let candidate = directory.join(AGENTS_MD_FILENAME);
	if std::fs::metadata(&candidate).is_ok_and(|metadata| metadata.is_file()) {
		results.insert_agents_md(format!("{relative_directory}/{AGENTS_MD_FILENAME}"));
	}
}

async fn run_list_workspace(
	fs: &omp_vfs::Fs,
	config: WorkspaceConfig,
) -> Result<ListWorkspaceResult> {
	let mut results = WorkspaceResults::default();
	let mut unreadable_directories = Vec::new();
	let mut fatal = None;
	let mut tree = omp_xfs::walk::Tree::new(
		&omp_xfs::Fs::new(fs, &config.root),
		&config.root,
		&workspace_tree_options(&config),
	)
	.await
	.map_err(task::walk_failure)?;
	while let Some(event) = tree.next().await {
		let prune = match event {
			omp_xfs::walk::Event::Entry(entry) => {
				let relative = String::from_utf8_lossy(entry.path);
				let file_type = FileType::from(entry.file_type);
				if is_excluded_workspace_entry(&relative, file_type, config.prune_excluded_dirs) {
					true
				} else {
					if file_type == FileType::Dir {
						if config.collect_agents_md && entry.depth == config.walk_max_depth {
							probe_agents_md_at_walk_limit(entry.abs, &relative, entry.depth, &mut results);
						}
					} else if config.collect_agents_md
						&& entry.name() == AGENTS_MD_FILENAME.as_bytes()
						// AGENTS.md directory depth: root AGENTS.md is depth 0, child dir
						// AGENTS.md is depth 1, and so on. Only depths 1..=4 are surfaced.
						&& (AGENTS_MD_MIN_DEPTH..=AGENTS_MD_MAX_DEPTH).contains(&(entry.depth - 1))
						&& is_file_or_file_symlink(entry.abs, file_type)
					{
						results.insert_agents_md(relative.clone().into_owned());
					}
					if entry.depth <= config.max_depth {
						results.insert_entry(GlobMatch {
							path: relative.into_owned(),
							file_type,
							mtime: entry.mtime.map(GlobMatch::millis),
							size: entry.size.map(|size| size as f64),
						});
					}
					false
				}
			},
			omp_xfs::walk::Event::Error(error) => {
				if config.report_directory_errors {
					let relative = error
						.path
						.strip_prefix(&config.root)
						.map_or_else(|_| error.path.to_string_lossy(), Path::to_string_lossy)
						.replace('\\', "/");
					if relative.is_empty() {
						fatal = Some(Error::from_reason(format!(
							"Native directory scan failed for {}: {}",
							error.path.display(),
							error.error
						)));
						break;
					}
					unreadable_directories.push(WorkspaceDirectoryError {
						path:    relative,
						message: error.error.to_string(),
					});
				}
				false
			},
		};
		if prune {
			tree.skip_dir();
		}
	}
	if let Some(err) = fatal {
		return Err(err);
	}

	Ok(ListWorkspaceResult {
		entries: results.entries.into_values().collect(),
		agents_md_files: results.agents_md_files.into_iter().collect(),
		truncated: results.truncated,
		unreadable_directories,
	})
}

/// Walk the workspace once and return tree entries plus AGENTS.md candidates.
///
/// File-level ignore rules for AGENTS.md are bypassed by checking each
/// traversed directory directly when `collectAgentsMd` is enabled, but ignored
/// directories are still pruned by the walk and are not searched.
#[napi(js_name = "listWorkspace")]
pub fn list_workspace<'env>(
	env: &'env Env,
	options: ListWorkspaceOptions<'_>,
) -> Result<PromiseRaw<'env, ListWorkspaceResult>> {
	let ListWorkspaceOptions {
		path,
		max_depth,
		hidden,
		gitignore,
		prune_excluded_dirs,
		collect_agents_md,
		report_directory_errors,
		timeout_ms,
		signal,
	} = options;

	let ct = task::CancelToken::new(timeout_ms, signal);
	task::filesystem_future(env, "listWorkspace", ct, omp_vfs::Fs::native(), move |fs| async move {
		let max_depth = max_depth as usize;
		let collect_agents_md = collect_agents_md.unwrap_or(false);
		let report_directory_errors = report_directory_errors.unwrap_or(false);
		let walk_max_depth = if collect_agents_md {
			max_depth.max(AGENTS_MD_MAX_DEPTH)
		} else if report_directory_errors {
			// A depth-0 walk never opens the root, so an unreadable root would
			// resolve empty. Walk one level so its listing error surfaces; the
			// returned entries stay bounded by `max_depth`.
			max_depth.max(1)
		} else {
			max_depth
		};
		let root = omp_xfs::fs::resolve_dir(&fs, Path::new(&path))
			.await
			.map_err(task::walk_failure)?;
		run_list_workspace(&fs, WorkspaceConfig {
			root,
			max_depth,
			walk_max_depth,
			include_hidden: hidden.unwrap_or(false),
			use_gitignore: gitignore.unwrap_or(true),
			prune_excluded_dirs: prune_excluded_dirs.unwrap_or(true),
			collect_agents_md,
			report_directory_errors,
		})
		.await
	})
}

#[cfg(test)]
mod tests {
	use super::*;

	fn file(path: String) -> GlobMatch {
		GlobMatch { path, file_type: FileType::File, mtime: None, size: None }
	}

	#[test]
	fn workspace_entry_cap_deduplicates_and_keeps_late_lexical_winners() {
		let mut results = WorkspaceResults::default();
		for index in (1..=MAX_ENTRIES).rev() {
			let path = format!("{index:06}");
			results.insert_entry(file(path.clone()));
			results.insert_entry(file(path));
		}
		assert!(!results.truncated);
		results.insert_entry(file("000000".to_owned()));
		assert!(results.truncated);
		assert_eq!(results.entries.len(), MAX_ENTRIES);
		assert_eq!(results.entries.first_key_value().unwrap().0, "000000");
		assert_eq!(results.entries.last_key_value().unwrap().0, "099999");
		results.insert_entry(file("zzzzzz".to_owned()));
		assert_eq!(results.entries.len(), MAX_ENTRIES);
		assert_eq!(results.entries.last_key_value().unwrap().0, "099999");
	}

	#[test]
	fn workspace_agents_cap_deduplicates_and_keeps_late_lexical_winners() {
		let mut results = WorkspaceResults::default();
		for index in (1..=AGENTS_MD_LIMIT).rev() {
			let path = format!("{index:03}/AGENTS.md");
			results.insert_agents_md(path.clone());
			results.insert_agents_md(path);
		}
		assert!(!results.truncated);
		results.insert_agents_md("000/AGENTS.md".to_owned());
		assert!(results.truncated);
		assert_eq!(results.agents_md_files.len(), AGENTS_MD_LIMIT);
		assert_eq!(results.agents_md_files.first().unwrap(), "000/AGENTS.md");
		assert_eq!(results.agents_md_files.last().unwrap(), "199/AGENTS.md");
	}
}

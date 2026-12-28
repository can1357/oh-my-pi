//! Git-compatible patch generation.

use std::{
	fmt::{NumBuffer, Write as _},
	io::Write as _,
	path::Path,
};

use gix::{
	bstr::{BStr, BString, ByteSlice},
	diff::blob::platform::prepare_diff::Operation,
	error::ResultExt as _,
};

use super::{
	GitRepo, cli,
	open::{load_index_or_empty, status_with_fresh_index},
	patch::{path_needs_quoting, split_unquoted_paths, write_quoted_path},
	read::literal_pathspec,
};
use crate::{
	error::{Error, Result},
	types::{BlobChange, DiffOptions, NumstatEntry, ShowResult},
};

#[derive(Clone)]
struct FileChange {
	old_path:     String,
	new_path:     String,
	old_id:       gix::ObjectId,
	new_id:       gix::ObjectId,
	old_mode:     Option<gix::objs::tree::EntryMode>,
	new_mode:     Option<gix::objs::tree::EntryMode>,
	similarity:   Option<u8>,
	worktree_new: bool,
}

struct Rendered {
	text:    String,
	added:   Option<u32>,
	removed: Option<u32>,
	/// Not rendered because its input blobs exceeded `max_input_bytes`.
	skipped: bool,
}

/// Keeps `git diff` from rewriting the index, which `--no-optional-locks` does
/// not. Without the refresh, its raw output names files that were only touched.
const NO_REFRESH: [&str; 2] = ["-c", "diff.autoRefreshIndex=false"];

/// How git pairs renames without any config: half of the content alike, empty
/// files too, and no copies.
pub(super) const FIXED_RENAMES: gix::diff::Rewrites = gix::diff::Rewrites {
	copies:      None,
	percentage:  Some(0.5),
	limit:       1000,
	track_empty: true,
};

impl GitRepo {
	/// Render changes as a git patch.
	pub fn diff_text(&self, options: &DiffOptions) -> Result<String> {
		if self.is_reftable() {
			// Pin the `a/`/`b/` headers callers parse against `diff.noprefix` and
			// friends.
			let mut args = NO_REFRESH.map(str::to_owned).to_vec();
			args.extend(
				[
					"diff",
					"--no-ext-diff",
					"--no-textconv",
					"--no-color",
					"--src-prefix=a/",
					"--dst-prefix=b/",
					"--submodule=short",
				]
				.map(str::to_owned),
			);
			let mut text = String::new();
			let mut skipped = Vec::new();
			if options.skip_large_files
				&& let Some(limit) = options.max_input_bytes
			{
				let (large, changed) = self.cli_oversized(options, limit)?;
				for change in large {
					push_skip_notice(&mut text, &change, limit);
					if change.old_path != change.new_path {
						skipped.push(exact_exclusion(&change.old_path, &changed));
					}
					skipped.push(exact_exclusion(&change.new_path, &changed));
				}
			}
			if options.binary {
				args.push("--binary".to_owned());
			}
			if let Some(context) = options.context {
				args.push(format!("--unified={context}"));
			}
			push_cli_diff_scope(self, &mut args, options)?;
			args.append(&mut skipped);
			let limit = options.max_bytes.unwrap_or(cli::OUTPUT_LIMIT_BYTES);
			let output = cli::run_sync_capped(self.root(), &args, cli::COMMAND_TIMEOUT, limit)?
				.into_checked(&args)?;
			if cli::is_truncated(&output.stdout) {
				return Err(Error::OutputTooLarge { operation: "diffText", limit });
			}
			if text.is_empty() {
				return Ok(output.stdout);
			}
			text.push_str(&output.stdout);
			return Ok(text);
		}
		let repo = self.gix()?;
		let changes = collect_changes(&repo, options)?;
		let rendered = render_changes(
			&repo,
			&changes,
			options.context.unwrap_or(3),
			options.binary,
			options.max_bytes,
			true,
			options,
		)?;
		// Reuse the first patch's allocation; single-file requests need no
		// joining copy. Reserve the remaining bytes once for multi-file patches.
		let mut rendered = rendered.into_iter();
		let Some(first) = rendered.next() else {
			return Ok(String::new());
		};
		let mut text = first.text;
		text.reserve_exact(rendered.as_slice().iter().map(|item| item.text.len()).sum());
		for item in rendered {
			text.push_str(&item.text);
		}
		Ok(text)
	}

	/// Changes whose two sides together have more than `limit` bytes, for a
	/// repository only the CLI can compare, and the paths of all changes.
	fn cli_oversized(
		&self,
		options: &DiffOptions,
		limit: usize,
	) -> Result<(Vec<FileChange>, Vec<String>)> {
		let mut args = NO_REFRESH.map(str::to_owned).to_vec();
		args.extend(["diff", "--raw", "-z", "--no-abbrev"].map(str::to_owned));
		push_cli_diff_scope(self, &mut args, options)?;
		let output = cli::run_sync(self.root(), &args, cli::COMMAND_TIMEOUT)?.into_checked(&args)?;
		if cli::is_truncated(&output.stdout) {
			return Err(Error::OutputTooLarge {
				operation: "diffText",
				limit:     cli::OUTPUT_LIMIT_BYTES,
			});
		}
		let repo = self.gix_objects()?;
		let against_worktree = options.head.is_none() && (options.base.is_some() || !options.cached);
		let mut large = Vec::new();
		let mut changed = Vec::new();
		let mut fields = output.stdout.split('\0');
		// `:<old mode> <new mode> <old id> <new id> <status>`, then one path, or
		// two of a rename or copy. The source of a copy is no part of that
		// change.
		while let Some(head) = fields.next().and_then(|field| field.strip_prefix(':')) {
			let mut parts = head.split(' ');
			let (old_mode, new_mode) = (parts.next(), parts.next());
			let mut id = || {
				gix::ObjectId::from_hex(parts.next().unwrap_or_default().as_bytes())
					.map_err(|err| Error::backend("git diff --raw", err))
			};
			let (old_id, new_id) = (id()?, id()?);
			let status = parts.next().unwrap_or_default();
			// Only renamed: there is no content to show.
			let only_renamed = options.fixed_renames && status.starts_with('R') && old_id == new_id;
			let mut old_path = fields.next().unwrap_or_default().to_owned();
			let new_path = if status.starts_with(['R', 'C']) {
				fields.next().unwrap_or_default().to_owned()
			} else {
				old_path.clone()
			};
			if status.starts_with('C') {
				old_path.clone_from(&new_path);
			}
			if old_path != new_path {
				changed.push(old_path.clone());
			}
			changed.push(new_path.clone());
			// Looking for renames, git hashes files on disk: the id then names no
			// stored object.
			let worktree_new =
				against_worktree && status != "D" && (new_id.is_null() || !repo.has_object(new_id));
			// Only a file that one side lacks needs its mode: the notice tells it
			// by that. Conflicts have a zero mode too.
			let added = status.starts_with(['A', 'C']);
			let change = FileChange {
				old_path,
				new_path,
				old_id,
				new_id,
				old_mode: parse_blob_mode(old_mode.filter(|_| status == "D"))?,
				new_mode: parse_blob_mode(new_mode.filter(|_| added))?,
				similarity: None,
				worktree_new,
			};
			if !only_renamed
				&& change_input_bytes(&repo, &change) > limit
				&& (!change.worktree_new
					|| status != "M"
					|| self.cli_differs(options, &change.new_path)?)
			{
				large.push(change);
			}
		}
		Ok((large, changed))
	}

	/// Whether the file at `path` differs from the old side of `options`. The
	/// raw diff also names files that were only touched, or changed back after
	/// they were staged.
	fn cli_differs(&self, options: &DiffOptions, path: &str) -> Result<bool> {
		let mut args = NO_REFRESH.map(str::to_owned).to_vec();
		// As binary files, their lines are not compared.
		args.extend(
			["-c", "core.bigFileThreshold=1", "diff", "--no-ext-diff", "--no-textconv"]
				.map(str::to_owned),
		);
		let only =
			DiffOptions { files: vec![path.to_owned()], exclude: Vec::new(), ..options.clone() };
		push_cli_diff_scope(self, &mut args, &only)?;
		let output = cli::run_sync(self.root(), &args, cli::COMMAND_TIMEOUT)?.into_checked(&args)?;
		Ok(!output.stdout.is_empty())
	}

	/// Return changed paths, using the destination path for renames.
	pub fn changed_files(&self, options: &DiffOptions) -> Result<Vec<String>> {
		if self.is_reftable() {
			let mut args = vec!["diff".to_owned(), "--name-only".to_owned(), "-z".to_owned()];
			push_cli_diff_scope(self, &mut args, options)?;
			let output =
				cli::run_sync(self.root(), &args, cli::COMMAND_TIMEOUT)?.into_checked(&args)?;
			return Ok(output
				.stdout
				.split('\0')
				.filter(|path| !path.is_empty())
				.map(str::to_owned)
				.collect());
		}
		let repo = self.gix()?;
		Ok(collect_changes(&repo, options)?
			.into_iter()
			.map(|change| change.new_path)
			.collect())
	}

	/// Return per-file line counts, with no counts for binary files.
	pub fn numstat(&self, options: &DiffOptions) -> Result<Vec<NumstatEntry>> {
		if self.is_reftable() {
			let mut args = vec![
				"diff".to_owned(),
				"--numstat".to_owned(),
				"-z".to_owned(),
				"--no-ext-diff".to_owned(),
				"--no-textconv".to_owned(),
			];
			push_cli_diff_scope(self, &mut args, options)?;
			let output =
				cli::run_sync(self.root(), &args, cli::COMMAND_TIMEOUT)?.into_checked(&args)?;
			if cli::is_truncated(&output.stdout) {
				return Err(Error::OutputTooLarge {
					operation: "numstat",
					limit:     cli::OUTPUT_LIMIT_BYTES,
				});
			}
			return Ok(parse_numstat_z(&output.stdout));
		}
		let repo = self.gix()?;
		let changes = collect_changes(&repo, options)?;
		// `max_bytes` caps patch text, which numstat never returns; drop each
		// patch as soon as it is counted so peak memory stays at one file.
		let rendered = render_changes(&repo, &changes, 0, false, None, false, options)?;
		Ok(changes
			.into_iter()
			.zip(rendered)
			.map(|(change, rendered)| NumstatEntry {
				old_path: (change.old_path != change.new_path).then_some(change.old_path),
				path:     change.new_path,
				added:    rendered.added,
				removed:  rendered.removed,
				skipped:  rendered.skipped,
			})
			.collect())
	}

	/// Return whether the selected comparison contains at least one change.
	pub fn has_diff(&self, options: &DiffOptions) -> Result<bool> {
		if self.is_reftable() {
			return Ok(!self.changed_files(options)?.is_empty());
		}
		let repo = self.gix()?;
		Ok(!collect_changes(&repo, options)?.is_empty())
	}

	/// Render the recursive patch between two revisions.
	pub fn diff_tree(&self, base: &str, head: &str, binary: bool) -> Result<String> {
		self.diff_text(&DiffOptions {
			base: Some(base.to_owned()),
			head: Some(head.to_owned()),
			binary,
			..DiffOptions::default()
		})
	}

	/// Render a no-index patch between filesystem paths.
	pub fn diff_no_index(&self, left: &Path, right: &Path, binary: bool) -> Result<String> {
		let repo = self.gix()?;
		let left_file = read_no_index_file(self.root(), left)?;
		let right_file = read_no_index_file(self.root(), right)?;
		if left_file.is_none() && right_file.is_none() {
			return Ok(String::new());
		}
		let old_path = left_file
			.as_ref()
			.map_or_else(|| no_index_label(self.root(), right), |_| no_index_label(self.root(), left));
		let new_path = right_file
			.as_ref()
			.map_or_else(|| no_index_label(self.root(), left), |_| no_index_label(self.root(), right));
		let old_id = write_no_index_blob(&repo, left_file.as_ref())?;
		let new_id = write_no_index_blob(&repo, right_file.as_ref())?;
		let null = repo.object_hash().null();
		let change = FileChange {
			old_path,
			new_path,
			old_id: old_id.unwrap_or(null),
			new_id: new_id.unwrap_or(null),
			old_mode: left_file.as_ref().map(|file| file.mode),
			new_mode: right_file.as_ref().map(|file| file.mode),
			similarity: None,
			worktree_new: false,
		};
		render_blob_change(&repo, &change, binary)
	}

	/// Render a same-path patch between blobs already stored in the object
	/// database.
	pub fn diff_blobs(&self, change: &BlobChange, binary: bool) -> Result<String> {
		let repo = self.gix_objects()?;
		if change.old_id.is_none() && change.new_id.is_none() {
			return Ok(String::new());
		}
		let null = repo.object_hash().null();
		let change = FileChange {
			old_path:     change.path.clone(),
			new_path:     change.path.clone(),
			old_id:       parse_blob_id(change.old_id.as_deref())?.unwrap_or(null),
			new_id:       parse_blob_id(change.new_id.as_deref())?.unwrap_or(null),
			old_mode:     parse_blob_mode(change.old_mode.as_deref())?,
			new_mode:     parse_blob_mode(change.new_mode.as_deref())?,
			similarity:   None,
			worktree_new: false,
		};
		if change.old_id == change.new_id && change.old_mode == change.new_mode {
			return Ok(String::new());
		}
		render_blob_change(&repo, &change, binary)
	}

	/// Render a commit header and its patch against its first parent.
	pub fn show_commit(&self, rev: &str, max_bytes: Option<usize>) -> Result<ShowResult> {
		if self.is_reftable() {
			let args = vec![
				"show".to_owned(),
				"--format=medium".to_owned(),
				"-m".to_owned(),
				"--first-parent".to_owned(),
				"--no-ext-diff".to_owned(),
				"--no-textconv".to_owned(),
				"--no-color".to_owned(),
				"--src-prefix=a/".to_owned(),
				"--dst-prefix=b/".to_owned(),
				"--end-of-options".to_owned(),
				rev.to_owned(),
				"--".to_owned(),
			];
			let limit = max_bytes.unwrap_or(cli::OUTPUT_LIMIT_BYTES);
			let output = cli::run_sync_capped(self.root(), &args, cli::COMMAND_TIMEOUT, limit)?
				.into_checked(&args)?;
			let truncated = cli::is_truncated(&output.stdout);
			if truncated && max_bytes.is_none() {
				return Err(Error::OutputTooLarge { operation: "showCommit", limit });
			}
			let mut bytes = output.stdout.into_bytes();
			if truncated {
				bytes.truncate(bytes.len() - cli::TRUNCATION_MARKER.len());
			}
			return Ok(ShowResult { bytes, truncated });
		}
		let repo = self.gix()?;
		let id = repo
			.rev_parse_single(rev)
			.map_err(|err| Error::backend("git show", err))?;
		let object = id.object().map_err(|err| Error::backend("git show", err))?;
		let commit = object
			.peel_to_commit()
			.map_err(|err| Error::backend("git show", err))?;
		let decoded = commit
			.decode()
			.map_err(|err| Error::backend("git show", err))?;
		let author = commit
			.author()
			.map_err(|err| Error::backend("git show", err))?;
		let author_time = author
			.time()
			.map_err(|err| Error::backend("git show", err))?;
		let mut text = format!(
			"commit {}\nAuthor: {} <{}>\nDate:   {}\n\n",
			commit.id,
			author.name,
			author.email,
			author_time.format_or_unix(gix::date::time::format::DEFAULT)
		);
		for line in decoded.message.as_bstr().lines() {
			text.push_str("    ");
			text.push_str(&String::from_utf8_lossy(line));
			text.push('\n');
		}
		text.push('\n');

		let tree = commit
			.tree()
			.map_err(|err| Error::backend("git show", err))?;
		let parent_tree = if let Some(id) = commit.parent_ids().next() {
			let object = id.object().map_err(|err| Error::backend("git show", err))?;
			let parent = object
				.peel_to_commit()
				.map_err(|err| Error::backend("git show", err))?;
			Some(
				parent
					.tree()
					.map_err(|err| Error::backend("git show", err))?,
			)
		} else {
			None
		};
		let changes = tree_changes(&repo, parent_tree.as_ref(), Some(&tree), &[], false)?;
		for rendered in
			render_changes(&repo, &changes, 3, false, None, true, &DiffOptions::default())?
		{
			text.push_str(&rendered.text);
		}

		let mut bytes = text.into_bytes();
		let truncated = max_bytes.is_some_and(|limit| bytes.len() > limit);
		if let Some(limit) = max_bytes {
			bytes.truncate(limit);
		}
		Ok(ShowResult { bytes, truncated })
	}
}

/// The revisions (or `--cached`) and pathspecs of a CLI diff over `options`.
fn push_cli_diff_scope(
	repo: &GitRepo,
	args: &mut Vec<String>,
	options: &DiffOptions,
) -> Result<()> {
	if options.fixed_renames {
		args.push("--find-renames".to_owned());
	}
	if let Some(base) = &options.base {
		args.push("--end-of-options".to_owned());
		args.push(base.clone());
		if let Some(head) = &options.head {
			args.push(head.clone());
		}
	} else if let Some(head) = &options.head
		&& !options.cached
	{
		let empty_tree = gix::ObjectId::empty_tree(repo.gix_objects()?.object_hash()).to_string();
		args.push("--end-of-options".to_owned());
		args.push(empty_tree);
		args.push(head.clone());
	} else if options.cached {
		args.push("--cached".to_owned());
	}
	// Always end the revisions, so a branch named like a path is not
	// ambiguous.
	args.push("--".to_owned());
	args.extend(pathspecs(options, true));
	Ok(())
}

/// The pathspecs of a diff over `options`; `literal` takes its files literally.
fn pathspecs(options: &DiffOptions, literal: bool) -> Vec<String> {
	let files = options.files.iter().map(|file| {
		if literal {
			literal_pathspec(file)
		} else {
			file.clone()
		}
	});
	files
		.chain(
			options
				.exclude
				.iter()
				.map(|file| format!(":(exclude,literal){file}")),
		)
		.collect()
}

/// A pathspec that leaves out `path`, but none of the other paths in `changed`.
fn exact_exclusion(path: &str, changed: &[String]) -> String {
	let is_below = |name: &str, folder: &str| {
		name
			.strip_prefix(folder)
			.is_some_and(|rest| rest.starts_with('/'))
	};
	// A literal one also leaves out all below it, which is there when a folder
	// took the place of a file.
	if !changed.iter().any(|name| is_below(name, path)) {
		return format!(":(exclude,literal){path}");
	}
	// A glob has to match the whole name, but one without a wildcard is literal
	// too. On Windows git reads a backslash as a slash.
	let push_marked = |out: &mut String, char: char| {
		let _ = if cfg!(windows) {
			write!(out, "[{char}]")
		} else {
			write!(out, "\\{char}")
		};
	};
	let pattern_marking = |at: usize| {
		let mut out = String::with_capacity(path.len() + 4);
		for (index, char) in path.char_indices() {
			if index == at || matches!(char, '\\' | '*' | '?' | '[') {
				push_marked(&mut out, char);
			} else {
				out.push(char);
			}
		}
		out
	};
	// Git also takes a glob for the name it spells, which another file may have.
	let is_free = |pattern: &String| {
		!changed
			.iter()
			.any(|name| name == pattern || is_below(name, pattern))
	};
	path
		.char_indices()
		.filter(|(_, char)| *char != '/' && (!cfg!(windows) || char.is_ascii_alphanumeric()))
		.map(|(at, _)| pattern_marking(at))
		.find(is_free)
		.map_or_else(
			|| format!(":(exclude,literal){path}"),
			|pattern| format!(":(exclude,glob){pattern}"),
		)
}

fn parse_blob_id(id: Option<&str>) -> Result<Option<gix::ObjectId>> {
	id.map(|id| {
		gix::ObjectId::from_hex(id.as_bytes())
			.map_err(|err| Error::backend("git diff blobs", format!("invalid blob id {id}: {err}")))
	})
	.transpose()
}

fn parse_blob_mode(mode: Option<&str>) -> Result<Option<gix::objs::tree::EntryMode>> {
	mode
		.map(|mode| {
			let bits = u32::from_str_radix(mode, 8).map_err(|err| {
				Error::backend("git diff blobs", format!("invalid mode {mode}: {err}"))
			})?;
			gix::objs::tree::EntryMode::try_from(bits)
				.map_err(|_| Error::backend("git diff blobs", format!("invalid mode {mode}")))
		})
		.transpose()
}

fn render_blob_change(repo: &gix::Repository, change: &FileChange, binary: bool) -> Result<String> {
	let mut cache = repo
		.diff_resource_cache_for_tree_diff()
		.map_err(|err| Error::backend("git diff blobs", err))?;
	render_change(repo, &mut cache, change, 3, binary, None).map(|rendered| rendered.text)
}

fn collect_changes(repo: &gix::Repository, options: &DiffOptions) -> Result<Vec<FileChange>> {
	let paths = pathspecs(options, options.literal_paths);
	if let Some(base) = options.base.as_deref() {
		let old = revision_tree(repo, base)?;
		if let Some(head) = options.head.as_deref() {
			let new = revision_tree(repo, head)?;
			return tree_changes(repo, Some(&old), Some(&new), &paths, options.fixed_renames);
		}
		return base_worktree_changes(repo, old.id, &paths, options.fixed_renames);
	}
	if let Some(head) = options.head.as_deref()
		&& !options.cached
	{
		let new = revision_tree(repo, head)?;
		return tree_changes(repo, None, Some(&new), &paths, options.fixed_renames);
	}
	if options.cached {
		return cached_changes(repo, &paths, options.fixed_renames);
	}
	worktree_changes(repo, &paths)
}

fn revision_tree<'repo>(repo: &'repo gix::Repository, rev: &str) -> Result<gix::Tree<'repo>> {
	let id = repo
		.rev_parse_single(rev)
		.map_err(|err| Error::backend("git diff revision", err))?;
	let object = id
		.object()
		.map_err(|err| Error::backend("git diff revision", err))?;
	object
		.peel_to_tree()
		.map_err(|err| Error::backend("git diff revision", err))
}

fn tree_changes(
	repo: &gix::Repository,
	old: Option<&gix::Tree<'_>>,
	new: Option<&gix::Tree<'_>>,
	files: &[String],
	fixed_renames: bool,
) -> Result<Vec<FileChange>> {
	let options =
		fixed_renames.then(|| gix::diff::Options::default().with_rewrites(Some(FIXED_RENAMES)));
	let changes = repo
		.diff_tree_to_tree(old, new, options)
		.map_err(|err| Error::backend("git diff-tree", err))?;
	let mut pathspec = make_pathspec(repo, files, false)?;
	let null = repo.object_hash().null();
	let mut out = Vec::with_capacity(changes.len());
	for change in changes {
		use gix::object::tree::diff::ChangeDetached;
		let item = match change {
			ChangeDetached::Addition { location, entry_mode, id, .. } => FileChange {
				old_path:     path_string(location.as_ref()),
				new_path:     path_string(location.as_ref()),
				old_id:       null,
				new_id:       id,
				old_mode:     None,
				new_mode:     Some(entry_mode),
				similarity:   None,
				worktree_new: false,
			},
			ChangeDetached::Deletion { location, entry_mode, id, .. } => FileChange {
				old_path:     path_string(location.as_ref()),
				new_path:     path_string(location.as_ref()),
				old_id:       id,
				new_id:       null,
				old_mode:     Some(entry_mode),
				new_mode:     None,
				similarity:   None,
				worktree_new: false,
			},
			ChangeDetached::Modification {
				location,
				previous_entry_mode,
				previous_id,
				entry_mode,
				id,
			} => FileChange {
				old_path:     path_string(location.as_ref()),
				new_path:     path_string(location.as_ref()),
				old_id:       previous_id,
				new_id:       id,
				old_mode:     Some(previous_entry_mode),
				new_mode:     Some(entry_mode),
				similarity:   None,
				worktree_new: false,
			},
			ChangeDetached::Rewrite {
				source_location,
				source_entry_mode,
				source_id,
				diff,
				entry_mode,
				id,
				location,
				copy,
				..
			} => {
				if copy {
					continue;
				}
				FileChange {
					old_path:     path_string(source_location.as_ref()),
					new_path:     path_string(location.as_ref()),
					old_id:       source_id,
					new_id:       id,
					old_mode:     Some(source_entry_mode),
					new_mode:     Some(entry_mode),
					similarity:   Some(
						diff.map_or(100, |stats| (stats.similarity * 100.0).floor() as u8),
					),
					worktree_new: false,
				}
			},
		};
		if item
			.old_mode
			.or(item.new_mode)
			.is_some_and(|mode| mode.kind() == gix::objs::tree::EntryKind::Tree)
		{
			continue;
		}
		if pathspec.as_mut().is_none_or(|spec| {
			spec.is_included(item.old_path.as_bytes().as_bstr(), Some(false))
				|| spec.is_included(item.new_path.as_bytes().as_bstr(), Some(false))
		}) {
			out.push(item);
		}
	}
	pair_gitlink_renames(&mut out);
	sort_changes(&mut out);
	Ok(out)
}

fn cached_changes(
	repo: &gix::Repository,
	files: &[String],
	fixed_renames: bool,
) -> Result<Vec<FileChange>> {
	let tree_id = repo
		.head_tree_id_or_empty()
		.map_err(|err| Error::backend("git diff --cached", err))?;
	index_changes(repo, tree_id.detach(), files, fixed_renames)
}

fn index_changes(
	repo: &gix::Repository,
	tree_id: gix::ObjectId,
	files: &[String],
	fixed_renames: bool,
) -> Result<Vec<FileChange>> {
	let renames = if fixed_renames {
		gix::status::tree_index::TrackRenames::Given(FIXED_RENAMES)
	} else {
		gix::status::tree_index::TrackRenames::AsConfigured
	};
	let index = load_index_or_empty(repo, "git diff --cached")?;
	let expanded = index
		.is_sparse()
		.then(|| expand_sparse_index(repo, &index))
		.transpose()?;
	let index = expanded.as_ref().unwrap_or(&index);
	let mut pathspec = make_pathspec(repo, files, false)?;
	let mut out = Vec::new();
	repo
		.tree_index_status(
			&tree_id,
			index,
			pathspec.as_mut(),
			renames,
			|change, _, _| -> gix::Result<_> {
				out.push(index_change(repo, change.into_owned()).or_error()?);
				Ok(std::ops::ControlFlow::Continue(()))
			},
		)
		.map_err(|err| Error::backend("git diff --cached", err))?;
	pair_gitlink_renames(&mut out);
	sort_changes(&mut out);
	Ok(out)
}

/// gix's tree/index diff does not accept sparse-directory entries; expand only
/// for this comparison.
fn expand_sparse_index(
	repo: &gix::Repository,
	index: &gix::index::File,
) -> Result<gix::index::File> {
	use gix::index::entry::{Flags, Mode, Stat};

	let mut state = gix::index::State::new(repo.object_hash());
	for entry in index.entries() {
		let path = entry.path(index);
		if entry.mode == Mode::DIR {
			let subtree = repo
				.index_from_tree(&entry.id)
				.map_err(|err| Error::backend("git diff --cached", err))?;
			for leaf in subtree.entries() {
				let mut full_path = path.to_owned();
				full_path.extend_from_slice(leaf.path(&subtree));
				state.dangerously_push_entry(
					Stat::default(),
					leaf.id,
					Flags::EXTENDED | Flags::SKIP_WORKTREE,
					leaf.mode,
					full_path.as_ref(),
				);
			}
		} else {
			state.dangerously_push_entry(entry.stat, entry.id, entry.flags, entry.mode, path);
		}
	}
	state.sort_entries();
	Ok(gix::index::File::from_state(state, repo.index_path()))
}

/// gix's rename tracker only considers blobs, but git pairs a deleted and an
/// added gitlink with the same commit id as a 100% rename. Changed-id gitlinks
/// have no content to score, so git (and this) leaves them as delete + add.
fn pair_gitlink_renames(changes: &mut Vec<FileChange>) {
	let is_gitlink = |mode: Option<gix::objs::tree::EntryMode>| {
		mode.is_some_and(|mode| mode.kind() == gix::objs::tree::EntryKind::Commit)
	};
	let mut index = 0;
	while index < changes.len() {
		let deletion = &changes[index];
		if !(deletion.new_mode.is_none() && is_gitlink(deletion.old_mode)) {
			index += 1;
			continue;
		}
		let old_id = deletion.old_id;
		let Some(addition) = changes.iter().position(|change| {
			change.old_mode.is_none() && is_gitlink(change.new_mode) && change.new_id == old_id
		}) else {
			index += 1;
			continue;
		};
		let added = changes.swap_remove(addition);
		// `swap_remove` may have moved the deletion into `addition`'s slot.
		let index_now = if index == changes.len() {
			addition
		} else {
			index
		};
		let deletion = &mut changes[index_now];
		deletion.new_path = added.new_path;
		deletion.new_id = added.new_id;
		deletion.new_mode = added.new_mode;
		deletion.similarity = Some(100);
		index = 0;
	}
}

fn base_worktree_changes(
	repo: &gix::Repository,
	base_tree: gix::ObjectId,
	files: &[String],
	fixed_renames: bool,
) -> Result<Vec<FileChange>> {
	let base = repo
		.find_tree(base_tree)
		.map_err(|err| Error::backend("git diff", err))?;
	let staged = index_changes(repo, base_tree, files, fixed_renames)?;
	let worktree = worktree_changes(repo, files)?;
	let mut combined = std::collections::BTreeMap::new();
	for change in staged {
		combined.insert(change.new_path.clone(), change);
	}
	for change in worktree {
		if let Some(previous) = combined.get_mut(&change.old_path) {
			previous.new_id = change.new_id;
			previous.new_mode = change.new_mode;
			previous.new_path = change.new_path;
			previous.worktree_new = true;
		} else {
			let mut change = change;
			// The index diff leaves out a file that was only announced (`git add
			// -N`), also when the base has one of that name. Once deleted, it
			// looks like an empty one.
			if change.old_mode.is_none()
				|| (change.new_mode.is_none() && change.old_id.is_empty_blob())
			{
				let entry = base
					.lookup_entry_by_path(&change.old_path)
					.map_err(|err| Error::backend("git diff", err))?
					.filter(|entry| !entry.mode().is_tree());
				if let Some(entry) = entry {
					change.old_id = entry.object_id();
					change.old_mode = Some(entry.mode());
				} else if change.new_mode.is_none() {
					continue;
				}
			}
			combined.insert(change.new_path.clone(), change);
		}
	}
	let mut out = combined
		.into_values()
		.filter(|change| {
			change.old_id != change.new_id
				|| change.old_mode != change.new_mode
				|| (fixed_renames && change.old_path != change.new_path)
		})
		.collect::<Vec<_>>();
	sort_changes(&mut out);
	Ok(out)
}

fn index_change(repo: &gix::Repository, change: gix::diff::index::Change) -> Result<FileChange> {
	use gix::diff::index::ChangeRef;
	let null = repo.object_hash().null();
	let result = match change {
		ChangeRef::Addition { location, entry_mode, id, .. } => FileChange {
			old_path:     path_string(location.as_ref()),
			new_path:     path_string(location.as_ref()),
			old_id:       null,
			new_id:       id.into_owned(),
			old_mode:     None,
			new_mode:     index_mode(entry_mode)?,
			similarity:   None,
			worktree_new: false,
		},
		ChangeRef::Deletion { location, entry_mode, id, .. } => FileChange {
			old_path:     path_string(location.as_ref()),
			new_path:     path_string(location.as_ref()),
			old_id:       id.into_owned(),
			new_id:       null,
			old_mode:     index_mode(entry_mode)?,
			new_mode:     None,
			similarity:   None,
			worktree_new: false,
		},
		ChangeRef::Modification {
			location,
			previous_entry_mode,
			previous_id,
			entry_mode,
			id,
			..
		} => FileChange {
			old_path:     path_string(location.as_ref()),
			new_path:     path_string(location.as_ref()),
			old_id:       previous_id.into_owned(),
			new_id:       id.into_owned(),
			old_mode:     index_mode(previous_entry_mode)?,
			new_mode:     index_mode(entry_mode)?,
			similarity:   None,
			worktree_new: false,
		},
		ChangeRef::Rewrite {
			source_location,
			source_entry_mode,
			source_id,
			location,
			entry_mode,
			id,
			copy,
			..
		} => {
			if copy {
				return Err(Error::backend("git diff --cached", "unexpected copy tracking"));
			}
			let identical = source_id == id;
			FileChange {
				old_path:     path_string(source_location.as_ref()),
				new_path:     path_string(location.as_ref()),
				old_id:       source_id.into_owned(),
				new_id:       id.into_owned(),
				old_mode:     index_mode(source_entry_mode)?,
				new_mode:     index_mode(entry_mode)?,
				similarity:   Some(if identical { 100 } else { u8::MAX }),
				worktree_new: false,
			}
		},
	};
	Ok(result)
}

fn worktree_changes(repo: &gix::Repository, files: &[String]) -> Result<Vec<FileChange>> {
	let patterns = bstring_patterns(files);
	let mut iter = status_with_fresh_index(repo, "git diff")?
		.untracked_files(gix::status::UntrackedFiles::None)
		.index_worktree_options_mut(|options| options.dirwalk_options = None)
		.into_index_worktree_iter(patterns)
		.map_err(|err| Error::backend("git diff", err))?;
	let mut pending = Vec::new();
	for item in &mut iter {
		let item = item.map_err(|err| Error::backend("git diff", err))?;
		if let gix::status::index_worktree::Item::Modification { entry, rela_path, status, .. } = item
		{
			pending.push((entry, rela_path, status));
		}
	}

	let (mut filter, filter_index) = repo
		.filter_pipeline(None)
		.map_err(|err| Error::backend("git diff filter", err))?;
	let null = repo.object_hash().null();
	let mut out = Vec::with_capacity(pending.len());
	for (entry, path, status) in pending {
		use gix::status::plumbing::index_as_worktree::{Change, EntryStatus};
		let mut old_id = entry.id;
		let mut old_mode = index_mode(entry.mode)?;
		let mut new_id = null;
		let mut new_mode = None;
		match status {
			EntryStatus::Change(Change::Removed) => {},
			EntryStatus::Change(Change::Type { .. } | Change::Modification { .. }) => {
				if let Some((id, kind, _)) = filter
					.worktree_file_to_object(path.as_ref(), &filter_index)
					.map_err(|err| Error::backend("git diff filter", err))?
				{
					new_id = id;
					new_mode = Some(kind.into());
				}
			},
			EntryStatus::IntentToAdd => {
				old_id = null;
				old_mode = None;
				if let Some((id, kind, _)) = filter
					.worktree_file_to_object(path.as_ref(), &filter_index)
					.map_err(|err| Error::backend("git diff filter", err))?
				{
					new_id = id;
					new_mode = Some(kind.into());
				}
			},
			EntryStatus::Conflict { .. }
			| EntryStatus::NeedsUpdate(_)
			| EntryStatus::Change(Change::SubmoduleModification(_)) => continue,
		}
		if new_mode.is_some() && old_id == new_id && old_mode == new_mode {
			continue;
		}
		let path = path_string(path.as_ref());
		out.push(FileChange {
			old_path: path.clone(),
			new_path: path,
			old_id,
			new_id,
			old_mode,
			new_mode,
			similarity: None,
			worktree_new: true,
		});
	}
	sort_changes(&mut out);
	Ok(out)
}

/// The byte cap threaded into a single change's render so its hunk and
/// binary writers can stop as soon as this change's own growth crosses what
/// remains of the total budget, instead of only noticing after the whole
/// change has been built. Closes the gap where a single oversized rendered
/// change — a base85 body that expands past its compressed input, or a hunk
/// of many short lines — could overshoot `max_bytes` by the whole change's
/// size before `render_changes`' post-render check ever ran.
#[derive(Clone, Copy)]
struct RenderBudget {
	/// The full cap from `DiffOptions::max_bytes`, kept for error messages.
	limit:   usize,
	/// Bytes already produced by earlier changes in this `diff_text` call.
	already: usize,
}

impl RenderBudget {
	/// How much further this change's own output may grow before crossing
	/// `limit`, given what earlier changes already produced.
	const fn remaining(self) -> usize {
		self.limit.saturating_sub(self.already)
	}
}

/// Sentinel wrapped in the `io::Error` that `GitHunks::consume_hunk` returns
/// once a hunk's growth crosses the remaining budget, so `render_change` can
/// tell a budget breach apart from a genuine I/O or backend failure.
#[derive(Debug)]
struct BudgetExceeded;

impl std::fmt::Display for BudgetExceeded {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		f.write_str("diff render output exceeded the byte budget")
	}
}

impl std::error::Error for BudgetExceeded {}

/// Translate the `io::Error` a unified-diff `.consume()` call can return:
/// `BudgetExceeded` becomes the same `OutputTooLarge` the pre- and
/// post-render checks in `render_changes` raise, anything else is a genuine
/// backend failure.
fn map_hunk_error(err: std::io::Error, budget: Option<RenderBudget>) -> Error {
	if err
		.get_ref()
		.is_some_and(|inner| inner.downcast_ref::<BudgetExceeded>().is_some())
	{
		Error::OutputTooLarge {
			operation: "diffText",
			limit:     budget.map_or(0, |budget| budget.limit),
		}
	} else {
		Error::backend("git diff", err)
	}
}

fn parse_numstat_count(raw: &str) -> Option<u32> {
	if raw == "-" {
		return None;
	}
	raw.parse::<u32>().ok()
}

fn parse_numstat_z(stdout: &str) -> Vec<NumstatEntry> {
	let mut entries = Vec::new();
	let mut parts = stdout.split('\0');
	while let Some(record) = parts.next() {
		if record.is_empty() {
			continue;
		}
		let Some((added_str, rest)) = record.split_once('\t') else {
			continue;
		};
		let Some((removed_str, path_part)) = rest.split_once('\t') else {
			continue;
		};
		let (path, old_path) = if path_part.is_empty() {
			// Rename/copy under `-z` emits `<added>\t<removed>\t\0<old>\0<new>\0`.
			let old_path = parts.next().map(str::to_owned);
			let Some(new_path) = parts.next().filter(|p| !p.is_empty()) else {
				continue;
			};
			(new_path.to_owned(), old_path)
		} else {
			(path_part.to_owned(), None)
		};
		entries.push(NumstatEntry {
			path,
			old_path,
			added: parse_numstat_count(added_str),
			removed: parse_numstat_count(removed_str),
			skipped: false,
		});
	}
	entries
}

fn render_changes(
	repo: &gix::Repository,
	changes: &[FileChange],
	context: u32,
	binary_patch: bool,
	max_bytes: Option<usize>,
	keep_text: bool,
	options: &DiffOptions,
) -> Result<Vec<Rendered>> {
	let roots = if changes.iter().any(|change| change.worktree_new) {
		gix::diff::blob::pipeline::WorktreeRoots {
			old_root: None,
			new_root: repo.workdir().map(std::path::Path::to_owned),
		}
	} else {
		Default::default()
	};
	let mut spare_root = None;
	let mut cache = repo
		.diff_resource_cache(gix::diff::blob::pipeline::Mode::ToGit, roots)
		.map_err(|err| Error::backend("git diff", err))?;
	let mut out = Vec::with_capacity(changes.len());
	let mut total = 0usize;
	for change in changes {
		// As in git, a file that was only renamed has no content to show, however
		// large it is.
		if options.fixed_renames
			&& change.old_path != change.new_path
			&& change.old_id == change.new_id
		{
			let mut text = String::new();
			push_diff_header(&mut text, &change.old_path, &change.new_path);
			append_metadata(&mut text, change, Some(100), false);
			total += text.len();
			if let Some(limit) = max_bytes
				&& total > limit
			{
				return Err(Error::OutputTooLarge { operation: "diffText", limit });
			}
			let text = if keep_text { text } else { String::new() };
			out.push(Rendered { text, added: Some(0), removed: Some(0), skipped: false });
			continue;
		}
		if let Some(input_limit) = options.max_input_bytes {
			let input_bytes = change_input_bytes(repo, change);
			if options.skip_large_files {
				if input_bytes > input_limit {
					let mut text = String::new();
					push_skip_notice(&mut text, change, input_limit);
					total += text.len();
					if let Some(limit) = max_bytes
						&& total > limit
					{
						return Err(Error::OutputTooLarge { operation: "diffText", limit });
					}
					let text = if keep_text { text } else { String::new() };
					out.push(Rendered { text, added: None, removed: None, skipped: true });
					continue;
				}
			} else if total.saturating_add(input_bytes) > input_limit {
				return Err(Error::OutputTooLarge { operation: "diffText", limit: input_limit });
			}
		}
		// The new side is on disk only if the change says so: a folder, another
		// file or a submodule may stand where a deleted file was.
		let root = &mut cache.filter.roots.new_root;
		if (change.worktree_new && change.new_mode.is_some_and(|mode| !mode.is_commit()))
			!= root.is_some()
		{
			std::mem::swap(root, &mut spare_root);
		}
		let budget = max_bytes.map(|limit| RenderBudget { limit, already: total });
		let mut rendered = render_change(repo, &mut cache, change, context, binary_patch, budget)?;
		cache.clear_resource_cache_keep_allocation();
		total += rendered.text.len();
		if let Some(limit) = max_bytes
			&& total > limit
		{
			return Err(Error::OutputTooLarge { operation: "diffText", limit });
		}
		if !keep_text {
			rendered.text = String::new();
		}
		out.push(rendered);
	}
	Ok(out)
}

/// The patch section that stands for a change left out by `max_input_bytes`.
fn push_skip_notice(text: &mut String, change: &FileChange, limit: usize) {
	push_diff_header(text, &change.old_path, &change.new_path);
	push_one_sided_mode(text, change);
	let limit_label = if limit >= 1024 * 1024 && limit.is_multiple_of(1024 * 1024) {
		format!("{} MiB", limit / (1024 * 1024))
	} else {
		format!("{limit} B")
	};
	let display_path = if change.new_path.bytes().any(|b| b < 0x20 || b == 0x7f) {
		format!("\"{}\"", change.new_path.escape_default())
	} else {
		change.new_path.clone()
	};
	let _ = writeln!(text, "File {display_path} exceeds input diff limit ({limit_label}); skipped");
}

/// Bytes `render_change` holds in memory for `change`: both blob sizes read
/// from object headers, or the working-tree file's size for a side that lives
/// there. Best effort — a side that cannot be sized counts as zero and is left
/// to the post-render check.
fn change_input_bytes(repo: &gix::Repository, change: &FileChange) -> usize {
	let blob_bytes = |id: gix::ObjectId| -> usize {
		if id.is_null() {
			return 0;
		}
		repo
			.try_find_header(id)
			.ok()
			.flatten()
			.map_or(0, |header| usize::try_from(header.size()).unwrap_or(usize::MAX))
	};
	let new_bytes = if change.worktree_new {
		repo
			.workdir()
			.and_then(|dir| std::fs::symlink_metadata(dir.join(&change.new_path)).ok())
			.map_or(0, |meta| usize::try_from(meta.len()).unwrap_or(usize::MAX))
	} else {
		blob_bytes(change.new_id)
	};
	blob_bytes(change.old_id).saturating_add(new_bytes)
}

fn render_change(
	repo: &gix::Repository,
	cache: &mut gix::diff::blob::Platform,
	change: &FileChange,
	context: u32,
	binary_patch: bool,
	budget: Option<RenderBudget>,
) -> Result<Rendered> {
	if change
		.old_mode
		.iter()
		.chain(change.new_mode.iter())
		.all(|mode| mode.is_commit())
	{
		return Ok(render_gitlink(change));
	}
	if let (Some(old_mode), Some(new_mode)) = (change.old_mode, change.new_mode)
		&& (old_mode.is_commit() || new_mode.is_commit())
	{
		// As in git, a file or link and a submodule are not compared: the one is
		// removed and the other added.
		let null = repo.object_hash().null();
		let removal = FileChange {
			new_path: change.old_path.clone(),
			new_id: null,
			new_mode: None,
			similarity: None,
			worktree_new: false,
			..change.clone()
		};
		let addition = FileChange {
			old_path: change.new_path.clone(),
			old_id: null,
			old_mode: None,
			similarity: None,
			..change.clone()
		};
		let removed = render_change(repo, cache, &removal, context, binary_patch, budget)?;
		let budget = budget
			.map(|budget| RenderBudget { already: budget.already + removed.text.len(), ..budget });
		let added = render_change(repo, cache, &addition, context, binary_patch, budget)?;
		// A binary file has no counts, and then neither has the change.
		let (added_lines, removed_lines) = added.added.zip(removed.removed).unzip();
		return Ok(Rendered {
			text:    removed.text + &added.text,
			added:   added_lines,
			removed: removed_lines,
			skipped: false,
		});
	}
	let old_kind = change
		.old_mode
		.or(change.new_mode)
		.ok_or_else(|| Error::backend("git diff", "change has no file mode"))?
		.kind();
	let new_kind = change
		.new_mode
		.or(change.old_mode)
		.ok_or_else(|| Error::backend("git diff", "change has no file mode"))?
		.kind();
	cache
		.set_resource(
			change.old_id,
			old_kind,
			change.old_path.as_bytes().as_bstr(),
			gix::diff::blob::ResourceKind::OldOrSource,
			repo,
		)
		.map_err(|err| Error::backend("git diff", err))?;
	cache
		.set_resource(
			change.new_id,
			new_kind,
			change.new_path.as_bytes().as_bstr(),
			gix::diff::blob::ResourceKind::NewOrDestination,
			repo,
		)
		.map_err(|err| Error::backend("git diff", err))?;
	let prepared = cache
		.prepare_diff()
		.map_err(|err| Error::backend("git diff", err))?;

	let mut text = String::new();
	push_diff_header(&mut text, &change.old_path, &change.new_path);
	// Callers receive the patch as a `String`, which cannot hold a text hunk of
	// bytes that are not UTF-8. An appliable (`binary_patch`) render carries
	// such content as a binary block instead; `git apply` takes either form.
	let not_utf8 =
		|data: Option<&[u8]>| data.is_some_and(|bytes| std::str::from_utf8(bytes).is_err());
	let is_binary = match prepared.operation {
		Operation::SourceOrDestinationIsBinary => true,
		Operation::InternalDiff { .. } => {
			binary_patch
				&& (not_utf8(prepared.old.data.as_slice()) || not_utf8(prepared.new.data.as_slice()))
		},
		Operation::ExternalCommand { .. } => false,
	};
	let similarity = if change.similarity == Some(u8::MAX) {
		compute_similarity(&prepared)
	} else {
		change.similarity
	};
	append_metadata(&mut text, change, similarity, binary_patch && is_binary);

	if is_binary {
		if binary_patch {
			text.push_str("GIT binary patch\n");
			let old = object_bytes(repo, change.old_id)?;
			let new = object_bytes(repo, change.new_id)?;
			append_binary_body(&mut text, &old, &new, budget)?;
			append_binary_body(&mut text, &new, &old, budget)?;
		} else {
			text.push_str("Binary files ");
			push_old_path(&mut text, change);
			text.push_str(" and ");
			push_new_path(&mut text, change);
			text.push_str(" differ\n");
		}
		return Ok(Rendered { text, added: None, removed: None, skipped: false });
	}
	match prepared.operation {
		Operation::SourceOrDestinationIsBinary => unreachable!("binary content is rendered above"),
		Operation::InternalDiff { algorithm } => {
			// Tokenize with line terminators kept: git's xdiff treats the
			// terminator as part of the line, so CRLF content diffs with
			// literal `\r` bytes and a final line without a newline is a
			// different line than the same text with one. The convenience
			// `prepared.interned_input()` strips LF/CRLF and would lose both.
			let input = gix::diff::blob::InternedInput::new(
				prepared.old.intern_source(),
				prepared.new.intern_source(),
			);
			let diff = gix::diff::blob::diff_with_slider_heuristics(algorithm, &input);
			let added = diff.count_additions();
			let removed = diff.count_removals();
			if added != 0 || removed != 0 {
				text.push_str("--- ");
				push_old_path(&mut text, change);
				text.push('\n');
				text.push_str("+++ ");
				push_new_path(&mut text, change);
				text.push('\n');
				let old_data = prepared.old.data.as_slice().unwrap_or_default();
				let sink = GitHunks::new(&mut text, old_data, budget);
				gix::diff::blob::UnifiedDiff::new(
					&diff,
					&input,
					sink,
					gix::diff::blob::unified_diff::ContextSize::symmetrical(context),
				)
				.consume()
				.map_err(|err| map_hunk_error(err, budget))?;
			}
			Ok(Rendered { text, added: Some(added), removed: Some(removed), skipped: false })
		},
		Operation::ExternalCommand { .. } => {
			Err(Error::backend("git diff", "external diff drivers cannot be rendered in-process"))
		},
	}
}

fn render_gitlink(change: &FileChange) -> Rendered {
	let mut text = String::new();
	push_diff_header(&mut text, &change.old_path, &change.new_path);
	// Gitlinks have no content to score, so only an exact-id rename carries a
	// meaningful similarity; the "compute later" sentinel has nothing to
	// compute.
	let similarity = change
		.similarity
		.filter(|&similarity| similarity != u8::MAX);
	append_metadata(&mut text, change, similarity, false);
	if change.old_id == change.new_id {
		// Pure rename: git emits only the rename header and counts 0/0.
		return Rendered { text, added: Some(0), removed: Some(0), skipped: false };
	}
	text.push_str("--- ");
	push_old_path(&mut text, change);
	text.push_str("\n+++ ");
	push_new_path(&mut text, change);
	text.push('\n');
	match (change.old_mode, change.new_mode) {
		(Some(_), Some(_)) => text.push_str("@@ -1 +1 @@\n"),
		(None, Some(_)) => text.push_str("@@ -0,0 +1 @@\n"),
		(Some(_), None) => text.push_str("@@ -1 +0,0 @@\n"),
		(None, None) => unreachable!("a change has at least one mode"),
	}
	if change.old_mode.is_some() {
		let _ = writeln!(text, "-Subproject commit {}", change.old_id);
	}
	if change.new_mode.is_some() {
		let _ = writeln!(text, "+Subproject commit {}", change.new_id);
	}
	Rendered {
		text,
		added: change.new_mode.map(|_| 1),
		removed: change.old_mode.map(|_| 1),
		skipped: false,
	}
}

/// The line that says that `change` adds or deletes the file.
fn push_one_sided_mode(out: &mut String, change: &FileChange) {
	let _ = match (change.old_mode, change.new_mode) {
		(None, Some(mode)) => writeln!(out, "new file mode {:06o}", mode.value()),
		(Some(mode), None) => writeln!(out, "deleted file mode {:06o}", mode.value()),
		_ => Ok(()),
	};
}

fn append_metadata(out: &mut String, change: &FileChange, similarity: Option<u8>, full_ids: bool) {
	if let Some(similarity) = similarity {
		let _ = writeln!(out, "similarity index {similarity}%");
		out.push_str("rename from ");
		push_record_path(out, "", &change.old_path);
		out.push('\n');
		out.push_str("rename to ");
		push_record_path(out, "", &change.new_path);
		out.push('\n');
	}
	push_one_sided_mode(out, change);
	if let (Some(old), Some(new)) = (change.old_mode, change.new_mode)
		&& old != new
	{
		let _ = writeln!(out, "old mode {:06o}", old.value());
		let _ = writeln!(out, "new mode {:06o}", new.value());
	}
	// Binary patches name both blobs in full even when they are equal (a
	// mode-only change). `git apply` rejects a binary patch without that line,
	// and the applier compares it with the blob it is about to replace.
	if change.old_id != change.new_id || full_ids {
		let old = display_id(change.old_id, full_ids);
		let new = display_id(change.new_id, full_ids);
		out.push_str("index ");
		out.push_str(&old);
		out.push_str("..");
		out.push_str(&new);
		if let (true, Some(mode)) = (change.old_mode == change.new_mode, change.old_mode) {
			let _ = write!(out, " {:06o}", mode.value());
		}
		out.push('\n');
	}
}

fn compute_similarity(
	prepared: &gix::diff::blob::platform::prepare_diff::Outcome<'_>,
) -> Option<u8> {
	let Operation::InternalDiff { algorithm } = prepared.operation else {
		return Some(50);
	};
	let input = gix::diff::blob::InternedInput::new(
		prepared.old.intern_source(),
		prepared.new.intern_source(),
	);
	let diff = gix::diff::blob::Diff::compute(algorithm, &input);
	let removed_bytes = diff
		.hunks()
		.flat_map(|hunk| &input.before[hunk.before.start as usize..hunk.before.end as usize])
		.map(|token| input.interner[*token].len())
		.sum::<usize>();
	let old_len = prepared.old.data.as_slice()?.len();
	let new_len = prepared.new.data.as_slice()?.len();
	if old_len.max(new_len) == 0 {
		return Some(100);
	}
	Some((((old_len.saturating_sub(removed_bytes)) * 100) / old_len.max(new_len)) as u8)
}

struct GitHunks<'a> {
	out:      &'a mut String,
	old_data: &'a [u8],
	/// Remaining-budget check threaded from `render_change`; `None` when the
	/// caller set no `max_bytes`.
	budget:   Option<RenderBudget>,
	context:  FunctionContext<'a>,
}

impl<'a> GitHunks<'a> {
	fn new(out: &'a mut String, old_data: &'a [u8], budget: Option<RenderBudget>) -> Self {
		Self { out, old_data, budget, context: FunctionContext::default() }
	}
}

/// Funcname scan state for hunk headers. Hunks arrive in ascending order, so
/// each lookup resumes where the previous one stopped and keeps the last
/// match, like git's xemit, instead of rescanning from the top per hunk.
#[derive(Default)]
struct FunctionContext<'a> {
	/// Lines of `old_data` scanned so far.
	lines:  usize,
	/// Byte offset of the next unscanned line; past the end once exhausted.
	offset: usize,
	last:   Option<&'a [u8]>,
}

impl<'a> FunctionContext<'a> {
	/// The funcname for a hunk starting at 1-based line `hunk_start`: the last
	/// earlier line accepted by git's default rule.
	fn before(&mut self, data: &'a [u8], hunk_start: u32) -> Option<&'a [u8]> {
		let wanted = usize::try_from(hunk_start.saturating_sub(1)).ok()?;
		if wanted < self.lines {
			*self = Self::default();
		}
		while self.lines < wanted && self.offset <= data.len() {
			let rest = &data[self.offset..];
			let len = rest
				.iter()
				.position(|&byte| byte == b'\n')
				.unwrap_or(rest.len());
			if let Some(name) = git_funcname(&rest[..len]) {
				self.last = Some(name);
			}
			self.offset += len + 1;
			self.lines += 1;
		}
		self.last
	}
}

/// git's default funcname rule (xemit's `def_ff`): the line starts with an
/// ASCII letter, `_` or `$`; it is cut to 80 bytes, then trailing whitespace
/// is trimmed.
fn git_funcname(line: &[u8]) -> Option<&[u8]> {
	let first = *line.first()?;
	if !(first.is_ascii_alphabetic() || first == b'_' || first == b'$') {
		return None;
	}
	let line = &line[..line.len().min(80)];
	let end = line
		.iter()
		.rposition(|byte| !matches!(byte, b' ' | b'\t' | b'\n' | b'\x0b' | b'\x0c' | b'\r'))
		.map_or(0, |index| index + 1);
	Some(&line[..end])
}

/// Conservative worst-case byte length `bytes` will occupy in `self.out`
/// once `String::from_utf8_lossy` converts it: the exact length when
/// `bytes` is already valid UTF-8 (no allocation needed to know that), or
/// 3x its length otherwise, since `from_utf8_lossy` replaces each maximal
/// invalid UTF-8 subsequence with one 3-byte U+FFFD. Computed before the
/// (potentially huge) lossy conversion runs, so a budget check can refuse
/// an oversized append without ever performing it.
const fn lossy_conversion_bound(bytes: &[u8]) -> usize {
	match std::str::from_utf8(bytes) {
		Ok(text) => text.len(),
		Err(_) => bytes.len().saturating_mul(3),
	}
}

impl GitHunks<'_> {
	/// `Err` once `self.out` has grown past what the budget leaves for this
	/// change; checked after every write below so a hunk (or a single very
	/// long line within one) stops as soon as it crosses the remaining cap
	/// instead of finishing unconditionally.
	fn check_budget(&self) -> std::io::Result<()> {
		if let Some(budget) = self.budget
			&& self.out.len() > budget.remaining()
		{
			return Err(std::io::Error::other(BudgetExceeded));
		}
		Ok(())
	}

	/// `Err` once appending `bytes` lossy-converted would grow `self.out`
	/// past what the budget leaves, using `lossy_conversion_bound` computed
	/// before the conversion runs — the same guard `check_budget` performs
	/// after the fact, but early enough to refuse the append itself instead
	/// of performing it first. Every site that lossy-converts caller-sized
	/// bytes onto `self.out` (the function-context line, an ordinary hunk
	/// line) must call this before converting, not only `check_budget` after.
	fn check_budget_for(&self, bytes: &[u8]) -> std::io::Result<()> {
		if let Some(budget) = self.budget
			&& self.out.len().saturating_add(lossy_conversion_bound(bytes)) > budget.remaining()
		{
			return Err(std::io::Error::other(BudgetExceeded));
		}
		Ok(())
	}
}

impl gix::diff::blob::unified_diff::ConsumeHunk for GitHunks<'_> {
	type Out = ();

	fn consume_hunk(
		&mut self,
		header: gix::diff::blob::unified_diff::HunkHeader,
		lines: &[(gix::diff::blob::unified_diff::DiffLineKind, &[u8])],
	) -> std::io::Result<()> {
		let old_start = zero_start(header.before_hunk_start, header.before_hunk_len);
		let new_start = zero_start(header.after_hunk_start, header.after_hunk_len);
		self.out.push_str("@@ -");
		push_range(self.out, old_start, header.before_hunk_len);
		self.out.push_str(" +");
		push_range(self.out, new_start, header.after_hunk_len);
		self.out.push_str(" @@");
		if let Some(function) = self.context.before(self.old_data, header.before_hunk_start) {
			self.out.push(' ');
			self.check_budget_for(function)?;
			self.out.push_str(&String::from_utf8_lossy(function));
		}
		self.out.push('\n');
		self.check_budget()?;
		for &(kind, content) in lines {
			self.out.push(kind.to_prefix());
			// `String::from_utf8_lossy` replaces each maximal invalid UTF-8
			// subsequence with one 3-byte U+FFFD, so a run of invalid bytes
			// can expand this line up to 3x. Bound that worst case (or the
			// exact cost when `content` is already valid UTF-8) before
			// converting: computing the lossy string first would already
			// have performed the oversized allocation this check exists to
			// prevent, on a single line with no embedded newline to stop it.
			self.check_budget_for(content)?;
			self.out.push_str(&String::from_utf8_lossy(content));
			// Tokens carry their terminator; a token without one is the
			// final line of a file that does not end in a newline.
			if content.last() != Some(&b'\n') {
				self.out.push('\n');
				self.out.push_str("\\ No newline at end of file\n");
			}
			// Stop as soon as this hunk's own growth crosses what remains of
			// the budget, rather than finishing every line of a hunk (or every
			// hunk of a change) that could by itself be many times the cap.
			self.check_budget()?;
		}
		Ok(())
	}

	fn finish(self) {}
}

fn append_binary_body(
	out: &mut String,
	source: &[u8],
	target: &[u8],
	budget: Option<RenderBudget>,
) -> Result<()> {
	let literal = zlib_compress(target)?;
	let delta = if source.is_empty() || target.is_empty() {
		None
	} else {
		git_delta(source, target, literal.len())
			.map(|delta| {
				let size = delta.len();
				zlib_compress(&delta).map(|compressed| (size, compressed))
			})
			.transpose()?
	};
	if let Some((size, compressed)) =
		delta.filter(|(_, compressed)| compressed.len() < literal.len())
	{
		append_binary_block(out, "delta", size, &compressed, budget)
	} else {
		append_binary_block(out, "literal", target.len(), &literal, budget)
	}
}

fn append_binary_block(
	out: &mut String,
	kind: &str,
	size: usize,
	compressed: &[u8],
	budget: Option<RenderBudget>,
) -> Result<()> {
	let _ = writeln!(out, "{kind} {size}");
	for line in compressed.chunks(52) {
		let len = line.len();
		out.push(if len <= 26 {
			char::from(b'A' + u8::try_from(len - 1).unwrap_or(0))
		} else {
			char::from(b'a' + u8::try_from(len - 27).unwrap_or(0))
		});
		for chunk in line.chunks(4) {
			let mut bytes = [0_u8; 4];
			bytes[..chunk.len()].copy_from_slice(chunk);
			let mut value = u32::from_be_bytes(bytes);
			let mut encoded = [0_u8; 5];
			for byte in encoded.iter_mut().rev() {
				*byte = BASE85[(value % 85) as usize];
				value /= 85;
			}
			out.push_str(
				std::str::from_utf8(&encoded).map_err(|err| Error::backend("git binary patch", err))?,
			);
		}
		out.push('\n');
		// Stop encoding further lines once this block alone has crossed what
		// remains of the budget: the base85 body can be built from an input
		// already inside the cap yet still expand past it (roughly 5/4 the
		// zlib-compressed size), so the pre-render input check alone is not
		// enough to bound it.
		if let Some(budget) = budget
			&& out.len() > budget.remaining()
		{
			return Err(Error::OutputTooLarge { operation: "diffText", limit: budget.limit });
		}
	}
	out.push('\n');
	Ok(())
}

#[derive(Clone, Copy)]
struct DeltaEntry {
	offset: usize,
	hash:   u32,
}

fn git_delta(source: &[u8], target: &[u8], max_size: usize) -> Option<Vec<u8>> {
	const WINDOW: usize = 16;
	let table = rabin_table();
	let remove = rabin_remove_table(&table);
	let entry_count = source.len().saturating_sub(1) / WINDOW;
	if entry_count == 0 || source.len() > u32::MAX as usize {
		return None;
	}
	let mut bits = 4_u32;
	while (1_usize << bits) < entry_count / 4 {
		bits += 1;
	}
	let bucket_count = 1_usize << bits;
	let mask = bucket_count - 1;
	let mut raw = Vec::<DeltaEntry>::with_capacity(entry_count);
	let mut previous = u32::MAX;
	for block in (1..=entry_count).rev() {
		let end = block * WINDOW;
		let mut hash = 0_u32;
		for &byte in &source[end - WINDOW + 1..=end] {
			hash = rabin_update(hash, byte, &table);
		}
		if hash == previous {
			if let Some(entry) = raw.last_mut() {
				entry.offset = end;
			}
		} else {
			raw.push(DeltaEntry { offset: end, hash });
			previous = hash;
		}
	}
	let mut buckets = vec![Vec::new(); bucket_count];
	for entry in raw {
		buckets[entry.hash as usize & mask].push(entry);
	}
	for bucket in &mut buckets {
		bucket.sort_unstable_by_key(|entry| entry.offset);
		if bucket.len() > 64 {
			cull_delta_bucket(bucket);
		}
	}

	let mut out = Vec::with_capacity(target.len().min(max_size.saturating_add(64)));
	push_delta_varint(&mut out, source.len());
	push_delta_varint(&mut out, target.len());
	out.push(0);
	let initial = target.len().min(WINDOW);
	out.extend_from_slice(&target[..initial]);
	let mut insert_count = initial;
	let mut position = initial;
	let mut hash = target[..initial]
		.iter()
		.fold(0_u32, |value, &byte| rabin_update(value, byte, &table));
	let mut match_offset = 0_usize;
	let mut match_size = 0_usize;

	while position < target.len() {
		if match_size < 4096 {
			hash ^= remove[target[position - WINDOW] as usize];
			hash = rabin_update(hash, target[position], &table);
			for entry in &buckets[hash as usize & mask] {
				if entry.hash != hash {
					continue;
				}
				let available = (source.len() - entry.offset).min(target.len() - position);
				if available <= match_size {
					break;
				}
				let mut length = 0;
				while length < available && source[entry.offset + length] == target[position + length] {
					length += 1;
				}
				if length > match_size {
					match_size = length;
					match_offset = entry.offset;
					if match_size >= 4096 {
						break;
					}
				}
			}
		}

		if match_size < 4 {
			if insert_count == 0 {
				out.push(0);
			}
			out.push(target[position]);
			position += 1;
			insert_count += 1;
			if insert_count == 0x7f {
				let slot = out.len() - insert_count - 1;
				out[slot] = u8::try_from(insert_count).ok()?;
				insert_count = 0;
			}
			match_size = 0;
		} else {
			if insert_count != 0 {
				while match_offset != 0
					&& position != 0
					&& source[match_offset - 1] == target[position - 1]
				{
					match_size += 1;
					match_offset -= 1;
					position -= 1;
					out.pop();
					insert_count -= 1;
					if insert_count == 0 {
						out.pop();
						break;
					}
				}
				if insert_count != 0 {
					let slot = out.len() - insert_count - 1;
					out[slot] = u8::try_from(insert_count).ok()?;
				}
				insert_count = 0;
			}

			let leftover = match_size.saturating_sub(0x10000);
			match_size -= leftover;
			push_delta_copy(&mut out, match_offset, match_size);
			position += match_size;
			match_offset += match_size;
			match_size = if match_offset > u32::MAX as usize {
				0
			} else {
				leftover
			};
			if match_size < 4096 && position >= WINDOW {
				hash = target[position - WINDOW..position]
					.iter()
					.fold(0_u32, |value, &byte| rabin_update(value, byte, &table));
			}
		}
		if out.len() > max_size {
			return None;
		}
	}
	if insert_count != 0 {
		let slot = out.len() - insert_count - 1;
		out[slot] = u8::try_from(insert_count).ok()?;
	}
	Some(out)
}

fn rabin_table() -> [u32; 256] {
	const POLYNOMIAL: u32 = 0xab59_b4d1;
	let mut basis = [0_u32; 8];
	basis[0] = POLYNOMIAL;
	for index in 1..basis.len() {
		let previous = basis[index - 1];
		basis[index] = (previous << 1)
			^ if previous & 0x4000_0000 != 0 {
				POLYNOMIAL
			} else {
				0
			};
	}
	let mut table = [0_u32; 256];
	for (value, slot) in table.iter_mut().enumerate() {
		for (bit, basis) in basis.iter().enumerate() {
			if value & (1 << bit) != 0 {
				*slot ^= basis;
			}
		}
	}
	table
}

fn rabin_remove_table(table: &[u32; 256]) -> [u32; 256] {
	let mut remove = [0_u32; 256];
	for (byte, slot) in remove.iter_mut().enumerate() {
		let mut value = byte as u32;
		for _ in 0..15 {
			value = rabin_update(value, 0, table);
		}
		*slot = value;
	}
	remove
}

fn rabin_update(value: u32, byte: u8, table: &[u32; 256]) -> u32 {
	(value << 8 | u32::from(byte)) ^ table[(value >> 23) as u8 as usize]
}

fn cull_delta_bucket(bucket: &mut Vec<DeltaEntry>) {
	let original_len = bucket.len();
	let mut kept = Vec::with_capacity(64);
	let mut accumulator = 0_isize;
	let mut index = 0;
	while index < original_len && kept.len() < 64 {
		accumulator += (original_len - 64) as isize;
		kept.push(bucket[index]);
		index += 1;
		while accumulator > 0 && index < original_len {
			index += 1;
			accumulator -= 64;
		}
	}
	*bucket = kept;
}

fn push_delta_varint(out: &mut Vec<u8>, mut value: usize) {
	while value >= 0x80 {
		out.push((value as u8) | 0x80);
		value >>= 7;
	}
	out.push(value as u8);
}

fn push_delta_copy(out: &mut Vec<u8>, offset: usize, size: usize) {
	let mut opcode = 0x80_u8;
	let slot = out.len();
	out.push(0);
	for index in 0..4 {
		let byte = ((offset >> (index * 8)) & 0xff) as u8;
		if byte != 0 {
			opcode |= 1 << index;
			out.push(byte);
		}
	}
	for index in 0..2 {
		let byte = ((size >> (index * 8)) & 0xff) as u8;
		if byte != 0 {
			opcode |= 0x10 << index;
			out.push(byte);
		}
	}
	out[slot] = opcode;
}

const BASE85: &[u8; 85] =
	b"0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz!#$%&()*+-;<=>?@^_`{|}~";

fn zlib_compress(data: &[u8]) -> Result<Vec<u8>> {
	let mut writer =
		gix::zlib::stream::deflate::Write::new(Vec::new(), gix::zlib::Compression::BEST_SPEED);
	writer
		.write_all(data)
		.and_then(|()| writer.flush())
		.map_err(|err| Error::backend("git binary patch", err))?;
	Ok(writer.into_inner())
}

fn object_bytes(repo: &gix::Repository, id: gix::ObjectId) -> Result<Vec<u8>> {
	if id.is_null() {
		return Ok(Vec::new());
	}
	repo
		.find_object(id)
		.map(|object| object.detach().data)
		.map_err(|err| Error::backend("git diff object", err))
}

struct NoIndexFile {
	data: Vec<u8>,
	mode: gix::objs::tree::EntryMode,
}

fn read_no_index_file(root: &Path, path: &Path) -> Result<Option<NoIndexFile>> {
	if is_null_device(path) {
		return Ok(None);
	}
	let resolved = if path.is_absolute() {
		path.to_owned()
	} else {
		root.join(path)
	};
	let metadata = match std::fs::symlink_metadata(&resolved) {
		Ok(metadata) => metadata,
		Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
		Err(err) => return Err(err.into()),
	};
	let file_type = metadata.file_type();
	let (data, kind) = if file_type.is_symlink() {
		let target = std::fs::read_link(&resolved)?;
		(os_path_bytes(&target), gix::objs::tree::EntryKind::Link)
	} else if file_type.is_file() {
		let kind = if is_executable(&metadata) {
			gix::objs::tree::EntryKind::BlobExecutable
		} else {
			gix::objs::tree::EntryKind::Blob
		};
		(std::fs::read(&resolved)?, kind)
	} else {
		return Err(Error::backend(
			"git diff --no-index",
			format!("unsupported filesystem entry: {}", resolved.display()),
		));
	};
	Ok(Some(NoIndexFile { data, mode: kind.into() }))
}

fn write_no_index_blob(
	repo: &gix::Repository,
	file: Option<&NoIndexFile>,
) -> Result<Option<gix::ObjectId>> {
	file
		.map(|file| {
			repo
				.write_blob(&file.data)
				.map(gix::Id::detach)
				.map_err(|err| Error::backend("git diff --no-index", err))
		})
		.transpose()
}

fn no_index_label(root: &Path, path: &Path) -> String {
	let path = if path.is_absolute() {
		path.strip_prefix(root).unwrap_or(path)
	} else {
		path
	};
	path.to_string_lossy().replace('\\', "/")
}

fn is_null_device(path: &Path) -> bool {
	path == "/dev/null" || path.to_string_lossy().eq_ignore_ascii_case("NUL")
}

#[cfg(unix)]
fn is_executable(metadata: &std::fs::Metadata) -> bool {
	use std::os::unix::fs::PermissionsExt;
	metadata.permissions().mode() & 0o111 != 0
}

#[cfg(not(unix))]
#[allow(clippy::missing_const_for_fn, reason = "matches non-const unix signature")]
fn is_executable(_metadata: &std::fs::Metadata) -> bool {
	false
}

#[cfg(unix)]
fn os_path_bytes(path: &Path) -> Vec<u8> {
	use std::os::unix::ffi::OsStrExt;
	path.as_os_str().as_bytes().to_vec()
}

#[cfg(not(unix))]
fn os_path_bytes(path: &Path) -> Vec<u8> {
	path.to_string_lossy().into_owned().into_bytes()
}

fn make_pathspec<'repo>(
	repo: &'repo gix::Repository,
	files: &[String],
	worktree: bool,
) -> Result<Option<gix::Pathspec<'repo>>> {
	if files.is_empty() {
		return Ok(None);
	}
	let index = load_index_or_empty(repo, "git diff pathspec")?;
	repo
		.pathspec(
			false,
			bstring_patterns(files),
			worktree,
			&index,
			if worktree {
				gix::worktree::stack::state::attributes::Source::WorktreeThenIdMapping
			} else {
				gix::worktree::stack::state::attributes::Source::IdMapping
			},
		)
		.map(Some)
		.map_err(|err| Error::backend("git diff pathspec", err))
}

fn bstring_patterns(files: &[String]) -> Vec<BString> {
	files
		.iter()
		.map(|path| BString::from(path.as_bytes()))
		.collect()
}

fn index_mode(mode: gix::index::entry::Mode) -> Result<Option<gix::objs::tree::EntryMode>> {
	mode
		.to_tree_entry_mode()
		.map(Some)
		.ok_or_else(|| Error::backend("git diff", "invalid index entry mode"))
}

fn path_string(path: &BStr) -> String {
	String::from_utf8_lossy(path).into_owned()
}

fn display_id(id: gix::ObjectId, full: bool) -> String {
	if id.is_null() {
		if full {
			"0".repeat(id.kind().len_in_hex())
		} else {
			"0000000".to_owned()
		}
	} else if full {
		id.to_string()
	} else {
		id.to_string().chars().take(7).collect()
	}
}

const fn zero_start(start: u32, len: u32) -> u32 {
	if len == 0 {
		start.saturating_sub(1)
	} else {
		start
	}
}

fn push_range(out: &mut String, start: u32, len: u32) {
	let mut buf = NumBuffer::new();
	out.push_str(start.format_into(&mut buf));
	if len != 1 {
		out.push(',');
		out.push_str(len.format_into(&mut buf));
	}
}

fn push_diff_header(out: &mut String, old_path: &str, new_path: &str) {
	// Paths with spaces stay verbatim whenever that header parses back to
	// the same paths; anything ambiguous or corrupting is C-quoted instead.
	// No spaces means the single separator parses back to these paths, so
	// skip the verbatim allocation on the common path.
	let resolvable = if old_path.contains(' ') || new_path.contains(' ') {
		let verbatim = format!("a/{old_path} b/{new_path}");
		split_unquoted_paths(&verbatim).is_some_and(|(old, new)| old == old_path && new == new_path)
	} else {
		true
	};
	out.push_str("diff --git ");
	push_header_side(out, "a/", old_path, resolvable);
	out.push(' ');
	push_header_side(out, "b/", new_path, resolvable);
	out.push('\n');
}

fn push_header_side(out: &mut String, prefix: &str, path: &str, resolvable: bool) {
	if resolvable && !path_needs_quoting(path) {
		out.push_str(prefix);
		out.push_str(path);
	} else {
		write_quoted_path(out, prefix, path);
	}
}

/// Write a `---`/`+++`/`rename` path, quoting it only when verbatim output
/// would corrupt the record (quotes, backslashes, control bytes).
fn push_record_path(out: &mut String, prefix: &str, path: &str) {
	if path_needs_quoting(path) {
		write_quoted_path(out, prefix, path);
	} else {
		out.push_str(prefix);
		out.push_str(path);
	}
}

fn push_old_path(out: &mut String, change: &FileChange) {
	if change.old_mode.is_some() {
		push_record_path(out, "a/", &change.old_path);
	} else {
		out.push_str("/dev/null");
	}
}

fn push_new_path(out: &mut String, change: &FileChange) {
	if change.new_mode.is_some() {
		push_record_path(out, "b/", &change.new_path);
	} else {
		out.push_str("/dev/null");
	}
}

fn sort_changes(changes: &mut [FileChange]) {
	changes.sort_unstable_by(|left, right| {
		left
			.new_path
			.as_bytes()
			.cmp(right.new_path.as_bytes())
			.then_with(|| left.old_path.as_bytes().cmp(right.old_path.as_bytes()))
	});
}
#[cfg(test)]
mod tests {
	use std::{fs, path::Path, process::Command};

	use tempfile::TempDir;

	use super::*;
	use crate::types::ApplyOptions;

	// Diff oracles pass `--no-ext-diff`: a developer's `diff.external` (e.g.
	// difftastic) would otherwise replace git's patch with its own output.
	fn git(dir: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.args(args)
			.current_dir(dir)
			.output()
			.unwrap_or_else(|err| panic!("run git {args:?}: {err}"));
		assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
		String::from_utf8(output.stdout).expect("git output is UTF-8")
	}
	#[cfg(unix)]
	fn git_diff(dir: &Path, args: &[&str]) -> String {
		let output = Command::new("git")
			.args(args)
			.current_dir(dir)
			.output()
			.unwrap_or_else(|err| panic!("run git {args:?}: {err}"));
		assert_eq!(
			output.status.code(),
			Some(1),
			"git {args:?}: {}",
			String::from_utf8_lossy(&output.stderr)
		);
		String::from_utf8(output.stdout).expect("git output is UTF-8")
	}

	fn fixture() -> TempDir {
		let dir = tempfile::tempdir().expect("tempdir");
		git(dir.path(), &["init", "-q"]);
		git(dir.path(), &["config", "user.name", "Diff Test"]);
		git(dir.path(), &["config", "user.email", "diff@example.com"]);
		fs::write(dir.path().join("file.txt"), "one\ntwo\nthree\nfour\nfive\nsix\nseven\n")
			.expect("write");
		fs::write(dir.path().join("delete.txt"), "delete\n").expect("write");
		git(dir.path(), &["add", "."]);
		git(dir.path(), &["commit", "-qm", "initial"]);
		dir
	}

	fn reftable_fixture() -> Option<TempDir> {
		let dir = tempfile::tempdir().expect("tempdir");
		let output = Command::new("git")
			.args(["init", "-q", "-b", "main", "--ref-format=reftable"])
			.current_dir(dir.path())
			.output()
			.expect("run git init");
		if !output.status.success() && String::from_utf8_lossy(&output.stderr).contains("ref-format")
		{
			eprintln!("skipping reftable coverage: git does not support --ref-format");
			return None;
		}
		assert!(output.status.success(), "git init: {}", String::from_utf8_lossy(&output.stderr));
		git(dir.path(), &["config", "user.name", "Diff Test"]);
		git(dir.path(), &["config", "user.email", "diff@example.com"]);
		assert_eq!(git(dir.path(), &["rev-parse", "--show-ref-format"]).trim(), "reftable");
		Some(dir)
	}

	#[test]
	fn reftable_review_diffs_cover_worktree_branch_and_commit() {
		let Some(dir) = reftable_fixture() else {
			return;
		};
		let root = dir.path();
		fs::write(root.join("tracked.txt"), "original\n").expect("write");
		git(root, &["add", "tracked.txt"]);
		git(root, &["commit", "-qm", "initial"]);
		git(root, &["branch", "base"]);
		fs::write(root.join("feature.txt"), "feature\n").expect("write");
		git(root, &["add", "feature.txt"]);
		git(root, &["commit", "-qm", "feature"]);
		fs::write(root.join("tracked.txt"), "modified\n").expect("edit");
		fs::write(root.join("staged.txt"), "staged\n").expect("write");
		git(root, &["add", "staged.txt"]);

		let repo = std::sync::Arc::new(GitRepo::require(root).expect("discover reftable"));
		assert!(repo.is_reftable());
		let vcs = crate::Repo::Git(repo.clone());
		assert_eq!(
			vcs.uncommitted_diff(&[]).expect("uncommitted review"),
			git(root, &["diff", "--no-ext-diff", "--no-textconv", "HEAD"])
		);
		assert_eq!(
			repo
				.diff_text(&DiffOptions {
					base: Some("base".into()),
					head: Some("main".into()),
					..DiffOptions::default()
				})
				.expect("branch review"),
			git(root, &["diff", "--no-ext-diff", "base", "main"])
		);
		let commit = repo.show_commit("HEAD", None).expect("commit review");
		let text = String::from_utf8(commit.bytes).expect("UTF-8 commit");
		assert!(!commit.truncated);
		assert!(text.contains("diff --git a/feature.txt b/feature.txt"), "{text}");
		assert!(text.contains("+feature"), "{text}");

		assert!(
			repo
				.has_diff(&DiffOptions::default())
				.expect("reftable has_diff")
		);
		let stats = repo
			.numstat(&DiffOptions::default())
			.expect("reftable numstat");
		assert_eq!(stats.len(), 1);
		assert_eq!(stats[0].path, "tracked.txt");
		assert_eq!(stats[0].added, Some(1));
		assert_eq!(stats[0].removed, Some(1));
	}

	// Regression: a caller that left out a path through pathspec magic in
	// `files` got an empty diff on reftable, where every entry is a literal
	// name.
	#[test]
	fn exclude_and_large_file_skip_leave_the_other_changes() {
		let mut fixtures = vec![fixture()];
		fixtures.extend(reftable_fixture());
		for dir in fixtures {
			let root = dir.path();
			for name in ["a.txt", "k.txt", "[k].txt", "big.txt"] {
				fs::write(root.join(name), "one\n").expect("write");
			}
			git(root, &["add", "."]);
			git(root, &["commit", "-qm", "files"]);
			fs::write(root.join("a.txt"), "two\n").expect("edit");
			fs::write(root.join("k.txt"), "two\n").expect("edit");
			fs::write(root.join("[k].txt"), "two\n").expect("edit");
			fs::write(root.join("big.txt"), "x\n".repeat(1024)).expect("edit");
			let repo = GitRepo::require(root).expect("discover");
			let patch = repo
				.diff_text(&DiffOptions {
					base: Some("HEAD".into()),
					exclude: vec!["[k].txt".into()],
					max_input_bytes: Some(1024),
					skip_large_files: true,
					..DiffOptions::default()
				})
				.expect("diff");
			let reftable = repo.is_reftable();
			let only = repo
				.diff_text(&DiffOptions {
					files: vec!["[k].txt".into()],
					literal_paths: true,
					..DiffOptions::default()
				})
				.expect("diff");
			assert!(only.contains("b/[k].txt"), "reftable {reftable}: {only}");
			assert!(!only.contains("b/k.txt"), "reftable {reftable}: {only}");
			assert!(patch.contains("+two"), "reftable {reftable}: {patch}");
			assert!(!patch.contains("[k].txt"), "reftable {reftable}: {patch}");
			assert!(
				patch.contains("File big.txt exceeds input diff limit (1024 B); skipped"),
				"reftable {reftable}: {patch}"
			);
			assert!(!patch.contains("+x"), "reftable {reftable}: {patch}");
		}
	}

	// Regression: beside a deletion git hashes added files to look for renames,
	// and the id of one edited after staging hid its size.
	#[test]
	fn large_file_skip_covers_an_edited_added_file_beside_a_deletion() {
		let mut fixtures = vec![fixture()];
		fixtures.extend(reftable_fixture());
		for dir in fixtures {
			let root = dir.path();
			fs::write(root.join("gone.txt"), "gone\n").expect("write");
			git(root, &["add", "."]);
			git(root, &["commit", "-qm", "files"]);
			fs::write(root.join("announced.txt"), "x\n".repeat(1024)).expect("write");
			git(root, &["add", "-N", "announced.txt"]);
			fs::write(root.join("staged.txt"), "one\n").expect("write");
			git(root, &["add", "staged.txt"]);
			fs::write(root.join("staged.txt"), "x\n".repeat(1024)).expect("edit");
			fs::remove_file(root.join("gone.txt")).expect("delete");
			let repo = GitRepo::require(root).expect("discover");
			let reftable = repo.is_reftable();
			let patch = repo
				.diff_text(&DiffOptions {
					base: Some("HEAD".into()),
					max_bytes: Some(1024),
					max_input_bytes: Some(1024),
					skip_large_files: true,
					..DiffOptions::default()
				})
				.unwrap_or_else(|err| panic!("reftable {reftable}: {err}"));
			for name in ["announced.txt", "staged.txt"] {
				assert!(
					patch.contains(&format!("File {name} exceeds input diff limit (1024 B); skipped")),
					"reftable {reftable}: {patch}"
				);
			}
			assert!(patch.contains("-gone"), "reftable {reftable}: {patch}");
		}
	}

	// Regression: the notice for a skipped file did not say that the file is new
	// or gone, so it read as a change of a file that both sides have.
	#[test]
	fn large_file_skip_says_which_files_are_new_or_deleted() {
		let mut fixtures = vec![fixture()];
		fixtures.extend(reftable_fixture());
		for dir in fixtures {
			let root = dir.path();
			for name in ["changed", "gone", "removed"] {
				fs::write(root.join(name), format!("{name}\n").repeat(1024)).expect("write");
			}
			git(root, &["add", "."]);
			git(root, &["commit", "-qm", "files"]);
			fs::write(root.join("changed"), "x\n".repeat(1024)).expect("edit");
			fs::write(root.join("fresh"), "y\n".repeat(1024)).expect("write");
			fs::remove_file(root.join("gone")).expect("delete");
			git(root, &["rm", "-q", "removed"]);
			git(root, &["add", "fresh"]);
			let repo = GitRepo::require(root).expect("discover");
			let reftable = repo.is_reftable();
			let check = |base: &str, head: Option<&str>| {
				let patch = repo
					.diff_text(&DiffOptions {
						base: Some(base.into()),
						head: head.map(Into::into),
						max_input_bytes: Some(1024),
						skip_large_files: true,
						..DiffOptions::default()
					})
					.expect("diff");
				for (name, line) in [
					("changed", ""),
					("fresh", "new file mode 100644\n"),
					("gone", "deleted file mode 100644\n"),
					("removed", "deleted file mode 100644\n"),
				] {
					let section = format!(
						"diff --git a/{name} b/{name}\n{line}File {name} exceeds input diff limit (1024 \
						 B); skipped\n"
					);
					assert!(patch.contains(&section), "reftable {reftable}, {name}: {patch}");
				}
			};
			check("HEAD", None);
			git(root, &["commit", "-qam", "change them"]);
			check("HEAD~1", Some("HEAD"));
		}
	}

	// Regression: leaving out a skipped file also left out the folder that took
	// its place.
	#[test]
	fn large_file_skip_keeps_the_folder_that_replaced_the_file() {
		let mut fixtures = vec![fixture()];
		fixtures.extend(reftable_fixture());
		for dir in fixtures {
			let root = dir.path();
			// The third name is a glob itself.
			let names = ["deploy", "\u{65e5}", "[d]?*"];
			for name in names {
				fs::write(root.join(name), format!("{name}\n").repeat(1024)).expect("write");
			}
			// Names that a glob for one of the others could spell.
			let others = ["dxy", "\\deploy", "[d]eploy"];
			for name in others {
				fs::write(root.join(name), "one\n").expect("write");
			}
			git(root, &["add", "."]);
			git(root, &["commit", "-qm", "files"]);
			for name in names {
				fs::remove_file(root.join(name)).expect("delete");
				fs::create_dir(root.join(name)).expect("create folder");
				fs::write(root.join(name).join("main"), format!("in {name}\n")).expect("write");
			}
			for name in others {
				fs::write(root.join(name), format!("two {name}\n")).expect("edit");
			}
			git(root, &["add", "-A"]);
			let repo = GitRepo::require(root).expect("discover");
			let reftable = repo.is_reftable();
			let check = |base: &str, head: Option<&str>| {
				let patch = repo
					.diff_text(&DiffOptions {
						base: Some(base.into()),
						head: head.map(Into::into),
						max_input_bytes: Some(1024),
						skip_large_files: true,
						..DiffOptions::default()
					})
					.expect("diff");
				for name in names {
					let notice = format!("File {name} exceeds input diff limit (1024 B); skipped");
					assert!(patch.contains(&notice), "reftable {reftable}, {name}: {patch}");
					assert!(
						!patch.contains(&format!("\n-{name}")),
						"reftable {reftable}, {name}: {patch}"
					);
					let added = format!("\n+in {name}\n");
					assert!(patch.contains(&added), "reftable {reftable}, {name}: {patch}");
				}
				for name in others {
					let edited = format!("\n+two {name}\n");
					assert!(patch.contains(&edited), "reftable {reftable}, {name}: {patch}");
				}
			};
			check("HEAD", None);
			git(root, &["commit", "-qm", "folders"]);
			check("HEAD~1", Some("HEAD"));
		}
	}

	#[test]
	fn files_are_globs_unless_the_caller_wants_them_literal() {
		let dir = fixture();
		let root = dir.path();
		for name in ["k.txt", "[k].txt"] {
			fs::write(root.join(name), "one\n").expect("write");
		}
		git(root, &["add", "."]);
		git(root, &["commit", "-qm", "files"]);
		for name in ["k.txt", "[k].txt"] {
			fs::write(root.join(name), "two\n").expect("edit");
		}
		let repo = GitRepo::require(root).expect("discover");
		let changed = |file: &str, literal_paths| {
			repo
				.changed_files(&DiffOptions {
					files: vec![file.into()],
					literal_paths,
					..DiffOptions::default()
				})
				.expect("changed files")
		};
		assert_eq!(changed("*k*.txt", false), ["[k].txt", "k.txt"]);
		assert!(changed("*k*.txt", true).is_empty());
		assert_eq!(changed("[k].txt", true), ["[k].txt"]);
	}

	// Regression: with `diff.renames=copies` a copy failed the diff of the index
	// or was left out of one between trees, and a file that was only renamed was
	// missing from a diff with the worktree.
	#[test]
	fn fixed_renames_ignore_the_config() {
		let mut fixtures = vec![fixture()];
		fixtures.extend(reftable_fixture());
		for dir in fixtures {
			let root = dir.path();
			let text = "one\ntwo\nthree\nfour\nfive\nsix\n";
			for name in ["copied", "moved"] {
				fs::write(root.join(name), format!("{name}\n{text}")).expect("write");
			}
			fs::write(root.join("empty"), "").expect("write");
			fs::write(root.join("large"), "large\n".repeat(1024)).expect("write");
			git(root, &["add", "."]);
			git(root, &["commit", "-qm", "files"]);
			fs::copy(root.join("copied"), root.join("copy")).expect("copy");
			fs::write(root.join("copied"), format!("copied\n{text}seven\n")).expect("edit");
			for (from, to) in [("moved", "new"), ("empty", "still-empty"), ("large", "still-large")] {
				git(root, &["mv", from, to]);
			}
			git(root, &["add", "."]);
			let repo = GitRepo::require(root).expect("discover");
			let check = |base: Option<&str>, head: Option<&str>| {
				for value in ["false", "true", "copies"] {
					git(root, &["config", "diff.renames", value]);
					git(root, &["config", "status.renames", value]);
					let options = DiffOptions {
						base: base.map(str::to_owned),
						head: head.map(str::to_owned),
						cached: base.is_none(),
						fixed_renames: true,
						max_input_bytes: Some(1024),
						skip_large_files: true,
						..DiffOptions::default()
					};
					let about = format!("{value}, {base:?}, reftable {}", repo.is_reftable());
					assert_eq!(
						repo.changed_files(&options).expect("changed files"),
						["copied", "copy", "new", "still-empty", "still-large"],
						"{about}"
					);
					let patch = repo.diff_text(&options).expect("diff");
					for (from, to) in
						[("moved", "new"), ("empty", "still-empty"), ("large", "still-large")]
					{
						assert!(
							patch.contains(&format!("rename from {from}\nrename to {to}\n")),
							"{about}: {patch}"
						);
					}
					assert!(
						!patch.contains("skipped") && !patch.contains("copy from"),
						"{about}: {patch}"
					);
				}
			};
			check(None, None);
			check(Some("HEAD"), None);
			let options =
				crate::StatusOptions { fixed_renames: true, ..crate::StatusOptions::default() };
			let status = "M  copied\nA  copy\nR  moved -> new\nR  empty -> still-empty\nR  large -> \
			              still-large\n";
			assert_eq!(repo.status_porcelain(&options).expect("status"), status);
			if !repo.is_reftable() {
				assert_eq!(repo.status_porcelain_gix(&options).expect("status"), status);
			}
			git(root, &["commit", "-qm", "change"]);
			check(Some("HEAD^"), Some("HEAD"));
		}
	}

	// Regression: a folder in place of a deleted file failed the whole diff, as
	// the file was looked for on disk.
	#[test]
	fn worktree_diff_covers_a_file_replaced_by_a_folder() {
		let dir = fixture();
		let root = dir.path();
		for name in ["deploy", "notes"] {
			fs::write(root.join(name), "one\n").expect("write");
		}
		git(root, &["add", "."]);
		git(root, &["commit", "-qm", "files"]);
		git(root, &["rm", "-q", "deploy"]);
		fs::create_dir(root.join("deploy")).expect("folder");
		fs::write(root.join("deploy/main"), "other\n").expect("write");
		git(root, &["add", "."]);
		fs::write(root.join("notes"), "two\n").expect("edit");
		let repo = GitRepo::require(root).expect("discover");
		let patch = repo
			.diff_text(&DiffOptions { base: Some("HEAD".into()), ..DiffOptions::default() })
			.expect("diff");
		for line in ["-one", "+other", "+two"] {
			assert!(patch.contains(line), "{patch}");
		}
	}

	#[test]
	fn reftable_patch_leaves_the_index_alone_and_out_what_was_only_touched() {
		let Some(dir) = reftable_fixture() else {
			return;
		};
		let root = dir.path();
		for name in ["touched", "undone", "changed"] {
			fs::write(root.join(name), "one\n".repeat(1024)).expect("write");
		}
		git(root, &["add", "."]);
		git(root, &["commit", "-qm", "files"]);
		fs::write(root.join("undone"), "two\n".repeat(1024)).expect("edit");
		git(root, &["add", "undone"]);
		fs::write(root.join("undone"), "one\n".repeat(1024)).expect("undo");
		fs::write(root.join("changed"), "two\n".repeat(1024)).expect("edit");
		let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
		fs::File::options()
			.write(true)
			.open(root.join("touched"))
			.expect("open")
			.set_modified(later)
			.expect("touch");
		let index = fs::read(root.join(".git/index")).expect("index");
		let repo = GitRepo::require(root).expect("discover");
		for max_input_bytes in [1024, 1024 * 1024] {
			let patch = repo
				.diff_text(&DiffOptions {
					base: Some("HEAD".into()),
					max_input_bytes: Some(max_input_bytes),
					skip_large_files: true,
					..DiffOptions::default()
				})
				.expect("diff");
			assert!(patch.contains("changed"), "{patch}");
			assert!(!patch.contains("touched") && !patch.contains("undone"), "{patch}");
		}
		assert!(fs::read(root.join(".git/index")).expect("index") == index, "index was rewritten");
	}

	#[test]
	fn reftable_unborn_diff_and_limits_never_return_partial_patches() {
		let Some(dir) = reftable_fixture() else {
			return;
		};
		let root = dir.path();
		fs::write(root.join("new.txt"), "new\n").expect("write");
		git(root, &["add", "new.txt"]);
		let repo = std::sync::Arc::new(GitRepo::require(root).expect("discover reftable"));
		let vcs = crate::Repo::Git(repo.clone());
		assert_eq!(
			vcs.uncommitted_diff(&[])
				.expect("unborn review")
				.trim_start_matches('\n'),
			git(root, &["diff", "--no-ext-diff", "--cached"])
		);
		assert!(matches!(
			repo.diff_text(&DiffOptions {
				cached: true,
				max_bytes: Some(8),
				..DiffOptions::default()
			}),
			Err(Error::OutputTooLarge { operation: "diffText", limit: 8 })
		));
		git(root, &["commit", "-qm", "initial"]);
		let shown = repo
			.show_commit("HEAD", Some(8))
			.expect("bounded commit review");
		assert!(shown.truncated);
		assert_eq!(shown.bytes.len(), 8);
	}

	#[test]
	fn diff_matches_git_for_worktree_text() {
		let dir = fixture();
		fs::write(dir.path().join("file.txt"), "one\nchanged\nthree\n").expect("write");
		fs::remove_file(dir.path().join("delete.txt")).expect("delete");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let actual = repo.diff_text(&DiffOptions::default()).expect("diff");
		let expected = git(dir.path(), &["diff", "--no-ext-diff"]);
		assert_eq!(actual, expected);
		assert_eq!(
			repo.changed_files(&DiffOptions::default()).expect("names"),
			git(dir.path(), &["diff", "--no-ext-diff", "--name-only"])
				.lines()
				.map(str::to_owned)
				.collect::<Vec<_>>()
		);
		let expected_numstat = git(dir.path(), &["diff", "--no-ext-diff", "--numstat"])
			.lines()
			.map(|line| {
				let mut fields = line.split('\t');
				NumstatEntry {
					added:    fields.next().and_then(|value| value.parse().ok()),
					removed:  fields.next().and_then(|value| value.parse().ok()),
					path:     fields.next().unwrap_or_default().to_owned(),
					old_path: None,
					skipped:  false,
				}
			})
			.collect::<Vec<_>>();
		assert_eq!(repo.numstat(&DiffOptions::default()).expect("numstat"), expected_numstat);
		fs::write(dir.path().join("intent.txt"), "intent\n").expect("write intent");
		git(dir.path(), &["add", "-N", "intent.txt"]);
		assert_eq!(
			repo
				.diff_text(&DiffOptions::default())
				.expect("intent-to-add diff"),
			git(dir.path(), &["diff", "--no-ext-diff"])
		);
	}

	#[test]
	fn status_reads_observe_same_tick_stage_on_reused_handle() {
		let dir = fixture();
		fs::write(dir.path().join("file.txt"), "changed\n").expect("edit tracked");
		fs::write(dir.path().join("new.txt"), "new\n").expect("write untracked");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");

		// Populate gix's shared index snapshot through status-backed diff before
		// staging, then force the write back onto the same mtime tick.
		crate::git::pin_index_mtime(&repo);
		assert!(
			!repo
				.diff_text(&DiffOptions::default())
				.expect("initial diff")
				.is_empty()
		);
		repo
			.stage_files(&["file.txt".into(), "new.txt".into()])
			.expect("stage files");
		crate::git::pin_index_mtime(&repo);

		assert_eq!(
			repo
				.diff_text(&DiffOptions::default())
				.expect("worktree diff"),
			git(dir.path(), &["diff", "--no-ext-diff"])
		);
		assert_eq!(
			repo
				.status_porcelain(&crate::types::StatusOptions::default())
				.expect("status"),
			git(dir.path(), &["status", "--porcelain"])
		);
		assert_eq!(repo.status_summary().expect("summary"), crate::types::StatusSummary {
			staged:    2,
			unstaged:  0,
			untracked: 0,
		});
		assert_eq!(repo.ls_files(true, true).expect("untracked files"), Vec::<String>::new());

		repo
			.commit_create("stage all", &crate::types::CommitOptions::default())
			.expect("commit staged files");
		assert!(!repo.is_dirty().expect("clean after commit"));
		assert_eq!(
			repo
				.status_porcelain(&crate::types::StatusOptions::default())
				.expect("clean status"),
			""
		);
	}

	#[test]
	fn cached_rename_add_and_path_filters_match_git() {
		let dir = fixture();
		git(dir.path(), &["mv", "file.txt", "renamed.txt"]);
		fs::write(dir.path().join("renamed.txt"), "one\ntwo\nchanged\nfour\nfive\nsix\nseven\n")
			.expect("modify rename");
		fs::write(dir.path().join("added.txt"), "new\n").expect("write");
		git(dir.path(), &["add", "."]);
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let options = DiffOptions { cached: true, ..DiffOptions::default() };
		assert_eq!(
			repo.diff_text(&options).expect("diff"),
			git(dir.path(), &["diff", "--no-ext-diff", "--cached"])
		);
		let filtered = DiffOptions { files: vec!["added.txt".into()], ..options };
		assert_eq!(
			repo.diff_text(&filtered).expect("filtered diff"),
			git(dir.path(), &["diff", "--no-ext-diff", "--cached", "--", "added.txt"])
		);
	}

	#[test]
	fn gitlink_patch_matches_git_and_preserves_commit_ids() {
		let dir = fixture();
		let old = git(dir.path(), &["rev-parse", "HEAD"]).trim().to_owned();
		let new = "b".repeat(40); // Valid gitlink, absent from the root object database.
		git(dir.path(), &["update-index", "--add", "--cacheinfo", &format!("160000,{old},module")]);
		git(dir.path(), &["commit", "-qm", "add gitlink"]);
		git(dir.path(), &["update-index", "--add", "--cacheinfo", &format!("160000,{new},module")]);
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let patch = git(dir.path(), &["diff", "--no-ext-diff", "--cached"]);
		assert_eq!(
			repo
				.diff_text(&DiffOptions { cached: true, ..DiffOptions::default() })
				.expect("staged gitlink"),
			patch
		);
		git(dir.path(), &["update-index", "--add", "--cacheinfo", &format!("160000,{old},module")]);
		repo
			.apply_patch(&patch, &ApplyOptions { cached: true, ..ApplyOptions::default() })
			.expect("apply gitlink without its commit object in the root repo");
		assert!(git(dir.path(), &["ls-files", "--stage", "module"]).contains(&new));
		git(dir.path(), &["commit", "-qm", "update gitlink"]);
		assert_eq!(
			repo
				.diff_tree("HEAD^", "HEAD", true)
				.expect("committed gitlink"),
			git(dir.path(), &["diff-tree", "-r", "-p", "HEAD^", "HEAD"])
		);
	}

	#[test]
	fn gitlink_pure_rename_matches_git_without_synthetic_hunk() {
		let dir = fixture();
		let head = git(dir.path(), &["rev-parse", "HEAD"]).trim().to_owned();
		git(dir.path(), &["update-index", "--add", "--cacheinfo", &format!("160000,{head},module")]);
		git(dir.path(), &["commit", "-qm", "add gitlink"]);
		git(dir.path(), &["update-index", "--force-remove", "module"]);
		git(dir.path(), &["update-index", "--add", "--cacheinfo", &format!("160000,{head},moved")]);
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let options = DiffOptions { cached: true, ..DiffOptions::default() };
		assert_eq!(
			repo.diff_text(&options).expect("renamed gitlink"),
			git(dir.path(), &["diff", "--no-ext-diff", "--cached", "-M"])
		);
		assert_eq!(repo.numstat(&options).expect("numstat"), vec![NumstatEntry {
			path:     "moved".to_owned(),
			old_path: Some("module".to_owned()),
			added:    Some(0),
			removed:  Some(0),
			skipped:  false,
		}]);
	}

	#[cfg(unix)]
	#[test]
	fn gitlink_in_place_of_a_file_or_link_matches_git() {
		let dir = fixture();
		let root = dir.path();
		std::os::unix::fs::symlink("target", root.join("link")).expect("symlink");
		fs::write(root.join("binary"), b"a\0b").expect("write");
		git(root, &["add", "."]);
		git(root, &["commit", "-qm", "link"]);
		let head = git(root, &["rev-parse", "HEAD"]).trim().to_owned();
		let names = ["file.txt", "link", "binary"];
		for name in names {
			fs::remove_file(root.join(name)).expect("remove");
			git(root, &["init", "-q", name]);
			git(root, &["update-index", "--add", "--cacheinfo", &format!("160000,{head},{name}")]);
		}
		fs::write(root.join("delete.txt"), "edited\n").expect("write");
		let repo = GitRepo::require(root).expect("discover");
		let cached = DiffOptions { cached: true, ..DiffOptions::default() };
		assert_eq!(
			repo.diff_text(&cached).expect("staged"),
			git(root, &["diff", "--no-ext-diff", "--cached"])
		);
		let worktree = DiffOptions { base: Some("HEAD".into()), ..DiffOptions::default() };
		let patch = repo.diff_text(&worktree).expect("worktree");
		for line in ["-seven", "+edited", &format!("+Subproject commit {head}")] {
			assert!(patch.contains(line), "{patch}");
		}
		let counts = repo.numstat(&cached).expect("numstat");
		let counts = counts
			.iter()
			.map(|entry| (entry.path.as_str(), entry.added, entry.removed))
			.collect::<Vec<_>>();
		assert_eq!(counts, [
			("binary", None, None),
			("file.txt", Some(1), Some(7)),
			("link", Some(1), Some(1))
		]);

		// And back: the submodules are files again, on disk and then in a commit.
		git(root, &["commit", "-qm", "submodules"]);
		for name in names {
			fs::remove_dir_all(root.join(name)).expect("remove");
			fs::write(root.join(name), "file\n").expect("write");
		}
		assert_eq!(
			repo.diff_text(&worktree).expect("replaced on disk"),
			git(root, &["diff", "--no-ext-diff", "HEAD"])
		);
		git(root, &["commit", "-qam", "files"]);
		assert_eq!(
			repo.diff_tree("HEAD^", "HEAD", false).expect("committed"),
			git(root, &["diff-tree", "-r", "-p", "HEAD^", "HEAD"])
		);
	}

	#[test]
	fn context_and_two_revision_tree_diff_match_git() {
		let dir = fixture();
		fs::write(dir.path().join("file.txt"), "one\ntwo\nthree\nchanged\nfive\nsix\nseven\n")
			.expect("write");
		fs::create_dir_all(dir.path().join("src")).expect("create nested directory");
		fs::write(dir.path().join("src/new.py"), "nested\n").expect("write nested file");
		git(dir.path(), &["add", "."]);
		git(dir.path(), &["commit", "-qm", "second"]);
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let options = DiffOptions {
			base: Some("HEAD^".into()),
			head: Some("HEAD".into()),
			context: Some(1),
			..DiffOptions::default()
		};
		assert_eq!(
			repo.diff_text(&options).expect("diff"),
			git(dir.path(), &["diff", "--no-ext-diff", "-U1", "HEAD^", "HEAD"])
		);
		assert_eq!(
			repo.diff_tree("HEAD^", "HEAD", false).expect("diff-tree"),
			git(dir.path(), &["diff-tree", "-r", "-p", "HEAD^", "HEAD"])
		);
		assert_eq!(
			repo.show_commit("HEAD", None).expect("show").bytes,
			git(dir.path(), &["show", "HEAD"]).into_bytes()
		);
		fs::write(dir.path().join("file.txt"), "one\ntwo\nthree\nchanged\nfive\nworktree\nseven\n")
			.expect("modify worktree");
		let base_only = DiffOptions { base: Some("HEAD^".into()), ..DiffOptions::default() };
		assert_eq!(
			repo.diff_text(&base_only).expect("base diff"),
			git(dir.path(), &["diff", "--no-ext-diff", "HEAD^"])
		);
	}

	#[test]
	fn hunk_function_context_matches_git() {
		// One hunk per section: git names each with the last earlier line that
		// starts with a letter, `_` or `$`, cut to 80 bytes with trailing
		// whitespace trimmed. `#`, `{`, `//`, `}` and indented lines never
		// qualify, and a hunk with no new candidate reuses the previous one.
		let dir = fixture();
		let long = format!("long_{}()", "x".repeat(90));
		let headers = [
			long.as_str(),
			"#include <stdio.h>",
			"{",
			"// comment",
			"$dollar \t",
			"_under",
			"}",
			"  indented",
		];
		let section = |index: usize, header: &str, changed: bool| {
			let mut text = format!("{header}\n");
			for row in 0..10 {
				let body = if changed && row == 5 {
					"edited"
				} else {
					"body"
				};
				writeln!(text, "    {body} {index} {row}").expect("write to String");
			}
			text
		};
		let render = |changed: bool| -> String {
			headers
				.iter()
				.enumerate()
				.map(|(index, header)| section(index, header, changed))
				.collect()
		};
		fs::write(dir.path().join("funcs.txt"), render(false)).expect("write");
		git(dir.path(), &["add", "funcs.txt"]);
		git(dir.path(), &["commit", "-qm", "funcs"]);
		fs::write(dir.path().join("funcs.txt"), render(true)).expect("modify");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let expected = git(dir.path(), &["diff", "--no-ext-diff"]);
		assert!(expected.contains(" @@ $dollar\n"), "{expected}");
		assert_eq!(repo.diff_text(&DiffOptions::default()).expect("diff"), expected);
	}

	#[test]
	fn binary_and_missing_newline_match_git() {
		let dir = fixture();
		fs::write(dir.path().join("binary.dat"), [0, 1, 2, 3, 4, 5]).expect("write binary");
		let mut state = 1_u32;
		let mut large = (0..8192)
			.map(|_| {
				state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
				(state >> 24) as u8
			})
			.collect::<Vec<_>>();
		fs::write(dir.path().join("large.dat"), &large).expect("write large binary");
		fs::write(dir.path().join("nonewline.txt"), "old").expect("write text");
		git(dir.path(), &["add", "."]);
		git(dir.path(), &["commit", "-qm", "binary base"]);
		fs::write(dir.path().join("binary.dat"), [0, 1, 9, 3, 4, 5]).expect("modify binary");
		large[4000..4010].fill(42);
		fs::write(dir.path().join("large.dat"), &large).expect("modify large binary");
		fs::write(dir.path().join("nonewline.txt"), "new").expect("modify text");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		assert_eq!(
			repo.diff_text(&DiffOptions::default()).expect("diff"),
			git(dir.path(), &["diff", "--no-ext-diff"])
		);
		let binary = DiffOptions { binary: true, ..DiffOptions::default() };
		assert_eq!(
			repo.diff_text(&binary).expect("binary diff"),
			git(dir.path(), &["diff", "--no-ext-diff", "--binary"])
		);
		let stats = repo.numstat(&DiffOptions::default()).expect("numstat");
		assert!(stats.iter().any(|entry| entry.path == "binary.dat"
			&& entry.added.is_none()
			&& entry.removed.is_none()));
		fs::write(dir.path().join("new-binary.dat"), [0, 7, 8, 9]).expect("add binary");
		git(dir.path(), &["add", "new-binary.dat"]);
		git(dir.path(), &["rm", "-fq", "binary.dat"]);
		let cached_binary = DiffOptions { cached: true, binary: true, ..DiffOptions::default() };
		assert_eq!(
			repo.diff_text(&cached_binary).expect("cached binary diff"),
			git(dir.path(), &["diff", "--no-ext-diff", "--cached", "--binary"])
		);
	}

	// Regression: an isolated-task baseline once rendered the whole
	// index-vs-HEAD patch before anyone looked at its size; on a 15-way jj
	// conflict exported to git that was ~1.7M blobs and grew the process to
	// 141 GB. A cap one byte under the patch must surface as
	// `OutputTooLarge`; a cap equal to it must return the same bytes as an
	// uncapped render.
	#[test]
	fn max_bytes_rejects_oversized_patch_and_passes_one_within_cap() {
		let dir = fixture();
		fs::write(dir.path().join("file.txt"), "one\nchanged\nthree\n").expect("write");
		fs::remove_file(dir.path().join("delete.txt")).expect("delete");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let full = repo.diff_text(&DiffOptions::default()).expect("diff");

		let roomy = DiffOptions { max_bytes: Some(full.len()), ..DiffOptions::default() };
		assert_eq!(repo.diff_text(&roomy).expect("diff within cap"), full);

		let tight = DiffOptions { max_bytes: Some(full.len() - 1), ..DiffOptions::default() };
		let err = repo.diff_text(&tight).unwrap_err();
		assert_eq!(err.kind(), "OutputTooLarge");
		assert!(
			matches!(err, Error::OutputTooLarge { operation: "diffText", limit } if limit == full.len() - 1),
			"{err:?}"
		);
	}

	// `max_bytes` caps rendered patch output only, while `max_input_bytes`
	// guards memory before reading blobs (failing when `skip_large_files` is
	// false, or skipping oversized files while continuing when true).
	#[test]
	fn max_input_bytes_guards_inputs_while_max_bytes_caps_output() {
		let dir = fixture();
		let body = "0123456789abcdef\n".repeat(256);
		fs::write(dir.path().join("big.txt"), &body).expect("write big");
		fs::write(dir.path().join("small.txt"), "one\n").expect("write small");
		git(dir.path(), &["add", "big.txt", "small.txt"]);
		git(dir.path(), &["commit", "-qm", "big"]);
		fs::write(dir.path().join("big.txt"), format!("{body}tail\n")).expect("modify big");
		fs::write(dir.path().join("small.txt"), "one\ntwo\n").expect("modify small");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let rendered = repo.diff_text(&DiffOptions::default()).expect("diff");
		assert!(rendered.len() < 1024, "one-line changes render small: {}", rendered.len());

		// (a) max_bytes alone succeeds on a >4 KiB file with a 1-line edit.
		let output_capped = DiffOptions { max_bytes: Some(1024), ..DiffOptions::default() };
		assert_eq!(
			repo
				.diff_text(&output_capped)
				.expect("max_bytes alone succeeds"),
			rendered
		);

		// (b) max_input_bytes with skip_large_files: false returns
		// OutputTooLarge.
		let input_capped = DiffOptions {
			max_input_bytes: Some(1024),
			skip_large_files: false,
			..DiffOptions::default()
		};
		let err = repo.diff_text(&input_capped).unwrap_err();
		assert!(
			matches!(err, Error::OutputTooLarge { operation: "diffText", limit: 1024 }),
			"{err:?}"
		);

		// (c) max_input_bytes with skip_large_files: true skips big.txt while
		// rendering small.txt.
		let skip_oversized = DiffOptions {
			max_input_bytes: Some(1024),
			skip_large_files: true,
			..DiffOptions::default()
		};
		let skipped = repo
			.diff_text(&skip_oversized)
			.expect("skip oversized file");
		assert!(
			skipped.contains("File big.txt exceeds input diff limit (1024 B); skipped"),
			"{skipped}"
		);
		assert!(skipped.contains("+two"), "{skipped}");
		assert!(!skipped.contains("+tail"), "{skipped}");
		// Numstat marks the skipped file as skipped, not as binary, and the
		// patch-text cap does not apply to it.
		let stats_options = DiffOptions { max_bytes: Some(1), ..skip_oversized };
		assert_eq!(repo.numstat(&stats_options).expect("numstat"), vec![
			NumstatEntry {
				path:     "big.txt".to_owned(),
				old_path: None,
				added:    None,
				removed:  None,
				skipped:  true,
			},
			NumstatEntry {
				path:     "small.txt".to_owned(),
				old_path: None,
				added:    Some(1),
				removed:  Some(0),
				skipped:  false,
			},
		]);
	}

	#[test]
	fn max_input_bytes_bounds_combined_rendered_output_plus_next_file_inputs() {
		let dir = fixture();
		let first_body = "aaaa\n".repeat(40);
		let second_body = "bbbb\n".repeat(40);
		fs::write(dir.path().join("a.txt"), &first_body).expect("write a");
		fs::write(dir.path().join("b.txt"), &second_body).expect("write b");
		git(dir.path(), &["add", "a.txt", "b.txt"]);
		git(dir.path(), &["commit", "-qm", "two files"]);
		// Modify a.txt enough that its rendered patch is ~250 bytes, and
		// b.txt with a 1-line edit whose two input blobs total ~405 bytes.
		fs::write(dir.path().join("a.txt"), "cccc\n".repeat(40)).expect("modify a");
		fs::write(dir.path().join("b.txt"), format!("{second_body}tail\n")).expect("modify b");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let a_patch = repo
			.diff_text(&DiffOptions { files: vec!["a.txt".to_owned()], ..DiffOptions::default() })
			.expect("a patch");
		let b_inputs = second_body.len() * 2 + "tail\n".len();
		// Budget exceeds each side individually, but is smaller than a_patch +
		// b_inputs.
		let budget = a_patch.len().max(b_inputs) + 32;
		assert!(budget < a_patch.len() + b_inputs);
		let err = repo
			.diff_text(&DiffOptions {
				max_bytes: Some(budget),
				max_input_bytes: Some(budget),
				skip_large_files: false,
				..DiffOptions::default()
			})
			.unwrap_err();
		assert!(
			matches!(err, Error::OutputTooLarge { operation: "diffText", limit } if limit == budget),
			"{err:?}"
		);
	}

	// Regression for the P1 gap: the byte cap used to be checked only after a
	// whole change was built, so one oversized hunk could still allocate far
	// past the budget before `render_changes` ever looked. The hunk writer
	// must stop mid-hunk once its own growth crosses what remains of the cap.
	#[test]
	fn hunk_writer_stops_within_budget_instead_of_finishing_the_hunk() {
		use gix::diff::blob::unified_diff::{ConsumeHunk, DiffLineKind, HunkHeader};

		let mut out = String::new();
		let lines: Vec<(DiffLineKind, &[u8])> = (0..10_000)
			.map(|_| (DiffLineKind::Add, b"x\n".as_slice()))
			.collect();
		let full_len: usize = lines.iter().map(|(_, content)| content.len()).sum();
		let budget = Some(RenderBudget { limit: 100, already: 0 });
		let mut sink = GitHunks::new(&mut out, b"", budget);
		let header = HunkHeader {
			before_hunk_start: 1,
			before_hunk_len:   0,
			after_hunk_start:  1,
			after_hunk_len:    10_000,
		};
		let err = sink.consume_hunk(header, &lines).unwrap_err();
		assert!(
			err.get_ref()
				.is_some_and(|inner| inner.downcast_ref::<BudgetExceeded>().is_some()),
			"{err:?}"
		);
		assert!(
			out.len() < full_len / 10,
			"hunk writer kept writing past the budget: wrote {} of a possible {full_len} bytes",
			out.len()
		);
	}

	// Regression: a single line with no embedded newline (a real shape — a
	// file with pathological non-NUL, non-UTF8 content and no line breaks)
	// used to be converted with `String::from_utf8_lossy` and appended
	// wholesale before the per-line budget check ran. `from_utf8_lossy`
	// replaces each maximal invalid subsequence with one 3-byte U+FFFD, so a
	// run of invalid bytes can expand up to 3x; the check must happen before
	// the (potentially huge) lossy conversion, not after.
	#[test]
	fn hunk_writer_bounds_a_single_line_of_invalid_utf8_before_converting_it() {
		use gix::diff::blob::unified_diff::{ConsumeHunk, DiffLineKind, HunkHeader};

		let mut out = String::new();
		// Every byte is its own maximal invalid subsequence (0x80 is a bare
		// continuation byte, invalid as a sequence start), so lossy
		// conversion expands this 3x: 1,000,000 bytes -> 3,000,000 bytes.
		let invalid_line = vec![0x80_u8; 1_000_000];
		let lines: Vec<(DiffLineKind, &[u8])> = vec![(DiffLineKind::Add, invalid_line.as_slice())];
		let budget = Some(RenderBudget { limit: 100, already: 0 });
		let mut sink = GitHunks::new(&mut out, b"", budget);
		let header = HunkHeader {
			before_hunk_start: 1,
			before_hunk_len:   0,
			after_hunk_start:  1,
			after_hunk_len:    1,
		};
		let err = sink.consume_hunk(header, &lines).unwrap_err();
		assert!(
			err.get_ref()
				.is_some_and(|inner| inner.downcast_ref::<BudgetExceeded>().is_some()),
			"{err:?}"
		);
		assert!(
			out.len() < invalid_line.len() / 10,
			"hunk writer converted the oversized invalid-UTF8 line before checking the budget: wrote \
			 {} bytes for a {}-byte input",
			out.len(),
			invalid_line.len()
		);
	}

	// The function-context line is lossy-converted onto the header, so a tight
	// `max_bytes` must refuse it before converting. git's 80-byte funcname cap
	// bounds the conversion itself; the line still needs a qualifying (ASCII
	// letter) first byte to be picked at all.
	#[test]
	fn hunk_writer_bounds_the_function_context_line_before_converting_it() {
		use gix::diff::blob::unified_diff::{ConsumeHunk, DiffLineKind, HunkHeader};

		let mut old_data = vec![b'A'];
		old_data.extend(std::iter::repeat_n(0x80_u8, 1_000_000));
		old_data.extend_from_slice(b"\nunchanged\n");
		let lines: Vec<(DiffLineKind, &[u8])> = vec![(DiffLineKind::Add, b"x\n".as_slice())];
		// `before_hunk_start: 2` makes the function context the first line of
		// `old_data`: `A` followed by 79 invalid bytes after the cap, 240 bytes
		// once each becomes U+FFFD.
		let header = HunkHeader {
			before_hunk_start: 2,
			before_hunk_len:   0,
			after_hunk_start:  1,
			after_hunk_len:    1,
		};

		let mut out = String::new();
		let mut sink =
			GitHunks::new(&mut out, &old_data, Some(RenderBudget { limit: 100, already: 0 }));
		let err = sink.consume_hunk(header, &lines).unwrap_err();
		assert!(
			err.get_ref()
				.is_some_and(|inner| inner.downcast_ref::<BudgetExceeded>().is_some()),
			"{err:?}"
		);
		assert!(out.len() <= 100, "wrote {} bytes past a 100-byte budget: {out:?}", out.len());

		let mut out = String::new();
		let mut sink =
			GitHunks::new(&mut out, &old_data, Some(RenderBudget { limit: 1_000, already: 0 }));
		sink
			.consume_hunk(header, &lines)
			.expect("capped context fits");
		assert_eq!(out, format!("@@ -1,0 +1 @@ A{}\n+x\n", "\u{FFFD}".repeat(79)));
	}

	// Regression for the P1 gap: base85-encoding a binary body can expand well
	// past a tiny remaining budget even though the input itself fit under it;
	// the block writer must stop once its own growth crosses the cap rather
	// than encoding the whole payload first.
	#[test]
	fn binary_block_writer_stops_within_budget_instead_of_finishing_the_block() {
		let mut out = String::new();
		let compressed = vec![0xab_u8; 100_000];
		let budget = Some(RenderBudget { limit: 200, already: 0 });
		let err = append_binary_block(&mut out, "literal", compressed.len(), &compressed, budget)
			.unwrap_err();
		assert!(
			matches!(err, Error::OutputTooLarge { operation: "diffText", limit: 200 }),
			"{err:?}"
		);
		assert!(
			out.len() < compressed.len() / 10,
			"binary writer kept encoding past the budget: wrote {} of a possible {} bytes",
			out.len(),
			compressed.len()
		);
	}

	#[cfg(unix)]
	#[test]
	fn no_index_text_binary_executable_and_symlink_match_git() {
		use std::os::unix::fs::{PermissionsExt, symlink};

		let dir = fixture();
		fs::write(dir.path().join("untracked.txt"), "untracked\n").expect("write text");
		fs::write(dir.path().join("untracked.dat"), [0, 1, 2, 3, 4]).expect("write binary");
		fs::write(dir.path().join("executable"), "#!/bin/sh\nexit 0\n").expect("write executable");
		let mut permissions = fs::metadata(dir.path().join("executable"))
			.expect("metadata")
			.permissions();
		permissions.set_mode(0o755);
		fs::set_permissions(dir.path().join("executable"), permissions).expect("chmod");
		symlink("untracked.txt", dir.path().join("link")).expect("symlink");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		for path in ["untracked.txt", "untracked.dat", "executable", "link"] {
			assert_eq!(
				repo
					.diff_no_index(Path::new("/dev/null"), Path::new(path), true)
					.expect("no-index diff"),
				git_diff(dir.path(), &[
					"diff",
					"--no-ext-diff",
					"--no-index",
					"--binary",
					"/dev/null",
					path
				])
			);
		}
	}

	#[test]
	fn binary_patch_carries_non_utf8_text_byte_exact() {
		let dir = fixture();
		let latin1: &[u8] = b"caf\xe9\nna\xefve\n";
		fs::write(dir.path().join("file.txt"), latin1).expect("write tracked");
		fs::write(dir.path().join("new.txt"), latin1).expect("write untracked");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		let tracked = repo
			.diff_text(&DiffOptions {
				files: vec!["file.txt".to_owned()],
				binary: true,
				..DiffOptions::default()
			})
			.expect("diff");
		let untracked = repo
			.diff_no_index(Path::new("/dev/null"), Path::new("new.txt"), true)
			.expect("no-index diff");
		assert!(tracked.contains("GIT binary patch\n"), "{tracked}");
		assert!(untracked.contains("GIT binary patch\n"), "{untracked}");
		repo
			.apply_patch(&format!("{tracked}{untracked}"), &ApplyOptions {
				cached: true,
				..ApplyOptions::default()
			})
			.expect("apply");
		let blob = git(dir.path(), &["hash-object", "file.txt"]);
		assert_eq!(git(dir.path(), &["rev-parse", ":file.txt"]), blob);
		assert_eq!(git(dir.path(), &["rev-parse", ":new.txt"]), blob);
	}

	#[cfg(unix)]
	#[test]
	fn mode_change_and_crlf_match_git() {
		use std::os::unix::fs::PermissionsExt;

		let dir = fixture();
		fs::write(dir.path().join("crlf.txt"), b"one\r\ntwo\r\n").expect("write CRLF");
		git(dir.path(), &["add", "."]);
		git(dir.path(), &["commit", "-qm", "crlf"]);
		fs::write(dir.path().join("crlf.txt"), b"one\r\nchanged\r\n").expect("modify CRLF");
		let path = dir.path().join("file.txt");
		let mut permissions = fs::metadata(&path).expect("metadata").permissions();
		permissions.set_mode(0o755);
		fs::set_permissions(path, permissions).expect("chmod");
		let repo = GitRepo::discover(dir.path())
			.expect("discover")
			.expect("repository");
		assert_eq!(
			repo.diff_text(&DiffOptions::default()).expect("diff"),
			git(dir.path(), &["diff", "--no-ext-diff"])
		);
	}

	#[test]
	fn parse_numstat_z_handles_text_binary_renames_tabs_and_malformed_renames() {
		let input = concat!(
			"10\t2\tsrc/main.rs\0",
			"-\t-\tassets/logo.png\0",
			"5\t3\t\0old/name.rs\0new/name.rs\0",
			"4\t1\t\0malformed/old.rs\0\0",
			"1\t0\tdir/with\ttab.txt\0",
			"7\t7\t\0truncated/old.rs\0",
		);
		assert_eq!(parse_numstat_z(input), vec![
			NumstatEntry {
				path:     "src/main.rs".to_owned(),
				old_path: None,
				added:    Some(10),
				removed:  Some(2),
				skipped:  false,
			},
			NumstatEntry {
				path:     "assets/logo.png".to_owned(),
				old_path: None,
				added:    None,
				removed:  None,
				skipped:  false,
			},
			NumstatEntry {
				path:     "new/name.rs".to_owned(),
				old_path: Some("old/name.rs".to_owned()),
				added:    Some(5),
				removed:  Some(3),
				skipped:  false,
			},
			NumstatEntry {
				path:     "dir/with\ttab.txt".to_owned(),
				old_path: None,
				added:    Some(1),
				removed:  Some(0),
				skipped:  false,
			},
		]);
	}
}

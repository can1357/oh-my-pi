//! Jujutsu backend: jj-lib-powered workspace operations. No subprocess at all.
//!
//! Workspace discovery is a pure filesystem walk (`.jj/repo` presence,
//! including the file indirection non-default workspaces use), cheap enough
//! for synchronous render paths. jj-lib loading happens lazily inside
//! operations.

mod ops;

use std::path::{Path, PathBuf};

use crate::error::{Error, Result};

/// An opened Jujutsu workspace.
#[derive(Debug)]
pub struct JjWorkspace {
	root:     PathBuf,
	repo_dir: PathBuf,
}

impl JjWorkspace {
	/// Discover the workspace containing `dir` by walking toward the root.
	/// Returns `Ok(None)` when `dir` is not inside a Jujutsu workspace. An
	/// inaccessible workspace boundary is an error, so combined discovery cannot
	/// fall back to an enclosing Git repository.
	pub fn discover(dir: &Path) -> Result<Option<Self>> {
		Self::discover_with(dir, |path| std::fs::metadata(path), |path| std::fs::read_to_string(path))
	}

	pub(crate) fn discover_with(
		dir: &Path,
		metadata: impl Fn(&Path) -> std::io::Result<std::fs::Metadata>,
		read_to_string: impl Fn(&Path) -> std::io::Result<String>,
	) -> Result<Option<Self>> {
		let start = std::path::absolute(dir)?;
		let mut current = start.as_path();
		loop {
			match resolve_repo_dir_with(current, &metadata, &read_to_string) {
				Ok(Some(repo_dir)) => return Ok(Some(Self { root: current.to_owned(), repo_dir })),
				Ok(None) => {},
				Err(source) => {
					return Err(Error::InaccessibleWorkspace { path: current.to_owned(), source });
				},
			}
			match current.parent() {
				Some(parent) => current = parent,
				None => return Ok(None),
			}
		}
	}

	/// Like [`JjWorkspace::discover`], but errors with [`Error::NotARepository`]
	/// when `dir` is outside any workspace.
	pub fn require(dir: &Path) -> Result<Self> {
		Self::discover(dir)?.ok_or_else(|| Error::NotARepository { path: dir.to_owned() })
	}

	/// Workspace root: the directory containing `.jj`.
	pub fn root(&self) -> &Path {
		&self.root
	}

	/// Default workspace root shared by every workspace in this repository.
	pub fn primary_root(&self) -> PathBuf {
		self
			.repo_dir
			.parent()
			.and_then(Path::parent)
			.map_or_else(|| self.root.clone(), Path::to_owned)
	}

	/// Shared repo directory backing this workspace, resolved through the
	/// `.jj/repo` file indirection used by non-default workspaces.
	pub fn repo_dir(&self) -> &Path {
		&self.repo_dir
	}

	/// Path of the shared workspace store directory.
	pub fn store_dir(&self) -> PathBuf {
		self.repo_dir.join("store")
	}

	/// Directory whose entries change whenever the repository operation head
	/// moves.
	pub fn watch_target(&self) -> PathBuf {
		self.repo_dir.join("op_heads").join("heads")
	}
}

/// Resolve the `.jj/repo` directory for `root`, or `None` when `root` is not
/// a workspace. jj marks a workspace via `.jj/repo`: a directory in the
/// default workspace, or a FILE (created by `jj workspace add`) whose contents
/// are a path — relative to `.jj` — to the default workspace's repo dir.
fn resolve_repo_dir_with(
	root: &Path,
	metadata: &impl Fn(&Path) -> std::io::Result<std::fs::Metadata>,
	read_to_string: &impl Fn(&Path) -> std::io::Result<String>,
) -> std::io::Result<Option<PathBuf>> {
	let jj_dir = root.join(".jj");
	let repo_path = jj_dir.join("repo");
	// Missing or invalid markers are skipped. Permission failures instead make
	// the boundary indeterminate, so discovery must not adopt an enclosing repo.
	let meta = match metadata(&repo_path) {
		Ok(meta) => meta,
		Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Err(err),
		Err(_) => return Ok(None),
	};
	if meta.is_dir() {
		return Ok(Some(repo_path));
	}
	if !meta.is_file() {
		return Ok(None);
	}
	let target = match read_to_string(&repo_path) {
		Ok(target) => target,
		Err(err) if err.kind() == std::io::ErrorKind::PermissionDenied => return Err(err),
		Err(_) => return Ok(None),
	};
	let target = target.trim();
	if target.is_empty() {
		return Ok(None);
	}
	Ok(Some(crate::git::normalize_path(&jj_dir.join(target))))
}

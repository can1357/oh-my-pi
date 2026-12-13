//! Read-only [`omp_vfs::FileSystem`] backed by an in-process git tree at a
//! resolved commit. Shared across `grep`, `glob`, and `ast_grep`.

use std::{
	ffi::OsString,
	io::{self, SeekFrom},
	path::{Path, PathBuf},
	sync::{Arc, Mutex, OnceLock},
};

use async_trait::async_trait;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use omp_vcs::{
	git::{GitRepo, GitTreeSnapshot, MAX_SYMLINK_TARGET_BYTES, TreeSnapshotEntry},
	types::TreeNodeKind,
};
use omp_vfs::{
	CanonicalizeOptions, DirEntry, File, FileHandle, FileKind, FileSystem, FileType, Metadata,
	MissingHandling, OpenOptions, Permissions, ReadDir, ResolveMode, normalize_lexically,
	permission_denied,
};
use xxhash_rust::xxh64::xxh64;

/// Git repository root and revision target passed by search tools when `rev`
/// is set.
#[napi(object)]
#[derive(Clone, Debug)]
pub struct GitTreeTarget {
	pub repo_root: String,
	pub rev:       String,
}

/// Read-only [`FileSystem`] serving files and directories straight from a git
/// commit's tree via `omp_vcs`.
#[derive(Debug)]
pub struct GitTreeFileSystem {
	repo:                Arc<GitRepo>,
	repo_root:           PathBuf,
	canonical_repo_root: Option<PathBuf>,
	commit_sha:          String,
	repo_dev:            u64,
	snapshot:            OnceLock<GitTreeSnapshot>,
}

impl GitTreeFileSystem {
	pub fn new(repo: Arc<GitRepo>, repo_root: PathBuf, commit_sha: String) -> Self {
		let normalized_root = normalize_lexically(&repo_root);
		let canonical_repo_root = std::fs::canonicalize(&normalized_root).ok();
		let repo_dev = compute_repo_dev(&normalized_root, &commit_sha);
		Self {
			repo,
			repo_root: normalized_root,
			canonical_repo_root,
			commit_sha,
			repo_dev,
			snapshot: OnceLock::new(),
		}
	}

	fn snapshot(&self) -> io::Result<&GitTreeSnapshot> {
		if let Some(snapshot) = self.snapshot.get() {
			return Ok(snapshot);
		}
		let opened =
			GitTreeSnapshot::open(Arc::clone(&self.repo), &self.commit_sha).map_err(map_vcs_err)?;
		Ok(self.snapshot.get_or_init(|| opened))
	}

	fn abs_from_rel(&self, rel: &str) -> PathBuf {
		if rel.is_empty() {
			return self.repo_root.clone();
		}
		let mut out = self.repo_root.clone();
		for seg in rel.split('/').filter(|seg| !seg.is_empty()) {
			out.push(seg);
		}
		out
	}

	fn metadata_for_entry(&self, entry: &TreeSnapshotEntry, snapshot: &GitTreeSnapshot) -> Metadata {
		let (file_type, mode) = match entry.kind {
			TreeNodeKind::Tree => (FileType::from_kind(FileKind::Dir), 0o555),
			TreeNodeKind::Blob => (FileType::from_kind(FileKind::File), 0o444),
			TreeNodeKind::Symlink => (FileType::from_kind(FileKind::Symlink), 0o777),
			TreeNodeKind::Submodule => (FileType::from_kind(FileKind::Unknown), 0o555),
		};
		let mut meta = Metadata::new(file_type, entry.size, Permissions::from_mode(mode))
			.with_id(self.repo_dev, entry_ino(entry.path.as_bytes()));
		if let Some(mtime) = snapshot.commit_time() {
			meta = meta.with_modified(mtime);
		}
		meta
	}

	fn virtual_git_metadata(&self, snapshot: &GitTreeSnapshot) -> Metadata {
		let mut meta =
			Metadata::new(FileType::from_kind(FileKind::Dir), 0, Permissions::from_mode(0o555))
				.with_id(self.repo_dev, entry_ino(b"\0virtual\0.git"));
		if let Some(mtime) = snapshot.commit_time() {
			meta = meta.with_modified(mtime);
		}
		meta
	}

	fn rel_path(&self, path: &Path) -> io::Result<String> {
		let abs = if path.is_absolute() {
			normalize_lexically(path)
		} else {
			normalize_lexically(&self.repo_root.join(path))
		};
		let rel_buf = if let Ok(stripped) = abs.strip_prefix(&self.repo_root) {
			stripped.to_path_buf()
		} else if let Some(stripped) = self
			.canonical_repo_root
			.as_deref()
			.and_then(|canonical| abs.strip_prefix(canonical).ok())
		{
			stripped.to_path_buf()
		} else if let Some(canonical_root) = self.canonical_repo_root.as_deref() {
			// Reconcile symlink-aliased root paths (e.g. macOS /var ->
			// /private/var) by walking existing strict ancestors of `abs` without
			// canonicalizing the leaf.
			let mut tail = Vec::new();
			if let Some(name) = abs.file_name() {
				tail.push(name.to_os_string());
			}
			let mut cur = abs.parent();
			let mut matched: Option<PathBuf> = None;
			while let Some(ancestor) = cur {
				if let Ok(real_ancestor) = std::fs::canonicalize(ancestor) {
					if let Ok(sub_rel) = real_ancestor.strip_prefix(canonical_root) {
						let mut full = sub_rel.to_path_buf();
						for seg in tail.iter().rev() {
							full.push(seg);
						}
						matched = Some(full);
						break;
					}
					if tail.len() == 1 && real_ancestor.join(&tail[0]) == canonical_root {
						matched = Some(PathBuf::new());
						break;
					}
				}
				if let Some(name) = ancestor.file_name() {
					tail.push(name.to_os_string());
				}
				cur = ancestor.parent();
			}
			matched.ok_or_else(|| {
				io::Error::new(
					io::ErrorKind::NotFound,
					format!(
						"path '{}' is outside git repository '{}'",
						path.display(),
						self.repo_root.display()
					),
				)
			})?
		} else {
			return Err(io::Error::new(
				io::ErrorKind::NotFound,
				format!(
					"path '{}' is outside git repository '{}'",
					path.display(),
					self.repo_root.display()
				),
			));
		};
		let mut parts = Vec::new();
		for component in rel_buf.components() {
			match component {
				std::path::Component::CurDir => {},
				std::path::Component::Normal(seg) => parts.push(seg.to_string_lossy().into_owned()),
				_ => {
					return Err(io::Error::new(
						io::ErrorKind::NotFound,
						format!("invalid git tree path '{}'", path.display()),
					));
				},
			}
		}
		Ok(parts.join("/"))
	}

	fn resolve_path_sync(&self, rel: &str, follow_final: bool) -> io::Result<TreeSnapshotEntry> {
		self
			.snapshot()?
			.resolve_path(rel, follow_final)
			.map_err(map_vcs_err)?
			.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("not found: {rel}")))
	}
}

fn compute_repo_dev(repo_root: &Path, commit_sha: &str) -> u64 {
	let mut key = Vec::new();
	key.extend_from_slice(repo_root.as_os_str().as_encoded_bytes());
	key.push(0);
	key.extend_from_slice(commit_sha.as_bytes());
	xxh64(&key, 0x517c_c1b7_2722_0a95)
}

fn entry_ino(resolved_rel: &[u8]) -> u64 {
	xxh64(resolved_rel, 0x9e37_79b9_7f4a_7c15)
}

fn ends_with_separator(path: &Path) -> bool {
	path
		.as_os_str()
		.as_encoded_bytes()
		.last()
		.is_some_and(|&b| b == b'/' || (cfg!(windows) && b == b'\\'))
}

fn map_vcs_err(err: omp_vcs::Error) -> io::Error {
	match err {
		omp_vcs::Error::ObjectNotFound { .. }
		| omp_vcs::Error::RefNotFound { .. }
		| omp_vcs::Error::NotARepository { .. } => {
			io::Error::new(io::ErrorKind::NotFound, err.to_string())
		},
		omp_vcs::Error::Io(source) => source,
		other => io::Error::other(other.to_string()),
	}
}

#[derive(Debug)]
struct GitBlobFileHandle {
	data:   Vec<u8>,
	meta:   Metadata,
	cursor: Mutex<usize>,
}

impl GitBlobFileHandle {
	const fn new(data: Vec<u8>, meta: Metadata) -> Self {
		Self { data, meta, cursor: Mutex::new(0) }
	}
}

#[async_trait]
impl FileHandle for GitBlobFileHandle {
	async fn read(&self, buf: &mut [u8]) -> io::Result<usize> {
		let mut pos = self
			.cursor
			.lock()
			.map_err(|_| io::Error::other("blob cursor lock poisoned"))?;
		if *pos >= self.data.len() {
			return Ok(0);
		}
		let available = &self.data[*pos..];
		let n = available.len().min(buf.len());
		buf[..n].copy_from_slice(&available[..n]);
		*pos += n;
		Ok(n)
	}

	async fn write(&self, _buf: &[u8]) -> io::Result<usize> {
		Err(permission_denied())
	}

	async fn seek(&self, pos: SeekFrom) -> io::Result<u64> {
		let mut cursor = self
			.cursor
			.lock()
			.map_err(|_| io::Error::other("blob cursor lock poisoned"))?;
		let len = self.data.len() as i64;
		let next = match pos {
			SeekFrom::Start(offset) => i64::try_from(offset).unwrap_or(i64::MAX),
			SeekFrom::Current(delta) => (*cursor as i64).saturating_add(delta),
			SeekFrom::End(delta) => len.saturating_add(delta),
		};
		if next < 0 {
			return Err(io::Error::new(
				io::ErrorKind::InvalidInput,
				"invalid seek to a negative position",
			));
		}
		*cursor = (next as usize).min(self.data.len());
		Ok(*cursor as u64)
	}

	async fn metadata(&self) -> io::Result<Metadata> {
		Ok(self.meta.clone())
	}
}

const MAX_BLOB_READ_BYTES: u64 = 32 * 1024 * 1024;

#[async_trait]
impl FileSystem for GitTreeFileSystem {
	async fn open(&self, path: &Path, options: &OpenOptions) -> io::Result<File> {
		if options.is_writable()
			|| options.is_create()
			|| options.is_create_new()
			|| options.is_truncate()
		{
			return Err(permission_denied());
		}
		let rel = self.rel_path(path)?;
		let entry = self.resolve_path_sync(&rel, true)?;
		if entry.kind != TreeNodeKind::Blob {
			return Err(omp_vfs::invalid_argument());
		}
		if entry.size > MAX_BLOB_READ_BYTES {
			return Err(io::Error::new(
				io::ErrorKind::FileTooLarge,
				format!(
					"Blob '{}' ({} bytes) exceeds {} byte search read limit",
					entry.path, entry.size, MAX_BLOB_READ_BYTES
				),
			));
		}
		let snapshot = self.snapshot()?;
		let meta = self.metadata_for_entry(&entry, snapshot);
		let res = snapshot
			.read_blob(entry.oid, Some(MAX_BLOB_READ_BYTES as usize))
			.map_err(map_vcs_err)?;
		Ok(File::from_handle(GitBlobFileHandle::new(res.bytes, meta)))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		let rel = self.rel_path(path)?;
		let snapshot = self.snapshot()?;
		match self.resolve_path_sync(&rel, true) {
			Ok(entry) => Ok(self.metadata_for_entry(&entry, snapshot)),
			Err(err) if err.kind() == io::ErrorKind::NotFound && rel == ".git" => {
				Ok(self.virtual_git_metadata(snapshot))
			},
			Err(err) => Err(err),
		}
	}

	async fn symlink_metadata(&self, path: &Path) -> io::Result<Metadata> {
		let rel = self.rel_path(path)?;
		let snapshot = self.snapshot()?;
		match self.resolve_path_sync(&rel, false) {
			Ok(entry) => Ok(self.metadata_for_entry(&entry, snapshot)),
			Err(err) if err.kind() == io::ErrorKind::NotFound && rel == ".git" => {
				Ok(self.virtual_git_metadata(snapshot))
			},
			Err(err) => Err(err),
		}
	}

	async fn canonicalize(&self, path: &Path, options: &CanonicalizeOptions) -> io::Result<PathBuf> {
		let rel = self.rel_path(path)?;
		let must_be_dir = ends_with_separator(path);
		if options.resolve == ResolveMode::None {
			if options.missing != MissingHandling::Missing {
				let entry = self.resolve_path_sync(&rel, false)?;
				if must_be_dir && entry.kind != TreeNodeKind::Tree {
					return Err(omp_vfs::not_a_directory());
				}
			}
			return Ok(self.abs_from_rel(&rel));
		}
		match self.resolve_path_sync(&rel, true) {
			Ok(entry) => {
				if must_be_dir
					&& options.missing != MissingHandling::Missing
					&& entry.kind != TreeNodeKind::Tree
				{
					return Err(omp_vfs::not_a_directory());
				}
				Ok(self.abs_from_rel(&entry.path))
			},
			Err(err)
				if err.kind() == io::ErrorKind::NotFound
					&& options.missing == MissingHandling::Missing =>
			{
				Ok(self.abs_from_rel(&rel))
			},
			Err(err)
				if err.kind() == io::ErrorKind::NotFound
					&& options.missing == MissingHandling::Normal =>
			{
				if must_be_dir {
					return Err(err);
				}
				let (parent_rel, leaf) = rel.rsplit_once('/').unwrap_or(("", &rel));
				if leaf.is_empty() {
					return Err(err);
				}
				let parent = self.resolve_path_sync(parent_rel, true)?;
				if parent.kind != TreeNodeKind::Tree {
					return Err(omp_vfs::not_a_directory());
				}
				Ok(self.abs_from_rel(&parent.path).join(leaf))
			},
			Err(err) => Err(err),
		}
	}

	async fn read_link(&self, path: &Path) -> io::Result<PathBuf> {
		let rel = self.rel_path(path)?;
		let entry = self.resolve_path_sync(&rel, false)?;
		if entry.kind != TreeNodeKind::Symlink {
			return Err(omp_vfs::invalid_argument());
		}
		if entry.size > MAX_SYMLINK_TARGET_BYTES {
			return Err(io::Error::new(
				io::ErrorKind::InvalidInput,
				format!(
					"symlink '{}' ({} bytes) exceeds {} byte target limit",
					entry.path, entry.size, MAX_SYMLINK_TARGET_BYTES
				),
			));
		}
		let res = self
			.snapshot()?
			.read_blob(entry.oid, Some(MAX_SYMLINK_TARGET_BYTES as usize))
			.map_err(map_vcs_err)?;
		Ok(PathBuf::from(String::from_utf8_lossy(&res.bytes).into_owned()))
	}

	async fn read_dir(&self, path: &Path) -> io::Result<ReadDir> {
		let rel = self.rel_path(path)?;
		let entry = self.resolve_path_sync(&rel, true)?;
		if entry.kind != TreeNodeKind::Tree {
			return Err(omp_vfs::not_a_directory());
		}
		let entries = self.snapshot()?.read_dir(entry.oid).map_err(map_vcs_err)?;
		let base = path.to_path_buf();
		let dir_entries = entries.into_iter().map(move |item| {
			let child_path = base.join(&item.name);
			let file_type = match item.kind {
				TreeNodeKind::Tree => FileType::from_kind(FileKind::Dir),
				TreeNodeKind::Blob => FileType::from_kind(FileKind::File),
				TreeNodeKind::Symlink => FileType::from_kind(FileKind::Symlink),
				TreeNodeKind::Submodule => FileType::from_kind(FileKind::Unknown),
			};
			Ok(DirEntry::new(child_path, OsString::from(item.name), Some(file_type)))
		});
		Ok(ReadDir::from_entries(dir_entries))
	}

	async fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
		let rel = self.rel_path(path)?;
		let entry = self.resolve_path_sync(&rel, true)?;
		if entry.kind == TreeNodeKind::Tree {
			return Err(omp_vfs::is_a_directory());
		}
		if entry.kind != TreeNodeKind::Blob {
			return Err(io::Error::new(
				io::ErrorKind::NotFound,
				format!("not a readable blob: {rel}"),
			));
		}
		if entry.size > MAX_BLOB_READ_BYTES {
			return Err(io::Error::new(
				io::ErrorKind::FileTooLarge,
				format!(
					"blob {rel} is {} bytes, exceeding the {MAX_BLOB_READ_BYTES} byte read limit",
					entry.size
				),
			));
		}
		let res = self
			.snapshot()?
			.read_blob(entry.oid, Some(MAX_BLOB_READ_BYTES as usize))
			.map_err(map_vcs_err)?;
		Ok(res.bytes)
	}
}

fn is_full_hex_oid(rev: &str) -> bool {
	(rev.len() == 40 || rev.len() == 64) && rev.bytes().all(|b| b.is_ascii_hexdigit())
}

impl GitTreeFileSystem {
	/// Open a [`GitTreeFileSystem`] for the given repository root and revision.
	pub fn open(target: &GitTreeTarget) -> Result<Self> {
		let repo = GitRepo::require(Path::new(&target.repo_root))
			.map_err(|err| Error::from_reason(err.to_string()))?;
		let commit_sha = if is_full_hex_oid(&target.rev) {
			target.rev.to_ascii_lowercase()
		} else {
			repo
				.resolve_ref(&target.rev)
				.map_err(|err| Error::from_reason(err.to_string()))?
				.ok_or_else(|| Error::from_reason(format!("Git revision not found: {}", target.rev)))?
		};
		let repo = Arc::new(repo);
		let snapshot = GitTreeSnapshot::open(Arc::clone(&repo), &commit_sha)
			.map_err(|err| Error::from_reason(err.to_string()))?;
		let fs = Self::new(repo, PathBuf::from(&target.repo_root), commit_sha);
		let _ = fs.snapshot.set(snapshot);
		Ok(fs)
	}
}

#[cfg(test)]
mod tests {
	use std::{fs, process::Command};

	use super::*;
	use crate::shell::vfs::resolve_search_fs;

	fn git(cwd: &Path, args: &[&str]) {
		let out = Command::new("git")
			.current_dir(cwd)
			.args(args)
			.output()
			.unwrap();
		assert!(
			out.status.success(),
			"git {:?} failed: {}",
			args,
			String::from_utf8_lossy(&out.stderr)
		);
	}

	#[tokio::test]
	async fn git_tree_fs_reads_historical_branch_without_touching_worktree() {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		git(root, &["init", "-b", "main"]);
		git(root, &["config", "user.name", "Test"]);
		git(root, &["config", "user.email", "test@example.com"]);
		fs::write(root.join("README.md"), "main\n").unwrap();
		git(root, &["add", "."]);
		git(root, &["commit", "-m", "main"]);

		git(root, &["checkout", "-b", "feat"]);
		fs::create_dir_all(root.join("src")).unwrap();
		fs::write(root.join("src/feat.ts"), "export const x = 42;\n").unwrap();
		git(root, &["add", "."]);
		git(root, &["commit", "-m", "feat"]);
		git(root, &["checkout", "main"]);

		let vfs = resolve_search_fs(
			None,
			Some(GitTreeTarget {
				repo_root: root.to_string_lossy().into_owned(),
				rev:       "feat".to_owned(),
			}),
		)
		.unwrap();

		let meta = vfs.metadata(root.join("src/feat.ts")).await.unwrap();
		assert!(meta.is_file());
		assert_eq!(meta.len(), 21);

		let content = vfs.read(root.join("src/feat.ts")).await.unwrap();
		assert_eq!(content, b"export const x = 42;\n");

		let dir_entries = vfs
			.read_dir(root.join("src"))
			.await
			.unwrap()
			.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
			.collect::<Vec<_>>();
		assert_eq!(dir_entries, vec!["feat.ts"]);

		let write_err = vfs
			.open_with(root.join("src/feat.ts"), OpenOptions::new().write(true))
			.await
			.unwrap_err();
		assert_eq!(write_err.kind(), io::ErrorKind::PermissionDenied);

		let outside_err = vfs.metadata(Path::new("/etc/passwd")).await.unwrap_err();
		assert_eq!(outside_err.kind(), io::ErrorKind::NotFound);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn git_tree_fs_follows_committed_symlinks() {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		git(root, &["init", "-b", "main"]);
		git(root, &["config", "user.name", "Test"]);
		git(root, &["config", "user.email", "test@example.com"]);
		fs::write(root.join("README.md"), "main\n").unwrap();
		git(root, &["add", "."]);
		git(root, &["commit", "-m", "main"]);

		git(root, &["checkout", "-b", "feat"]);
		fs::create_dir_all(root.join("src")).unwrap();
		fs::write(root.join("src/feat.ts"), "export const x = 42;\n").unwrap();
		std::os::unix::fs::symlink("src", root.join("link_dir")).unwrap();
		std::os::unix::fs::symlink("src/feat.ts", root.join("link_file.ts")).unwrap();
		git(root, &["add", "."]);
		git(root, &["commit", "-m", "feat with symlinks"]);
		git(root, &["checkout", "main"]);

		let vfs = resolve_search_fs(
			None,
			Some(GitTreeTarget {
				repo_root: root.to_string_lossy().into_owned(),
				rev:       "feat".to_owned(),
			}),
		)
		.unwrap();

		let dir_meta = vfs.metadata(root.join("link_dir")).await.unwrap();
		assert!(dir_meta.is_dir());

		let file_meta = vfs.metadata(root.join("link_file.ts")).await.unwrap();
		assert!(file_meta.is_file());
		assert_eq!(file_meta.len(), 21);

		let sym_meta = vfs
			.symlink_metadata(root.join("link_file.ts"))
			.await
			.unwrap();
		assert!(sym_meta.is_symlink());
		assert_eq!(
			vfs.read_link(root.join("link_file.ts")).await.unwrap(),
			PathBuf::from("src/feat.ts")
		);

		assert_eq!(vfs.read(root.join("link_file.ts")).await.unwrap(), b"export const x = 42;\n");
		assert_eq!(vfs.read(root.join("link_dir/feat.ts")).await.unwrap(), b"export const x = 42;\n");

		let dir_entries = vfs
			.read_dir(root.join("link_dir"))
			.await
			.unwrap()
			.map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
			.collect::<Vec<_>>();
		assert_eq!(dir_entries, vec!["feat.ts"]);
	}

	#[tokio::test]
	async fn git_tree_fs_preserves_ancestor_gitignore_in_subdirectories() {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		git(root, &["init", "-b", "main"]);
		git(root, &["config", "user.name", "Test"]);
		git(root, &["config", "user.email", "test@example.com"]);
		fs::create_dir_all(root.join("src")).unwrap();
		fs::write(root.join("src/keep.ts"), "export const hit = 1;\n").unwrap();
		fs::write(root.join("src/skip.log"), "hit in ignored log\n").unwrap();
		git(root, &["add", "."]);
		git(root, &["commit", "-m", "initial"]);

		git(root, &["checkout", "-b", "feat"]);
		fs::write(root.join(".gitignore"), "*.log\n").unwrap();
		git(root, &["add", ".gitignore"]);
		git(root, &["commit", "-m", "ignore logs"]);
		git(root, &["checkout", "main"]);

		let vfs = resolve_search_fs(
			None,
			Some(GitTreeTarget {
				repo_root: root.to_string_lossy().into_owned(),
				rev:       "feat".to_owned(),
			}),
		)
		.unwrap();
		let engine = Arc::new(omp_xfs::grep::Engine::compile("hit", false, false).unwrap());
		let mut opts = omp_xfs::grep::GrepOptions::new(engine);
		opts.walk.gitignore = true;
		let sub_root = root.join("src");
		let xfs = omp_xfs::Fs::new(&vfs, &sub_root);
		let res = omp_xfs::grep::grep(&xfs, &sub_root, opts).await.unwrap();
		let paths: Vec<_> = res.matches.iter().map(|m| m.path.as_str()).collect();
		assert_eq!(paths, vec!["keep.ts"]);
	}

	#[cfg(unix)]
	#[tokio::test]
	async fn git_tree_fs_follows_noncyclic_dir_symlinks_and_stops_cycles() {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		git(root, &["init", "-b", "main"]);
		git(root, &["config", "user.name", "Test"]);
		git(root, &["config", "user.email", "test@example.com"]);
		fs::create_dir_all(root.join("a")).unwrap();
		fs::create_dir_all(root.join("b")).unwrap();
		fs::write(root.join("b/hit.txt"), "needle\n").unwrap();
		std::os::unix::fs::symlink("../b", root.join("a/to_b")).unwrap();
		std::os::unix::fs::symlink(".", root.join("a/loop")).unwrap();
		git(root, &["add", "."]);
		git(root, &["commit", "-m", "symlinks"]);

		let vfs = resolve_search_fs(
			None,
			Some(GitTreeTarget {
				repo_root: root.to_string_lossy().into_owned(),
				rev:       "HEAD".to_owned(),
			}),
		)
		.unwrap();
		let meta_b = vfs.metadata(root.join("b")).await.unwrap();
		let meta_link = vfs.metadata(root.join("a/to_b")).await.unwrap();
		assert_eq!(meta_b.file_id(), meta_link.file_id());
		assert!(meta_b.modified().is_ok());

		let engine = Arc::new(omp_xfs::grep::Engine::compile("needle", false, false).unwrap());
		let mut opts = omp_xfs::grep::GrepOptions::new(engine);
		opts.walk.follow_links = true;
		let a_root = root.join("a");
		let xfs = omp_xfs::Fs::new(&vfs, &a_root);
		let res = omp_xfs::grep::grep(&xfs, &a_root, opts).await.unwrap();
		let paths: Vec<_> = res.matches.iter().map(|m| m.path.as_str()).collect();
		assert_eq!(paths, vec!["to_b/hit.txt"]);
	}

	#[tokio::test]
	async fn git_tree_fs_surfaces_oversized_blob_as_skipped() {
		let dir = tempfile::tempdir().unwrap();
		let root = dir.path();
		git(root, &["init", "-b", "main"]);
		git(root, &["config", "user.name", "Test"]);
		git(root, &["config", "user.email", "test@example.com"]);
		// Create a >32 MiB compressible text blob directly via git
		// write_blob/build_tree.
		let mut data = vec![b'a'; (MAX_BLOB_READ_BYTES as usize) + 128];
		data[..6].copy_from_slice(b"needle");
		data[6] = b'\n';
		let repo = GitRepo::require(root).unwrap();
		let oid = repo.write_blob(&data).unwrap();
		let tree = repo
			.build_tree(&[omp_vcs::types::TreeBuildEntry {
				mode: 0o100644,
				name: "huge.txt".to_owned(),
				oid,
			}])
			.unwrap();
		let commit = repo.commit_tree(&tree, &[], "huge blob", None).unwrap();

		let vfs = resolve_search_fs(
			None,
			Some(GitTreeTarget { repo_root: root.to_string_lossy().into_owned(), rev: commit }),
		)
		.unwrap();
		let err = vfs.open(root.join("huge.txt")).await.unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::FileTooLarge);

		let engine = Arc::new(omp_xfs::grep::Engine::compile("needle", false, false).unwrap());
		let huge_path = root.join("huge.txt");
		let xfs_file = omp_xfs::Fs::new(&vfs, &huge_path);
		let single = omp_xfs::grep::grep(
			&xfs_file,
			&huge_path,
			omp_xfs::grep::GrepOptions::new(engine.clone()),
		)
		.await
		.unwrap();
		assert_eq!(single.skipped_oversized, 1);

		let xfs_dir = omp_xfs::Fs::new(&vfs, root);
		let dir_scan = omp_xfs::grep::grep(&xfs_dir, root, omp_xfs::grep::GrepOptions::new(engine))
			.await
			.unwrap();
		assert_eq!(dir_scan.skipped_oversized, 1);
	}
}

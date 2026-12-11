//! Read-only [`omp_vfs::FileSystem`] backed by an in-process git tree at a
//! resolved commit. Shared across `grep`, `glob`, and `ast_grep`.

use std::{
	collections::VecDeque,
	ffi::OsString,
	io::{self, SeekFrom},
	path::{Path, PathBuf},
	sync::{Arc, Mutex},
};

use async_trait::async_trait;
use napi::bindgen_prelude::*;
use napi_derive::napi;
use omp_vcs::{
	git::GitRepo,
	types::{TreeEntryInfo, TreeNodeKind},
};
use omp_vfs::{
	DirEntry, File, FileHandle, FileKind, FileSystem, FileType, Metadata, OpenOptions, Permissions,
	ReadDir, normalize_lexically, permission_denied,
};

const MAX_SYMLINK_HOPS: usize = 40;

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
}

impl GitTreeFileSystem {
	pub fn new(repo: Arc<GitRepo>, repo_root: PathBuf, commit_sha: String) -> Self {
		let normalized_root = normalize_lexically(&repo_root);
		let canonical_repo_root = std::fs::canonicalize(&normalized_root).ok();
		Self { repo, repo_root: normalized_root, canonical_repo_root, commit_sha }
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

	fn entry_info_sync(&self, rel: &str) -> io::Result<TreeEntryInfo> {
		self
			.repo
			.tree_entry_info(&self.commit_sha, rel)
			.map_err(map_vcs_err)?
			.ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, format!("not found: {rel}")))
	}

	fn resolve_path_sync(
		&self,
		rel: &str,
		follow_final: bool,
	) -> io::Result<(String, TreeEntryInfo)> {
		if rel.is_empty() {
			let info = self.entry_info_sync("")?;
			return Ok((String::new(), info));
		}
		let mut pending: VecDeque<String> = rel
			.split('/')
			.filter(|seg| !seg.is_empty())
			.map(str::to_owned)
			.collect();
		let mut cur_parts: Vec<String> = Vec::new();
		let mut hops = 0usize;
		while let Some(seg) = pending.pop_front() {
			cur_parts.push(seg);
			let cur_rel = cur_parts.join("/");
			let info = self.entry_info_sync(&cur_rel)?;
			let is_final = pending.is_empty();
			if info.kind == TreeNodeKind::Symlink && (!is_final || follow_final) {
				hops += 1;
				if hops > MAX_SYMLINK_HOPS {
					return Err(io::Error::other(format!("too many symlink hops resolving '{rel}'")));
				}
				let target_blob = self
					.repo
					.read_tree_blob(&self.commit_sha, &cur_rel, Some(4096))
					.map_err(map_vcs_err)?;
				let target_str = String::from_utf8_lossy(&target_blob.bytes);
				cur_parts.pop();
				let joined = if Path::new(target_str.as_ref()).is_absolute() {
					PathBuf::from(target_str.as_ref())
				} else {
					let mut parent = self.repo_root.clone();
					for part in &cur_parts {
						parent.push(part);
					}
					parent.join(target_str.as_ref())
				};
				let target_rel = self.rel_path(&joined)?;
				cur_parts.clear();
				for part in target_rel.split('/').filter(|s| !s.is_empty()).rev() {
					pending.push_front(part.to_owned());
				}
				continue;
			}
			if is_final {
				return Ok((cur_rel, info));
			}
		}
		let info = self.entry_info_sync("")?;
		Ok((String::new(), info))
	}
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

const fn metadata_for_entry(info: TreeEntryInfo) -> Metadata {
	let (file_type, mode) = match info.kind {
		TreeNodeKind::Tree => (FileType::from_kind(FileKind::Dir), 0o555),
		TreeNodeKind::Blob => (FileType::from_kind(FileKind::File), 0o444),
		TreeNodeKind::Symlink => (FileType::from_kind(FileKind::Symlink), 0o777),
		TreeNodeKind::Submodule => (FileType::from_kind(FileKind::Unknown), 0o555),
	};
	Metadata::new(file_type, info.size, Permissions::from_mode(mode))
}

#[derive(Debug)]
struct GitBlobFileHandle {
	data:   Vec<u8>,
	cursor: Mutex<usize>,
}

impl GitBlobFileHandle {
	const fn new(data: Vec<u8>) -> Self {
		Self { data, cursor: Mutex::new(0) }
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
		Ok(Metadata::new(
			FileType::from_kind(FileKind::File),
			self.data.len() as u64,
			Permissions::from_mode(0o444),
		))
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
		const MAX_BLOB_READ_BYTES: u64 = 32 * 1024 * 1024;
		let rel = self.rel_path(path)?;
		let (resolved_rel, info) = self.resolve_path_sync(&rel, true)?;
		if info.kind != TreeNodeKind::Blob {
			return Err(omp_vfs::invalid_argument());
		}
		if info.size > MAX_BLOB_READ_BYTES {
			return Err(io::Error::other(format!(
				"Blob '{}' ({} bytes) exceeds {} byte search read limit",
				resolved_rel, info.size, MAX_BLOB_READ_BYTES
			)));
		}
		let res = self
			.repo
			.read_tree_blob(&self.commit_sha, &resolved_rel, Some(MAX_BLOB_READ_BYTES as usize))
			.map_err(map_vcs_err)?;
		Ok(File::from_handle(GitBlobFileHandle::new(res.bytes)))
	}

	async fn metadata(&self, path: &Path) -> io::Result<Metadata> {
		let rel = self.rel_path(path)?;
		let (_, info) = self.resolve_path_sync(&rel, true)?;
		Ok(metadata_for_entry(info))
	}

	async fn symlink_metadata(&self, path: &Path) -> io::Result<Metadata> {
		let rel = self.rel_path(path)?;
		let (_, info) = self.resolve_path_sync(&rel, false)?;
		Ok(metadata_for_entry(info))
	}

	async fn read_link(&self, path: &Path) -> io::Result<PathBuf> {
		let rel = self.rel_path(path)?;
		let (resolved_rel, info) = self.resolve_path_sync(&rel, false)?;
		if info.kind != TreeNodeKind::Symlink {
			return Err(omp_vfs::invalid_argument());
		}
		let res = self
			.repo
			.read_tree_blob(&self.commit_sha, &resolved_rel, Some(4096))
			.map_err(map_vcs_err)?;
		Ok(PathBuf::from(String::from_utf8_lossy(&res.bytes).into_owned()))
	}

	async fn read_dir(&self, path: &Path) -> io::Result<ReadDir> {
		let rel = self.rel_path(path)?;
		let (resolved_rel, info) = self.resolve_path_sync(&rel, true)?;
		if info.kind != TreeNodeKind::Tree {
			return Err(omp_vfs::not_a_directory());
		}
		let entries = self
			.repo
			.read_tree_dir(&self.commit_sha, &resolved_rel)
			.map_err(map_vcs_err)?;
		let base = path.to_path_buf();
		let dir_entries = entries.into_iter().map(move |entry| {
			let child_path = base.join(&entry.name);
			let file_type = match entry.kind {
				TreeNodeKind::Tree => FileType::from_kind(FileKind::Dir),
				TreeNodeKind::Blob => FileType::from_kind(FileKind::File),
				TreeNodeKind::Symlink => FileType::from_kind(FileKind::Symlink),
				TreeNodeKind::Submodule => FileType::from_kind(FileKind::Unknown),
			};
			Ok(DirEntry::new(child_path, OsString::from(entry.name), Some(file_type)))
		});
		Ok(ReadDir::from_entries(dir_entries))
	}

	async fn read(&self, path: &Path) -> io::Result<Vec<u8>> {
		let rel = self.rel_path(path)?;
		let (resolved_rel, info) = self.resolve_path_sync(&rel, true)?;
		if info.kind == TreeNodeKind::Tree {
			return Err(omp_vfs::is_a_directory());
		}
		if info.kind != TreeNodeKind::Blob {
			return Err(io::Error::new(
				io::ErrorKind::NotFound,
				format!("not a readable blob: {rel}"),
			));
		}
		if info.size > MAX_BLOB_READ_BYTES {
			return Err(io::Error::new(
				io::ErrorKind::InvalidInput,
				format!(
					"blob {rel} is {} bytes, exceeding the {MAX_BLOB_READ_BYTES} byte read limit",
					info.size
				),
			));
		}
		let res = self
			.repo
			.read_tree_blob(&self.commit_sha, &resolved_rel, None)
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
		Ok(Self::new(Arc::new(repo), PathBuf::from(&target.repo_root), commit_sha))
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
}

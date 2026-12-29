//! Privacy boundaries for host snapshots (not for filesystem access events).

use std::{
	ffi::OsStr,
	path::{Component, Path, PathBuf},
};

use napi_derive::napi;
use omp_vfs::{canonical_host_path, change_path};

/// Host storage excluded from automatic shell and eval snapshots, including
/// relocated session files.
#[napi(object)]
#[derive(Default)]
pub struct FileChangePrivacy {
	/// Private state directories, except for strictly nested work roots.
	pub state_roots:   Vec<String>,
	/// Managed work directories which may live inside private state or a cache.
	pub work_roots:    Vec<String>,
	/// Always private, including descendants. Overrides a work root.
	pub private_paths: Vec<String>,
}

const FOLD: bool = cfg!(any(windows, target_os = "macos"));

fn named(value: &[u8], name: &[u8]) -> bool {
	value == name || FOLD && value.eq_ignore_ascii_case(name)
}

fn credential(name: &[u8]) -> bool {
	if name.get(..5).is_some_and(|s| named(s, b".env.")) {
		return ![b".env.example".as_slice(), b".env.sample", b".env.template", b".env.dist"]
			.contains(&name);
	}
	const NAMES: &[&[u8]] = &[
		b".env",
		b".envrc",
		b".netrc",
		b".npmrc",
		b".pypirc",
		b".pgpass",
		b".boto",
		b".s3cfg",
		b".dockercfg",
		b".git-credentials",
		b".htpasswd",
		b"htpasswd",
		b"credentials",
		b"credentials.json",
		b"client_secret.json",
		b"service-account.json",
		b"id_rsa",
		b"id_dsa",
		b"id_ecdsa",
		b"id_ed25519",
	];
	const SUFFIXES: &[&[u8]] = &[
		b".pem",
		b".key",
		b".p12",
		b".pfx",
		b".jks",
		b".keystore",
		b".bks",
		b".ppk",
		b".kdbx",
		b".gpg",
		b".pgp",
		b".asc",
		b".der",
		b".crt",
		b".cer",
		b".tfvars",
		b".tfvars.json",
		b".tfstate",
		b".tfstate.backup",
	];
	NAMES.iter().any(|s| named(name, s))
		|| SUFFIXES
			.iter()
			.any(|s| name.len() >= s.len() && name[name.len() - s.len()..].eq_ignore_ascii_case(s))
}

/// Shared credential basename policy for host change tracking and jfind.
#[napi]
pub fn is_credential_file_name(name: String) -> bool {
	credential(name.as_bytes())
}

fn builtin_private(path: &Path) -> bool {
	const PARTS: &[&[u8]] = &[
		b".git",
		b".jj",
		b".ssh",
		b".gnupg",
		b".aws",
		b".azure",
		b".kube",
		b"__pycache__",
		b"node_modules",
		b"site-packages",
		b"dist-packages",
	];
	const CONFIG: &[&[u8]] = &[
		b"gh",
		b"GitHub CLI",
		b"gcloud",
		b"glab-cli",
		b"GitLab CLI",
		b"gh-dash",
		b"op",
		b"1Password",
		b"git-credential-manager",
		b"rclone",
		b"hub",
		b"sops",
	];
	let mut parent: &[u8] = b"";
	for component in path.components() {
		let name = component.as_os_str().as_encoded_bytes();
		if credential(name)
			|| PARTS.iter().any(|s| named(name, s))
			|| named(parent, b".docker") && named(name, b"config.json")
			|| [b".config".as_slice(), b"Application Support", b"Roaming", b"Local"]
				.iter()
				.any(|s| named(parent, s))
				&& CONFIG.iter().any(|s| named(name, s))
			|| named(parent, b"Library") && named(name, b"Keychains")
			|| named(parent, b"Microsoft")
				&& [b"Credentials".as_slice(), b"Vault", b"Protect"]
					.iter()
					.any(|s| named(name, s))
			|| named(parent, b"Roaming") && named(name, b"gnupg")
		{
			return true;
		}
		parent = name;
	}
	false
}

fn component_eq(a: &OsStr, b: &OsStr) -> bool {
	a == b
		|| FOLD
			&& (a
				.as_encoded_bytes()
				.eq_ignore_ascii_case(b.as_encoded_bytes())
				|| !a.as_encoded_bytes().is_ascii()
					&& a
						.to_str()
						.zip(b.to_str())
						.is_some_and(|(a, b)| a.to_lowercase() == b.to_lowercase()))
}

fn within(path: &Path, root: &Path) -> bool {
	if !FOLD {
		return path.starts_with(root);
	}
	let mut path = path.components();
	root.components().all(|r| {
		path
			.next()
			.is_some_and(|p| component_eq(p.as_os_str(), r.as_os_str()))
	})
}

/// Check intermediate symlink spellings, not just the final realpath: a link
/// can enter a private directory and leave it again through another link.
fn aliases(mut path: PathBuf, mut visit: impl FnMut(&Path) -> bool) -> bool {
	for _ in 0..=40 {
		if !visit(&path) {
			return false;
		}
		let mut prefix = PathBuf::new();
		let mut parts = path.components();
		let mut next = None;
		while let Some(part) = parts.next() {
			if part == Component::ParentDir {
				prefix.pop();
				next = Some(prefix.join(parts.as_path()));
				break;
			}
			prefix.push(part);
			if let Component::Normal(_) = part
				&& let Ok(link) = std::fs::read_link(&prefix)
			{
				prefix.pop();
				prefix.push(link);
				prefix.push(parts.as_path());
				next = Some(prefix);
				break;
			}
		}
		let Some(target) = next else {
			return true;
		};
		path = target;
	}
	false
}

fn root_aliases(roots: Vec<String>) -> Vec<PathBuf> {
	let mut result = Vec::new();
	for root in roots.into_iter().filter(|s| !s.is_empty()) {
		let path = PathBuf::from(root);
		let Ok(path) = std::path::absolute(path) else {
			continue;
		};
		// If the leaf is missing, the first aliases visit already records
		// change_path(&path), including its nearest existing parent.
		if let Ok(real) = canonical_host_path(&path) {
			result.push(real);
		}
		aliases(path, |p| {
			// A dangling link can still name a private destination. Resolve
			// the target's existing parents (and normalize verbatim drives).
			let real = change_path(p);
			if real != p {
				result.push(p.to_owned());
			}
			result.push(real);
			true
		});
	}
	result.sort_unstable();
	result.dedup();
	result
}

#[derive(Default)]
pub(super) struct Privacy {
	private: Vec<PathBuf>,
	/// Each state root with its applicable (strictly contained) exceptions.
	state:   Vec<(PathBuf, Vec<usize>)>,
	work:    Vec<PathBuf>,
}

impl From<FileChangePrivacy> for Privacy {
	fn from(options: FileChangePrivacy) -> Self {
		let work = root_aliases(options.work_roots);
		Self {
			private: root_aliases(options.private_paths),
			state: root_aliases(options.state_roots)
				.into_iter()
				.map(|state| {
					let exceptions = work
						.iter()
						.enumerate()
						.filter_map(|(i, w)| (within(w, &state) && !within(&state, w)).then_some(i))
						.collect();
					(state, exceptions)
				})
				.collect(),
			work,
		}
	}
}

impl Privacy {
	fn permits(&self, path: &Path) -> bool {
		// Exclusions fold case conservatively. A grant requires a known
		// spelling of the work root: macOS also supports case-sensitive volumes.
		if builtin_private(path)
			|| self.private.iter().any(|r| within(path, r))
			|| self.state.iter().any(|(r, work)| {
				within(path, r) && !work.iter().any(|&i| path.starts_with(&self.work[i]))
			}) {
			return false;
		}
		// A managed checkout may itself live in a cache. Ignore cache
		// noise below it, never the configured checkout's own prefix.
		let mut cache_depth = None;
		for (i, c) in path.components().enumerate() {
			if named(c.as_os_str().as_encoded_bytes(), b".cache") {
				cache_depth = Some(i);
			}
		}
		cache_depth.is_none_or(|depth| {
			self
				.work
				.iter()
				.any(|r| path.starts_with(r) && depth < r.components().count())
		})
	}

	pub(super) fn public_subtrees(&self, path: &Path, visit: &mut dyn FnMut(&Path)) {
		if builtin_private(path)
			|| self.private.iter().any(|r| within(path, r))
			|| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_symlink())
		{
			return;
		}
		let mut roots = Vec::<&Path>::new();
		for root in &self.work {
			if root.starts_with(path)
				&& !within(path, root)
				&& self.permits(root)
				&& !roots.iter().any(|r| within(root, r))
			{
				roots.retain(|r| !within(r, root));
				roots.push(root);
			}
		}
		for root in roots {
			visit(root);
		}
	}

	pub(super) fn resolve(&self, path: &Path) -> Option<PathBuf> {
		let absolute;
		let path = if path.is_absolute() {
			path
		} else {
			absolute = std::path::absolute(path).ok()?;
			&absolute
		};
		if !self.permits(path) {
			return None;
		}
		let real = change_path(path);
		if real != path && (!self.permits(&real) || !aliases(path.to_owned(), |p| self.permits(p))) {
			return None;
		}
		// Leaf links are never regular-file snapshots. Reject here as well:
		// a splice may supply its own content without opening the file.
		if std::fs::symlink_metadata(&real).is_ok_and(|m| m.is_symlink()) {
			return None;
		}
		Some(real)
	}
}

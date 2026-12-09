//! Canonical path normalization, containment checks, and public-URL
//! classification.

use std::{
	net::{IpAddr, Ipv4Addr, Ipv6Addr},
	path::{Component, Path, PathBuf},
};

use url::{Host, Url};

/// How [`normalize_path`] handles paths whose target does not exist on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Default)]
pub enum MissingPathMode {
	/// Canonicalize the nearest existing ancestor (following symlinks,
	/// including dangling symlinks) and re-append missing trailing segments.
	#[default]
	ResolveAncestors,
	/// Fall back to purely lexical normalization if the target does not exist.
	LexicalFallback,
}

/// Normalize a filesystem path into a canonical key.
///
/// With [`MissingPathMode::ResolveAncestors`] (matching
/// `approvalCacheKeyForPath`), resolves symlinks on the nearest existing
/// ancestor and re-appends missing trailing components cleanly so non-existent
/// targets share the same symlink root as existing siblings.
///
/// On Windows, normalizes separators and folds ASCII case.
#[must_use]
pub fn normalize_path(raw: &str, mode: MissingPathMode) -> String {
	if raw.is_empty() {
		return String::new();
	}
	let raw_path = Path::new(raw);
	let path = if raw_path.is_absolute() {
		raw_path.to_path_buf()
	} else {
		std::env::current_dir().map_or_else(|_| raw_path.to_path_buf(), |cwd| cwd.join(raw_path))
	};
	let resolved = match mode {
		MissingPathMode::ResolveAncestors => canonicalize_through_missing(&path),
		MissingPathMode::LexicalFallback => {
			std::fs::canonicalize(&path).unwrap_or_else(|_| lexical_normalize(&path))
		},
	};
	#[cfg(windows)]
	let out = dunce::simplified(&resolved)
		.to_string_lossy()
		.to_lowercase();
	#[cfg(not(windows))]
	let out = resolved.to_string_lossy().into_owned();
	out
}

/// Resolve `raw` against `base` (when `raw` is relative; absolute `raw`
/// ignores `base`) and normalize with [`MissingPathMode::ResolveAncestors`].
#[must_use]
pub fn resolve_path(base: &str, raw: &str) -> String {
	if raw.is_empty() {
		return String::new();
	}
	let raw_path = Path::new(raw);
	let joined = if raw_path.is_absolute() || base.is_empty() {
		raw_path.to_path_buf()
	} else {
		Path::new(base).join(raw_path)
	};
	normalize_path(&joined.to_string_lossy(), MissingPathMode::ResolveAncestors)
}

const MAX_SYMLINK_HOPS: usize = 40;

fn canonicalize_through_missing(path: &Path) -> PathBuf {
	canonicalize_through_missing_depth(path, 0)
}

fn canonicalize_through_missing_depth(path: &Path, hops: usize) -> PathBuf {
	if let Ok(canon) = std::fs::canonicalize(path) {
		return canon;
	}
	// Resolve the longest existing prefix of the ORIGINAL path before lexically
	// collapsing `..` on any missing suffix, following dangling symlinks so a
	// write target like `workspace/link -> /restricted/new.txt` authorizes its
	// real target.
	let comps: Vec<Component<'_>> = path.components().collect();
	for split in (1..=comps.len()).rev() {
		let prefix: PathBuf = comps[..split].iter().collect();
		if let Ok(mut canon) = std::fs::canonicalize(&prefix) {
			for comp in &comps[split..] {
				match comp {
					Component::CurDir => {},
					Component::ParentDir => {
						canon.pop();
					},
					Component::Normal(seg) => canon.push(seg),
					Component::RootDir | Component::Prefix(_) => {},
				}
			}
			return canon;
		}
		if hops < MAX_SYMLINK_HOPS
			&& std::fs::symlink_metadata(&prefix).is_ok_and(|m| m.file_type().is_symlink())
			&& let Ok(link_target) = std::fs::read_link(&prefix)
		{
			let mut resolved = if link_target.is_absolute() {
				link_target
			} else {
				let parent = prefix.parent().unwrap_or_else(|| Path::new("."));
				parent.join(link_target)
			};
			for comp in &comps[split..] {
				resolved.push(comp);
			}
			return canonicalize_through_missing_depth(&resolved, hops + 1);
		}
	}
	lexical_normalize(path)
}

fn lexical_normalize(path: &Path) -> PathBuf {
	let mut out = PathBuf::new();
	for comp in path.components() {
		match comp {
			Component::CurDir => {},
			Component::ParentDir => {
				if matches!(out.components().next_back(), Some(Component::Normal(_))) {
					out.pop();
				} else if !matches!(
					out.components().next_back(),
					Some(Component::RootDir | Component::Prefix(_))
				) {
					out.push(comp);
				}
			},
			other => out.push(other),
		}
	}
	if out.as_os_str().is_empty() {
		PathBuf::from(".")
	} else {
		out
	}
}

/// Platform path separators: `\` is an ordinary filename byte on POSIX.
#[cfg(windows)]
const PATH_SEPS: [char; 2] = ['/', '\\'];
#[cfg(not(windows))]
const PATH_SEPS: [char; 1] = ['/'];

/// Strip trailing path separators while preserving filesystem roots (`/` or
/// `C:\`).
#[must_use]
pub fn strip_trailing_seps(p: &str) -> &str {
	let trimmed = p.trim_end_matches(PATH_SEPS);
	if trimmed.is_empty() {
		// All separators: keep the single root separator.
		return p.get(..1).unwrap_or(p);
	}
	// Preserve Windows drive root like `C:\` or `c:/`.
	#[cfg(windows)]
	if trimmed.len() == 2 && trimmed.as_bytes()[1] == b':' && p.len() > 2 {
		return &p[..3];
	}
	trimmed
}

/// Exact separator-bounded path containment: true iff `candidate` equals `root`
/// or lies strictly below `root`. `/a/foo` NEVER matches `/a/foobar`.
#[must_use]
pub fn path_within(root: &str, candidate: &str) -> bool {
	if root.is_empty()
		|| candidate.is_empty()
		|| !Path::new(root).is_absolute()
		|| !Path::new(candidate).is_absolute()
	{
		return false;
	}
	let canon_root = normalize_path(root, MissingPathMode::ResolveAncestors);
	let canon_cand = normalize_path(candidate, MissingPathMode::ResolveAncestors);
	let norm_root = strip_trailing_seps(&canon_root);
	let norm_cand = strip_trailing_seps(&canon_cand);
	#[cfg(windows)]
	let (r_cow, c_cow) =
		(norm_root.replace('\\', "/").to_lowercase(), norm_cand.replace('\\', "/").to_lowercase());
	#[cfg(windows)]
	let (r, c) = (r_cow.as_str(), c_cow.as_str());

	#[cfg(not(windows))]
	let (r, c) = (norm_root, norm_cand);

	if r == c {
		return true;
	}
	if r == "/" {
		return c.starts_with('/');
	}
	if r.ends_with('/') {
		return c.starts_with(r);
	}
	c.len() > r.len() && c.starts_with(r) && c.as_bytes()[r.len()] == b'/'
}

/// Whether a readable URL's host is public (not single-label, `.local`,
/// `.localhost`, `.internal`, loopback, private, link-local, unique-local,
/// CGNAT, multicast, or IPv4-mapped private IPv6).
#[must_use]
pub fn is_public_url(raw: &str) -> bool {
	let trimmed = raw.trim();
	if trimmed.is_empty() {
		return false;
	}
	let parsed = if trimmed.contains("://") {
		let Ok(u) = Url::parse(trimmed) else {
			return false;
		};
		if !matches!(u.scheme(), "http" | "https") {
			return false;
		}
		u
	} else if Url::parse(trimmed).is_ok() {
		// Reject non-http(s) scheme-like strings (`mailto:...`, `host:port/...`)
		// matching WHATWG `URL.canParse` behavior.
		return false;
	} else {
		let Ok(u) = Url::parse(&format!("https://{trimmed}")) else {
			return false;
		};
		u
	};

	let Some(host) = parsed.host() else {
		return false;
	};
	match host {
		Host::Ipv4(v4) => is_public_ipv4(v4),
		Host::Ipv6(v6) => is_public_ipv6(v6),
		Host::Domain(domain) => {
			let host = domain.trim_end_matches('.').to_ascii_lowercase();
			if host.is_empty() || !host.contains('.') {
				return false;
			}
			if let Ok(ip) = host.parse::<IpAddr>() {
				return is_public_ip(ip);
			}
			#[allow(
				clippy::case_sensitive_file_extension_comparisons,
				reason = "host is already lowercased DNS suffix, not a filename"
			)]
			!(host.ends_with(".local") || host.ends_with(".localhost") || host.ends_with(".internal"))
		},
	}
}

const fn is_public_ipv4(ip: Ipv4Addr) -> bool {
	if ip.is_private()
		|| ip.is_loopback()
		|| ip.is_link_local()
		|| ip.is_broadcast()
		|| ip.is_unspecified()
		|| ip.is_multicast()
	{
		return false;
	}
	let [a, b, ..] = ip.octets();
	// Reject `0.0.0.0/8`, CGNAT `100.64.0.0/10`, and reserved `240.0.0.0/4`.
	!(a == 0 || (a == 100 && matches!(b, 64..=127)) || a >= 240)
}

const fn is_public_ipv6(ip: Ipv6Addr) -> bool {
	if ip.is_loopback() || ip.is_unspecified() || ip.is_multicast() {
		return false;
	}
	let seg0 = ip.segments()[0];
	// Link-local `fe80::/10` or unique-local `fc00::/7`.
	if (seg0 & 0xffc0) == 0xfe80 || (seg0 & 0xfe00) == 0xfc00 {
		return false;
	}
	if let Some(v4) = ip.to_ipv4_mapped() {
		return is_public_ipv4(v4);
	}
	// Deprecated IPv4-compatible IPv6 (`::a.b.c.d`).
	if let [0, 0, 0, 0, 0, 0, hi, lo] = ip.segments() {
		let [a, b] = hi.to_be_bytes();
		let [c, d] = lo.to_be_bytes();
		let v4 = Ipv4Addr::new(a, b, c, d);
		return is_public_ipv4(v4);
	}
	true
}

const fn is_public_ip(ip: IpAddr) -> bool {
	match ip {
		IpAddr::V4(v4) => is_public_ipv4(v4),
		IpAddr::V6(v6) => is_public_ipv6(v6),
	}
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn path_within_respects_boundaries() {
		assert!(path_within("/a/foo", "/a/foo"));
		assert!(path_within("/a/foo/", "/a/foo/bar.ts"));
		assert!(!path_within("/a/foo", "/a/foobar"));
		assert!(path_within("/", "/etc/passwd"));
		assert!(!path_within("", "/a/b"));
		assert!(!path_within("/a/foo", "/a/foo/../bar"));
		assert!(path_within("/a/foo", "/a/bar/../foo/sub"));
		assert!(!path_within("/a/foo", "relative/path"));
		assert!(!path_within("relative/root", "/a/foo"));
	}

	#[cfg(unix)]
	#[test]
	fn posix_root_with_trailing_backslash_covers_children() {
		assert!(path_within("/a/foo\\", "/a/foo\\/child"));
		assert!(path_within("/a/foo\\/", "/a/foo\\/child"));
		assert!(!path_within("/a/foo\\", "/a/foo"));
		assert!(!path_within("/a/foo", "/a/foo\\"));
		assert!(!path_within("/a/foo", "/a/foo\\/child"));
	}

	#[test]
	fn public_url_classification() {
		assert!(is_public_url("https://docs.rs/redb/latest"));
		assert!(is_public_url("www.example.com/docs"));
		assert!(is_public_url("https://8.8.8.8/dns"));
		assert!(!is_public_url("http://localhost:3000/api"));
		assert!(!is_public_url("http://localhost./api"));
		assert!(!is_public_url("http://service.internal/x"));
		assert!(!is_public_url("http://printer.local/status"));
		assert!(!is_public_url("http://127.0.0.1:8080"));
		assert!(!is_public_url("http://10.0.0.1/admin"));
		assert!(!is_public_url("http://172.16.5.1/admin"));
		assert!(!is_public_url("http://192.168.1.1/"));
		assert!(!is_public_url("http://100.64.0.1/"));
		assert!(!is_public_url("http://[::1]:8080/"));
		assert!(!is_public_url("http://[fe80::1]/"));
		assert!(!is_public_url("http://[fd00::1]/"));
		assert!(!is_public_url("http://[::ffff:127.0.0.1]/"));
		// Noncanonical IPv4 and percent-encoded private/loopback forms must fail
		// closed.
		assert!(!is_public_url("http://0x7f000001/"));
		assert!(!is_public_url("http://2130706433/"));
		assert!(!is_public_url("http://0177.0.0.1/"));
		assert!(!is_public_url("http://127.1/"));
		assert!(!is_public_url("http://%31%32%37.0.0.1/"));
		assert!(!is_public_url("file:///etc/passwd"));
	}

	#[cfg(unix)]
	#[test]
	fn canonicalize_through_missing_preserves_symlink_parent_traversal() {
		let dir = tempfile::tempdir().unwrap();
		let real_sub = dir.path().join("real").join("sub");
		std::fs::create_dir_all(&real_sub).unwrap();
		let link = dir.path().join("link");
		std::os::unix::fs::symlink(&real_sub, &link).unwrap();
		let via_link = link.join("..").join("newfile.txt");
		let expected = std::fs::canonicalize(dir.path().join("real"))
			.unwrap()
			.join("newfile.txt");
		assert_eq!(
			normalize_path(&via_link.to_string_lossy(), MissingPathMode::ResolveAncestors),
			expected.to_string_lossy()
		);
	}
}

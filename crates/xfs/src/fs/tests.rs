use std::{
	io,
	path::{Path, PathBuf},
	sync::atomic::{AtomicUsize, Ordering},
	time::UNIX_EPOCH,
};

use super::*;
use crate::testing::MemFs;
#[cfg(target_os = "linux")]
use crate::testing::{Outside, SwapTree};

/// A unique temporary directory removed on drop.
struct TempDir(PathBuf);

impl TempDir {
	fn new(tag: &str) -> Self {
		Self::new_in(&std::env::temp_dir().canonicalize().unwrap(), tag)
	}

	/// [`Self::new`] below `base` instead of the temporary directory.
	fn new_in(base: &Path, tag: &str) -> Self {
		static NEXT: AtomicUsize = AtomicUsize::new(0);
		let n = NEXT.fetch_add(1, Ordering::Relaxed);
		let path = base.join(format!("pg-fs-{tag}-{}-{n}", std::process::id()));
		let _ = std::fs::remove_dir_all(&path);
		std::fs::create_dir_all(&path).unwrap();
		Self(path)
	}

	fn write(&self, rel: &str, contents: &[u8]) -> PathBuf {
		let path = self.0.join(rel);
		std::fs::create_dir_all(path.parent().unwrap()).unwrap();
		std::fs::write(&path, contents).unwrap();
		path
	}
}

impl Drop for TempDir {
	fn drop(&mut self) {
		let _ = std::fs::remove_dir_all(&self.0);
	}
}

fn names(listing: &Listing) -> Vec<(String, FileType)> {
	let mut names: Vec<_> = listing
		.records()
		.iter()
		.map(|r| (String::from_utf8_lossy(listing.name(r)).into_owned(), r.file_type))
		.collect();
	names.sort_by(|a, b| a.0.cmp(&b.0));
	names
}

async fn read_all(session: &mut Session, dir: &Dir, name: &str, limit: u64) -> (Vec<u8>, FileInfo) {
	let (mut file, info) = session
		.open_file_at(dir, name.as_bytes(), false)
		.await
		.unwrap();
	let mut buf = Vec::new();
	file.read_into(&mut buf, limit).await.unwrap();
	(buf, info)
}

fn mtime_nanos(path: &Path) -> i64 {
	let modified = std::fs::symlink_metadata(path).unwrap().modified().unwrap();
	modified.duration_since(UNIX_EPOCH).unwrap().as_nanos() as i64
}

#[cfg(unix)]
fn mkfifo(path: &Path) {
	use std::os::unix::ffi::OsStrExt;
	let cpath = std::ffi::CString::new(path.as_os_str().as_bytes()).unwrap();
	// SAFETY: `cpath` is a valid NUL-terminated path.
	assert_eq!(unsafe { libc::mkfifo(cpath.as_ptr(), 0o644) }, 0, "mkfifo {}", path.display());
}

/// Listings omit `.`/`..` and special files and report symlinks unresolved,
/// in both detail levels.
#[tokio::test(flavor = "multi_thread")]
async fn native_listing_reports_names_and_types() {
	let tmp = TempDir::new("list");
	tmp.write("a.txt", b"hello");
	tmp.write("dir/b.txt", b"0123456789");
	#[cfg(unix)]
	{
		std::os::unix::fs::symlink("a.txt", tmp.0.join("link")).unwrap();
		mkfifo(&tmp.0.join("fifo"));
		let _socket = std::os::unix::net::UnixListener::bind(tmp.0.join("sock")).unwrap();
	}
	let fs = Fs::native();
	let mut s = fs.session();
	let mut want = vec![("a.txt".to_owned(), FileType::File), ("dir".to_owned(), FileType::Dir)];
	#[cfg(unix)]
	want.push(("link".to_owned(), FileType::Symlink));
	want.sort_by(|a, b| a.0.cmp(&b.0));
	for detail in [Detail::Minimal, Detail::Full] {
		let dir = s.open_dir(&tmp.0).await.unwrap();
		assert_eq!(names(s.list(&dir, detail, 0).await.unwrap()), want, "{detail:?}");
	}
	let dir = s.open_dir(&tmp.0).await.unwrap();
	let child = s.open_child(&dir, b"dir").await.unwrap();
	assert_eq!(names(s.list(&child, Detail::Minimal, 0).await.unwrap()), [(
		"b.txt".to_owned(),
		FileType::File
	)]);
}

/// Full listings carry regular-file sizes and every entry's mtime.
#[tokio::test(flavor = "multi_thread")]
async fn native_full_listing_has_sizes_and_mtimes() {
	let tmp = TempDir::new("full");
	let file = tmp.write("a.txt", b"hello");
	tmp.write("sub/x", b"");
	tmp.write("sub/y", b"");
	let fs = Fs::native();
	let mut s = fs.session();
	let dir = s.open_dir(&tmp.0).await.unwrap();
	let listing = s.list(&dir, Detail::Full, 0).await.unwrap().clone();
	let record = |name: &str| {
		*listing
			.records()
			.iter()
			.find(|r| listing.name(r) == name.as_bytes())
			.unwrap()
	};
	let a = record("a.txt");
	assert_eq!(a.size, Some(5));
	assert_eq!(a.mtime, Some(mtime_nanos(&file)));
	let sub = record("sub");
	assert_eq!(sub.size, None);
	// NTFS refreshes a directory's entry in its parent's index lazily, so a
	// listing can trail the directory's own mtime there.
	if !cfg!(windows) {
		assert_eq!(sub.mtime, Some(mtime_nanos(&tmp.0.join("sub"))));
	}
	if cfg!(target_os = "macos") {
		assert_eq!(sub.children, 2);
	}
	// The parent's entry count lets the child stop early without losing entries.
	let child = s.open_child(&dir, b"sub").await.unwrap();
	let got = names(s.list(&child, Detail::Full, sub.children).await.unwrap());
	assert_eq!(got, [("x".to_owned(), FileType::File), ("y".to_owned(), FileType::File)]);
}

/// Directories larger than one listing buffer need several listing calls;
/// none may lose or repeat entries.
#[tokio::test(flavor = "multi_thread")]
async fn native_listing_spans_several_buffers() {
	let tmp = TempDir::new("big");
	let pad = "n".repeat(100);
	for i in 0..2500 {
		std::fs::write(tmp.0.join(format!("{pad}{i:05}")), b"").unwrap();
	}
	let fs = Fs::native();
	let mut s = fs.session();
	for detail in [Detail::Minimal, Detail::Full] {
		let dir = s.open_dir(&tmp.0).await.unwrap();
		let got = names(s.list(&dir, detail, 0).await.unwrap());
		assert_eq!(got.len(), 2500, "{detail:?}");
		assert!(got.is_sorted_by(|a, b| a.0 < b.0), "{detail:?}: duplicates");
		let dir = s.open_dir(&tmp.0).await.unwrap();
		let mut out = Listing::default();
		s.list_into(&dir, detail, 0, &mut out).await.unwrap();
		assert_eq!(out.len(), 2500);
	}
}

/// A symlink that replaced a listed directory is not followed by
/// `open_child`, while `open_dir` follows symlinks.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn open_child_refuses_symlink_that_replaced_dir() {
	let tmp = TempDir::new("swap");
	tmp.write("d/inner", b"");
	tmp.write("elsewhere/secret", b"");
	let fs = Fs::native();
	let mut s = fs.session();
	let dir = s.open_dir(&tmp.0).await.unwrap();
	assert!(
		s.list(&dir, Detail::Minimal, 0)
			.await
			.unwrap()
			.records()
			.iter()
			.any(|r| r.file_type == FileType::Dir)
	);
	std::fs::rename(tmp.0.join("d"), tmp.0.join("d-old")).unwrap();
	std::os::unix::fs::symlink(tmp.0.join("elsewhere"), tmp.0.join("d")).unwrap();
	assert!(s.open_child(&dir, b"d").await.is_err());
	assert!(s.open_dir(&tmp.0.join("d")).await.is_ok());
}

/// A tree for the confined-open tests: `root/a/b/file.txt` (`ok`), and next
/// to it a file link `root/a/b/flink` and a directory link `root/a/link`, both
/// inside the root, and a directory link `root/esc` to `outside/` (`secret`).
#[cfg(unix)]
fn linked_tree(tag: &str) -> TempDir {
	let tmp = TempDir::new(tag);
	tmp.write("root/a/b/file.txt", b"ok");
	tmp.write("outside/secret", b"secret");
	std::os::unix::fs::symlink("file.txt", tmp.0.join("root/a/b/flink")).unwrap();
	std::os::unix::fs::symlink("b", tmp.0.join("root/a/link")).unwrap();
	std::os::unix::fs::symlink(tmp.0.join("outside"), tmp.0.join("root/esc")).unwrap();
	tmp
}

/// Whether `err` refused a symlink on the way.
#[cfg(unix)]
fn refused_link(err: &io::Error) -> bool {
	matches!(err.raw_os_error(), Some(libc::ELOOP | libc::ENOTDIR))
}

/// Opens below a root reach regular files and directories but no symlink on
/// the way, inside the root or out of it, whether the kernel's confined open
/// or the portable component walk serves them; paths that are not
/// walk-relative are refused.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn opens_beneath_a_root_follow_no_symlink() {
	let tmp = linked_tree("beneath");
	let mut s = Fs::native().session();
	let root = s.open_dir(&tmp.0.join("root")).await.unwrap();
	let (mut file, info) = s.open_file_beneath(&root, b"a/b/file.txt").await.unwrap();
	assert_eq!(info.size, 2);
	let mut buf = Vec::new();
	file.read_into(&mut buf, 16).await.unwrap();
	assert_eq!(buf, b"ok");
	let dir = s.open_dir_beneath(&root, b"a/b").await.unwrap();
	assert_eq!(names(s.list(&dir, Detail::Minimal, 0).await.unwrap()), [
		("file.txt".to_owned(), FileType::File),
		("flink".to_owned(), FileType::Symlink),
	]);
	for rel in ["a/b/flink", "a/link/file.txt", "esc/secret"] {
		let err = s
			.open_file_beneath(&root, rel.as_bytes())
			.await
			.unwrap_err();
		assert!(refused_link(&err), "{rel}: {err:?}");
	}
	for rel in ["a/link", "esc"] {
		let err = s.open_dir_beneath(&root, rel.as_bytes()).await.unwrap_err();
		assert!(refused_link(&err), "{rel}: {err:?}");
	}
	assert!(is_not_regular(&s.open_file_beneath(&root, b"a/b").await.unwrap_err()));
	for rel in NOT_WALK_RELATIVE {
		let err = s
			.open_file_beneath(&root, rel.as_bytes())
			.await
			.unwrap_err();
		assert_eq!(err.kind(), io::ErrorKind::InvalidInput, "{rel:?}");
	}

	// The component walk, which kernels without `openat2` get.
	let DirRepr::Native(handle) = &root.repr else {
		panic!("a native root");
	};
	let mut scratch = native::Scratch::default();
	assert!(native::open_beneath_walking(&mut scratch, handle, b"a/b/file.txt", false).is_ok());
	assert!(native::open_beneath_walking(&mut scratch, handle, b"a/b", true).is_ok());
	for (rel, dir) in [
		("a/b/flink", false),
		("a/link/file.txt", false),
		("esc/secret", false),
		("a/link", true),
		("esc", true),
	] {
		let err =
			native::open_beneath_walking(&mut scratch, handle, rel.as_bytes(), dir).unwrap_err();
		assert!(refused_link(&err), "{rel}: {err:?}");
	}
}

/// The component walk below a root opens a directory that another real
/// directory replaced, renamed into its place just before the checked open,
/// also when the open follows symlinks as gVisor's did before
/// gvisor/gvisor#14786: the renamed directory stands at the name, so the look
/// after the open finds the descriptor's directory there, and nothing opens
/// through a symlink. The file of the listed name is read from the directory
/// renamed in. Whoever can rename a directory into the tree can put it there
/// before the walk, and `openat2` with `RESOLVE_NO_SYMLINKS` opens it too.
/// gVisor has no `openat2`, so every open below a root takes this walk there.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_walk_below_a_root_opens_a_directory_renamed_into_place() {
	let tree = SwapTree::new("fs-checked-beneath", 0, Outside::SameName);
	seam::bend(&tree.sub_name, seam::Bend::Follow);
	tree.replace_dir_before_checked_open(&tree.sub_name);
	let mut s = Fs::native().session();
	let root = s.open_dir(&tree.root).await.unwrap();
	let DirRepr::Native(handle) = &root.repr else {
		panic!("a native root");
	};
	let rel = format!("{}/{}", tree.sub_name, tree.decoy_name);
	let mut scratch = native::Scratch::default();
	let opened = native::open_beneath_walking(&mut scratch, handle, rel.as_bytes(), false);
	assert_eq!(tree.swapped(), Some(seam::Open::Checked), "the swap ran before the checked open");
	let fd = opened.expect("the file below the directory renamed into place opens");
	let mut text = String::new();
	std::io::Read::read_to_string(&mut std::fs::File::from(fd), &mut text).unwrap();
	assert_eq!(text, "needle outside\n", "not read from the directory renamed into place");
}

/// A fresh directory holding `<name>/inside.txt` for the checked-open rows,
/// and that `name`, which no other test's hook or bend names.
#[cfg(target_os = "linux")]
fn checked_tree(tag: &str) -> (TempDir, String) {
	let tmp = TempDir::new(tag);
	let name = format!("sub-{}", tmp.0.file_name().unwrap().to_string_lossy());
	tmp.write(&format!("{name}/inside.txt"), b"inside");
	(tmp, name)
}

/// Opens the directory `name` of the directory at `root` through the
/// component walk's checked open, as a kernel without `openat2` opens it.
#[cfg(target_os = "linux")]
async fn open_checked(s: &mut Session, root: &Path, name: &str) -> io::Result<Dir> {
	let root = s.open_dir(root).await.unwrap();
	let DirRepr::Native(handle) = &root.repr else {
		panic!("a native root");
	};
	let mut scratch = native::Scratch::default();
	let fd = native::open_beneath_walking(&mut scratch, handle, name.as_bytes(), true)?;
	Ok(Dir { repr: DirRepr::Native(fd) })
}

/// The checked open refuses a symlink to a directory on another filesystem
/// swapped in just before the open, also when the open follows it, as
/// gVisor's did before gvisor/gvisor#14786: the look after the open sees the
/// symlink at the name. The other filesystem is `/dev/shm`, a tmpfs; where it
/// is the temporary directory's own, the test prints UNKNOWN.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_checked_open_refuses_a_followed_symlink_to_another_filesystem() {
	use std::{
		os::unix::fs::MetadataExt,
		sync::{Arc, atomic::AtomicBool},
	};
	let (tmp, name) = checked_tree("checked-elsewhere");
	let shm = Path::new("/dev/shm");
	let dev = |path: &Path| std::fs::metadata(path).map(|meta| meta.dev()).ok();
	if !shm.is_dir() || dev(shm) == dev(&tmp.0) {
		eprintln!("UNKNOWN: /dev/shm is no other filesystem here; the followed link was not checked");
		return;
	}
	let elsewhere = TempDir::new_in(shm, "elsewhere");
	elsewhere.write("secret.txt", b"secret");
	let (sub, parked, target) = (tmp.0.join(&name), tmp.0.join("parked"), elsewhere.0.clone());
	let swapped = Arc::new(AtomicBool::new(false));
	let ran = Arc::clone(&swapped);
	seam::bend(&name, seam::Bend::Follow);
	seam::before_checked_open(&name, move |_| {
		std::fs::rename(&sub, &parked).unwrap();
		std::os::unix::fs::symlink(&target, &sub).unwrap();
		ran.store(true, Ordering::Relaxed);
	});
	let mut s = Fs::native().session();
	let opened = open_checked(&mut s, &tmp.0, &name).await;
	assert!(swapped.load(Ordering::Relaxed), "the swap did not run");
	match opened {
		Ok(dir) => {
			let listed = names(s.list(&dir, Detail::Minimal, 0).await.unwrap());
			panic!("opened the link's target: {listed:?}");
		},
		Err(err) => assert_eq!(err.raw_os_error(), Some(libc::ELOOP), "{err:?}"),
	}
}

/// The checked open refuses a symlink at the name, there before the walk, to
/// a directory of the same filesystem outside the root, when the open follows
/// it, as gVisor's did before gvisor/gvisor#14786: the look after the open
/// sees the link (`ELOOP`; Linux's own refusal of the link is `ENOTDIR`).
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_checked_open_refuses_a_followed_symlink() {
	let (tmp, name) = checked_tree("checked-link");
	let elsewhere = TempDir::new("checked-link-target");
	elsewhere.write("secret.txt", b"secret");
	let sub = tmp.0.join(&name);
	std::fs::remove_dir_all(&sub).unwrap();
	std::os::unix::fs::symlink(&elsewhere.0, &sub).unwrap();
	seam::bend(&name, seam::Bend::Follow);
	let mut s = Fs::native().session();
	let opened = open_checked(&mut s, &tmp.0, &name).await;
	match opened {
		Ok(dir) => {
			let listed = names(s.list(&dir, Detail::Minimal, 0).await.unwrap());
			panic!("opened the link's target: {listed:?}");
		},
		Err(err) => assert_eq!(err.raw_os_error(), Some(libc::ELOOP), "{err:?}"),
	}
}

/// The checked open refuses a symlink to a directory that took the inode
/// number of the directory it replaced, also when the open follows it, as
/// gVisor's did before gvisor/gvisor#14786. Just before the open, `sub` is
/// removed, directories are made outside the root until one takes `sub`'s
/// number, and `sub` is linked to that one: the descriptor then names `sub`'s
/// old `st_dev` and `st_ino`, but the look after the open sees the link at the
/// name. Where no new directory takes the number (tmpfs never reuses one), the
/// test prints UNKNOWN: the link is refused all the same, but no number was
/// reused.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_checked_open_refuses_a_link_to_a_directory_that_took_the_old_inode_number() {
	use std::{os::unix::fs::MetadataExt, sync::Arc};
	/// Directories made outside the root in search of the freed number.
	const TRIES: usize = 256;
	let (tmp, name) = checked_tree("checked-reused");
	let outside = TempDir::new("checked-reused-outside");
	let sub = tmp.0.join(&name);
	let old = std::fs::metadata(&sub).unwrap().ino();
	let took = Arc::new(parking_lot::Mutex::new(None));
	let (slot, made) = (Arc::clone(&took), outside.0.clone());
	seam::bend(&name, seam::Bend::Follow);
	seam::before_checked_open(&name, move |_| {
		std::fs::remove_dir_all(&sub).unwrap();
		let mut reused = None;
		for i in 0..TRIES {
			let dir = made.join(format!("d{i}"));
			std::fs::create_dir(&dir).unwrap();
			if std::fs::metadata(&dir).unwrap().ino() == old {
				reused = Some(dir);
				break;
			}
		}
		let target = reused.clone().unwrap_or_else(|| made.join("d0"));
		std::fs::write(target.join("secret.txt"), "secret").unwrap();
		std::os::unix::fs::symlink(&target, &sub).unwrap();
		*slot.lock() = Some(reused.is_some());
	});
	let mut s = Fs::native().session();
	let opened = open_checked(&mut s, &tmp.0, &name).await;
	let reused = (*took.lock()).expect("the swap did not run");
	if !reused {
		eprintln!(
			"UNKNOWN: none of {TRIES} new directories took the inode number {old}; the link was \
			 refused with no number reused"
		);
	}
	match opened {
		Ok(dir) => {
			let listed = names(s.list(&dir, Detail::Minimal, 0).await.unwrap());
			panic!("opened the link's target, which took the number {old}: {listed:?}");
		},
		Err(err) => assert_eq!(err.raw_os_error(), Some(libc::ELOOP), "{err:?}"),
	}
}

/// A tmpfs mounted on a directory, detached on drop.
#[cfg(target_os = "linux")]
struct Mounted(std::ffi::CString);

#[cfg(target_os = "linux")]
impl Mounted {
	fn tmpfs(point: &Path) -> io::Result<Self> {
		use std::os::unix::ffi::OsStrExt;
		let point = std::ffi::CString::new(point.as_os_str().as_bytes())?;
		let (source, kind) = (c"tmpfs".as_ptr(), c"tmpfs".as_ptr());
		// SAFETY: the strings are NUL-terminated, and tmpfs reads no data.
		if unsafe { libc::mount(source, point.as_ptr(), kind, 0, std::ptr::null()) } != 0 {
			return Err(io::Error::last_os_error());
		}
		Ok(Self(point))
	}
}

#[cfg(target_os = "linux")]
impl Drop for Mounted {
	fn drop(&mut self) {
		// SAFETY: the mount point is NUL-terminated.
		unsafe { libc::umount2(self.0.as_ptr(), libc::MNT_DETACH) };
	}
}

/// The checked open accepts the root of a mount made at the name just before
/// the open, as an automount that the open mounts gives: the open enters the
/// mount, and the look after it finds the mount's root, the descriptor's
/// directory, at the name. It mounts a tmpfs, which needs root or a user and
/// mount namespace (`unshare -rm`); without either it prints UNKNOWN.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn the_checked_open_accepts_a_directory_mounted_before_the_open() {
	let (tmp, name) = checked_tree("checked-mounted");
	let probe = tmp.0.join("probe");
	std::fs::create_dir(&probe).unwrap();
	if let Err(err) = Mounted::tmpfs(&probe) {
		eprintln!("UNKNOWN: no tmpfs could be mounted ({err}); no mount was crossed");
		return;
	}
	let held = std::sync::Arc::new(parking_lot::Mutex::new(None));
	let (slot, point) = (std::sync::Arc::clone(&held), tmp.0.join(&name));
	seam::before_checked_open(&name, move |_| {
		let mount = Mounted::tmpfs(&point).expect("the tmpfs is mounted");
		std::fs::write(point.join("mounted.txt"), "mounted").expect("the mount is written");
		*slot.lock() = Some(mount);
	});
	let mut s = Fs::native().session();
	let opened = open_checked(&mut s, &tmp.0, &name).await;
	assert!(held.lock().is_some(), "the mount was not made");
	let dir = opened.expect("the mounted directory is opened");
	let listed = names(s.list(&dir, Detail::Minimal, 0).await.unwrap());
	assert_eq!(listed, [("mounted.txt".to_owned(), FileType::File)]);
}

/// A walk-relative path splits on `/`, and on Windows on `\` too, so a `..`
/// hidden behind `\` is refused there; elsewhere `\` is part of a name.
#[test]
fn walk_relative_paths_split_on_the_platform_separators() {
	assert!(check_relative(b"a/b").is_ok());
	assert!(check_relative(b"a/../b").is_err());
	for rel in [&b"a\\..\\b"[..], b"a\\.", b"a\\\\b", b"\\a"] {
		assert_eq!(check_relative(rel).is_err(), cfg!(windows), "{:?}", String::from_utf8_lossy(rel));
	}
}

/// Paths a confined call refuses as not walk-relative.
#[cfg(unix)]
const NOT_WALK_RELATIVE: [&str; 6] =
	["", "/a/b/file.txt", "a//b/file.txt", "./a/b/file.txt", "a/../a/b/file.txt", "a/b/"];

/// On Windows a path stated without following a final symlink, as the
/// listing cache stats a directory and its ignore files, has the stamp a
/// handle reports, `ChangeTime` included, also after an attribute change
/// moved `ChangeTime` away from `LastWriteTime`.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn windows_path_stamps_agree_with_handle_stamps() {
	let set_readonly = |path: &Path, readonly: bool| {
		let mut perms = std::fs::metadata(path).unwrap().permissions();
		perms.set_readonly(readonly);
		std::fs::set_permissions(path, perms).unwrap();
	};
	let tmp = TempDir::new("win-stamps");
	let file = tmp.write("root/.gitignore", b"*.log\n");
	let dir_path = tmp.0.join("root");
	std::thread::sleep(std::time::Duration::from_millis(50));
	// An attribute change moves `ChangeTime`, not `LastWriteTime`.
	set_readonly(&file, true);
	set_readonly(&dir_path, true);
	let mut s = Fs::native().session();
	let dir = s.open_dir(&dir_path).await.unwrap();
	let (_, file_by_handle) = s.open_file_at(&dir, b".gitignore", false).await.unwrap();
	let dir_by_handle = s.stat_dir(&dir).await.unwrap();
	let file_by_path = s.stat(&file, false).await.unwrap();
	let dir_by_path = s.stat(&dir_path, false).await.unwrap();
	drop(dir);
	set_readonly(&file, false);
	set_readonly(&dir_path, false);
	if file_by_handle.stamp.ctime == file_by_handle.stamp.mtime
		|| dir_by_handle.ctime == dir_by_handle.mtime
	{
		eprintln!(
			"UNKNOWN: ChangeTime did not move away from LastWriteTime on this file system; the \
			 stamps were not compared"
		);
		return;
	}
	assert_eq!(file_by_path.stamp, file_by_handle.stamp, "the file's stamps differ");
	assert_eq!(file_by_path.file_type, Some(FileType::File));
	assert_eq!(dir_by_path.stamp, dir_by_handle, "the directory's stamps differ");
	assert_eq!(dir_by_path.file_type, Some(FileType::Dir));
}

/// On Windows a stat that follows a symlink stamps its target as a handle
/// does, `ChangeTime` included, also after an attribute change moved
/// `ChangeTime` away from `LastWriteTime`; one that does not follow reports
/// the link.
#[cfg(windows)]
#[tokio::test(flavor = "multi_thread")]
async fn windows_following_stats_stamp_the_target_as_a_handle_does() {
	let tmp = TempDir::new("win-link-stamps");
	let target = tmp.write("root/target.txt", b"target");
	let link = tmp.0.join("root/link.txt");
	if let Err(err) = std::os::windows::fs::symlink_file(&target, &link) {
		eprintln!("UNKNOWN: no file symlink could be made ({err}); the stamps were not compared");
		return;
	}
	let set_readonly = |readonly: bool| {
		let mut perms = std::fs::metadata(&target).unwrap().permissions();
		perms.set_readonly(readonly);
		std::fs::set_permissions(&target, perms).unwrap();
	};
	std::thread::sleep(std::time::Duration::from_millis(50));
	// An attribute change moves `ChangeTime`, not `LastWriteTime`.
	set_readonly(true);
	let mut s = Fs::native().session();
	let dir = s.open_dir(&tmp.0.join("root")).await.unwrap();
	let (_, by_handle) = s.open_file_at(&dir, b"target.txt", false).await.unwrap();
	let followed = s.stat(&link, true).await.unwrap();
	let unfollowed = s.stat(&link, false).await.unwrap();
	drop(dir);
	set_readonly(false);
	assert_eq!(unfollowed.file_type, Some(FileType::Symlink));
	if by_handle.stamp.ctime == by_handle.stamp.mtime {
		eprintln!(
			"UNKNOWN: ChangeTime did not move away from LastWriteTime on this file system; the \
			 stamps were not compared"
		);
		return;
	}
	assert_eq!(followed.file_type, Some(FileType::File));
	assert_eq!(followed.size, 6);
	assert_eq!(followed.stamp, by_handle.stamp, "the target's stamps differ");
}

/// A listed file's open follows a symlink there only when asked to.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn open_file_at_follows_a_symlink_only_when_asked() {
	let tmp = linked_tree("file-at");
	let mut s = Fs::native().session();
	let dir = s.open_dir(&tmp.0.join("root/a/b")).await.unwrap();
	let err = s.open_file_at(&dir, b"flink", false).await.unwrap_err();
	assert_eq!(err.raw_os_error(), Some(libc::ELOOP), "{err:?}");
	let (_, info) = s.open_file_at(&dir, b"flink", true).await.unwrap();
	assert_eq!(info.size, 2);
}

/// The OS error a native open that does not follow symlinks refuses one with.
#[cfg(unix)]
const SYMLINK_REFUSED: i32 = libc::ELOOP;
/// The OS error a native open that does not follow symlinks refuses one with.
#[cfg(windows)]
const SYMLINK_REFUSED: i32 = windows_sys::Win32::Foundation::ERROR_STOPPED_ON_SYMLINK as i32;

/// Provider opens below a root, and of a listed name, refuse a final symlink
/// unless asked to follow it, with the OS error a native open refuses one
/// with (`ELOOP`, `ERROR_STOPPED_ON_SYMLINK`), and join raw names as URL
/// segments.
#[tokio::test(flavor = "multi_thread")]
async fn provider_opens_refuse_a_final_symlink() {
	let (mem, vfs) = MemFs::with_files(&[("mem://root/dir/c%20d.txt", "hello")]);
	mem.add_symlink("mem://root/dir/flink", "mem://root/dir/c%20d.txt");
	mem.add_symlink("mem://root/link", "mem://root/dir");
	let root_path = Path::new("mem://root");
	let mut s = Fs::new(&vfs, root_path).session();
	let root = s.open_dir(root_path).await.unwrap();
	assert_eq!(
		s.open_file_beneath(&root, b"dir/c d.txt")
			.await
			.unwrap()
			.1
			.size,
		5
	);
	let refused = s.open_file_beneath(&root, b"dir/flink").await.unwrap_err();
	assert_eq!(refused.raw_os_error(), Some(SYMLINK_REFUSED), "{refused:?}");
	let missing = s.open_file_beneath(&root, b"dir/none").await.unwrap_err();
	assert_eq!(missing.kind(), io::ErrorKind::NotFound, "{missing:?}");
	assert!(s.open_dir_beneath(&root, b"dir").await.is_ok());
	assert!(s.open_dir_beneath(&root, b"link").await.is_err());
	let err = s
		.open_file_beneath(&root, b"dir/../dir/c d.txt")
		.await
		.unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::InvalidInput);
	let dir = s.open_child(&root, b"dir").await.unwrap();
	let refused = s.open_file_at(&dir, b"flink", false).await.unwrap_err();
	assert_eq!(refused.raw_os_error(), Some(SYMLINK_REFUSED), "{refused:?}");
	assert_eq!(s.open_file_at(&dir, b"flink", true).await.unwrap().1.size, 5);
}

/// Directories and FIFOs are rejected as not regular, and opening a FIFO
/// does not wait for a writer.
#[tokio::test(flavor = "multi_thread")]
async fn open_file_rejects_dirs_and_special_files() {
	let tmp = TempDir::new("special");
	tmp.write("dir/x", b"");
	let fs = Fs::native();
	let mut s = fs.session();
	let dir = s.open_dir(&tmp.0).await.unwrap();
	let err = s.open_file_at(&dir, b"dir", false).await.unwrap_err();
	assert!(is_not_regular(&err), "{err:?}");
	assert!(is_not_regular(&s.open_file(&tmp.0.join("dir")).await.unwrap_err()));
	let missing = s.open_file_at(&dir, b"missing", false).await.unwrap_err();
	assert_eq!(missing.kind(), io::ErrorKind::NotFound);
	assert!(!is_not_regular(&missing));
	#[cfg(unix)]
	{
		mkfifo(&tmp.0.join("fifo"));
		assert!(is_not_regular(&s.open_file_at(&dir, b"fifo", false).await.unwrap_err()));
		assert!(is_not_regular(&s.open_file(&tmp.0.join("fifo")).await.unwrap_err()));
	}
}

/// `read_into` honours the limit, stops at the open-time size, and reads
/// size-0 files to end of file; `File::read` streams the same bytes.
#[tokio::test(flavor = "multi_thread")]
async fn read_into_honours_limit_and_open_time_size() {
	let tmp = TempDir::new("read");
	let path = tmp.write("f", b"0123456789");
	tmp.write("empty", b"");
	let fs = Fs::native();
	let mut s = fs.session();
	let dir = s.open_dir(&tmp.0).await.unwrap();
	assert_eq!(read_all(&mut s, &dir, "f", 4).await.0, b"0123");
	let (data, info) = read_all(&mut s, &dir, "f", 1 << 20).await;
	assert_eq!((data.as_slice(), info.size), (&b"0123456789"[..], 10));

	// Growth after open is not read; a file empty at open is read to EOF.
	let (mut grown, _) = s.open_file_at(&dir, b"f", false).await.unwrap();
	let (mut was_empty, info) = s.open_file_at(&dir, b"empty", false).await.unwrap();
	assert_eq!(info.size, 0);
	std::fs::write(&path, b"0123456789abcdef").unwrap();
	std::fs::write(tmp.0.join("empty"), b"late").unwrap();
	let mut buf = b"stale".to_vec();
	grown.read_into(&mut buf, u64::MAX).await.unwrap();
	assert_eq!(buf, b"0123456789");
	was_empty.read_into(&mut buf, u64::MAX).await.unwrap();
	assert_eq!(buf, b"late");

	let (mut file, _) = s.open_file(&path).await.unwrap();
	let mut streamed = Vec::new();
	let mut chunk = [0u8; 4];
	loop {
		let n = file.read(&mut chunk).await.unwrap();
		if n == 0 {
			break;
		}
		streamed.extend_from_slice(&chunk[..n]);
	}
	assert_eq!(streamed, b"0123456789abcdef");
	assert_eq!(read_all(&mut s, &dir, "f", 0).await.0, b"");
}

/// Short reads continue until the open-time size, without a confirming
/// zero-length read once it is reached; size 0 reads until a zero-length
/// read.
#[test]
fn read_into_short_reads() {
	let source = b"abcdefghij";
	for (size, want_calls) in [(10, 4), (0, 5)] {
		let mut calls = 0;
		let mut buf = Vec::new();
		fill(&mut buf, size, u64::MAX, |buf, end| {
			calls += 1;
			let start = buf.len();
			let n = (end - start).min(3).min(source.len() - start);
			buf.extend_from_slice(&source[start..start + n]);
			Ok(n)
		})
		.unwrap();
		assert_eq!(buf, source, "size {size}");
		assert_eq!(calls, want_calls, "size {size}");
	}
	let mut buf = Vec::new();
	let mut interrupted = false;
	fill(&mut buf, 10, 6, |buf, end| {
		if !interrupted {
			interrupted = true;
			return Err(io::ErrorKind::Interrupted.into());
		}
		let start = buf.len();
		buf.extend_from_slice(&source[start..end]);
		Ok(end - start)
	})
	.unwrap();
	assert_eq!(buf, b"abcdef");
}

/// A size the allocator refuses fails the read with `OutOfMemory`, as
/// `std::fs::read` fails, instead of aborting the process; nothing is read.
#[test]
fn a_size_the_allocator_refuses_fails_with_out_of_memory() {
	let mut buf = Vec::new();
	let err =
		fill(&mut buf, 1 << 62, u64::MAX, |_, _| panic!("read before the reservation")).unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::OutOfMemory, "{err:?}");
	assert!(buf.is_empty());
}

/// A 1 PiB sparse file, a size the allocator refuses (beyond the address
/// space), fails `read_into` with `OutOfMemory`, and the session reads the
/// next file as before.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread")]
async fn reading_a_sparse_file_beyond_the_address_space_fails_with_out_of_memory() {
	let tmp = TempDir::new("huge");
	tmp.write("small", b"small");
	let huge = std::fs::File::create(tmp.0.join("huge")).unwrap();
	if let Err(err) = huge.set_len(1 << 50) {
		eprintln!(
			"UNKNOWN: no 1 PiB sparse file on this filesystem ({err}); the read was not checked"
		);
		return;
	}
	drop(huge);
	let mut s = Fs::native().session();
	let dir = s.open_dir(&tmp.0).await.unwrap();
	let (mut file, info) = s.open_file_at(&dir, b"huge", false).await.unwrap();
	assert_eq!(info.size, 1 << 50);
	let mut buf = Vec::new();
	let err = file.read_into(&mut buf, u64::MAX).await.unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::OutOfMemory, "{err:?}");
	assert_eq!(read_all(&mut s, &dir, "small", u64::MAX).await.0, b"small");
}

/// Pseudo files report size 0 yet have contents.
#[cfg(target_os = "linux")]
#[tokio::test(flavor = "multi_thread")]
async fn read_into_reads_proc_pseudo_files() {
	let mut s = Fs::native().session();
	let (mut file, info) = s.open_file(Path::new("/proc/self/status")).await.unwrap();
	assert_eq!(info.size, 0);
	let mut buf = Vec::new();
	file.read_into(&mut buf, 1 << 20).await.unwrap();
	assert!(buf.starts_with(b"Name:"), "{}", String::from_utf8_lossy(&buf));
}

/// Stats follow symlinks only when asked; identities agree between path and
/// handle and across a symlink.
#[tokio::test(flavor = "multi_thread")]
async fn stat_and_identify() {
	let tmp = TempDir::new("stat");
	tmp.write("d/f", b"abc");
	let fs = Fs::native();
	let mut s = fs.session();
	let info = s.stat(&tmp.0.join("d/f"), true).await.unwrap();
	assert_eq!((info.file_type, info.size), (Some(FileType::File), 3));
	let dir = s.open_dir(&tmp.0.join("d")).await.unwrap();
	let id = s.identify(&tmp.0.join("d")).await.unwrap();
	assert!(id.native);
	assert_eq!(s.identify_dir(&dir).await.unwrap(), id);
	assert_eq!(
		s.stat_dir(&dir).await.unwrap().ino,
		s.stat(&tmp.0.join("d"), true).await.unwrap().stamp.ino
	);
	// A `.` component (fd's default `CWD/.` root) names the directory itself.
	assert_eq!(
		s.stat(&tmp.0.join("d").join("."), true)
			.await
			.unwrap()
			.file_type,
		Some(FileType::Dir)
	);
	#[cfg(unix)]
	{
		std::os::unix::fs::symlink(tmp.0.join("d"), tmp.0.join("l")).unwrap();
		assert_eq!(s.stat(&tmp.0.join("l"), false).await.unwrap().file_type, Some(FileType::Symlink));
		assert_eq!(s.stat(&tmp.0.join("l"), true).await.unwrap().file_type, Some(FileType::Dir));
		assert_eq!(s.identify(&tmp.0.join("l")).await.unwrap(), id);
	}
	assert_eq!(
		s.stat(&tmp.0.join("missing"), true)
			.await
			.unwrap_err()
			.kind(),
		io::ErrorKind::NotFound
	);
}

#[tokio::test(flavor = "multi_thread")]
async fn join_host_paths() {
	let root = Path::new("/r");
	assert_eq!(Fs::native().join(root, b""), root);
	assert_eq!(Fs::native().join(root, b"a b/c"), root.join("a b").join("c"));
}

/// Provider listings and reads mirror native ones; raw names round-trip
/// through `Fs::join` as percent-encoded URL segments.
#[tokio::test(flavor = "multi_thread")]
async fn provider_lists_and_reads_url_trees() {
	let (mem, vfs) = MemFs::with_files(&[
		("mem://root/a%20b.txt", "hello"),
		("mem://root/dir/c.txt", "0123456789"),
	]);
	mem.add_symlink("mem://root/link", "mem://root/dir");
	mem.add_fifo("mem://root/fifo");
	let root = Path::new("mem://root");
	let fs = Fs::new(&vfs, root);
	assert!(!fs.is_native());
	let mut s = fs.session();
	let dir = s.open_dir(root).await.unwrap();
	let want = [
		("a b.txt".to_owned(), FileType::File),
		("dir".to_owned(), FileType::Dir),
		("link".to_owned(), FileType::Symlink),
	];
	assert_eq!(names(s.list(&dir, Detail::Minimal, 0).await.unwrap()), want);
	let listing = s.list(&dir, Detail::Full, 0).await.unwrap();
	let a = listing
		.records()
		.iter()
		.find(|r| listing.name(r) == b"a b.txt")
		.unwrap();
	assert_eq!(a.size, Some(5));
	assert!(a.mtime.is_some());

	let joined = fs.join(root, b"a b.txt");
	assert_eq!(joined, Path::new("mem://root/a%20b.txt"));
	assert_eq!(fs.join(root, b"dir/c.txt"), Path::new("mem://root/dir/c.txt"));
	let (mut file, info) = s.open_file(&joined).await.unwrap();
	assert_eq!(info.size, 5);
	let mut buf = Vec::new();
	file.read_into(&mut buf, 1 << 20).await.unwrap();
	assert_eq!(buf, b"hello");
	file.read_into(&mut buf, 3).await.unwrap();
	assert_eq!(buf, b"hel");
	assert_eq!(read_all(&mut s, &dir, "a b.txt", 2).await.0, b"he");

	assert!(is_not_regular(&s.open_file_at(&dir, b"dir", false).await.unwrap_err()));
	assert!(is_not_regular(&s.open_file_at(&dir, b"fifo", false).await.unwrap_err()));
	assert!(s.open_child(&dir, b"link").await.is_err());
	let child = s.open_child(&dir, b"dir").await.unwrap();
	let (data, _) = read_all(&mut s, &child, "c.txt", 4).await;
	assert_eq!(data, b"0123");
	let stamp = s.stat_dir(&child).await.unwrap();
	assert!(!s.stable_stamps(&child, &stamp));
	assert_eq!(
		s.stat(Path::new("mem://root/link"), false)
			.await
			.unwrap()
			.file_type,
		Some(FileType::Symlink)
	);
	let id = s.identify(Path::new("mem://root/link")).await.unwrap();
	assert!(!id.native);
	assert_eq!(s.identify_dir(&child).await.unwrap(), id);
}

/// Provider names that are not one path component fail the listing.
#[tokio::test(flavor = "multi_thread")]
async fn provider_rejects_invalid_entry_names() {
	let (_mem, vfs) = MemFs::with_files(&[("mem://bad/x%2Fy", "")]);
	let fs = Fs::Provider(vfs);
	let mut s = fs.session();
	let dir = s.open_dir(Path::new("mem://bad")).await.unwrap();
	let err = s.list(&dir, Detail::Minimal, 0).await.unwrap_err();
	assert_eq!(err.kind(), io::ErrorKind::InvalidData);
}

/// A directory from one filesystem kind is refused by another's session.
#[tokio::test(flavor = "multi_thread")]
async fn sessions_refuse_foreign_dirs() {
	let tmp = TempDir::new("foreign");
	let (_mem, vfs) = MemFs::with_files(&[("mem://r/a", "")]);
	let mut native = Fs::native().session();
	let mut provider = Fs::Provider(vfs).session();
	let host_dir = native.open_dir(&tmp.0).await.unwrap();
	let mem_dir = provider.open_dir(Path::new("mem://r")).await.unwrap();
	assert!(native.list(&mem_dir, Detail::Minimal, 0).await.is_err());
	assert!(provider.open_file_at(&host_dir, b"a", false).await.is_err());
}

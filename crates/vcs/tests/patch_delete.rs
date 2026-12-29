use std::{fs, path::Path, process::Command};

use omp_vcs::{
	git::GitRepo,
	types::{ApplyOptions, CommitOptions, DiffOptions, HunkSelection, HunkSpec},
};
use tempfile::TempDir;

const BINARY: &[u8] = b"\0one\xff\n";
const EDITED_BINARY: &[u8] = b"\0one\xff\nmine\n";

fn run(dir: &Path, args: &[&str]) -> std::process::Output {
	Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.expect("run git")
}

fn git(dir: &Path, args: &[&str]) -> String {
	let output = run(dir, args);
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout).expect("git output is UTF-8")
}

/// A repository with `a.txt` and `gone` committed, and the patch that changes
/// the first and deletes the second. With `reverse`, the patch creates `gone`
/// instead, so its reverse is the deletion.
fn deletion(content: &[u8], reverse: bool) -> (TempDir, String) {
	let temp = tempfile::tempdir().expect("tempdir");
	let root = temp.path();
	git(root, &["init", "-q"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("core.autocrlf", "false"),
	] {
		git(root, &["config", key, value]);
	}
	fs::write(root.join("a.txt"), "one\n").expect("write a.txt");
	fs::write(root.join("gone"), content).expect("write gone");
	git(root, &["add", "-A"]);
	git(root, &["commit", "-qm", "base"]);
	fs::write(root.join("a.txt"), "two\n").expect("change a.txt");
	fs::remove_file(root.join("gone")).expect("delete gone");
	git(root, &["add", "-A"]);
	let deleted = git(root, &["write-tree"]);
	let (old, new) = if reverse {
		(deleted.trim(), "HEAD")
	} else {
		("HEAD", deleted.trim())
	};
	let patch = git(root, &["diff", "--no-ext-diff", "--binary", old, new]);
	git(root, &["reset", "-q", "--hard"]);
	(temp, patch)
}

/// Write `content` to `gone`, on disk and in the index.
fn edit(root: &Path, content: &[u8]) {
	fs::write(root.join("gone"), content).expect("edit gone");
	git(root, &["add", "gone"]);
}

fn git_apply(root: &Path, patch: &str, options: &ApplyOptions) -> bool {
	fs::write(root.join(".git/test.patch"), patch).expect("write patch");
	let mut args = vec!["apply", "--check"];
	for (set, flag) in
		[(options.cached, "--cached"), (options.reverse, "--reverse"), (options.three_way, "--3way")]
	{
		if set {
			args.push(flag);
		}
	}
	args.push(".git/test.patch");
	run(root, &args).status.success()
}

fn assert_refused_untouched(root: &Path, patch: &str, options: &ApplyOptions, reason: &str) {
	let repo = GitRepo::require(root).expect("discover repo");
	let state = || {
		let gone = fs::read(root.join("gone")).ok();
		(fs::read(root.join("a.txt")).expect("read a.txt"), gone, git(root, &["ls-files", "-s"]))
	};
	let before = state();
	let checked = repo.can_apply_patch(patch, options);
	let applied = repo.apply_patch(patch, options);
	assert_eq!(state(), before, "{options:?}: {applied:?}");
	let err = applied.expect_err("refuse patch").to_string();
	assert!(err.contains("gone") && err.contains(reason), "{options:?}: {err}");
	assert!(!checked.expect("check patch"), "{options:?}");
}

fn assert_deletes(root: &Path, patch: &str, options: &ApplyOptions) {
	let repo = GitRepo::require(root).expect("discover repo");
	assert!(repo.can_apply_patch(patch, options).expect("check patch"), "{options:?}");
	repo.apply_patch(patch, options).expect("apply patch");
	if options.cached {
		assert_eq!(git(root, &["ls-files"]), "a.txt\n", "{options:?}");
	} else {
		assert!(!root.join("gone").exists(), "{options:?}");
	}
}

fn all_options() -> impl Iterator<Item = ApplyOptions> {
	(0..8).map(|bits| ApplyOptions {
		cached: bits & 1 != 0,
		reverse: bits & 2 != 0,
		three_way: bits & 4 != 0,
		..ApplyOptions::default()
	})
}

#[test]
fn deletion_keeps_a_file_with_lines_the_patch_does_not_name() {
	for options in all_options() {
		// A patch for an empty file has a header only.
		for (committed, edited, reason) in [
			("one\n", "one\nmine\n", "does not remove"),
			("one\n", "mine\none\n", "hunk at line 1 does not apply"),
			("one\n", "mine\n", "hunk at line 1 does not apply"),
			("one\n", "", "hunk at line 1 does not apply"),
			("", "mine\n", "does not remove"),
		] {
			let (temp, patch) = deletion(committed.as_bytes(), options.reverse);
			edit(temp.path(), edited.as_bytes());
			assert!(!git_apply(temp.path(), &patch, &options), "{options:?}");
			assert_refused_untouched(temp.path(), &patch, &options, reason);
		}
	}
}

/// A patch made in another repository can name a blob this one does not have.
#[test]
fn three_way_deletion_without_the_base_blob_names_the_file() {
	let (temp, patch) = deletion(b"one\n", false);
	let root = temp.path();
	let base = git(root, &["rev-parse", "--short", "HEAD:gone"]);
	let foreign = patch.replace(base.trim(), &"1".repeat(base.trim().len()));
	assert_ne!(foreign, patch);
	edit(root, b"mine\none\n");
	let options = ApplyOptions { three_way: true, ..ApplyOptions::default() };
	let err = GitRepo::require(root)
		.expect("discover repo")
		.apply_patch(&foreign, &options)
		.expect_err("refuse patch");
	assert_eq!(err.kind(), "PatchFailed");
	assert!(err.to_string().contains("cannot delete gone"), "{err}");
	assert_eq!(fs::read(root.join("gone")).expect("read gone"), b"mine\none\n");
	assert_eq!(fs::read(root.join("a.txt")).expect("read a.txt"), b"one\n");
}

#[test]
fn deletion_keeps_a_binary_file_that_changed() {
	for options in all_options() {
		let (temp, patch) = deletion(BINARY, options.reverse);
		assert!(patch.contains("GIT binary patch"), "{patch}");
		edit(temp.path(), EDITED_BINARY);
		assert!(!git_apply(temp.path(), &patch, &options), "{options:?}");
		assert_refused_untouched(temp.path(), &patch, &options, "does not match");
	}
}

#[test]
fn deletion_removes_a_file_that_did_not_change() {
	for options in all_options() {
		for content in [b"one\n".as_slice(), b"one", b"", BINARY] {
			let (temp, patch) = deletion(content, options.reverse);
			assert!(git_apply(temp.path(), &patch, &options), "{options:?}");
			assert_deletes(temp.path(), &patch, &options);
		}
	}
}

/// `/git` stages a deleted binary file from a diff without its content, which
/// names the deleted blob on the `index` line only.
#[test]
fn deletion_without_content_needs_the_blob_it_names() {
	let (temp, _) = deletion(BINARY, false);
	let root = temp.path();
	fs::remove_file(root.join("gone")).expect("delete gone");
	let repo = GitRepo::require(root).expect("discover repo");
	let diff = repo.diff_text(&DiffOptions::default()).expect("diff");
	assert!(diff.contains("Binary files a/gone and /dev/null differ"), "{diff}");
	let cached = ApplyOptions { cached: true, ..ApplyOptions::default() };

	for (edited, reason) in
		[(EDITED_BINARY, "does not remove"), (b"", "not the file the patch names")]
	{
		edit(root, edited);
		assert_refused_untouched(root, &diff, &cached, reason);
		assert_refused_untouched(root, &diff, &ApplyOptions::default(), reason);
	}

	git(root, &["reset", "-q", "--hard"]);
	let gone = HunkSelection { path: "gone".into(), hunks: HunkSpec::All };
	repo
		.stage_hunks(&[gone], Some(&diff))
		.expect("stage deletion");
	assert_eq!(git(root, &["ls-files"]), "a.txt\n");
}

#[test]
fn rename_carries_local_lines_along() {
	let (temp, _) = deletion(b"one\n", false);
	let root = temp.path();
	edit(root, b"one\nmine\n");
	let patch =
		"diff --git a/gone b/moved\nsimilarity index 100%\nrename from gone\nrename to moved\n";
	assert_deletes(root, patch, &ApplyOptions::default());
	assert_eq!(fs::read(root.join("moved")).expect("read moved"), b"one\nmine\n");
}

/// Commit `selection` from an index holding HEAD while the shared index also
/// has what `stage` adds to it. Returns the notes.
fn commit_selection(root: &Path, selection: &str, stage: impl FnOnce()) -> Vec<String> {
	let private = root.join(".git/private.index");
	fs::copy(root.join(".git/index"), &private).expect("copy index");
	stage();
	let repo = GitRepo::require(root).expect("discover repo");
	repo
		.apply_patch(selection, &ApplyOptions {
			cached: true,
			index_path: Some(private.clone()),
			..ApplyOptions::default()
		})
		.expect("select change");
	let options = CommitOptions {
		index_path: Some(private),
		expected_head: Some(git(root, &["rev-parse", "HEAD"]).trim().to_owned()),
		..CommitOptions::default()
	};
	let (_, notes) = repo
		.commit_reconciled("selected", &options, selection)
		.expect("commit selection");
	notes
}

#[test]
fn selective_commit_of_a_deletion_keeps_lines_staged_by_others() {
	let (temp, patch) = deletion(b"one\n", false);
	let root = temp.path();
	let notes = commit_selection(root, &patch, || edit(root, b"one\nmine\n"));
	assert_eq!(git(root, &["show", ":gone"]), "one\nmine\n");
	assert!(notes.iter().any(|note| note.starts_with("gone:")), "{notes:?}");
}

/// Git can neither commit nor stash an index that holds both `d` and `d/b`.
#[test]
fn selective_commit_never_leaves_a_path_both_file_and_directory() {
	for (committed, added, staged, content) in [
		("d/b", "d", "d/b", "one\nmine\n"),
		("d/b", "d", "d/b", "mine\none\n"),
		// Staged beside the selected paths, so no patch names it.
		("d/b", "d", "d/c", "mine\n"),
		("d", "d/b", "d", "one\nmine\n"),
	] {
		let (temp, _) = deletion(b"one\n", false);
		let root = temp.path();
		let write = |path: &str, content: &str| {
			let path = root.join(path);
			fs::create_dir_all(path.parent().expect("parent")).expect("create parent");
			fs::write(path, content).expect("write file");
		};
		write(committed, "one\n");
		git(root, &["add", "-A"]);
		git(root, &["commit", "-qm", "with d"]);
		git(root, &["rm", "-rq", "d"]);
		write(added, "file\n");
		git(root, &["add", "-A"]);
		let patch = git(root, &["diff", "--no-ext-diff", "--no-renames", "--cached"]);
		git(root, &["reset", "-q", "--hard"]);

		let notes = commit_selection(root, &patch, || {
			write(staged, content);
			git(root, &["add", staged]);
		});
		git(root, &["write-tree"]);
		assert_eq!(git(root, &["ls-files"]), format!("a.txt\n{staged}\ngone\n"));
		assert_eq!(git(root, &["show", &format!(":{staged}")]), content);
		assert_eq!(git(root, &["show", &format!("HEAD:{added}")]), "file\n");
		let blocked = format!("{added}: left out");
		assert!(
			notes
				.iter()
				.any(|note| note.starts_with(&blocked) && note.contains(staged)),
			"{notes:?}"
		);
	}
}

/// A rename carries lines staged in its source, so they go back there when the
/// index has no room for its target.
#[test]
fn selective_commit_of_a_blocked_rename_keeps_lines_staged_in_its_source() {
	let (temp, _) = deletion(b"one\n", false);
	let root = temp.path();
	let patch =
		"diff --git a/gone b/d/moved\nsimilarity index 100%\nrename from gone\nrename to d/moved\n";
	let notes = commit_selection(root, patch, || {
		edit(root, b"one\nmine\n");
		fs::write(root.join("d"), "mine\n").expect("write d");
		git(root, &["add", "d"]);
	});
	git(root, &["write-tree"]);
	assert_eq!(git(root, &["ls-files"]), "a.txt\nd\ngone\n");
	assert_eq!(git(root, &["show", ":gone"]), "one\nmine\n");
	for path in ["d/moved:", "gone:"] {
		assert!(notes.iter().any(|note| note.starts_with(path)), "{notes:?}");
	}
}

#[test]
fn selective_commit_of_a_new_file_accepts_lines_staged_on_top() {
	let (temp, patch) = deletion(b"one\n", true);
	let root = temp.path();
	fs::write(root.join("a.txt"), "two\n").expect("change a.txt");
	fs::remove_file(root.join("gone")).expect("delete gone");
	git(root, &["add", "-A"]);
	git(root, &["commit", "-qm", "without gone"]);
	let notes = commit_selection(root, &patch, || edit(root, b"one\nmine\n"));
	assert_eq!(git(root, &["show", ":gone"]), "one\nmine\n");
	assert!(notes.is_empty(), "{notes:?}");
}

#[test]
fn selective_commit_of_a_new_gitlink_accepts_the_same_commit_staged() {
	let (temp, _) = deletion(b"one\n", false);
	let root = temp.path();
	let commit = git(root, &["rev-parse", "HEAD"]);
	let entry = format!("160000,{},vendor", commit.trim());
	let stage = || {
		git(root, &["update-index", "--add", "--cacheinfo", &entry]);
	};
	stage();
	let patch = git(root, &["diff", "--no-ext-diff", "--cached"]);
	assert!(patch.contains("new file mode 160000"), "{patch}");
	git(root, &["reset", "-q", "--hard"]);
	let notes = commit_selection(root, &patch, stage);
	assert!(notes.is_empty(), "{notes:?}");
	assert_eq!(git(root, &["diff", "--cached", "--name-only"]), "");
}

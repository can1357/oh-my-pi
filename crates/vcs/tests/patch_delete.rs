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
		for committed in ["one\n", ""] {
			let (temp, patch) = deletion(committed.as_bytes(), options.reverse);
			edit(temp.path(), format!("{committed}mine\n").as_bytes());
			assert!(!git_apply(temp.path(), &patch, &options), "{options:?}");
			assert_refused_untouched(temp.path(), &patch, &options, "does not remove");
		}
	}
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

	edit(root, EDITED_BINARY);
	assert_refused_untouched(root, &diff, &cached, "does not remove");
	assert_refused_untouched(root, &diff, &ApplyOptions::default(), "does not remove");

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

/// Commit `selection` from an index holding HEAD while the shared index has
/// `staged` at `gone`. Returns the notes and what the shared index has after.
fn commit_selection(root: &Path, selection: &str, staged: &[u8]) -> (Vec<String>, String) {
	let private = root.join(".git/private.index");
	fs::copy(root.join(".git/index"), &private).expect("copy index");
	edit(root, staged);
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
	(notes, git(root, &["show", ":gone"]))
}

#[test]
fn selective_commit_of_a_deletion_keeps_lines_staged_by_others() {
	let (temp, patch) = deletion(b"one\n", false);
	let (notes, staged) = commit_selection(temp.path(), &patch, b"one\nmine\n");
	assert_eq!(staged, "one\nmine\n");
	assert!(notes.iter().any(|note| note.starts_with("gone:")), "{notes:?}");
}

#[test]
fn selective_commit_of_a_new_file_accepts_lines_staged_on_top() {
	let (temp, patch) = deletion(b"one\n", true);
	let root = temp.path();
	fs::write(root.join("a.txt"), "two\n").expect("change a.txt");
	fs::remove_file(root.join("gone")).expect("delete gone");
	git(root, &["add", "-A"]);
	git(root, &["commit", "-qm", "without gone"]);
	let (notes, staged) = commit_selection(root, &patch, b"one\nmine\n");
	assert_eq!(staged, "one\nmine\n");
	assert!(notes.is_empty(), "{notes:?}");
}

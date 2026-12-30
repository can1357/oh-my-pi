//! What a selective commit leaves in the shared index.
#![cfg(unix)]

use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

use omp_vcs::{ApplyOptions, CommitOptions, git::GitRepo};
use tempfile::TempDir;

fn git(root: &Path, args: &[&str]) -> String {
	let output = Command::new("git")
		.arg("-C")
		.arg(root)
		.args(args)
		.output()
		.expect("run git");
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout).expect("UTF-8 output")
}

fn stage(root: &Path, path: &str, contents: &str) {
	let absolute = root.join(path);
	fs::create_dir_all(absolute.parent().expect("parent")).expect("mkdir");
	fs::write(absolute, contents).expect("write file");
	git(root, &["add", "--", path]);
}

/// A repository with the files `a` and `x` committed.
fn init() -> TempDir {
	let temp = tempfile::tempdir().expect("tempdir");
	let root = temp.path();
	git(root, &["init", "-q", "-b", "main"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgSign", "false"),
		("core.hooksPath", ".git/hooks"),
	] {
		git(root, &["config", key, value]);
	}
	stage(root, "a", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n");
	stage(root, "x", "old\n");
	git(root, &["commit", "-qm", "base"]);
	temp
}

fn rename_patch(hunk: &str) -> String {
	format!("diff --git a/a b/b\nsimilarity index 90%\nrename from a\nrename to b\n{hunk}")
}

/// Commit `selection` through its own index with a `pre-commit` hook running
/// `hook`, and return the notes about the shared index.
fn commit_with_hook(root: &Path, selection: &str, hook: &str) -> Vec<String> {
	let path = root.join(".git/hooks/pre-commit");
	fs::create_dir_all(path.parent().expect("hooks")).expect("mkdir");
	fs::write(&path, format!("#!/bin/sh\n{hook}\n")).expect("write hook");
	fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).expect("chmod");
	let index = root.join(".git/selection.index");
	let index_arg = format!("--index-output={}", index.display());
	git(root, &["read-tree", &index_arg, "HEAD"]);
	let repo = GitRepo::require(root).expect("open repository");
	let cached =
		ApplyOptions { cached: true, index_path: Some(index.clone()), ..Default::default() };
	repo
		.apply_patch(selection, &cached)
		.expect("apply selection");
	let options = CommitOptions {
		index_path: Some(index),
		expected_head: Some(git(root, &["rev-parse", "HEAD"]).trim().to_owned()),
		..Default::default()
	};
	let (_, notes) = repo
		.commit_reconciled("selective commit", &options, selection)
		.expect("commit");
	notes
}

#[test]
fn renamed_file_stays_committed_beside_other_staged_work() {
	// The follow-up commit is a plain one: it must not delete what the
	// selective commit renamed.
	let edit = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n";
	let add =
		"diff --git a/b b/b\nnew file mode 100644\n--- /dev/null\n+++ b/b\n@@ -0,0 +1 @@\n+new\n";
	let other = "diff --git a/x b/x\n--- a/x\n+++ b/x\n@@ -1 +1 @@\n-old\n+new\n";
	let rename = rename_patch("");
	let rename_edit = rename_patch("--- a/a\n+++ b/b\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n");
	let edited_move = "git mv a c && git show :c >c && echo 13 >>c && git add c";
	let into_directory = "git mv a t && mkdir a && git mv t a/x";
	let replaced = "git rm -qf a && mkdir a && echo new >a/x && git add a/x";
	let refilled = "git mv a c && mkdir a && echo new >a/z && git add a/z";
	let swapped = "git mv b a && mkdir b && echo new >b/z && git add b/z";
	let remove = "diff --git a/a b/a\ndeleted file mode 100644\n--- a/a\n+++ /dev/null\n@@ -1,12 \
	              +0,0 @@\n-1\n-2\n-3\n-4\n-5\n-6\n-7\n-8\n-9\n-10\n-11\n-12\n";
	let emptied = "git rm -qf b && mkdir b && echo new >b/z && git add b/z";
	let mut wrong = Vec::new();
	// Selection, hook, paths with other staged work (`-` deletes, `+` changes
	// only the last line of `a`), then what is staged after the commit, the
	// noted paths, and the next commit.
	for (selection, hook, staged, left, noted, next) in [
		(edit, "git mv a c", "a", "A a", "a", "a c x"),
		(edit, edited_move, "a", "A a", "a", "a c x"),
		(edit, "git mv a c", "-a", "", "a", "c x"),
		(edit, "git mv a c", "a c", "A a M c", "a c", "a c x"),
		(edit, "git rm -qf a", "a", "A a", "a", "a x"),
		(add, "git mv b c", "b", "A b", "b", "a b c x"),
		(&rename_edit, "true", "a", "A a", "a", "a b x"),
		(&rename_edit, "git mv b c", "a", "A a", "a", "a c x"),
		(&rename, "git mv b c", "b", "A b", "b", "b c x"),
		(other, edited_move, "a", "A a", "a", "a c x"),
		// Both cannot be staged at once: a note names the committed file.
		(edit, into_directory, "a", "A a D a/x", "a a/x", "a x"),
		(edit, replaced, "a", "A a D a/x", "a a/x", "a x"),
		(&rename_edit, "mkdir a && git mv b a/x", "a", "A a D a/x", "a a/x", "a x"),
		(edit, "git mv a c", "a c/y", "A a D c A c/y", "a c", "a c/y x"),
		// The rename applies to the other work, but has no room for it.
		(edit, "git mv a c", "+a c/y", "A a D c A c/y", "a c", "a c/y x"),
		(&rename_edit, "git mv b c", "+a c/y", "A a D c A c/y", "a c", "a c/y x"),
		(edit, refilled, "+a c/y", "A a D a/z D c A c/y", "a a/z c", "a c/y x"),
		(&rename_edit, "git mv x a", "+a x b/y", "M a D b A b/y A x", "a x b", "a b/y x"),
		(&rename_edit, emptied, "+a", "A a", "a", "a b/z x"),
		// The hook moves a file onto a path that is already kept.
		(&rename_edit, "git mv b a", "a", "M a", "a", "a x"),
		(&rename_edit, swapped, "a", "M a", "a", "a b/z x"),
		(remove, "git mv x a", "a", "M a", "a", "a"),
		(remove, "git mv x a", "a x", "M a A x", "a x", "a x"),
	] {
		let temp = init();
		let root = temp.path();
		let mut entries = vec!["ls-files", "--stage", "--"];
		for path in staged.split(' ') {
			if let Some(path) = path.strip_prefix('-') {
				git(root, &["rm", "-q", "--cached", path]);
				entries.push(path);
			} else if let Some(path) = path.strip_prefix('+') {
				stage(root, path, "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\ntheirs\n");
				entries.push(path);
			} else {
				stage(root, path, &format!("their {path}\n"));
				entries.push(path);
			}
		}
		let work = git(root, &entries);
		// The hook gets a checkout of its own index, as the worktree holds
		// the other work.
		let hook = format!(
			"export GIT_DIR=$PWD/.git GIT_WORK_TREE=$PWD/.git/checkout && mkdir $GIT_WORK_TREE && cd \
			 $GIT_WORK_TREE && git checkout-index -a && {hook}"
		);
		let notes = commit_with_hook(root, selection, &hook);
		let work_left = git(root, &entries);
		let words = |args: &[&str]| {
			let output = git(root, args);
			output.split_whitespace().collect::<Vec<_>>().join(" ")
		};
		let status = words(&["diff", "--cached", "--no-ext-diff", "--name-status", "--no-renames"]);
		let paths: Vec<_> = notes
			.iter()
			.filter_map(|note| Some(note.split_once(':')?.0))
			.collect();
		// If git refuses the index, HEAD stays and the comparison fails.
		Command::new("git")
			.arg("-C")
			.arg(root)
			.args(["commit", "-q", "--no-verify", "--allow-empty", "-m", "next"])
			.output()
			.expect("run git commit");
		let committed = words(&["ls-tree", "-r", "--name-only", "HEAD"]);
		if (status.as_str(), paths.join(" ").as_str(), committed.as_str()) != (left, noted, next)
			|| work_left != work
		{
			wrong.push(format!(
				"{selection}{hook}, {staged}: {status} | {paths:?} | {committed} | {work_left}"
			));
		}
	}
	assert!(wrong.is_empty(), "{wrong:#?}");
}

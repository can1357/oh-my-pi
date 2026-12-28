use std::{fs, path::Path, process::Command};

use omp_vcs::{git::GitRepo, types::DiffOptions};
use tempfile::TempDir;

fn git(dir: &Path, args: &[&str]) -> String {
	let output = Command::new("git")
		.arg("-C")
		.arg(dir)
		.args(args)
		.output()
		.unwrap();
	assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
	String::from_utf8(output.stdout).unwrap()
}

fn against_head() -> DiffOptions {
	DiffOptions { base: Some("HEAD".into()), ..DiffOptions::default() }
}

/// `None` when git has no reftable support.
fn reftable_fixture() -> Option<TempDir> {
	let usage = Command::new("git").args(["init", "-h"]).output().unwrap();
	if !String::from_utf8_lossy(&usage.stdout).contains("--ref-format") {
		eprintln!("skipping reftable coverage: git does not support --ref-format");
		return None;
	}
	let dir = tempfile::tempdir().unwrap();
	git(dir.path(), &["init", "-q", "--ref-format=reftable"]);
	for (key, value) in [
		("user.name", "Test"),
		("user.email", "test@example.com"),
		("commit.gpgsign", "false"),
		("core.autocrlf", "false"),
	] {
		git(dir.path(), &["config", key, value]);
	}
	Some(dir)
}

/// Change only the mtime of `path`.
fn touch(path: &Path) {
	let later = std::time::SystemTime::now() + std::time::Duration::from_secs(5);
	fs::File::options()
		.write(true)
		.open(path)
		.unwrap()
		.set_modified(later)
		.unwrap();
}

// With the index left unrefreshed, git can take a file that was only touched as
// the source of a copy, and omp applies a copy as a rename.
#[test]
fn reftable_patch_adds_a_file_that_copies_a_touched_one() {
	let Some(dir) = reftable_fixture() else {
		return;
	};
	let root = dir.path();
	let lines = (0..200).map(|line| format!("line {line}\n"));
	fs::write(root.join("touched"), lines.collect::<String>()).unwrap();
	fs::write(root.join("moved"), "moved\n".repeat(64)).unwrap();
	git(root, &["add", "."]);
	git(root, &["commit", "-qm", "files"]);
	fs::copy(root.join("touched"), root.join("new")).unwrap();
	git(root, &["add", "-N", "new"]);
	git(root, &["mv", "moved", "renamed"]);
	touch(&root.join("touched"));
	let repo = GitRepo::require(root).unwrap();
	// Renames stay as configured: only copies are left out.
	for (renames, shows_rename) in [("copies", true), ("false", false)] {
		git(root, &["config", "diff.renames", renames]);
		let patch = repo.diff_text(&against_head()).expect("diff");
		assert!(patch.contains("diff --git a/new b/new\nnew file mode 100644\n"), "{patch}");
		assert!(!patch.contains("touched"), "{patch}");
		assert_eq!(patch.contains("rename from moved\n"), shows_rename, "{patch}");
	}
}

#[test]
fn reftable_patch_leaves_the_index_alone_and_out_what_was_only_touched() {
	let Some(dir) = reftable_fixture() else {
		return;
	};
	let root = dir.path();
	for name in ["touched", "undone", "changed"] {
		fs::write(root.join(name), "one\n".repeat(1024)).unwrap();
	}
	git(root, &["add", "."]);
	git(root, &["commit", "-qm", "files"]);
	fs::write(root.join("undone"), "two\n".repeat(1024)).unwrap();
	git(root, &["add", "undone"]);
	fs::write(root.join("undone"), "one\n".repeat(1024)).unwrap();
	fs::write(root.join("changed"), "two\n".repeat(1024)).unwrap();
	touch(&root.join("touched"));
	let index = fs::read(root.join(".git/index")).unwrap();
	let repo = GitRepo::require(root).unwrap();
	assert!(repo.is_reftable());
	let patch = repo.diff_text(&against_head()).expect("diff");
	assert!(patch.contains("changed"), "{patch}");
	assert!(!patch.contains("touched") && !patch.contains("undone"), "{patch}");
	assert!(fs::read(root.join(".git/index")).unwrap() == index, "index was rewritten");
}

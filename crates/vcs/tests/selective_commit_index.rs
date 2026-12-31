//! What a selective commit leaves in the shared index.
#![cfg(unix)]

use std::{fs, os::unix::fs::PermissionsExt, path::Path, process::Command};

use omp_vcs::{CommitOptions, git::GitRepo};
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

/// A repository whose sparse checkout has `kept` but not `away` and `far`.
fn init_sparse(index_mode: &str) -> TempDir {
	let temp = init();
	let root = temp.path();
	for (path, content) in
		[("kept/i", "i\n"), ("away/x", "x\n"), ("away/y", "y\n"), ("far/f", "f\n")]
	{
		stage(root, path, content);
	}
	git(root, &["commit", "-qm", "directories"]);
	git(root, &["sparse-checkout", "init", "--cone", index_mode]);
	git(root, &["sparse-checkout", "set", "kept"]);
	temp
}

fn rename_patch(hunk: &str) -> String {
	format!("diff --git a/a b/b\nsimilarity index 90%\nrename from a\nrename to b\n{hunk}")
}

fn pure_rename(from: &str, to: &str) -> String {
	format!(
		"diff --git a/{from} b/{to}\nsimilarity index 100%\nrename from {from}\nrename to {to}\n"
	)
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
	// Applied by git, which reads the source of each rename as it was before
	// the whole patch.
	let patch = root.join(".git/selection.patch");
	fs::write(&patch, selection).expect("write patch");
	let output = Command::new("git")
		.current_dir(root)
		.env("GIT_INDEX_FILE", &index)
		.args(["apply", "--cached", "--allow-empty"])
		.arg(&patch)
		.output()
		.expect("run git apply");
	assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
	let options = CommitOptions {
		index_path: Some(index),
		expected_head: Some(git(root, &["rev-parse", "HEAD"]).trim().to_owned()),
		allow_empty: selection.is_empty(),
		..Default::default()
	};
	let (_, notes) = repo
		.commit_reconciled("selective commit", &options)
		.expect("commit");
	notes
}

#[test]
fn hook_edit_reaches_other_work_staged_at_a_renamed_path() {
	let temp = init();
	let root = temp.path();
	git(root, &["mv", "a", "b"]);
	stage(root, "b", "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\ntheirs\n");
	let hook = "git show :b | sed 's/^2$/two/' >b && git add b";
	let notes = commit_with_hook(root, &rename_patch(""), hook);
	// Without the hook's change the next commit would revert it.
	assert_eq!(git(root, &["show", ":b"]), "1\ntwo\n3\n4\n5\n6\n7\n8\n9\n10\n11\ntheirs\n");
	assert!(matches!(&notes[..], [note] if note.starts_with("b: ")), "{notes:?}");
}

#[test]
fn staged_work_is_not_rewritten_by_the_merge_driver_of_the_file() {
	let edit = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n 1\n-2\n+agent\n 3\n";
	let same_line = "1\nuser\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n";
	let other_line = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\nuser\n";
	let binary = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n\0\n";
	for (attribute, theirs) in [
		("merge=union", same_line),
		("merge=overwrite", same_line),
		("-merge", other_line),
		("text", binary),
	] {
		let temp = init();
		let root = temp.path();
		git(root, &["config", "merge.overwrite.driver", "cp %B %A"]);
		stage(root, ".gitattributes", &format!("a {attribute}\n"));
		git(root, &["commit", "-qm", "attributes"]);
		stage(root, "a", theirs);
		let notes = commit_with_hook(root, edit, "true");
		assert_eq!(git(root, &["show", ":a"]), theirs, "{attribute}");
		assert!(matches!(&notes[..], [note] if note.starts_with("a: ")), "{attribute}: {notes:?}");
	}
}

#[test]
fn attributes_in_a_collapsed_directory_keep_staged_work_from_being_merged() {
	let old = "1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n11\n12\n";
	let (theirs, agent) = (old.replace("12", "user"), old.replacen('1', "agent", 1));
	let merged = agent.replace("12", "user");
	let attributes = "away/.gitattributes";
	let set = |path: &str, content: &str| {
		format!(
			"b=$(printf '{}' | git hash-object -w --stdin) && git update-index --add --cacheinfo \
			 100644,$b,{path}",
			content.replace('\n', "\\n")
		)
	};
	let edit = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n";
	let change = set("away/deep/x", &agent);
	// Attributes in the parent commit, staged ones, committed ones, then what is
	// left staged. The staged ones count.
	for (before, staged, committed, left) in [
		("x -merge\n", None, None, &theirs),
		("x binary\n", None, None, &theirs),
		("x text\n", None, None, &merged),
		("x text\n", Some("x -merge\n"), None, &theirs),
		("x -merge\n", Some("x text\n"), None, &merged),
		("x text\n", None, Some("x -merge\n"), &merged),
		("x -merge\n", None, Some("x text\n"), &theirs),
	] {
		for index_mode in ["", "--no-sparse-index", "--sparse-index"] {
			let case = format!("{before}{staged:?} {committed:?} {index_mode}");
			let temp = init();
			let root = temp.path();
			for (path, content) in [("kept/i", "i\n"), (attributes, before), ("away/deep/x", old)] {
				stage(root, path, content);
			}
			git(root, &["commit", "-qm", "directories"]);
			stage(root, "away/deep/x", &theirs);
			if let Some(staged) = staged {
				stage(root, attributes, staged);
			}
			if !index_mode.is_empty() {
				git(root, &["sparse-checkout", "set", "--cone", index_mode, "kept"]);
				git(root, &["sparse-checkout", "reapply", index_mode]);
			}
			let collapsed = git(root, &["ls-files", "--sparse"]).contains("away/\n");
			assert_eq!(collapsed, index_mode == "--sparse-index", "{case}");
			let hook = committed.map_or_else(
				|| change.clone(),
				|committed| format!("{change} && {}", set(attributes, committed)),
			);

			let notes = commit_with_hook(root, edit, &hook);

			assert_eq!(git(root, &["show", ":away/deep/x"]), *left, "{case}");
			assert!(notes.iter().any(|note| note.starts_with("away/deep/x: ")), "{case}: {notes:?}");
		}
	}
}

#[test]
fn staged_work_is_merged_without_renormalizing_it() {
	let edit = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n-1\r\n+agent\r\n 2\r\n 3\r\n";
	let base = "1\r\n2\r\n3\r\n4\r\n5\r\n6\r\n7\r\n8\r\n9\r\n10\r\n11\r\n12\r\n";
	for (attributes, config) in [
		("a text=auto\n", &[][..]),
		("a text eol=lf\n", &[]),
		("a text eol=crlf\n", &[]),
		("a filter=broken\n", &[
			("filter.broken.clean", "false"),
			("filter.broken.smudge", "false"),
			("filter.broken.required", "true"),
		]),
		("", &[("core.autocrlf", "input"), ("core.safecrlf", "true")]),
	] {
		for renormalize in [None, Some("false"), Some("true")] {
			let temp = init();
			let root = temp.path();
			git(root, &["config", "core.autocrlf", "false"]);
			stage(root, "a", base);
			git(root, &["commit", "-qm", "crlf"]);
			stage(root, "a", &base.replace("12", "user"));
			// Set only now, so that git stages the line endings as they are.
			fs::create_dir_all(root.join(".git/info")).expect("mkdir");
			fs::write(root.join(".git/info/attributes"), attributes).expect("write attributes");
			if let Some(renormalize) = renormalize {
				git(root, &["config", "merge.renormalize", renormalize]);
			}
			for (key, value) in config {
				git(root, &["config", key, value]);
			}
			let notes = commit_with_hook(root, edit, "true");
			let case = format!("{attributes}{config:?} {renormalize:?}");
			let committed = base.replacen('1', "agent", 1);
			assert_eq!(git(root, &["show", "HEAD:a"]), committed, "{case}");
			assert_eq!(git(root, &["show", ":a"]), committed.replace("12", "user"), "{case}");
			assert!(matches!(&notes[..], [note] if note.starts_with("a: ")), "{case}: {notes:?}");
		}
	}
}

#[test]
fn executable_bit_and_content_are_combined_even_without_merging() {
	let edit = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n 1\n-2\n+agent\n 3\n";
	let chmod = "diff --git a/a b/a\nold mode 100644\nnew mode 100755\n";
	for selection in [edit, chmod] {
		let temp = init();
		let root = temp.path();
		stage(root, ".gitattributes", "a -merge\n");
		git(root, &["commit", "-qm", "attributes"]);
		// The other half of the change is staged work.
		if selection == edit {
			git(root, &["update-index", "--chmod=+x", "a"]);
		} else {
			stage(root, "a", "theirs\n");
		}
		let notes = commit_with_hook(root, selection, "true");
		let content = if selection == edit {
			git(root, &["show", "HEAD:a"])
		} else {
			"theirs\n".to_owned()
		};
		assert_eq!(git(root, &["show", ":a"]), content);
		assert!(git(root, &["ls-files", "--stage", "a"]).starts_with("100755 "), "{selection}");
		assert!(matches!(&notes[..], [note] if note.starts_with("a: ")), "{notes:?}");
	}
}

#[test]
fn file_names_that_are_not_utf8_are_settled_as_they_are() {
	let put = |name: &str, content: &str| {
		format!(
			"blob=$(echo {content} | git hash-object -w --stdin) && printf '100644 %s\\t{name}\\n' \
			 $blob | git update-index --add --index-info"
		)
	};
	let run = |root: &Path, script: &str| {
		git(root, &["-c", &format!("alias.run=!{script}"), "run"]);
	};
	let edit = "diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n";
	let hook = put("caf\\351", "hook");
	// Hook, other staged work, then what is left staged.
	for (hook, staged, left) in [
		("true", None, ""),
		(hook.as_str(), None, ""),
		(hook.as_str(), Some("theirs"), "\"caf\\351\"\n"),
	] {
		let temp = init();
		let root = temp.path();
		run(root, &put("caf\\350", "one"));
		run(root, &put("caf\\351", "two"));
		git(root, &["commit", "-qm", "latin1"]);
		if let Some(content) = staged {
			run(root, &put("caf\\351", content));
		}
		let notes = commit_with_hook(root, edit, hook);
		let diff = ["diff", "--cached", "--no-ext-diff", "--no-renames", "--name-only"];
		assert_eq!(git(root, &diff), left, "{hook}, {staged:?}");
		assert_eq!(notes.len(), usize::from(staged.is_some()), "{notes:?}");
		assert_eq!(git(root, &["ls-files"]), "a\n\"caf\\350\"\n\"caf\\351\"\nx\n");
	}
}

#[test]
fn hook_changes_below_a_collapsed_sparse_directory_reach_the_next_commit() {
	let edit = "diff --git a/kept/i b/kept/i\n--- a/kept/i\n+++ b/kept/i\n@@ -1 +1 @@\n-i\n+new\n";
	let rename = "b=$(git rev-parse :away/x) && git update-index --force-remove away/x && git \
	              update-index --add --cacheinfo 100644,$b,away/z";
	let delete = "git update-index --force-remove away/x";
	let rewrite = "b=$(git rev-parse :far/f) && git update-index --cacheinfo 100644,$b,away/x";
	// Selection, hook, whether `away/x` has other staged work, then what stays
	// staged and what the next commit has below `away`.
	for (selection, hook, staged, left, next) in [
		(edit, rename, false, "", "away/y away/z"),
		(edit, delete, false, "", "away/y"),
		(edit, rewrite, false, "", "away/x away/y"),
		("", rename, false, "", "away/y away/z"),
		("", delete, false, "", "away/y"),
		("", rewrite, false, "", "away/x away/y"),
		(edit, rename, true, "A away/x", "away/x away/y away/z"),
		(edit, rewrite, true, "M away/x", "away/x away/y"),
	] {
		let case = format!("{selection}{hook}, {staged}");
		let temp = init_sparse("--sparse-index");
		let root = temp.path();
		if staged {
			let other = git(root, &["rev-parse", "HEAD:a"]);
			let entry = format!("100644,{},away/x", other.trim());
			git(root, &["update-index", "--cacheinfo", &entry]);
			git(root, &["sparse-checkout", "reapply", "--sparse-index"]);
		}
		let collapsed = git(root, &["ls-files", "--sparse"]);
		assert_eq!(collapsed, "a\naway/\nfar/\nkept/i\nx\n", "{case}");
		if !selection.is_empty() {
			fs::write(root.join("kept/i"), "new\n").expect("write file");
		}

		let notes = commit_with_hook(root, selection, hook);

		let noted = notes.iter().all(|note| note.starts_with("away/x: "));
		assert!(noted && notes.len() == usize::from(staged), "{case}: {notes:?}");
		let words = |args: &[&str]| {
			let output = git(root, args);
			output.split_whitespace().collect::<Vec<_>>().join(" ")
		};
		// Only the directory with a change is expanded.
		let entries = words(&["ls-files", "--sparse"]);
		assert_eq!(entries, format!("a {next} far/ kept/i x"), "{case}");
		// The files outside the checkout do not look deleted in the worktree.
		assert_eq!(git(root, &["diff", "--name-status"]), "", "{case}");
		let status = ["diff", "--cached", "--no-ext-diff", "--name-status", "--no-renames"];
		assert_eq!(words(&status), left, "{case}");

		let committed = git(root, &["rev-parse", "HEAD^{tree}"]);
		git(root, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "next"]);
		git(root, &["fsck", "--strict"]);
		assert_eq!(words(&["ls-tree", "-r", "--name-only", "HEAD", "away/"]), next, "{case}");
		if !staged {
			assert_eq!(git(root, &["rev-parse", "HEAD^{tree}"]), committed, "{case}");
		}
	}
}

#[test]
fn second_new_path_of_a_moved_file_is_seen_in_a_collapsed_directory() {
	let selection = "diff --git a/kept/i b/kept/i\ndeleted file mode 100644\n--- a/kept/i\n+++ \
	                 /dev/null\n@@ -1 +0,0 @@\n-i\ndiff --git a/kept/b b/kept/b\nnew file mode \
	                 100644\n--- /dev/null\n+++ b/kept/b\n@@ -0,0 +1 @@\n+unrelated\n";
	for index_mode in ["--sparse-index", "--no-sparse-index"] {
		let temp = init_sparse(index_mode);
		let root = temp.path();
		git(root, &["mv", "kept/i", "kept/b"]);
		let blob = git(root, &["rev-parse", ":kept/b"]);
		let entry = format!("100644,{},far/a", blob.trim());
		git(root, &["update-index", "--add", "--cacheinfo", &entry]);
		git(root, &["sparse-checkout", "reapply", index_mode]);
		let far = if index_mode == "--sparse-index" {
			"far/\n"
		} else {
			"far/a\nfar/f\n"
		};
		assert_eq!(git(root, &["ls-files", "--sparse", "far"]), far);

		let notes = commit_with_hook(root, selection, "true");

		assert_eq!(git(root, &["show", ":kept/b"]), "i\n", "{index_mode}");
		assert!(notes.len() == 1 && notes[0].starts_with("kept/b: "), "{index_mode}: {notes:?}");
		// The directory without changes stays collapsed.
		let away = if index_mode == "--sparse-index" {
			"away/\n"
		} else {
			"away/x\naway/y\n"
		};
		assert_eq!(git(root, &["ls-files", "--sparse", "away"]), away);
		git(root, &["commit", "-q", "--no-verify", "-m", "next"]);
		git(root, &["fsck", "--strict"]);
		assert_eq!(git(root, &["ls-tree", "-r", "--name-only", "HEAD", "far/"]), "far/a\nfar/f\n");
	}
}

#[test]
fn staged_edit_equal_to_another_old_file_is_not_a_move() {
	let env = |node: u32, pnpm: u32, bun: &str| format!("node={node}\npnpm={pnpm}\nbun={bun}\n");
	let (a, b, c) = (env(18, 8, "1.0"), env(20, 9, "1.1"), env(24, 11, "1.3"));
	let patch = |path: &str, old: &str, new: &str| {
		let lines = |sign: &str, text: &str| -> String {
			text.lines().map(|line| format!("{sign}{line}\n")).collect()
		};
		format!(
			"diff --git a/{path} b/{path}\n--- a/{path}\n+++ b/{path}\n@@ -1,3 +1,3 @@\n{}{}",
			lines("-", old),
			lines("+", new)
		)
	};
	let selection =
		patch("a.env", &a, &env(20, 9, "1.2")) + &patch("b.env", &b, &env(22, 10, "1.2"));
	// What is staged at `b.env`: own work, or the content of a file in a
	// directory that a sparse index keeps collapsed.
	for other in [&env(20, 9, "7.7"), &c] {
		for index_mode in ["", "--no-sparse-index", "--sparse-index"] {
			let temp = init();
			let root = temp.path();
			for (path, content) in
				[("a.env", a.as_str()), ("b.env", &b), ("far/c.env", &c), ("kept/i", "i\n")]
			{
				stage(root, path, content);
			}
			git(root, &["commit", "-qm", "settings"]);
			if !index_mode.is_empty() {
				git(root, &["sparse-checkout", "init", "--cone", index_mode]);
				git(root, &["sparse-checkout", "set", "kept"]);
			}
			let collapsed = git(root, &["ls-files", "--sparse"]).contains("far/\n");
			assert_eq!(collapsed, index_mode == "--sparse-index");
			stage(root, "a.env", &b);
			stage(root, "b.env", other);

			let notes = commit_with_hook(root, &selection, "true");

			let paths: Vec<_> = notes
				.iter()
				.filter_map(|note| Some(note.split_once(':')?.0))
				.collect();
			assert_eq!(paths, ["a.env", "b.env"], "{index_mode}");
			git(root, &["commit", "-q", "--no-verify", "-m", "next"]);
			assert_eq!(git(root, &["show", "HEAD:a.env"]), b, "{index_mode}");
			assert_eq!(git(root, &["show", "HEAD:b.env"]), *other, "{index_mode}");
		}
	}
}

#[test]
fn hook_edit_outside_the_sparse_checkout_does_not_look_deleted_in_the_worktree() {
	let temp = init_sparse("--no-sparse-index");
	let root = temp.path();
	let hook = "b=$(git rev-parse :far/f) && git update-index --cacheinfo 100644,$b,away/x";
	let notes = commit_with_hook(root, "", hook);
	assert!(notes.is_empty(), "{notes:?}");
	assert_eq!(git(root, &["show", ":away/x"]), "f\n");
	// `git commit -a` would delete the file.
	assert_eq!(git(root, &["status", "--porcelain"]), "");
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
	let two_renames = format!(
		"{rename_edit}diff --git a/x b/c\nsimilarity index 100%\nrename from x\nrename to c\n"
	);
	// Renames onto each other's paths.
	let edited = pure_rename("a", "x") + "--- a/a\n+++ b/x\n@@ -1,3 +1,3 @@\n 1\n-2\n+two\n 3\n";
	let (x_to_b, x_to_a) = (pure_rename("x", "b"), pure_rename("x", "a"));
	let (chain, swap) = (format!("{edited}{x_to_b}"), format!("{edited}{x_to_a}"));
	let cycle = format!("{edited}{}{}", pure_rename("x", "y"), pure_rename("y", "a"));
	let two_moves = format!("{rename_edit}{}", pure_rename("y", "c"));
	let replace = format!("{x_to_b}{}", add.replace("b/b", "b/x").replace("a/b", "a/x"));
	let hook_chain = "git mv x y && git mv a x";
	let hook_swap = "git mv a t && git mv x a && git mv t x";
	let pure_swap = format!("{}{x_to_a}", pure_rename("a", "x"));
	let chmod = "diff --git a/a b/a\nold mode 100644\nnew mode 100755\n";
	let relink = "ln -sf x a && git add a";
	// Changes the second line in another way than the staged work.
	let conflict = edit.replace("+two", "+agent");
	let add_conflict = "diff --git a/b b/b\nnew file mode 100644\n--- /dev/null\n+++ b/b\n@@ -0,0 \
	                    +1,12 @@\n+1\n+agent\n+3\n+4\n+5\n+6\n+7\n+8\n+9\n+10\n+11\n+12\n";
	let hook_a = "sed -i.bak 's/^7$/hook/' a && git add a";
	let hook_b = "sed -i.bak 's/^7$/hook/' b && git add b";
	let hook_move = "git mv a b && echo 13 >>b && git add b";
	let mut wrong = Vec::new();
	// Selection, hook, paths with other staged work (`-` deletes, `+` changes
	// only the last line of `a`, `*` also its second line as `rename_edit` does,
	// `from>to` is a staged `git mv`, `to=from` stages the parent's content of
	// `from` at `to`, `?` is a deletion and `git add -N`), then what is staged
	// after the commit, the noted paths, and the next commit.
	for (selection, hook, staged, left, noted, next) in [
		(edit, "git mv a c", "a", "A a", "a", "a c x"),
		(edit, edited_move, "a", "A a", "a", "a c x"),
		(edit, "git mv a c", "-a", "", "", "c x"),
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
		(&rename_edit, "git mv x a", "+a x b/y", "M a D b A b/y A x", "a b x", "a b/y x"),
		(&rename_edit, emptied, "+a", "A a", "a", "a b/z x"),
		// The other work moved with the rename, but cannot follow the hook: it
		// goes back to where it was staged.
		(&rename_edit, "git mv b c", "+a c", "A a M c", "a c", "a c x"),
		(&rename_edit, "git mv -f b x", "+a -x", "A a D x", "a x", "a"),
		(&rename_edit, "git rm -qf b", "+a", "A a", "a", "a x"),
		(&rename_edit, "echo 13 >>b && git add b", "+a", "A a", "a", "a b x"),
		(&two_renames, "git mv -f b c", "+a +x", "A a A x", "a x", "a c x"),
		// The hook moves a file onto a path that is already kept.
		(&rename_edit, "git mv b a", "a", "M a", "a", "a x"),
		(&rename_edit, swapped, "a", "M a", "a", "a b/z x"),
		(remove, "git mv x a", "a", "M a", "a", "a"),
		(remove, "git mv x a", "a x", "M a A x", "a x", "a x"),
		(other, "git mv a c", "-a c", "M c", "c", "c x"),
		(&rename, "true", "-a b", "M b", "b", "b x"),
		(&rename, "echo their b >b && git add b", "-a b", "", "", "b x"),
		// `git add -N` stages no content: only a deletion below it is kept.
		(other, "git mv a c", "-a ?c", "", "", "c x"),
		(other, "git mv a c", "-a ?a", "", "", "c x"),
		(&rename, "true", "-a ?a", "", "", "b x"),
		(&rename, "git mv b c", "-a ?a", "", "", "c x"),
		(&rename, "true", "-a ?a ?b", "", "", "b x"),
		(chmod, "true", "-a ?a", "D a", "a", "x"),
		// The rename is staged with its content change and more work on top.
		(&rename_edit, "true", "-a *b", "M b", "b", "b x"),
		(&rename_edit, "sed -i.bak s/12/theirs/ b && git add b", "-a *b", "", "", "b x"),
		// Staged as committed, or a staged `git mv` that the commit edits.
		(&rename_edit, "true", "a>b", "", "", "b x"),
		(edit, "git mv a c", "a>c", "", "", "c x"),
		(&rename_edit, "git mv b c", "a>b", "", "", "c x"),
		(&rename_edit, "git rm -qf b", "a>b", "", "", "x"),
		(&rename_edit, "git mv x a", "a>b", "", "", "a b"),
		(&rename_edit, "git show HEAD:a >a && git add a", "a>b", "", "", "a b x"),
		// The hook makes the staged move, also of a file the selection moved
		// elsewhere. A staged edit on top stays.
		(other, "git mv a b", "a>b", "", "", "b x"),
		(other, hook_move, "a>b", "", "", "b x"),
		(&rename_edit, "git mv b c", "a>c", "", "", "c x"),
		(&rename_edit, "git show HEAD:a >c && echo 13 >>c && git add c", "a>c", "", "", "b c x"),
		(other, hook_move, "a>b +b", "M b", "b", "b x"),
		// Not a move for sure when the old path is still in use.
		(&rename_edit, "true", "a>b ?a", "M b", "b", "b x"),
		(&rename_edit, "true", "a>b x>a", "A a M b D x", "a b", "a b"),
		(&cycle, "true", "a>t y>a x>y t>x", "M x", "x", "a x y"),
		// Staged edits to the old content of another file are not moves: that
		// file was edited too, only copied from a third one, or part of a circle
		// of copies.
		(&swap, "true", "x=a +a", "M a M x", "a x", "a x"),
		(&cycle, "true", "x=a a=y", "M x", "x", "a x y"),
		(&two_moves, "true", "b=a a=x x=y y=x", "A a M b M x A y", "a b y", "a b c x y"),
		// A staged `git mv` onto a path that the commit changes in another way:
		// it rewrites the file there, or keeps the moved file at its old path
		// too.
		(other, "echo p >a && git add a", "a>t x>a -t", "M a D x", "a x", "a"),
		(add, "git rm -qf x && echo p >a && git add a", "a>t x>a -t", "M a", "a", "a b"),
		(edit, "cp a c && echo 13 >>c && git add c", "a>c", "D a M c", "a c", "c x"),
		// The selection conflicts with the staged work, the hook's change does
		// not.
		(&conflict, hook_a, "*a", "M a", "a", "a x"),
		(add_conflict, hook_b, "*b", "M b", "b", "a b x"),
		// Renames onto each other's paths.
		(&chain, "true", "", "", "", "b x"),
		(&chain, "true", "c", "A c", "", "b c x"),
		(&chain, "true", "a", "A a", "a", "a b x"),
		(&chain, "true", "a x", "A a M x", "a x", "a b x"),
		(&chain, "true", "-x", "D x", "x", "b"),
		(&chain, "true", "x>b a>x", "M x", "x", "b x"),
		(&chain, "git mv x y", "c", "A c", "", "b c y"),
		(&chain, "git mv x y", "+a y", "A a M y", "a y", "a b y"),
		(&swap, "true", "", "", "", "a x"),
		(&swap, "true", "c", "A c", "", "a c x"),
		(&swap, "true", "a", "M a", "a", "a x"),
		(&swap, "true", "+a x", "M a M x", "a x", "a x"),
		(&swap, "true", "a>t x>a t>x", "M x", "x", "a x"),
		(&pure_swap, "true", "a>t x>a t>x +x", "M x", "x", "a x"),
		(&pure_swap, "true", "?x", "D x", "x", "a"),
		(&cycle, "true", "c", "A c", "", "a c x y"),
		(&cycle, "true", "a", "M a", "a", "a x y"),
		(&replace, "true", "c", "A c", "", "a b c x"),
		(add, hook_chain, "", "", "", "b x y"),
		(add, hook_chain, "c", "A c", "", "b c x y"),
		(add, hook_chain, "x", "M x", "x", "b x y"),
		(add, hook_swap, "c", "A c", "", "a b c x"),
		(add, hook_swap, "x", "M x", "x", "a b x"),
		// A file that becomes a symlink is a deletion and an addition.
		(add, relink, "c", "A c", "", "a b c x"),
		(add, relink, "a", "T a", "a", "a b x"),
	] {
		let temp = init();
		let root = temp.path();
		if selection.contains("rename from y") {
			stage(root, "y", "third\n");
			git(root, &["commit", "-qm", "third"]);
		}
		// `nobody` matches no file, so that an empty list does not match all.
		let mut entries = vec!["ls-files", "--stage", "--", "nobody"];
		for path in staged.split_whitespace() {
			if let Some((from, to)) = path.split_once('>') {
				git(root, &["mv", from, to]);
			} else if let Some((to, from)) = path.split_once('=') {
				stage(root, to, &git(root, &["show", &format!("HEAD:{from}")]));
				entries.push(to);
			} else if let Some(path) = path.strip_prefix('?') {
				git(root, &["rm", "-q", "--cached", "--ignore-unmatch", path]);
				if !root.join(path).exists() {
					fs::write(root.join(path), "promised\n").expect("write file");
				}
				git(root, &["add", "-N", path]);
			} else if let Some(path) = path.strip_prefix('*') {
				stage(root, path, "1\ntwo\n3\n4\n5\n6\n7\n8\n9\n10\n11\ntheirs\n");
				entries.push(path);
			} else if let Some(path) = path.strip_prefix('-') {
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
		git(root, &["commit", "-q", "--no-verify", "--allow-empty", "-m", "next"]);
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

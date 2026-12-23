mod common;

use std::{
	collections::BTreeMap,
	path::{Path, PathBuf},
};

use omp_edit::{
	EditMode, ModeEngine, PathRoots,
	modes::apply_patch::{ApplyPatchEngine, parse_apply_patch, parse_apply_patch_streaming},
};

fn files_under(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
	fn visit(root: &Path, current: &Path, files: &mut BTreeMap<PathBuf, Vec<u8>>) {
		for entry in std::fs::read_dir(current).expect("read fixture directory") {
			let entry = entry.expect("fixture entry");
			let path = entry.path();
			if path.is_dir() {
				visit(root, &path, files);
			} else {
				files.insert(
					path.strip_prefix(root).unwrap().to_owned(),
					std::fs::read(path).expect("read fixture file"),
				);
			}
		}
	}
	let mut files = BTreeMap::new();
	if root.exists() {
		visit(root, root, &mut files);
	}
	files
}

fn copy_tree(from: &Path, to: &Path) {
	for (relative, bytes) in files_under(from) {
		let target = to.join(relative);
		if let Some(parent) = target.parent() {
			std::fs::create_dir_all(parent).expect("create fixture parent");
		}
		std::fs::write(target, bytes).expect("copy fixture file");
	}
}

#[tokio::test]
async fn core_fixture_cases() {
	common::run_fixture("apply_patch/core.json", EditMode::ApplyPatch).await;
}

#[tokio::test]
async fn applies_all_21_portable_scenarios() {
	let mut directories = std::fs::read_dir("tests/fixtures/apply_patch/scenarios")
		.expect("scenario directory")
		.filter_map(Result::ok)
		.filter(|entry| entry.path().is_dir())
		.collect::<Vec<_>>();
	directories.sort_by_key(std::fs::DirEntry::file_name);
	assert_eq!(directories.len(), 21, "portable scenario count changed");

	let error_prefixes = ["005_", "006_", "007_", "008_", "009_", "010_", "011_", "012_", "013_"];
	for scenario in directories {
		let name = scenario.file_name().to_string_lossy().into_owned();
		let workspace = common::Workspace::new(EditMode::ApplyPatch);
		copy_tree(&scenario.path().join("input"), workspace.cwd());
		let patch =
			std::fs::read_to_string(scenario.path().join("patch.txt")).expect("scenario patch");
		let result = workspace
			.apply_raw(&patch, &common::DiskWriter::default())
			.await;
		if error_prefixes.iter().any(|prefix| name.starts_with(prefix)) {
			assert!(result.is_err(), "scenario {name} unexpectedly succeeded");
		} else if let Err(error) = result {
			panic!("scenario {name} failed: {error}");
		}
		assert_eq!(
			files_under(workspace.cwd()),
			files_under(&scenario.path().join("expected")),
			"scenario {name} final tree differs"
		);
	}
}

#[test]
fn rejects_invalid_first_line() {
	assert_eq!(
		parse_apply_patch("bad").unwrap_err().to_string(),
		"The first line of the patch must be '*** Begin Patch'"
	);
}

#[test]
fn rejects_missing_end_marker() {
	assert_eq!(
		parse_apply_patch("*** Begin Patch\nbad")
			.unwrap_err()
			.to_string(),
		"The last line of the patch must be '*** End Patch'"
	);
}

#[test]
fn parses_add_file_with_whitespace_padded_markers() {
	let parsed =
		parse_apply_patch("*** Begin Patch \n*** Add File: foo\n+hi\n *** End Patch").unwrap();
	assert_eq!(parsed.len(), 1);
	assert_eq!(parsed[0].path, "foo");
	assert_eq!(parsed[0].diff.as_deref(), Some("hi\n"));
}

#[test]
fn rejects_empty_update_file_hunk() {
	let error =
		parse_apply_patch("*** Begin Patch\n*** Update File: test.py\n*** End Patch").unwrap_err();
	assert_eq!(error.to_string(), "Line 3: Update file hunk for path 'test.py' is empty");
}

#[test]
fn parses_empty_patch() {
	assert!(
		parse_apply_patch("*** Begin Patch\n*** End Patch")
			.unwrap()
			.is_empty()
	);
}

#[test]
fn parses_full_patch_with_all_operations() {
	let parsed = parse_apply_patch(
		"*** Begin Patch\n*** Add File: add.txt\n+new\n*** Update File: old.txt\n*** Move to: \
		 moved.txt\n@@\n-old\n+changed\n*** Delete File: gone.txt\n*** End Patch",
	)
	.unwrap();
	assert_eq!(parsed.len(), 3);
	assert_eq!(parsed[1].rename.as_deref(), Some("moved.txt"));
}

#[test]
fn parses_heredoc_wrapped_patch() {
	let parsed = parse_apply_patch(
		"<<EOF\n*** Begin Patch\n*** Add File: test.txt\n+hello\n*** End Patch\nEOF",
	)
	.unwrap();
	assert_eq!(parsed[0].diff.as_deref(), Some("hello\n"));
}

#[test]
fn streaming_parser_tolerates_an_incomplete_update() {
	let parsed = parse_apply_patch_streaming("*** Begin Patch\n*** Update File: a.txt\n").unwrap();
	assert_eq!(parsed.len(), 1);
	assert_eq!(parsed[0].diff.as_deref(), Some(""));
}

#[test]
fn matcher_paths_entries_and_file_ops_follow_the_envelope() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(
			"*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+new\n*** Delete \
			 File: c.txt\n*** End Patch"
				.into(),
		),
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.paths, ["a.txt", "c.txt"]);
	assert_eq!(inspection.entries, [("a.txt".into(), "new".into()), ("b.txt".into(), "new".into())]);
	assert_eq!(inspection.file_ops.len(), 2);
	let moved = "*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+new";
	assert_eq!(inspection.sections, [
		("a.txt".into(), moved.into()),
		("c.txt".into(), "*** Delete File: c.txt".into()),
		("b.txt".into(), moved.into()),
	]);
}

#[test]
fn a_hunk_line_mentioning_the_end_marker_keeps_the_rest_of_its_section() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let body = "*** Update File: src/lib.rs\n@@\n-    // handles \"*** End Patch\" lines\n-    // \
	            Copyright 2026 Acme\n+    // handles envelope ends";
	for input in [
		format!("*** Begin Patch\n{body}\n*** End Patch"),
		format!("<<'EOF'\n*** Begin Patch\n{body}\n*** End Patch\nEOF\n"),
	] {
		let args = omp_edit::stream_json::ArgSnapshot {
			input: Some(input),
			complete: true,
			..Default::default()
		};
		let inspection = engine.inspect(&args);
		assert_eq!(inspection.sections, [("src/lib.rs".into(), body.into())]);
	}
}

#[test]
fn indented_header_text_inside_an_update_hunk_stays_in_its_section() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let body = "*** Update File: secrets.env\n@@\n *** Add File: notes.txt\n-TOKEN=1";
	let input = format!("*** Begin Patch\n{body}\n*** End Patch");
	let parsed = parse_apply_patch(&input).unwrap();
	assert_eq!(parsed.len(), 1);
	assert_eq!(parsed[0].path, "secrets.env");
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(input),
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.sections, [("secrets.env".into(), body.into())]);
}

#[test]
fn a_path_recreated_after_its_move_keeps_its_create_out_of_the_destination() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let moved = "*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+new";
	let created = "*** Add File: a.txt\n+fresh";
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(format!("*** Begin Patch\n{moved}\n{created}\n*** End Patch")),
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.sections, [
		("a.txt".into(), format!("{moved}\n{created}")),
		("b.txt".into(), moved.into()),
	]);
}

#[test]
fn a_move_destination_gets_the_added_lines_of_its_own_hunk() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(
			"*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n-old\n+new\n*** Add \
			 File: a.txt\n+fresh\n*** End Patch"
				.into(),
		),
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.entries, [
		("a.txt".into(), "new\nfresh\n".into()),
		("b.txt".into(), "new".into())
	]);
}

#[test]
fn a_created_file_is_digested_as_the_text_it_will_hold() {
	for (rows, held) in [
		(
			"+import fs from \"node:fs\";\n+\n+fs.rmSync(\"x\");",
			"import fs from \"node:fs\";\n\nfs.rmSync(\"x\");\n",
		),
		// Rows of the file that start with `+` themselves are not all of it.
		("+one\n++two", "one\n+two\n"),
		// A `+` left on every row is dropped when the file is written.
		("++one\n++two", "one\ntwo\n"),
	] {
		let create = format!("*** Add File: new.ts\n{rows}");
		let inspection = inspect_operations(&[&create]);
		assert_eq!(inspection.entries, [("new.ts".into(), held.into())], "{rows}");
	}
}

/// Inspects `operations` as one complete envelope whose paths resolve against
/// `cwd`; the home directory is its parent.
fn inspect_operations_in(cwd: &Path, operations: &[&str]) -> omp_edit::Inspection {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(format!("*** Begin Patch\n{}\n*** End Patch", operations.join("\n"))),
		complete: true,
		..Default::default()
	};
	engine.inspect_in(&args, PathRoots { cwd, home_dir: cwd.parent().unwrap() })
}

/// [`inspect_operations_in`] a `work` directory holding `a.txt`.
fn inspect_operations(operations: &[&str]) -> omp_edit::Inspection {
	let root = tempfile::tempdir().unwrap();
	let cwd = root.path().join("work");
	std::fs::create_dir(&cwd).unwrap();
	std::fs::write(cwd.join("a.txt"), "old\n").unwrap();
	inspect_operations_in(&cwd, operations)
}

fn value_of<'a>(values: &'a [(String, String)], path: &str) -> Option<&'a str> {
	values
		.iter()
		.find(|(candidate, _)| candidate == path)
		.map(|(_, text)| text.as_str())
}

#[test]
fn a_move_destination_carries_what_earlier_operations_put_in_its_source() {
	let moved = "*** Update File: a.txt\n*** Move to: b.txt";
	let later = "*** Add File: a.txt\n+later";
	for (earlier, digest) in [
		("*** Update File: a.txt\n@@\n-old\n+carried", Some("carried")),
		("*** Add File: a.txt\n+carried", Some("carried\n")),
		// Other spellings of the same source file.
		("*** Update File: ./a.txt\n@@\n-old\n+carried", Some("carried")),
		("*** Update File: src/../a.txt\n@@\n-old\n+carried", Some("carried")),
		("*** Update File: ../work/a.txt\n@@\n-old\n+carried", Some("carried")),
		("*** Update File: ~/work/a.txt\n@@\n-old\n+carried", Some("carried")),
	] {
		let inspection = inspect_operations(&[earlier, moved, later]);
		assert_eq!(
			value_of(&inspection.sections, "b.txt"),
			Some(format!("{earlier}\n{moved}").as_str())
		);
		assert_eq!(value_of(&inspection.entries, "b.txt"), digest, "{earlier}");
	}
}

#[test]
fn chained_moves_carry_the_text_to_the_last_destination() {
	let edited = "*** Update File: a.txt\n@@\n-old\n+carried";
	let first = "*** Update File: a.txt\n*** Move to: b.txt";
	let second = "*** Update File: b.txt\n*** Move to: c.txt\n@@\n-x\n+own";
	let inspection = inspect_operations(&[edited, first, second]);
	assert_eq!(
		value_of(&inspection.sections, "c.txt"),
		Some(format!("{edited}\n{first}\n{second}").as_str())
	);
	assert_eq!(value_of(&inspection.entries, "c.txt"), Some("carried\nown"));
}

#[test]
fn a_move_destination_leaves_out_text_its_source_no_longer_holds() {
	let moved = "*** Update File: a.txt\n*** Move to: b.txt";
	let inspection = inspect_operations(&[
		"*** Add File: a.txt\n+dropped",
		"*** Delete File: a.txt",
		"*** Add File: a.txt\n+kept",
		"*** Add File: src/other.txt\n+sibling",
		moved,
	]);
	assert_eq!(
		value_of(&inspection.sections, "b.txt"),
		Some(format!("*** Add File: a.txt\n+kept\n{moved}").as_str())
	);
}

/// The digest of `b.txt` after `edited` is edited and `source` moved to it,
/// where `cwd` holds `files`. `$CWD` stands for the working directory.
fn digest_moved_from(files: &[&str], edited: &str, source: &str) -> Option<String> {
	let cwd = tempfile::tempdir().unwrap();
	for file in files {
		let path = cwd.path().join(file);
		std::fs::create_dir_all(path.parent().unwrap()).unwrap();
		std::fs::write(path, "old\n").unwrap();
	}
	let [edited, source] =
		[edited, source].map(|path| path.replace("$CWD", cwd.path().to_str().unwrap()));
	let edit = format!("*** Update File: {edited}\n@@\n-old\n+carried");
	let moved = format!("*** Update File: {source}\n*** Move to: b.txt");
	let inspection = inspect_operations_in(cwd.path(), &[&edit, &moved]);
	value_of(&inspection.entries, "b.txt").map(str::to_owned)
}

#[test]
fn a_move_carries_text_written_under_another_path_that_can_name_its_source() {
	for (file, spelling) in [
		("a.txt", "$CWD/a.txt"),
		("a.txt", "file://$CWD/a.txt"),
		// A missing path is recovered to the one file whose path ends with it.
		("src/a.txt", "a.txt"),
		("deep/src/a.txt", "src/a.txt"),
		#[cfg(not(windows))]
		("src/a.txt", "src\\a.txt"),
		#[cfg(not(windows))]
		("deep/src/a.txt", "src\\a.txt"),
	] {
		for (edited, source) in [(spelling, file), (file, spelling)] {
			let digest = digest_moved_from(&[file], edited, source);
			assert_eq!(digest.as_deref(), Some("carried"), "{edited} moved as {source}");
		}
	}
	// Neither spelling is on disk; both can be recovered to one file.
	let digest = digest_moved_from(&["deep/src/a.txt"], "a.txt", "src/a.txt");
	assert_eq!(digest.as_deref(), Some("carried"));
}

#[test]
fn a_move_leaves_out_another_existing_file_whose_path_ends_the_same() {
	for (edited, source) in [("test/a.txt", "a.txt"), ("a.txt", "test/a.txt")] {
		assert_eq!(digest_moved_from(&["a.txt", "test/a.txt"], edited, source), None, "{edited}");
	}
}

#[test]
fn a_crlf_heredoc_keeps_its_envelope_markers_out_of_the_last_section() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let input =
		"<<EOF\r\n*** Begin Patch\r\n*** Add File: a.txt\r\n+hello\r\n*** End Patch\r\nEOF\r\n";
	assert_eq!(parse_apply_patch(input).unwrap()[0].path, "a.txt");
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(input.into()),
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.sections, [("a.txt".into(), "*** Add File: a.txt\r\n+hello".into())]);
}

#[test]
fn a_sections_last_row_keeps_its_trailing_spaces() {
	let engine = ApplyPatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let notes = "*** Update File: notes.md\n@@\n first\n-line  ";
	let readme = "*** Update File: README.md\n@@\n-hard break  ";
	let input = format!("*** Begin Patch\n{notes}\n{readme}\n*** End Patch");
	let parsed = parse_apply_patch(&input).unwrap();
	assert_eq!(parsed[1].diff.as_deref(), Some("@@\n-hard break  "));
	let args = omp_edit::stream_json::ArgSnapshot {
		input: Some(input),
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.sections, [
		("notes.md".into(), notes.into()),
		("README.md".into(), readme.into()),
	]);
}

#[tokio::test]
async fn streaming_preview_keeps_body_rows_in_input_order() {
	let mut workspace = common::Workspace::new(EditMode::ApplyPatch);
	workspace.config.raw_input = true;
	workspace.write("a.txt", "old one\nold two\n");
	let mut session = workspace.session();
	session.push(
		"*** Begin Patch\n*** Update File: a.txt\n@@\n-old one\n+new one\n-old two\n+new two\n",
	);
	let preview = session.preview();
	assert!(preview.streaming);
	assert_eq!(preview.files.len(), 1);
	assert_eq!(preview.files[0].diff.as_deref(), Some("@@\n-old one\n+new one\n-old two\n+new two"));
}

#[tokio::test]
async fn crlf_envelope_writes_lf_content_and_a_lf_destination_path() {
	let workspace = common::Workspace::new(EditMode::ApplyPatch);
	workspace.write("a.txt", "old\n");
	let writer = common::DiskWriter::default();
	workspace
		.apply_raw(
			"*** Begin Patch\r\n*** Update File: a.txt\r\n*** Move to: \
			 b.txt\r\n@@\r\n-old\r\n+moved\r\n*** Add File: added.txt\r\n+hello\r\n+world\r\n*** End \
			 Patch\r\n",
			&writer,
		)
		.await
		.unwrap();
	assert_eq!(workspace.read("b.txt").as_deref(), Some("moved\n"));
	assert_eq!(workspace.read("added.txt").as_deref(), Some("hello\nworld\n"));
	assert!(workspace.read("b.txt\r").is_none(), "a CR must not land in a file name");
}

#[tokio::test]
async fn crlf_streaming_preview_shows_the_rows_the_applied_file_gets() {
	let mut workspace = common::Workspace::new(EditMode::ApplyPatch);
	workspace.config.raw_input = true;
	workspace.write("a.txt", "old\n");
	let mut session = workspace.session();
	session.push("*** Begin Patch\r\n*** Update File: a.txt\r\n@@\r\n-old\r\n+moved\r\n");
	let preview = session.preview();
	assert!(preview.streaming);
	assert_eq!(preview.files[0].diff.as_deref(), Some("@@\n-old\n+moved"));
}

#[test]
fn a_move_destination_gets_text_the_payload_does_not_hold() {
	let inspection = inspect_operations(&[
		"*** Update File: a.txt\n*** Move to: b.txt",
		"*** Update File: c.txt\n@@\n-old\n+new",
	]);
	assert_eq!(inspection.unseen, ["b.txt"]);
	assert!(inspection.sections.iter().any(|(path, _)| path == "b.txt"));
}

mod common;

use omp_edit::{EditMode, ModeEngine, modes::patch::PatchEngine, stream_json::ArgSnapshot};

#[tokio::test]
async fn patch_core_fixtures() {
	common::run_fixture("patch/core.json", EditMode::Patch).await;
}

#[tokio::test]
async fn patch_keeps_trailing_spaces_in_loosely_matched_context() {
	let workspace = common::Workspace::new(EditMode::Patch);
	workspace.write("a.txt", "heading  \n        pass\n");
	workspace
		.apply_json(
			&serde_json::json!({
				"path": "a.txt",
				"edits": [{ "op": "update", "diff": "@@\n heading\n-        pass\n+    pass" }],
			}),
			&common::DiskWriter::default(),
		)
		.await
		.unwrap();
	assert_eq!(workspace.read("a.txt").as_deref(), Some("heading  \n    pass\n"));
}

#[test]
fn matcher_digest_uses_added_lines_and_whole_create_content() {
	let engine =
		PatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95, first_match: false };
	let args = ArgSnapshot {
		path: Some("a.txt".into()),
		edits: vec![
			omp_edit::stream_json::EditEntry {
				op: Some("update".into()),
				diff: Some("@@\n-old\n+new".into()),
				closed: true,
				..Default::default()
			},
			omp_edit::stream_json::EditEntry {
				op: Some("create".into()),
				rename: Some("ignored.txt".into()),
				diff: Some("whole content".into()),
				closed: true,
				..Default::default()
			},
		],
		has_edits: true,
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.paths, ["a.txt"]);
	assert_eq!(inspection.entries, [("a.txt".into(), "new\nwhole content".into())]);
	assert!(inspection.file_ops.is_empty());
}

#[tokio::test]
async fn streaming_preview_drops_an_unclosed_first_entry() {
	let workspace = common::Workspace::new(EditMode::Patch);
	workspace.write("a.txt", "old\n");
	let mut session = workspace.session();
	session.push(r#"{"path":"a.txt","edits":[{"op":"update","diff":"@@\n-old\n+new"#);
	let preview = session.preview();
	assert!(preview.streaming);
	assert!(preview.files.is_empty());
}

#[tokio::test]
async fn crlf_patch_update_and_create_write_lf_content() {
	let workspace = common::Workspace::new(EditMode::Patch);
	workspace.write("patched.txt", "one\ntwo\n");
	let writer = common::DiskWriter::default();

	workspace
		.apply_json(
			&serde_json::json!({
				"path": "patched.txt",
				"edits": [{ "op": "update", "diff": "@@\r\n-two\r\n+2\r\n" }],
			}),
			&writer,
		)
		.await
		.unwrap();
	assert_eq!(workspace.read("patched.txt").as_deref(), Some("one\n2\n"));

	workspace
		.apply_json(
			&serde_json::json!({
				"path": "created.txt",
				"edits": [{ "op": "create", "diff": "alpha\r\nbeta\r\n" }],
			}),
			&writer,
		)
		.await
		.unwrap();
	assert_eq!(workspace.read("created.txt").as_deref(), Some("alpha\nbeta\n"));
}

#[test]
fn matcher_digest_strips_carriage_returns_from_crlf_diffs() {
	let engine =
		PatchEngine { allow_fuzzy: true, fuzzy_threshold: 0.95, first_match: false };
	let args = ArgSnapshot {
		path: Some("digest.txt".into()),
		edits: vec![
			omp_edit::stream_json::EditEntry {
				op: Some("update".into()),
				diff: Some("@@\r\n-old\r\n+new\r\n".into()),
				closed: true,
				..Default::default()
			},
			omp_edit::stream_json::EditEntry {
				op: Some("create".into()),
				diff: Some("alpha\r\nbeta\r\n".into()),
				closed: true,
				..Default::default()
			},
		],
		has_edits: true,
		complete: true,
		..Default::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.entries, [("digest.txt".into(), "new\nalpha\nbeta\n".into())]);
}

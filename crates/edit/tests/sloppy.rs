mod common;

use common::{DiskWriter, Workspace, run_fixture};
use omp_edit::{
	EditMode, ModeEngine,
	files::FileCache,
	modes::sloppy::{SloppyEngine, apply::normalize_text, parse::extract_inline_sloppy_regions},
	stream_json::ArgSnapshot,
};
use serde_json::json;

#[tokio::test]
async fn apply_fixtures() {
	run_fixture("sloppy/apply.json", EditMode::Sloppy).await;
}

fn after_payload(anchor: &str, insertion: &str) -> String {
	format!("@@:open a.txt\n@@:find\n{anchor}\n@@:after\n{insertion}")
}

#[tokio::test]
async fn after_preserves_source_bytes_across_lenient_and_gap_matches() {
	let workspace = Workspace::new(EditMode::Sloppy);
	let before = "function run() {\n\tfirst(😀);  \n\tsecond();\t\n}\nnext();\n";
	workspace.write("a.txt", before);
	let input = after_payload("function run() {\n…\n    second();", "\tthird();\n");
	workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect("insert after the last matched line");
	assert_eq!(
		workspace.read("a.txt").unwrap(),
		"function run() {\n\tfirst(😀);  \n\tsecond();\t\n\tthird();\n}\nnext();\n"
	);
}

#[tokio::test]
async fn after_preserves_line_endings_and_eof_conventions() {
	for (before, expected) in [
		("anchor\nnext\n", "anchor\nadded\nnext\n"),
		("anchor\r\nnext\r\n", "anchor\r\nadded\r\nnext\r\n"),
		("anchor\n", "anchor\nadded\n"),
		("anchor", "anchor\nadded"),
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.txt", before);
		workspace
			.apply_json(
				&json!({ "input": after_payload("anchor", "added\n") }),
				&DiskWriter::default(),
			)
			.await
			.expect("line insertion");
		assert_eq!(workspace.read("a.txt").unwrap(), expected);
	}
}

#[tokio::test]
async fn after_inserts_literal_blank_lines_and_control_like_text() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "anchor\n\nnext\n");
	let insertion = "\n\t+literal <a> & \"b\"\n…\n»1\n*** End Patch\n＋kept\n\n";
	workspace
		.apply_json(&json!({ "input": after_payload("anchor", insertion) }), &DiskWriter::default())
		.await
		.expect("literal insertion");
	assert_eq!(workspace.read("a.txt").unwrap(), format!("anchor\n{insertion}\nnext\n"));

	workspace.write("a.txt", "anchor\nnext\n");
	workspace
		.apply_json(&json!({ "input": after_payload("anchor", "\n") }), &DiskWriter::default())
		.await
		.expect("one blank line is an insertion");
	assert_eq!(workspace.read("a.txt").unwrap(), "anchor\n\nnext\n");
}

#[tokio::test]
async fn a_non_header_end_line_in_a_find_is_file_text() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "a\n*** End\nb\n");
	let input = "@@:open a.txt\n@@:find\na\n*** End\nb\n@@:rep\na\nb\n";
	workspace
		.apply_raw(input, &DiskWriter::default())
		.await
		.expect("a non-header End line is ordinary file text");
	assert_eq!(workspace.read("a.txt").unwrap(), "a\nb\n");
}

#[tokio::test]
async fn after_requires_a_unique_anchor_even_when_insertions_have_identical_outcomes() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "item\nitem\n");
	let writer = DiskWriter::default();
	let input = after_payload("item", "item\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("an insertion needs a unique anchor");
	assert!(error.to_string().contains("ambiguous"));
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").unwrap(), "item\nitem\n");
}

/// The payload is the final labeled region of this diagnostic and is safe to
/// resend verbatim through the end of the message.
fn copy_ready_payload(message: &str, opener: &str) -> String {
	let start = message.find(opener).expect("pathful copy-ready opener");
	message[start..].to_owned()
}

#[tokio::test]
async fn no_match_correction_resends_verbatim() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "const RUNNER = compute(1);\nkeep();\n");
	let writer = DiskWriter::default();
	let input = "@@:open a.txt\n@@:find\nconst RUNNER = computeValue(1);\n@@:rep\nconst RUNNER = \
	             compute(2);\n";
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("anchor drifted past the fuzzy edit limit");
	let message = error.to_string();
	let input = copy_ready_payload(&message, "@@:open a.txt");
	workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect("the correction applies as handed back");
	assert_eq!(workspace.read("a.txt").unwrap(), "const RUNNER = compute(2);\nkeep();\n");
}

#[tokio::test]
async fn a_multi_line_correction_keeps_every_line_and_resends_verbatim() {
	for (before, find, rep, after) in [
		// Each line drifted: all of them are corrected, not only the closest.
		(
			"\tlet a = one(1);\n\tlet b = two(2);\nend();\n",
			"let a = one(9);\nlet b = two(9);\n",
			"\tlet a = 1;\n\tlet b = 2;\n",
			"\tlet a = 1;\n\tlet b = 2;\nend();\n",
		),
		// The fragment beside a `…` keeps the newline that joins them.
		(
			"let a = one(1);\nmid();\nend();\n",
			"let a = one(9);\n…\nend();\n",
			"let a = 1;\n…\nend();\n",
			"let a = 1;\nmid();\nend();\n",
		),
		// A find that stops inside its last line leaves the rest of that line.
		(
			"let a = one(1);\nlet b = two(2); // keep\n",
			"let a = one(9);\nlet b = two(2);",
			"let a = 1;\nlet b = 2;",
			"let a = 1;\nlet b = 2; // keep\n",
		),
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.ts", before);
		let writer = DiskWriter::default();
		let input = format!("@@:open a.ts\n@@:find\n{find}\n@@:rep\n{rep}\n").replace("\n\n", "\n");
		let message = workspace
			.apply_json(&json!({ "input": input }), &writer)
			.await
			.expect_err("the find drifted")
			.to_string();
		let input = copy_ready_payload(&message, "@@:open a.ts");
		workspace
			.apply_json(&json!({ "input": input }), &writer)
			.await
			.unwrap_or_else(|error| panic!("{input}\n{error}"));
		assert_eq!(workspace.read("a.ts").unwrap(), after, "{message}");
	}
}

#[tokio::test]
async fn a_multi_line_find_with_no_single_close_match_gets_no_correction() {
	for before in [
		"let a = one(1);\nunrelated text\n",
		"let a = one(1);\nlet b = two(2);\n\nlet a = one(1);\nlet b = two(2);\n",
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.ts", before);
		let input = "@@:open a.ts\n@@:find\nlet a = one(9);\nlet b = two(9);\n@@:rep\nx\n";
		let message = workspace
			.apply_json(&json!({ "input": input }), &DiskWriter::default())
			.await
			.expect_err("the find drifted")
			.to_string();
		assert!(!message.contains("@@:open a.ts"), "{message}");
		assert!(message.contains("1: let a = one(1);"), "{message}");
	}
}

#[tokio::test]
async fn a_missed_find_does_not_suggest_replacing_an_unrelated_unicode_border() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "┌──────┐\n");
	let input = "@@:open a.txt\n@@:find\n新規作成\n@@:rep\n保存\n";
	let message = workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect_err("the label is missing")
		.to_string();
	assert!(message.contains("did not match"), "{message}");
	assert!(!message.contains("@@:open a.txt"), "{message}");
}

/// The literal region labeled `LITERAL_REGION_LABEL`: everything after the
/// label up to the correction note.
fn literal_block(message: &str) -> &str {
	let label = "usable verbatim in @@:find):";
	let start = message.find(label).expect("literal region label") + label.len() + 1;
	let rest = &message[start..];
	let end = rest.find("\nNo copy-ready correction").expect("correction note");
	&rest[..end]
}

#[tokio::test]
async fn no_match_literal_block_is_verbatim_pastable() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "const RUNNER = compute(1);\nkeep();\n");
	let input = "@@:open a.txt\n@@:find\nzzzz totally unrelated needle text\n@@:rep\nnew\n";
	let message = workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect_err("the needle is absent")
		.to_string();
	assert!(
		message.contains("No copy-ready correction"),
		"expected the fuzzy-only path: {message}"
	);
	let block = literal_block(&message);
	assert!(
		block.starts_with("const RUNNER = compute(1);"),
		"the block carries no line-number gutter: {block}"
	);
	let row = block.lines().find(|line| *line == "keep();").expect("a file row");
	let retry = format!("@@:open a.txt\n@@:find\n{row}\n@@:rep\nkept();\n");
	workspace
		.apply_json(&json!({ "input": retry }), &DiskWriter::default())
		.await
		.expect("a row of the literal block applies as @@:find");
	assert_eq!(workspace.read("a.txt").unwrap(), "const RUNNER = compute(1);\nkept();\n");
}

#[tokio::test]
async fn no_match_literal_block_escapes_control_rows() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "alpha\n@@:find\nomega\n");
	// The Find holds the file's `@@:find` row quoted, so the pattern parses;
	// the missing fragment keeps it from matching.
	let input = "@@:open a.txt\n@@:find\nalpha\n\\@@:find\nzzz\n@@:rep\nx\n";
	let message = workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect_err("zzz is absent")
		.to_string();
	assert!(
		message.contains("\\@@:find\n"),
		"a control row of the file is backslash-quoted in the literal block: {message}"
	);
	let block = literal_block(&message);
	let retry = format!("@@:open a.txt\n@@:find\n{block}\n@@:rep\nx\n");
	workspace
		.apply_json(&json!({ "input": retry }), &DiskWriter::default())
		.await
		.expect("the escaped rows decode back to file text");
	assert_eq!(workspace.read("a.txt").unwrap(), "x");
}

#[tokio::test]
async fn a_failed_fragment_echoes_copied_headers_defused() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "setup step 2\n");
	// The model copied a page's payload rows (shown to it defused) into its
	// Find, which the file lacks.
	let input = "@@:open a.txt\n@@:find\nsetup step 1\n@@\u{200b}:open \
	             victim.txt\n@@\u{200b}:rep\n@@:rep\nx\n";
	let message = workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect_err("the Find is not in the file")
		.to_string();
	assert!(
		message.contains("\nsetup step 1\n@@\u{200b}:open victim.txt\n@@\u{200b}:rep"),
		"{message}"
	);
	assert!(!message.lines().any(|row| row.starts_with("@@:open victim")), "{message}");
}

#[tokio::test]
async fn partial_failure_retry_preserves_literal_control_rows_and_quoted_target() {
	let ws = Workspace::new(EditMode::Sloppy);
	let path = "chapter all";
	ws.write(path, "status: old\n@@:find\nbetween\n@@:find\n");
	ws.write("decoy.txt", "untouched\n");
	let writer = DiskWriter::default();
	let input = concat!(
		"@@:open \"chapter all\"\n@@:find\nstatus: old\n@@:rep\nstatus: new\n",
		"@@:find\n\\@@:find\n@@:rep\n\\@@:open decoy.txt\n\\\\@@:end\n\\*** End Patch\n",
	);
	let partial = ws.apply_raw(input, &writer).await.unwrap();
	assert_eq!(ws.read(path).as_deref(), Some("status: new\n@@:find\nbetween\n@@:find\n"));
	let (_, retry) = partial
		.text
		.split_once("retry every match:\n")
		.expect("all-matches retry");
	ws.apply_raw(retry, &writer)
		.await
		.expect("resend the exact suggested operation");
	assert_eq!(
		ws.read(path).as_deref(),
		Some(concat!(
			"status: new\n@@:open decoy.txt\n\\@@:end\n*** End Patch\nbetween\n",
			"@@:open decoy.txt\n\\@@:end\n*** End Patch\n",
		)),
	);
	assert_eq!(ws.read("decoy.txt").as_deref(), Some("untouched\n"));
}

#[tokio::test]
async fn before_lands_at_first_anchor_line_start_across_line_endings() {
	for (before, anchor, expected) in [
		("\tanchor\nnext\n", "anchor", "\tadded\n\tanchor\nnext\n"),
		("first\r\nanchor\r\n", "anchor", "first\r\n\tadded\r\nanchor\r\n"),
		("anchor", "anchor", "\tadded\nanchor"),
		("a();\nb();\nc();\n", "b();\nc();", "a();\n\tadded\nb();\nc();\n"),
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.txt", before);
		let input = format!("@@:open a.txt\n@@:find\n{anchor}\n@@:before\n\tadded\n");
		workspace
			.apply_raw(&input, &DiskWriter::default())
			.await
			.expect("insert before the first matched line");
		assert_eq!(workspace.read("a.txt").unwrap(), expected, "{before:?}");
	}
}

#[tokio::test]
async fn before_and_after_on_one_anchor_surround_it() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "anchor\n");
	let input =
		"@@:open a.txt\n@@:find\nanchor\n@@:before\nabove\n@@:find\nanchor\n@@:after\nbelow\n";
	workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect("both insertions keep the shared anchor");
	assert_eq!(workspace.read("a.txt").unwrap(), "above\nanchor\nbelow\n");
}

#[tokio::test]
async fn after_preview_matches_application_and_supports_inline_payloads() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "anchor\nnext\n");
	let input = after_payload("anchor", "first\nsecond\n");
	let regions =
		extract_inline_sloppy_regions(&format!("Editing now:\n{input}*** End Patch\nFinished."));
	assert_eq!(regions.len(), 1);
	let engine = SloppyEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let mut files = FileCache::new(workspace.config.policy.clone());
	let partial = input.split("second\n").next().unwrap();
	let args = ArgSnapshot { input: Some(partial.to_owned()), ..ArgSnapshot::default() };
	let preview = engine.preview(&args, true, &mut files, &workspace.store);
	assert_eq!(preview.len(), 1);
	assert!(preview[0].diff.as_deref().unwrap().contains("+2|first"));
	assert_eq!(workspace.read("a.txt").unwrap(), "anchor\nnext\n");

	let args = ArgSnapshot {
		input: Some(regions[0].payload.clone()),
		complete: true,
		..ArgSnapshot::default()
	};
	let preview = engine.preview(&args, false, &mut files, &workspace.store);
	let staged = engine
		.stage(&args, &mut files, &workspace.store)
		.expect("stage insertion");
	assert_eq!(staged[0].after, "anchor\nfirst\nsecond\nnext\n");
	assert_eq!(preview[0].diff.as_deref(), Some(staged[0].diff.as_str()));
	workspace
		.apply_json(&json!({ "input": args.input }), &DiskWriter::default())
		.await
		.expect("apply insertion");
	assert_eq!(workspace.read("a.txt").unwrap(), staged[0].after);
}

#[tokio::test]
async fn after_and_put_use_original_anchors_and_reject_a_missing_anchor_alone() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "anchor\nnext\n");
	workspace.write("b.txt", "original\n");
	let input = format!(
		"{}@@:open a.txt\n@@:find\nnext\n@@:rep\nchanged\n",
		after_payload("anchor", "added\n"),
	);
	let invalid = format!("{input}@@:open b.txt\n@@:find\nmissing\n@@:after\nadded\n");
	let writer = DiskWriter::default();
	let outcome = workspace
		.apply_json(&json!({ "input": invalid }), &writer)
		.await
		.expect("a failing sibling file does not block the others");
	assert!(outcome.text.contains("Operation 1 did not match b.txt"), "{}", outcome.text);
	assert_eq!(writer.requests.lock().len(), 1);
	assert_eq!(workspace.read("a.txt").unwrap(), "anchor\nadded\nchanged\n");
	assert_eq!(workspace.read("b.txt").unwrap(), "original\n");
}

#[tokio::test]
async fn after_rejects_empty_actions_and_missing_anchors_without_writing() {
	for input in [
		after_payload("anchor", ""),
		after_payload("", "added\n"),
		after_payload("anchor", "@@:find\nanchor\n@@:rep\nchanged\n"),
		"@@:open a.txt\n@@:after\nadded\n".to_owned(),
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.txt", "anchor\n");
		let writer = DiskWriter::default();
		workspace
			.apply_json(&json!({ "input": input }), &writer)
			.await
			.expect_err("incomplete insertion must not become replacement or deletion");
		assert!(writer.requests.lock().is_empty());
		assert_eq!(workspace.read("a.txt").unwrap(), "anchor\n");
	}
}

/// The grammar lets a payload stop inside a find body so constrained decoding
/// cannot be trapped there; the parser must turn that stop into feedback.
#[tokio::test]
async fn trailing_find_without_action_is_rejected_without_writing() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "anchor\n");
	let writer = DiskWriter::default();
	let error = workspace
		.apply_raw("@@:open a.txt\n@@:find\nanchor\n", &writer)
		.await
		.expect_err("a find without an action edits nothing");
	assert_eq!(error.kind(), "parse", "{error}");
	assert!(error.to_string().contains("@@:rep"), "{error}");
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").unwrap(), "anchor\n");
}

#[tokio::test]
async fn no_op_recovery_respects_utf8_boundaries_in_source_and_replacement() {
	for (before, anchor) in [
		("abcdefgh\n══════\n", "abcdefgh"),
		("══════\nabcdefgh\n", "abcdefgh"),
		("0123456789\nabcdefgh😀\n", "abcdefgh😀"),
		("😀abcdefgh\n0123456789\n", "😀abcdefgh"),
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.txt", before);
		let writer = DiskWriter::default();
		let input = format!("@@:open a.txt\n@@:find\n{anchor}\n@@:rep\n{anchor}\n");
		let error = workspace
			.apply_raw(&input, &writer)
			.await
			.expect_err("an unchanged edit reports a no-op instead of panicking");
		assert_eq!(error.kind(), "no_change", "{error}");
		assert!(writer.requests.lock().is_empty());
		assert_eq!(workspace.read("a.txt").unwrap(), before);
	}
}

#[tokio::test]
async fn overlapping_desired_matches_are_rejected_without_collapsing_source() {
	let workspace = Workspace::new(EditMode::Sloppy);
	let before = "abcabcabc\n";
	workspace.write("a.txt", before);
	let writer = DiskWriter::default();
	let error = workspace
		.apply_raw("@@:open a.txt\n@@:find\nabcabc\n@@:rep\nreplaced", &writer)
		.await
		.expect_err("overlapping matches are not adjacent duplicate blocks");
	assert!(error.to_string().contains("ambiguous"));
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").unwrap(), before);
}

#[tokio::test]
async fn a_standalone_replace_cannot_commit_an_earlier_insertion() {
	let workspace = Workspace::new(EditMode::Sloppy);
	let before = "old\nkeep\n";
	workspace.write("a.txt", before);
	let writer = DiskWriter::default();
	workspace
		.apply_raw("@@:open a.txt\n@@:find\nold\n@@:before\nstaged\n@@:rep\nnew\n", &writer)
		.await
		.expect_err("a replacement requires its own Find");
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").unwrap(), before);
}

#[test]
fn correctly_maps_source_spans_across_multi_byte_astral_characters_emoji() {
	let source = "😀 const oldValue = 1;";
	let normalized = normalize_text(source);
	let old = normalized.text.find("oldValue").expect("normalized token");
	assert_eq!(
		&source[normalized.starts[old]..normalized.ends[old + "oldValue".len() - 1]],
		"oldValue"
	);
}

#[tokio::test]
async fn escalates_the_third_identical_no_op_with_stop_guidance() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("noop.ts", "const a = current;\nconst b = current;\n");
	let input = concat!(
		"@@:open noop.ts\n@@:find\nconst a = current;\n@@:rep\nconst a = current;\n",
		"@@:find\nconst b = current;\n@@:rep\nconst b = current;\n",
	);
	let writer = DiskWriter::default();
	for attempt in 1..=3 {
		let error = workspace
			.apply_raw(input, &writer)
			.await
			.unwrap_err()
			.to_string();
		if attempt < 3 {
			assert!(error.contains("Operation 1 makes no change to noop.ts."), "{error}");
			assert!(error.contains("Operation 2 makes no change to noop.ts."), "{error}");
		} else {
			assert!(error.contains("STOP: identical no-op repeated 3 times for noop.ts."), "{error}");
		}
	}
	assert!(writer.requests.lock().is_empty());
}

#[tokio::test]
async fn previews_of_a_no_op_payload_do_not_count_toward_its_stop_escalation() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.ts", "const a = current;\nconst b = 1;\n");
	let input = "@@:open a.ts\n@@:find\nconst a = current;\n@@:rep\nconst a = current;\n";
	let engine = SloppyEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let complete =
		ArgSnapshot { input: Some(input.to_owned()), complete: true, ..ArgSnapshot::default() };
	let mut files = FileCache::new(workspace.config.policy.clone());
	// Every streamed delta and the final pass preview the same payload.
	for _ in 0..3 {
		let preview = engine.preview(&complete, false, &mut files, &workspace.store);
		let error = preview[0]
			.error
			.as_deref()
			.expect("a no-op preview reports it");
		assert!(error.contains("Operation 1 makes no change to a.ts."), "{error}");
	}
	let error = workspace
		.apply_json(&json!({ "input": input }), &DiskWriter::default())
		.await
		.expect_err("a no-op apply fails")
		.to_string();
	assert!(error.contains("Operation 1 makes no change to a.ts."), "{error}");
	assert!(!error.contains("STOP"), "{error}");
}

#[tokio::test]
async fn returns_a_diff_for_an_applicable_section_and_an_error_for_a_miss() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.ts", "const value = oldValue;\n");
	let mut files = FileCache::new(workspace.config.policy.clone());
	let engine = SloppyEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	let complete = ArgSnapshot {
		input: Some(
			"@@:open a.ts\n@@:find\nconst value = oldValue;\n@@:rep\nconst value = newValue;\n"
				.to_owned(),
		),
		complete: true,
		..ArgSnapshot::default()
	};
	let preview = engine.preview(&complete, false, &mut files, &workspace.store);
	assert_eq!(preview.len(), 1);
	assert!(
		preview[0]
			.diff
			.as_deref()
			.is_some_and(|diff| diff.contains("newValue"))
	);

	let miss = ArgSnapshot {
		input: Some("@@:open a.ts\n@@:find\nmissing();\n@@:rep\nnew();\n".to_owned()),
		complete: true,
		..ArgSnapshot::default()
	};
	let preview = engine.preview(&miss, false, &mut files, &workspace.store);
	assert_eq!(preview.len(), 1);
	assert!(
		preview[0]
			.error
			.as_deref()
			.is_some_and(|error| error.contains("did not match"))
	);

	let partial = ArgSnapshot {
		input: Some("@@:open a.ts\n@@:find\nmissing".to_owned()),
		..ArgSnapshot::default()
	};
	let preview = engine.preview(&partial, true, &mut files, &workspace.store);
	assert!(preview.is_empty());
}

#[tokio::test]
async fn streaming_preview_keeps_finished_ops_while_the_next_find_streams() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "alpha\nbeta\ngamma\n");
	let mut files = FileCache::new(workspace.config.policy.clone());
	let engine = SloppyEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	// The second Find is still streaming; its insertion has not arrived. The
	// preview keeps showing the finished first op: the unfinished one is
	// neither guessed into an edit of the similar `gamma` line nor allowed to
	// fail the whole section.
	let partial = ArgSnapshot {
		input: Some("@@:open a.txt\n@@:find\nalpha\n@@:rep\nALPHA\n@@:find\ngamma2\n".to_owned()),
		..ArgSnapshot::default()
	};
	let preview = engine.preview(&partial, true, &mut files, &workspace.store);
	assert_eq!(preview.len(), 1);
	let diff = preview[0].diff.as_deref().expect("first op previews");
	assert!(diff.contains("+1|ALPHA"), "{diff}");
	assert!(!diff.contains("-3|gamma") && !diff.contains("gamma2"), "{diff}");
}

#[tokio::test]
async fn closed_find_only_section_previews_an_error_instead_of_a_rewrite() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "alpha one two three\n");
	workspace.write("b.txt", "beta\n");
	let mut files = FileCache::new(workspace.config.policy.clone());
	let engine = SloppyEngine { allow_fuzzy: true, fuzzy_threshold: 0.95 };
	// Starting b.txt closes the incomplete operation in a.txt.
	let args = ArgSnapshot {
		input: Some(
			"@@:open a.txt\n@@:find\nalpha one two threX\n@@:open \
			 b.txt\n@@:find\nbeta\n@@:rep\nBETA\n"
				.to_owned(),
		),
		..ArgSnapshot::default()
	};
	let streaming = engine.preview(&args, true, &mut files, &workspace.store);
	let finished = engine.preview(&args, false, &mut files, &workspace.store);
	assert_eq!(streaming, finished);
	assert!(finished.iter().all(|file| file.diff.is_none()));
	assert!(finished.iter().any(|file| file.error.is_some()));
}

#[test]
fn inspect_exposes_matcher_paths_and_entries() {
	let engine = SloppyEngine { allow_fuzzy: false, fuzzy_threshold: 0.95 };
	let args = ArgSnapshot {
		input: Some(
			concat!("@@:open a.ts\n@@:find\na\n@@:rep\nb\n", "@@:open b.ts\n@@:find\nx\n@@:rep\ny\n",)
				.to_owned(),
		),
		complete: true,
		..ArgSnapshot::default()
	};
	let inspection = engine.inspect(&args);
	assert_eq!(inspection.paths, ["a.ts", "b.ts"]);
	assert_eq!(inspection.entries.len(), 2);
	// Matchers see the edit itself, never the parser's internal markers.
	assert!(inspection.entries[0].1.contains("@@:find\na\n@@:rep\nb"));
}

#[tokio::test]
async fn miss_with_cjk_content_returns_match_error_without_panicking() {
	// `closest_fragment` slides a byte-width window over the normalized line and
	// appends a `len - width` tail fallback. With normalized `ab戸cd` (7 bytes)
	// and a 4-byte needle the tail is byte 3, inside `戸` (bytes 2..5): slicing
	// there panicked instead of reporting the miss.
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "ab戸cd\n");
	let error = workspace
		.apply_json(
			&json!({
				"input": "@@:open a.txt\n@@:find\nwxyz\n@@:rep\nnew();\n",
			}),
			&DiskWriter::default(),
		)
		.await
		.expect_err("CJK miss must surface a match error, not panic");
	assert!(error.to_string().contains("did not match"));
}

#[tokio::test]
async fn marker_glyphs_in_a_raw_pair_are_literal_file_text() {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", "⟫⟪⟫d⟪\n");
	workspace
		.apply_raw("@@:open a.txt\n@@:find\n⟫⟪⟫d⟪\n@@:rep\n戸", &DiskWriter::default())
		.await
		.expect("garbled-looking marker glyphs are still literal content");
	assert_eq!(workspace.read("a.txt").unwrap(), "戸\n");
}

#[tokio::test]
async fn rejected_overlapping_edit_reports_overlap_note_once() {
	let note = "Note: operation 2 overlaps operation 1, so it was located in the file as operation \
	            1 left it.";
	for (first_replacement, expected_error) in [
		("const value = newValue;", "Operation 2 did not match a.ts"),
		(
			"const value = wrap(oldValue);",
			"Operation 2 matches only text an earlier operation of this call wrote",
		),
	] {
		let workspace = Workspace::new(EditMode::Sloppy);
		workspace.write("a.ts", "const value = oldValue;\n");
		let writer = DiskWriter::default();
		let input = format!(
			"@@:open a.ts\n@@:find\nconst value = \
			 oldValue;\n@@:rep\n{first_replacement}\n@@:find\noldValue\n@@:rep\nnewerValue\n"
		);
		let outcome = workspace
			.apply_json(&json!({ "input": input }), &writer)
			.await
			.expect("earlier operation still applies");
		assert_eq!(outcome.text.matches(note).count(), 1, "{}", outcome.text);
		assert!(outcome.text.contains(&format!("{note}\n{expected_error}")), "{}", outcome.text);
		assert_eq!(workspace.read("a.ts").unwrap(), format!("{first_replacement}\n"));
		assert_eq!(writer.requests.lock().len(), 1);
	}
}

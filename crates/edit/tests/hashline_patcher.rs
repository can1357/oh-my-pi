mod common;

use omp_edit::{
	EditMode, ModeEngine,
	modes::hashline::{
		HashlineEngine,
		patcher::{no_change_diagnostic, no_change_loop_diagnostic},
	},
	stream_json::ArgSnapshot,
};
use serde_json::json;

#[tokio::test]
async fn patcher_apply_cases() {
	common::run_fixture("hashline/patcher.json", EditMode::Hashline).await;
}

#[test]
fn matcher_paths_accept_partial_sections_and_header_noise() {
	let engine = HashlineEngine { enforce_seen_lines: false, max_columns: 512 };
	let inspected = engine.inspect(&ArgSnapshot {
		input: Some(
			"[one.ts#ABCD]\nPUT 1.=1:\n+one\n[*** Update File: dir with spaces/two.ts#1234]\nPUT \
			 2.=2:\n+two"
				.into(),
		),
		..ArgSnapshot::default()
	});
	assert_eq!(inspected.paths, ["one.ts", "dir with spaces/two.ts"]);
	assert_eq!(inspected.entries, [
		("one.ts".into(), "one".into()),
		("dir with spaces/two.ts".into(), "two".into())
	]);
}

#[tokio::test]
async fn substitutes_original_ranges_and_preserves_encoding() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "\u{feff}red π\r\nblue\r\nred π\r\nblue\r\nend");
	let input =
		"*** Begin Patch\n[a.txt]\nSUB 1,3\n-π\n+blue\nSUB\n-blue\n-end\n+π\n+done\n*** End Patch";
	let mut session = workspace.session();
	session.set_args_json(&json!({"input": input}).to_string());
	session.finish();
	let preview = session.preview();
	let outcome = workspace
		.apply_raw(input, &common::DiskWriter::default())
		.await
		.unwrap();
	assert_eq!(preview.files[0].diff.as_ref(), Some(&outcome.files[0].diff));
	assert_eq!(
		workspace.read("a.txt").unwrap(),
		"\u{feff}red blue\r\nblue\r\nred blue\r\nπ\r\ndone"
	);
}

#[tokio::test]
async fn substitutions_resolve_unsorted_rows_before_expanding_and_shrinking() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "one π\nkeep\nthree π\nfour π");
	let input = "[a.txt]\nSUB 3,1\n-π\n+longer\nSUB 4\n-four π\n+x";
	workspace
		.apply_raw(input, &common::DiskWriter::default())
		.await
		.unwrap();
	assert_eq!(workspace.read("a.txt").as_deref(), Some("one longer\nkeep\nthree longer\nx"));
}

#[tokio::test]
async fn counted_substitutions_match_original_bytes_before_any_replacements() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "β β\r\nβ\r\nend");
	let input = "[a.txt]\nSUB *3\n-β\n+ββ\nSUB 3\n-end\n+β";
	workspace
		.apply_raw(input, &common::DiskWriter::default())
		.await
		.unwrap();
	assert_eq!(workspace.read("a.txt").as_deref(), Some("ββ ββ\r\nββ\r\nβ"));
}

#[tokio::test]
async fn counted_substitutions_limit_expansion_across_a_file() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", &"xy".repeat(2049));
	let writer = common::DiskWriter::default();
	let input = "[a.txt]\nSUB *2049\n-x\n+a\nSUB *2049\n-y\n+b";
	let err = workspace.apply_raw(input, &writer).await.unwrap_err();
	assert!(err.to_string().contains("4096 matches"));
	let input = format!("[a.txt]\nSUB *2049\n-x\n+{}", "a".repeat(32769));
	let err = workspace.apply_raw(&input, &writer).await.unwrap_err();
	assert!(err.to_string().contains("size limit"));
	assert!(writer.requests.lock().is_empty());
}

#[tokio::test]
async fn counted_substitution_rejects_drift_since_preview() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "old old");
	let mut session = workspace.session();
	session.set_args_json(&json!({"input":"[a.txt]\nSUB *2\n-old\n+new"}).to_string());
	session.finish();
	assert!(
		session.preview().files[0]
			.diff
			.as_deref()
			.unwrap()
			.contains("new new")
	);
	workspace.write("a.txt", "old old old");
	let writer = common::DiskWriter::default();
	let error = session
		.apply(omp_edit::ApplyRequest::default(), &writer)
		.await
		.unwrap_err();
	assert_eq!(error.kind(), "no_match");
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").as_deref(), Some("old old old"));
}

#[tokio::test]
async fn invalid_substitutions_never_commit_a_partial_batch() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "first");
	workspace.write("b.txt", "ababa\nβββ\nsecond\n");
	let writer = common::DiskWriter::default();
	for invalid in [
		"[b.txt]\nSUB *\n-a\n+x",
		"[b.txt]\nSUB *0\n-a\n+x",
		"[b.txt]\nSUB *03\n-a\n+x",
		"[b.txt]\nSUB *+3\n-a\n+x",
		"[b.txt]\nSUB *2,3\n-a\n+x",
		"[b.txt]\nSUB *2\n-a\n+x",
		"[b.txt]\nSUB *4\n-a\n+x",
		"[b.txt]\nSUB *1\n-missing\n+x",
		"[b.txt]\nSUB *1\n-aba\n+x",
		"[b.txt]\nSUB *2\n-ββ\n+x",
		"[b.txt]\nSUB *3\n-a\n+x\nSUB 1\n-ababa\n+y",
		"[b.txt#ABCD]\nSUB *3\n-a\n+x",
		"[b.txt]\nSUB\n-aba\n+x",
		"[b.txt]\nSUB 2\n-ββ\n+x",
		"[b.txt]\nSUB 3,2\n-second\n+x",
		"[b.txt]\nSUB 3,3\n-second\n+x",
		"[b.txt]\nSUB 0\n-second\n+x",
		"[b.txt]\nSUB 5\n-second\n+x",
		"[b.txt]\nSUB\n-Second\n+x",
		"[b.txt]\nSUB\n-   \n+x",
		"[b.txt]\nSUB\n-second",
		"[b.txt]\nSUB\n-second\n+x\nSUB\n-ond\n+y",
		"[b.txt]\nSUB\n-second\n+x\nREM",
		"[b.txt]\nSUB\n-second\n+x\nPUT 1:\n+bad",
		"[b.txt]\nPUT 1:\n+bad\nSUB\n-second\n+x",
		"[b.txt#AUTO]\nSUB\n-second\n+x",
		"[b.txt#ABCD]\nSUB\n-second\n+x",
		"[b.txt]\nSUB\n-second\n+x\n[b.txt#ABCD]\nCUT 1",
	] {
		let input = format!("[a.txt]\nSUB\n-first\n+new\n{invalid}");
		assert!(workspace.apply_raw(&input, &writer).await.is_err(), "{invalid}");
		assert!(writer.requests.lock().is_empty(), "{invalid}");
	}
}

#[tokio::test]
async fn substitution_rechecks_disk_after_preview() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "before");
	let mut session = workspace.session();
	session.set_args_json(&json!({"input":"[a.txt]\nSUB\n-before\n+after"}).to_string());
	session.finish();
	assert!(session.preview().files[0].diff.is_some());
	workspace.write("a.txt", "changed externally");
	let err = session
		.apply(omp_edit::ApplyRequest::default(), &common::DiskWriter::default())
		.await
		.unwrap_err();
	assert_eq!(err.kind(), "no_match");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("changed externally"));
}

#[test]
fn no_op_diagnostics_preserve_model_guidance() {
	assert_eq!(
		no_change_diagnostic("a.ts"),
		"Edits to a.ts parsed and applied cleanly, but produced no change: your body row(s) are \
		 byte-identical to the file at the targeted lines. The bug is somewhere else — re-read the \
		 file before issuing another edit. Do NOT widen the payload or add lines; verify the anchor \
		 first."
	);
	assert!(
		no_change_loop_diagnostic("a.ts", 3)
			.starts_with("STOP. Edits to a.ts have been a byte-identical no-op 3 times in a row")
	);
}

#[tokio::test]
async fn identical_noop_escalates_on_third_attempt() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "same\n");
	let tag = workspace.snapshot("a.txt", "same\n", None);
	let args = json!({ "input": format!("[a.txt#{tag}]\nPUT 1.=1:\n+same") });
	for _ in 0..2 {
		let outcome = workspace
			.apply_json(&args, &common::DiskWriter::default())
			.await
			.expect("soft no-op");
		assert!(outcome.text.contains("produced no change"));
	}
	let error = workspace
		.apply_json(&args, &common::DiskWriter::default())
		.await
		.expect_err("third no-op must fail");
	assert!(
		error
			.to_string()
			.starts_with("STOP. Edits to a.txt have been a byte-identical no-op 3 times in a row")
	);
	assert_eq!(error.kind(), "no_change");
}

fn numbered_lines(count: u32) -> String {
	(1..=count)
		.map(|n| format!("line {n}\n"))
		.collect::<Vec<_>>()
		.concat()
}

/// Send `input`, expect a mismatch reply, and return it with the current tag
/// it names.
async fn mismatch_reply(workspace: &common::Workspace, input: &str) -> (String, String) {
	const CURRENT: &str = "current file hashes to #";
	let error = workspace
		.apply_json(&json!({ "input": input }), &common::DiskWriter::default())
		.await
		.expect_err("unknown tag must be rejected")
		.to_string();
	let at = error.find(CURRENT).expect("reply names the current tag") + CURRENT.len();
	let tag = error[at..at + 4].to_owned();
	(error, tag)
}

async fn mismatch_tag(workspace: &common::Workspace, input: &str) -> String {
	mismatch_reply(workspace, input).await.1
}

#[tokio::test]
async fn repeated_section_rows_are_not_written_into_the_previous_hunk() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "one\ntwo\n");
	let tag = workspace.snapshot("a.txt", "one\ntwo\n", None);
	let writer = common::DiskWriter::default();
	let error = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{tag}]\nPUT 1.=1:\n+x\n[a.txt#{tag}]\n+y\n") }),
			&writer,
		)
		.await
		.expect_err("`+y` opens a section with no hunk header")
		.to_string();
	assert!(error.contains("line 3: payload line has no preceding hunk header"), "{error}");
	assert!(writer.requests.lock().is_empty());
}

#[tokio::test]
async fn streaming_preview_keeps_a_merged_section_while_its_first_row_arrives() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.raw_input = true;
	workspace.write("a.txt", "one\ntwo\n");
	let tag = workspace.snapshot("a.txt", "one\ntwo\n", None);
	let mut session = workspace.session();
	session.push(&format!("[a.txt#{tag}]\nPUT 1.=1:\n+x\n[a.txt#{tag}]\nP"));
	let preview = session.preview();
	assert!(preview.streaming);
	assert_eq!(preview.files.len(), 1, "{preview:?}");
	assert!(preview.files[0].error.is_none(), "{preview:?}");
	assert!(
		preview.files[0]
			.diff
			.as_deref()
			.is_some_and(|diff| diff == "-1|one\n+1|x"),
		"{preview:?}"
	);
}

#[tokio::test]
async fn unseen_reply_too_long_to_reveal_asks_for_raw_when_a_display_cut_a_line() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	workspace.config.max_columns = 256;
	let text = (1..=50)
		.map(|n| {
			if n == 30 {
				format!("{}\n", "x".repeat(300))
			} else {
				format!("line {n}\n")
			}
		})
		.collect::<String>();
	workspace.write("a.txt", &text);
	let tag = workspace.snapshot("a.txt", &text, Some(&[1]));
	let error = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{tag}]\nPUT 2.=50:\n+y\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect_err("lines 2-50 were never displayed")
		.to_string();
	assert!(error.contains("`a.txt:2-50:raw`"), "{error}");
	assert!(!error.contains("*2:line 2"), "a required read would repeat the preview");
}

#[tokio::test]
async fn oversized_replies_never_credit_unshown_anchors() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let writer = common::DiskWriter::default();
	let text = numbered_lines(240);
	workspace.write("a.txt", &text);
	let (error, tag) = mismatch_reply(&workspace, "[a.txt#0000]\nCUT 10.=209\n").await;
	assert!(error.contains("`a.txt:10-209:raw`"), "{error}");
	assert!(!error.contains(":line ") && !error.contains("resend"));
	let input = json!({ "input": format!("[a.txt#{tag}]\nCUT 10.=209") });
	let refusal = workspace
		.apply_json(&input, &writer)
		.await
		.expect_err("a read is still needed");
	assert_eq!(refusal.kind(), "unseen_lines");
	assert!(!refusal.to_string().contains(":line "));
	assert!(writer.requests.lock().is_empty());
	workspace.snapshot("a.txt", &text, Some(&(10..=209).collect::<Vec<_>>()));
	workspace
		.apply_json(&input, &writer)
		.await
		.expect("read the range");
	assert_eq!(workspace.read("a.txt").unwrap().lines().nth(9), Some("line 210"));
}

#[tokio::test]
async fn retry_budget_keeps_the_target_not_an_oversized_neighbour() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let wide = "界".repeat(3000);
	let text = format!("alpha\n{wide}\ngamma\n");
	workspace.write("a.txt", &text);
	let (error, tag) = mismatch_reply(&workspace, "[a.txt#0000]\nPUT 1:\n+A\n").await;
	assert!(error.contains("*1:alpha"));
	assert!(!error.contains('界'));
	let (error, _) = mismatch_reply(&workspace, "[a.txt#0000]\nPUT 2:\n+B\n").await;
	assert!(error.contains("`a.txt:2:raw`"));
	assert!(!error.contains('界') && !error.contains("resend"));
	assert_eq!(refusal_kind(&workspace, &format!("[a.txt#{tag}]\nCUT 2")).await, "unseen_lines");
	assert_eq!(workspace.read("a.txt").as_deref(), Some(text.as_str()));
}

#[tokio::test]
async fn unseen_reveal_counts_utf8_bytes_across_short_rows() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = format!("first\n{}", format!("{}\n", "界".repeat(150)).repeat(30));
	workspace.write("a.txt", &text);
	let tag = workspace.snapshot("a.txt", &text, Some(&[1]));
	let writer = common::DiskWriter::default();
	let args = json!({ "input": format!("[a.txt#{tag}]\nCUT 2.=31") });
	for _ in 0..2 {
		let err = workspace
			.apply_json(&args, &writer)
			.await
			.expect_err("no row was credited");
		assert!(err.to_string().contains("`a.txt:2-31`"));
		assert!(!err.to_string().contains('界'));
	}
	assert!(writer.requests.lock().is_empty());
}

#[tokio::test]
async fn final_preview_cannot_grant_the_model_unseen_lines() {
	for header in ["[a.txt]", "[a.txt#0000]"] {
		let mut workspace = common::Workspace::new(EditMode::Hashline);
		workspace.config.enforce_seen_lines = true;
		let text = numbered_lines(20);
		workspace.write("a.txt", &text);
		let tag = workspace.snapshot("a.txt", &text, Some(&[1]));
		let mut session = workspace.session();
		session.set_args_json(&json!({"input": format!("{header}\nPUT 10:\n+X")}).to_string());
		session.finish();
		assert!(
			session.preview().files[0]
				.error
				.as_ref()
				.unwrap()
				.contains("*10:line 10")
		);
		assert_eq!(refusal_kind(&workspace, &format!("[a.txt#{tag}]\nCUT 10")).await, "unseen_lines");
		assert_eq!(workspace.read("a.txt").as_deref(), Some(text.as_str()));
	}
}

#[tokio::test]
async fn tail_cut_keeps_the_last_surviving_row_unless_the_file_is_empty() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = "one\ntwo\nthree\n";
	workspace.write("a.txt", text);
	let mut tag = workspace.snapshot("a.txt", text, Some(&[1, 2, 3]));
	let writer = common::DiskWriter::default();
	for (cut, expected, preview) in [("3", "one\ntwo\n", "\n2:two"), ("1.=2", "", "")] {
		let result = workspace
			.apply_json(&json!({"input": format!("[a.txt#{tag}]\nCUT {cut}")}), &writer)
			.await
			.expect("cut tail");
		tag = response_tag(&result.text);
		assert_eq!(result.text, format!("[a.txt#{tag}]{preview}"));
		assert_eq!(workspace.read("a.txt").as_deref(), Some(expected));
	}
}

#[tokio::test]
async fn compact_reply_skips_only_known_context_and_preserves_full_diff() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(9);
	workspace.write("a.txt", &text);
	let tag = workspace.snapshot("a.txt", &text, Some(&[1, 2, 3, 4, 5, 6, 7, 8]));
	let writer = common::DiskWriter::default();
	let input =
		format!("*** Begin Patch\n[a.txt#{tag}]\nPUT 2:\n+two\nPUT 7:\n+seven\n*** End Patch");
	let result = workspace
		.apply_raw(&input, &writer)
		.await
		.expect("apply disjoint replacements");
	assert!(result.text.contains("\n2:two\n…\n7:seven\n…\n9:line 9"), "{}", result.text);
	assert!(!result.text.contains("3:line 3"));
	assert!(result.files[0].diff.contains(" 3|line 3"));
	let tag = response_tag(&result.text);
	let args = json!({"input": format!("[a.txt#{tag}]\nPUT >2:\n+extra\nCUT 9")});
	let next = workspace
		.apply_json(&args, &writer)
		.await
		.expect("newly shown line 9");
	assert!(next.text.contains("3:extra\n4:line 3\n5:line 4"), "{}", next.text);
	assert_eq!(
		workspace.read("a.txt").unwrap(),
		"line 1\ntwo\nextra\nline 3\nline 4\nline 5\nline 6\nseven\nline 8\n"
	);
}

#[tokio::test]
async fn unseen_reply_shows_the_rows_around_the_anchor_and_counts_them_as_read() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let tag = workspace.snapshot("a.txt", &text, Some(&[1, 2, 3]));
	let writer = common::DiskWriter::default();
	let error = workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 20.=20:\n+X\n") }), &writer)
		.await
		.expect_err("line 20 was never displayed")
		.to_string();
	for row in [" 18:line 18", "*20:line 20", " 22:line 22"] {
		assert!(error.contains(row), "{row}: {error}");
	}
	assert!(!error.contains("17:line 17"), "{error}");
	assert!(error.contains(&format!("resend the edit unchanged under [a.txt#{tag}]")), "{error}");
	assert!(writer.requests.lock().is_empty());

	// The edit meant line 21: the reply showed it, so the corrected resend
	// applies under the same tag without a read.
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 21.=21:\n+X\n") }), &writer)
		.await
		.expect("line 21 was displayed");
	assert!(
		workspace
			.read("a.txt")
			.unwrap()
			.contains("line 20\nX\nline 22\n")
	);
}

#[tokio::test]
async fn unseen_range_ending_at_trailing_newline_can_be_retried() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = "one\ntwo\nthree\n";
	workspace.write("a.txt", text);
	let tag = workspace.snapshot("a.txt", text, Some(&[1]));
	let args = json!({ "input": format!("[a.txt#{tag}]\nPUT 2.=4:\n+changed\n") });
	let writer = common::DiskWriter::default();
	let error = workspace
		.apply_json(&args, &writer)
		.await
		.expect_err("the range was never displayed")
		.to_string();
	assert!(error.contains("resend the edit unchanged"), "{error}");
	assert!(error.contains("\n*2:two\n*3:three\n"), "{error}");
	assert!(!error.contains("*4:"), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some(text));

	workspace
		.apply_json(&args, &writer)
		.await
		.expect("one reveal should cover all physical lines");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("one\nchanged\n"));
}

#[tokio::test]
async fn final_blank_line_still_needs_read_credit_but_the_terminator_does_not() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = "one\ntwo\n\n";
	workspace.write("a.txt", text);
	let tag = workspace.snapshot("a.txt", text, Some(&[1, 2]));
	let args = json!({ "input": format!("[a.txt#{tag}]\nCUT 2.=4") });
	let writer = common::DiskWriter::default();
	let error = workspace
		.apply_json(&args, &writer)
		.await
		.expect_err("blank line not read");
	assert_eq!(error.kind(), "unseen_lines");
	assert!(error.to_string().contains("\n*3:\n"));
	assert!(writer.requests.lock().is_empty());
	workspace
		.apply_json(&args, &writer)
		.await
		.expect("all physical rows were displayed");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("one\n"));
}

#[tokio::test]
async fn tag_from_a_mismatch_reply_covers_only_the_rows_it_displayed() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let tag = mismatch_tag(&workspace, "[a.txt#0000]\nPUT 5.=5:\n+X\n").await;

	let writer = common::DiskWriter::default();
	let error = workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 20.=20:\n+Y\n") }), &writer)
		.await
		.expect_err("line 20 was never displayed")
		.to_string();
	assert!(error.contains("never displayed"), "{error}");
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").as_deref(), Some(text.as_str()));

	// Rows the reply displayed (anchor 5 ± 2) are seen.
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 7.=7:\n+Z\n") }), &writer)
		.await
		.expect("line 7 was displayed");
	assert!(
		workspace
			.read("a.txt")
			.unwrap()
			.contains("line 6\nZ\nline 8\n")
	);
}

#[tokio::test]
async fn mismatch_reply_keeps_the_provenance_of_recorded_content() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let read: Vec<u32> = (1..=30).collect();
	let tag = workspace.snapshot("a.txt", &text, Some(&read));
	assert_eq!(mismatch_tag(&workspace, "[a.txt#0000]\nPUT 5.=5:\n+X\n").await, tag);
	workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{tag}]\nPUT 20.=20:\n+Y\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect("the earlier read displayed line 20");
}

/// The tag an edit response header hands back.
fn response_tag(text: &str) -> String {
	let at = text.find('#').expect("response header carries a tag") + 1;
	text[at..at + 4].to_owned()
}

#[tokio::test]
async fn rows_an_edit_wrote_are_displayed_for_the_next_edit() {
	// #19091: an eight-row insert used to collapse to `…` and hide line 7.
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(6);
	workspace.write("h.txt", &text);
	let tag = workspace.snapshot("h.txt", &text, Some(&(1..=6).collect::<Vec<_>>()));
	let body = ('a'..='h')
		.map(|c| format!("+new {c}\n"))
		.collect::<Vec<_>>()
		.concat();
	let writer = common::DiskWriter::default();
	let outcome = workspace
		.apply_json(&json!({ "input": format!("[h.txt#{tag}]\nPUT >3:\n{body}") }), &writer)
		.await
		.expect("insert applies");
	assert!(outcome.text.contains("\n7:new d\n"), "{}", outcome.text);
	let tag = response_tag(&outcome.text);
	workspace
		.apply_json(&json!({ "input": format!("[h.txt#{tag}]\nPUT 7.=7:\n+new D\n") }), &writer)
		.await
		.expect("the response displayed line 7");
	assert!(
		workspace
			.read("h.txt")
			.unwrap()
			.contains("new c\nnew D\nnew e\n")
	);
}

#[tokio::test]
async fn lines_read_before_an_outside_change_stay_seen_where_unchanged() {
	// #19092: a formatter or other writer changes line 50; a partial re-read
	// must not forget line 5, which kept its number and content.
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(60);
	workspace.write("f.txt", &text);
	workspace.snapshot("f.txt", &text, Some(&(1..=60).collect::<Vec<_>>()));
	let changed = text.replace("line 50\n", "line FIFTY\n");
	workspace.write("f.txt", &changed);
	let tag = workspace.snapshot("f.txt", &changed, Some(&(47..=55).collect::<Vec<_>>()));
	workspace
		.apply_json(
			&json!({ "input": format!("[f.txt#{tag}]\nPUT 5.=5:\n+line FIVE\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect("line 5 was read and is unchanged");
	assert!(
		workspace
			.read("f.txt")
			.unwrap()
			.contains("line 4\nline FIVE\nline 6\n")
	);
}

#[tokio::test]
async fn each_mismatch_reply_adds_the_rows_it_displayed() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	mismatch_tag(&workspace, "[a.txt#0000]\nPUT 5.=5:\n+X\n").await;
	let tag = mismatch_tag(&workspace, "[a.txt#0000]\nPUT 20.=20:\n+X\n").await;
	let writer = common::DiskWriter::default();
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 12.=12:\n+Y\n") }), &writer)
		.await
		.expect_err("neither reply displayed line 12");
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 20.=20:\n+Y\n") }), &writer)
		.await
		.expect("the second reply displayed line 20");
}

#[tokio::test]
async fn wide_row_a_mismatch_reply_prints_whole_counts_as_seen() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let wide = format!("{}TAIL", "x".repeat(600));
	let text = format!("{}{wide}\n{}", numbered_lines(10), numbered_lines(10));
	workspace.write("a.txt", &text);
	let (error, tag) = mismatch_reply(&workspace, "[a.txt#0000]\nPUT 11.=11:\n+y\n").await;
	assert!(error.contains(&format!("*11:{wide}")), "the reply prints the whole row");
	let writer = common::DiskWriter::default();
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 18.=18:\n+z\n") }), &writer)
		.await
		.expect_err("line 18 was not displayed");
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 11.=11:\n+y\n") }), &writer)
		.await
		.expect("line 11 was printed whole");
}

#[tokio::test]
async fn mismatch_reply_with_no_rows_leaves_every_line_unseen() {
	// The file shrank below the stale anchor: the reply prints no rows, yet
	// hands back the current tag.
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(20);
	workspace.write("a.txt", &text);
	let (error, tag) = mismatch_reply(&workspace, "[a.txt#0000]\nPUT 25.=25:\n+X\n").await;
	assert!(!error.contains(":line "), "{error}");
	let writer = common::DiskWriter::default();
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{tag}]\nPUT 10.=10:\n+Y\n") }), &writer)
		.await
		.expect_err("the reply displayed no line");
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("a.txt").as_deref(), Some(text.as_str()));
}

#[test]
fn streaming_preview_keeps_completed_section_when_trailing_header_arrives() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "a\n");
	workspace.write("b.txt", "b\n");
	let tag_a = workspace.snapshot("a.txt", "a\n", None);
	let tag_b = workspace.snapshot("b.txt", "b\n", None);
	let input = format!("[a.txt#{tag_a}]\nPUT 1.=1:\n+A\n[b.txt#{tag_b}]");
	let mut session = workspace.session();
	session.set_args_json(&json!({ "input": input }).to_string());
	let batch = session.preview();
	assert!(batch.streaming);
	assert_eq!(batch.files.len(), 1);
	assert_eq!(batch.files[0].display, "a.txt");
	assert!(
		batch.files[0]
			.diff
			.as_deref()
			.is_some_and(|diff| diff.contains("+1|A"))
	);
}

#[tokio::test]
async fn rejection_names_the_path_a_foreign_tag_was_issued_for() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	let worktree = workspace.write("wt/crates/a/mcp.rs", "worktree\n");
	workspace.write("crates/a/mcp.rs", "parent\n");
	let tag = workspace.snapshot("wt/crates/a/mcp.rs", "worktree\n", None);
	let writer = common::DiskWriter::default();
	let input = format!("[crates/a/mcp.rs#{tag}]\nPUT 1.=1:\n+changed\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("foreign tag must be rejected")
		.to_string();
	let origin = omp_edit::path_policy::canonical_key(&worktree);
	assert!(
		error.contains(&format!("Hash #{tag} was issued in this session for {}.", origin.display())),
		"{error}"
	);
	assert!(writer.requests.lock().is_empty());
	assert_eq!(workspace.read("crates/a/mcp.rs").as_deref(), Some("parent\n"));
	assert_eq!(workspace.read("wt/crates/a/mcp.rs").as_deref(), Some("worktree\n"));
}

async fn refusal_kind(workspace: &common::Workspace, input: &str) -> &'static str {
	workspace
		.apply_json(&json!({ "input": input }), &common::DiskWriter::default())
		.await
		.expect_err(input)
		.kind()
}

#[tokio::test]
async fn each_refusal_carries_the_kind_of_check_that_made_it() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let shown = workspace.snapshot("a.txt", &text, Some(&[1, 2, 3]));
	workspace.write("b.txt", "old\n");
	let stale = workspace.snapshot("b.txt", "old\n", None);
	workspace.write("b.txt", "new\n");
	for (input, kind) in [
		(format!("[a.txt#{shown}]\nPUT 20.=20:\n+X\n"), "unseen_lines"),
		(format!("[b.txt#{stale}]\nPUT 1.=1:\n+X\n"), "stale_tag"),
		(format!("[b.txt#{shown}]\nPUT 1.=1:\n+X\n"), "other_file_tag"),
		("[a.txt#0000]\nPUT 1.=1:\n+X\n".into(), "unknown_tag"),
		("[a.txt]\nPUT 1.=1:\n+X\n".into(), "missing_tag"),
		(format!("[a.txt#{shown}]\n"), "header_only"),
		("[new.txt]\nPUT 1.=1:\n+X\n".into(), "file_not_found"),
		("PUT 1.=1:\n+X\n".into(), "parse"),
	] {
		assert_eq!(refusal_kind(&workspace, &input).await, kind, "{input}");
	}
}

/// Read `a.txt` (holding `text`), then edit it under each new tag until the
/// store has evicted the read's version. Return every tag issued, oldest
/// first.
async fn edit_past_retention(workspace: &common::Workspace, text: &str) -> Vec<String> {
	let mut issued = vec![workspace.snapshot("a.txt", text, None)];
	for line in 1..=omp_edit::store::DEFAULT_MAX_VERSIONS_PER_PATH {
		let tag = issued.last().expect("a tag");
		workspace
			.apply_json(
				&json!({ "input": format!("[a.txt#{tag}]\nPUT {line}.={line}:\n+edited {line}\n") }),
				&common::DiskWriter::default(),
			)
			.await
			.expect("edit under the latest tag");
		issued.push(omp_edit::store::file_hash(&workspace.read("a.txt").expect("a.txt")));
	}
	issued
}

/// Regression: the store keeps only the newest versions of each path. An edit
/// under a tag that this session issued, but whose version the store had
/// evicted, was refused as an unknown tag ("not from this session"), as if the
/// tag were invented or copied from another session. The stale-tag reply
/// gives the unknown-tag reply's advice, with its offer of the current tag:
/// the store has no text for the evicted version, so the reply's rows sit at
/// the numbers the edit wrote.
#[tokio::test]
async fn evicted_tag_from_this_session_is_refused_as_stale() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let issued = edit_past_retention(&workspace, &text).await;
	let edited = workspace.read("a.txt");
	let error = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{}]\nPUT 1.=1:\n+X\n", issued[0]) }),
			&common::DiskWriter::default(),
		)
		.await
		.expect_err("an evicted tag must be refused");
	assert_eq!(error.kind(), "stale_tag");
	let current = issued.last().expect("the current tag");
	let message = error.to_string();
	assert!(message.contains(&format!("resend the edit under #{current}")), "{message}");
	assert!(!message.contains("Section is bound to"), "{message}");
	assert_eq!(workspace.read("a.txt"), edited);
}

/// An evicted tag that another file read in this session still holds keeps
/// the other-file reply, which names that file: the 16-bit tag may have been
/// pasted from it.
#[tokio::test]
async fn evicted_tag_that_another_read_file_holds_names_that_file() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let first = edit_past_retention(&workspace, &text).await.remove(0);
	let edited = workspace.read("a.txt");
	let other = workspace.write("b.txt", &text);
	workspace.snapshot("b.txt", &text, None);
	let error = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{first}]\nPUT 1.=1:\n+X\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect_err("a tag another file holds must be refused");
	assert_eq!(error.kind(), "other_file_tag");
	let origin = omp_edit::path_policy::canonical_key(&other);
	let origin_line = format!("Hash #{first} was issued in this session for {}.", origin.display());
	let message = error.to_string();
	assert!(message.contains(&origin_line), "{message}");
	assert_eq!(workspace.read("a.txt"), edited);
}

/// Regression: the reply to a refused edit records the file's current
/// version, which issues its tag. With the path's issued tags at the cap and
/// the file changed out of band, that evicted the oldest one, and an edit
/// under it was refused as an unknown tag although the store still
/// remembered the tag when the edit arrived.
#[tokio::test]
async fn oldest_remembered_tag_is_stale_when_the_reply_issues_a_new_tag() {
	const MAX_ISSUED_TAGS_PER_PATH: usize = 64;
	let workspace = common::Workspace::new(EditMode::Hashline);
	let mut versions = (0..).map(|n| format!("version {n}\n{}", numbered_lines(30)));
	let mut text_with_new_tag = |issued: &[String]| {
		versions
			.find(|text| !issued.contains(&omp_edit::store::file_hash(text)))
			.expect("a text with a new tag")
	};
	let mut issued = Vec::new();
	while issued.len() < MAX_ISSUED_TAGS_PER_PATH {
		let text = text_with_new_tag(&issued);
		issued.push(workspace.snapshot("a.txt", &text, None));
	}
	let changed = text_with_new_tag(&issued);
	workspace.write("a.txt", &changed);
	let error = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{}]\nPUT 2.=2:\n+X\n", issued[0]) }),
			&common::DiskWriter::default(),
		)
		.await
		.expect_err("an evicted tag must be refused");
	assert_eq!(error.kind(), "stale_tag", "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some(changed.as_str()));
}

/// An edit under an evicted tag is still refused as another file's tag when
/// this file is back at the tagged content and another file was read with
/// that content. No retained version of this file records which rows were
/// displayed, so the seen-line guard cannot check the edit. This held before
/// the store remembered issued tags. The test keeps the other-file check on
/// retained versions (`has_hash`): with `issued_hash` there, this edit is
/// written.
#[tokio::test]
async fn evicted_tag_that_another_file_holds_is_refused_as_other_file_tag() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	let text = numbered_lines(30);
	workspace.write("a.txt", &text);
	let first = edit_past_retention(&workspace, &text).await.remove(0);
	workspace.write("a.txt", &text);
	workspace.write("b.txt", &text);
	workspace.snapshot("b.txt", &text, Some(&[1, 2, 3]));
	workspace.config.enforce_seen_lines = true;
	assert_eq!(
		refusal_kind(&workspace, &format!("[a.txt#{first}]\nPUT 20.=20:\n+X\n")).await,
		"other_file_tag"
	);
	assert_eq!(workspace.read("a.txt").as_deref(), Some(text.as_str()));
}

#[tokio::test]
async fn anchors_past_the_end_are_out_of_range_for_puts_cuts_and_pastes() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "one\ntwo\n");
	let tag = workspace.snapshot("a.txt", "one\ntwo\n", None);
	for ops in ["PUT 99.=99:\n+X\n", "CUT 99\n", "CUT 1 @x\nPUT 99.=99 @x\n"] {
		assert_eq!(
			refusal_kind(&workspace, &format!("[a.txt#{tag}]\n{ops}")).await,
			"out_of_range",
			"{ops}"
		);
	}
	assert_eq!(workspace.read("a.txt").as_deref(), Some("one\ntwo\n"));
}

const UNTAGGED_TEXT: &str = "alpha\nbeta\ngamma\n";

#[tokio::test]
async fn untagged_sections_get_the_current_tag_like_an_unknown_one() {
	let current = omp_edit::store::file_hash(UNTAGGED_TEXT);
	for header in ["a.txt#AUTO", "a.txt#????", "a.txt#", "a.txt#*", "a.txt#PLACEHOLDER", "a.txt"] {
		let workspace = common::Workspace::new(EditMode::Hashline);
		workspace.write("a.txt", UNTAGGED_TEXT);
		let writer = common::DiskWriter::default();
		let error = workspace
			.apply_json(&json!({ "input": format!("[{header}]\nPUT 2.=2:\n+BETA\n") }), &writer)
			.await
			.expect_err("an untagged section must not apply")
			.to_string();
		assert!(
			error.contains(&format!("the header needs this file's current tag, #{current}.")),
			"{header}: {error}"
		);
		assert!(
			error.contains(&format!("The current file hashes to #{current}.")),
			"{header}: {error}"
		);
		assert!(error.contains("*2:beta"), "{header}: {error}");
		assert!(writer.requests.lock().is_empty(), "{header}");
		assert_eq!(workspace.read("a.txt").as_deref(), Some(UNTAGGED_TEXT), "{header}");

		// The returned tag is enough to apply the same body without a read.
		workspace
			.apply_json(&json!({ "input": format!("[a.txt#{current}]\nPUT 2.=2:\n+BETA\n") }), &writer)
			.await
			.expect("resend with the returned tag");
		assert_eq!(workspace.read("a.txt").as_deref(), Some("alpha\nBETA\ngamma\n"), "{header}");
	}
}

#[tokio::test]
async fn untagged_head_and_tail_inserts_do_not_apply() {
	// A section with no tag at all never applies.
	for header in ["a.txt#AUTO", "a.txt"] {
		let workspace = common::Workspace::new(EditMode::Hashline);
		workspace.write("a.txt", UNTAGGED_TEXT);
		let error = workspace
			.apply_json(
				&json!({ "input": format!("[{header}]\nPUT >$:\n+delta\n") }),
				&common::DiskWriter::default(),
			)
			.await
			.expect_err("an untagged append must not apply")
			.to_string();
		assert!(error.contains("the header needs this file's current tag"), "{header}: {error}");
		assert_eq!(workspace.read("a.txt").as_deref(), Some(UNTAGGED_TEXT), "{header}");
	}
}

#[tokio::test]
async fn head_and_tail_inserts_need_a_tag_this_session_issued_for_the_file() {
	// A tag the session never issued (made up, or a `[path#TAG]` row copied
	// from text the model read) does not reach a file it never saw.
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", UNTAGGED_TEXT);
	for op in ["PUT >$:", "PUT <1:"] {
		workspace
			.apply_json(
				&json!({ "input": format!("[a.txt#0000]\n{op}\n+pwned\n") }),
				&common::DiskWriter::default(),
			)
			.await
			.expect_err("an unissued tag must not apply");
		assert_eq!(workspace.read("a.txt").as_deref(), Some(UNTAGGED_TEXT), "{op}");
	}

	// A tag it issued for an earlier version still appends past the drift.
	let stale = workspace.snapshot("a.txt", "alpha\n", None);
	let outcome = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{stale}]\nPUT >$:\n+delta\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect("a stale tag from this session applies head/tail edits");
	assert!(outcome.text.contains("despite a stale snapshot tag"), "{}", outcome.text);
	assert_eq!(workspace.read("a.txt").as_deref(), Some(&*format!("{UNTAGGED_TEXT}delta\n")));
}

#[tokio::test]
async fn header_only_input_gets_the_current_tag() {
	let current = omp_edit::store::file_hash(UNTAGGED_TEXT);
	for header in [
		"[a.txt#AUTO]",
		"[a.txt#0000]",
		"[a.txt]",
		&format!("[a.txt#{current}]"),
		"\u{feff}[a.txt#AUTO]",
		&format!("\u{feff}[a.txt#{current}]"),
	] {
		let workspace = common::Workspace::new(EditMode::Hashline);
		workspace.write("a.txt", UNTAGGED_TEXT);
		let writer = common::DiskWriter::default();
		let error = workspace
			.apply_json(&json!({ "input": format!("{header}\n") }), &writer)
			.await
			.expect_err("a header with no ops must not apply")
			.to_string();
		assert!(
			error.starts_with(&format!(
				"Edit rejected for a.txt: no ops follow the header; put them under this file's \
				 current tag, #{current}."
			)),
			"{header}: {error}"
		);
		// The reply names the op forms, so the resend needs no lookup of the
		// syntax.
		for form in ["`PUT N.=M:`", "`PUT <N:`", "`PUT >N:`", "`+`-prefixed body rows", "`CUT N.=M`"]
		{
			assert!(error.contains(form), "{header}: {form}: {error}");
		}
		assert!(writer.requests.lock().is_empty(), "{header}");
	}
}

#[tokio::test]
async fn header_only_reply_records_nothing_so_the_resend_meets_the_unread_guard() {
	// The reply shows no rows, so it records no snapshot: a resend under its
	// tag gets the guard a tag with no retained read gets, which applies short
	// lines and rejects one that may have been shown cut.
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let wide = "x".repeat(600);
	let text = format!("alpha\n{wide}\ngamma\n");
	workspace.write("a.txt", &text);
	let current = omp_edit::store::file_hash(&text);
	let writer = common::DiskWriter::default();
	workspace
		.apply_json(&json!({ "input": "[a.txt#AUTO]\n" }), &writer)
		.await
		.expect_err("a header with no ops must not apply");
	let error = workspace
		.apply_json(&json!({ "input": format!("[a.txt#{current}]\nPUT 2.=2:\n+y\n") }), &writer)
		.await
		.expect_err("a wide line no read showed whole")
		.to_string();
	assert!(error.contains("no retained read shows them in full"), "{error}");
	assert!(writer.requests.lock().is_empty());
	workspace
		.apply_json(&json!({ "input": format!("[a.txt#{current}]\nPUT 1.=1:\n+ALPHA\n") }), &writer)
		.await
		.expect("a short line applies under the returned tag");
	assert_eq!(workspace.read("a.txt").unwrap(), format!("ALPHA\n{wide}\ngamma\n"));
}

#[tokio::test]
async fn placeholder_section_does_not_borrow_a_same_path_tag() {
	let current = omp_edit::store::file_hash(UNTAGGED_TEXT);
	for placeholder in ["AUTO", "????", ""] {
		for input in [
			format!("[a.txt#{placeholder}]\nPUT 1.=1:\n+A\n[a.txt#{current}]\nPUT 2.=2:\n+B\n"),
			format!("[a.txt#{current}]\nPUT 1.=1:\n+A\n[a.txt#{placeholder}]\nPUT 2.=2:\n+B\n"),
		] {
			let workspace = common::Workspace::new(EditMode::Hashline);
			workspace.write("a.txt", UNTAGGED_TEXT);
			let writer = common::DiskWriter::default();
			let error = workspace
				.apply_json(&json!({ "input": input }), &writer)
				.await
				.expect_err("a placeholder section must not apply under another header's tag")
				.to_string();
			assert!(
				error.contains(&format!("the header needs this file's current tag, #{current}.")),
				"{input}: {error}"
			);
			assert!(writer.requests.lock().is_empty(), "{input}");
			assert_eq!(workspace.read("a.txt").as_deref(), Some(UNTAGGED_TEXT), "{input}");
		}
	}
}

#[tokio::test]
async fn untagged_section_for_a_missing_file_points_at_write() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	for input in
		["[new.txt#AUTO]\nPUT 1.=1:\n+x\n", "[new.txt]\nPUT 1.=1:\n+x\n", "[new.txt#????]\n"]
	{
		let error = workspace
			.apply_json(&json!({ "input": input }), &common::DiskWriter::default())
			.await
			.expect_err("missing file")
			.to_string();
		assert_eq!(
			error, "File not found: new.txt. Use the write tool to create new files.",
			"{input}"
		);
	}
}

#[test]
fn completed_preview_surfaces_the_current_tag_for_an_untagged_section() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", UNTAGGED_TEXT);
	let mut session = workspace.session();
	session.set_args_json(&json!({ "input": "[a.txt#AUTO]\nPUT 1.=1:\n+A\n" }).to_string());
	session.finish();
	let batch = session.preview();
	let current = omp_edit::store::file_hash(UNTAGGED_TEXT);
	let error = batch.files[0].error.as_deref().unwrap_or_default();
	assert!(error.contains(&format!("The current file hashes to #{current}.")), "{error}");
}

#[tokio::test]
async fn missing_path_with_a_known_name_and_tag_is_rejected_not_rebound() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	let target = workspace.write("correct/target.ts", "const value = 1;\n");
	let tag = workspace.snapshot("correct/target.ts", "const value = 1;\n", None);
	let input = format!("[wrong/target.ts#{tag}]\nREM\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &common::DiskWriter::default())
		.await
		.expect_err("a missing header path must not rebind onto another file");

	assert!(target.exists());
	let issued_for = omp_edit::path_policy::canonical_key(&target);
	assert!(
		error.to_string().contains(&format!(
			"File not found: wrong/target.ts. Hash #{tag} was issued in this session for {}",
			issued_for.display()
		)),
		"{error}"
	);
}

#[tokio::test]
async fn identical_file_that_never_held_the_tag_is_rejected() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	let text = "const shared = 1;\n";
	let read = workspace.write("wt/x.ts", text);
	workspace.write("x.ts", text);
	let tag = workspace.snapshot("wt/x.ts", text, None);
	let writer = common::DiskWriter::default();
	let error = workspace
		.apply_json(
			&json!({ "input": format!("[x.ts#{tag}]\nPUT 1.=1:\n+const shared = 2;\n") }),
			&writer,
		)
		.await
		.expect_err("a tag issued only for wt/x.ts must not edit x.ts");

	assert_eq!(workspace.read("x.ts").as_deref(), Some(text));
	let origin = omp_edit::path_policy::canonical_key(&read);
	assert!(
		error
			.to_string()
			.contains(&format!("hash #{tag} was issued in this session for {}", origin.display())),
		"{error}"
	);
}

#[test]
fn completed_preview_surfaces_stale_hash_error() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "a\n");
	let mut session = workspace.session();
	session.set_args_json(&json!({ "input": "[a.txt#FFFF]\nPUT 1.=1:\n+A\n" }).to_string());
	session.finish();
	let batch = session.preview();
	assert!(!batch.streaming);
	assert!(
		batch.files[0]
			.error
			.as_deref()
			.is_some_and(|error| error.contains("not from this session"))
	);
}

#[tokio::test]
async fn file_ops_reject_a_tag_that_does_not_match_the_file() {
	for op in ["REM", "MV b.txt"] {
		for recorded in [false, true] {
			let workspace = common::Workspace::new(EditMode::Hashline);
			workspace.write("a.txt", "current\n");
			let tag = if recorded {
				workspace.snapshot("a.txt", "old\n", None)
			} else {
				"0000".to_owned()
			};
			assert_ne!(tag, omp_edit::store::file_hash("current\n"));
			let writer = common::DiskWriter::default();
			let error = workspace
				.apply_json(&json!({ "input": format!("[a.txt#{tag}]\n{op}\n") }), &writer)
				.await
				.expect_err("a file op under a non-matching tag must be rejected")
				.to_string();
			let reason = if recorded {
				"file changed between read and edit"
			} else {
				"not from this session"
			};
			assert!(error.contains(reason), "{op} recorded={recorded}: {error}");
			assert!(writer.requests.lock().is_empty());
			assert_eq!(workspace.read("a.txt").as_deref(), Some("current\n"));
			assert_eq!(workspace.read("b.txt"), None);
		}
	}
}

#[tokio::test]
async fn head_insert_still_applies_across_a_stale_tag() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "current\n");
	let tag = workspace.snapshot("a.txt", "old\n", None);
	let outcome = workspace
		.apply_json(
			&json!({ "input": format!("[a.txt#{tag}]\nPUT <1:\n+head\nMV b.txt\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect("head insert is content-independent");
	assert_eq!(workspace.read("a.txt"), None);
	assert_eq!(workspace.read("b.txt").as_deref(), Some("head\ncurrent\n"));
	assert!(outcome.text.contains("despite a stale snapshot tag"), "{}", outcome.text);
}

/// A body that restates both neighbouring lines and is too short for its
/// range: `PUT 3.=5:` restates `alive = true;` above and the `isAlive()`
/// header below, with one blank row between them for three range rows. Its
/// repair used to drop only the trailing echo, writing `alive = true;` twice
/// and deleting `constructor() {}` while reporting success. It is refused,
/// the file is left as it was, and the resend the refusal asks for applies.
#[tokio::test]
async fn refuses_a_short_body_that_restates_both_neighbours_and_applies_the_resend() {
	const PROBE: &str = "class Probe {\n\talive = true;\n\n\tconstructor() {}\n\n\tisAlive(): \
	                     boolean {\n\t\treturn this.alive;\n\t}\n}\n";
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("probe.ts", PROBE);
	let tag = workspace.snapshot("probe.ts", PROBE, None);
	let error = workspace
		.apply_json(
			&json!({
				"input": format!(
					"[probe.ts#{tag}]\nPUT 3.=5:\n+\talive = true;\n+\n+\tisAlive(): boolean {{\n"
				)
			}),
			&common::DiskWriter::default(),
		)
		.await
		.expect_err("a body too short between two echoes must not apply")
		.to_string();
	assert!(
		error.contains("`PUT 3.=5:` rejected: the body restates both")
			&& error.contains("they leave out lines 4-5"),
		"{error}"
	);
	assert_eq!(workspace.read("probe.ts").as_deref(), Some(PROBE));
	workspace
		.apply_json(
			&json!({ "input": format!("[probe.ts#{tag}]\nPUT 3.=5:\n+\n") }),
			&common::DiskWriter::default(),
		)
		.await
		.expect("the resend covers exactly the changed lines");
	assert_eq!(
		workspace.read("probe.ts").as_deref(),
		Some(
			"class Probe {\n\talive = true;\n\n\tisAlive(): boolean {\n\t\treturn \
			 this.alive;\n\t}\n}\n"
		)
	);
}

/// Shapes that lost a range row while reporting success, each refused with
/// the file left as it was:
/// - a body that restates the line above twice, in a file with no parser (the
///   first copy was dropped as an echo and the second written as content,
///   deleting `z = 3`);
/// - a one-sided too-short group in a patch whose other group's repair made the
///   file parse (the short group was applied as written, writing `const a = 1;`
///   twice and deleting `const c = 3;`).
#[tokio::test]
async fn refuses_echo_shapes_that_lost_rows_and_leaves_the_file_unchanged() {
	const ROWS: &str = "x = 1\ny = 2\nz = 3\nw = 4\n";
	const MULTI: &str =
		"const a = 1;\nconst b = 2;\nconst c = 3;\nconst d = 4;\nfunction f() {\n\treturn 1;\n}\n";
	let cases = [
		("r.txt", ROWS, "PUT 2.=3:\n+x = 1\n+x = 1\n+Y = 2\n", "`PUT 2.=3:` rejected"),
		(
			"m.ts",
			MULTI,
			"PUT 2.=3:\n+const a = 1;\n+const B = 2;\nPUT 6.=6:\n+\treturn 1;\n+}\n",
			"`PUT 2.=3:` rejected",
		),
	];
	for (path, text, ops, refusal) in cases {
		let workspace = common::Workspace::new(EditMode::Hashline);
		workspace.write(path, text);
		let tag = workspace.snapshot(path, text, None);
		let error = workspace
			.apply_json(
				&json!({ "input": format!("[{path}#{tag}]\n{ops}") }),
				&common::DiskWriter::default(),
			)
			.await
			.expect_err(path)
			.to_string();
		assert!(error.contains(refusal), "{path}: {error}");
		assert_eq!(workspace.read(path).as_deref(), Some(text), "{path}");
	}
}

/// A repair that keeps a source row outside the restated copy: the copy then
/// sits inside the rows the patch writes, where a check at their edges does
/// not see it. This `PUT 2.=4:` restates the `{children}` line just below the
/// range and is a row short of it. The repair kept the range's `>` row, so
/// the result wrote `{children}` twice and deleted the `style=` attribute,
/// and it parsed, so only this check stops it.
#[tokio::test]
async fn refuses_a_repair_whose_kept_row_hides_a_restated_copy() {
	const GRID: &str = "\t\t<div\n\t\t\tclassName=\"stat-grid \
	                    rise\"\n\t\t\tstyle={min}\n\t\t>\n\t\t\t{children}\n\t\t</div>\n";
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("Stat.tsx", GRID);
	let tag = workspace.snapshot("Stat.tsx", GRID, None);
	let error = workspace
		.apply_json(
			&json!({
				"input": format!(
					"[Stat.tsx#{tag}]\nPUT 2.=4:\n+\t\t\tclassName=\"stat-grid rise\"\n+\t\t\t{{children}}\n"
				)
			}),
			&common::DiskWriter::default(),
		)
		.await
		.expect_err("a repair that keeps a row must not hide the restated copy")
		.to_string();
	assert!(error.contains("`PUT 2.=4:` rejected"), "{error}");
	assert_eq!(workspace.read("Stat.tsx").as_deref(), Some(GRID));
}

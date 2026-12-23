mod common;

use omp_edit::{
	EditError, EditMode, ModeEngine, UrlAnswer,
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
	assert!(error.contains("\n*4:\n"), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some(text));

	workspace
		.apply_json(&args, &writer)
		.await
		.expect("one reveal should cover the range, including its trailing newline anchor");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("one\nchanged\n"));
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
async fn multi_section_rejection_names_every_section_and_says_none_applied() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "a\n");
	workspace.write("b.txt", "b\n");
	let a_tag = workspace.snapshot("a.txt", "a\n", None);
	workspace.snapshot("b.txt", "b\n", None);
	let writer = common::DiskWriter::default();
	let input = format!("[a.txt#{a_tag}]\nPUT 1.=1:\n+A\n[b.txt#0000]\nPUT 1.=1:\n+B\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("the unknown-tag section must reject the whole patch");
	assert_eq!(error.kind(), "unknown_tag");
	let error = error.to_string();
	assert!(error.contains("No file was modified"), "{error}");
	assert!(error.contains("Sections not applied:"), "{error}");
	assert!(error.contains("a.txt") && error.contains("b.txt"), "{error}");
	// Order is judged inside the trailer: the primary diagnostic already
	// names the rejected section (b.txt) before the trailer lists both.
	let trailer = error
		.split("Sections not applied:")
		.nth(1)
		.expect("trailer");
	assert!(
		trailer.find("a.txt").expect("a.txt named") < trailer.find("b.txt").expect("b.txt named"),
		"{error}"
	);
	assert!(error.contains("carry forward"), "{error}");
	assert!(writer.requests.lock().is_empty(), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("a\n"));
	assert_eq!(workspace.read("b.txt").as_deref(), Some("b\n"));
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

/// Regression: a multi-section patch whose second section is a byte-identical
/// no-op was rejected with the bare no-change diagnostic and no trailer, so a
/// valid first section could look applied. The rejection must name every
/// section in input order and say none applied, and write nothing.
#[tokio::test]
async fn multi_section_noop_rejection_names_every_section_and_says_none_applied() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "a\n");
	workspace.write("b.txt", "b\n");
	let a_tag = workspace.snapshot("a.txt", "a\n", None);
	let b_tag = workspace.snapshot("b.txt", "b\n", None);
	let writer = common::DiskWriter::default();
	let input = format!("[a.txt#{a_tag}]\nPUT 1.=1:\n+A\n[b.txt#{b_tag}]\nPUT 1.=1:\n+b\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("the no-op section must reject the whole patch");
	assert_eq!(error.kind(), "no_change");
	let error = error.to_string();
	assert!(error.contains("produced no change"), "{error}");
	assert!(error.contains("No file was modified"), "{error}");
	assert!(error.contains("Sections not applied:"), "{error}");
	assert!(error.contains("a.txt") && error.contains("b.txt"), "{error}");
	// Order is judged inside the trailer: the no-change diagnostic already
	// names the no-op section (b.txt) before the trailer lists both.
	let trailer = error
		.split("Sections not applied:")
		.nth(1)
		.expect("trailer");
	assert!(
		trailer.find("a.txt").expect("a.txt named") < trailer.find("b.txt").expect("b.txt named"),
		"{error}"
	);
	assert!(error.contains("carry forward"), "{error}");
	assert!(writer.requests.lock().is_empty(), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("a\n"));
	assert_eq!(workspace.read("b.txt").as_deref(), Some("b\n"));
}

/// Regression: a multi-section patch targeting a non-UTF8 file was rejected
/// with the bare invalid-UTF8 error and no trailer, so a valid first section
/// could look applied. The rejection must name every section in input order
/// and say none applied, and write nothing.
#[tokio::test]
async fn multi_section_invalid_utf8_rejection_names_every_section_and_says_none_applied() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "a\n");
	let invalid: &[u8] = b"name=caf\xe9\n";
	std::fs::write(workspace.cwd().join("b.txt"), invalid).expect("write invalid fixture file");
	let a_tag = workspace.snapshot("a.txt", "a\n", None);
	let writer = common::DiskWriter::default();
	let input = format!("[a.txt#{a_tag}]\nPUT 1.=1:\n+A\n[b.txt#0000]\nPUT 1.=1:\n+B\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("the non-UTF8 section must reject the whole patch");
	assert_eq!(error.kind(), "invalid_utf8");
	let error = error.to_string();
	assert!(error.contains("is not valid UTF-8"), "{error}");
	assert!(error.contains("No file was modified"), "{error}");
	assert!(error.contains("Sections not applied:"), "{error}");
	assert!(error.contains("a.txt") && error.contains("b.txt"), "{error}");
	// Order is judged inside the trailer: the UTF-8 diagnostic already
	// names the undecodable section (b.txt) before the trailer lists both.
	let trailer = error
		.split("Sections not applied:")
		.nth(1)
		.expect("trailer");
	assert!(
		trailer.find("a.txt").expect("a.txt named") < trailer.find("b.txt").expect("b.txt named"),
		"{error}"
	);
	assert!(error.contains("carry forward"), "{error}");
	assert!(writer.requests.lock().is_empty(), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("a\n"));
	assert_eq!(std::fs::read(workspace.cwd().join("b.txt")).expect("b.txt still on disk"), invalid);
}

/// Regression (f): two sections resolve to the same canonical file (`a.txt`
/// and `./a.txt`) while a valid sibling section for `b.txt` stages fine. The
/// duplicate-canonical rejection is `Apply`, so it returned without the
/// trailer and `b.txt` — never named — could look applied. The reply must
/// keep kind `apply`, name the dropped sibling in the trailer, and write
/// nothing.
#[tokio::test]
async fn multi_section_duplicate_target_rejection_names_sibling_and_keeps_apply_kind() {
	let workspace = common::Workspace::new(EditMode::Hashline);
	workspace.write("a.txt", "a\n");
	workspace.write("b.txt", "b\n");
	let a_tag = workspace.snapshot("a.txt", "a\n", None);
	let b_tag = workspace.snapshot("b.txt", "b\n", None);
	let writer = common::DiskWriter::default();
	let input = format!(
		"[a.txt#{a_tag}]\nPUT 1.=1:\n+A\n[./a.txt#{a_tag}]\nPUT 1.=1:\n+AA\n[b.txt#{b_tag}]\nPUT \
		 1.=1:\n+B\n"
	);
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("duplicate canonical targets must reject the whole patch");
	assert_eq!(error.kind(), "apply");
	let error = error.to_string();
	assert!(error.contains("resolve to the same file"), "{error}");
	assert!(error.contains("No file was modified"), "{error}");
	assert!(error.contains("Sections not applied:"), "{error}");
	assert!(error.contains("a.txt") && error.contains("b.txt"), "{error}");
	// Order is judged inside the trailer: the duplicate-target diagnostic
	// already names the rejected section (a.txt) before the trailer lists
	// every section in input order.
	let trailer = error
		.split("Sections not applied:")
		.nth(1)
		.expect("trailer");
	assert!(
		trailer.find("a.txt").expect("a.txt named") < trailer.find("b.txt").expect("b.txt named"),
		"{error}"
	);
	assert!(error.contains("carry forward"), "{error}");
	assert!(writer.requests.lock().is_empty(), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some("a\n"));
	assert_eq!(workspace.read("b.txt").as_deref(), Some("b\n"));
}

/// Regression (c): the unseen-lines aggregate names the unseen file itself,
/// so a valid sibling section (`b.txt`) that staged `Ok` but was dropped was
/// never mentioned. The trailer must name `b.txt` (not as a `[b.txt]:`
/// rejected prefix), keep kind `unseen_lines`, leave both files unchanged,
/// and the identical resend — now that the reply revealed the unseen rows —
/// must apply both sections.
#[tokio::test]
async fn multi_section_unseen_lines_rejection_names_valid_sibling_and_resend_applies_both() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	let a_text = numbered_lines(30);
	workspace.write("a.txt", &a_text);
	let a_tag = workspace.snapshot("a.txt", &a_text, Some(&[1, 2, 3]));
	workspace.write("b.txt", "b\n");
	let b_tag = workspace.snapshot("b.txt", "b\n", None);
	let writer = common::DiskWriter::default();
	let input = format!("[a.txt#{a_tag}]\nPUT 20.=20:\n+X\n[b.txt#{b_tag}]\nPUT 1.=1:\n+B\n");
	let error = workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect_err("the unseen-line section must reject the whole patch");
	assert_eq!(error.kind(), "unseen_lines");
	let error = error.to_string();
	assert!(error.contains("No file was modified"), "{error}");
	assert!(error.contains("Sections not applied:"), "{error}");
	assert!(error.contains("a.txt") && error.contains("b.txt"), "{error}");
	// Order is judged inside the trailer: the unseen-lines diagnostic already
	// names the rejected section (a.txt) before the trailer lists both.
	let trailer = error
		.split("Sections not applied:")
		.nth(1)
		.expect("trailer");
	assert!(
		trailer.find("a.txt").expect("a.txt named") < trailer.find("b.txt").expect("b.txt named"),
		"{error}"
	);
	assert!(error.contains("carry forward"), "{error}");
	assert!(!error.contains("[b.txt]:"), "{error}");
	assert!(writer.requests.lock().is_empty(), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some(a_text.as_str()));
	assert_eq!(workspace.read("b.txt").as_deref(), Some("b\n"));

	// The unseen-lines reply showed the rows around line 20, so the identical
	// resend applies both sections — the recovery contract the trailer's
	// carry-forward advice relies on.
	workspace
		.apply_json(&json!({ "input": input }), &writer)
		.await
		.expect("identical resend applies after the reply revealed the unseen rows");
	assert!(
		workspace
			.read("a.txt")
			.unwrap()
			.contains("line 19\nX\nline 21\n")
	);
	assert_eq!(workspace.read("b.txt").as_deref(), Some("B\n"));
}

/// Regression: with seen-line enforcement on, an unseen anchor in the first
/// section records its rows as seen when its diagnostic is built. A later
/// unresolved-URL section must not discard that diagnostic for the bare
/// `UnresolvedUrl`: the reply must stay the unseen-lines aggregate (with
/// trailer), so the rows are only credited once the model has seen the
/// reply. When no reply is pending, the typed URL return is unchanged.
#[tokio::test]
async fn unseen_reply_is_not_discarded_for_a_later_unresolved_url() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.enforce_seen_lines = true;
	workspace.config.policy.url_schemes = vec!["local".into()];
	let a_text = numbered_lines(30);
	workspace.write("a.txt", &a_text);
	// Only rows 1-3 were displayed, so line 20 is unseen.
	let a_tag = workspace.snapshot("a.txt", &a_text, Some(&[1, 2, 3]));
	// The URL section carries the backing file's own tag, not a.txt's:
	// snapshot keys by absolute path, so this registers the tag under the
	// resolved location the resend will stage against.
	let sandbox = tempfile::tempdir().expect("sandbox");
	let backing = sandbox.path().join("b.md");
	std::fs::write(&backing, "b\n").expect("write backing file");
	let b_tag = workspace.snapshot(backing.to_str().expect("backing path"), "b\n", None);
	// The quoted header is what inspection misses: preflight keeps the quotes
	// around the path, staging strips them, so `begin_apply_url_targets`
	// never asks for this URL and only staging meets it unresolved.
	let input = format!(
		"[a.txt#{a_tag}]\nPUT 20.=20:\n+X\n[{url}#{b_tag}]\nPUT 1.=1:\n+B\n",
		url = "\"local://b.md\""
	);
	let writer = common::DiskWriter::default();
	let mut session = workspace.session();
	session.set_args_json(&json!({ "input": input }).to_string());
	session.finish();
	assert_eq!(
		session.begin_apply_url_targets(),
		Vec::<String>::new(),
		"inspection keeps the quoted header, so preflight misses the URL"
	);
	let error = session
		.apply(omp_edit::ApplyRequest::default(), &writer)
		.await
		.expect_err("the unseen-line reply must survive the unresolved URL");
	assert_eq!(error.kind(), "unseen_lines", "{error}");
	assert_eq!(session.take_unresolved(), ["local://b.md"]);
	let error = error.to_string();
	assert!(error.contains("No file was modified"), "{error}");
	assert!(error.contains("Sections not applied:"), "{error}");
	let trailer = error
		.split("Sections not applied:")
		.nth(1)
		.expect("trailer");
	assert!(
		trailer.find("a.txt").expect("a.txt named")
			< trailer.find("local://b.md").expect("the URL section named"),
		"{error}"
	);
	assert!(!error.contains("Internal URL not resolved yet"), "{error}");
	assert!(writer.requests.lock().is_empty(), "{error}");
	assert_eq!(workspace.read("a.txt").as_deref(), Some(a_text.as_str()));

	// Nothing was credited invisibly: the reply already recorded the rows it
	// showed, so resolving the URL and resending the identical payload now
	// applies both sections — the unseen diagnostic reached the model first.
	let mut retry = workspace.session();
	retry.set_args_json(&json!({ "input": input }).to_string());
	retry.finish();
	// Enter the apply phase first (as the native caller does): a later
	// `begin_apply` would forget this answer.
	assert_eq!(retry.begin_apply_url_targets(), Vec::<String>::new());
	retry.provide("local://b.md".into(), UrlAnswer::Backed {
		path:          backing.clone(),
		plan_writable: false,
	});
	retry
		.apply(omp_edit::ApplyRequest::default(), &writer)
		.await
		.expect("resend applies once the unseen reply was returned and the URL resolved");
	assert!(
		workspace
			.read("a.txt")
			.unwrap()
			.contains("line 19\nX\nline 21\n")
	);
	assert_eq!(std::fs::read_to_string(&backing).expect("backing file"), "B\n");
}

/// Companion: with no unseen-lines reply pending, a later unresolved URL
/// keeps its typed, trailer-free return so the host retry fires as before.
#[tokio::test]
async fn unresolved_url_without_a_pending_reply_stays_typed() {
	let mut workspace = common::Workspace::new(EditMode::Hashline);
	workspace.config.policy.url_schemes = vec!["local".into()];
	workspace.write("a.txt", "a\n");
	let a_tag = workspace.snapshot("a.txt", "a\n", None);
	let input = format!(
		"[a.txt#{a_tag}]\nPUT 1.=1:\n+A\n[{url}#{a_tag}]\nPUT 1.=1:\n+B\n",
		url = "\"local://b.md\""
	);
	let mut session = workspace.session();
	session.set_args_json(&json!({ "input": input }).to_string());
	session.finish();
	let error = session
		.apply(omp_edit::ApplyRequest::default(), &common::DiskWriter::default())
		.await
		.expect_err("the unresolved URL must reject the whole patch");
	assert!(matches!(&error, EditError::UnresolvedUrl(url) if url == "local://b.md"), "{error}");
	assert_eq!(error.kind(), "unresolved_url");
	assert!(!error.to_string().contains("Sections not applied:"), "{error}");
	assert_eq!(session.take_unresolved(), ["local://b.md"]);
	assert_eq!(workspace.read("a.txt").as_deref(), Some("a\n"));
}

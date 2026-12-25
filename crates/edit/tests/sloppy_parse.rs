mod common;

use common::{DiskWriter, Workspace};
use omp_edit::{EditMode, modes::sloppy::parse::extract_inline_sloppy_regions};

#[tokio::test]
async fn retired_actions_are_not_recovered_on_any_target_spelling() {
	let ws = Workspace::new(EditMode::Sloppy);
	ws.write("a.ts", "function old() {\n  old();\n}\nnew();\n");
	ws.write("a.ts all", "old();\n");
	let writer = DiskWriter::default();
	for header in ["*** Edit File:", "*** Update File:", "@@:open"] {
		for operation in [
			"*** Find\nold();\n*** Replace\nchanged();",
			"*** Find all\nold();\n*** Replace\nnew();",
			"*** Find all\nold();\n*** Insert After\nnew();",
			"*** Find\nold();\n*** Cut\n*** Find\nnew();\n*** Paste Before",
			"*** Find\nold();\n*** Paste After",
			"*** Replace Block: function old(\nfunction new() {}",
			"*** Delete Block: function old(",
			"*** Cut Block: function old(\n*** Paste After Block: new();",
			"*** Insert Before Block: function old(\nadded();",
			"*** Insert After Block: function old(\nadded();",
		] {
			let input = format!("{header} a.ts\n{operation}");
			ws.apply_raw(&input, &writer).await.unwrap_err();
			assert!(writer.requests.lock().is_empty(), "{input}");
		}
	}
	for header in ["*** Edit File:", "*** Update File:", " @@:open", "@@:Open", "@@:opener"] {
		let input = format!("{header} a.ts\n@@:find\nold();\n@@:rep\nchanged();");
		ws.apply_raw(&input, &writer).await.unwrap_err();
		assert!(writer.requests.lock().is_empty(), "{input}");
	}
	// An unquoted modifier must not select a.ts or silently edit a.ts all.
	ws.apply_raw("@@:open a.ts all\n@@:find\nold();\n@@:rep\nchanged();", &writer)
		.await
		.unwrap_err();
	assert!(writer.requests.lock().is_empty());

	ws.apply_raw("@@:open \"a.ts all\"\n@@:find\nold();\n@@:rep\nchanged();", &writer)
		.await
		.unwrap();
	assert_eq!(ws.read("a.ts all").as_deref(), Some("changed();\n"));
	assert_eq!(ws.read("a.ts").as_deref(), Some("function old() {\n  old();\n}\nnew();\n"));
}

#[tokio::test]
async fn malformed_raw_pairs_never_commit_an_earlier_file() {
	let ws = Workspace::new(EditMode::Sloppy);
	ws.write("a.txt", "old\n");
	ws.write("b.txt", "context\n");
	let writer = DiskWriter::default();
	for suffix in [
		"@@:rep\n-context\n+new",
		"@@:repn\n-context\n+new",
		"*** Find all\ncontext\n*** ReplaceN\nnew",
		"@@:find\n@@:rep\nnew",
		"@@:find\ncontext",
		"@@:find\ncontext\n@@:find\nother\n@@:rep\nnew",
		"@@:find\ncontext\n@@:rep\nnew\n@@:repn\nother",
	] {
		let input = format!("@@:open a.txt\n@@:find\nold\n@@:rep\nnew\n@@:open b.txt\n{suffix}");
		ws.apply_raw(&input, &writer).await.unwrap_err();
		assert!(writer.requests.lock().is_empty(), "{input}");
		assert_eq!(ws.read("a.txt").as_deref(), Some("old\n"));
		assert_eq!(ws.read("b.txt").as_deref(), Some("context\n"));
	}
}

#[tokio::test]
async fn find_and_replace_preserve_prefixes_and_whitespace_verbatim() {
	let ws = Workspace::new(EditMode::Sloppy);
	ws.write("a.txt", "\tcontext  \n-old  \n+old\n-*** Edit File: literal\n\nend\n");
	let input = concat!(
		"@@:open a.txt\n@@:find\n",
		"\tcontext  \n-old  \n+old\n-*** Edit File: literal\n\nend\n",
		"@@:rep\n",
		"\tcontext  \n-new  \n+new\n  leading spaces\n\tending tab\t\n+*** ReplaceN\n\nend\n",
	);
	ws.apply_raw(input, &DiskWriter::default()).await.unwrap();
	assert_eq!(
		ws.read("a.txt").as_deref(),
		Some(concat!(
			"\tcontext  \n-new  \n+new\n  leading spaces\n",
			"\tending tab\t\n+*** ReplaceN\n\nend\n",
		))
	);
}

#[tokio::test]
async fn an_empty_replacement_differs_from_a_blank_or_whitespace_row() {
	for (row, expected) in
		[("", "before\nafter\n"), ("\n", "before\n\nafter\n"), (" \t  \n", "before\n \t  \nafter\n")]
	{
		let ws = Workspace::new(EditMode::Sloppy);
		ws.write("a.txt", "before\nold\nafter\n");
		let input = format!("@@:open a.txt\n@@:find\nold\n@@:rep\n{row}");
		ws.apply_raw(&input, &DiskWriter::default()).await.unwrap();
		assert_eq!(ws.read("a.txt").as_deref(), Some(expected), "{row:?}");
	}
}

#[tokio::test]
async fn context_can_disambiguate_repeated_text_and_interleave_changes() {
	let ws = Workspace::new(EditMode::Sloppy);
	ws.write("a.txt", "first\nold\nshared\nremove\nsecond\nold\nshared\nremove\n");
	let input =
		"@@:open a.txt\n@@:find\nsecond\nold\nshared\nremove\n@@:rep\nsecond\nnew\nshared\nadded";
	ws.apply_raw(input, &DiskWriter::default()).await.unwrap();
	assert_eq!(
		ws.read("a.txt").as_deref(),
		Some("first\nold\nshared\nremove\nsecond\nnew\nshared\nadded\n")
	);
}

#[tokio::test]
async fn earlier_changes_do_not_create_an_ambiguous_match_for_a_later_find() {
	let ws = Workspace::new(EditMode::Sloppy);
	ws.write("a.txt", "first\nsecond\n");
	let input = "@@:open a.txt\n@@:find\nfirst\n@@:rep\nsecond\n@@:find\nsecond\n@@:rep\nthird";
	ws.apply_raw(input, &DiskWriter::default()).await.unwrap();
	assert_eq!(ws.read("a.txt").as_deref(), Some("second\nthird\n"));
}

#[tokio::test]
async fn repeated_paths_coalesce_without_reordering_their_operations() {
	let ws = Workspace::new(EditMode::Sloppy);
	ws.write("a.ts", "one\ntwo\n");
	ws.write("b.ts", "red\nred\n");
	let input = concat!(
		"@@:open a.ts\n@@:find\none\n@@:rep\n1\n",
		"@@:open b.ts\n@@:find\nred\n@@:repn\nblue\n",
		"@@:open a.ts\n@@:find\ntwo\n@@:rep\n2",
	);
	let writer = DiskWriter::default();
	ws.apply_raw(input, &writer).await.unwrap();
	assert_eq!(writer.requests.lock().len(), 2);
	assert_eq!(ws.read("a.ts").as_deref(), Some("1\n2\n"));
	assert_eq!(ws.read("b.ts").as_deref(), Some("blue\nblue\n"));
}

#[test]
fn extracts_disjoint_regions_with_explicit_boundaries_and_utf16_offsets() {
	let first = "@@:open a.ts\n@@:find\none();\n@@:rep\ntwo();\n\\*** End Patch";
	let second = "@@:open b.ts\n@@:find\nred();\n@@:repn\nblue();";
	let prefix = "Before 🦀.\n";
	let text = format!("{prefix}{first}\n*** End Patch\nBetween.\n{second}\n*** End Patch");
	let regions = extract_inline_sloppy_regions(&text);
	assert_eq!(regions.len(), 2);
	assert_eq!(regions[0].start, prefix.encode_utf16().count());
	assert_eq!(regions[0].payload, first);
	assert_eq!(regions[1].payload, second);
	assert_eq!(
		regions[1].end,
		text
			.strip_suffix("*** End Patch")
			.unwrap()
			.encode_utf16()
			.count()
	);
	let utf16: Vec<_> = text.encode_utf16().collect();
	let between = String::from_utf16(&utf16[regions[0].end..regions[1].start]).unwrap();
	assert_eq!(between, "*** End Patch\nBetween.\n");
}

#[test]
fn ignores_payloads_quoted_in_markdown_fences() {
	let text = "```text\n@@:open src/a.ts\n@@:find\nold\n@@:rep\nnew\n```";
	assert!(extract_inline_sloppy_regions(text).is_empty());
}

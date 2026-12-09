use std::path::Path;

use omp_edit::modes::hashline::{
	format::{
		format_cut_header, format_hashline_header, format_numbered_line, format_numbered_lines,
		format_replace_header, split_addressable_file_lines,
	},
	input::{Patch, SplitOptions, contains_recognizable_hashline_operations},
	mismatch::{MismatchDetails, compact_mismatch_message, format_mismatch_message},
	parser::{AbsoluteRangeOp, ParseFailure, parse_patch, parse_patch_streaming},
	prefixes::{
		hashline_parse_text, is_read_metadata_line, is_read_truncation_notice,
		strip_hashline_prefixes, strip_new_line_prefixes, strip_one_leading_hashline_prefix,
	},
	tokenizer::{BlockTarget, Token, Tokenizer, op_labels, parse_lid, split_hashline_lines},
	types::{BlockMode, Cursor, Edit, FileOp, PasteTarget},
};

const fn options<'a>() -> SplitOptions<'a> {
	SplitOptions { cwd: None, path: None }
}

#[test]
fn formats_hashline_v4_rows_and_headers() {
	assert_eq!(format_hashline_header("src/a.ts", "1A2B"), "[src/a.ts#1A2B]");
	assert_eq!(format_replace_header(5, 9), "PUT 5.=9:");
	assert_eq!(format_cut_header(5, 9), "CUT 5.=9");
	assert_eq!(format_numbered_line(7, "hello"), "7:hello");
	assert_eq!(format_numbered_lines("a\nb\n", 4), "4:a\n5:b\n6:");
	assert_eq!(split_addressable_file_lines("a\nb\n"), vec!["a", "b"]);
	assert_eq!(split_addressable_file_lines(""), vec![""]);
}

#[test]
fn numbered_empty_text_keeps_its_display_row() {
	assert_eq!(format_numbered_lines("", 0), "0:");
}

#[test]
fn numbered_rows_preserve_payload_and_saturate_at_u32_max() {
	assert_eq!(
		format_numbered_lines("a\r\n\n\u{3bb}\0\n", u32::MAX - 1),
		"4294967294:a\r\n4294967295:\n4294967295:\u{3bb}\0\n4294967295:"
	);
}

#[test]
fn tokenizer_recognizes_headers_ops_payloads_and_envelope() {
	let mut tokenizer = Tokenizer::new();
	let tokens = tokenizer
		.tokenize_all("*** Begin Patch\n[a b.ts#1a2b]\nPUT 2.=3:\n+x\nCUT 5*\n*** End Patch\n")
		.unwrap();
	assert!(matches!(&tokens[0], Token::EnvelopeBegin { line_num: 1 }));
	assert!(
		matches!(&tokens[1], Token::Header { path, file_hash: Some(hash), .. } if path == "a b.ts" && hash == "1A2B")
	);
	assert!(matches!(&tokens[2], Token::OpBlock {
		target: BlockTarget::Replace { .. },
		had_colon: true,
		..
	}));
	assert!(matches!(&tokens[3], Token::PayloadLiteral { text, .. } if text == "x"));
	assert!(matches!(&tokens[4], Token::OpBlock { target: BlockTarget::CutBlock { .. }, .. }));
	assert!(matches!(&tokens[5], Token::EnvelopeEnd { .. }));
}

#[test]
fn tokenizer_streams_crlf_and_final_lines() {
	let mut tokenizer = Tokenizer::new();
	assert!(tokenizer.feed("PUT 2:\r").unwrap().is_empty());
	let tokens = tokenizer.feed("\n+x").unwrap();
	assert!(matches!(tokens.as_slice(), [Token::OpBlock { line_num: 1, .. }]));
	assert!(
		matches!(tokenizer.end().as_slice(), [Token::PayloadLiteral { line_num: 2, text }] if text == "x")
	);
	assert_eq!(split_hashline_lines("a\r\nb\n"), vec!["a", "b"]);
}

#[test]
fn parses_lids_and_rejects_unsafe_values() {
	assert_eq!(parse_lid(" 42 ", 3).unwrap().line, 42);
	let error = parse_lid("0", 3).unwrap_err().to_string();
	assert!(error.contains("line 3: expected a line number"));
	assert!(!Tokenizer::new().is_op("PUT 9007199254740992.=9007199254740992:"));
}

#[test]
fn parses_literal_replace_in_textual_order() {
	let parsed = parse_patch("PUT 2.=3:\n+B\n+C").unwrap();
	assert_eq!(parsed.edits.len(), 4);
	assert!(
		matches!(&parsed.edits[0], Edit::Insert { cursor: Cursor::BeforeAnchor(a), text, replacement: true, .. } if a.line == 2 && text == "B")
	);
	assert!(matches!(&parsed.edits[1], Edit::Insert { text, .. } if text == "C"));
	assert!(matches!(&parsed.edits[2], Edit::Delete { anchor, .. } if anchor.line == 2));
	assert!(matches!(&parsed.edits[3], Edit::Delete { anchor, .. } if anchor.line == 3));
}

#[test]
fn accepts_lenient_range_separators_and_dangling_ranges() {
	for header in ["PUT 2-3:", "PUT 2=3:", "PUT 2..3:", "PUT 2…3:", "PUT 2 3:"] {
		let parsed = parse_patch(&format!("{header}\n+X")).unwrap();
		assert_eq!(
			parsed
				.edits
				.iter()
				.filter(|edit| matches!(edit, Edit::Delete { .. }))
				.count(),
			2,
			"{header}"
		);
	}
	for header in ["PUT 2.=:", "PUT 2-:"] {
		assert_eq!(parse_patch(&format!("{header}\n+X")).unwrap().edits.len(), 2);
	}
	assert!(parse_patch("PUT 2.= junk:\n+X").is_err());
}

#[test]
fn parses_all_gap_and_block_targets() {
	let parsed =
		parse_patch("PUT <2:\n+a\nPUT >3:\n+b\nPUT <1:\n+c\nPUT >$:\n+d\nPUT 4*:\n+e\nPUT >5*:\n+f")
			.unwrap();
	assert!(
		matches!(&parsed.edits[0], Edit::Insert { cursor: Cursor::BeforeAnchor(a), .. } if a.line == 2)
	);
	assert!(parsed.edits.iter().any(
		|edit| matches!(edit, Edit::Insert { cursor: Cursor::AfterAnchor(a), .. } if a.line == 3)
	));
	assert!(
		parsed
			.edits
			.iter()
			.any(|edit| matches!(edit, Edit::Insert { cursor: Cursor::Bof, .. }))
	);
	assert!(
		parsed
			.edits
			.iter()
			.any(|edit| matches!(edit, Edit::Insert { cursor: Cursor::Eof, .. }))
	);
	assert!(
		parsed
			.edits
			.iter()
			.any(|edit| matches!(edit, Edit::Block { anchor, mode: None, .. } if anchor.line == 4))
	);
	assert!(parsed.edits.iter().any(|edit| matches!(edit, Edit::Block { anchor, mode: Some(BlockMode::InsertAfter), .. } if anchor.line == 5)));
}

#[test]
fn parses_cut_clipboard_and_register_pastes() {
	let parsed = parse_patch("CUT 2.=3 @hold\nPUT <1 @hold\nPUT >$\nPUT 4.=5 @hold").unwrap();
	assert!(matches!(&parsed.edits[0], Edit::Cut { register: Some(name), .. } if name == "hold"));
	assert_eq!(
		parsed
			.edits
			.iter()
			.filter(|edit| matches!(edit, Edit::Delete { .. }))
			.count(),
		2
	);
	assert!(parsed.edits.iter().any(|edit| matches!(edit, Edit::Paste { at: PasteTarget::Gap { cursor: Cursor::Bof }, register: Some(name), .. } if name == "hold")));
	assert!(parsed.edits.iter().any(|edit| matches!(edit, Edit::Paste {
		at: PasteTarget::Gap { cursor: Cursor::Eof },
		register: None,
		..
	})));
	assert!(parsed.edits.iter().any(|edit| matches!(edit, Edit::Paste { at: PasteTarget::Span { range }, .. } if range.start.line == 4 && range.end.line == 5)));
}

#[test]
fn rejects_body_rows_for_bodyless_ops() {
	assert!(
		parse_patch("CUT 2\n+replacement")
			.unwrap_err()
			.to_string()
			.contains("takes no body rows")
	);
	assert!(
		parse_patch("PUT >2 @name:")
			.unwrap_err()
			.to_string()
			.contains("never takes `:`")
	);
	assert!(
		parse_patch("PUT <2\n+X")
			.unwrap_err()
			.to_string()
			.contains("without `:` is clipboard-backed")
	);
}

#[test]
fn empty_put_deletes_but_empty_insert_is_rejected() {
	let parsed = parse_patch("PUT 2.=3:").unwrap();
	assert_eq!(parsed.edits.len(), 2);
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("empty `PUT` body as deletion"))
	);
	assert!(
		parse_patch("PUT >$:")
			.unwrap_err()
			.to_string()
			.contains("promises body rows")
	);
}

#[test]
fn reports_invalid_absolute_ranges_and_limits() {
	let error = parse_patch("CUT 5.=2").unwrap_err();
	let ParseFailure::InvalidAbsoluteRange(details) = error else {
		panic!("wrong error")
	};
	assert_eq!(details.op, AbsoluteRangeOp::Cut);
	assert!(details.message().contains("For one line use `CUT 5`"));
	assert!(
		details
			.message()
			.contains("For 2 lines starting at 5, use `CUT 5.=6`")
	);
	assert!(
		parse_patch("PUT 1.=100001:\n+x")
			.unwrap_err()
			.to_string()
			.contains("maximum is 100000")
	);
}

#[test]
fn recovers_bare_snapshot_rows_and_rejects_duplicates() {
	let parsed = parse_patch("2:B\n4|D").unwrap();
	assert_eq!(parsed.edits.len(), 4);
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("snapshot row"))
	);
	let error = parse_patch("2:B\n4:first\n4:second")
		.unwrap_err()
		.to_string();
	assert!(error.contains("name line 4") && error.contains("keep only the last row"));
}

#[test]
fn bare_body_prefix_stripping_is_uniform_and_single_pass() {
	let parsed = parse_patch("PUT 2.=3:\n2:foo\n3:bar").unwrap();
	let text: Vec<_> = parsed
		.edits
		.iter()
		.filter_map(|edit| {
			if let Edit::Insert { text, .. } = edit {
				Some(text.as_str())
			} else {
				None
			}
		})
		.collect();
	assert_eq!(text, ["foo", "bar"]);
	let parsed = parse_patch("PUT 2.=3:\n3:keep\nplain").unwrap();
	let text: Vec<_> = parsed
		.edits
		.iter()
		.filter_map(|edit| {
			if let Edit::Insert { text, .. } = edit {
				Some(text.as_str())
			} else {
				None
			}
		})
		.collect();
	assert_eq!(text, ["3:keep", "plain"]);
	let parsed = parse_patch("PUT 2:\n2:42:hello").unwrap();
	assert!(matches!(&parsed.edits[0], Edit::Insert { text, .. } if text == "42:hello"));
}

#[test]
fn preserves_numeric_keyed_bodies() {
	let parsed = parse_patch("PUT 2.=3:\n1: \"one\",\n2: \"two\",").unwrap();
	assert!(matches!(&parsed.edits[0], Edit::Insert { text, .. } if text == "1: \"one\","));
	assert!(matches!(&parsed.edits[1], Edit::Insert { text, .. } if text == "2: \"two\","));
}

#[test]
fn handles_minus_rows_and_markdown_bullets() {
	assert!(
		parse_patch("PUT 2:\n-old")
			.unwrap_err()
			.to_string()
			.contains("`-` rows are not valid")
	);
	let parsed = parse_patch("PUT 2:\n- item\n  - nested").unwrap();
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("bullet row"))
	);
	let parsed = parse_patch("PUT 2:\n-old\n+new").unwrap();
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("Ignored unified-diff `-old`"))
	);
	assert!(matches!(&parsed.edits[0], Edit::Insert { text, .. } if text == "new"));
}

#[test]
fn warns_when_literal_payload_is_an_op() {
	let parsed = parse_patch("PUT >1:\n+inserted();\n+CUT 2.=3").unwrap();
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("itself a valid hunk header"))
	);
}

#[test]
fn rejects_contaminated_patch_syntax() {
	assert!(
		parse_patch("*** Update File: a.ts\nPUT 2:\n+X")
			.unwrap_err()
			.to_string()
			.contains("apply_patch sentinel")
	);
	assert!(
		parse_patch("@@ -1,3 +1,3 @@\nPUT 2:\n+X")
			.unwrap_err()
			.to_string()
			.contains("unified-diff hunk header")
	);
	assert!(
		parse_patch("2\n+B")
			.unwrap_err()
			.to_string()
			.contains("hunk headers need a verb")
	);
	assert!(
		parse_patch("2 3\n+X")
			.unwrap_err()
			.to_string()
			.contains("Hunk headers need a verb")
	);
}

#[test]
fn recovers_bare_range_header_as_implicit_put() {
	let parsed = parse_patch("2.=3:\n+X").unwrap();
	assert_eq!(
		parsed
			.edits
			.iter()
			.filter(|edit| matches!(edit, Edit::Delete { .. }))
			.count(),
		2
	);
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("bare `N.=M:` header"))
	);
}

#[test]
fn ignores_copied_read_elisions() {
	let parsed = parse_patch(
		"1:a\n2-3: omitted() { … }\n4:d\n[…2ln elided; re-read needed ranges with a.ts:2-3]",
	)
	.unwrap();
	assert_eq!(
		parsed
			.edits
			.iter()
			.filter(|edit| matches!(edit, Edit::Insert { .. }))
			.count(),
		2
	);
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("Ignored copied read-output elision"))
	);
}

#[test]
fn accepts_harmless_cut_colon_with_warning() {
	let parsed = parse_patch("CUT 2.=3:").unwrap();
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("Ignored a trailing `:`"))
	);
}

#[test]
fn cut_supersedes_placeholder_put_on_exact_range() {
	let parsed = parse_patch("PUT 2.=3:\n+// moved block removed\nCUT 2.=3 @block").unwrap();
	assert!(parsed.edits.iter().all(|edit| edit.line_num() != 1));
	assert!(
		parsed
			.edits
			.iter()
			.any(|edit| matches!(edit, Edit::Cut { register: Some(name), .. } if name == "block"))
	);
}

#[test]
fn preserves_explicit_and_interior_blank_payload_rows() {
	let parsed = parse_patch("PUT 2:\n+\n+\nPUT 4:\n+D").unwrap();
	let payloads: Vec<_> = parsed
		.edits
		.iter()
		.filter_map(|edit| {
			if let Edit::Insert { text, .. } = edit {
				Some(text.as_str())
			} else {
				None
			}
		})
		.collect();
	assert_eq!(payloads, ["", "", "D"]);
	let parsed = parse_patch("PUT 2:\nfirst\n\nsecond").unwrap();
	let payloads: Vec<_> = parsed
		.edits
		.iter()
		.filter_map(|edit| {
			if let Edit::Insert { text, .. } = edit {
				Some(text.as_str())
			} else {
				None
			}
		})
		.collect();
	assert_eq!(payloads, ["first", "", "second"]);
}

#[test]
fn drops_trailing_bare_blank_before_next_hunk() {
	let parsed = parse_patch("PUT 2:\nfoo\n\nPUT 4:\nbaz").unwrap();
	let payloads: Vec<_> = parsed
		.edits
		.iter()
		.filter_map(|edit| {
			if let Edit::Insert { text, .. } = edit {
				Some(text.as_str())
			} else {
				None
			}
		})
		.collect();
	assert_eq!(payloads, ["foo", "baz"]);
}

#[test]
fn abort_terminates_parser_without_warning() {
	let parsed = parse_patch("PUT >1:\n+HELLO\n*** Abort\nPUT >99:\n+never").unwrap();
	assert_eq!(parsed.edits.len(), 1);
	assert!(matches!(&parsed.edits[0], Edit::Insert { text, .. } if text == "HELLO"));
	assert!(parsed.warnings.is_empty());
}

#[test]
fn abort_stops_input_before_later_sections() {
	let patch =
		Patch::parse("[a.ts]\nPUT >1:\n+a\n*** Abort\n[b.ts]\nPUT >1:\n+never", &options()).unwrap();
	assert_eq!(patch.sections.len(), 1);
	assert_eq!(patch.sections[0].path, "a.ts");
	assert!(!patch.sections[0].diff.contains("never"));
}

#[test]
fn removed_del_and_copy_headers_are_orphan_rows() {
	for header in ["DEL 2", "DEL.BLK 2", "COPY 2", "COPY.BLK 2"] {
		assert!(
			parse_patch(header)
				.unwrap_err()
				.to_string()
				.contains("payload line has no preceding hunk header")
		);
	}
}

#[test]
fn detects_and_coalesces_overlapping_hunks() {
	let error = parse_patch("PUT 2.=4:\n+A\nPUT 3.=5:\n+B")
		.unwrap_err()
		.to_string();
	assert!(error.contains("anchor line 3 is already targeted by another hunk on line 1"));
	let parsed = parse_patch("2:b\nPUT 2:\n+B").unwrap();
	assert!(parsed.edits.iter().all(|edit| edit.line_num() != 1));
	assert!(
		parsed
			.warnings
			.iter()
			.any(|warning| warning.contains("kept only the last"))
	);
}

#[test]
fn streaming_drops_incomplete_empty_body_but_keeps_bodyless_ops() {
	assert!(parse_patch_streaming("PUT 2.=").unwrap().edits.is_empty());
	let parsed = parse_patch_streaming("CUT 1\nPUT >$").unwrap();
	assert_eq!(
		parsed
			.edits
			.iter()
			.map(|edit| match edit {
				Edit::Cut { .. } => "cut",
				Edit::Delete { .. } => "delete",
				Edit::Paste { .. } => "paste",
				_ => "other",
			})
			.collect::<Vec<_>>(),
		["cut", "delete", "paste"]
	);
}

#[test]
fn parses_file_ops_and_rejects_invalid_combinations() {
	assert_eq!(parse_patch("REM").unwrap().file_op, Some(FileOp::Rem));
	assert_eq!(
		parse_patch("MV next.ts").unwrap().file_op,
		Some(FileOp::Move { dest: "next.ts".into() })
	);
	assert!(
		parse_patch("PUT 1:\n+x\nREM")
			.unwrap_err()
			.to_string()
			.contains("REM")
	);
	assert!(
		parse_patch("REM\nMV b.ts")
			.unwrap_err()
			.to_string()
			.contains("only one file-level op")
	);
}

/// A bare row shaped like an op or a tagged file header is a header that
/// failed to parse; it used to be auto-prefixed and written into the file.
#[test]
fn rejects_header_shaped_bare_rows_instead_of_writing_them() {
	for (input, row) in [
		("PUT 2.=3:\n+a\nPUT 789*=821:\n+b", "line 3: \"PUT 789*=821:\""),
		("PUT >2:\nnew\n  [docs/b.md#2C2B]\nmore", "line 3: \"  [docs/b.md#2C2B]\""),
	] {
		let error = parse_patch(input).unwrap_err().to_string();
		assert!(error.starts_with(row), "{input:?}: {error}");
		assert!(error.contains("prefix the row with `+`"), "{input:?}: {error}");
	}
	assert_eq!(parse_patch("PUT >2:\nnew\nrow").unwrap().edits.len(), 2);
}

#[test]
fn input_splits_sections_and_normalizes_tags() {
	let patch = Patch::parse(
		"\n*** Begin Patch\n[a.ts#1a2b]\nPUT 2:\n+B\n[b.ts]\nCUT 3\n*** End Patch\n[c.ts]\nCUT 1",
		&options(),
	)
	.unwrap();
	assert_eq!(patch.sections.len(), 2);
	assert_eq!(patch.sections[0].path, "a.ts");
	assert_eq!(patch.sections[0].file_hash.as_deref(), Some("1A2B"));
	assert_eq!(patch.sections[0].diff, "PUT 2:\n+B");
	assert_eq!(patch.sections[1].path, "b.ts");
}

#[test]
fn input_recovers_apply_patch_header_noise_and_spaces() {
	let patch =
		Patch::parse("[*** Update File: dir with spaces/a.ts#1A2B]\nPUT 1:\n+x", &options()).unwrap();
	assert_eq!(patch.sections[0].path, "dir with spaces/a.ts");
	assert_eq!(patch.sections[0].file_hash.as_deref(), Some("1A2B"));
}

#[test]
fn input_accepts_hash_in_tagged_paths_only() {
	// yadm alt files (`conf.yaml##hostname.home`) are real; the trailing tag
	// separates path from tag, on both the strict and the recovery path.
	for (header, path) in [
		("[conf.yaml##hostname.home#1a2b]", "conf.yaml##hostname.home"),
		("[*** Update File: conf.yaml##os.Linux#1A2B]", "conf.yaml##os.Linux"),
	] {
		let patch = Patch::parse(&format!("{header}\nPUT 1:\n+x"), &options()).unwrap();
		assert_eq!(patch.sections[0].path, path, "{header}");
		assert_eq!(patch.sections[0].file_hash.as_deref(), Some("1A2B"), "{header}");
	}
	// Untagged, a `#` is a malformed tag, not a file name.
	for header in ["[conf.yaml##hostname.home]", "[conf.yaml##hostname]"] {
		let error = Patch::parse(&format!("{header}\nPUT 1:\n+x"), &options())
			.unwrap_err()
			.to_string();
		assert!(error.contains("Input header must be [PATH#TAG] with"), "{header}: {error}");
	}
}

#[test]
fn input_recovers_headers_nested_in_apply_patch_envelope_markers() {
	// Observed in an edit-benchmark trace: the model wrapped the section
	// header in apply_patch framing. The bracketed sentinel must be consumed
	// like a bare `*** Begin Patch` row, not salvaged as the file name.
	let patch =
		Patch::parse("[*** Begin Patch] [migrations.ts#5275]\nCUT 33.=38", &options()).unwrap();
	assert_eq!(patch.sections.len(), 1);
	assert_eq!(patch.sections[0].path, "migrations.ts");
	assert_eq!(patch.sections[0].file_hash.as_deref(), Some("5275"));
	assert_eq!(patch.sections[0].diff, "CUT 33.=38");

	// Bracketed markers on their own rows: begin is skipped, end terminates.
	let patch = Patch::parse(
		"[*** Begin Patch]\n[a.ts#1a2b]\nPUT 2.=2:\n+B\n[*** End Patch]\n[b.ts#3c4d]\nCUT 1",
		&options(),
	)
	.unwrap();
	assert_eq!(patch.sections.len(), 1);
	assert_eq!(patch.sections[0].path, "a.ts");
	assert_eq!(patch.sections[0].diff, "PUT 2.=2:\n+B");
}

#[test]
fn input_rejects_multi_group_headers_instead_of_inventing_a_path() {
	// Recovery must decline any bracket residue it cannot explain, so the
	// caller sees the malformed header rather than an edit aimed at a file
	// named after the noise.
	for header in ["[Foo] [bar.ts#1A2B]", "[a.ts] [b.ts#1A2B]", "[x] [y]"] {
		let error = Patch::parse(&format!("{header}\nCUT 1"), &options())
			.unwrap_err()
			.to_string();
		assert!(error.contains("Input header must be"), "{header}: {error}");
	}

	// Brackets inside a path stay addressable — dynamic-route files are real.
	let patch = Patch::parse("[app/[slug]/page.tsx#1A2B]\nCUT 1", &options()).unwrap();
	assert_eq!(patch.sections[0].path, "app/[slug]/page.tsx");
	assert_eq!(patch.sections[0].file_hash.as_deref(), Some("1A2B"));
	let patch = Patch::parse("[app/[slug]/page.tsx]\nCUT 1", &options()).unwrap();
	assert_eq!(patch.sections[0].path, "app/[slug]/page.tsx");
}

#[test]
fn input_rejects_malformed_tags_and_missing_headers() {
	for header in ["[a.ts#1A2B copied]", "[a.ts#1A2B:812]", "[a.ts#1A2B copied from read]"] {
		assert!(
			Patch::parse(&format!("{header}\nPUT 1:\n+x"), &options())
				.unwrap_err()
				.to_string()
				.contains("Input header must be"),
			"{header}"
		);
	}
	// A placeholder word where the tag belongs is no tag at all.
	for header in
		["[a.ts#1A2]", "[a.ts#1A2G]", "[a.ts#1A2B5]", "[a.ts#AUTO]", "[a.ts#????]", "[a.ts#]"]
	{
		let patch = Patch::parse(&format!("{header}\nPUT 1:\n+x"), &options()).unwrap();
		assert_eq!(patch.sections[0].path, "a.ts", "{header}");
		assert_eq!(patch.sections[0].file_hash, None, "{header}");
	}
	let error = Patch::parse("CUT 38.=40", &options())
		.unwrap_err()
		.to_string();
	assert!(
		error.contains("input must begin with \"[PATH#HASH]\"")
			&& error.contains("[src/foo.ts#1A2B]")
	);
}

#[test]
fn input_supports_fallback_path_and_absolute_paths_in_cwd() {
	let fallback = SplitOptions { cwd: None, path: Some("a.ts") };
	let patch = Patch::parse("PUT <1:\n+x", &fallback).unwrap();
	assert_eq!(patch.sections[0].path, "a.ts");
	let cwd = Path::new("/tmp/work");
	let options = SplitOptions { cwd: Some(cwd), path: None };
	let patch = Patch::parse("[/tmp/work/src/a.ts]\nPUT <1:\n+x", &options).unwrap();
	assert_eq!(patch.sections[0].path, "src/a.ts");
	assert!(Patch::parse("plain text", &fallback).is_err());
}

#[test]
fn input_merges_same_path_sections_and_conflicting_tags_fail() {
	let patch =
		Patch::parse("[a.ts#1A2B]\nCUT 1\n[b.ts]\nCUT 2\n[a.ts#1A2B]\nCUT 3", &options()).unwrap();
	assert_eq!(patch.sections.len(), 2);
	assert_eq!(patch.sections[0].diff, "CUT 1\nCUT 3");
	let error = patch.sections[0].parse().unwrap_err().to_string();
	assert!(error.contains("cannot be used in a file whose sections are interleaved"));
	assert!(
		Patch::parse("[a.ts#1A2B]\nCUT 1\n[a.ts#3C4D]\nCUT 2", &options())
			.unwrap_err()
			.to_string()
			.contains("Conflicting hashline snapshot tags")
	);
}

#[test]
fn section_reports_anchor_scope_and_sorted_lines() {
	let patch = Patch::parse("[a.ts]\nCUT 5.=6\nPUT >2:\n+x", &options()).unwrap();
	let section = &patch.sections[0];
	assert!(section.has_anchor_scoped_edit().unwrap());
	assert_eq!(section.collect_anchor_lines().unwrap(), [2, 5, 6]);
}

#[test]
fn prefix_helpers_strip_read_and_diff_shapes() {
	assert_eq!(strip_one_leading_hashline_prefix(" >>> + 42:hello"), "hello");
	let lines = vec!["[a.ts#1A2B]".into(), "1:one".into(), "2:two".into()];
	assert_eq!(strip_hashline_prefixes(&lines), ["one", "two"]);
	assert_eq!(strip_new_line_prefixes(&["+one".into(), "+two".into()]), ["one", "two"]);
	assert_eq!(hashline_parse_text(Some("1:one\r\n2:two\n")), ["one", "two"]);
	assert!(is_read_metadata_line("[Showing lines 1-2 of 8. Use :3 to continue]"));
	assert!(is_read_metadata_line("2-4: omitted …"));
	assert!(is_read_metadata_line("..."));
}

#[test]
fn read_truncation_notice_covers_emitted_shapes() {
	for notice in [
		"[Showing lines 1-20 of 60 (50.0KB limit). Use :21 to continue]",
		"[Showing last 50.0KB across lines 4-8 of 8; line 4 is partial]",
		"[40 more lines in notebook. Use :21 to continue]",
		"[More lines in file (1.2MB total; not scanned to EOF). Use :21 to continue]",
		"[...30ln elided; re-read needed ranges, e.g. a.ts:5-16,40-80]",
		"[Line 1 is 60.0KB, exceeds 50.0KB limit. Hashline output requires full lines; cannot emit \
		 an editable numbered preview for a truncated line.]",
	] {
		assert!(is_read_truncation_notice(notice), "notice was not recognized: {notice}");
	}
	assert!(!is_read_truncation_notice("[Showing files 1-20 of 60. Use skip=20 for the next page]"));
}

#[test]
fn prefix_helpers_leave_mixed_content_unchanged() {
	let lines = vec!["1:one".into(), "plain".into()];
	assert_eq!(strip_hashline_prefixes(&lines), lines);
	assert_eq!(strip_new_line_prefixes(&lines), lines);
}

fn rows(text: &str) -> Vec<String> {
	text.split('\n').map(str::to_owned).collect()
}

#[test]
fn write_prefix_strip_keeps_numbers_that_do_not_count_up_by_one() {
	for text in [
		"100000000: 30 00 00 54 bc.eq 0x100000004\n100000004: c0 03 5f d6 ret\n",
		"00:00 welcome back\n00:02 to the series\n00:03 today we\n",
		"20:56:07 read a\n20:56:07 read b\n",
	] {
		assert_eq!(strip_hashline_prefixes(&rows(text)), rows(text), "{text:?}");
	}
}

#[test]
fn write_prefix_strip_still_removes_read_and_search_numbering() {
	let read = "[a.ts#1A2B]\n1:one\n2:two\n\n…\n\n9:nine\n10:ten\n";
	assert_eq!(strip_hashline_prefixes(&rows(read)), ["one", "two", "", "", "nine", "ten", ""]);
	let search = "[a.ts#1A2B]\n 4:ctx\n*5:hit\n...\n*9:hit\n[b.ts#3C4D]\n*2:hit\n";
	assert_eq!(strip_hashline_prefixes(&rows(search)), ["ctx", "hit", "hit", "hit", ""]);
}

#[test]
fn mismatch_messages_distinguish_stale_and_unrecognized_hashes() {
	let stale = MismatchDetails {
		path:               Some("a.ts".into()),
		expected_file_hash: "1A2B".into(),
		actual_file_hash:   "3C4D".into(),
		file_lines:         vec!["one".into(), "two".into(), "three".into()],
		anchor_lines:       vec![2],
		moved_anchors:      Vec::new(),
		changed_anchors:    Vec::new(),
		removed_anchors:    Vec::new(),
		hash_recognized:    true,
		anchors_relocated:  true,
		tag_origin_paths:   Vec::new(),
	};
	let message = format_mismatch_message(&stale);
	assert!(message.contains("Edit rejected for a.ts: file changed between read and edit."));
	assert!(message.contains("*2:two"));
	let unknown = MismatchDetails { hash_recognized: false, ..stale };
	let message = format_mismatch_message(&unknown);
	assert!(message.contains("hash #1A2B is not from this session"));
	assert!(message.contains("#3C4D"));
	// When the unrecognized tag was actually issued earlier in this session
	// for a different path, the rejection names that path so a relative
	// worktree lane doesn't follow a wrong-tree suggestion.
	let known_elsewhere = MismatchDetails {
		path:               Some("a.ts".into()),
		expected_file_hash: "1A2B".into(),
		actual_file_hash:   "3C4D".into(),
		file_lines:         vec!["one".into(), "two".into(), "three".into()],
		anchor_lines:       vec![2],
		moved_anchors:      Vec::new(),
		changed_anchors:    Vec::new(),
		removed_anchors:    Vec::new(),
		hash_recognized:    false,
		anchors_relocated:  false,
		tag_origin_paths:   vec!["/build/x/wt/crates/a/mcp.rs".into()],
	};
	let message = format_mismatch_message(&known_elsewhere);
	assert!(message.contains("hash #1A2B is not from this session"));
	assert!(
		message.contains("Hash #1A2B was issued in this session for /build/x/wt/crates/a/mcp.rs.")
	);
	assert!(message.contains("#3C4D"));
}

/// Rows at the numbers the edit wrote (an unknown tag, or one whose version
/// the store evicted) are offered for a resend only when shown and when no
/// other file holds the tag. Rows relocated from a retained version are not.
#[test]
fn unrelocated_rows_are_offered_for_resend_only_when_shown_for_this_file() {
	let details = |recognized: bool, anchors: Vec<u32>, origins: Vec<String>| MismatchDetails {
		path:               Some("a.ts".into()),
		expected_file_hash: "7E21".into(),
		actual_file_hash:   "3C4D".into(),
		file_lines:         vec!["one".into(), "two".into()],
		anchor_lines:       anchors,
		moved_anchors:      Vec::new(),
		changed_anchors:    Vec::new(),
		removed_anchors:    Vec::new(),
		hash_recognized:    recognized,
		anchors_relocated:  false,
		tag_origin_paths:   origins,
	};
	let offers_resend = |details: &MismatchDetails| {
		format_mismatch_message(details).contains("resend the edit under #3C4D")
	};
	for recognized in [false, true] {
		assert!(offers_resend(&details(recognized, vec![1], Vec::new())));
		assert!(!offers_resend(&details(recognized, Vec::new(), Vec::new())));
		assert!(!offers_resend(&details(recognized, vec![1], vec!["/w/b.ts".into()])));
	}
	let relocated =
		MismatchDetails { anchors_relocated: true, ..details(true, vec![1], Vec::new()) };
	assert!(!offers_resend(&relocated));
}

/// A tag reply's short wording, for a reply that joins other files', keeps
/// the anchored rows and the header to resend under, and drops the rows
/// around them. It has none when the reply says more than that — lines a
/// change moved, or a tag another file holds — or would show no row.
#[test]
fn compact_mismatch_message_keeps_anchored_rows_and_refuses_richer_replies() {
	let details = |anchors: Vec<u32>| MismatchDetails {
		path:               Some("a.ts".into()),
		expected_file_hash: String::new(),
		actual_file_hash:   "3C4D".into(),
		file_lines:         vec![
			"one".into(),
			"two".into(),
			"three".into(),
			"four".into(),
			"five".into(),
			"six".into(),
		],
		anchor_lines:       anchors,
		moved_anchors:      Vec::new(),
		changed_anchors:    Vec::new(),
		removed_anchors:    Vec::new(),
		hash_recognized:    false,
		anchors_relocated:  false,
		tag_origin_paths:   Vec::new(),
	};
	// Neighbouring rows go; a gap between anchors keeps its `...`.
	assert_eq!(
		compact_mismatch_message(&details(vec![2, 5])),
		Some(
			"Edit rejected for a.ts: the header needs this file's current tag, \
			 #3C4D.\n*2:two\n...\n*5:five\nResend under [a.ts#3C4D] if these are the rows you meant."
				.into()
		)
	);
	assert_eq!(
		compact_mismatch_message(&details(vec![3])),
		Some(
			"Edit rejected for a.ts: the header needs this file's current tag, \
			 #3C4D.\n*3:three\nResend under [a.ts#3C4D] if this is the row you meant."
				.into()
		)
	);
	// A stale tag whose version the store evicted shows rows at the numbers
	// the edit wrote; the short wording opens like its full one.
	let evicted = MismatchDetails {
		hash_recognized: true,
		expected_file_hash: "7E21".into(),
		..details(vec![3])
	};
	assert_eq!(
		compact_mismatch_message(&evicted),
		Some(
			"Edit rejected for a.ts: file changed between read and edit.\n*3:three\nResend under \
			 [a.ts#3C4D] if this is the row you meant."
				.into()
		)
	);
	let relocated = MismatchDetails { anchors_relocated: true, ..details(vec![3]) };
	assert_eq!(compact_mismatch_message(&relocated), None);
	let elsewhere = MismatchDetails { tag_origin_paths: vec!["/w/b.ts".into()], ..details(vec![3]) };
	assert_eq!(compact_mismatch_message(&elsewhere), None);
	// No row to show: every anchor past the end of the file, none at all, or
	// no path to name in the header.
	for anchors in [vec![9], Vec::new()] {
		assert_eq!(compact_mismatch_message(&details(anchors)), None);
	}
	assert_eq!(compact_mismatch_message(&MismatchDetails { path: None, ..details(vec![3]) }), None);
}

#[test]
fn recognizes_operations_and_emits_canonical_labels() {
	assert!(contains_recognizable_hashline_operations("partial\nPUT 2:\n"));
	assert!(!contains_recognizable_hashline_operations("plain text"));
	assert_eq!(op_labels("PUT 2:\nPUT 2\nPUT >3 @x\nCUT 2.=3:\nREM\nMV x"), [
		"PUT N.=N:",
		"PUT N.=N (invalid)",
		"PUT >N @reg",
		"CUT N.=M: (invalid)",
		"REM",
		"MV"
	]);
}

#[test]
fn malformed_op_header_at_section_top_is_reported_as_one() {
	let err = parse_patch("PUT 184*=192:\n+x").unwrap_err().to_string();
	assert!(err.contains("is not a valid op or file header"), "{err}");
	assert!(err.contains("`PUT N*:`"), "{err}");
	assert!(!err.contains("prefix the row with `+`"), "{err}");
}

#[test]
fn malformed_op_header_atop_a_repeated_section_is_reported_as_one() {
	let patch =
		Patch::parse("[a.ts]\nPUT 1.=1:\n+x\n[a.ts]\nPUT 184*=192:\n+y", &options()).unwrap();
	let err = patch.sections[0].parse().unwrap_err().to_string();
	assert!(err.contains("line 3: "), "{err}");
	assert!(err.contains("is not a valid op or file header"), "{err}");
	assert!(!err.contains("prefix the row with `+`"), "{err}");
}

#[test]
fn repeated_section_rows_do_not_continue_the_previous_sections_hunk() {
	let patch = Patch::parse("[a.ts]\nPUT 1.=1:\n+x\n[a.ts]\n+y", &options()).unwrap();
	let err = patch.sections[0].parse().unwrap_err().to_string();
	assert!(err.contains("line 3: payload line has no preceding hunk header"), "{err}");

	let patch = Patch::parse("[a.ts]\nPUT 1.=1:\n+x\n[a.ts]\nPUT 3.=3:\n+y", &options()).unwrap();
	assert_eq!(patch.sections[0].parse().unwrap().edits.len(), 4);
}

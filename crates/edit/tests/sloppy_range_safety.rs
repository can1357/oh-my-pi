mod common;

use common::{DiskWriter, Workspace};
use omp_edit::EditMode;

async fn apply(before: &str, body: &str, expected: Result<&str, &str>) {
	let workspace = Workspace::new(EditMode::Sloppy);
	workspace.write("a.txt", before);
	let writer = DiskWriter::default();
	let result = workspace
		.apply_raw(&format!("@@:open a.txt\n{body}"), &writer)
		.await;
	let after = match expected {
		Ok(after) => {
			result.expect("edit must apply");
			after
		},
		Err(reason) => {
			let error = result.expect_err("edit must fail closed");
			assert!(error.to_string().contains(reason), "{error}");
			assert!(writer.requests.lock().is_empty());
			before
		},
	};
	assert_eq!(workspace.read("a.txt").unwrap(), after);
}

#[tokio::test]
async fn a_comment_continuation_cannot_match_part_of_an_opener() {
	let body = "@@:find\n * Explain the lookup.\n@@:rep\n * Describe the cache.\n";
	let inline = "\t/** Explain the lookup. */\n\t#lookup() {\n\t\treturn read();\n\t}\n";
	apply(inline, body, Err("did not match")).await;
	apply("/**\n * Explain the lookup.\n */\n", body, Ok("/**\n * Describe the cache.\n */\n"))
		.await;
	apply(
		inline,
		"@@:find\n/** Explain the lookup. */\n@@:rep\n/** Describe the cache. */\n",
		Ok("\t/** Describe the cache. */\n\t#lookup() {\n\t\treturn read();\n\t}\n"),
	)
	.await;
}

#[tokio::test]
async fn short_ranges_require_a_whole_closing_line_at_the_authored_depth() {
	let body = "@@:find\nif (ready) {\n…\n}\n@@:rep\nchanged\n";
	for before in [
		"if (ready) {\n  work();\n} else {\n",
		"if (ready) {\n  nested {\n  }\n",
		"if (ready) {\n…\n} else {\n",
	] {
		apply(before, body, Err("did not match")).await;
	}
	apply(
		"head\n  label café😀\n    body\n  stop\ntail\n",
		"@@:find\nlabel café😀\n…\nstop\n@@:rep\ndone\n",
		Ok("head\n  done\ntail\n"),
	)
	.await;
}

#[tokio::test]
async fn deletion_requires_a_unique_match_even_if_either_deletion_leaves_the_same_bytes() {
	let body = "@@:find\nblock {\n…\n}\n@@:rep\n";
	apply("block {\n  a\n}\nblock {\n  a\n}\n", body, Err("ambiguous")).await;
	apply("block {\n  a\n}\nblock {\n a\n}\n", body, Err("ambiguous")).await;
}

#[tokio::test]
async fn only_a_bare_replace_n_identifier_requires_word_boundaries() {
	apply("_id idx $id\n", "@@:find\nid\n@@:repn\nkey\n", Err("(@@:repn) found 0 matches")).await;
	apply("_id idx $id id\n", "@@:find\nid\n@@:repn\nkey\n", Ok("_id idx $id key\n")).await;
	apply("idx\n", "@@:find\nid\n@@:rep\nkey\n", Ok("keyx\n")).await;
	apply("xa.b a.bc\n", "@@:find\na.b\n@@:repn\ny\n", Ok("xy yc\n")).await;
}

#[tokio::test]
async fn replace_n_deletes_all_identical_adjacent_matches() {
	apply("first\nremove\nremove\nlast\n", "@@:find\nremove\n@@:repn\n", Ok("first\nlast\n")).await;
}

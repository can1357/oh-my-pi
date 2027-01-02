//! Tree-sitter helpers (`packages/hashline/src/syntax.ts`).

use std::{
	collections::{HashMap, VecDeque},
	path::Path,
	sync::{LazyLock, Mutex},
};

use omp_ast::{
	SupportLang,
	block::{
		BlockRangeOptions, EnclosingBoundaryOptions, LineRange, NodeSpan, enclosing_block_boundaries,
		node_chain_at,
	},
	parse_cache::{Parsed, parse_cached, parse_status},
};
use xxhash_rust::xxh64::xxh64;

const CACHE_MAX: usize = 256;
type Key = (u64, usize, String, u32, u32);

#[derive(Default)]
struct SyntaxCache {
	chains:         HashMap<Key, Vec<NodeSpan>>,
	chain_order:    VecDeque<Key>,
	boundaries:     HashMap<Key, Vec<u32>>,
	boundary_order: VecDeque<Key>,
	parses:         HashMap<Key, SyntaxStatus>,
	parse_order:    VecDeque<Key>,
}

static CACHE: LazyLock<Mutex<SyntaxCache>> = LazyLock::new(|| Mutex::new(SyntaxCache::default()));

/// Largest source, in bytes, the edit engine parses with tree-sitter.
///
/// One edit parses its file several times (validity before and after, echo and
/// boundary checks, diff block context), each pass linear in the file, and a
/// tree this large is never retained by the parse cache. Past this size the
/// engine treats the file as having no grammar: syntax checks are skipped and
/// diff context falls back to the lexical bracket scan.
pub(crate) const MAX_PARSED_SOURCE_BYTES: usize = 4 * 1024 * 1024;

/// Whether `lines`, joined with `\n`, exceed [`MAX_PARSED_SOURCE_BYTES`];
/// measured without building the joined text.
pub(crate) fn exceeds_parse_budget(lines: &[&str]) -> bool {
	lines.iter().map(|line| line.len() + 1).sum::<usize>() > MAX_PARSED_SOURCE_BYTES + 1
}

fn key(text: &str, path: &str, start: u32, end: u32) -> Key {
	(xxh64(text.as_bytes(), 0), text.len(), path.to_owned(), start, end)
}

fn insert_fifo<T>(map: &mut HashMap<Key, T>, order: &mut VecDeque<Key>, key: Key, value: T) {
	if map.len() >= CACHE_MAX
		&& let Some(oldest) = order.pop_front()
	{
		map.remove(&oldest);
	}
	order.push_back(key.clone());
	map.insert(key, value);
}

/// Named-node chain containing a 1-indexed line, innermost first.
pub fn node_chain(lines: &[&str], path: &str, line: u32) -> Vec<NodeSpan> {
	if exceeds_parse_budget(lines) {
		return Vec::new();
	}
	let text = lines.join("\n");
	let cache_key = key(&text, path, line, line);
	if let Ok(cache) = CACHE.lock()
		&& let Some(cached) = cache.chains.get(&cache_key)
	{
		return cached.clone();
	}
	let chain = node_chain_at(BlockRangeOptions {
		code: text,
		lang: None,
		path: Some(path.to_owned()),
		line,
	})
	.ok()
	.flatten()
	.unwrap_or_default();
	if let Ok(mut cache) = CACHE.lock() {
		let SyntaxCache { chains, chain_order, .. } = &mut *cache;
		insert_fifo(chains, chain_order, cache_key, chain.clone());
	}
	chain
}

/// Syntax block boundaries enclosing a line range.
pub fn enclosing_boundaries(lines: &[&str], path: &str, start: u32, end: u32) -> Vec<u32> {
	if exceeds_parse_budget(lines) {
		return Vec::new();
	}
	let text = lines.join("\n");
	let cache_key = key(&text, path, start, end);
	if let Ok(cache) = CACHE.lock()
		&& let Some(cached) = cache.boundaries.get(&cache_key)
	{
		return cached.clone();
	}
	let boundaries = enclosing_block_boundaries(EnclosingBoundaryOptions {
		code:   text,
		lang:   None,
		path:   Some(path.to_owned()),
		ranges: vec![LineRange { start_line: start, end_line: end }],
	})
	.ok()
	.flatten()
	.unwrap_or_default();
	if let Ok(mut cache) = CACHE.lock() {
		let SyntaxCache { boundaries: values, boundary_order, .. } = &mut *cache;
		insert_fifo(values, boundary_order, cache_key, boundaries.clone());
	}
	boundaries
}

/// What a parse says about a text being valid.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum SyntaxStatus {
	Clean,
	/// It has syntax errors, or nothing can judge it: it is empty or too large,
	/// or its path has no syntax oracle or installed grammar.
	NotClean,
	/// The parser gave up on it.
	Unfinished,
}

/// Whether text parses cleanly for the supplied path language.
pub fn parses_cleanly(path: Option<&str>, text: &str) -> bool {
	syntax_status(path, text) == SyntaxStatus::Clean
}

/// The [`SyntaxStatus`] of `text` in the language of `path`.
pub(crate) fn syntax_status(path: Option<&str>, text: &str) -> SyntaxStatus {
	let Some(path) = path.filter(|path| {
		!text.is_empty() && text.len() <= MAX_PARSED_SOURCE_BYTES && has_syntax_oracle(path)
	}) else {
		return SyntaxStatus::NotClean;
	};
	let Some(language) = SupportLang::from_path(Path::new(path)) else {
		return SyntaxStatus::NotClean;
	};
	let cache_key = key(text, path, 0, 0);
	if let Ok(cache) = CACHE.lock()
		&& let Some(cached) = cache.parses.get(&cache_key)
	{
		return *cached;
	}
	let status = match parse_status(text, language, Some(path)) {
		Ok(Parsed::Tree(tree)) if !tree.root_node().has_error() => SyntaxStatus::Clean,
		Ok(Parsed::Unfinished) => SyntaxStatus::Unfinished,
		_ => SyntaxStatus::NotClean,
	};
	if let Ok(mut cache) = CACHE.lock() {
		let SyntaxCache { parses, parse_order, .. } = &mut *cache;
		insert_fifo(parses, parse_order, cache_key, status);
	}
	status
}

/// 1-indexed line spans of the syntax errors (`ERROR` and `MISSING` nodes) in
/// `text`, in document order. Empty when the text parses cleanly, `path` has
/// no syntax oracle, or `text` exceeds [`MAX_PARSED_SOURCE_BYTES`].
pub fn syntax_error_spans(path: Option<&str>, text: &str) -> Vec<(u32, u32)> {
	let Some(path) =
		path.filter(|path| text.len() <= MAX_PARSED_SOURCE_BYTES && has_syntax_oracle(path))
	else {
		return Vec::new();
	};
	let Some(language) = SupportLang::from_path(Path::new(path)) else {
		return Vec::new();
	};
	let Ok(Some(tree)) = parse_cached(text, language, Some(path)) else {
		return Vec::new();
	};
	let mut spans = Vec::new();
	let mut stack = vec![tree.root_node()];
	while let Some(node) = stack.pop() {
		if node.is_error() || node.is_missing() {
			spans.push((node.start_position().row as u32 + 1, node.end_position().row as u32 + 1));
			continue;
		}
		if !node.has_error() {
			continue;
		}
		let mut cursor = node.walk();
		let start = stack.len();
		stack.extend(node.children(&mut cursor));
		stack[start..].reverse();
	}
	spans
}

/// Whether a parse of `path` says anything about the file being valid.
///
/// Not for grammars whose `ERROR` nodes are mostly gaps rather than broken
/// files, as reported against real compilers and parsers:
/// - Markdown: every character sequence is a CommonMark document (a GFM table
///   row with an empty `||` cell is an `ERROR`).
/// - SQL and PowerShell: dialect and cmdlet syntax the grammars lack.
/// - Bash: heredocs and `case` patterns inside functions.
/// - Dockerfile: valueless `RUN --mount` options and heredoc body lines that
///   begin with the delimiter.
/// - CSS (also `.scss`): `@container` queries and SCSS syntax.
/// - HTML, Vue, Svelte, Astro: template syntax (Jinja, directives, blocks).
/// - C, C++, Objective-C: preprocessor conditionals split constructs, and `.h`
///   C++ headers parse with the C grammar.
/// - Kotlin and Swift: newer language syntax.
pub(crate) fn has_syntax_oracle(path: &str) -> bool {
	!matches!(
		SupportLang::from_path(Path::new(path)),
		Some(
			SupportLang::Markdown
				| SupportLang::Sql
				| SupportLang::Powershell
				| SupportLang::Bash
				| SupportLang::Dockerfile
				| SupportLang::Css
				| SupportLang::Html
				| SupportLang::Vue
				| SupportLang::Svelte
				| SupportLang::Astro
				| SupportLang::C
				| SupportLang::Cpp
				| SupportLang::ObjC
				| SupportLang::Kotlin
				| SupportLang::Swift
		)
	)
}

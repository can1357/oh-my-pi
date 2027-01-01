//! Where each language's tree-sitter grammar comes from.
//!
//! Common languages link their grammar into the addon (`super::parsers`). The
//! rest are compiled to `.wasm` by
//! [stencil-hq/wasm-grammars](https://github.com/stencil-hq/wasm-grammars) and
//! published as `<file>.zst` assets of its
//! [`RELEASE`](super::wasm_grammars::RELEASE), which `bun run gen:grammars`
//! pins in [`super::wasm_grammars`]. The host
//! downloads a module into the directory set with [`set_grammar_dir`] the first
//! time it needs the language; [`WasmGrammar::load`] then reads it and keeps
//! the language for the life of the process.
//!
//! Only lexing runs in wasm: tree-sitter copies the parse tables into native
//! memory, so the resulting trees are ordinary native trees. A parser needs a
//! [`WasmStore`] to run a wasm grammar; [`parse`] keeps one per thread,
//! replacing it after [`WASM_STORE_BYTE_BUDGET`], and every parse in this crate
//! goes through it.
//!
//! `LanguageExt::get_ts_language` and `LanguageExt::ast_grep` panic for a wasm
//! grammar that is not installed, like ast-grep's own parse failures. Entry
//! points check [`GrammarSource::load`] first and treat
//! [`GrammarError::NotInstalled`] as "no tree" or report it.

#[cfg(feature = "wasm")]
use std::{cell::RefCell, sync::LazyLock};
use std::{
	error::Error,
	fmt,
	ops::ControlFlow,
	path::PathBuf,
	sync::{Mutex, OnceLock, PoisonError, RwLock},
	time::{Duration, Instant},
};

#[cfg(feature = "wasm")]
use anyhow::Context;
use anyhow::Result;
use tree_sitter::{Language, ParseOptions, Parser, Tree};
#[cfg(feature = "wasm")]
use tree_sitter::{WasmStore, wasmtime::Engine};

/// Where a language's grammar comes from.
#[derive(Clone, Copy, Debug)]
pub enum GrammarSource {
	/// Linked into the addon.
	Native(fn() -> Language),
	/// Downloaded on demand (see the module docs).
	Wasm(&'static WasmGrammar),
}

impl GrammarSource {
	/// The grammar's language.
	///
	/// # Errors
	/// Only for [`Self::Wasm`]; see [`WasmGrammar::load`].
	pub fn load(self) -> Result<Language, GrammarError> {
		match self {
			Self::Native(language) => Ok(language()),
			Self::Wasm(grammar) => grammar.load(),
		}
	}
}

/// Languages whose grammar comes from a [`GrammarSource`].
pub trait LanguageGrammar {
	fn grammar(&self) -> GrammarSource;
}

/// A grammar published as a WebAssembly module (see the module docs).
#[derive(Debug)]
pub struct WasmGrammar {
	/// `SupportLang::canonical_name` of the language.
	pub language: &'static str,
	/// Name the module exports its language under (`tree_sitter_<symbol>`).
	pub symbol:   &'static str,
	/// File name in the grammar directory; the release asset is `<file>.zst`.
	pub file:     &'static str,
	/// Lowercase hex SHA-256 of the module.
	pub sha256:   &'static str,
	/// Byte size of the module.
	pub size:     u64,
	loaded:       OnceLock<Language>,
}

/// Why a wasm grammar is not available.
#[derive(Debug)]
pub enum GrammarError {
	/// No grammar directory is set, or the module is not in it yet.
	NotInstalled { language: &'static str },
	/// The module could not be read or is not a tree-sitter grammar.
	Invalid { language: &'static str, reason: String },
}

impl fmt::Display for GrammarError {
	fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
		match self {
			Self::NotInstalled { language } => write!(f, "the {language} grammar is not installed"),
			Self::Invalid { language, reason } => {
				write!(f, "the {language} grammar is invalid: {reason}")
			},
		}
	}
}

impl Error for GrammarError {}

#[cfg(feature = "wasm")]
static ENGINE: LazyLock<Engine> = LazyLock::new(Engine::default);
static GRAMMAR_DIR: RwLock<Option<PathBuf>> = RwLock::new(None);
/// Serializes module loads: compiling one takes tens of milliseconds, which
/// every thread needing the grammar would otherwise repeat.
static LOAD_LOCK: Mutex<()> = Mutex::new(());

/// Source bytes a thread's wasm store may parse before [`parse`] replaces it.
///
/// tree-sitter 0.25 looks up the wasm function on every scanner call
/// (`ts_wasm_store__call` → `wasmtime_table_get`), and wasmtime 29 registers
/// each looked-up function in the store until the store is dropped: about 32
/// bytes per byte of lexed source. Reusing one store per thread forever let a
/// worker that repeatedly parsed a 2.5 MB C# file grow that registry until a
/// 40 GiB reallocation aborted the process (issue #16067). Past this budget
/// the store is dropped and a fresh one is built, bounding each thread's store
/// to roughly 128 MiB plus the source of a single parse.
#[cfg(feature = "wasm")]
const WASM_STORE_BYTE_BUDGET: usize = 4 << 20;

/// A wasm-capable parser and the source bytes its store has parsed so far.
#[cfg(feature = "wasm")]
struct WasmParser {
	parser: Parser,
	parsed: usize,
}

#[cfg(feature = "wasm")]
thread_local! {
	/// Parser holding a wasm store. Creating a store instantiates
	/// tree-sitter's wasm C library, so each thread reuses one until it has
	/// parsed [`WASM_STORE_BYTE_BUDGET`] bytes.
	static WASM_PARSER: RefCell<Option<WasmParser>> = const { RefCell::new(None) };
}

/// Sets the directory wasm grammars are read from (`<dir>/<file>`).
pub fn set_grammar_dir(dir: PathBuf) {
	*GRAMMAR_DIR.write().unwrap_or_else(PoisonError::into_inner) = Some(dir);
}

fn module_path(file: &str) -> Option<PathBuf> {
	let dir = GRAMMAR_DIR.read().unwrap_or_else(PoisonError::into_inner);
	Some(dir.as_ref()?.join(file)).filter(|path| path.is_file())
}

impl WasmGrammar {
	/// Describes a published module; the generated `wasm_grammars` table is
	/// built from these.
	pub const fn new(
		language: &'static str,
		symbol: &'static str,
		file: &'static str,
		sha256: &'static str,
		size: u64,
	) -> Self {
		Self { language, symbol, file, sha256, size, loaded: OnceLock::new() }
	}

	/// Whether [`Self::load`] can succeed without a download.
	pub fn is_installed(&self) -> bool {
		self.loaded.get().is_some() || module_path(self.file).is_some()
	}

	/// The grammar's language, loading the module on first use.
	///
	/// # Errors
	/// [`GrammarError::NotInstalled`] when no grammar directory is set or the
	/// module is not in it; [`GrammarError::Invalid`] when the module cannot be
	/// read or loaded.
	pub fn load(&self) -> Result<Language, GrammarError> {
		if let Some(language) = self.loaded.get() {
			return Ok(language.clone());
		}
		#[cfg(test)]
		if let Some(language) = test_stand_in(self.language) {
			return Ok(self.loaded.get_or_init(|| language).clone());
		}
		let _guard = LOAD_LOCK.lock().unwrap_or_else(PoisonError::into_inner);
		if let Some(language) = self.loaded.get() {
			return Ok(language.clone());
		}
		let path =
			module_path(self.file).ok_or(GrammarError::NotInstalled { language: self.language })?;
		let invalid = |reason: String| GrammarError::Invalid { language: self.language, reason };
		let bytes = std::fs::read(&path)
			.map_err(|err| invalid(format!("reading {}: {err}", path.display())))?;
		#[cfg(feature = "wasm")]
		{
			let mut store = WasmStore::new(&ENGINE).map_err(|err| invalid(err.to_string()))?;
			let language = store
				.load_language(self.symbol, &bytes)
				.map_err(|err| invalid(err.to_string()))?;
			Ok(self.loaded.get_or_init(|| language).clone())
		}
		#[cfg(not(feature = "wasm"))]
		{
			let _ = bytes;
			Err(invalid("omp-ast was built without its `wasm` feature".to_owned()))
		}
	}

	/// Uses `language` for this grammar instead of a downloaded module; tests
	/// register the natively compiled grammar crates this way. Returns `false`
	/// when the grammar was already loaded.
	pub fn register(&self, language: Language) -> bool {
		self.loaded.set(language).is_ok()
	}
}

/// Natively compiled grammar crates (dev-dependencies) standing in for the
/// wasm grammars this crate's tests parse, so they run without downloads.
#[cfg(test)]
fn test_stand_in(language: &str) -> Option<Language> {
	Some(match language {
		"emacs-lisp" => tree_sitter_elisp::LANGUAGE.into(),
		"fortran" => tree_sitter_fortran::LANGUAGE.into(),
		"ruby" => tree_sitter_ruby::LANGUAGE.into(),
		"swift" => tree_sitter_swift::LANGUAGE.into(),
		_ => return None,
	})
}

/// Longest one parse may run. tree-sitter's error recovery can loop forever on
/// broken source, allocating as it goes; 905 KB of TypeScript takes ~50 ms.
const PARSE_LIMIT: Duration = Duration::from_secs(if cfg!(test) { 2 } else { 10 });

/// Parses `source` as `language`, on this thread's wasm-capable parser when
/// `language` is a wasm grammar. `None` when the parse ran past
/// [`PARSE_LIMIT`] or a wasm grammar crashed.
///
/// `old_tree`, when given, must already carry a [`Tree::edit`] describing the
/// change from its source to `source`; tree-sitter then reuses its unchanged
/// subtrees.
///
/// # Errors
/// When the parser rejects `language` (incompatible ABI) or the thread's wasm
/// store cannot be created.
pub fn parse(language: &Language, source: &str, old_tree: Option<&Tree>) -> Result<Option<Tree>> {
	#[cfg(feature = "wasm")]
	if language.is_wasm() {
		return parse_wasm(language, source, old_tree);
	}
	let mut parser = Parser::new();
	parser.set_language(language)?;
	Ok(parse_within(&mut parser, source, old_tree, PARSE_LIMIT))
}

/// [`Parser::parse`], giving up after `limit`.
fn parse_within(
	parser: &mut Parser,
	source: &str,
	old_tree: Option<&Tree>,
	limit: Duration,
) -> Option<Tree> {
	let bytes = source.as_bytes();
	let started = Instant::now();
	let tree = parser.parse_with_options(
		&mut |offset, _| bytes.get(offset..).unwrap_or_default(),
		old_tree,
		Some(ParseOptions::new().progress_callback(&mut |_| {
			if started.elapsed() > limit {
				ControlFlow::Break(())
			} else {
				ControlFlow::Continue(())
			}
		})),
	);
	if tree.is_none() {
		// A stopped parser would resume this source on its next parse.
		parser.reset();
	}
	tree
}

#[cfg(feature = "wasm")]
fn parse_wasm(language: &Language, source: &str, old_tree: Option<&Tree>) -> Result<Option<Tree>> {
	WASM_PARSER.with_borrow_mut(|slot| {
		let mut wasm = match slot.take() {
			Some(wasm) if wasm.parsed < WASM_STORE_BYTE_BUDGET => wasm,
			_ => {
				let mut parser = Parser::new();
				parser.set_wasm_store(WasmStore::new(&ENGINE).context("creating a wasm store")?)?;
				WasmParser { parser, parsed: 0 }
			},
		};
		let tree = wasm
			.parser
			.set_language(language)
			.map(|()| parse_within(&mut wasm.parser, source, old_tree, PARSE_LIMIT));
		wasm.parsed += source.len();
		*slot = Some(wasm);
		Ok(tree?)
	})
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::language::SupportLang;

	/// Broken sources whose error recovery never ends in tree-sitter 0.26.
	#[test]
	fn gives_up_on_endless_error_recovery() {
		for (lang, source) in [
			(SupportLang::Tsx, "<S{[>y:0s\",\n"),
			(SupportLang::TypeScript, "e|class type /*/*:?[}ys0,>.#!]"),
		] {
			let mut parser = Parser::new();
			parser
				.set_language(&lang.grammar().load().unwrap())
				.unwrap();
			let limit = Duration::from_millis(200);
			assert!(parse_within(&mut parser, source, None, limit).is_none(), "{lang:?}");

			// The same parser starts the next source afresh.
			let next = parse_within(&mut parser, "const a = 1;", None, PARSE_LIMIT).unwrap();
			assert!(!next.root_node().has_error());
			assert_eq!(next.root_node().end_byte(), 12);
		}
	}
}

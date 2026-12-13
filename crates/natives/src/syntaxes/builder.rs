use syntect::parsing::{SyntaxDefinition, SyntaxSet};

/// Grammars shared with Stencil's highlighter
/// (`stencil/crates/highlight/src/syntaxes`), added after bat's set. Each wins
/// every lookup by name or extension it shares with one of bat's. The name is
/// the fallback for a grammar without a `name:` key (`CMakeCommands`, which
/// `CMake` links by scope).
const EXTRA_SYNTAXES: &[(&str, &str)] = &[
	("ARM64 Assembly", include_str!("ARM64Assembly.sublime-syntax")),
	("Astro", include_str!("Astro.sublime-syntax")),
	("Blade", include_str!("Blade.sublime-syntax")),
	("BSV", include_str!("BSV.sublime-syntax")),
	("CMake", include_str!("CMake.sublime-syntax")),
	("CMakeCommands", include_str!("CMakeCommands.sublime-syntax")),
	("CUDA", include_str!("CUDA.sublime-syntax")),
	("Git Ignore", include_str!("GitIgnore.sublime-syntax")),
	("Gleam", include_str!("Gleam.sublime-syntax")),
	("HLSL", include_str!("HLSL.sublime-syntax")),
	("INI", include_str!("INI.sublime-syntax")),
	("Kotlin", include_str!("Kotlin.sublime-syntax")),
	("LLVM IR", include_str!("LLVMIR.sublime-syntax")),
	("Markdown", include_str!("Markdown.sublime-syntax")),
	("Mermaid", include_str!("Mermaid.sublime-syntax")),
	("Metal", include_str!("Metal.sublime-syntax")),
	("Nix", include_str!("Nix.sublime-syntax")),
	("PTX", include_str!("PTX.sublime-syntax")),
	("Rust", include_str!("Rust.sublime-syntax")),
	("TypeScript", include_str!("TypeScript.sublime-syntax")),
	("TypeScriptReact", include_str!("TypeScriptReact.sublime-syntax")),
	("WGSL", include_str!("WGSL.sublime-syntax")),
	("x86 Assembly", include_str!("x86Assembly.sublime-syntax")),
];

/// Builds the serialized artifact's syntax set: bat's curated grammars
/// (`two-face`, syntect's defaults among them) followed by [`EXTRA_SYNTAXES`].
/// bat's grammars keep their places and their links to each other.
///
/// # Panics
///
/// Panics if a vendored grammar cannot be parsed.
pub fn build_syntax_set() -> SyntaxSet {
	let mut builder = two_face::syntax::extra_newlines().into_builder();
	for (name, source) in EXTRA_SYNTAXES {
		let syntax = SyntaxDefinition::load_from_str(source, true, Some(name))
			.unwrap_or_else(|error| panic!("invalid bundled {name} syntax: {error}"));
		builder.add(syntax);
	}
	builder.build()
}

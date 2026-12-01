//! The output format a pipeline prints, from its expanded argv and
//! redirections: a small linear model whose weights are written by hand
//! (`format.weights`), not trained.
//!
//! Tokens are generic: the command and subcommand names, flags (clusters
//! split, attached values shaped), file extensions, downstream stages,
//! redirections, and the shape of a jq/awk program. Each format scores its
//! bias plus the weight of every token present (once per pipeline stage);
//! the highest score wins and `plain` wins ties. This module names the
//! token shapes some tools need (a search's pattern operand, a jq/awk/sed
//! program, git's `REV:path`); what any token says about the output lives
//! only in `format.weights`.

use std::{borrow::Cow, fmt::Write as _, sync::LazyLock};

use bstr::{BString, ByteSlice};
use regex::Regex;

use crate::bash::event::{RedirInfo, RedirKind};

const N: usize = FORMATS.len();

/// Scored formats, in tie-break order. `file` and `rows` carry the operands'
/// extension; the row-shape classes after them name a renderer that checks
/// every row.
const FORMATS: [&str; 18] = [
	"plain",
	"diff",
	"json",
	"file",
	"markdown",
	"numbered",
	"rows",
	"paths",
	"path-count",
	"matches",
	"ls-long",
	"du",
	"wc",
	"git-status",
	"git-branch",
	"git-worktree",
	"summary",
	"patch-rows",
];

/// File extensions grouped by language, only to tell "one language" from
/// "mixed" and to spot patches; the highlighter maps the emitted extension to
/// its own grammar.
const LANG: &[(&str, &str)] = &[
	// One grammar family each: a mix of them is still one language.
	("ts", "ts"),
	("tsx", "ts"),
	("mts", "ts"),
	("cts", "ts"),
	("js", "ts"),
	("mjs", "ts"),
	("cjs", "ts"),
	("jsx", "ts"),
	("rs", "rust"),
	("py", "python"),
	("cs", "csharp"),
	("md", "markdown"),
	("toml", "toml"),
	("yaml", "yaml"),
	("yml", "yaml"),
	("sh", "shell"),
	("go", "go"),
	("c", "c"),
	("h", "c"),
	("cpp", "c"),
	("cc", "c"),
	("hpp", "c"),
	("html", "html"),
	("css", "css"),
	("xml", "xml"),
	("json", "json"),
	("jsonl", "json"),
	("diff", "diff"),
	("patch", "diff"),
	("csproj", "xml"),
	("fsproj", "xml"),
	("vbproj", "xml"),
	("props", "xml"),
	("targets", "xml"),
	("xaml", "xml"),
	("svg", "xml"),
	("java", "java"),
	("kt", "kotlin"),
	("kts", "kotlin"),
	("scala", "scala"),
	("groovy", "groovy"),
	("gradle", "groovy"),
	("rb", "ruby"),
	("php", "php"),
	("swift", "swift"),
	("dart", "dart"),
	("lua", "lua"),
	("sql", "sql"),
	("scss", "css"),
	("sass", "css"),
	("less", "css"),
	("vue", "vue"),
	("svelte", "svelte"),
	("bash", "shell"),
	("zsh", "shell"),
	("fish", "shell"),
	("ps1", "powershell"),
	("psm1", "powershell"),
	("mdx", "markdown"),
	("ini", "ini"),
	("cfg", "conf"),
	("conf", "conf"),
	("ex", "elixir"),
	("exs", "elixir"),
	("hs", "haskell"),
	("pl", "perl"),
	("proto", "proto"),
	("tf", "hcl"),
	("graphql", "graphql"),
	("zig", "zig"),
	("r", "r"),
];

/// Searches whose first operand is the pattern, unless one of
/// [`PATTERN_FLAGS`] supplies it (or `rg --files` lists files).
const PATTERN_FIRST: &[&str] = &["grep", "egrep", "fgrep", "rg"];
const PATTERN_FLAGS: &[&str] = &["-e", "-f", "--regexp", "--file", "--files"];
/// Commands that print the files they name, else their input.
const FILE_READERS: &[&str] = &["cat", "head", "tail", "less", "more"];
/// grep flags whose value may be the next word (a pattern, count or glob),
/// never the pattern or a file to read.
const GREP_VALUE_FLAGS: &[&str] = &[
	"-e",
	"-f",
	"--regexp",
	"--file",
	"-A",
	"-B",
	"-C",
	"--after-context",
	"--before-context",
	"--context",
	"-m",
	"--max-count",
	"--include",
	"--exclude",
	"--exclude-dir",
	"-d",
	"--directories",
	"-D",
	"--devices",
	"--label",
];
/// rg flags whose value may be the next word; unlike grep's, `-r` replaces.
const RG_VALUE_FLAGS: &[&str] = &[
	"-e",
	"-f",
	"--regexp",
	"--file",
	"-A",
	"-B",
	"-C",
	"--after-context",
	"--before-context",
	"--context",
	"-m",
	"--max-count",
	"-g",
	"--glob",
	"--iglob",
	"-t",
	"--type",
	"-T",
	"--type-not",
	"-r",
	"--replace",
	"-j",
	"--threads",
	"-M",
	"--max-columns",
	"-d",
	"--max-depth",
	"--sort",
	"--sortr",
	"--type-add",
];
/// Source formats that print a file's content: only these lend their language
/// to numbered rows (`git diff -- a.ts | grep -n x` numbers patch rows).
const READS: &[&str] = &["file", "rows", "numbered", "json", "markdown"];

/// What a downstream stage does to the rows it receives, in tie-break order
/// (`destroy` wins ties): pass them on, keep a subset, number them, keep each
/// row's start, keep a patch's or numbered rows past group separators, print
/// a format of its own, or reshape them (plain: the language goes too).
const TRANSFORMS: [&str; 7] =
	["destroy", "keep", "select", "number", "cutstart", "context", "source"];
const T: usize = TRANSFORMS.len();

/// Commands whose first word after global options is a subcommand.
const SUBCOMMANDS: &[&str] = &["git", "gh", "cargo"];

/// Token → per-format weight, in [`FORMATS`] order.
static WEIGHTS: LazyLock<Weights<N>> =
	LazyLock::new(|| Weights::load(include_str!("format.weights"), &FORMATS, "format.weights"));

/// Token → per-transform weight of a downstream stage, in [`TRANSFORMS`] order.
static TRANSFORM_WEIGHTS: LazyLock<Weights<T>> = LazyLock::new(|| {
	Weights::load(include_str!("format.transforms"), &TRANSFORMS, "format.transforms")
});

/// A weight table, interned: token → row of per-class weights, in `classes`
/// order.
struct Weights<const K: usize> {
	index: hashbrown::HashMap<Box<str>, u16>,
	rows:  Vec<[f32; K]>,
}

impl<const K: usize> Weights<K> {
	/// `token class weight` rows; `a|b` after the token's last `:` (else its
	/// `=`) lists spellings of one weight, and rows of one token add up.
	fn load(text: &str, classes: &[&str; K], name: &str) -> Self {
		let mut w = Self { index: hashbrown::HashMap::new(), rows: Vec::new() };
		for line in text.lines() {
			let line = line.split('#').next().unwrap_or("").trim();
			let mut parts = line.split_whitespace();
			let (Some(tok), Some(class), Some(val)) = (parts.next(), parts.next(), parts.next())
			else {
				continue;
			};
			let index = classes
				.iter()
				.position(|c| *c == class)
				.unwrap_or_else(|| panic!("{name}: unknown class `{class}` in `{line}`"));
			let val: f32 = val
				.parse()
				.unwrap_or_else(|_| panic!("{name}: numeric weight in `{line}`"));
			let split = tok
				.rfind(':')
				.or_else(|| tok.find('='))
				.map_or(0, |i| i + 1);
			let (prefix, spellings) = tok.split_at(split);
			for spelling in spellings.split('|') {
				let key = format!("{prefix}{spelling}").into_boxed_str();
				let next = u16::try_from(w.rows.len()).expect("under 65536 tokens");
				let row = *w.index.entry(key).or_insert(next);
				if row == next {
					w.rows.push([0.0; K]);
				}
				w.rows[row as usize][index] += val;
			}
		}
		w
	}
}

/// `-c1-90`, `-c-200`: a range that keeps each row's start.
static FROM_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^1?-\d+$").unwrap());
/// `-c1-90`, `-n5`: a short flag with its value attached.
static ATTACHED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-[A-Za-z]\d").unwrap());
/// `-rn`: a cluster of switches. Anything else after `-X` is X's value.
static CLUSTER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^-[A-Za-z0-9]{2,}$").unwrap());
/// `-n 20`, `-n +10`: a number after a short flag is its value.
static COUNT_VALUE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\+?\d+$").unwrap());
/// A network URL's host names no file (`local://x.diff` is a file).
static URL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^(?:https?|ftp)://[^/]*").unwrap());
static SED_RANGE: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r"^\d+(,\d+)?p(;\d+(,\d+)?p)*$").unwrap());
/// Substitutions and `=` print edited text or line numbers, not rows.
static SED_PRINTS_VALUES: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r"^(?:s[^\w\s\\].*|.*=)$").unwrap());
/// `REV:path`; not `:(magic)` pathspecs, `C:/` drive paths, URLs or prose.
static REV_PATH: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r"^[^:\s/\\]{2,}[^:\s]*:[^!(:/\\\s][^:\s]*$").unwrap());
/// An awk program prints only whole input rows, unchanged: every `print` is
/// bare (or `print $0`), and nothing formats, edits a row or field, or reads
/// more input. Pattern-only rules (`NR>=5`, `/re/,/re/`, `p&&NF`) print
/// their rows.
fn awk_prints_rows(program: &str) -> bool {
	let p = program.trim();
	if p.is_empty() {
		return false;
	}
	let bytes = p.as_bytes();
	let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
	let mut i = 0;
	while i < bytes.len() {
		if !word(bytes[i]) {
			i += 1;
			continue;
		}
		let start = i;
		while i < bytes.len() && word(bytes[i]) {
			i += 1;
		}
		let ident = &p[start..i];
		if matches!(
			ident,
			"printf" | "sprintf" | "sub" | "gsub" | "getline" | "system" | "OFS" | "ORS"
		) {
			return false;
		}
		let rest = p[i..].trim_start_matches([' ', '\t']);
		if start > 0 && bytes[start - 1] == b'$' {
			// `$1 = x` edits the row; `$1 == x` only tests it.
			if rest.starts_with('=') && !rest.starts_with("==") {
				return false;
			}
		} else if ident == "print" {
			let bare = rest.is_empty() || rest.starts_with([';', '}', '\n']);
			let whole = rest.strip_prefix("$0").is_some_and(|after| {
				after.is_empty() || after.starts_with([' ', '\t', ';', '}', '\n'])
			});
			if !bare && !whole {
				return false;
			}
		}
	}
	true
}

/// An `Accept` header value (`-H 'Accept: application/vnd.github.diff'`): a
/// patch or raw file content.
fn accept_kind(value: &str) -> Option<&'static str> {
	let v = value.trim_start();
	let rest = v
		.get(..6)
		.filter(|h| h.eq_ignore_ascii_case("accept"))
		.map(|_| &v[6..])?;
	let media = rest.trim_start().strip_prefix(':')?.trim_start();
	let media = media
		.split_whitespace()
		.next()
		.unwrap_or("")
		.to_ascii_lowercase();
	if media.contains("diff") || media.contains("patch") {
		Some("accept-diff")
	} else if media.contains("raw") {
		Some("accept-raw")
	} else {
		None
	}
}
/// A pretty-format whose rows start with the commit hash (`%h %s`, `oneline`,
/// `medium`, ...).
static HASH_FORMAT: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(
		r"^(?:t?format:)?%[hH](?:[^A-Za-z]|$)|^(?:oneline|short|medium|full|fuller|reference)$",
	)
	.unwrap()
});
/// A string template that starts a row with the body (`"\(.body)"`,
/// `"[review] \(.state)\n\(.body)"`); a body after other text on its row
/// reads as plain text.
static JQ_BODY_ROW: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r#"(?:^"|\\n)\\\(\.body"#).unwrap());
/// A jq step that prints a PR/issue body: `.body`, `.body[:2500]`,
/// `"head\n" + .body`.
static JQ_BODY_STEP: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r"^(?:.*\+\s*)?\.body(?:\[[^\]]*\])?$").unwrap());
/// A jq program that starts with a whole-value builtin.
static JQ_WORD: LazyLock<Regex> =
	LazyLock::new(|| Regex::new(r"^(?:length|keys|keys_unsorted|add|to_entries|paths)\b").unwrap());
/// Builtins that emit one array; a slice of it is still an array.
static JQ_WHOLE: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(r"^(?:keys|keys_unsorted|to_entries|paths)(?:\[[^\]:]*:[^\]]*\])?$").unwrap()
});
static JQ_SCALAR: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(r"^(?:length|tostring|tojson|type|add|has\(.*\)|test\(.*\)|.*\|\s*length)$").unwrap()
});

/// Scores one stage as its tokens stream in under one table: each token's row
/// adds once. Tokens are looked up as they are written into one reused
/// buffer, never stored.
struct Scorer<const K: usize> {
	w:     &'static Weights<K>,
	score: [f32; K],
	/// Rows already added.
	seen:  Vec<u16>,
	buf:   String,
}

impl<const K: usize> Scorer<K> {
	fn new(w: &'static Weights<K>) -> Self {
		let score = w
			.index
			.get("bias")
			.map_or([0.0; K], |&row| w.rows[row as usize]);
		Self { w, score, seen: Vec::new(), buf: String::new() }
	}

	fn add(&mut self, tok: &str) {
		if tok.contains(char::is_whitespace) {
			let tok: String = tok
				.chars()
				.map(|c| if c.is_whitespace() { '_' } else { c })
				.collect();
			self.hit(&tok);
		} else {
			self.hit(tok);
		}
	}

	fn add_fmt(&mut self, args: std::fmt::Arguments<'_>) {
		let mut buf = std::mem::take(&mut self.buf);
		buf.clear();
		let _ = buf.write_fmt(args);
		self.add(&buf);
		self.buf = buf;
	}

	fn hit(&mut self, tok: &str) {
		let Some(&row) = self.w.index.get(tok) else {
			return;
		};
		if self.seen.contains(&row) {
			return;
		}
		self.seen.push(row);
		for (s, w) in self.score.iter_mut().zip(&self.w.rows[row as usize]) {
			*s += w;
		}
	}

	/// The highest-scoring class; earlier classes win ties.
	fn best(&self) -> usize {
		let mut best = 0;
		for (i, s) in self.score.iter().enumerate() {
			if *s > self.score[best] {
				best = i;
			}
		}
		best
	}
}

/// One stage of a pipeline as it ran.
pub struct Stage<'a> {
	/// Expanded argv.
	pub argv:   &'a [BString],
	/// Applied redirections.
	pub redirs: &'a [RedirInfo],
}

fn lang_of(ext: &str) -> Option<&'static str> {
	LANG.iter().find(|(e, _)| *e == ext).map(|(_, l)| *l)
}

/// `.ext` (1-7 alphanumerics) at the end of `word`, or before a `?`/`#` suffix;
/// leftmost wins.
fn extension(word: &str) -> Option<String> {
	let bytes = word.as_bytes();
	for (dot, &b) in bytes.iter().enumerate() {
		if b != b'.' {
			continue;
		}
		let run = bytes[dot + 1..]
			.iter()
			.take_while(|c| c.is_ascii_alphanumeric())
			.count();
		let end = dot + 1 + run;
		if (1..=7).contains(&run) && (end == bytes.len() || matches!(bytes[end], b'?' | b'#')) {
			return Some(word[dot + 1..end].to_ascii_lowercase());
		}
	}
	None
}

/// A command word as tokens name it: its file name, lowercase, without `.exe`.
fn command_name(word: &str) -> String {
	let name = word
		.rsplit(['/', '\\'])
		.next()
		.unwrap_or(word)
		.to_lowercase();
	let name = name.strip_suffix(".exe").unwrap_or(&name);
	// grep's flags, under its other names.
	match name {
		"egrep" | "fgrep" => "grep".to_owned(),
		_ => name.to_owned(),
	}
}

/// Whether the command running `argv` still printed its format when it exits
/// 1: `diff` exits 1 when its inputs differ, `rustfmt --check` and
/// `cargo fmt --check` when they print a diff.
pub fn exit_one_ok(argv: &[BString]) -> bool {
	let Some(first) = argv.first() else {
		return false;
	};
	let has = |word: &str| argv[1..].iter().any(|a| a == word);
	match command_name(&first.to_str_lossy()).as_str() {
		"diff" => true,
		"rustfmt" => has("--check"),
		"cargo" => has("fmt") && has("--check"),
		_ => false,
	}
}

/// The extension of a file operand: not a glob (expanded argv keeps one only
/// when quoted: a pattern), an `@file` data argument, or a network URL's host.
fn operand_extension(word: &str) -> Option<String> {
	// `?` starts a query (`contents/x.ts?ref=dev`) when a `name=` follows it.
	let query = word.find('?').is_some_and(|q| {
		let rest = &word[q + 1..];
		let name = rest
			.bytes()
			.take_while(|b| b.is_ascii_alphanumeric() || *b == b'_')
			.count();
		name > 0 && rest.as_bytes().get(name) == Some(&b'=')
	});
	if word.contains(['*', '[', ']']) || (word.contains('?') && !query) || word.starts_with('@') {
		return None;
	}
	let network = URL.is_match(word);
	let word = match URL.find(word) {
		Some(url) => {
			let path = &word[url.end()..];
			if !path.starts_with('/') {
				return None;
			}
			path
		},
		None => word,
	};
	let ext = (word.contains('/') || word.contains('.'))
		.then(|| extension(word))
		.flatten();
	if ext.is_some() || network {
		return ext;
	}
	// An internal URL naming a patch by a path segment
	// (`pr://owner/repo/12/diff/3`).
	let (_, path) = word.split_once("://")?;
	path
		.split('/')
		.any(|segment| matches!(segment, "diff" | "patch"))
		.then(|| "diff".to_owned())
}

/// One argument after the command name.
enum Arg<'a> {
	/// A flag and the value attached to it (`--format=%h`, `-n5`, `-S'text'`).
	Flag(&'a str, Option<&'a str>),
	/// A cluster of switches (`-rn`).
	Cluster(&'a str),
	/// An operand, and whether it is the number a short flag takes (`-n 20`).
	Operand(&'a str, bool),
}

fn parse_args<'a>(args: &'a [Cow<'a, str>]) -> Vec<Arg<'a>> {
	let (mut out, mut ended, mut short) = (Vec::new(), false, false);
	for a in args {
		let a = a.as_ref();
		if ended || a == "-" || !a.starts_with('-') {
			out.push(Arg::Operand(a, short && COUNT_VALUE.is_match(a)));
			short = false;
			continue;
		}
		let mut chars = a.chars();
		short = a.chars().count() == 2 && chars.nth(1).is_some_and(char::is_alphabetic);
		if a == "--" {
			ended = true;
			short = false;
		} else if a.starts_with("--") {
			match a.split_once('=') {
				Some((name, value)) => out.push(Arg::Flag(name, Some(value))),
				None => out.push(Arg::Flag(a, None)),
			}
		} else if a.chars().count() == 2 {
			out.push(Arg::Flag(a, None));
		} else if a[1..].bytes().all(|b| b.is_ascii_digit()) {
			// `head -40`: a count, not a cluster of digit switches.
			short = false;
			out.push(Arg::Flag("-NUM", Some(&a[1..])));
		} else if ATTACHED.is_match(a) || !CLUSTER.is_match(a) {
			let at = a.char_indices().nth(2).map_or(a.len(), |(i, _)| i);
			let value = &a[at..];
			out.push(Arg::Flag(&a[..at], Some(value.strip_prefix('=').unwrap_or(value))));
		} else if !switch_letters(&a[1..]) {
			// `-exec`, `-Spriority`: one single-dash word, not switches.
			out.push(Arg::Flag(a, None));
		} else {
			out.push(Arg::Cluster(a));
		}
	}
	out
}

/// Operand `k` is the value of the flag before it (`--context 3`, `-t ts`,
/// `-ie foo`).
fn flag_value_at(parsed: &[Arg<'_>], k: usize, flags: &[&str]) -> bool {
	let Some(prev) = k.checked_sub(1).and_then(|i| parsed.get(i)) else {
		return false;
	};
	match *prev {
		Arg::Flag(name, None) => flags.contains(&name),
		Arg::Cluster(c) => c
			.chars()
			.last()
			.is_some_and(|l| flags.iter().any(|f| f.len() == 2 && f.ends_with(l))),
		_ => false,
	}
}

/// Letters that can be a cluster of switches (`-rn`, `-xOzf`): a few, none
/// repeated.
fn switch_letters(letters: &str) -> bool {
	letters.len() <= 6
		&& letters
			.bytes()
			.enumerate()
			.all(|(i, b)| !letters.as_bytes()[..i].contains(&b))
}

/// Split a jq-style expression at `seps` outside strings and brackets.
fn top_level<'a>(expr: &'a str, seps: &[char]) -> Vec<&'a str> {
	let (mut parts, mut depth, mut quote, mut start, mut prev) = (Vec::new(), 0i32, false, 0, '\0');
	for (i, ch) in expr.char_indices() {
		if quote {
			quote = !(ch == '"' && prev != '\\');
		} else if ch == '"' {
			quote = true;
		} else if "([{".contains(ch) {
			depth += 1;
		} else if ")]}".contains(ch) {
			depth -= 1;
		} else if depth == 0 && seps.contains(&ch) {
			parts.push(&expr[start..i]);
			start = i + ch.len_utf8();
		}
		prev = ch;
	}
	parts.push(&expr[start..]);
	parts
}

/// The opening bracket of `s` closes at its last character (`{..}`, not
/// `[..][0]`).
fn one_group(s: &str) -> bool {
	let (mut depth, mut quote, mut prev) = (0i32, false, '\0');
	let last = s.char_indices().last().map_or(0, |(i, _)| i);
	for (i, ch) in s.char_indices() {
		if quote {
			quote = !(ch == '"' && prev != '\\');
		} else if ch == '"' {
			quote = true;
		} else if "([{".contains(ch) {
			depth += 1;
		} else if ")]}".contains(ch) {
			depth -= 1;
			if depth == 0 && i != last {
				return false;
			}
		}
		prev = ch;
	}
	depth == 0
}

/// Some output of the jq filter is a PR/issue body: a comma part whose last
/// step is the body ([`JQ_BODY_STEP`]) or a string template that starts a row
/// with it ([`JQ_BODY_ROW`]).
fn jq_prints_body(a: &str) -> bool {
	top_level(a, &[',']).iter().any(|part| {
		let step = top_level(part, &['|']).last().copied().unwrap_or("").trim();
		JQ_BODY_STEP.is_match(step) || (step.starts_with('"') && JQ_BODY_ROW.is_match(step))
	})
}

/// A jq filter rather than a file (`.body`, `[.a]`, `.a | .b`); `./x.json`
/// and `.github/x.yml` are paths.
fn jq_filter_like(a: &str) -> bool {
	a.starts_with(['[', '{']) || a.contains('|') || (a.starts_with('.') && !a.contains(['/', '\\']))
}

/// What a jq filter emits: objects/arrays, one scalar, several kinds, or
/// unknown (a path).
fn jq_shape(expr: &str) -> Option<&'static str> {
	let e = expr.trim();
	if e.is_empty() {
		return None;
	}
	let parts = top_level(e, &[',']);
	if parts.len() > 1 {
		// `[..], {..}`: several values, each still JSON.
		return if parts.iter().all(|part| jq_shape(part) == Some("object")) {
			Some("object")
		} else {
			Some("multi")
		};
	}
	let last = top_level(e, &['|']).last().copied().unwrap_or("").trim();
	if e == "." || (last.starts_with(['{', '[']) && last.ends_with(['}', ']']) && one_group(last)) {
		return Some("object");
	}
	if JQ_SCALAR.is_match(last) {
		return Some("scalar");
	}
	if JQ_WHOLE.is_match(last) {
		return Some("object");
	}
	None
}

/// One stage's tokens, scored under table `w` as if the stage ran alone, and
/// the extension its operands name (one language only).
fn tokens<const K: usize>(
	stage: &Stage<'_>,
	w: &'static Weights<K>,
) -> (Scorer<K>, Option<String>) {
	let mut toks = Scorer::new(w);
	for r in stage.redirs {
		match r.op {
			RedirKind::Out | RedirKind::Append | RedirKind::Clobber if r.fd == 1 => {
				toks.add("redir=stdout");
			},
			RedirKind::OutErr | RedirKind::AppendErr => toks.add("redir=stdout"),
			RedirKind::DupOut if r.fd == 2 && r.target.as_bytes() == b"1" => toks.add("redir=2>&1"),
			RedirKind::HereDoc | RedirKind::HereString => toks.add("heredoc"),
			_ => {},
		}
	}
	// language group → one extension of it, as written
	let mut langs: Vec<(&'static str, String)> = Vec::new();
	{
		let argv: Vec<Cow<'_, str>> = stage.argv.iter().map(|a| a.to_str_lossy()).collect();
		let Some(first) = argv.first() else {
			return (toks, None);
		};
		let cmd = command_name(first);
		toks.add_fmt(format_args!("cmd={cmd}"));
		let args = &argv[1..];
		let has_sub = args.iter().any(|a| !a.starts_with('-') && !a.contains('='));
		if has_sub && SUBCOMMANDS.contains(&cmd.as_str()) {
			let mut rest = args;
			while let Some(head) = rest.first() {
				match head.as_ref() {
					"-C" | "-c" | "-R" | "--repo" => rest = rest.get(2..).unwrap_or(&[]),
					"--no-pager" => rest = &rest[1..],
					_ => break,
				}
			}
			let mut words = rest.iter().filter(|a| !a.starts_with('-'));
			if let Some(w0) = words.next() {
				toks.add_fmt(format_args!("sub={cmd}:{w0}"));
				if matches!(cmd.as_str(), "gh" | "git")
					&& let Some(w1) = words.next()
				{
					toks.add_fmt(format_args!("sub={cmd}:{w0}:{w1}"));
				}
			}
		}
		let parsed = parse_args(args);
		let value_flags: &[&str] = if cmd == "rg" {
			RG_VALUE_FLAGS
		} else if PATTERN_FIRST.contains(&cmd.as_str()) {
			GREP_VALUE_FLAGS
		} else {
			&[]
		};
		// A search flag's separate value (`-e foo`, `--max-count 5`) is no
		// operand.
		let operands = parsed
			.iter()
			.enumerate()
			.filter(|&(k, p)| {
				matches!(p, Arg::Operand(_, false)) && !flag_value_at(&parsed, k, value_flags)
			})
			.count();
		if operands == 0 {
			toks.add_fmt(format_args!("cmdnargs={cmd}:0"));
		}
		if operands > 1 {
			toks.add_fmt(format_args!("cmdnargs={cmd}:many"));
		}
		if operands > 2 {
			toks.add_fmt(format_args!("cmdnargs={cmd}:3+"));
		}
		// The pattern operand of a search names no file.
		let pattern_flag = parsed.iter().any(|p| match p {
			Arg::Flag(name, _) => PATTERN_FLAGS.contains(name),
			Arg::Cluster(c) => c[1..]
				.chars()
				.any(|l| PATTERN_FLAGS.iter().any(|f| f.len() == 2 && f.ends_with(l))),
			Arg::Operand(..) => false,
		});
		let pattern = (PATTERN_FIRST.contains(&cmd.as_str()) && !pattern_flag)
			.then(|| {
				parsed.iter().enumerate().position(|(k, p)| {
					matches!(p, Arg::Operand(_, false)) && !flag_value_at(&parsed, k, value_flags)
				})
			})
			.flatten();
		// A search or reader that names a file reads it, not its input (`... |
		// grep foo a.ts`, `... | cat a.ts`).
		if (PATTERN_FIRST.contains(&cmd.as_str()) || FILE_READERS.contains(&cmd.as_str()))
			&& parsed.iter().enumerate().any(|(k, p)| match *p {
				Arg::Operand(a, false) => {
					Some(k) != pattern
						&& a != "-"
						&& !a.contains(['*', '?', '[', ']'])
						&& !flag_value_at(&parsed, k, value_flags)
				},
				_ => false,
			}) {
			toks.add("arg=files");
		}
		// awk's program: its first operand, unless `-f` reads it from a file.
		let awk_program = (cmd == "awk"
			&& !parsed
				.iter()
				.any(|p| matches!(p, Arg::Flag("-f" | "--file", _))))
		.then(|| {
			parsed.iter().enumerate().position(|(k, p)| {
				matches!(p, Arg::Operand(_, false))
					&& !(k > 0 && matches!(parsed[k - 1], Arg::Flag("-v" | "-F", None)))
			})
		})
		.flatten();
		let mut prev_flag: Option<&str> = None;
		let mut prev_header = false;
		for (i, arg) in parsed.iter().enumerate() {
			if let Arg::Operand(a, _) = arg
				&& let Some(flag) = prev_flag
				&& FROM_START.is_match(a)
			{
				toks.add_fmt(format_args!("cmdflag={cmd}:{flag}=from-start")); // `-c 1-90`
			}
			let header_value = prev_header && matches!(arg, Arg::Operand(..));
			if let Arg::Operand(a, _) = arg
				&& header_value
				&& let Some(kind) = accept_kind(a)
			{
				toks.add_fmt(format_args!("cmdflag={cmd}:-H={kind}"));
			}
			prev_header = matches!(*arg, Arg::Flag("-H" | "--header", None));
			prev_flag = match *arg {
				Arg::Flag(name, None) if name.chars().count() == 2 => Some(name),
				_ => None,
			};
			let (a, flag_value) = match *arg {
				Arg::Cluster(name) => {
					toks.add_fmt(format_args!("cmdflag={cmd}:{name}"));
					for letter in name[1..].chars() {
						toks.add_fmt(format_args!("cmdflag={cmd}:-{letter}"));
					}
					continue;
				},
				Arg::Flag(name, value) => {
					toks.add_fmt(format_args!("cmdflag={cmd}:{name}"));
					if matches!(name, "-H" | "--header")
						&& let Some(kind) = value.and_then(accept_kind)
					{
						toks.add_fmt(format_args!("cmdflag={cmd}:-H={kind}"));
					}
					if value.is_some_and(|v| FROM_START.is_match(v)) {
						toks.add_fmt(format_args!("cmdflag={cmd}:{name}=from-start"));
					}
					if value.is_some_and(|v| HASH_FORMAT.is_match(v)) {
						toks.add_fmt(format_args!("cmdflag={cmd}:{name}=hash")); // rows lead with the hash
					}
					continue;
				},
				Arg::Operand(a, flag_value) => (a, flag_value),
			};
			if SED_RANGE.is_match(a) {
				toks.add_fmt(format_args!("cmdarg={cmd}:range"));
			}
			if cmd == "jq" || cmd == "gh" {
				if jq_prints_body(a) {
					toks.add_fmt(format_args!("cmdarg={cmd}:jq-body"));
				} else if (a.starts_with(['.', '[', '{']) || a.contains('|') || JQ_WORD.is_match(a))
					&& let Some(shape) = jq_shape(a)
				{
					toks.add_fmt(format_args!("cmdarg={cmd}:jq-{shape}"));
				}
			}
			if Some(i) == awk_program && awk_prints_rows(a) {
				toks.add_fmt(format_args!("cmdarg=awk:rows"));
			}
			if cmd == "sed" && SED_PRINTS_VALUES.is_match(a) {
				toks.add_fmt(format_args!("cmdarg=sed:subst"));
			}
			if cmd == "git" && REV_PATH.is_match(a) {
				toks.add("arg=git:rev-path");
			}
			if Some(i) != pattern
				&& !flag_value
				&& !header_value
				&& !((cmd == "jq" || cmd == "gh") && jq_filter_like(a))
				&& let Some(ext) = operand_extension(a)
			{
				// An unknown extension (`.txt`, or `vi.fn` inside a pattern) names
				// no grammar.
				if let Some(group) = lang_of(&ext) {
					if !langs.iter().any(|(g, _)| *g == group) {
						langs.push((group, ext));
					}
					toks.add("lang=known");
				}
			}
		}
	}
	let ext = if langs.len() == 1 {
		langs.pop().map(|(_, e)| e)
	} else {
		None
	};
	(toks, ext)
}

/// The highlighter for what `stages` print: `diff`, `json`, `markdown`,
/// `file:<ext>` (a file's rows), `rows:<ext>` (rows selected from a file,
/// each alone), `numbered` / `numbered:<ext>` (search rows with a `N:` /
/// `path:N:` prefix), a row-shape class (`paths`, `path-count`, `matches`,
/// `ls-long`, `du`, `wc`, `git-status`, `git-branch`, `git-worktree`,
/// `summary`, `patch-rows`: a patch's rows after a row filter), or `None` for
/// plain output. `<ext>` is the operands'
/// extension; the renderer maps it to a grammar.
pub fn classify(stages: &[Stage<'_>]) -> Option<String> {
	let (first, rest) = stages.split_first()?;
	let (mut fmt, mut ext, mut reads) = source_state(first);
	for stage in rest {
		let (transform, _) = tokens(stage, &TRANSFORM_WEIGHTS);
		match TRANSFORMS[transform.best()] {
			"source" => (fmt, ext, reads) = source_state(stage),
			"destroy" => (fmt, ext, reads) = (0, None, false),
			transform => fmt = apply(fmt, transform),
		}
	}
	let patch = ext.as_deref().is_some_and(|e| lang_of(e) == Some("diff"));
	match FORMATS[fmt] {
		"plain" => None,
		"file" => ext.map(|e| format!("file:{e}")),
		"rows" => ext.map(|e| format!("rows:{e}")),
		// Bare `N:` rows are the source stage's file only when that stage prints
		// a file's content (`bun test x.ts | rg -n err` does not).
		"numbered" => Some(match ext {
			Some(e) if reads && !patch => format!("numbered:{e}"),
			_ => "numbered".to_owned(),
		}),
		other => Some(other.to_owned()),
	}
}

/// The format (index into [`FORMATS`]), extension, and whether it prints a
/// file's content ([`READS`]) of a stage that prints its own format: a patch
/// file's rows are a patch, and a body is Markdown whatever file held it.
fn source_state(stage: &Stage<'_>) -> (usize, Option<String>, bool) {
	let (scored, mut ext) = tokens(stage, &WEIGHTS);
	let mut fmt = FORMATS[scored.best()];
	if ext.as_deref().is_some_and(|e| lang_of(e) == Some("diff")) {
		fmt = match fmt {
			"file" => "diff",
			"rows" => "patch-rows",
			other => other,
		};
	}
	if fmt == "markdown" {
		ext = Some("md".to_owned());
	}
	let index = FORMATS.iter().position(|f| *f == fmt).unwrap_or(0);
	(index, ext, READS.contains(&fmt))
}

/// The format (index into [`FORMATS`]) of rows `fmt` after a downstream
/// stage's `transform`.
fn apply(fmt: usize, transform: &str) -> usize {
	let class = FORMATS[fmt];
	let shape = matches!(
		class,
		"paths"
			| "path-count"
			| "matches"
			| "ls-long"
			| "du"
			| "wc"
			| "git-status"
			| "git-branch"
			| "git-worktree"
			| "summary"
			| "patch-rows"
	);
	let to = match transform {
		"keep" => class,
		"select" => match class {
			"file" | "markdown" | "json" => "rows",
			"diff" => "patch-rows",
			"rows" | "numbered" => class,
			_ if shape => class,
			_ => "plain",
		},
		"number" => match class {
			"file" | "rows" | "plain" | "diff" | "patch-rows" | "numbered" => "numbered",
			_ => "plain",
		},
		// The renderer checks every JSON row, so a cut one falls back to plain
		// itself.
		"cutstart" => match class {
			"file" | "rows" | "numbered" | "diff" | "json" | "markdown" => class,
			_ if shape => class,
			_ => "plain",
		},
		// Group separators (`--`) break a file's rows, not a patch's or numbered
		// rows.
		"context" => match class {
			"diff" | "patch-rows" => "patch-rows",
			"numbered" => "numbered",
			_ => "plain",
		},
		_ => "plain",
	};
	FORMATS.iter().position(|f| *f == to).unwrap_or(0)
}

#[cfg(test)]
mod tests {
	use super::*;

	fn run(argv: &[&[&str]], redirs: &[(usize, RedirInfo)]) -> Option<String> {
		let argvs: Vec<Vec<BString>> = argv
			.iter()
			.map(|s| s.iter().map(|a| BString::from(*a)).collect())
			.collect();
		let redir: Vec<Vec<RedirInfo>> = (0..argv.len())
			.map(|i| {
				redirs
					.iter()
					.filter(|(s, _)| *s == i)
					.map(|(_, r)| r.clone())
					.collect()
			})
			.collect();
		let stages: Vec<Stage<'_>> = argvs
			.iter()
			.zip(&redir)
			.map(|(argv, redirs)| Stage { argv, redirs })
			.collect();
		classify(&stages)
	}

	fn dup(fd: i32, target: &str) -> RedirInfo {
		RedirInfo { fd, op: RedirKind::DupOut, target: target.into() }
	}

	fn out(target: &str) -> RedirInfo {
		RedirInfo { fd: 1, op: RedirKind::Out, target: target.into() }
	}

	/// Classify the pipelines in `$FORMAT_PARITY_IN` (JSONL
	/// `{"stages":[{"argv":[..],"redirs":[..]}]}`) into `$FORMAT_PARITY_OUT`,
	/// one verdict per line. A manual harness: the weights are tuned against
	/// a reference implementation kept outside the repo, and this dump is how
	/// the two are diffed.
	#[test]
	#[ignore = "parity harness; needs FORMAT_PARITY_IN/OUT"]
	fn parity_dump() {
		#[derive(serde::Deserialize)]
		struct In {
			stages: Vec<InStage>,
		}
		#[derive(serde::Deserialize)]
		struct InStage {
			argv:   Vec<String>,
			#[serde(default)]
			redirs: Vec<RedirInfo>,
		}
		let input = std::env::var("FORMAT_PARITY_IN").expect("FORMAT_PARITY_IN");
		let output = std::env::var("FORMAT_PARITY_OUT").expect("FORMAT_PARITY_OUT");
		let mut out = String::new();
		for line in std::fs::read_to_string(input).unwrap().lines() {
			let rec: In = serde_json::from_str(line).unwrap();
			let argvs: Vec<Vec<BString>> = rec
				.stages
				.iter()
				.map(|s| s.argv.iter().map(|a| BString::from(a.as_str())).collect())
				.collect();
			let stages: Vec<Stage<'_>> = argvs
				.iter()
				.zip(&rec.stages)
				.map(|(argv, s)| Stage { argv, redirs: &s.redirs })
				.collect();
			out.push_str(classify(&stages).as_deref().unwrap_or("plain"));
			out.push('\n');
		}
		std::fs::write(output, out).unwrap();
	}

	#[test]
	fn readers_print_their_file_language() {
		assert_eq!(run(&[&["sed", "-n", "1,40p", "src/a.ts"]], &[]).as_deref(), Some("file:ts"));
		assert_eq!(run(&[&["git", "show", "pr-1:crates/x.rs"]], &[]).as_deref(), Some("file:rs"));
		// A clipping filter keeps rows only when it keeps each row's start.
		assert_eq!(run(&[&["cat", "a.ts"], &["cut", "-c1-90"]], &[]).as_deref(), Some("file:ts"));
		assert_eq!(run(&[&["cat", "a.ts"], &["cut", "-c300-"]], &[]), None);
	}

	#[test]
	fn patches_unless_a_summary_flag_suppresses_them() {
		assert_eq!(run(&[&["git", "diff", "--", "src"]], &[]).as_deref(), Some("diff"));
		assert_eq!(run(&[&["git", "diff", "--stat"]], &[]).as_deref(), Some("summary"));
		assert_eq!(run(&[&["git", "diff"], &["grep", "^[+-]"]], &[]).as_deref(), Some("patch-rows"));
		assert_eq!(run(&[&["git", "diff"], &["head", "-50"]], &[]).as_deref(), Some("diff"));
		assert_eq!(run(&[&["git", "diff"], &["grep", "-n", "x"]], &[]).as_deref(), Some("numbered"));
	}

	#[test]
	fn json_follows_the_jq_result_shape() {
		assert_eq!(run(&[&["jq", ".scripts", "package.json"]], &[]).as_deref(), Some("json"));
		assert_eq!(run(&[&["jq", "length", "x.json"]], &[]), None);
		assert_eq!(
			run(
				&[&["gh", "pr", "view", "1", "--json", "state", "--jq", "{s: .state, c: .oid[0:10]}"]],
				&[]
			)
			.as_deref(),
			Some("json")
		);
		assert_eq!(run(&[&["gh", "pr", "view", "1", "--json", "a,b", "--jq", ".a, .b"]], &[]), None);
	}

	#[test]
	fn numbered_search_rows() {
		assert_eq!(run(&[&["rg", "-n", "foo", "a.ts"]], &[]).as_deref(), Some("numbered:ts"));
		assert_eq!(run(&[&["grep", "-rn", "foo", "src"]], &[]).as_deref(), Some("numbered"));
		assert_eq!(run(&[&["rg", "-n", "foo", "src"], &["wc", "-l"]], &[]), None);
	}

	#[test]
	fn weight_tables_load_and_spellings_weigh_alike() {
		// The loaders panic on a mistyped class; classifying forces both tables.
		assert_eq!(run(&[&["cat", "a.ts"], &["head"]], &[]).as_deref(), Some("file:ts"));
		// `a|b` spellings share one weight.
		assert_eq!(run(&[&["rg", "-l", "foo"]], &[]).as_deref(), Some("paths"));
		assert_eq!(run(&[&["rg", "--files-with-matches", "foo"]], &[]).as_deref(), Some("paths"));
	}

	#[test]
	fn exit_one_is_fine_only_for_diff_like_checks() {
		let argv = |words: &[&str]| words.iter().map(|w| BString::from(*w)).collect::<Vec<_>>();
		assert!(exit_one_ok(&argv(&["/usr/bin/diff", "-u"])));
		assert!(!exit_one_ok(&argv(&["git", "diff"])));
		assert!(exit_one_ok(&argv(&["cargo", "fmt", "-p", "x", "--", "--check"])));
		assert!(!exit_one_ok(&argv(&["cargo", "fmt"])));
		assert!(exit_one_ok(&argv(&["rustfmt", "--check", "a.rs"])));
	}

	#[test]
	fn row_shapes_name_their_renderer() {
		let cases: &[(&[&[&str]], Option<&str>)] = &[
			(&[&["grep", "-rl", "foo", "src"]], Some("paths")),
			(&[&["find", ".", "-name", "*.ts"], &["sort"]], Some("paths")),
			(&[&["find", ".", "-name", "*.ts", "-exec", "wc", "-l", "{}", ";"]], None),
			(&[&["ls", "-la", "src"]], Some("ls-long")),
			(&[&["ls"], &["wc", "-l"]], None),
			(&[&["wc", "-l", "a.ts", "b.ts"]], Some("wc")),
			(&[&["wc", "-l"]], None),                 // stdin: a bare number
			(&[&["grep", "-c", "x", "a.log"]], None), // one file: a bare number
			(&[&["grep", "-rc", "x", "src"]], Some("path-count")),
			(&[&["grep", "-r", "x", "src"]], Some("matches")),
			(&[&["grep", "-rn", "x", "a", "b", "c"]], Some("numbered")),
			(&[&["rg", "x", "a.ts"]], Some("rows:ts")),
			(&[&["cat", "a.ts"], &["grep", "x"]], Some("rows:ts")),
			(&[&["bun", "test", "a.ts"], &["grep", "x"]], None),
			(&[&["git", "status", "-s"]], Some("git-status")),
			(&[&["git", "branch"]], Some("git-branch")),
			(&[&["git", "branch", "--show-current"]], None),
			(&[&["git", "log", "--oneline", "-5"]], Some("summary")),
			(&[&["git", "log", "-p", "-1"]], Some("diff")),
			(&[&["git", "cat-file", "-p", "HEAD"]], None),
			(&[&["git", "worktree", "list"]], Some("git-worktree")),
			(&[&["git", "worktree", "add", "--detach", "../x", "HEAD"]], None),
			(&[&["du", "-sh", "src"]], Some("du")),
			(&[&["du", "-sh", "src"], &["cut", "-f1"]], None),
			(&[&["git", "log", "--format=%h %s", "-3"]], Some("summary")),
			(&[&["git", "log", "-1", "--format=%B"]], None),
			(&[&["git", "show", "--stat", "--format=%B", "HEAD"]], Some("summary")),
			// awk printing whole rows, unchanged; not one that formats them.
			(&[&["awk", "/^## /{p=1;next} /^#/{p=0} p&&NF", "CHANGELOG.md"]], Some("file:md")),
			(&[&["awk", "{print $2}", "a.ts"]], None),
			(&[&["awk", "/^#/{print \"== \" FILENAME}", "a.md"]], None),
			(&[&["gh", "pr", "diff", "1"], &["awk", "/^\\+/{print}"]], Some("patch-rows")),
			(&[&["cat", "pr://o/r/12/diff/3"]], Some("diff")),
			(
				&[&["gh", "api", "repos/o/r/commits/abc", "-H", "Accept: application/vnd.github.diff"]],
				Some("diff"),
			),
			(
				&[&[
					"gh",
					"api",
					"repos/o/r/contents/x.ts?ref=dev",
					"-H",
					"Accept: application/vnd.github.raw",
				]],
				Some("file:ts"),
			),
			(
				&[&["git", "show", "abc", "--format=", "--", "x.md"], &["grep", "^[-+]"]],
				Some("patch-rows"),
			),
			(&[&["tar", "-xOzf", "a.tgz", "package/package.json"]], Some("file:json")),
			(&[&["cat", "-n", "a.ts"]], Some("numbered:ts")),
			(&[&["git", "show", "HEAD:a.ts"], &["cat", "-n"]], Some("numbered:ts")),
			(&[&["diff", "a.ts", "b.ts"]], Some("diff")),
			(&[&["diff", "-y", "a.ts", "b.ts"]], None),
			(&[&["cargo", "fmt", "--", "--check"]], Some("diff")),
			(&[&["head", "-40", "a.ts"]], Some("file:ts")),
			(&[&["jq", "-r", ".body", "pr.json"], &["head", "-60"]], Some("markdown")),
			(
				&[&["jq", "-r", ".comments[] | select(.author.login==\"a\") | .body", "pr.json"]],
				Some("markdown"),
			),
			(&[&["jq", "-c", "[.a[]], [.b[]]", "x.json"]], Some("json")),
			(&[&["awk", "/^diff --git/{p=1} p", "x.diff"], &["grep", "-v", "^ "]], Some("patch-rows")),
			// A `word: text` operand is prose, not REV:path; nor do these print
			// blobs.
			(&[&["git", "commit", "-m", "docs: update README.md"]], None),
			(&[&["git", "rev-parse", "HEAD:a.ts"]], None),
			(&[&["git", "cat-file", "-s", "HEAD:a.ts"]], None),
			// Filters never create a class; only the upstream reader or patch
			// does.
			(
				&[&["mytool", "--help"], &["grep", "-i", "a"], &["grep", "-v", "b"], &["grep", "c"]],
				None,
			),
			(&[&["git", "log", "-p"], &["grep", "x"]], Some("patch-rows")),
			(&[&["diff", "-u", "a", "b"], &["grep", "x"]], Some("patch-rows")),
			(&[&["git", "fetch", "-p"]], None),
			// Bare `N:` rows take a language only from a first stage that prints a
			// file.
			(&[&["bun", "test", "x.test.ts"], &["rg", "-n", "err"]], Some("numbered")),
			(&[&["cat", "a.ts"], &["grep", "-n", "x"]], Some("numbered:ts")),
			// Patterns, globs, `@file`s and URL hosts name no file.
			(&[&["grep", "utils.py", "requirements.txt"]], None),
			(&[&["rg", "foo", "-g", "*.ts"]], Some("matches")),
			(&[&["curl", "-sSf", "https://sh.rustup.rs"]], None),
			(&[&["curl", "-s", "https://x.com/a.json"]], Some("file:json")),
			(&[&["curl", "-d", "@body.json", "https://x.com/v1/items"]], None),
			(&[&["sed", "-n", "616,650p", "local://pr.diff"]], Some("diff")),
			// A dash-leading value is the flag's value, not a cluster; `--` ends
			// flags.
			(&[&["grep", "-n", "-e", "-foo bar", "a.ts"]], Some("numbered:ts")),
			(&[&["grep", "--", "-n", "a.ts"]], Some("rows:ts")),
			(&[&["git", "log", "--oneline", "-So.isDir || o.pipe"]], Some("summary")),
			(&[&["tail", "-n", "+10", "a.ts"]], Some("file:ts")),
			(&[&["cat", "a.ts"], &["cut", "-c-200"]], Some("file:ts")),
			(&[&["git", "show", "--oneline", "HEAD"]], Some("diff")),
			(&[&["C:/Program Files/Git/cmd/git.exe", "log", "--oneline", "-1"]], Some("summary")),
			(&[&["sed", "-n", "s/x/y/p", "package.json"]], None),
			(&[&["git", "merge-tree", "--name-only", "a", "b"]], None),
			(&[&["git", "ls-files"], &["uniq", "-c"]], None),
			(&[&["grep", "--line-number", "x", "a.ts"]], Some("numbered:ts")),
			(&[&["rg", "--json", "foo", "a.ts"]], None),
			(&[&["cat", "Main.java"]], Some("file:java")),
			(&[&["cat", "a.ts", "b.js"]], Some("file:ts")),
			(&[&["jq", "-r", "keys[:5]", "a.json"]], Some("json")),
			(&[&["jq", "-r", "keys[]", "a.json"]], None),
			(&[&["cat", "App.csproj"]], Some("file:csproj")),
			// Bodies: slices, templates and concatenations that print one; a
			// path through `.body` does not.
			(
				&[&["gh", "pr", "view", "1", "--json", "body", "-q", ".body[:2500], [.x[].n]"]],
				Some("markdown"),
			),
			(
				&[&[
					"gh",
					"api",
					"repos/o/r/pulls/1/reviews",
					"--jq",
					".[]|\"[review] \\(.state)\\n\\(.body)\"",
				]],
				Some("markdown"),
			),
			(
				&[&[
					"gh",
					"api",
					"repos/o/r/pulls/1/comments",
					"--jq",
					".[]|\"\\(.user.login): \\(.body)\"",
				]],
				None,
			),
			(
				&[&[
					"gh",
					"issue",
					"view",
					"1",
					"--json",
					"body",
					"-q",
					"\"updated\\n\" + .body[:2500]",
				]],
				Some("markdown"),
			),
			(&[&["jq", "-r", ".bodyText", "pr.json"]], None),
			// `head -c` keeps the rows' start; `tail -c` cuts the first row.
			(&[&["head", "-c", "600", "a.json"]], Some("file:json")),
			(&[&["jq", "-c", ".", "a.json"], &["head", "-c", "300"]], Some("json")),
			(
				&[&["gh", "pr", "view", "1", "--json", "body", "--jq", ".body"], &[
					"head", "-c", "600",
				]],
				Some("markdown"),
			),
			(&[&["git", "diff"], &["head", "-c", "4000"]], Some("diff")),
			(&[&["tail", "-c", "300", "a.json"]], None),
			(&[&["jq", "-c", ".", "a.json"], &["tail", "-c", "300"]], None),
			// A patch file's filtered rows are a patch's, as `git diff`'s are.
			(&[&["cat", "x.diff"], &["grep", "-C2", "foo"]], Some("patch-rows")),
			// A body is Markdown whatever file held it; its filtered rows too.
			(&[&["jq", "-r", ".body", "pr.json"], &["grep", "TODO"]], Some("rows:md")),
			(&[&["jq", ".", "a.json"], &["grep", "name"]], Some("rows:json")),
			// egrep/fgrep and long options weigh as grep and the short forms.
			(&[&["cat", "a.ts"], &["egrep", "-c", "foo"]], None),
			(&[&["grep", "--count", "foo", "a.ts"]], None),
			// A reshaping stage drops the language; numbered rows of a patch or of
			// headers have none.
			(&[&["cat", "a.ts"], &["awk", "{print $2}"], &["grep", "-n", "foo"]], Some("numbered")),
			(&[&["git", "diff", "--", "a.ts"], &["grep", "-n", "foo"]], Some("numbered")),
			(&[&["curl", "-I", "https://x.com/a.json"], &["grep", "-n", "x"]], Some("numbered")),
			// A downstream search that names a file reads it; patterns, globs and
			// `-` name none; `-H` prefixes rows with a name.
			(&[&["git", "diff"], &["grep", "foo", "a.ts"]], Some("rows:ts")),
			(&[&["ls", "src"], &["grep", "-v", "-e", "spec", "-e", "log"]], Some("paths")),
			(&[&["cat", "a.ts"], &["grep", "-H", "foo"]], None),
			// A flag's separate value is neither the pattern nor a file.
			(&[&["git", "diff"], &["grep", "--context", "3", "foo"]], Some("patch-rows")),
			(&[&["git", "diff"], &["grep", "--max-count", "5", "foo"]], Some("patch-rows")),
			(&[&["cat", "a.ts"], &["rg", "-t", "ts", "foo"]], Some("rows:ts")),
			(&[&["cat", "a.ts"], &["rg", "-g", "*.ts", "foo"]], Some("rows:ts")),
			// ...nor an operand: one named file stays that file's rows.
			(&[&["grep", "-e", "foo", "-e", "bar", "a.ts"]], Some("rows:ts")),
			(&[&["grep", "--max-count", "5", "foo", "a.ts"]], Some("rows:ts")),
			(&[&["rg", "-t", "ts", "foo", "src/a.ts"]], Some("rows:ts")),
			// A downstream reader that names a file prints that file.
			(&[&["git", "diff"], &["cat", "a.ts"]], Some("file:ts")),
			(&[&["ls"], &["head", "-5", "a.ts"]], Some("file:ts")),
		];
		for (argv, want) in cases {
			assert_eq!(run(argv, &[]).as_deref(), *want, "{argv:?}");
		}
	}

	#[test]
	fn redirections_and_merged_stderr_stay_plain() {
		assert_eq!(run(&[&["git", "diff"]], &[(0, out("x.diff"))]), None);
		// A redirected stdout prints nothing, however much else the command
		// weighs.
		assert_eq!(run(&[&["git", "log", "--stat"]], &[(0, out("out.txt"))]), None);
		assert_eq!(run(&[&["cat", "a.ts"]], &[(0, dup(2, "1"))]), None);
		assert_eq!(run(&[&["cat", "a.ts"]], &[(0, dup(1, "2"))]).as_deref(), Some("file:ts"));
	}
}

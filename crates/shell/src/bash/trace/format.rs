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
/// A first stage that prints a file's content (some token weighs for one of
/// these) lends its language to numbered rows.
const READER_FORMATS: &[&str] = &["file", "rows", "diff", "patch-rows", "json"];

/// Commands whose first word after global options is a subcommand.
const SUBCOMMANDS: &[&str] = &["git", "gh", "npm", "cargo", "bun", "docker", "kubectl"];

/// Token → per-format weight, in [`FORMATS`] order.
static WEIGHTS: LazyLock<Weights> = LazyLock::new(|| {
	let mut w = Weights { index: hashbrown::HashMap::new(), rows: Vec::new(), reads: Vec::new() };
	for line in include_str!("format.weights").lines() {
		let line = line.split('#').next().unwrap_or("").trim();
		let mut parts = line.split_whitespace();
		let (Some(tok), Some(fmt), Some(val)) = (parts.next(), parts.next(), parts.next()) else {
			continue;
		};
		// `quiet` (prints nothing) is read by the whole-command reference model
		// only; a pipeline that prints is never quiet.
		if fmt == "quiet" {
			continue;
		}
		let index = FORMATS
			.iter()
			.position(|f| *f == fmt)
			.unwrap_or_else(|| panic!("format.weights: unknown format `{fmt}` in `{line}`"));
		let val: f32 = val.parse().expect("format.weights: numeric weight");
		// `a|b` after the last `:` (else the `=`) lists spellings of one weight.
		let split = tok
			.rfind(':')
			.or_else(|| tok.find('='))
			.map_or(0, |i| i + 1);
		let (prefix, spellings) = tok.split_at(split);
		for spelling in spellings.split('|') {
			let key = format!("{prefix}{spelling}").into_boxed_str();
			let next = u16::try_from(w.rows.len()).expect("format.weights: under 65536 tokens");
			let row = *w.index.entry(key).or_insert(next);
			if row == next {
				w.rows.push([0.0; N]);
			}
			w.rows[row as usize][index] += val;
		}
	}
	let readers: Vec<usize> = READER_FORMATS
		.iter()
		.map(|f| FORMATS.iter().position(|x| x == f).expect("reader format"))
		.collect();
	w.reads = w
		.rows
		.iter()
		.map(|row| readers.iter().any(|&i| row[i] > 0.0))
		.collect();
	w
});

/// The weights, interned: token → row of per-format weights, in [`FORMATS`]
/// order.
struct Weights {
	index: hashbrown::HashMap<Box<str>, u16>,
	rows:  Vec<[f32; N]>,
	/// The row weighs for a format that prints a file's content
	/// ([`READER_FORMATS`]).
	reads: Vec<bool>,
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
/// awk programs that select whole rows: `NR` comparisons, `/re/`, and the
/// `/re/{p=..} p` idiom.
static AWK_ROWS: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(r"^(?:[\sNR<>=!&|\d()]+|/[^/]*/(?:\s*\{\s*p\s*=[^}]*\})?\s*p?)$").unwrap()
});
/// A pretty-format whose rows start with the commit hash (`%h %s`, `oneline`,
/// `medium`, ...).
static HASH_FORMAT: LazyLock<Regex> = LazyLock::new(|| {
	Regex::new(
		r"^(?:t?format:)?%[hH](?:[^A-Za-z]|$)|^(?:oneline|short|medium|full|fuller|reference)$",
	)
	.unwrap()
});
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

/// Scores a pipeline as its tokens stream in: a stage adds each token's row
/// once; tokens of several stages add up. Tokens are looked up as they are
/// written into one reused buffer, never stored.
struct Scorer {
	w:           &'static Weights,
	score:       [f32; N],
	/// Rows this stage already added.
	stage:       Vec<u16>,
	/// Tokens now come from the first stage.
	first:       bool,
	/// A first-stage token weighs for a format that prints a file's content.
	first_reads: bool,
	buf:         String,
}

impl Scorer {
	fn new() -> Self {
		let w = &*WEIGHTS;
		let score = w
			.index
			.get("bias")
			.map_or([0.0; N], |&row| w.rows[row as usize]);
		Self { w, score, stage: Vec::new(), first: false, first_reads: false, buf: String::new() }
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
		if self.stage.contains(&row) {
			return;
		}
		self.stage.push(row);
		for (s, w) in self.score.iter_mut().zip(&self.w.rows[row as usize]) {
			*s += w;
		}
		self.first_reads |= self.first && self.w.reads[row as usize];
	}

	fn next_stage(&mut self) {
		self.stage.clear();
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
	name
		.strip_suffix(".exe")
		.map_or_else(|| name.clone(), str::to_owned)
}

/// Whether the command running `argv` still printed its format when it exits
/// 1: `diff` exits 1 when its inputs differ.
pub fn exit_one_ok(argv: &[BString]) -> bool {
	argv
		.first()
		.is_some_and(|first| command_name(&first.to_str_lossy()) == "diff")
}

/// The extension of a file operand: not a glob (expanded argv keeps one only
/// when quoted: a pattern), an `@file` data argument, or a network URL's host.
fn operand_extension(word: &str) -> Option<String> {
	if word.contains(['*', '?', '[', ']']) || word.starts_with('@') {
		return None;
	}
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
	(word.contains('/') || word.contains('.'))
		.then(|| extension(word))
		.flatten()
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
		} else if ATTACHED.is_match(a) || !CLUSTER.is_match(a) {
			let at = a.char_indices().nth(2).map_or(a.len(), |(i, _)| i);
			let value = &a[at..];
			out.push(Arg::Flag(&a[..at], Some(value.strip_prefix('=').unwrap_or(value))));
		} else {
			out.push(Arg::Cluster(a));
		}
	}
	out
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

/// What a jq filter emits: objects/arrays, one scalar, several kinds, or
/// unknown (a path).
fn jq_shape(expr: &str) -> Option<&'static str> {
	let e = expr.trim();
	if e.is_empty() {
		return None;
	}
	if top_level(e, &[',']).len() > 1 {
		return Some("multi");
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

/// Tokens of a pipeline, and the extension its first stage's operands name (one
/// language only).
fn tokens(stages: &[Stage<'_>]) -> (Scorer, Option<String>) {
	let mut toks = Scorer::new();
	for stage in stages {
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
	}
	// language group → one extension of it, as written
	let mut langs: Vec<(&'static str, String)> = Vec::new();
	for (idx, stage) in stages.iter().enumerate() {
		toks.next_stage();
		toks.first = idx == 0;
		let argv: Vec<Cow<'_, str>> = stage.argv.iter().map(|a| a.to_str_lossy()).collect();
		let Some(first) = argv.first() else {
			continue;
		};
		let cmd = command_name(first);
		let role = if idx == 0 { "cmd" } else { "next" };
		toks.add_fmt(format_args!("{role}={cmd}"));
		if idx > 0 {
			toks.add("next=*"); // any downstream stage; row-keeping filters cancel it
		}
		let args = &argv[1..];
		let has_sub = args.iter().any(|a| !a.starts_with('-') && !a.contains('='));
		if idx == 0 && has_sub && SUBCOMMANDS.contains(&cmd.as_str()) {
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
		let operands = parsed
			.iter()
			.filter(|p| matches!(p, Arg::Operand(_, false)))
			.count();
		if operands == 0 {
			toks.add_fmt(format_args!("{role}nargs={cmd}:0"));
		}
		if operands > 1 {
			toks.add_fmt(format_args!("{role}nargs={cmd}:many"));
		}
		if operands > 2 {
			toks.add_fmt(format_args!("{role}nargs={cmd}:3+"));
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
				parsed
					.iter()
					.position(|p| matches!(p, Arg::Operand(_, false)))
			})
			.flatten();
		let mut prev_flag: Option<&str> = None;
		for (i, arg) in parsed.iter().enumerate() {
			if let Arg::Operand(a, _) = arg
				&& let Some(flag) = prev_flag
				&& FROM_START.is_match(a)
			{
				toks.add_fmt(format_args!("{role}flag={cmd}:{flag}=from-start")); // `-c 1-90`
			}
			prev_flag = match *arg {
				Arg::Flag(name, None) if name.chars().count() == 2 => Some(name),
				_ => None,
			};
			let (a, flag_value) = match *arg {
				Arg::Cluster(name) => {
					toks.add_fmt(format_args!("{role}flag={cmd}:{name}"));
					for letter in name[1..].chars() {
						toks.add_fmt(format_args!("{role}flag={cmd}:-{letter}"));
					}
					continue;
				},
				Arg::Flag(name, value) => {
					toks.add_fmt(format_args!("{role}flag={cmd}:{name}"));
					if value.is_some_and(|v| FROM_START.is_match(v)) {
						toks.add_fmt(format_args!("{role}flag={cmd}:{name}=from-start"));
					}
					if value.is_some_and(|v| HASH_FORMAT.is_match(v)) {
						toks.add_fmt(format_args!("{role}flag={cmd}:{name}=hash")); // rows lead with the hash
					}
					continue;
				},
				Arg::Operand(a, flag_value) => (a, flag_value),
			};
			if SED_RANGE.is_match(a) {
				toks.add_fmt(format_args!("{role}arg={cmd}:range"));
			}
			if cmd == "jq" || cmd == "gh" {
				if a == ".body" {
					toks.add_fmt(format_args!("{role}arg={cmd}:jq-body"));
				} else if (a.starts_with(['.', '[', '{']) || a.contains('|') || JQ_WORD.is_match(a))
					&& let Some(shape) = jq_shape(a)
				{
					toks.add_fmt(format_args!("{role}arg={cmd}:jq-{shape}"));
				}
			}
			if cmd == "awk" && AWK_ROWS.is_match(a.trim()) {
				toks.add_fmt(format_args!("{role}arg=awk:rows"));
			}
			if cmd == "sed" && SED_PRINTS_VALUES.is_match(a) {
				toks.add_fmt(format_args!("{role}arg=sed:subst"));
			}
			if idx == 0 && cmd == "git" && REV_PATH.is_match(a) {
				toks.add("arg=git:rev-path");
			}
			if idx == 0
				&& Some(i) != pattern
				&& !flag_value
				&& let Some(ext) = operand_extension(a)
			{
				toks.add_fmt(format_args!("ext={ext}"));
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
	toks.first = false;
	if langs.len() > 1 {
		toks.add("ext=mixed");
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
	if stages.is_empty() {
		return None;
	}
	let (toks, ext) = tokens(stages);
	let patch = ext.as_deref().is_some_and(|e| lang_of(e) == Some("diff"));
	let score = toks.score;
	let mut best = 0;
	for (i, s) in score.iter().enumerate() {
		if *s > score[best] {
			best = i;
		}
	}
	match FORMATS[best] {
		"plain" => None,
		"file" if patch => Some("diff".to_owned()),
		"file" => ext.map(|e| format!("file:{e}")),
		"rows" => ext.map(|e| format!("rows:{e}")),
		// Bare `N:` rows are the first stage's file only when that stage prints a
		// file's content (`bun test x.ts | rg -n err` does not).
		"numbered" => Some(match ext {
			Some(e) if toks.first_reads && !patch => format!("numbered:{e}"),
			_ => "numbered".to_owned(),
		}),
		other => Some(other.to_owned()),
	}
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
	/// one verdict per line, to diff against the reference model.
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
		assert_eq!(run(&[&["cat", "-n", "a.ts"]], &[]), None);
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
	fn every_weight_row_names_a_format() {
		// The loader panics on a mistyped format; forcing it is the test.
		assert!(WEIGHTS.index.contains_key("bias"));
		// `a|b` spellings: one row each.
		assert!(
			WEIGHTS
				.index
				.contains_key("cmdflag=rg:--files-with-matches")
		);
		assert!(WEIGHTS.index.contains_key("cmdflag=rg:-l"));
		assert!(exit_one_ok(&[BString::from("/usr/bin/diff"), BString::from("-u")]));
		assert!(!exit_one_ok(&[BString::from("git"), BString::from("diff")]));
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
		];
		for (argv, want) in cases {
			assert_eq!(run(argv, &[]).as_deref(), *want, "{argv:?}");
		}
	}

	#[test]
	fn redirections_and_merged_stderr_stay_plain() {
		assert_eq!(run(&[&["git", "diff"]], &[(0, out("x.diff"))]), None);
		assert_eq!(run(&[&["cat", "a.ts"]], &[(0, dup(2, "1"))]), None);
		assert_eq!(run(&[&["cat", "a.ts"]], &[(0, dup(1, "2"))]).as_deref(), Some("file:ts"));
	}
}

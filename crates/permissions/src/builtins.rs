//! Custom `omp.*` and `omp.internal.*` Rego builtins registered on every
//! `regorus::Engine`.

use std::{
	collections::{BTreeMap, HashSet},
	num::NonZeroUsize,
	sync::{Arc, LazyLock},
};

use lru::LruCache;
use parking_lot::Mutex;
use regorus::{Engine, Value};

use crate::{
	argv::{
		CommandTarget, match_argv_spec_generic, parse_argv_generic, parse_argv_match_spec,
		parse_argv_opts, parse_int_set, parse_launcher_specs, parse_non_negative_usize,
		parse_str_vec, parse_subcommand_opts, subcommand_generic, unwrap_launcher_generic,
		unwrap_launcher_lenient_generic,
	},
	bash_patterns::{
		eval_bash_patterns_generic, eval_bash_segments_generic, parse_bash_cfg,
		parse_pattern_eligibility, parse_segment_clause_info,
	},
	paths::{path_within, resolve_path},
	shell::{
		ParsedBash, bash_interception_candidates, command_basename, is_tool_command_line, parse_bash,
	},
};

const PCRE_CACHE_CAP: NonZeroUsize = NonZeroUsize::new(512).unwrap();
const PARSE_BASH_CACHE_CAP: NonZeroUsize = NonZeroUsize::new(64).unwrap();
type PcreCacheMap = LruCache<(String, String), Option<Arc<fancy_regex::Regex>>>;
type ParseBashCacheEntry = (Arc<ParsedBash>, Value);
type ParseBashCacheMap = LruCache<(String, String), ParseBashCacheEntry>;

static PCRE_CACHE: LazyLock<Mutex<PcreCacheMap>> =
	LazyLock::new(|| Mutex::new(LruCache::new(PCRE_CACHE_CAP)));
static PARSE_BASH_CACHE: LazyLock<Mutex<ParseBashCacheMap>> =
	LazyLock::new(|| Mutex::new(LruCache::new(PARSE_BASH_CACHE_CAP)));

fn register_ext<F>(engine: &mut Engine, name: &str, arity: u8, f: F)
where
	F: FnMut(Vec<Value>) -> Result<Value, String> + Clone + Send + Sync + 'static,
{
	let mut f = f;
	engine
		.add_extension(
			name.to_owned(),
			arity,
			Box::new(move |params| Ok(f(params).map_err(std::io::Error::other)?)),
		)
		.expect("omp builtin registration must succeed");
}

fn require_string<'a>(val: &'a Value, ctx: &str) -> Result<&'a str, String> {
	val.as_string()
		.map(|s| s.as_ref())
		.map_err(|_| format!("{ctx}: expected string"))
}

fn vec_to_value<T: Into<Value>>(items: Vec<T>) -> Value {
	Value::from(items.into_iter().map(Into::into).collect::<Vec<Value>>())
}

fn command_target_to_value(target: CommandTarget) -> Value {
	Value::from(BTreeMap::from([
		(Value::from("offset"), Value::from(target.offset)),
		(Value::from("name"), Value::from(target.name)),
		(Value::from("argv"), vec_to_value(target.argv)),
		(Value::from("args"), vec_to_value(target.args)),
		(Value::from("glob_indices"), vec_to_value(target.glob_indices)),
		(Value::from("name_is_glob"), Value::Bool(target.name_is_glob)),
	]))
}
/// Register all `omp.*` and `omp.internal.*` custom builtins on `engine`.
pub fn register_omp_extensions(engine: &mut Engine) {
	register_ext(engine, "omp.glob_star", 2, |params| {
		let pattern = require_string(&params[0], "omp.glob_star.pattern")?;
		let text = require_string(&params[1], "omp.glob_star.text")?;
		Ok(Value::Bool(glob_star_matches(pattern, text)))
	});

	register_ext(engine, "omp.pcre_match", 3, |params| {
		let pattern = require_string(&params[0], "omp.pcre_match.pattern")?;
		let flags = require_string(&params[1], "omp.pcre_match.flags")?;
		let text = require_string(&params[2], "omp.pcre_match.text")?;
		Ok(Value::Bool(pcre_match(pattern, flags, text)))
	});

	register_ext(engine, "omp.path_within", 2, |params| {
		let root = require_string(&params[0], "omp.path_within.root")?;
		let candidate = require_string(&params[1], "omp.path_within.candidate")?;
		Ok(Value::Bool(path_within(root, candidate)))
	});

	register_ext(engine, "omp.resolve_path", 2, |params| {
		let base = require_string(&params[0], "omp.resolve_path.base")?;
		let raw = require_string(&params[1], "omp.resolve_path.path")?;
		Ok(Value::from(resolve_path(base, raw)))
	});

	register_ext(engine, "omp.internal.command_basename", 1, |params| {
		let exe = require_string(&params[0], "omp.internal.command_basename.exe")?;
		Ok(Value::from(command_basename(exe)))
	});

	register_ext(engine, "omp.internal.pcre_match_any", 3, |params| {
		let patterns = parse_str_vec(&params[0], "omp.internal.pcre_match_any.patterns")?;
		let flags = require_string(&params[1], "omp.internal.pcre_match_any.flags")?;
		let text = require_string(&params[2], "omp.internal.pcre_match_any.text")?;
		let matched = patterns.iter().any(|pat| pcre_match(pat, flags, text));
		Ok(Value::Bool(matched))
	});

	register_ext(engine, "omp.internal.parse_argv", 4, |params| {
		let argv = parse_str_vec(&params[0], "omp.internal.parse_argv.argv")?;
		let start_index =
			parse_non_negative_usize(&params[1], "omp.internal.parse_argv.start_index")?;
		let glob_indices = parse_int_set(&params[2], "omp.internal.parse_argv.glob_indices")?;
		let opts = parse_argv_opts(&params[3])?;
		let res = parse_argv_generic(&argv, start_index, &opts, &glob_indices);
		let values_map: BTreeMap<Value, Value> = res
			.values
			.into_iter()
			.map(|(k, vals)| (Value::from(k), vec_to_value(vals)))
			.collect();
		Ok(Value::from(BTreeMap::from([
			(Value::from("flags"), vec_to_value(res.flags)),
			(Value::from("values"), Value::from(values_map)),
			(Value::from("positionals"), vec_to_value(res.positionals)),
			(Value::from("glob_option"), Value::Bool(res.glob_option)),
			(Value::from("glob_positional"), Value::Bool(res.glob_positional)),
			(Value::from("unknown_option"), Value::Bool(res.unknown_option)),
			(Value::from("next_index"), Value::from(res.next_index)),
		])))
	});

	register_ext(engine, "omp.internal.subcommand", 4, |params| {
		let argv = parse_str_vec(&params[0], "omp.internal.subcommand.argv")?;
		let start_index =
			parse_non_negative_usize(&params[1], "omp.internal.subcommand.start_index")?;
		let glob_indices = parse_int_set(&params[2], "omp.internal.subcommand.glob_indices")?;
		let opts = parse_subcommand_opts(&params[3])?;
		Ok(subcommand_generic(&argv, start_index, &opts, &glob_indices)
			.map_or(Value::Null, command_target_to_value))
	});

	register_ext(engine, "omp.internal.unwrap_launcher", 3, |params| {
		let argv = parse_str_vec(&params[0], "omp.internal.unwrap_launcher.argv")?;
		let glob_indices = parse_int_set(&params[1], "omp.internal.unwrap_launcher.glob_indices")?;
		let specs = parse_launcher_specs(&params[2])?;
		Ok(unwrap_launcher_generic(&argv, &glob_indices, &specs)
			.map_or(Value::Null, command_target_to_value))
	});

	register_ext(engine, "omp.internal.unwrap_launcher_lenient", 3, |params| {
		let argv = parse_str_vec(&params[0], "omp.internal.unwrap_launcher_lenient.argv")?;
		let glob_indices =
			parse_int_set(&params[1], "omp.internal.unwrap_launcher_lenient.glob_indices")?;
		let specs = parse_launcher_specs(&params[2])?;
		let targets: Vec<Value> = unwrap_launcher_lenient_generic(&argv, &glob_indices, &specs)
			.into_iter()
			.map(command_target_to_value)
			.collect();
		Ok(Value::from(targets))
	});

	register_ext(engine, "omp.internal.match_argv_spec", 4, |params| {
		let argv = parse_str_vec(&params[0], "omp.internal.match_argv_spec.argv")?;
		let start_index =
			parse_non_negative_usize(&params[1], "omp.internal.match_argv_spec.start_index")?;
		let glob_indices = parse_int_set(&params[2], "omp.internal.match_argv_spec.glob_indices")?;
		let spec = parse_argv_match_spec(&params[3], 0)?;
		Ok(Value::Bool(match_argv_spec_generic(&argv, start_index, &glob_indices, &spec)))
	});

	register_ext(engine, "omp.internal.parse_bash", 2, |params| {
		let command = require_string(&params[0], "omp.internal.parse_bash.command")?;
		let shell = require_string(&params[1], "omp.internal.parse_bash.shell")?;
		Ok(parse_bash_cached(command, shell)?.1)
	});

	register_ext(engine, "omp.internal.match_bash_patterns", 4, |params| {
		let command = require_string(&params[0], "omp.internal.match_bash_patterns.command")?;
		let shell = require_string(&params[1], "omp.internal.match_bash_patterns.shell")?;
		let cfg = parse_bash_cfg(&params[2], "omp.internal.match_bash_patterns.bash_cfg")?;
		let elig = parse_pattern_eligibility(&params[3])?;
		let (parsed, _) = parse_bash_cached(command, shell)?;
		let res = eval_bash_patterns_generic(command, &parsed, &cfg, &elig);
		Ok(Value::from(BTreeMap::from([
			(Value::from("decision"), Value::from(res.decision)),
			(Value::from("matched_pattern"), Value::from(res.matched_pattern)),
		])))
	});

	register_ext(engine, "omp.internal.eval_bash_segments", 5, |params| {
		let command = require_string(&params[0], "omp.internal.eval_bash_segments.command")?;
		let shell = require_string(&params[1], "omp.internal.eval_bash_segments.shell")?;
		let auth_cfg = parse_bash_cfg(&params[2], "omp.internal.eval_bash_segments.auth_cfg")?;
		let sess_cfg = parse_bash_cfg(&params[3], "omp.internal.eval_bash_segments.sess_cfg")?;
		let clause_info = parse_segment_clause_info(&params[4])?;
		let (parsed, _) = parse_bash_cached(command, shell)?;
		match eval_bash_segments_generic(command, &parsed, &auth_cfg, &sess_cfg, &clause_info) {
			Some(rows) => {
				let arr: Vec<Value> = rows
					.into_iter()
					.map(|row| {
						Value::from(BTreeMap::from([
							(Value::from("text"), Value::from(row.text)),
							(Value::from("allowed"), Value::Bool(row.allowed)),
							(Value::from("reason"), Value::from(row.reason)),
						]))
					})
					.collect();
				Ok(Value::from(arr))
			},
			None => Ok(Value::Null),
		}
	});

	register_ext(engine, "omp.internal.bash_interception_candidates", 3, |params| {
		let command =
			require_string(&params[0], "omp.internal.bash_interception_candidates.command")?;
		let shell = require_string(&params[1], "omp.internal.bash_interception_candidates.shell")?;
		let tool_commands =
			parse_str_vec(&params[2], "omp.internal.bash_interception_candidates.tool_commands")?;
		let candidates = bash_interception_candidates(
			command,
			(!shell.is_empty()).then_some(shell),
			&tool_commands,
		);
		Ok(vec_to_value(candidates))
	});

	register_ext(engine, "omp.internal.is_tool_command_line", 2, |params| {
		let command = require_string(&params[0], "omp.internal.is_tool_command_line.command")?;
		let tool_commands =
			parse_str_vec(&params[1], "omp.internal.is_tool_command_line.tool_commands")?;
		let tool_set: HashSet<&str> = tool_commands.into_iter().collect();
		Ok(Value::Bool(is_tool_command_line(command, &tool_set)))
	});
}

fn parse_bash_cached(command: &str, shell: &str) -> Result<ParseBashCacheEntry, String> {
	let key = (command.to_owned(), shell.to_owned());
	{
		let mut cache = PARSE_BASH_CACHE.lock();
		if let Some(hit) = cache.get(&key) {
			return Ok(hit.clone());
		}
	}
	let parsed = Arc::new(parse_bash(command, (!shell.is_empty()).then_some(shell)));
	let json = serde_json::to_string(parsed.as_ref())
		.map_err(|e| format!("omp.internal.parse_bash: failed to serialize analysis: {e}"))?;
	let value = Value::from_json_str(&json)
		.map_err(|e| format!("omp.internal.parse_bash: failed to convert analysis: {e}"))?;
	let entry = (parsed, value);
	PARSE_BASH_CACHE.lock().put(key, entry.clone());
	Ok(entry)
}

/// Anchored linear-time `*`-only glob matcher (matches
/// `bashApprovalPatternMatches`).
#[must_use]
pub fn glob_star_matches(pattern: &str, text: &str) -> bool {
	let mut parts = pattern.split('*');
	let head = parts
		.next()
		.expect("str::split always yields at least one item");
	let Some(tail) = parts.next_back() else {
		return text == head;
	};
	if text.len() < head.len() + tail.len() || !text.starts_with(head) || !text.ends_with(tail) {
		return false;
	}
	let end = text.len() - tail.len();
	let mut pos = head.len();
	for part in parts {
		if part.is_empty() {
			continue;
		}
		let Some(rel) = text[pos..end].find(part) else {
			return false;
		};
		pos += rel + part.len();
	}
	true
}

/// Compile a PCRE-compatible regex via `fancy-regex` using a bounded process
/// cache.
#[must_use]
pub fn compile_pcre(pattern: &str, flags: &str) -> Option<Arc<fancy_regex::Regex>> {
	let mut inline_flags = String::new();
	for ch in ['i', 'm', 's'] {
		if flags.contains(ch) {
			inline_flags.push(ch);
		}
	}
	let sticky = flags.contains('y');
	let mut cache_flags = inline_flags.clone();
	if sticky {
		cache_flags.push('y');
	}
	let key = (pattern.to_owned(), cache_flags);
	{
		let mut cache = PCRE_CACHE.lock();
		if let Some(entry) = cache.get(&key) {
			return entry.clone();
		}
	}
	let body = if sticky {
		format!("\\A(?:{pattern})")
	} else {
		pattern.to_owned()
	};
	let full_pattern = if inline_flags.is_empty() {
		body
	} else {
		format!("(?{inline_flags}){body}")
	};
	let compiled = fancy_regex::Regex::new(&full_pattern).ok().map(Arc::new);
	PCRE_CACHE.lock().put(key, compiled.clone());
	compiled
}

/// Match `text` against a PCRE pattern with optional JS-style flags (`i`, `m`,
/// `s`). Fails safely to `false` on invalid syntax or backtrack limit.
#[must_use]
pub fn pcre_match(pattern: &str, flags: &str, text: &str) -> bool {
	let Some(re) = compile_pcre(pattern, flags) else {
		return false;
	};
	re.is_match(text).unwrap_or(false)
}

//! Policy-free POSIX/GNU getopt, subcommand, launcher, and declarative argv
//! spec scanning primitives for Rego (`omp.internal.parse_argv`,
//! `omp.internal.subcommand`, `omp.internal.unwrap_launcher`,
//! `omp.internal.match_argv_spec`).
//!
//! All command names, flag lists, and launcher tables live in Rego
//! (`policies/lib_cli.rego`, `policies/bash_reinterpretable.rego`).

use std::{
	collections::{BTreeMap, HashMap, HashSet},
	hash::Hash,
};

use regorus::Value;

use crate::shell::{command_basename, is_shell_env_assignment};

const MAX_ARGV_SPEC_DEPTH: usize = 4;

#[derive(Debug, Clone, Copy)]
pub(crate) struct ArgvParseFlags {
	pub(crate) stop_at_positional:       bool,
	pub(crate) skip_glob_positional:     bool,
	pub(crate) allow_plus_options:       bool,
	pub(crate) allow_standalone_dash:    bool,
	pub(crate) stop_after_dash_dash:     bool,
	pub(crate) stop_on_unknown_option:   bool,
	pub(crate) single_dash_long:         bool,
	pub(crate) unknown_opt_may_take_val: bool,
}

impl Default for ArgvParseFlags {
	fn default() -> Self {
		Self {
			stop_at_positional:       false,
			skip_glob_positional:     true,
			allow_plus_options:       false,
			allow_standalone_dash:    false,
			stop_after_dash_dash:     false,
			stop_on_unknown_option:   false,
			single_dash_long:         false,
			unknown_opt_may_take_val: false,
		}
	}
}

#[derive(Debug, Clone, Default)]
pub(crate) struct ArgvParseOpts {
	pub(crate) value_opts: HashSet<String>,
	pub(crate) zero_opts:  HashSet<String>,
	pub(crate) flags:      ArgvParseFlags,
}

#[derive(Debug, Default)]
pub(crate) struct SubcommandOpts {
	pub(crate) zero_opts:  HashSet<String>,
	pub(crate) value_opts: HashSet<String>,
}

pub(crate) struct CommandTarget {
	pub(crate) offset:       usize,
	pub(crate) name:         String,
	pub(crate) argv:         Vec<String>,
	pub(crate) args:         Vec<String>,
	pub(crate) glob_indices: Vec<u32>,
	pub(crate) name_is_glob: bool,
}

impl CommandTarget {
	fn from_slice(
		argv: &[&str],
		offset: usize,
		name: String,
		name_is_glob: bool,
		glob_indices: &HashSet<u32>,
	) -> Self {
		let slice: Vec<String> = argv[offset..].iter().map(|&s| s.to_owned()).collect();
		let args = slice[1..].to_vec();
		let mut shifted: Vec<u32> = glob_indices
			.iter()
			.filter_map(|&g| {
				let g_usize = g as usize;
				(g_usize > offset).then(|| (g_usize - offset - 1) as u32)
			})
			.collect();
		shifted.sort_unstable();
		Self { offset, name, argv: slice, args, glob_indices: shifted, name_is_glob }
	}
}

#[derive(Debug, Default)]
pub(crate) struct LauncherScanSpec {
	pub(crate) zero_opts:             HashSet<String>,
	pub(crate) value_opts:            HashSet<String>,
	pub(crate) reject_flags:          Vec<String>,
	pub(crate) skip_assignments:      bool,
	pub(crate) skip_positionals:      usize,
	pub(crate) allow_standalone_dash: bool,
	pub(crate) fixed_prefix:          Vec<String>,
}

#[derive(Debug, Default)]
pub(crate) struct ArgvMatchSpec {
	pub(crate) always:                 bool,
	pub(crate) opts:                   ArgvParseOpts,
	pub(crate) flags:                  Vec<String>,
	pub(crate) gnu_prefix:             bool,
	pub(crate) reject_glob_subcommand: bool,
	pub(crate) reject_positionals:     Vec<String>,
	pub(crate) subcommands:            HashMap<String, Self>,
}

#[derive(Default)]
pub(crate) struct ArgvParseResult {
	pub(crate) flags:                  Vec<String>,
	pub(crate) values:                 BTreeMap<String, Vec<String>>,
	pub(crate) positionals:            Vec<String>,
	pub(crate) glob_option:            bool,
	pub(crate) glob_positional:        bool,
	pub(crate) unknown_option:         bool,
	pub(crate) next_index:             usize,
	pub(crate) ambiguous_stop_indices: Vec<usize>,
}

pub(crate) fn for_each_obj_field<'a>(
	val: &'a Value,
	ctx: &str,
	mut f: impl FnMut(&str, &'a Value) -> Result<(), String>,
) -> Result<(), String> {
	let Value::Object(map) = val else {
		return Err(format!("expected object for `{ctx}`"));
	};
	for (k, v) in map.iter() {
		let key = k
			.as_string()
			.map_err(|_| format!("expected string key in `{ctx}`"))?;
		f(key.as_ref(), v)?;
	}
	Ok(())
}

pub(crate) fn parse_bool_field(val: &Value, field: &str) -> Result<bool, String> {
	match val {
		Value::Bool(b) => Ok(*b),
		_ => Err(format!("expected boolean for `{field}`")),
	}
}

pub(crate) fn parse_non_negative_usize(val: &Value, field: &str) -> Result<usize, String> {
	val.as_u64()
		.ok()
		.and_then(|n| usize::try_from(n).ok())
		.ok_or_else(|| format!("expected non-negative integer for `{field}`"))
}

fn for_each_seq_item<'a>(
	val: &'a Value,
	expected: &str,
	mut f: impl FnMut(&'a Value) -> Result<(), String>,
) -> Result<(), String> {
	match val {
		Value::Array(arr) => arr.iter().try_for_each(&mut f),
		Value::Set(set) => set.iter().try_for_each(&mut f),
		_ => Err(expected.to_owned()),
	}
}

pub(crate) fn parse_str_vec<'a>(val: &'a Value, name: &str) -> Result<Vec<&'a str>, String> {
	let mut out = Vec::new();
	for_each_seq_item(val, &format!("expected array or set of strings for `{name}`"), |v| {
		let s = v
			.as_string()
			.map_err(|_| format!("expected string element in `{name}`"))?;
		out.push(s.as_ref());
		Ok(())
	})?;
	Ok(out)
}

pub(crate) fn parse_string_vec(val: &Value, name: &str) -> Result<Vec<String>, String> {
	Ok(parse_str_vec(val, name)?
		.into_iter()
		.map(str::to_owned)
		.collect())
}

pub(crate) fn parse_string_set(val: &Value, name: &str) -> Result<HashSet<String>, String> {
	Ok(parse_str_vec(val, name)?
		.into_iter()
		.map(str::to_owned)
		.collect())
}

pub(crate) fn parse_int_set<T: TryFrom<u64> + Eq + Hash>(
	val: &Value,
	name: &str,
) -> Result<HashSet<T>, String> {
	let mut out = HashSet::new();
	for_each_seq_item(
		val,
		&format!("expected array or set of non-negative integers for `{name}`"),
		|v| {
			let item = v
				.as_u64()
				.ok()
				.and_then(|n| T::try_from(n).ok())
				.ok_or_else(|| format!("expected non-negative integer in `{name}`"))?;
			out.insert(item);
			Ok(())
		},
	)?;
	Ok(out)
}

fn short_flag_str(prefix: u8, ch: char, buf: &mut [u8; 5]) -> &str {
	buf[0] = prefix;
	let ch_len = ch.encode_utf8(&mut buf[1..]).len();
	std::str::from_utf8(&buf[..=ch_len]).expect("ASCII prefix + UTF-8 char is valid UTF-8")
}

pub(crate) fn parse_argv_opts(val: &Value) -> Result<ArgvParseOpts, String> {
	let mut opts = ArgvParseOpts::default();
	for_each_obj_field(val, "omp.internal.parse_argv.opts", |key, v| {
		match key {
			"value_opts" => opts.value_opts = parse_string_set(v, "opts.value_opts")?,
			"zero_opts" => opts.zero_opts = parse_string_set(v, "opts.zero_opts")?,
			"stop_at_positional" => {
				opts.flags.stop_at_positional = parse_bool_field(v, "opts.stop_at_positional")?;
			},
			"skip_glob_positional" => {
				opts.flags.skip_glob_positional = parse_bool_field(v, "opts.skip_glob_positional")?;
			},
			"allow_plus_options" => {
				opts.flags.allow_plus_options = parse_bool_field(v, "opts.allow_plus_options")?;
			},
			"allow_standalone_dash" => {
				opts.flags.allow_standalone_dash = parse_bool_field(v, "opts.allow_standalone_dash")?;
			},
			"stop_after_dash_dash" => {
				opts.flags.stop_after_dash_dash = parse_bool_field(v, "opts.stop_after_dash_dash")?;
			},
			"stop_on_unknown_option" => {
				opts.flags.stop_on_unknown_option = parse_bool_field(v, "opts.stop_on_unknown_option")?;
			},
			"single_dash_long" => {
				opts.flags.single_dash_long = parse_bool_field(v, "opts.single_dash_long")?;
			},
			"unknown_opt_may_take_value" => {
				opts.flags.unknown_opt_may_take_val =
					parse_bool_field(v, "opts.unknown_opt_may_take_value")?;
			},
			other => return Err(format!("unknown `omp.internal.parse_argv` option `{other}`")),
		}
		Ok(())
	})?;
	Ok(opts)
}

pub(crate) fn parse_subcommand_opts(val: &Value) -> Result<SubcommandOpts, String> {
	let mut opts = SubcommandOpts::default();
	for_each_obj_field(val, "omp.internal.subcommand.opts", |key, v| {
		match key {
			"zero_opts" => opts.zero_opts = parse_string_set(v, "opts.zero_opts")?,
			"value_opts" => opts.value_opts = parse_string_set(v, "opts.value_opts")?,
			other => return Err(format!("unknown `omp.internal.subcommand` option `{other}`")),
		}
		Ok(())
	})?;
	Ok(opts)
}

pub(crate) fn parse_launcher_specs(
	val: &Value,
) -> Result<HashMap<String, LauncherScanSpec>, String> {
	let mut specs = HashMap::new();
	for_each_obj_field(val, "omp.internal.unwrap_launcher.specs", |name, v| {
		let mut spec = LauncherScanSpec::default();
		for_each_obj_field(v, &format!("launcher spec `{name}`"), |skey, sv| {
			match skey {
				"value_opts" => spec.value_opts = parse_string_set(sv, "launcher_spec.value_opts")?,
				"zero_opts" => spec.zero_opts = parse_string_set(sv, "launcher_spec.zero_opts")?,
				"reject_flags" => {
					spec.reject_flags = parse_string_vec(sv, "launcher_spec.reject_flags")?;
				},
				"skip_assignments" => {
					spec.skip_assignments = parse_bool_field(sv, "launcher_spec.skip_assignments")?;
				},
				"skip_positionals" => {
					spec.skip_positionals =
						parse_non_negative_usize(sv, "launcher_spec.skip_positionals")?;
				},
				"allow_standalone_dash" => {
					spec.allow_standalone_dash =
						parse_bool_field(sv, "launcher_spec.allow_standalone_dash")?;
				},
				"fixed_prefix" => {
					spec.fixed_prefix = parse_string_vec(sv, "launcher_spec.fixed_prefix")?;
				},
				other => return Err(format!("unknown launcher spec field `{other}` in `{name}`")),
			}
			Ok(())
		})?;
		specs.insert(name.to_owned(), spec);
		Ok(())
	})?;
	Ok(specs)
}

pub(crate) fn parse_argv_match_spec(val: &Value, depth: usize) -> Result<ArgvMatchSpec, String> {
	if depth > MAX_ARGV_SPEC_DEPTH {
		return Err("`omp.internal.match_argv_spec` nesting depth exceeded".to_owned());
	}
	let mut spec = ArgvMatchSpec::default();
	for_each_obj_field(val, "omp.internal.match_argv_spec.spec", |key, v| {
		match key {
			"always" => spec.always = parse_bool_field(v, "spec.always")?,
			"opts" => spec.opts = parse_argv_opts(v)?,
			"flags" => spec.flags = parse_string_vec(v, "spec.flags")?,
			"gnu_prefix" => spec.gnu_prefix = parse_bool_field(v, "spec.gnu_prefix")?,
			"reject_glob_subcommand" => {
				spec.reject_glob_subcommand = parse_bool_field(v, "spec.reject_glob_subcommand")?;
			},
			"reject_positionals" => {
				spec.reject_positionals = parse_string_vec(v, "spec.reject_positionals")?;
			},
			"subcommands" => {
				for_each_obj_field(v, "spec.subcommands", |sub_name, sub_v| {
					let sub_spec = parse_argv_match_spec(sub_v, depth + 1)?;
					spec.subcommands.insert(sub_name.to_owned(), sub_spec);
					Ok(())
				})?;
			},
			other => return Err(format!("unknown `omp.internal.match_argv_spec` field `{other}`")),
		}
		Ok(())
	})?;
	Ok(spec)
}

/// Strict fail-closed subcommand scanner: skips only allowlisted leading
/// `zero_flags` and `value_opts` (including `--flag=val`, attached short
/// `-C/dir`, and bundled short `-pq`) starting at `start_index`, rejecting any
/// unknown global flag, glob value-option argument, or glob subcommand token.
pub(crate) fn subcommand_generic(
	argv: &[&str],
	start_index: usize,
	opts: &SubcommandOpts,
	glob_indices: &HashSet<u32>,
) -> Option<CommandTarget> {
	let mut i = start_index;
	while i < argv.len() {
		let arg = &argv[i];
		let is_glob = glob_indices.contains(&(i as u32));
		if !arg.starts_with('-') || *arg == "-" {
			if is_glob {
				return None;
			}
			return Some(CommandTarget::from_slice(argv, i, (*arg).to_owned(), false, glob_indices));
		}
		if is_glob {
			return None;
		}
		if opts.zero_opts.contains(*arg) {
			i += 1;
			continue;
		}
		if opts.value_opts.contains(*arg) {
			if i + 1 >= argv.len() || glob_indices.contains(&((i + 1) as u32)) {
				return None;
			}
			i += 2;
			continue;
		}
		if let Some((head, _)) = arg.split_once('=')
			&& opts.value_opts.contains(head)
		{
			i += 1;
			continue;
		}
		if !arg.starts_with("--") && arg.len() > 2 {
			let mut iter = arg.char_indices().skip(1).peekable();
			let mut valid_cluster = true;
			let mut consume_next = false;
			while let Some((_, ch)) = iter.next() {
				let mut buf = [0u8; 5];
				let pair_str = short_flag_str(b'-', ch, &mut buf);
				if opts.value_opts.contains(pair_str) {
					consume_next = iter.peek().is_none();
					break;
				}
				if !opts.zero_opts.contains(pair_str) {
					valid_cluster = false;
					break;
				}
			}
			if valid_cluster {
				if consume_next {
					if i + 1 >= argv.len() || glob_indices.contains(&((i + 1) as u32)) {
						return None;
					}
					i += 2;
				} else {
					i += 1;
				}
				continue;
			}
		}
		return None;
	}
	None
}

const fn can_glob_expand_to_option(arg: &str) -> bool {
	matches!(arg.as_bytes().first(), Some(b'-' | b'*' | b'?' | b'['))
}

fn is_option_token(arg: &str, allow_plus_options: bool) -> bool {
	(arg.starts_with('-') && arg != "-")
		|| (allow_plus_options && arg.starts_with('+') && arg != "+")
}

fn matches_long_flag(arg: &str, flags: &[String], allow_prefix: bool) -> bool {
	if flags.is_empty() {
		return false;
	}
	let name = arg.split_once('=').map_or(arg, |(head, _)| head);
	for flag in flags {
		if name == flag {
			return true;
		}
		if allow_prefix && name.starts_with("--") && name.len() >= 3 && flag.starts_with(name) {
			return true;
		}
	}
	false
}

pub(crate) fn parse_argv_generic(
	argv: &[&str],
	start_index: usize,
	opts: &ArgvParseOpts,
	glob_indices: &HashSet<u32>,
) -> ArgvParseResult {
	parse_argv_with_sets(
		argv,
		start_index,
		&opts.value_opts,
		&opts.zero_opts,
		opts.flags,
		glob_indices,
	)
}

const fn fail_glob_option(mut res: ArgvParseResult, idx: usize) -> ArgvParseResult {
	res.glob_option = true;
	res.next_index = idx;
	res
}

fn check_unknown_opt_val(
	argv: &[&str],
	i: usize,
	arg: &str,
	flags: ArgvParseFlags,
	glob_indices: &HashSet<u32>,
) -> Option<bool> {
	if flags.unknown_opt_may_take_val
		&& !arg.contains('=')
		&& let Some(&next_tok) = argv.get(i + 1)
		&& !is_option_token(next_tok, flags.allow_plus_options)
	{
		return Some(glob_indices.contains(&((i + 1) as u32)));
	}
	None
}

fn parse_argv_with_sets(
	argv: &[&str],
	start_index: usize,
	value_opts: &HashSet<String>,
	zero_opts: &HashSet<String>,
	flags: ArgvParseFlags,
	glob_indices: &HashSet<u32>,
) -> ArgvParseResult {
	let mut res = ArgvParseResult::default();
	let mut i = start_index;
	while i < argv.len() {
		let arg = argv[i];
		if arg == "--" {
			res.next_index = if flags.stop_after_dash_dash {
				i + 1
			} else {
				if !flags.stop_at_positional {
					for (offset, &rest_arg) in argv[i + 1..].iter().enumerate() {
						if glob_indices.contains(&((i + 1 + offset) as u32)) {
							res.glob_positional = true;
						}
						res.positionals.push(rest_arg.to_owned());
					}
				}
				argv.len()
			};
			return res;
		}
		let is_glob = glob_indices.contains(&(i as u32));
		if is_glob && can_glob_expand_to_option(arg) {
			return fail_glob_option(res, i);
		}
		if arg == "-" && flags.allow_standalone_dash {
			i += 1;
			continue;
		}
		let is_opt = is_option_token(arg, flags.allow_plus_options);
		if flags.stop_at_positional && !is_opt {
			if is_glob && flags.skip_glob_positional {
				res.glob_positional = true;
				res.positionals.push(arg.to_owned());
				i += 1;
				continue;
			}
			res.next_index = i;
			return res;
		}
		if !is_opt {
			if is_glob {
				res.glob_positional = true;
			}
			res.positionals.push(arg.to_owned());
			i += 1;
			continue;
		}
		let head = arg.split_once('=').map_or(arg, |(h, _)| h);
		if value_opts.contains(arg) {
			res.flags.push(arg.to_owned());
			if i + 1 < argv.len() && glob_indices.contains(&((i + 1) as u32)) {
				return fail_glob_option(res, i + 1);
			}
			if let Some(&val) = argv.get(i + 1) {
				res.values
					.entry(arg.to_owned())
					.or_default()
					.push(val.to_owned());
			}
			i += 2;
			continue;
		}
		if let Some((_, val)) = arg.split_once('=')
			&& value_opts.contains(head)
		{
			res.flags.push(head.to_owned());
			res.values
				.entry(head.to_owned())
				.or_default()
				.push(val.to_owned());
			i += 1;
			continue;
		}
		if zero_opts.contains(arg) {
			res.flags.push(arg.to_owned());
			i += 1;
			continue;
		}
		if flags.stop_on_unknown_option {
			if arg.starts_with("--")
				|| flags.single_dash_long
				|| !arg.starts_with('-')
				|| arg.len() <= 2
			{
				res.unknown_option = true;
				res.next_index = i;
				return res;
			}
			let mut consume_next = false;
			let mut valid_cluster = true;
			let mut staged_flags = Vec::new();
			if head.len() > 2 {
				staged_flags.push(head.to_owned());
			}
			let mut value_kv: Option<(String, String)> = None;
			for (byte_idx, ch) in arg.char_indices().skip(1) {
				if !ch.is_ascii_alphanumeric() && (byte_idx != 1 || ch != '?') {
					valid_cluster = false;
					break;
				}
				let mut buf = [0u8; 5];
				let pair_str = short_flag_str(b'-', ch, &mut buf);
				if value_opts.contains(pair_str) {
					staged_flags.push(pair_str.to_owned());
					let rest = &arg[byte_idx + ch.len_utf8()..];
					if rest.is_empty() {
						if i + 1 < argv.len() && glob_indices.contains(&((i + 1) as u32)) {
							return fail_glob_option(res, i + 1);
						}
						consume_next = true;
						if let Some(&val) = argv.get(i + 1) {
							value_kv = Some((pair_str.to_owned(), val.to_owned()));
						}
					} else {
						value_kv = Some((pair_str.to_owned(), rest.to_owned()));
					}
					break;
				}
				if !zero_opts.contains(pair_str) {
					valid_cluster = false;
					break;
				}
				staged_flags.push(pair_str.to_owned());
			}
			if !valid_cluster {
				res.unknown_option = true;
				res.next_index = i;
				return res;
			}
			res.flags.extend(staged_flags);
			if let Some((k, v)) = value_kv {
				res.values.entry(k).or_default().push(v);
			}
			i += if consume_next { 2 } else { 1 };
			continue;
		}
		if arg.starts_with("--") || flags.single_dash_long {
			res.flags.push(head.to_owned());
			match check_unknown_opt_val(argv, i, arg, flags, glob_indices) {
				Some(true) => return fail_glob_option(res, i + 1),
				Some(false) => {
					if flags.stop_at_positional || res.positionals.is_empty() {
						res.ambiguous_stop_indices.push(i + 1);
					}
					i += 2;
					continue;
				},
				None => {},
			}
			i += 1;
			continue;
		}
		if head.len() > 2 {
			res.flags.push(head.to_owned());
		}
		let prefix = arg.as_bytes()[0];
		let mut consume_next = false;
		let mut hit_value_opt = false;
		for (byte_idx, ch) in head.char_indices().skip(1) {
			// Stop splitting if an attached non-flag payload (e.g. `-d/tmp/foo`)
			// is encountered so path characters never emit phantom short flags
			// like `-p` or `-l`.
			if !ch.is_ascii_alphanumeric() && (byte_idx != 1 || ch != '?') {
				res.unknown_option = true;
				break;
			}
			let mut buf = [0u8; 5];
			let pair_str = short_flag_str(prefix, ch, &mut buf);
			res.flags.push(pair_str.to_owned());
			if value_opts.contains(pair_str) {
				hit_value_opt = true;
				let rest = &arg[byte_idx + ch.len_utf8()..];
				if rest.is_empty() {
					if i + 1 < argv.len() && glob_indices.contains(&((i + 1) as u32)) {
						return fail_glob_option(res, i + 1);
					}
					consume_next = true;
					if let Some(&val) = argv.get(i + 1) {
						res.values
							.entry(pair_str.to_owned())
							.or_default()
							.push(val.to_owned());
					}
				} else {
					res.values
						.entry(pair_str.to_owned())
						.or_default()
						.push(rest.to_owned());
				}
				break;
			}
		}
		if !consume_next && !hit_value_opt && head.len() == 2 {
			match check_unknown_opt_val(argv, i, arg, flags, glob_indices) {
				Some(true) => return fail_glob_option(res, i + 1),
				Some(false) => {
					if flags.stop_at_positional || res.positionals.is_empty() {
						res.ambiguous_stop_indices.push(i + 1);
					}
					consume_next = true;
				},
				None => {},
			}
		}
		i += if consume_next { 2 } else { 1 };
	}
	res.next_index = argv.len();
	res
}

fn build_unwrapped(argv: &[&str], offset: usize, glob_indices: &HashSet<u32>) -> CommandTarget {
	if offset >= argv.len() {
		return CommandTarget {
			offset,
			name: String::new(),
			argv: Vec::new(),
			args: Vec::new(),
			glob_indices: Vec::new(),
			name_is_glob: false,
		};
	}
	let name = command_basename(argv[offset]).to_owned();
	let name_is_glob = glob_indices.contains(&(offset as u32));
	CommandTarget::from_slice(argv, offset, name, name_is_glob, glob_indices)
}

pub(crate) fn unwrap_launcher_generic(
	argv: &[&str],
	glob_indices: &HashSet<u32>,
	specs: &HashMap<String, LauncherScanSpec>,
) -> Option<CommandTarget> {
	let mut offset = 0usize;
	for _ in 0..8 {
		if offset >= argv.len() {
			return Some(build_unwrapped(argv, offset, glob_indices));
		}
		if glob_indices.contains(&(offset as u32)) {
			return None;
		}
		let name = command_basename(argv[offset]).to_ascii_lowercase();
		let Some(spec) = specs.get(&name) else {
			return Some(build_unwrapped(argv, offset, glob_indices));
		};
		if !spec.fixed_prefix.is_empty() {
			let mut i = offset + 1;
			let mut matched = true;
			for expected in &spec.fixed_prefix {
				if i < argv.len() && glob_indices.contains(&(i as u32)) {
					return None;
				}
				if i >= argv.len() || argv[i] != expected {
					matched = false;
					break;
				}
				i += 1;
			}
			if !matched {
				// Not a matching fixed-prefix invocation (e.g. `mise install`):
				// treat the launcher command itself as the unwrapped command.
				return Some(build_unwrapped(argv, offset, glob_indices));
			}
			offset = i;
			continue;
		}
		let flags = ArgvParseFlags {
			stop_at_positional: true,
			skip_glob_positional: false,
			allow_standalone_dash: spec.allow_standalone_dash,
			stop_after_dash_dash: true,
			stop_on_unknown_option: true,
			..ArgvParseFlags::default()
		};
		let parsed = parse_argv_with_sets(
			argv,
			offset + 1,
			&spec.value_opts,
			&spec.zero_opts,
			flags,
			glob_indices,
		);
		if parsed.glob_option || parsed.unknown_option {
			return None;
		}
		for flag in &parsed.flags {
			if matches_long_flag(flag, &spec.reject_flags, true) {
				return None;
			}
		}
		let mut i = parsed.next_index;
		if spec.skip_assignments {
			while i < argv.len() && (is_shell_env_assignment(argv[i]) || argv[i].contains('=')) {
				if argv[i].starts_with('=') {
					break;
				}
				if glob_indices.contains(&(i as u32)) {
					return None;
				}
				i += 1;
			}
		}
		if spec.skip_positionals > 0 {
			if i + spec.skip_positionals > argv.len() {
				return None;
			}
			for k in 0..spec.skip_positionals {
				if glob_indices.contains(&((i + k) as u32)) {
					return None;
				}
			}
			i += spec.skip_positionals;
		}
		offset = i;
	}
	if offset < argv.len() {
		if glob_indices.contains(&(offset as u32)) {
			return None;
		}
		let name = command_basename(argv[offset]).to_ascii_lowercase();
		if specs.contains_key(&name) {
			return None;
		}
	}
	Some(build_unwrapped(argv, offset, glob_indices))
}

/// Lenient launcher unwrapper used ONLY on the restriction path (`deny`/
/// `prompt`/`nudge` matching) so unrecognized launcher options or getopt
/// abbreviations (e.g. `sudo --preserve-env=PATH rm -rf build`,
/// `env --unse FOO rm -rf build`) still surface candidate wrapped commands.
/// Never used for positive allowlists.
pub(crate) fn unwrap_launcher_lenient_generic(
	argv: &[&str],
	glob_indices: &HashSet<u32>,
	specs: &HashMap<String, LauncherScanSpec>,
) -> Vec<CommandTarget> {
	if argv.is_empty() {
		return Vec::new();
	}
	if let Some(strict) = unwrap_launcher_generic(argv, glob_indices, specs) {
		return if strict.offset > 0 && !strict.argv.is_empty() {
			vec![strict]
		} else {
			Vec::new()
		};
	}
	let mut offsets = Vec::new();
	let mut seen = HashSet::new();
	collect_lenient_launcher_offsets(argv, 0, specs, 0, &mut seen, &mut offsets);
	offsets
		.into_iter()
		.filter(|&off| off > 0 && off < argv.len())
		.map(|off| build_unwrapped(argv, off, glob_indices))
		.collect()
}

const MAX_LENIENT_CANDIDATES: usize = 6;
const MAX_LENIENT_DEPTH: usize = 6;

fn collect_lenient_launcher_offsets(
	argv: &[&str],
	offset: usize,
	specs: &HashMap<String, LauncherScanSpec>,
	depth: usize,
	seen: &mut HashSet<usize>,
	out: &mut Vec<usize>,
) {
	if offset >= argv.len() || depth >= MAX_LENIENT_DEPTH || out.len() >= MAX_LENIENT_CANDIDATES {
		return;
	}
	let name = command_basename(argv[offset]).to_ascii_lowercase();
	let Some(spec) = specs.get(&name) else {
		if offset > 0 && seen.insert(offset) {
			out.push(offset);
		}
		return;
	};
	// Check fixed_prefix first.
	if !spec.fixed_prefix.is_empty() {
		let mut i = offset + 1;
		let mut matched = true;
		for expected in &spec.fixed_prefix {
			if i >= argv.len() || argv[i] != expected {
				matched = false;
				break;
			}
			i += 1;
		}
		if matched {
			collect_lenient_launcher_offsets(argv, i, specs, depth + 1, seen, out);
		}
		return;
	}
	// Walk launcher flags leniently: known options consume their known arity;
	// `--flag=val` consumes 1 token; unknown flags without `=` branch on both
	// 0-arg and 1-arg consumption so `env --unse FOO rm …` still reaches `rm`.
	let mut frontier = vec![offset + 1];
	let mut visited_states = HashSet::new();
	while let Some(mut i) = frontier.pop() {
		if out.len() >= MAX_LENIENT_CANDIDATES {
			break;
		}
		loop {
			if i >= argv.len() || !visited_states.insert(i) {
				break;
			}
			let tok = argv[i];
			if tok == "--" {
				i += 1;
				break;
			}
			if tok == "-" {
				if spec.allow_standalone_dash {
					i += 1;
					continue;
				}
				break;
			}
			if tok.starts_with('-') && tok.len() > 1 {
				let head = tok.split_once('=').map_or(tok, |(h, _)| h);
				if spec.value_opts.contains(tok) {
					i = (i + 2).min(argv.len());
					continue;
				}
				if tok.contains('=') || spec.zero_opts.contains(tok) {
					i += 1;
					continue;
				}
				if spec.value_opts.contains(head) {
					i += 1;
					continue;
				}
				// Unknown option without `=`: could take 0 or 1 argument.
				if i + 2 <= argv.len() && !argv[i + 1].starts_with('-') {
					frontier.push(i + 2);
				}
				i += 1;
				continue;
			}
			break;
		}
		if spec.skip_assignments {
			while i < argv.len()
				&& !argv[i].starts_with('=')
				&& (is_shell_env_assignment(argv[i]) || argv[i].contains('='))
			{
				i += 1;
			}
		}
		i = i.saturating_add(spec.skip_positionals);
		if i < argv.len() {
			let next_name = command_basename(argv[i]).to_ascii_lowercase();
			if specs.contains_key(&next_name) {
				collect_lenient_launcher_offsets(argv, i, specs, depth + 1, seen, out);
			} else if seen.insert(i) {
				out.push(i);
			}
		}
	}
}

pub(crate) fn match_argv_spec_generic(
	argv: &[&str],
	offset: usize,
	glob_indices: &HashSet<u32>,
	spec: &ArgvMatchSpec,
) -> bool {
	if spec.always {
		return true;
	}
	let parsed = parse_argv_generic(argv, offset, &spec.opts, glob_indices);
	if parsed.glob_option {
		return true;
	}
	if !spec.flags.is_empty()
		&& parsed
			.flags
			.iter()
			.any(|flag| matches_long_flag(flag, &spec.flags, spec.gnu_prefix))
	{
		return true;
	}
	if !spec.reject_positionals.is_empty() {
		if parsed.glob_positional {
			return true;
		}
		if let Some(first) = parsed.positionals.first()
			&& spec.reject_positionals.iter().any(|p| p == first)
		{
			return true;
		}
		for idx in parsed
			.ambiguous_stop_indices
			.iter()
			.copied()
			.chain(std::iter::once(parsed.next_index))
		{
			if idx < argv.len() {
				if glob_indices.contains(&(idx as u32)) {
					return true;
				}
				let next = argv[idx];
				if spec.reject_positionals.iter().any(|p| p == next) {
					return true;
				}
			}
		}
	}
	if spec.reject_glob_subcommand || !spec.subcommands.is_empty() {
		for sub_idx in parsed
			.ambiguous_stop_indices
			.iter()
			.copied()
			.chain(std::iter::once(parsed.next_index))
		{
			if sub_idx < argv.len() {
				if spec.reject_glob_subcommand && glob_indices.contains(&(sub_idx as u32)) {
					return true;
				}
				if let Some(sub_spec) = spec.subcommands.get(argv[sub_idx])
					&& match_argv_spec_generic(argv, sub_idx + 1, glob_indices, sub_spec)
				{
					return true;
				}
			}
		}
	}
	false
}

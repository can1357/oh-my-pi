/**
 * Shell-completion generation (bash, zsh, fish).
 *
 * {@link buildSpec} walks the declarative `flags`/`args` descriptors of each `Command` class (the
 * same data `--help` renders), and {@link generateCompletion} emits a self-contained script, so new
 * flags propagate with no edits here. Static candidates (enum `options`, the builtin tool list) are
 * baked in; model and session flags call back into `<bin> __complete <kind>` (`commands/complete.ts`).
 * {@link NAMED_SOURCES} is the only manual knob, keyed by flag name.
 */
import type { ArgDescriptor, CliConfig, CommandMetadata, FlagDescriptor } from "@oh-my-pi/pi-utils/cli";
import { BUILTIN_TOOL_NAMES } from "../tools/builtin-names";

export type Shell = "bash" | "zsh" | "fish";

/** How a flag/positional value should be completed. */
export type ValueSource =
	| { kind: "flag" } // boolean — takes no value
	| { kind: "value" } // takes a value with no completable candidates (e.g. integer, free text)
	| { kind: "enum"; values: readonly string[] } // static single value
	| { kind: "list"; values: readonly string[] } // static comma-separated list
	| { kind: "models"; multiple: boolean } // dynamic: live model catalog
	| { kind: "sessions" } // dynamic: on-disk sessions
	| { kind: "file" }
	| { kind: "dir" };

export interface CompletionFlag {
	/** Long name without the leading `--`. */
	name: string;
	/** Short character without the leading `-`. */
	char?: string;
	description: string;
	value: ValueSource;
	/** Flag may appear multiple times (oclif `multiple`). */
	repeatable: boolean;
}

export type CompletionArg = Pick<CompletionFlag, "name" | "description" | "value">;

export interface CompletionCommand {
	name: string;
	aliases: readonly string[];
	description: string;
	flags: CompletionFlag[];
	args: CompletionArg[];
}

export interface CompletionSpec {
	bin: string;
	/** Flags/args of the default (no-subcommand) command. */
	root: { flags: CompletionFlag[]; args: CompletionArg[] };
	commands: CompletionCommand[];
}

const SINGLE_MODEL: ValueSource = { kind: "models", multiple: false };
const SESSIONS: ValueSource = { kind: "sessions" };
const DIR: ValueSource = { kind: "dir" };

/** Value sources for option-less string flags, by flag name. */
const NAMED_SOURCES: Record<string, ValueSource> = {
	model: SINGLE_MODEL,
	smol: SINGLE_MODEL,
	slow: SINGLE_MODEL,
	plan: SINGLE_MODEL,
	models: { kind: "models", multiple: true },
	resume: SESSIONS,
	restore: SESSIONS,
	fork: SESSIONS,
	session: SESSIONS,
	tools: { kind: "list", values: BUILTIN_TOOL_NAMES },
	"session-dir": DIR,
	"plugin-dir": DIR,
};

function optionsValue(desc: FlagDescriptor | ArgDescriptor): ValueSource | undefined {
	return desc.options && desc.options.length > 0 ? { kind: "enum", values: desc.options } : undefined;
}

function flagValue(name: string, desc: FlagDescriptor): ValueSource {
	if (desc.kind === "boolean") return { kind: "flag" };
	const options = optionsValue(desc);
	if (options) return options;
	if (Object.hasOwn(NAMED_SOURCES, name)) return NAMED_SOURCES[name];
	return desc.kind === "integer" ? { kind: "value" } : { kind: "file" };
}

function buildFlags(command: CommandMetadata): CompletionFlag[] {
	const out: CompletionFlag[] = [];
	const flags = command.flags ?? {};
	for (const name in flags) {
		const desc = flags[name];
		out.push({
			name,
			char: desc.char,
			description: desc.description ?? "",
			value: flagValue(name, desc),
			repeatable: Boolean(desc.multiple),
		});
	}
	return out;
}

function buildArgs(command: CommandMetadata): CompletionArg[] {
	const out: CompletionArg[] = [];
	const args = command.args ?? {};
	for (const name in args) {
		const desc = args[name];
		out.push({ name, description: desc.description ?? "", value: optionsValue(desc) ?? { kind: "file" } });
	}
	return out;
}

/**
 * Build a {@link CompletionSpec} from loaded command classes. `rootName`'s flags become top-level
 * flags (it is excluded from the subcommand list); `aliasMap` maps canonical name to aliases.
 */
export function buildSpec(
	config: CliConfig,
	rootName: string,
	aliasMap: Map<string, readonly string[]>,
): CompletionSpec {
	const commands: CompletionCommand[] = [];
	let root: CompletionSpec["root"] = { flags: [], args: [] };
	for (const [name, Cmd] of config.commands) {
		const flags = buildFlags(Cmd);
		const args = buildArgs(Cmd);
		if (name === rootName) {
			root = { flags, args };
		} else if (!Cmd.hidden) {
			commands.push({ name, aliases: aliasMap.get(name) ?? [], description: Cmd.description ?? "", flags, args });
		}
	}
	commands.sort((a, b) => a.name.localeCompare(b.name));
	return { bin: config.bin, root, commands };
}

/** All token forms (`name` + aliases) under which a subcommand can be invoked. */
function commandTokens(c: CompletionCommand): string[] {
	return [c.name, ...c.aliases];
}

/** `--name` plus `-c` when the flag has a short form. */
function flagLabels(f: CompletionFlag): string[] {
	return f.char ? [`--${f.name}`, `-${f.char}`] : [`--${f.name}`];
}

/** Sanitize a description for a single-quoted shell word. */
function shellDesc(s: string): string {
	return s
		.replace(/'/g, "’")
		.replace(/[\r\n]+/g, " ")
		.trim();
}

function fnName(name: string): string {
	return name.replace(/[^A-Za-z0-9]/g, "_");
}

/** Sections separated by a blank line, ending in one. */
function script(sections: string[]): string {
	return `${sections.join("\n\n")}\n\n`;
}

const GENERATORS: Record<Shell, (spec: CompletionSpec) => string> = {
	bash: generateBash,
	zsh: generateZsh,
	fish: generateFish,
};

export function generateCompletion(shell: Shell, spec: CompletionSpec): string {
	return GENERATORS[shell](spec);
}

/** How a value completes in each shell: bash `case` arm body, zsh `_arguments` action, fish `complete` options. */
interface ShellCompletion {
	bash: string;
	zsh: string;
	fish: string;
}

const bashDynamic = (bin: string, kind: string): string =>
	`COMPREPLY=( $(compgen -W "$(command ${bin} __complete ${kind} -- "$cur" 2>/dev/null | cut -f1)" -- "$cur") ); return 0`;
const fishDynamic = (bin: string, kind: string): string =>
	`-x -a '(command ${bin} __complete ${kind} -- (commandline -ct))'`;

const VALUE_COMPLETIONS: {
	[K in ValueSource["kind"]]: (v: Extract<ValueSource, { kind: K }>, bin: string) => ShellCompletion;
} = {
	flag: () => ({ bash: "return 0", zsh: "", fish: "" }),
	value: () => ({ bash: "return 0", zsh: ":value:", fish: "-x" }),
	enum: v => ({
		bash: `COMPREPLY=( $(compgen -W "${bashWords(v.values)}" -- "$cur") ); return 0`,
		zsh: `:value:(${v.values.join(" ")})`,
		fish: `-x -a '${v.values.join(" ")}'`,
	}),
	list: v => ({
		bash: `_omp_comma "${bashWords(v.values)}"; return 0`,
		zsh: ":value:_omp_tools",
		fish: `-x -a '${v.values.join(" ")}'`,
	}),
	models: (v, bin) => ({
		bash: v.multiple
			? `_omp_comma "$(command ${bin} __complete models 2>/dev/null | cut -f1)"; return 0`
			: bashDynamic(bin, "models"),
		zsh: v.multiple ? ":models:_omp_models_list" : ":model:_omp_call models",
		fish: fishDynamic(bin, "models"),
	}),
	sessions: (_v, bin) => ({
		bash: bashDynamic(bin, "sessions"),
		zsh: ":session:_omp_call sessions",
		fish: fishDynamic(bin, "sessions"),
	}),
	file: () => ({ bash: "_omp_path -f; return 0", zsh: ":file:_files", fish: "-r -F" }),
	dir: () => ({
		bash: "_omp_path -d; return 0",
		zsh: ":dir:_files -/",
		fish: "-x -a '(__fish_complete_directories (commandline -ct))'",
	}),
};

function completeValue(v: ValueSource, bin: string): ShellCompletion {
	// The mapped table pairs each kind with its own source shape; TS cannot correlate the lookup.
	return (VALUE_COMPLETIONS[v.kind] as (v: ValueSource, bin: string) => ShellCompletion)(v, bin);
}

// --- bash ---------------------------------------------------------------------

/** Escape for use inside a bash double-quoted `compgen -W "…"` word list. */
function bashWords(values: readonly string[]): string {
	return values.join(" ").replace(/"/g, '\\"');
}

/** Handler completing `flags` after `-`, `elseBranch` otherwise. */
function bashHandler(bin: string, fn: string, flags: CompletionFlag[], elseBranch: (words: string) => string): string {
	const arms = flags
		.filter(f => f.value.kind !== "flag")
		.map(f => `\t\t${flagLabels(f).join("|")})\n\t\t\t${completeValue(f.value, bin).bash}\n\t\t\t;;`);
	const words = flags.flatMap(flagLabels).join(" ");
	return `${fn}() {
	case "$prev" in
${arms.join("\n")}
	esac
	if [[ "$cur" == -* ]]; then
		COMPREPLY=( $(compgen -W "${words}" -- "$cur") )
	else
		${elseBranch(words)}
	fi
}`;
}

/**
 * `--name` and `-c` of the root flags that consume the next word. Only the root command's: the scan
 * runs before the subcommand is known, and a short name means a value-taking flag on one command and a
 * boolean on another. Folding every command's short names into one pattern would make the root's boolean
 * `-p` consume the following word. A subcommand's own flags are completed after it is dispatched.
 *
 * `--flag=value` is matched apart from the bare flag, because it already holds its value and consumes
 * nothing after it. Boolean flags are absent, so the word after one can be a subcommand.
 */
function valueTakingLabels(spec: CompletionSpec): string[] {
	return spec.root.flags.filter(flag => flag.value.kind !== "flag").flatMap(flagLabels);
}

/** Bare flags, whose value is the following word. */
function valueTakingFlags(spec: CompletionSpec): string {
	return valueTakingLabels(spec).join("|");
}

/**
 * Long flags already holding their value (`--model=opus`). Short flags are left out: `-m=*` is a glob
 * that also matches the attached form `-mopus`, whose value is inside the same word, so the next word
 * would be skipped though the parser keeps it.
 */
function valueTakingEquals(spec: CompletionSpec): string {
	return valueTakingLabels(spec)
		.filter(label => label.startsWith("--"))
		.map(label => `${label}=*`)
		.join("|");
}

function generateBash(spec: CompletionSpec): string {
	const { bin } = spec;
	const subWords = bashWords(spec.commands.flatMap(commandTokens).sort());
	const commandHandlers = spec.commands.map(c => {
		const argEnum = c.args.find(a => a.value.kind === "enum");
		const argWords = argEnum?.value.kind === "enum" ? bashWords(argEnum.value.values) : "";
		const elseBranch = argWords
			? `COMPREPLY=( $(compgen -W "${argWords}" -- "$cur") )`
			: c.args.some(a => a.value.kind === "file")
				? "_omp_path -f"
				: ":";
		return bashHandler(bin, `_omp_cmd_${fnName(c.name)}`, c.flags, () => elseBranch);
	});
	const dispatch = spec.commands.map(
		c => `\t\t${commandTokens(c).join("|")})\n\t\t\t_omp_cmd_${fnName(c.name)}\n\t\t\t;;`,
	);
	return script([
		`# bash completion for ${bin} — generated by \`${bin} completions bash\``,
		// Comma-aware static/dynamic list completion helper.
		`_omp_comma() {
	local words="$1" realcur prefix
	realcur="\${cur##*,}"
	prefix="\${cur%"$realcur"}"
	local -a matches
	matches=( $(compgen -W "$words" -- "$realcur") )
	local i
	for (( i=0; i < \${#matches[@]}; i++ )); do matches[i]="$prefix\${matches[i]}"; done
	COMPREPLY=( "\${matches[@]}" )
	compopt -o nospace 2>/dev/null
}`,
		// Keep each path intact without relying on Bash 4's mapfile.
		`_omp_path() {
	local candidate
	COMPREPLY=()
	while IFS= read -r candidate; do
		COMPREPLY+=("$candidate")
	done < <(compgen "$1" -- "$cur")
	compopt -o filenames
}`,
		bashHandler(
			bin,
			"_omp_root",
			spec.root.flags,
			words => `COMPREPLY=( $(compgen -W "${subWords} ${words}" -- "$cur") )`,
		),
		...commandHandlers,
		`_omp() {
	local cur prev cmd i
	cur="\${COMP_WORDS[COMP_CWORD]}"
	prev="\${COMP_WORDS[COMP_CWORD-1]}"
	cmd=""
	# A value-taking flag consumes the following word, so that word is not a subcommand.
	# --cwd update <Tab> must stay at the top level, not complete the update command.
	for (( i=1; i < COMP_CWORD; i++ )); do
		case "\${COMP_WORDS[i]}" in
			${valueTakingEquals(spec)}) ;;
			${valueTakingFlags(spec)}) i=$((i + 1)) ;;
			-*) ;;
			*) cmd="\${COMP_WORDS[i]}"; break ;;
		esac
	done
	case "$cmd" in
${dispatch.join("\n")}
		*) _omp_root ;;
	esac
}
complete -F _omp ${bin}`,
	]);
}

// --- zsh ----------------------------------------------------------------------

const ZSH_HELP_SPEC = "'(-h --help)'{-h,--help}'[Show help]'";

/** Sanitize a description for embedding in a single-quoted zsh `_arguments` spec. */
function zshDesc(s: string): string {
	return shellDesc(s.replace(/\[/g, "(").replace(/\]/g, ")").replace(/:/g, " "));
}

function zshFlagSpec(bin: string, f: CompletionFlag): string {
	const body = `[${zshDesc(f.description)}]${completeValue(f.value, bin).zsh}`;
	if (f.char && f.repeatable) return `'*'{-${f.char},--${f.name}}'${body}'`;
	if (f.char) return `'(-${f.char} --${f.name})'{-${f.char},--${f.name}}'${body}'`;
	return `'${f.repeatable ? "*" : ""}--${f.name}${body}'`;
}

function zshArgSpec(a: CompletionArg): string {
	return a.value.kind === "enum" ? `':${a.name}:(${a.value.values.join(" ")})'` : `':${a.name}:_files'`;
}

function zshArguments(opts: string, specs: string[]): string {
	return `_arguments ${opts} \\\n\t\t${specs.join(" \\\n\t\t")}`;
}

function generateZsh(spec: CompletionSpec): string {
	const { bin } = spec;
	// `_omp_tools` bakes the spec's `list` candidates so the generator stays a pure function of its input.
	const listFlag = [...spec.root.flags, ...spec.commands.flatMap(c => c.flags)].find(f => f.value.kind === "list");
	const toolNames = listFlag?.value.kind === "list" ? listFlag.value.values.join(" ") : "";
	const cmdRows = spec.commands.map(c => `\t\t'${c.name}:${zshDesc(c.description)}'`);
	const commandFns = spec.commands.map(
		c => `_omp_cmd_${fnName(c.name)}() {
	${zshArguments("-s", [ZSH_HELP_SPEC, ...c.flags.map(f => zshFlagSpec(bin, f)), ...c.args.map(zshArgSpec)])}
}`,
	);
	const aliasArms = spec.commands.map(c => `\t\t\t${commandTokens(c).join("|")}) _omp_cmd_${fnName(c.name)} ;;`);
	const rootSpecs = [
		ZSH_HELP_SPEC,
		"'(-v --version)'{-v,--version}'[Show version]'",
		...spec.root.flags.map(f => zshFlagSpec(bin, f)),
		"'1: :_omp_commands'",
		"'*::arg:->args'",
	];
	return script([
		`#compdef ${bin}\n# zsh completion for ${bin} — generated by \`${bin} completions zsh\``,
		// Dynamic helpers (single source: `<bin> __complete <kind>` → value<TAB>desc).
		`_omp_call() {
	# zsh's _arguments invokes an action function with the compadd options it
	# computed prepended ($subopts, then $expl — _arguments:465), so $1 is
	# "-J" in a stock setup and the kind arrives last. Read it from the end:
	# the prepended options can be either flags or option/value pairs.
	local kind=\${argv[-1]}
	local -a items
	local line
	for line in "\${(@f)$(command ${bin} __complete $kind -- "$PREFIX" 2>/dev/null)}"; do
		[[ -z $line ]] && continue
		items+=( "\${line//$'\\t'/:}" )
	done
	_describe -t "$kind" "$kind" items
}
_omp_models_list() {
	local -a items
	local line
	for line in "\${(@f)$(command ${bin} __complete models 2>/dev/null)}"; do
		[[ -z $line ]] && continue
		items+=( "\${line%%$'\\t'*}" )
	done
	_values -s , 'models' $items
}
_omp_tools() { _values -s , 'tools' ${toolNames} }`,
		`_omp_commands() {
	local -a commands
	commands=(
${cmdRows.join("\n")}
	)
	_describe -t commands 'command' commands
}`,
		...commandFns,
		`_omp() {
	local curcontext="$curcontext" state line
	typeset -A opt_args
	${zshArguments("-C -s", rootSpecs)}
	case $state in
		args)
			case $line[1] in
${aliasArms.join("\n")}
			esac
			;;
	esac
}
# Works both ways: autoloaded from $fpath (file named _omp) or eval'd from a
# startup file. When autoloaded, funcstack[1] is _omp and we invoke it; when
# sourced/eval'd we register it with compdef instead.
if [ "$funcstack[1]" = "_omp" ]; then
	_omp "$@"
else
	compdef _omp ${bin}
fi`,
	]);
}

// --- fish ---------------------------------------------------------------------

function fishFlagLine(bin: string, cond: string, f: CompletionFlag): string {
	const segs = [`complete -c ${bin}`, `-n '${cond}'`];
	if (f.char) segs.push(`-s ${f.char}`);
	segs.push(`-l ${f.name}`);
	if (f.description) segs.push(`-d '${shellDesc(f.description)}'`);
	const val = completeValue(f.value, bin).fish;
	if (val) segs.push(val);
	return segs.join(" ");
}

function generateFish(spec: CompletionSpec): string {
	const { bin } = spec;
	const rootCond = "__fish_omp_no_subcommand";
	const lines = [
		`# fish completion for ${bin} — generated by \`${bin} completions fish\``,
		"",
		`function ${rootCond}
	for i in (commandline -opc)
		if contains -- $i ${spec.commands.flatMap(commandTokens).join(" ")}
			return 1
		end
	end
	return 0
end`,
		"",
	];
	for (const c of spec.commands) {
		for (const token of commandTokens(c)) {
			lines.push(`complete -c ${bin} -f -n '${rootCond}' -a '${token}' -d '${shellDesc(c.description)}'`);
		}
	}
	lines.push("");
	for (const f of spec.root.flags) lines.push(fishFlagLine(bin, rootCond, f));
	lines.push("");
	for (const c of spec.commands) {
		const cond = `__fish_seen_subcommand_from ${commandTokens(c).join(" ")}`;
		for (const f of c.flags) lines.push(fishFlagLine(bin, cond, f));
		// fish conditions can't gate on position: emit enum candidates if any, otherwise one file
		// completion — never both, never duplicated across file-typed positionals.
		const enumArgs = c.args.filter(a => a.value.kind === "enum");
		for (const a of enumArgs) {
			if (a.value.kind !== "enum") continue;
			lines.push(
				`complete -c ${bin} -f -n '${cond}' -a '${a.value.values.join(" ")}' -d '${shellDesc(a.description)}'`,
			);
		}
		if (enumArgs.length === 0 && c.args.some(a => a.value.kind === "file")) {
			lines.push(`complete -c ${bin} -F -n '${cond}'`);
		}
	}
	lines.push("");
	return `${lines.join("\n")}\n`;
}

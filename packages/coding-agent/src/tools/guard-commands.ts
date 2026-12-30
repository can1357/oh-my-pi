/**
 * The commands of a bash call as the guard rules (`guard-rules.ts`) judge them: the
 * top-level commands the native shell parser reads, with their wrappers peeled off and the
 * directory each runs in.
 *
 * Derived from `src/intern/guard.py` of nace-ai/intern (https://github.com/nace-ai/intern, v0.30.1,
 * commit e1bbd096f9), Copyright Nace AI, licensed under the Apache License, Version 2.0
 * (http://www.apache.org/licenses/LICENSE-2.0). Modified for omp: rewritten in TypeScript over omp's
 * shell parser, reading only top-level commands up to the first nested part, with `cd` tracking.
 * See packages/coding-agent/THIRD-PARTY-NOTICES.txt.
 */
import * as path from "node:path";
import { readShellCommandLine, type ShellStageCommand } from "@oh-my-pi/pi-natives";
import { commandBasename, LAUNCHERS, type LauncherSpec } from "./bash-approval-policy";

/**
 * The longest directory, in characters, {@link parseShellCommands} follows a command line into: the
 * one it starts in, or one a `cd`, `pushd` or `popd` changes to. Past it the directory is unknown, so
 * relative paths after it are not resolved. Every later path is resolved against the directory, so
 * following longer ones would cost the directory's length per path, and a chain of changes one step
 * deeper each the square of the command's length.
 */
const SHELL_MAX_DIRECTORY = 1024;

/** `dir`, or `undefined` (unknown) when it is longer than {@link SHELL_MAX_DIRECTORY}. */
function boundedDirectory(dir: string | undefined): string | undefined {
	return dir !== undefined && dir.length > SHELL_MAX_DIRECTORY ? undefined : dir;
}

/** One top-level simple command found by {@link parseShellCommands}, with its wrappers peeled off. */
export interface ShellCommand {
	/**
	 * Arguments after quote removal and wrapper unwrapping; `argv[0]` is the program's basename, without
	 * `.exe`. Empty for a command that is only redirections or assignments (`< file`, `a=1`) and for one whose
	 * program the guard does not read (`env -S '...'`).
	 */
	argv: string[];
	/** Variable assignments the command runs with: its `NAME=value` prefixes and those `env` and `sudo` set, in order. */
	assignments: string[];
	/** Targets of `<` and `<>` input redirections. */
	reads: string[];
	/** Whether an earlier stage of its pipeline, or an input redirection (`<`, `<>`, `<&`), gives it input. */
	fedInput: boolean;
	/**
	 * Whether its standard input is the pipe from the stage before it: an earlier stage of its
	 * pipeline feeds it and no redirection of descriptor 0 replaces the pipe (`< /dev/null`, `0<&3`).
	 */
	pipedInput: boolean;
	/**
	 * Whether its standard output or error still goes to the pipe after it, were there one: false once
	 * its redirections send both elsewhere (`> file`, `&> file`, `>&2`), as bash applies them, in order.
	 */
	pipedOutput: boolean;
	/**
	 * Directory the program runs in: where the shell is after the `cd`, `pushd` and `popd` before the
	 * command. `undefined` when the guard cannot tell (`cd "$dir"`), or when a wrapper's directory
	 * option (`env -C`, `sudo -D`) moves the program, so relative paths are not resolved.
	 */
	cwd: string | undefined;
	/**
	 * `cwd` where the guard knows it for certain, `undefined` anywhere else: `cwd` takes every `cd`
	 * to succeed, while this counts one only for the commands that `&&` runs after it, and only one
	 * written in a plain form ({@link plainDirectoryOperand}).
	 */
	certainCwd: string | undefined;
	/**
	 * Whether code the guard does not read (a `{ }`, `if`, loop or `case`, `eval`, `source`) ran in the
	 * shell before it, where it can set any variable, option or function.
	 */
	followsUnread: boolean;
	/**
	 * Directory the shell is in when it runs the command, where it opens its redirections: `cwd`
	 * without the wrapper's directory option.
	 */
	shellCwd: string | undefined;
	/**
	 * Whether a process wrapper (`sudo`, `env`, `timeout`, `nohup`, ...) runs the command, so a
	 * directory builtin in it does not move the shell. `command` and `builtin` run it in the shell and
	 * leave this false.
	 */
	spawned: boolean;
	/**
	 * Arguments and redirection targets whose leading `~` was quoted or escaped (`"~/.ssh/id_rsa"`,
	 * `\~/x`), so the shell does not expand it; a word the command also has with a bare `~` is not here.
	 */
	literalTildes: ReadonlySet<string>;
	/**
	 * Arguments and redirection targets with a `{`, every one of which was quoted or escaped
	 * (`'{"a":1,"b":2}'`, `\{a,b}`), so the shell brace-expands nothing in them; a word the command
	 * also has with an unquoted `{` is not here.
	 */
	literalBraces: ReadonlySet<string>;
}

/**
 * Where a command line runs: its starting directory, `undefined` when the guard cannot place it,
 * and the home `~` and `$HOME` expand to.
 */
export interface ShellScope {
	cwd: string | undefined;
	home: string;
	/**
	 * Where the line's leading `cd` leads, set when execution takes that `cd` off the line and resolves
	 * its target itself (`extractLeadingCdTarget`). It expands a quoted `~`, which the shell does not.
	 */
	hoistedCwd?: string;
	/** The grammar the line is read with; bash when unset. */
	dialect?: "bash" | "zsh";
}

/** `$HOME` (also in braces) at the start of a word. */
const LEADING_HOME_RE = /^\$(?:\{HOME\}|HOME\b)/;

/**
 * The absolute path a shell word names, resolved lexically against `cwd`. `~`, and `$HOME` at the
 * start of the word, expand; any other expansion makes the path unknown (`undefined`), `$PWD` too,
 * and so does a relative path when `cwd` is unknown. Expanding only a leading `$HOME` keeps a word of
 * many (`$HOME$HOME...`) from growing past the word and one directory.
 */
export function resolveShellWordPath(word: string, cwd: string | undefined, home: string): string | undefined {
	const leading = LEADING_HOME_RE.exec(word);
	let expanded = leading ? home + word.slice(leading[0].length) : word;
	if (expanded === "~" || expanded.startsWith("~/")) expanded = home + expanded.slice(1);
	if (!expanded || expanded.includes("$") || expanded.startsWith("~")) return undefined;
	if (cwd === undefined) return path.isAbsolute(expanded) ? path.resolve(expanded) : undefined;
	return path.resolve(cwd, expanded);
}

/**
 * The absolute path a word of `command` names, as {@link resolveShellWordPath} resolves it, except
 * that a leading `~` the source quoted ({@link ShellCommand.literalTildes}) stays a plain character.
 */
export function resolveCommandWordPath(
	command: ShellCommand,
	word: string,
	cwd: string | undefined,
	home: string,
): string | undefined {
	return resolveShellWordPath(command.literalTildes.has(word) ? `./${word}` : word, cwd, home);
}

/**
 * An option's value given in the same word as the option (`--file=~/x`, `-C~/x`): the shell expands
 * no `~` there, so a leading one stays a name (`./~/x`).
 */
export function attachedValue(value: string): string {
	return value.startsWith("~") ? `./${value}` : value;
}

/** Appends `items` to `target`; unlike `push(...items)`, any number of them. */
export function append<T>(target: T[], items: Iterable<T>): void {
	for (const item of items) target.push(item);
}

/** A command's operands: the arguments after `argv[0]` that are not options (everything after `--` counts). */
export function shellPositionalArgs(argv: readonly string[]): string[] {
	const out: string[] = [];
	let options = true;
	for (const arg of argv.slice(1)) {
		if (options && arg === "--") options = false;
		else if (!(options && arg.startsWith("-") && arg !== "-")) out.push(arg);
	}
	return out;
}

/** Wrappers the guard unwraps besides {@link LAUNCHERS}, which `bash.patterns` takes for ordinary programs. */
const GUARD_LAUNCHERS: Record<string, LauncherSpec> = {
	ionice: { valueOpts: ["-c", "-n", "-p", "-P", "-u", "--class", "--classdata", "--pid", "--pgid", "--uid"] },
	xargs: {
		valueOpts: [
			"-n",
			"-I",
			"-P",
			"-L",
			"-d",
			"-E",
			"-s",
			"-a",
			"--max-args",
			"--max-procs",
			"--max-chars",
			"--delimiter",
			"--arg-file",
			"--process-slot-var",
		],
	},
	caffeinate: { valueOpts: ["-t", "-w"] },
	unbuffer: {},
};
/**
 * Wrappers that run the command in this shell, so a directory builtin behind them still moves it.
 * Every other one starts a process, and a `cd` there never reaches this shell.
 */
const SHELL_LEVEL_WRAPPERS: Record<string, true> = {
	"-": true,
	builtin: true,
	command: true,
	nocorrect: true,
	noglob: true,
};
/**
 * Wrappers that run their command in another directory, with the option that names it: its letter
 * and its long form, which may be abbreviated down to `shortest` (`sudo --ch` is also `--chroot`).
 */
const SHELL_WRAPPER_CHDIRS: Record<string, { letter: string; long: string; shortest: string }> = {
	env: { letter: "C", long: "--chdir", shortest: "--c" },
	sudo: { letter: "D", long: "--chdir", shortest: "--chd" },
};
/** env's option whose value holds the command it runs, with the shortest abbreviation of its long form. */
const ENV_SPLIT_OPTION = { letter: "S", long: "--split-string", shortest: "--s" };
/**
 * A variable env and sudo set for the command they run: `NAME=value` with any name that has no `=`
 * (`A-B=1`), where the shell's own assignment before a command takes only an identifier.
 */
const WRAPPER_ASSIGNMENT_RE = /^[^=-][^=]*=/;

/** A simple command's words with its wrappers peeled off ({@link unwrapShellCommand}). */
interface UnwrappedCommand {
	argv: string[];
	moved: boolean;
	spawned: boolean;
	assignments: string[];
}

/**
 * Whether `command`'s options from `words[start]` on ask it to describe its operand instead of
 * running it: a `-v` or `-V` anywhere among them (`command -p -v cat`, `command -pV cat`).
 */
function looksUpCommand(words: readonly string[], start: number): boolean {
	for (let i = start; i < words.length; i++) {
		const arg = words[i];
		if (arg === "--" || !arg.startsWith("-") || arg.length === 1) return false;
		if (arg.includes("v") || arg.includes("V")) return true;
	}
	return false;
}

function launcherSpec(name: string): LauncherSpec | undefined {
	if (Object.hasOwn(LAUNCHERS, name)) return LAUNCHERS[name];
	return Object.hasOwn(GUARD_LAUNCHERS, name) ? GUARD_LAUNCHERS[name] : undefined;
}

/**
 * The command a wrapper chain runs in `words` (`sudo env X=1 timeout 5 rm ...` runs `rm ...`), whether
 * a wrapper's directory option ({@link SHELL_WRAPPER_CHDIRS}) moves it to another directory, whether a
 * process wrapper ran it ({@link ShellCommand.spawned}), and the variable assignments it runs with,
 * the shell's own `prefixes` and those env and sudo set ({@link WRAPPER_ASSIGNMENT_RE}), in order. A
 * long option may be abbreviated, as getopt allows (`--us root`); in a bundle of short options (`-nu
 * root`), the first that takes a value takes the rest of the word, or the next word when it ends the
 * bundle. `undefined` when env runs the command an `env -S` string holds, which the guard does not
 * split.
 */
function unwrapShellCommand(words: readonly string[], prefixes: readonly string[]): UnwrappedCommand | undefined {
	let i = 0;
	const assignments = [...prefixes];
	let moved = false;
	let wrapper: string | undefined;
	let spawned = false;
	while (i < words.length) {
		const name = commandBasename(words[i]).toLowerCase();
		const spec = launcherSpec(name);
		if (!spec || (name === "command" && looksUpCommand(words, i + 1))) break;
		const chdir = Object.hasOwn(SHELL_WRAPPER_CHDIRS, name) ? SHELL_WRAPPER_CHDIRS[name] : undefined;
		const valued = spec.valueOpts ?? [];
		wrapper = name;
		spawned ||= !Object.hasOwn(SHELL_LEVEL_WRAPPERS, name);
		let positional = spec.skipPositionals ?? 0;
		let options = true;
		for (i++; i < words.length; i++) {
			const arg = words[i];
			if (options && arg === "--") {
				options = false;
			} else if (spec.skipAssignments && WRAPPER_ASSIGNMENT_RE.test(arg)) {
				assignments.push(arg);
			} else if (options && name === "env" && arg === "-") {
				// `env -`, the same as `env -i`.
			} else if (options && arg.startsWith("--")) {
				const eq = arg.indexOf("=");
				const flag = eq < 0 ? arg : arg.slice(0, eq);
				if (
					name === "env" &&
					flag.length >= ENV_SPLIT_OPTION.shortest.length &&
					ENV_SPLIT_OPTION.long.startsWith(flag)
				) {
					return undefined;
				}
				moved ||= chdir !== undefined && flag.length >= chdir.shortest.length && chdir.long.startsWith(flag);
				if (eq < 0 && valued.some(option => option.startsWith(arg))) i++;
			} else if (options && arg.startsWith("-") && arg.length > 1) {
				let k = 1;
				while (k < arg.length && !valued.includes(`-${arg[k]}`)) {
					if (name === "env" && arg[k] === ENV_SPLIT_OPTION.letter) return undefined;
					k++;
				}
				moved ||= chdir !== undefined && arg[k] === chdir.letter;
				if (k === arg.length - 1) i++;
			} else if (positional > 0) {
				positional--;
			} else {
				break;
			}
		}
	}
	const argv = words.slice(i);
	// `env` alone prints the environment.
	if (argv.length === 0 && wrapper !== undefined) argv.push(wrapper);
	return { argv, moved, spawned, assignments };
}

/** Directories `pushd` saved, the one `popd` returns to first; what is below them is unknown. */
interface DirectoryStack {
	readonly dir: string | undefined;
	readonly below: DirectoryStack | undefined;
}

/** Where the shell is as a command line runs, each `undefined` where the guard cannot tell. */
interface ShellDirectories {
	readonly cwd: string | undefined;
	/** `OLDPWD`, where `cd -` goes. */
	readonly previous: string | undefined;
	readonly stack: DirectoryStack | undefined;
}

const UNKNOWN_DIRECTORIES: ShellDirectories = { cwd: undefined, previous: undefined, stack: undefined };

/** Builtins that change the shell's directory, run on their own ({@link changeDirectory}). */
const DIRECTORY_CHANGERS: Record<string, true> = { cd: true, chdir: true, pushd: true, popd: true };
/** Builtins that run code the guard does not read in the shell itself, where it can change the directory. */
const SHELL_EVALUATORS: Record<string, true> = { eval: true, source: true, ".": true };

/**
 * Where the shell is after `command`, a {@link DIRECTORY_CHANGERS} builtin, runs from `dirs`,
 * taking it to succeed. `cd -` goes back to `OLDPWD`, `pushd dir` saves the directory it leaves,
 * `pushd` alone swaps it with the saved one, and `popd` returns to that one. A target the guard
 * cannot resolve (`cd "$dir"`), one longer than {@link SHELL_MAX_DIRECTORY}, a `popd` past what the
 * command line pushed, and the stack's other operations (`+N`, `-N`) leave the directory unknown,
 * so relative paths after them are not resolved; `-n` changes only the stack, which it leaves unknown.
 */
function changeDirectory(command: ShellCommand, dirs: ShellDirectories, home: string): ShellDirectories {
	const [name, ...rest] = command.argv;
	const operands = shellPositionalArgs(command.argv);
	const moveTo = (cwd: string | undefined, stack: DirectoryStack | undefined): ShellDirectories => ({
		cwd: boundedDirectory(cwd),
		previous: dirs.cwd,
		stack,
	});
	// `chdir` is zsh's other name for `cd`.
	if (name === "cd" || name === "chdir") {
		const target = operands[0];
		if (target === undefined) return moveTo(home, dirs.stack);
		if (target === "-") return moveTo(dirs.previous, dirs.stack);
		return moveTo(resolveCommandWordPath(command, target, dirs.cwd, home), dirs.stack);
	}
	if (rest.length === 0) {
		const saved = dirs.stack;
		if (name === "popd") return moveTo(saved?.dir, saved?.below);
		return moveTo(saved?.dir, saved && { dir: dirs.cwd, below: saved.below });
	}
	if (name === "pushd" && rest.length === 1 && operands.length === 1 && !/^\+\d+$/.test(operands[0])) {
		const target = resolveCommandWordPath(command, operands[0], dirs.cwd, home);
		return moveTo(target, { dir: dirs.cwd, below: dirs.stack });
	}
	return rest.includes("-n") ? { ...dirs, stack: undefined } : moveTo(undefined, undefined);
}

/** A path the shell takes as written but for a leading `~` or `$HOME`: no option, stack entry, URL or other expansion. */
const PLAIN_PATH_RE = /^(?![-+]|.*:\/\/)(?:(?:~|\$HOME|\$\{HOME\})(?=\/|$))?[\p{L}\p{N}_./\\@%+,: -]*$/u;

/**
 * The directory `command`, run as `words`, changes to when it has the one form whose target is
 * certain: `cd`, `chdir` or `pushd`, not written with a path, with no assignment and exactly one
 * argument, a plain path. In any other form the target may depend on what the guard does not see.
 */
function plainDirectoryOperand(command: ShellCommand, words: readonly string[]): string | undefined {
	const { argv, assignments } = command;
	if (argv.length !== 2 || assignments.length > 0 || !PLAIN_PATH_RE.test(argv[1])) return undefined;
	return /^(?:cd|chdir|pushd)$/.test(words[words.length - 2]) ? argv[1] : undefined;
}

/**
 * The simple command `stage` runs from `cwd`, as `unwrapped` unwraps it, or `undefined` when it
 * runs, reads and assigns nothing; `certainCwd` and `followsUnread` as in {@link ShellCommand}, `piped` when an
 * earlier pipeline stage feeds it. The program runs in an unknown directory when a wrapper's
 * directory option moves it (`env -C`).
 */
function shellCommand(
	stage: ShellStageCommand,
	unwrapped: UnwrappedCommand | undefined,
	cwd: string | undefined,
	certainCwd: string | undefined,
	followsUnread: boolean,
	piped: boolean,
): ShellCommand | undefined {
	const argv = unwrapped?.argv ?? [];
	const assignments = unwrapped?.assignments ?? [];
	if (argv.length === 0 && stage.reads.length === 0 && assignments.length === 0) return undefined;
	if (argv.length > 0) argv[0] = commandBasename(argv[0]);
	return {
		argv,
		assignments,
		reads: stage.reads,
		fedInput: piped || stage.input,
		pipedInput: piped && !stage.stdinReplaced,
		pipedOutput: stage.pipedOutput,
		cwd: unwrapped?.moved ? undefined : cwd,
		certainCwd: unwrapped?.moved ? undefined : certainCwd,
		followsUnread,
		shellCwd: cwd,
		spawned: unwrapped?.spawned === true,
		literalTildes: new Set(stage.literalTildes),
		literalBraces: new Set(stage.literalBraces),
	};
}

/**
 * The top-level simple commands of a command line, by pipeline, for the guard rules: one entry per
 * pipeline, in order, empty for one with no simple command (`a=1`, `{ ...; }`). The native shell
 * parser reads the line ({@link readShellCommandLine}) and stops at its first nested part; a line
 * the shell rejects as a syntax error has no commands from the rejected one on. Here each command's
 * wrappers are peeled off (`sudo`, `env`, `timeout`, `xargs`, ..., with the directory `env -C` or
 * `sudo -D` runs the command in unknown), and `cd`, `cd -`, `pushd` and `popd` between commands are
 * followed, only when the shell itself runs them (bare, or behind `command` or `builtin`; a `cd`
 * behind `sudo`, `env` or `timeout` does not move it). After a `{ }`, `if`, loop or `case`, or an
 * `eval` or `source`, each of which can change the directory, the directory is unknown. A pipeline
 * that ends in one of these or in a directory builtin leaves it uncertain
 * ({@link ShellCommand.certainCwd}): zsh, and bash with `lastpipe` on, run the last stage in the
 * shell itself. Variables other than a leading `$HOME`, aliases, and calls to functions are not
 * followed.
 */
export function parseShellCommands(command: string, scope: ShellScope): ShellCommand[][] {
	const pipelines: ShellCommand[][] = [];
	let dirs: ShellDirectories = { cwd: boundedDirectory(scope.cwd), previous: undefined, stack: undefined };
	let certain = dirs.cwd;
	// Whether `certain` holds only while `&&` continues the list.
	let conditional = false;
	let followsUnread = false;
	for (const { stages, negated, after } of readShellCommandLine(command, scope.dialect)) {
		if (conditional && after !== "&&") {
			certain = undefined;
			conditional = false;
		}
		const pipeline: ShellCommand[] = [];
		let last: ShellCommand | undefined;
		for (const [index, stage] of stages.entries()) {
			last = undefined;
			if (!stage.command) continue;
			const unwrapped = unwrapShellCommand(stage.command.words, stage.command.assignments);
			last = shellCommand(stage.command, unwrapped, dirs.cwd, certain, followsUnread, index > 0);
			if (last) pipeline.push(last);
		}
		pipelines.push(pipeline);
		const changesDirectory = last !== undefined && !last.spawned && Object.hasOwn(DIRECTORY_CHANGERS, last.argv[0]);
		const runsUnread =
			stages[stages.length - 1].changesShell ||
			(last !== undefined && Object.hasOwn(SHELL_EVALUATORS, last.argv[0]));
		followsUnread ||= runsUnread;
		if (stages.length !== 1) {
			if (changesDirectory || runsUnread) certain = undefined;
			continue;
		}
		if (pipelines.length === 1 && scope.hoistedCwd !== undefined) {
			// Execution takes this `cd` off the line, so the shell sets no `OLDPWD` for it: a `cd -` after
			// it goes where an earlier call left `OLDPWD`, or fails.
			dirs = { cwd: boundedDirectory(scope.hoistedCwd), previous: undefined, stack: undefined };
			certain = dirs.cwd;
		} else if (last && changesDirectory) {
			dirs = changeDirectory(last, dirs, scope.home);
			const operand = plainDirectoryOperand(last, stages[0].command?.words ?? []);
			certain =
				operand === undefined || negated || after === "||"
					? undefined
					: boundedDirectory(resolveCommandWordPath(last, operand, certain, scope.home));
			conditional = true;
		} else if (runsUnread) {
			dirs = UNKNOWN_DIRECTORIES;
			certain = undefined;
		}
	}
	return pipelines;
}

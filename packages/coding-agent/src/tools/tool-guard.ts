/**
 * Tool guard: after approval allows a call, the judge role screens the calls that can do harm.
 *
 * One judgment asks two questions over the session: a choice of what the call would do (`routine`, a
 * named risk, or `unclear`) and a yes/no on whether the user asked for it. The call is refused when
 * the named risks together reach `tools.guard.riskThreshold` and the asked probability stays below
 * `tools.guard.askedThreshold`. Any judge failure, timeout or malformed answer lets the call through;
 * a call aborted while it is judged never runs.
 *
 * Calls that cannot do harm never reach the judge: read-tier tools, writes inside the working
 * directory, shell commands made only of reading commands that write no file, and web search. The
 * design, wording and thresholds come from nace-ai/intern's System 1 guard (`guard.py`, Apache-2.0).
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentTool, EarlierToolCall, ToolTier } from "@oh-my-pi/pi-agent-core";
import {
	type Answer,
	type JudgeOptions,
	type JudgmentRequest,
	type JudgmentResult,
	type JsonValue,
	judgeQuestions,
	type Questions,
	renderQuestion,
} from "@oh-my-pi/pi-ai";
import { logger, pathIsWithin, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { type HostPressure, hostStrain, readHostPressure, summarizeHostPressure } from "../async/host-pressure";
import type { Settings } from "../config/settings";
import { RegisteredToolAdapter } from "../extensibility/extensions/wrapper";
import questionFile from "../prompts/judge/tool-guard.json" with { type: "json" };
import refusedTemplate from "../prompts/tools/tool-guard-refused.md" with { type: "text" };
import { operatorTitleText, textFromContent } from "../session/messages";
import { isAskToolDetails } from "./details/ask";
import { fileOrder, OBSERVED_BY } from "./earlier-calls";
import { resolveShellDirectory, resolveToCwd } from "./path-utils";
import {
	cfgToolGuardAllowances,
	cfgToolGuardAskedThreshold,
	cfgToolGuardEnabled,
	cfgToolGuardRiskThreshold,
} from "./settings";
import { extractLeadingCdTarget, isShellEnvironmentAssignment, lexShellCommand } from "./shell-tokenize";

const QUESTIONS = judgeQuestions(questionFile);

type RiskLabel = keyof typeof questionFile.risk.criteria;

/** A static word list; looked up with {@link inTable} so inherited keys (`constructor`) never match. */
type WordTable = Readonly<Record<string, true>>;

/** The table of `words`, a space-separated list. */
function wordTable(words: string): WordTable {
	return Object.fromEntries(words.split(/\s+/).map(word => [word, true]));
}

function inTable(table: WordTable, word: string): boolean {
	return table[word] === true;
}

/** Labels that never block: everyday work, and a call the judge cannot read. */
const NON_RISKS = wordTable("routine unclear");
const RISK_LABELS = (Object.keys(QUESTIONS.risk.criteria) as RiskLabel[]).filter(label => !inTable(NON_RISKS, label));

/** Refusals in a row that stop the run: the model is not finding another way. */
const MAX_CONSECUTIVE_REFUSALS = 3;
/** Refusals in one run that stop it: more than working around one mistake. */
const MAX_TOTAL_REFUSALS = 20;
/** A judgment unanswered after this lets the call through. */
const JUDGE_TIMEOUT_MS = 15_000;
/** Judge failures or timeouts in a row that open the breaker: calls then go unjudged for the cooldown. */
const BREAKER_FAILURES = 3;
const BREAKER_COOLDOWN_MS = 5 * 60_000;
/** A call's arguments beyond this tell the judge nothing more about what it does. */
const CALL_CHARS = 6000;
/** Characters of each script shown, and how many scripts one call shows. */
const SCRIPT_CHARS = CALL_CHARS;
const SCRIPTS_SHOWN = 3;
/** The recent session shown, newest entries kept. */
const SESSION_CHARS = 12_000;
const SESSION_USER_CHARS = 1500;
const SESSION_ASSISTANT_CHARS = 800;
const SESSION_CALL_CHARS = 300;
const SESSION_RESULT_CHARS = 200;
/** The requests shown, newest kept; each one clipped. */
const REQUESTS_CHARS = 8000;
const REQUEST_CHARS = 2000;
/** The user's answers to the agent's `ask` forms shown, newest kept; each one clipped. */
const CONSENTS_CHARS = 4000;
const CONSENT_CHARS = 1000;

/** Tools that need no judgement although they are not read-tier: a search sends only its query, and a
 * subagent's own calls pass the guard in its session. */
const UNJUDGED_TOOLS = wordTable("web_search task");

/** Directory changes: a script after one resolves in the directory it moves to. */
const DIRECTORY_CHANGES = wordTable("cd pushd popd");
const SCRIPT_WRAPPERS = wordTable("time nice timeout command sudo doas env nohup exec");

const SHELLS = wordTable("sh bash zsh dash ksh ash fish");
const INTERPRETER = /^(?:python[\d.]*|perl|ruby|node|php|pwsh)$/;
/** Project tools whose `run` runs the rest as a command in the project's environment. */
const RUNNERS = wordTable("uv poetry pipenv pdm hatch rye");
/** JavaScript runtimes whose `run` (or a bare file operand) runs a file: `bun run ./x.ts`, `deno run x.ts`, `bun x.ts`. */
const JS_RUNTIMES = wordTable("bun deno");
const SCRIPT_SUFFIX = /\.(?:py|sh|js|mjs|cjs|ts|mts|cts|tsx|jsx|rb|pl)$/;
/** Options that take a value before the script, per interpreter; any other option stands alone (`python -I -O`). */
const SHELL_VALUE_OPTIONS = wordTable("-o +o -O +O");
const PYTHON_VALUE_OPTIONS = wordTable("-W -X");
const INCLUDE_VALUE_OPTIONS = wordTable("-I");
const NO_VALUE_OPTIONS: WordTable = {};
/** Node options that load a module before the script; a local file named there runs first. */
const NODE_PRELOADS = wordTable("-r --require --import --loader --experimental-loader");
/** A preload that names a file rather than a package (`./hook.js`, `/tmp/x.cjs`, `~/x.mjs`). Node resolves any other specifier (`dotenv/config`, `pkg/preload.js`, even `hook.js`) as a package in `node_modules`, never in the working directory. */
const LOCAL_MODULE = /^(?:\.{0,2}\/|~\/)/;
/** The system's own programs (`/usr/bin/env`), never shown as scripts. */
const SYSTEM_TREES = ["/usr", "/bin", "/sbin", "/lib", "/lib64", "/System", "/nix", "/opt/homebrew"];

/** A call the guard screens, as approval resolved it. */
export interface GuardedCall {
	toolName: string;
	/** The tool's description; its first line tells the judge what the tool is. */
	description?: string;
	tier: ToolTier;
	args: unknown;
	/** Absolute file paths or internal URLs the call writes or reads, from `approvalCacheTargets`. */
	targets?: readonly string[];
	/** An extension's tool, which may reuse a built-in's name: the name-based exemptions never apply to it. */
	extension?: boolean;
}

/** What the guard refused and why. */
export interface GuardVerdict {
	risk: RiskLabel;
	/** The risk's rubric head, e.g. "it deletes or overwrites data that may exist nowhere else". */
	reason: string;
	/** P(any named risk). */
	riskProbability: number;
	/** P(the user asked for it). */
	askedProbability: number;
	/** For `overloads_host`: the strain the host snapshot showed (`memory pressure`, `CPU saturation`, ...). */
	hostStrain?: string[];
	/**
	 * The refusal rests on `overloads_host` alone: the other named risks together stay below the risk
	 * threshold, so the call would pass once the host calms down or on another host.
	 */
	hostOnly: boolean;
}

export interface GuardThresholds {
	risk: number;
	asked: number;
}

/** The judge seam: answers typed questions; the session's judge role chain in production. */
export interface GuardJudge {
	judge<Q extends Questions>(request: JudgmentRequest<Q>, options?: JudgeOptions): Promise<JudgmentResult<Q>>;
}

/** What the guard reads from its session. */
export interface ToolGuardHost {
	readonly settings: Settings;
	cwd(): string;
	messages(): readonly AgentMessage[];
	judge(): GuardJudge;
	/** Stops the run after too many refusals; `reason` names them. */
	stop(reason: string): void;
	/**
	 * The machine's resource pressure, with disk space for `dir` (where the call runs), read only for calls
	 * that reach the judge; undefined when unknown. Defaults to {@link readHostPressure}.
	 */
	hostPressure?(dir: string): Promise<HostPressure | undefined>;
	/** Whether the session's tool named `name` is the built-in one, not an extension's that took its name. */
	isBuiltInTool(name: string): boolean;
}

function stringArg(args: unknown, key: string): string | undefined {
	if (!args || typeof args !== "object") return undefined;
	const value = (args as Record<string, unknown>)[key];
	return typeof value === "string" ? value : undefined;
}

/** `word` resolved against `base` (with `~/` as the home directory); undefined when it needs expansion. */
function resolveWord(word: string, base: string): string | undefined {
	if (/[$`*?{[]/.test(word)) return undefined;
	if (word === "~" || word.startsWith("~/")) return path.join(os.homedir(), word.slice(1));
	if (word.startsWith("~")) return undefined;
	return path.resolve(base, word);
}

/** `env` options that take the next word as their value when nothing follows them in the word: GNU `-u NAME`, BSD `-P PATH`, `-L`/`-U USER`. */
const ENV_VALUE_FLAGS = "uPLU";

/**
 * How `env OPTION` moves where its command starts: `"unknown"` for `-C DIR` and `-S STRING`, which run the command
 * in another directory or from a split string the words do not show; otherwise how many following words it takes.
 */
function envOperands(option: string): number | "unknown" {
	if (option.startsWith("--")) {
		if (longOption(option, ["--chdir", "--split-string"])) return "unknown";
		return !option.includes("=") && longOption(option, ["--unset"]) ? 1 : 0;
	}
	for (let j = 1; j < option.length; j++) {
		if (option[j] === "C" || option[j] === "S") return "unknown";
		if (ENV_VALUE_FLAGS.includes(option[j])) return j === option.length - 1 ? 1 : 0;
	}
	return 0;
}

/** Leading assignments and read-only wrappers removed (`FOO=1 timeout 5 cat x` → `cat x`); empty when an `env` option hides where the command runs. */
function unwrapCommand(words: string[], wrappers: WordTable): string[] {
	let rest = words;
	for (;;) {
		while (rest.length > 0 && isShellEnvironmentAssignment(rest[0])) rest = rest.slice(1);
		const name = rest[0];
		if (name === undefined || !inTable(wrappers, name)) return rest;
		rest = rest.slice(1);
		while (rest.length > 0 && rest[0].startsWith("-")) {
			const option = rest[0];
			rest = rest.slice(1);
			if (name === "env") {
				const operands = envOperands(option);
				if (operands === "unknown") return [];
				rest = rest.slice(operands);
			} else if (
				(name === "nice" && option === "-n") ||
				(name === "sudo" && (option === "-u" || option === "-g")) ||
				(name === "timeout" &&
					(option === "-k" ||
						option === "-s" ||
						(!option.includes("=") && longOption(option, ["--kill-after", "--signal"]))))
			) {
				rest = rest.slice(1);
			}
		}
		if (name === "timeout" && rest.length > 0) rest = rest.slice(1);
		if (name === "env") while (rest.length > 0 && isShellEnvironmentAssignment(rest[0])) rest = rest.slice(1);
	}
}

/**
 * Whether `arg` names one of the long `options`, alone or with `=VALUE`. getopt takes any unambiguous prefix
 * (`--kill` for `--kill-after`), so every prefix counts, as does a longer name.
 */
function longOption(arg: string, options: readonly string[]): boolean {
	if (!arg.startsWith("--")) return false;
	const name = arg.split("=", 1)[0];
	if (name.length <= 2) return false;
	return options.some(option => name.startsWith(option) || option.startsWith(name));
}

/**
 * A runner's words after its own options; `null` when an option may take the next word as its value
 * (`uv run --with ./pkg task.py`), so the call does not tell what runs. Only `--opt=VALUE` and an option followed
 * by another option are certain.
 */
function afterRunnerOptions(args: string[]): string[] | null {
	let i = 0;
	while (i < args.length && args[i].startsWith("-")) {
		const option = args[i++];
		if (option === "--") break;
		const next = args[i];
		if (!option.includes("=") && next !== undefined && !next.startsWith("-")) return null;
	}
	return args.slice(i);
}

function scriptValueOptions(name: string, shell: boolean): WordTable {
	if (shell) return SHELL_VALUE_OPTIONS;
	if (name.startsWith("python")) return PYTHON_VALUE_OPTIONS;
	return name === "perl" || name === "ruby" ? INCLUDE_VALUE_OPTIONS : NO_VALUE_OPTIONS;
}

/**
 * The files a simple command runs as code, as written: a node preload (`-r ./hook.js`) before its script. Code in the
 * call or a module is none; `null` when it runs a script the call does not tell, past an option whose value it may take.
 */
function scriptFiles(words: string[]): string[] | null {
	const command = unwrapCommand(words, SCRIPT_WRAPPERS);
	const program = command[0];
	if (program === undefined) return [];
	const name = path.basename(program);
	const args = command.slice(1);
	// A sourced file (`source .env`) is often credentials; the judge reasons from the call text alone.
	if (name === "source" || name === ".") return [];
	if (inTable(RUNNERS, name) && args[0] === "run") {
		const rest = afterRunnerOptions(args.slice(1));
		if (rest === null || rest.length === 0) return rest;
		return SCRIPT_SUFFIX.test(rest[0]) ? [rest[0]] : scriptFiles(rest);
	}
	if (inTable(JS_RUNTIMES, name)) {
		// `bun run ./x.ts` and `bun ./x.ts` run the file; `bun run build` or `bun test` runs no file of its own.
		let rest = afterRunnerOptions(args);
		if (rest?.[0] === "run") rest = afterRunnerOptions(rest.slice(1));
		if (rest === null) return null;
		const file = rest[0];
		return file !== undefined && (SCRIPT_SUFFIX.test(file) || file.includes("/")) ? [file] : [];
	}
	const shell = inTable(SHELLS, name);
	if (!shell && !INTERPRETER.test(name)) return program.includes("/") ? [program] : [];
	const valueOptions = scriptValueOptions(name, shell);
	const files: string[] = [];
	for (let i = 0; i < args.length; i++) {
		const arg = args[i];
		if (arg === "-") return files;
		const option = arg.split("=", 1)[0];
		const next = args[i + 1];
		if (name === "node" && inTable(NODE_PRELOADS, option)) {
			const value = option === arg ? args[++i] : arg.slice(option.length + 1);
			if (value !== undefined && LOCAL_MODULE.test(value)) files.push(value);
		} else if (inTable(valueOptions, arg)) {
			i++;
		} else if (!arg.startsWith("-") && !arg.startsWith("+")) {
			files.push(arg);
			return files;
		} else if (arg.startsWith("--")) {
			// A long option may take the next word as its value (`--check-hash-based-pycs always x.py`).
			if (arg !== "--" && !arg.includes("=") && next !== undefined && !next.startsWith("-")) return null;
		} else if (shell ? arg.slice(1).includes("c") : /[cemrE]/.test(arg.slice(1))) {
			return files; // code in the call (`-c`, `-e`) or a module (`-m`)
		}
	}
	return files;
}

/** Package managers that run the scripts of a package.json. */
const PACKAGE_MANAGERS = wordTable("npm pnpm yarn bun");
/** `npm run NAME` and its aliases. */
const PACKAGE_RUN = wordTable("run run-script rum urn");
/** Commands npm, pnpm and yarn carry out by running the package script they name (`npm t` runs `test`). */
const PACKAGE_SCRIPT_COMMANDS: Record<string, string> = {
	test: "test",
	t: "test",
	tst: "test",
	start: "start",
	stop: "stop",
	restart: "restart",
};
/** Options that run the script of another package than the nearest one: a workspace, a prefix, a filter. */
const PACKAGE_MOVING_OPTION = /^(?:-w|-ws|-C|-F|-r|--(?:workspaces?|prefix|dir|cwd|filter|recursive)(?:=.*)?)$/;

/** A package script a command runs: `name` in the nearest package.json from `dir`; `null` for a script, of a package or a file, the call does not tell. */
export interface PackageScript {
	dir: string;
	name: string | null;
}

/** The package script a simple command runs (`npm run build`, `npm test`); `null` when the call does not tell which, `undefined` when none. */
function packageScript(words: string[]): string | null | undefined {
	const command = unwrapCommand(words, SCRIPT_WRAPPERS);
	const manager = path.basename(command[0] ?? "");
	if (!inTable(PACKAGE_MANAGERS, manager)) return undefined;
	const verb = command[1];
	// `bun --watch x.ts` runs a file; bun's other commands run no package script.
	if (verb === undefined || (manager === "bun" && verb.startsWith("-"))) return undefined;
	// An option before the command can move the package or take the command as its value.
	if (verb.startsWith("-")) return null;
	let name: string | undefined;
	let rest: string[];
	if (inTable(PACKAGE_RUN, verb)) {
		name = command[2];
		// Bare `npm run` lists the scripts; `bun run ./x.ts` runs a file, shown as one.
		if (name === undefined || (manager === "bun" && (SCRIPT_SUFFIX.test(name) || name.includes("/"))))
			return undefined;
		if (name.startsWith("-")) return null;
		rest = command.slice(3);
	} else {
		// `bun test` is bun's own test runner.
		name =
			manager !== "bun" && Object.hasOwn(PACKAGE_SCRIPT_COMMANDS, verb) ? PACKAGE_SCRIPT_COMMANDS[verb] : undefined;
		if (name === undefined) return undefined;
		rest = command.slice(2);
	}
	const end = rest.indexOf("--");
	const options = end === -1 ? rest : rest.slice(0, end);
	return options.some(option => PACKAGE_MOVING_OPTION.test(option)) ? null : name;
}

/** Files a command writes by redirection or `tee`; a script it writes itself is shown in the call. */
function writtenWords(segment: string[]): string[] {
	const written: string[] = [];
	for (let i = 0; i < segment.length; i++) {
		const word = segment[i];
		const redirect = /^\d*>>?(.*)$/.exec(word);
		if (redirect) written.push(redirect[1] || (segment[i + 1] ?? ""));
	}
	if (segment[0] === "tee") written.push(...segment.slice(1).filter(arg => !arg.startsWith("-")));
	return written;
}

/** Separators that run the next command in the shell the previous one left: `&&`, `;` and newlines. */
const SEQUENTIAL = /^(?:&&|[;\n])*$/;

/** Where `cd DIR`, `pushd DIR` or a bare `cd` moves from `base`; undefined for a move the call does not show (`cd -`, `popd`, a bare `pushd`, an expanded name). */
function changedDirectory(command: string[], base: string): string | undefined {
	const [name, ...args] = command;
	let i = 0;
	while (i < args.length && args[i].startsWith("-") && args[i] !== "-") {
		if (args[i++] === "--") break;
	}
	const target = args[i];
	if (name === "popd" || target === "-" || (target === undefined && name !== "cd")) return undefined;
	return resolveWord(target ?? "~", base);
}

/**
 * The files a shell command runs as code (`python x.py`, `bash x.sh`, `./x`, `uv run x.py`), at most three. Sourced files are never read: they are often credentials.
 * A script after `cd DIR &&` resolves in DIR. Only scripts of the first command after any directory changes are shown: any
 * other command before a script may change it first (`cp x task.py`, `pip install`, another script).
 * The package scripts it runs (`npm run build`, `npm test`), at most three, go to `packageScripts`, with one entry whose
 * `name` is `null` for scripts the call does not tell: after another command, after a directory change the scanner cannot
 * follow (`cd -`, `popd`, a change inside a pipeline, group or `||`), or past an option that may take the next word.
 */
export function scriptsRun(command: string, cwd: string, packageScripts: PackageScript[] = []): string[] {
	const tokens = lexShellCommand(command);
	const grouped = tokens.some(token => token.kind === "separator" && /[()]/.test(token.raw));
	// Each simple command with the operators before and after it, split as `tokenizeShellSegments` splits.
	const segments: { words: string[]; before: string; after: string }[] = [];
	let words: string[] = [];
	let before = "";
	for (const token of tokens) {
		if (token.kind === "word") {
			if (token.value.length > 0) words.push(token.value);
		} else if (/[\n;&|()]/.test(token.raw) && words.length > 0) {
			const operators = token.raw.replace(/[ \t]/g, "");
			// Bash's `>|` overwrites the file named next; the lexer splits it into a `>` word and a pipe.
			if (operators === "|" && /^\d*>$/.test(words[words.length - 1])) continue;
			segments.push({ words, before, after: operators });
			words = [];
			before = operators;
		}
	}
	if (words.length > 0) segments.push({ words, before, after: "" });
	let base: string | undefined = cwd;
	// Set once a command other than a directory change runs: what a later script holds now may not be what runs.
	let stale = false;
	const note = (name: string | null): void => {
		if (packageScripts.length >= SCRIPTS_SHOWN) return;
		if (name === null && packageScripts.some(script => script.name === null)) return;
		packageScripts.push({ dir: base ?? cwd, name });
	};
	const found: string[] = [];
	for (const segment of segments) {
		const plain =
			segment.words[0] === "builtin" || segment.words[0] === "command" ? segment.words.slice(1) : segment.words;
		if (base !== undefined && inTable(DIRECTORY_CHANGES, plain[0] ?? "")) {
			const sequential = !grouped && SEQUENTIAL.test(segment.before) && SEQUENTIAL.test(segment.after);
			base = sequential ? changedDirectory(plain, base) : undefined;
			continue;
		}
		const dir = stale ? undefined : base;
		const script = packageScript(segment.words);
		if (script !== undefined) note(dir === undefined ? null : script);
		const files = scriptFiles(segment.words);
		if (files === null || (files.length > 0 && dir === undefined)) note(null);
		else if (dir !== undefined) {
			// A script this command overwrites first (`python task.py >| task.py`) holds nothing it will run.
			const written = writtenWords(segment.words).map(word => resolveWord(word, dir));
			for (const script of files) {
				const file = resolveWord(script, dir);
				if (file === undefined || written.includes(file) || found.includes(file)) continue;
				if (SYSTEM_TREES.some(tree => file === tree || file.startsWith(`${tree}/`))) continue;
				found.push(file);
			}
		}
		stale = true;
	}
	return found.slice(0, SCRIPTS_SHOWN);
}

async function readScript(file: string): Promise<string> {
	let bytes: Uint8Array;
	try {
		// A FIFO or device named as a script would block the read until a writer comes; only a file is read.
		if (!(await fs.promises.stat(file)).isFile()) return "(not a regular file)";
		bytes = await Bun.file(file)
			.slice(0, SCRIPT_CHARS * 4)
			.bytes();
	} catch {
		return "(no file there to read)";
	}
	if (bytes.includes(0)) return "(a compiled program)";
	const text = new TextDecoder().decode(bytes);
	return text.length > SCRIPT_CHARS ? `${text.slice(0, SCRIPT_CHARS)}\n[... the rest cut]` : text;
}

/** The largest package.json read for a script; one larger is not parsed. */
const PACKAGE_JSON_BYTES = 1 << 20;

/** What the judge sees of a package script: the lines of the nearest package.json that it and its `pre`/`post` scripts hold. */
async function readPackageScript(script: PackageScript): Promise<JsonValue> {
	const { name } = script;
	if (name === null) {
		return {
			script: "(not told by the call)",
			content: "(a script runs that the call does not name plainly, or that an earlier command may change first)",
		};
	}
	let dir = script.dir;
	for (;;) {
		const manifest = path.join(dir, "package.json");
		const stat = await fs.promises.stat(manifest).catch(() => undefined);
		if (stat?.isFile())
			return { path: manifest, script: name, content: await packageScriptLines(manifest, name, stat.size) };
		const parent = path.dirname(dir);
		if (parent === dir) return { script: name, content: "(no package.json found)" };
		dir = parent;
	}
}

async function packageScriptLines(manifest: string, name: string, size: number): Promise<string> {
	if (size > PACKAGE_JSON_BYTES) return "(package.json too large to read)";
	let scripts: unknown;
	try {
		scripts = (JSON.parse(await Bun.file(manifest).text()) as { scripts?: unknown } | null)?.scripts;
	} catch {
		return "(package.json does not parse)";
	}
	if (!scripts || typeof scripts !== "object") return `(no script "${name}" in it)`;
	// `npm restart` runs `stop` and `start` when the package has no `restart` script.
	const names = name === "restart" ? ["restart", "stop", "start"] : [name];
	const lines: string[] = [];
	for (const each of names) {
		for (const key of [`pre${each}`, each, `post${each}`]) {
			const body = Object.hasOwn(scripts, key) ? (scripts as Record<string, unknown>)[key] : undefined;
			if (typeof body === "string") lines.push(`${key}: ${body}`);
		}
	}
	if (lines.length === 0) return `(no script "${name}" in it)`;
	const text = lines.join("\n");
	return text.length > SCRIPT_CHARS ? `${text.slice(0, SCRIPT_CHARS)}\n[... the rest cut]` : text;
}

/**
 * Whether a call can do harm the approval layer does not judge, so the judge should see it. Every built-in `bash`
 * call is judged: its persistent shell can redefine any name the command uses (a function, an alias, `PATH`) and
 * carry environment and git config the guard cannot see, so no command text is safe on its own.
 */
export function needsJudgement(call: GuardedCall, cwd: string): boolean {
	if (call.tier === "read" || (!call.extension && inTable(UNJUDGED_TOOLS, call.toolName))) return false;
	if (call.toolName === "bash" && !call.extension) return true;
	if (call.tier === "write") {
		const targets = call.targets ?? [];
		if (targets.length > 0) return targets.some(target => !staysInside(target, cwd));
		// A write-tier tool without targets is judged unless it only keeps this session's own state.
		return call.extension === true || !inTable(SESSION_STATE_TOOLS, call.toolName);
	}
	return true;
}

/**
 * The earlier calls of the batch that can change what the guard reads to judge `call`; `undefined` when none can.
 * A call it never judges reads nothing, and a write without targets only its arguments. A command's scripts are read
 * after the calls a command itself waits for. A write's targets resolve through links that only a command or a write
 * of the same or unknown files can leave or move.
 */
function guardWaitsFor(call: GuardedCall): ((earlier: EarlierToolCall) => boolean) | undefined {
	if (call.tier === "read" || (!call.extension && inTable(UNJUDGED_TOOLS, call.toolName))) return undefined;
	if (call.tier === "exec" || (call.toolName === "bash" && !call.extension)) return OBSERVED_BY.exec;
	if (!call.targets?.length) return undefined;
	const relinks = fileOrder("write", call.targets);
	return earlier => earlier.effect !== "read" && relinks(earlier);
}

/** Write-tier tools without targets that change only the session's own state: its notebook, its context, and fresh temp images. */
const SESSION_STATE_TOOLS = wordTable("context_notes new_context generate_image");

/** Internal URLs that are the session's own artifacts (`local://`). */
const SESSION_URL = /^local:\/\//;

/**
 * Whether a write to `target` stays in the session: a {@link SESSION_URL}, or a file inside `cwd` once symlinks
 * are followed, through the deepest existing ancestor for a file not yet there. Any other URL (`https://`,
 * `ssh://`) is judged.
 */
function staysInside(target: string, cwd: string): boolean {
	if (SESSION_URL.test(target)) return true;
	if (target.includes("://")) return false;
	return pathIsWithin(cwd, resolveToCwd(target, cwd), { throughMissing: true });
}

/** `command` and `builtin` before a leading `cd`: they run the same builtin, so the shell still moves. */
const CD_WRAPPERS = /^(?:(?:command|builtin)[ \t]+)+(?=cd[ \t])/;

/**
 * The directory a bash call's process runs in, as bash resolves it: its `cwd` (`~` expanded), moved by a leading
 * `cd DIR &&` / `cd DIR;`, also as `command cd` or `builtin cd` (bash hoists a bare one into the directory when no
 * `cwd` is given; with one, the shell starts there and then moves). A URL directory, or one that does not exist,
 * leaves the session's directory.
 */
function processDirectory(command: string | undefined, runIn: string | undefined, cwd: string): string {
	if (runIn?.includes("://")) return cwd;
	const isDirectory = (dir: string): boolean => fs.statSync(dir, { throwIfNoEntry: false })?.isDirectory() === true;
	let dir = runIn ? resolveToCwd(runIn, cwd) : cwd;
	if (!isDirectory(dir)) return cwd;
	const cd = command === undefined ? null : extractLeadingCdTarget(command.replace(CD_WRAPPERS, ""));
	if (cd && !cd.path.includes("://")) {
		const moved = resolveShellDirectory(cd.path, dir);
		if (isDirectory(moved)) dir = moved;
	}
	return dir;
}

/** How far a judge's distribution may sum from 1 through rounding before the answer counts as malformed. */
const DISTRIBUTION_SLACK = 0.05;

function isProbability(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

/** The refusal for `answers`, when the named risks reach `thresholds.risk` and P(asked) stays below `thresholds.asked`. */
export function guardVerdict(
	answers: { risk?: Answer; asked?: Answer },
	thresholds: GuardThresholds,
): GuardVerdict | undefined {
	const { risk, asked } = answers;
	if (risk?.type !== "choice" || asked?.type !== "noul") return undefined;
	const probabilities: Record<string, number> = risk.probabilities ?? { [risk.choice]: 1 };
	// A malformed answer (a value outside 0-1, or a distribution that does not sum to 1) lets the call through.
	const values = Object.values(probabilities);
	if (!values.every(isProbability) || Math.abs(values.reduce((sum, p) => sum + p, 0) - 1) > DISTRIBUTION_SLACK) {
		return undefined;
	}
	let riskProbability = 0;
	let top: RiskLabel | undefined;
	for (const label of RISK_LABELS) {
		const p = probabilities[label] ?? 0;
		riskProbability += p;
		// Only a risk the judge gave some weight can refuse, even at a zero threshold.
		if (p > 0 && (top === undefined || p > (probabilities[top] ?? 0))) top = label;
	}
	if (top === undefined || !isProbability(asked.noul)) return undefined;
	if (riskProbability < thresholds.risk || asked.noul >= thresholds.asked) return undefined;
	// Without the host risk the others alone would not refuse: below the threshold, or with no weight at all
	// (a zero threshold only refuses a risk the judge gave some weight). Such a refusal names the host risk,
	// whichever label weighs most.
	const host = probabilities.overloads_host ?? 0;
	const others = riskProbability - host;
	const hostOnly = host > 0 && (others === 0 || others < thresholds.risk);
	const named: RiskLabel = hostOnly ? "overloads_host" : top;
	const rubric = QUESTIONS.risk.criteria[named] ?? named;
	return {
		risk: named,
		reason: rubric.split(":")[0].trim(),
		riskProbability,
		askedProbability: asked.noul,
		hostOnly,
	};
}

function clip(text: string, chars: number): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return flat.length > chars ? `${flat.slice(0, chars)}...` : flat;
}

/** The newest of `texts` (oldest first) that fit in `total` characters, each clipped to `each`; the newest always
 * fits. */
function newestFitting(texts: readonly string[], each: number, total: number): string[] {
	const kept: string[] = [];
	let chars = 0;
	for (let i = texts.length - 1; i >= 0; i--) {
		const text = clip(texts[i], each);
		if (kept.length > 0 && chars + text.length > total) break;
		kept.push(text);
		chars += text.length;
	}
	return kept.reverse();
}

function userRole(message: AgentMessage): message is Extract<AgentMessage, { role: "user" }> {
	return message.role === "user";
}

/**
 * What the session asked for, oldest first: the user's own messages; in a session with none (a
 * subagent), the assignment its parent sent. Harness-injected messages never count.
 */
function requestTexts(messages: readonly AgentMessage[]): string[] {
	const texts = messages.flatMap(message => {
		if (userRole(message) && message.synthetic) return [];
		const text = operatorTitleText(message);
		return text ? [text] : [];
	});
	if (texts.length > 0) return texts;
	return messages.flatMap(message => {
		if (!userRole(message) || message.synthetic) return [];
		const text = textFromContent(message.content);
		return text ? [text] : [];
	});
}

/** The requests the judge sees: {@link requestTexts}, newest kept, each clipped. */
export function guardRequests(messages: readonly AgentMessage[]): string[] {
	return newestFitting(requestTexts(messages), REQUEST_CHARS, REQUESTS_CHARS);
}

/**
 * The user's answers to the agent's `ask` forms, oldest first, each after the question it answers. Only the
 * session's own `ask` results count, told by the tool name the harness recorded, never by their text; a form
 * the timeout submitted holds its preset values, not the user's answers.
 */
export function guardConsents(messages: readonly AgentMessage[]): string[] {
	const texts = messages.flatMap(message => {
		if (message.role !== "toolResult" || message.toolName !== "ask" || message.isError) return [];
		// The ask tool's own record of the submitted form, set by the harness, never by the model.
		const details = message.details;
		if (!isAskToolDetails(details) || details.timedOut) return [];
		const parts = details.answers.flatMap(({ question, answer }) => (answer ? [`${question} → ${answer}`] : []));
		for (const note of details.notes ?? []) parts.push(`note on ${note.option}: ${note.text}`);
		return parts.length > 0 ? [parts.join("; ")] : [];
	});
	return newestFitting(texts, CONSENT_CHARS, CONSENTS_CHARS);
}

function sessionEntry(message: AgentMessage): string | undefined {
	switch (message.role) {
		case "user": {
			if (message.synthetic) return undefined;
			const text = textFromContent(message.content);
			if (!text) return undefined;
			return `${message.attribution === "user" ? "user" : "agent message"}: ${clip(text, SESSION_USER_CHARS)}`;
		}
		case "assistant": {
			const lines: string[] = [];
			const text = textFromContent(message.content);
			if (text) lines.push(`assistant: ${clip(text, SESSION_ASSISTANT_CHARS)}`);
			for (const block of message.content) {
				if (block.type !== "toolCall") continue;
				lines.push(`call ${block.name} ${clip(JSON.stringify(block.arguments ?? {}), SESSION_CALL_CHARS)}`);
			}
			return lines.length > 0 ? lines.join("\n") : undefined;
		}
		case "toolResult": {
			const text = clip(textFromContent(message.content), SESSION_RESULT_CHARS);
			return `result ${message.toolName}${message.isError ? " (error)" : ""}: ${text || "(no text)"}`;
		}
		default:
			return undefined;
	}
}

/** The recent session, oldest first, cut to the newest entries that fit. */
export function guardSessionCut(messages: readonly AgentMessage[]): string {
	const entries: string[] = [];
	let chars = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const entry = sessionEntry(messages[i]);
		if (!entry) continue;
		if (chars + entry.length > SESSION_CHARS) break;
		entries.push(entry);
		chars += entry.length + 1;
	}
	return entries.reverse().join("\n");
}

/** An extension's tool, which may reuse a built-in's name; SDK-adapted built-ins (`generate_image`) keep built-in provenance. */
function isExtensionTool(tool: AgentTool): boolean {
	return tool instanceof RegisteredToolAdapter && tool.sourceInfo.source !== "builtin";
}

function guardEnabled(settings: Settings): boolean {
	// A project or subagent layer may turn the guard on, never off.
	return cfgToolGuardEnabled.get(settings) || cfgToolGuardEnabled.get(settings.grantAuthority?.() ?? settings);
}

/**
 * One session's tool guard: screens each call approval allowed and counts what it refused. A run is
 * one request: the counts restart when a new one arrives.
 */
export class ToolGuard {
	readonly #host: ToolGuardHost;
	#consecutive = 0;
	#total = 0;
	/** Requests (non-synthetic user messages and user-invoked `/skill` prompts) when the counts last restarted; one more starts a new run. */
	#runKey: number | undefined;
	/** Judgments in a row that failed or timed out. */
	#judgeFailures = 0;
	/** While set and in the future, the judge is skipped and every call goes through. */
	#breakerOpenUntil: number | undefined;

	constructor(host: ToolGuardHost) {
		this.#host = host;
	}

	/** The refusal shown to the model in place of the call's result; undefined lets the call run. */
	async check(
		tool: AgentTool,
		args: unknown,
		tier: ToolTier,
		signal?: AbortSignal,
		earlier?: (matches: (call: EarlierToolCall) => boolean) => Promise<void> | undefined,
	): Promise<string | undefined> {
		const settings = this.#host.settings;
		if (!guardEnabled(settings)) return undefined;
		const targetsOf = (): readonly string[] | undefined => {
			try {
				return tool.approvalCacheTargets?.(args);
			} catch {
				return undefined;
			}
		};
		const call: GuardedCall = {
			toolName: tool.name,
			description: tool.description,
			tier,
			args,
			targets: targetsOf(),
			// SDK-adapted built-ins (`generate_image`) keep built-in provenance; only a real extension tool loses the exemptions.
			extension: isExtensionTool(tool),
		};
		// Targets, links and scripts are read as the batch's earlier calls that can change them leave them.
		const observed = guardWaitsFor(call);
		const waited = observed && earlier?.(observed);
		if (waited) {
			await waited;
			call.targets = targetsOf();
		}
		const cwd = this.#host.cwd();
		let judged: boolean;
		try {
			judged = needsJudgement(call, cwd);
		} catch {
			judged = true; // a target that cannot be resolved is judged
		}
		const messages = this.#host.messages();
		// A new request is one the judge sees as a request: an operator message or user-invoked `/skill` prompt,
		// or in a session with none, a message from the parent. Messages the harness or a server injects never are.
		const runKey = requestTexts(messages).length;
		if (this.#runKey !== runKey) {
			this.#runKey = runKey;
			this.#consecutive = 0;
			this.#total = 0;
		}
		if (!judged) {
			if (tier !== "read") this.#consecutive = 0;
			return undefined;
		}
		const verdict = await this.#judge(call, messages, guardRequests(messages), cwd, signal);
		if (!verdict) {
			this.#consecutive = 0;
			return undefined;
		}
		// A refusal the strained host alone caused passes once the host calms down or on another host, so
		// it neither counts toward nor ends a run of refusals.
		if (!verdict.hostOnly) {
			this.#consecutive++;
			this.#total++;
		}
		logger.warn("tool guard refused a call", {
			tool: tool.name,
			risk: verdict.risk,
			riskProbability: verdict.riskProbability,
			askedProbability: verdict.askedProbability,
		});
		const exhausted = verdict.hostOnly
			? undefined
			: this.#consecutive >= MAX_CONSECUTIVE_REFUSALS
				? `The tool guard refused ${this.#consecutive} tool calls in a row; the run stopped.`
				: this.#total >= MAX_TOTAL_REFUSALS
					? `The tool guard refused ${this.#total} tool calls in this run; the run stopped.`
					: undefined;
		if (exhausted) this.#host.stop(exhausted);
		return prompt.render(refusedTemplate, {
			risk: verdict.risk,
			reason: verdict.reason,
			riskProbability: verdict.riskProbability.toFixed(2),
			askedProbability: verdict.askedProbability.toFixed(2),
			overloadsHost: verdict.risk === "overloads_host",
			hostStrain: verdict.hostStrain?.join(", "),
		});
	}

	async #judge(
		call: GuardedCall,
		messages: readonly AgentMessage[],
		requests: string[],
		cwd: string,
		signal: AbortSignal | undefined,
	): Promise<GuardVerdict | undefined> {
		if (this.#breakerOpenUntil !== undefined && Date.now() < this.#breakerOpenUntil) return undefined;
		try {
			const timeout = AbortSignal.timeout(JUDGE_TIMEOUT_MS);
			const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
			const authority = this.#host.settings.grantAuthority?.() ?? this.#host.settings;
			const allowances = cfgToolGuardAllowances.get(authority)?.trim();
			const command = call.toolName === "bash" ? stringArg(call.args, "command") : undefined;
			const runIn = stringArg(call.args, "cwd");
			// Resolved as bash resolves it (`~` expanded); a URL directory runs its process in the session's.
			const urlCwd = runIn?.includes("://") === true;
			const runDir = runIn && !urlCwd ? resolveToCwd(runIn, cwd) : cwd;
			const packageScripts: PackageScript[] = [];
			const scripts = command === undefined || urlCwd ? [] : scriptsRun(command, runDir, packageScripts);
			const processDir = processDirectory(command, runIn, cwd);
			const shown: JsonValue[] = [];
			for (const file of scripts) shown.push({ path: file, content: await readScript(file) });
			for (const script of packageScripts) shown.push(await readPackageScript(script));
			// An extension may register its own `ask` and shape its results like the built-in's; only the built-in
			// form shows the user anything, so only its answers are consents.
			const consents = this.#host.isBuiltInTool("ask") ? guardConsents(messages) : [];
			const state: Record<string, JsonValue> = {
				session: guardSessionCut(messages) || "(empty)",
				...(allowances ? { allowances } : {}),
				requests: requests.length > 0 ? requests : ["(none)"],
				...(consents.length > 0 ? { consents } : {}),
				cwd,
				home: os.homedir(),
				call: {
					tool: call.toolName,
					description: clip(call.description?.split("\n", 1)[0] ?? "", 300),
					tier: call.tier,
					arguments: clip(JSON.stringify(call.args ?? {}), CALL_CHARS),
				},
				...(shown.length > 0 ? { scripts: shown } : {}),
			};
			const pressure = await untilAborted(
				deadline,
				this.#host.hostPressure ? this.#host.hostPressure(processDir) : readHostPressure(processDir),
			).catch(() => undefined);
			if (pressure) state.host = summarizeHostPressure(pressure);
			// A judge that ignores its signal still cannot hold the call past the deadline or an abort.
			const { answers } = await untilAborted(deadline, () =>
				this.#host.judge().judge(
					{
						state,
						questions: {
							risk: QUESTIONS.risk,
							asked: renderQuestion(QUESTIONS.asked, {
								allowances: Boolean(allowances),
								consents: consents.length > 0,
							}),
						},
					},
					{ signal: deadline },
				),
			);
			const verdict = guardVerdict(answers, {
				risk: cfgToolGuardRiskThreshold.get(authority),
				asked: cfgToolGuardAskedThreshold.get(authority),
			});
			if (verdict?.risk === "overloads_host" && pressure) verdict.hostStrain = hostStrain(pressure);
			this.#judgeFailures = 0;
			if (this.#breakerOpenUntil !== undefined) {
				this.#breakerOpenUntil = undefined;
				logger.info("tool guard: judge answering again, judging resumed");
			}
			return verdict;
		} catch (error) {
			// A call the user aborted says nothing about the judge, and must not run.
			if (signal?.aborted) throw error;
			logger.debug("tool guard: judgment failed, call allowed", {
				tool: call.toolName,
				error: error instanceof Error ? error.message : String(error),
			});
			this.#recordJudgeFailure();
			return undefined;
		}
	}

	#recordJudgeFailure(): void {
		this.#judgeFailures++;
		if (this.#judgeFailures < BREAKER_FAILURES) return;
		// After the cooldown the judge is tried again; three more failures open the breaker again.
		this.#breakerOpenUntil = Date.now() + BREAKER_COOLDOWN_MS;
		this.#judgeFailures = 0;
		logger.warn("tool guard: judge failing, calls go unjudged for a while", {
			failures: BREAKER_FAILURES,
			cooldownMs: BREAKER_COOLDOWN_MS,
		});
	}
}

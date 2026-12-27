/**
 * The `bash` a `/btw` or aside turn gets inside Tern: one allowlisted `tern` command per call, spawned
 * directly. No shell reads the text, so operators, substitutions and variables are plain words.
 *
 * It answers to `bash` because a side request sends main's tool catalog unchanged to keep its prompt cache; a
 * tool of its own would have no declaration there. Commands only look, or add a block, tab or session with
 * the user's default shell: whatever runs a program, types into, moves or closes a block is absent.
 *
 * This is no precedent for matching shell text: the words parsed here are the argv spawned, and a command or
 * flag Tern adds later stays refused until it is listed.
 */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { $env, ptree } from "@oh-my-pi/pi-utils";
import type { Settings } from "../config/settings";
import { parseCommandArgs } from "../utils/command-args";
import { approvalDirectoryKey } from "./approval-cache";
import { approvalTargetKey } from "./approval-targets";
import { resolveTernPane } from "./browser/tern/kind";
import { guardedCwdOf } from "./settings";
import { truncateHead, truncateTail } from "./streaming-output";
import { ToolError } from "./tool-errors";

const TERN_TIMEOUT_MS = 15_000;

interface TernCommand {
	words: readonly string[];
	usage: string;
	/** Fewest and most positional words after `words`. */
	positionals: readonly [min: number, max: number];
	/** Accepted flags; `true` takes the next word as its value. */
	flags: Readonly<Record<string, boolean>>;
	/** Adds a block, tab or session: runs only with the `btw.ternActions` setting on. */
	adds?: true;
}

/** Longer `words` first where one command prefixes another. */
const TERN_COMMANDS: readonly TernCommand[] = [
	{ words: ["ls"], usage: "tern ls [--json]", positionals: [0, 0], flags: { "--json": false } },
	{
		words: ["capture"],
		usage: "tern capture BLOCK [--scrollback] [--surfaces]",
		positionals: [1, 1],
		flags: { "--scrollback": false, "--surfaces": false },
	},
	{
		words: ["docs", "search"],
		usage: "tern docs search WORD...",
		positionals: [1, Number.POSITIVE_INFINITY],
		flags: {},
	},
	{ words: ["docs"], usage: "tern docs [PAGE]", positionals: [0, 1], flags: {} },
	{
		words: ["split"],
		usage: "tern split BLOCK right|down [--cwd DIR]",
		positionals: [2, 2],
		flags: { "--cwd": true },
		adds: true,
	},
	{
		words: ["new", "tab"],
		usage: "tern new tab [SESSION] [--cwd DIR]",
		positionals: [0, 1],
		flags: { "--cwd": true },
		adds: true,
	},
	{
		words: ["new", "session"],
		usage: "tern new session NAME [--cwd DIR]",
		positionals: [1, 1],
		flags: { "--cwd": true },
		adds: true,
	},
	{
		words: ["open"],
		usage: "tern open [--split right|down | --tab | --preview] PATH[:LINE[:COL]]...",
		positionals: [1, Number.POSITIVE_INFINITY],
		flags: { "--split": true, "--tab": false, "--preview": false },
		adds: true,
	},
];

/** Usages of the commands a side turn may run: those that look, and with `actions` those that add blocks. */
export function sideTernUsages(actions: boolean): string[] {
	return TERN_COMMANDS.filter(command => actions || !command.adds).map(command => command.usage);
}

/** The arguments after `tern` of an allowed command; throws for anything the allowlist does not spell out. */
export function parseSideTernCommand(text: string, actions: boolean): string[] {
	const refuse = (reason: string): never => {
		throw new ToolError(`${reason} A side turn runs only:\n${sideTernUsages(actions).join("\n")}`);
	};
	// Not `strict`: its shell escapes would eat the backslashes of a Windows path.
	const [program, ...args] = parseCommandArgs(text.trim());
	if (program !== "tern") return refuse("Not a tern command.");
	const command = TERN_COMMANDS.find(({ words }) => words.every((word, index) => args[index] === word));
	if (!command) return refuse(`"tern ${args[0] ?? ""}" is not available.`);
	if (command.adds && !actions)
		return refuse("Opening blocks from a side turn is off (`btw.ternActions` in /settings).");
	let positionals = 0;
	for (let index = command.words.length; index < args.length; index++) {
		const arg = args[index]!;
		if (!arg.startsWith("-")) {
			// `sideTernApprovalTargets` could not key a URL to the folder it names.
			if (command.words[0] === "open" && /^[a-z][a-z0-9+.-]+:\//i.test(arg))
				return refuse("Open takes file paths, not URLs.");
			positionals++;
			continue;
		}
		// Also what stops `-- COMMAND`, which would launch a program in the new block.
		if (!Object.hasOwn(command.flags, arg)) refuse(`"${arg}" is not allowed.`);
		if (!command.flags[arg]) continue;
		const value = args[++index];
		if (!value || value.startsWith("-")) refuse(`"${arg}" needs a value.`);
	}
	const [min, max] = command.positionals;
	if (positionals < min || positionals > max) refuse(`Wrong number of arguments for "${command.usage}".`);
	return args;
}

/**
 * Files and folders an allowed command names, as `read` keys them, so restricted folders and cached approvals
 * cover them: `capture` can read what `open` put on screen.
 */
export function sideTernApprovalTargets(text: string, cwd: string, guardedCwd?: string): string[] {
	let args: string[];
	try {
		args = parseSideTernCommand(text, true);
	} catch {
		// Refused again, with its reason, when the call runs.
		return [];
	}
	const targets: (string | undefined)[] = [];
	const opens = args[0] === "open";
	for (let index = 1; index < args.length; index++) {
		const arg = args[index]!;
		if (arg === "--cwd") {
			const key = approvalTargetKey(cwd, args[++index]!, guardedCwd);
			targets.push(key && approvalDirectoryKey(key, guardedCwd));
		} else if (arg === "--split") index++;
		else if (opens && !arg.startsWith("-"))
			targets.push(approvalTargetKey(cwd, arg.replace(/(:\d+){1,2}$/, ""), guardedCwd));
	}
	return targets.filter(target => target !== undefined);
}

const sideTernSchema = type({ command: "string" });

/** The Tern program side turns run, or undefined outside a Tern pane. */
export function sideTernExe(): string | undefined {
	return resolveTernPane() ? $env.TERN_EXE?.trim() || undefined : undefined;
}

/** The side turn's Tern tool, or undefined outside a Tern pane; `actions` allows the commands that add blocks. */
export function createSideTernTool(
	getCwd: () => string,
	settings: Settings,
	actions: boolean,
): AgentTool<typeof sideTernSchema> | undefined {
	const exe = sideTernExe();
	if (!exe) return undefined;
	return {
		name: "bash",
		label: "Tern",
		description: "Run one allowlisted tern command",
		parameters: sideTernSchema,
		// Looking is read-only, and `btw.ternActions` is the grant for adding blocks: nothing here runs a given
		// program or changes what exists. A user's `tools.approval.bash` policy still applies.
		approval: "read",
		approvalCacheTargets: args =>
			args && typeof args === "object" && "command" in args
				? sideTernApprovalTargets(String(args.command), getCwd(), guardedCwdOf(settings, getCwd()))
				: undefined,
		async execute(_id, { command }, signal) {
			const args = parseSideTernCommand(command, actions);
			const result = await ptree.exec([exe, ...args], {
				cwd: getCwd(),
				signal,
				timeout: TERN_TIMEOUT_MS,
				allowNonZero: true,
			});
			const output = [result.stdout, result.stderr]
				.map(part => part.trim())
				.filter(Boolean)
				.join("\n");
			if (!result.ok) throw new ToolError(output || `tern exited with status ${result.exitCode}`);
			// A block's newest lines are its last; listings and manual pages read from the top.
			const { content } = args[0] === "capture" ? truncateTail(output) : truncateHead(output);
			return { content: [{ type: "text", text: content || "(no output)" }] };
		},
	};
}

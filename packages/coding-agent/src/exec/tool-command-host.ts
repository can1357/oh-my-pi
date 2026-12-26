import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { toolWireSchema } from "@oh-my-pi/pi-ai";
import type { ShellCommandRequest, ShellCommandResult } from "@oh-my-pi/pi-natives";
import { isRecord, ptree } from "@oh-my-pi/pi-utils";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { InternalUrlRouter } from "../internal-urls";
import type { Tool, ToolSession } from "../tools";
import { mcpCommandTools, resolveMCPCommand } from "../tools/mcp-commands";
import { specialToolCommands } from "../tools/resolve";
import {
	dispatchToolCommand,
	mcpCommandMemberSummary,
	mountedMCPCommands,
	resolveMountedToolCommand,
	type ToolCommandDispatch,
	type ToolCommandState,
} from "../tools/tool-commands";
import { throwIfAborted } from "../tools/tool-errors";
import { encodeTerminalImage } from "../utils/terminal-graphics";
import { requestsToolHelp, runToolCli, type ToolCliHost } from "./tool-cli";

/** Argument names whose values are filesystem paths (`path`, `paths`, `file_path`, `filePath`, `cwd`, …). */
const PATH_ARGUMENT = /(?:^|_)(?:paths?|files?|dirs?|directory|cwd)$|[a-z](?:Paths?|Files?|Dirs?|Directory|Cwd)$/;

/**
 * Whether a property schema can hold a path: a string, or an array of them. Schemas that don't say (no type,
 * `$ref`) may; a field typed only as a number, boolean, or object can't, whatever its name (`max_per_file`).
 */
function mayHoldPath(schema: unknown): boolean {
	if (!isRecord(schema)) return true;
	for (const key of ["anyOf", "oneOf"] as const) {
		const variants = schema[key];
		if (Array.isArray(variants) && !variants.some(mayHoldPath)) return false;
	}
	const allOf = schema.allOf;
	if (Array.isArray(allOf) && !allOf.every(mayHoldPath)) return false;
	const values = "const" in schema ? [schema.const] : Array.isArray(schema.enum) ? schema.enum : undefined;
	if (values && !values.some(value => typeof value === "string")) return false;
	const types = typeof schema.type === "string" ? [schema.type] : Array.isArray(schema.type) ? schema.type : undefined;
	if (!types) return true;
	return types.includes("string") || (types.includes("array") && mayHoldPath(schema.items));
}

/**
 * The first argument that may resolve against the session cwd, including omitted path parameters
 * whose defaults may use it. Only path-named fields whose schema can hold a string count. Explicitly
 * non-local paths and values with a scheme or host are exempt.
 */
function cwdRelativePathArgument(
	args: Record<string, unknown>,
	properties: Record<string, unknown> | undefined,
): string | undefined {
	const keys = properties ? new Set([...Object.keys(properties), ...Object.keys(args)]) : Object.keys(args);
	for (const key of keys) {
		if (!PATH_ARGUMENT.test(key)) continue;
		const property = properties?.[key];
		if (isRecord(property) && property["x-omp-path"] === false) continue;
		if (!mayHoldPath(property)) continue;
		const value = args[key];
		if (value === undefined) return `--${key} (omitted)`;
		for (const item of Array.isArray(value) ? value : [value]) {
			if (typeof item !== "string" || item === "" || path.isAbsolute(item) || item.startsWith("~")) continue;
			if (/^[^/\\]*:/.test(item) || InternalUrlRouter.instance().canHandle(item)) continue;
			return `--${key} ${item}`;
		}
	}
	return undefined;
}

/** Whether the shell's directory differs from the session's, aliases (symlinks, macOS `/tmp`) resolved. */
async function shellCwdDiffers(shellCwd: string, sessionCwd: string): Promise<boolean> {
	const router = InternalUrlRouter.instance();
	if (shellCwd === sessionCwd || router.canHandle(shellCwd) || router.canHandle(sessionCwd)) return false;
	const real = (dir: string) => fs.realpath(dir).catch(() => dir);
	const [shell, session] = await Promise.all([real(shellCwd), real(sessionCwd)]);
	return shell !== session;
}

/**
 * Forward the shell cwd into the parameter a tool marks `"x-omp-path": "cwd"` (it resolves its relative paths
 * against that parameter); otherwise identify a path that would use the wrong cwd. Opt-in, not inferred from a
 * parameter named `cwd`: a tool may take one and still resolve other paths against the session.
 * MCP servers resolve their own arguments independently of either local directory, so an MCP tool keeps that
 * explicit opt-in but skips the path-name check.
 */
async function applyShellCwd(
	args: Record<string, unknown>,
	tool: Tool,
	shellCwd: string,
	sessionCwd: string,
): Promise<string | undefined> {
	if (shellCwd === sessionCwd) return;
	const schema = toolWireSchema(tool);
	const properties = isRecord(schema.properties) ? schema.properties : undefined;
	const cwdKey =
		properties &&
		Object.keys(properties).find(key => {
			const property = properties[key];
			return isRecord(property) && property["x-omp-path"] === "cwd";
		});
	if (cwdKey !== undefined) {
		const value = args[cwdKey];
		if (value === undefined) {
			if (await shellCwdDiffers(shellCwd, sessionCwd)) args[cwdKey] = shellCwd;
			return;
		}
		if (typeof value === "string" && path.isAbsolute(value)) return;
	}
	if ("mcpServerName" in tool && typeof tool.mcpServerName === "string") return;
	const found = cwdRelativePathArgument(args, properties);
	if (found !== undefined && (await shellCwdDiffers(shellCwd, sessionCwd))) return found;
}

/** Whether the session runs tool commands: tool-command state exists and the `bash` tool is active. */
function commandTransportActive(session: ToolSession): boolean {
	return session.toolCommands !== undefined && session.isToolActive?.("bash") === true;
}

/**
 * Mounted tools outside every MCP command, the `mcp-<base>` MCP commands, and special commands
 * while `bash` is active in a session with tool-command state; `[]` otherwise.
 */
export function toolCommandNames(session: ToolSession): string[] {
	const state = session.toolCommands;
	if (!state || !commandTransportActive(session)) return [];
	const commands = mountedMCPCommands(state);
	const grouped = new Set(commands.flatMap(command => mcpCommandTools(command).map(tool => tool.name)));
	const names = new Set<string>();
	for (const name of state.mountedNames) if (!grouped.has(name)) names.add(name);
	for (const command of commands) names.add(command.name);
	for (const special of specialToolCommands(session)) names.add(special.name);
	return [...names];
}

/** Single-tool state that runs a special command through the shared validation and dispatch path. */
function specialCommandState(state: ToolCommandState, special: Tool): ToolCommandState {
	const decorate = state.decorateExecution;
	return {
		tools: new Map([[special.name, special]]),
		mountedNames: new Set([special.name]),
		builtInNames: state.builtInNames,
		isActive: () => false,
		...(decorate ? { decorateExecution: (tool: Tool) => decorate.call(state, tool) } : {}),
	};
}

function appendLine(output: string, text: string): string {
	if (!text) return output;
	return output + text + (text.endsWith("\n") ? "" : "\n");
}

/** Shell view of a tool result: text to stdout (stderr with exit 1 on error), images as terminal graphics on stdout. */
async function renderToolResult(result: AgentToolResult<unknown>): Promise<ShellCommandResult> {
	let text = "";
	let images = "";
	for (const block of result.content) {
		if (block.type === "text") text = appendLine(text, block.text);
		else if (block.type === "image") images = appendLine(images, await encodeTerminalImage(block));
		else if (block.type === "video" && block.preview)
			images = appendLine(images, await encodeTerminalImage(block.preview));
		else if (block.type === "audio") text = appendLine(text, `[audio: ${block.mimeType}]`);
		else if (block.type === "video") text = appendLine(text, `[video: ${block.videoId}]`);
	}
	if (result.isError) return { stdout: images, stderr: text, exitCode: 1 };
	return { stdout: text + images, stderr: "", exitCode: 0 };
}

/** Why a background job's tool command cannot ask for approval: the call that started it returned. */
const JOB_APPROVAL_UNAVAILABLE =
	"a background job cannot ask once the call that started it has returned; run it in a call that waits for it, or allow the tool (`tools.approval`)";

/**
 * Context for the tool commands a background job runs after the call that started it returned: nobody
 * waits on that call, so a tool needing approval fails instead of opening a prompt; grants and allow
 * policies still apply. `context` falls back to the session's.
 */
export function backgroundJobToolContext(
	session: ToolSession,
	context: AgentToolContext | undefined,
	parentToolCallId: string | undefined,
): AgentToolContext | undefined {
	const base = context ?? session.getToolContext?.();
	return (
		base && {
			...base,
			parentToolCallId,
			approvalUnavailable: JOB_APPROVAL_UNAVAILABLE,
			awaitingApproval: undefined,
			awaitingVerdict: undefined,
		}
	);
}

/**
 * What one tool command aborts with: the run's `signal`, or `jobSignal` (default `signal`) for a
 * command a background job runs, plus the command's own `request.signal` (its job stopped, a
 * `timeout`, the shell abandoning it).
 */
export function toolCommandStopSignal(
	request: ShellCommandRequest,
	signal: AbortSignal | undefined,
	jobSignal: AbortSignal | undefined = signal,
): AbortSignal | undefined {
	return ptree.combineSignals(request.backgroundJob ? jobSignal : signal, request.signal);
}

/**
 * Per-run handler: resolves the live tool, parses argv with runToolCli, validates,
 * approves, executes, encodes image blocks as kitty graphics on stdout, and reports
 * each dispatch in order. An `mcp-<base>` MCP command first maps its subcommand
 * words onto one member tool, which then runs the same way under its full command
 * path. Catalog and schema are resolved on every call, so mounts never go stale.
 * Every dispatch runs `programmatic`: its stdout feeds pipes and redirects, so it
 * carries the tool's whole result; the caller's own output sink (bash, eval `sh()`)
 * caps what reaches the display. Without a caller `context` (an SDK or extension
 * running the tool directly) dispatches run in the session's.
 */
export function createToolCommandHandler(options: {
	session: ToolSession;
	toolCallId: string;
	signal?: AbortSignal;
	/** What a background job's commands abort with instead of `signal` ({@link toolCommandStopSignal}). */
	jobSignal?: AbortSignal;
	context?: AgentToolContext;
	/** A dispatch finished (help or execute), in invocation order. */
	onDispatch?: (dispatch: ToolCommandDispatch, index: number) => void;
	/** A running dispatch reported partial details. */
	onProgress?: (dispatch: ToolCommandDispatch, index: number) => void;
}): (request: ShellCommandRequest) => Promise<ShellCommandResult> {
	const { session, toolCallId, signal, jobSignal, onDispatch, onProgress } = options;
	const base = options.context ?? session.getToolContext?.();
	const context = base && { ...base, programmatic: true };
	let invocations = 0;

	/** Run one resolved tool for `request` (named by its command path) and report its dispatch as invocation `index`. */
	async function runTool(
		tool: Tool,
		dispatchState: ToolCommandState,
		request: ShellCommandRequest,
		index: number,
		stop: AbortSignal | undefined,
	): Promise<ShellCommandResult> {
		const name = request.name;
		const invocationId = `${toolCallId}:cmd:${index}`;
		const fallback: ToolCommandDispatch = {
			tool: tool.name,
			mode: requestsToolHelp(request.argv) ? "help" : "execute",
			exitCode: 1,
		};
		let dispatch: ToolCommandDispatch | undefined;
		const host: ToolCliHost = {
			async definition() {
				return { name, description: tool.description, schema: toolWireSchema(tool) };
			},
			async call(_name, args) {
				throwIfAborted(stop);
				const what = await applyShellCwd(args, tool, request.cwd, session.cwd);
				if (what !== undefined) {
					return {
						stdout: "",
						stderr: `${name}: \`${what}\` would resolve against the session directory \`${session.cwd}\`, not the shell's \`${request.cwd}\`; pass an absolute path or cd back first\n`,
						exitCode: 2,
					};
				}
				const outcome = await dispatchToolCommand(
					dispatchState,
					tool.name,
					args,
					invocationId,
					stop,
					onProgress
						? partial => {
								if (partial.details) onProgress(partial.details, index);
							}
						: undefined,
					context,
				);
				dispatch = outcome.dispatch;
				throwIfAborted(stop);
				return renderToolResult(outcome.result);
			},
		};

		let result: ShellCommandResult;
		try {
			result = await runToolCli(request, host, stop);
		} catch (error) {
			onDispatch?.({ ...(dispatch ?? fallback), exitCode: 1 }, index);
			throw error;
		}
		onDispatch?.({ ...(dispatch ?? fallback), exitCode: result.exitCode }, index);
		throwIfAborted(stop);
		return result;
	}

	return async request => {
		const stop = toolCommandStopSignal(request, signal, jobSignal);
		throwIfAborted(stop);
		const index = invocations++;
		const name = request.name;

		const state = session.toolCommands;
		const special = commandTransportActive(session)
			? specialToolCommands(session).find(tool => tool.name === name)
			: undefined;
		const tool = special ?? (state ? resolveMountedToolCommand(state, name) : undefined);
		if (state && tool)
			return runTool(tool, special ? specialCommandState(state, special) : state, request, index, stop);

		const command = state ? mountedMCPCommands(state).find(candidate => candidate.name === name) : undefined;
		if (!state || !command) {
			onDispatch?.({ tool: name, mode: requestsToolHelp(request.argv) ? "help" : "execute", exitCode: 1 }, index);
			return { stdout: "", stderr: `${name}: command is no longer available\n`, exitCode: 1 };
		}
		const resolution = resolveMCPCommand(command, request.argv, mcpCommandMemberSummary);
		if ("result" in resolution) {
			onDispatch?.({ tool: name, mode: "help", exitCode: resolution.result.exitCode }, index);
			return resolution.result;
		}
		return runTool(resolution.tool, state, { ...request, name: resolution.path, argv: resolution.argv }, index, stop);
	};
}

import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	type AgentToolResult,
	type AgentToolUpdateCallback,
	joinAdditionalContext,
	resolveToolEffect,
	TOOL_RESULT_ADDITIONAL_CONTEXT,
	type ToolResultWithAdditionalContext,
	type ToolTier,
	validateAgentToolArguments,
} from "@oh-my-pi/pi-agent-core";
import type {
	CursorExecFrameContext,
	CursorMcpCall,
	CursorMcpResource,
	CursorMcpResourceContent,
	CursorPiCall,
	Judge,
	CursorShellStreamCallbacks,
	CursorTodoSnapshot,
	CursorExecHandlers as ICursorExecHandlers,
	ToolEffect,
	ToolResultMessage,
} from "@oh-my-pi/pi-ai";
import {
	cursorRawReadPath,
	omitUndefinedArgs,
	piEscapeRegexLiteral,
	piGrepSkip,
	piJoinPath,
	piLimit,
	piLsPath,
	piReadPath,
	piReadPathHasRange,
	piTimeout,
	shellDeadlineSeconds,
} from "@oh-my-pi/pi-ai/providers/cursor-pi-args";
import type {
	DeleteArgs,
	DiagnosticsArgs,
	GrepArgs,
	LsArgs,
	PiBashExecArgs,
	PiEditExecArgs,
	PiFindExecArgs,
	PiGrepExecArgs,
	PiLsExecArgs,
	PiReadExecArgs,
	PiWriteExecArgs,
	ReadArgs,
	ShellArgs,
	WriteArgs,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { type } from "@oh-my-pi/omptype";
import { editDiffString, type EditTarget } from "@oh-my-pi/pi-natives";
import { isEnoent, isRecord, sanitizeText, untilAborted } from "@oh-my-pi/pi-utils";
import { cfgJudgmentAttemptTimeoutMs } from "./config/model-settings";
import type { Settings } from "./config/settings";
import { cursorMcpPrefersReplaceEdit, normalizeCursorReplaceArgs } from "./cursor-replace-args";
import { createCheckoutNotice } from "./edit/checkout-notice";
import { normalizeToLF, stripBom } from "./edit/normalize";
import type { ToolGuardCall } from "./extensibility/extensions/runner";
import { InternalUrlRouter } from "./internal-urls";
import type { MCPResourceReadResult } from "./mcp/types";
import type { TtsrTool } from "./session/ttsr-outputs";
import nativeDeleteDescription from "./prompts/tools/cursor-native-delete.md" with { type: "text" };
import nativeReadResourceDescription from "./prompts/tools/cursor-native-read-resource.md" with { type: "text" };
import {
	approvalRestrictions,
	resolveApproval,
	resolveApprovalFromContext,
	restrictedFolderReason,
} from "./tools/approval";
import { approvalTargetKey } from "./tools/approval-targets";
import { approvalCacheKeyForPath, getApprovalGrants } from "./tools/approval-cache";
import { assertJudgedTarget, type TargetFindingTool } from "./tools/earlier-calls";
import { openedPaths } from "./tools/opened-paths";
import {
	confineToWorkspace,
	isInternalUrlPath,
	lookupContactsHost,
	removalDestination,
	resolveReadPath,
	resolveToCwd,
	splitPathAndSelPreferringLiteral,
	writeDestination,
} from "./tools/path-utils";
import { SNAPSHOT_MAX_BYTES } from "./tools/read";
import { cfgToolInterceptorEnabled, cfgToolInterceptorRules, guardedCwdOf, toolGuardEnabled } from "./tools/settings";
import { checkToolInterception, formatInterceptionDenyReason } from "./tools/tool-interceptor";
import type { EditToolDetails } from "./tools/details/edit";
import type { TodoPhase, TodoStatus } from "./tools/details/todo";

/** Phase used for Cursor-owned tasks with no local phase grouping. */
const CURSOR_TODO_PHASE = "Tasks";

/**
 * A tool instance the bridge can run, matching the erased shape the session's
 * tool registry stores. The concrete tools have narrower `execute` parameter
 * types than the default `AgentTool`, which only unify through this alias.
 */
type CursorBridgeTool = AgentTool<any, any, any>;

/**
 * The live MCP connections Cursor's resource frames are answered from.
 *
 * Named so every construction site can hand over the same adapter; a session
 * and its advisors share one set of connections.
 */
export interface CursorMcpResourceAdapter {
	serverNames(): string[];
	getServerResources(
		name: string,
	): Promise<{ resources: { uri: string; name?: string; description?: string; mimeType?: string }[] } | undefined>;
	readServerResource(name: string, uri: string): Promise<MCPResourceReadResult | undefined>;
}

interface CursorExecBridgeOptions {
	cwd: string;
	getCwd?: () => string;
	tools: Map<string, AgentTool>;
	/** Resolves execution overrides (mounted tool-command permission wrappers) before the canonical map. */
	getExecutableTool?: (name: string) => AgentTool | undefined;
	/**
	 * The `replace`-mode `edit` instance `pi_edit` must run, when the session
	 * granted `edit` at all.
	 *
	 * `PiEditExecArgs` is that mode's schema verbatim, and the session's own
	 * `edit` may be in a mode whose schema rejects
	 * `old_string`/`new_string` outright. {@link tools} therefore cannot be trusted
	 * for this one frame: a session that starts on another provider keeps its
	 * configured instance in the map (only Cursor sessions move `edit` out), and
	 * switching to Cursor later does not rebuild the roster.
	 */
	getEditReplaceTool?: () => CursorBridgeTool | undefined;
	getToolContext?: () => AgentToolContext | undefined;
	getJudge?: (purpose: string, settings?: Settings) => Judge | undefined;
	/** The session's tool guard (`tools.guard`): its refusal of a call approval allowed, or undefined to run it. */
	runToolGuard?: (call: ToolGuardCall, signal?: AbortSignal) => Promise<string | undefined>;
	emitEvent?: (event: AgentEvent) => void;
	/**
	 * Whether frames that mutate the filesystem WITHOUT running a registry tool
	 * may do so: the native `delete` frame, and a `read_mcp_resource` carrying
	 * `download_path`. Both write or remove workspace files directly instead of
	 * consulting {@link tools}, so a background read-only advisor could touch
	 * files it was never granted a mutating tool for (issue #5680 review).
	 *
	 * This is a grant, not a policy: it answers "did the session hand this
	 * channel a file-writing tool", which callers derive from their own roster
	 * before any bridge-specific rewriting. A resolver keeps that answer current
	 * when runtime tool selection upgrades a restricted transport. The primary
	 * Cursor session moves `edit` out of {@link tools} and serves it through
	 * {@link getEditReplaceTool}, so reading the map here would deny an edit-only
	 * session. Defaults to allowed to preserve the primary agent's behavior;
	 * callers with a restricted tool set (advisors) opt out. The user's approval
	 * policy is resolved separately, per call.
	 */
	allowDirectFileMutation?: boolean | (() => boolean);
	/**
	 * Mirror Cursor's server-owned todo list into local session state and the
	 * session branch. Cursor resolves `update_todos` / `read_todos` remotely and
	 * emits no local `todo` toolResult, so without this bridge the provider's
	 * list and the local `todo` state diverge silently and reloads lose it.
	 */
	commitTodoPhases?: (phases: TodoPhase[]) => void;
	getTodoPhases?: () => TodoPhase[];
	/**
	 * Build a `grep` tool honoring a frame's own context width and match cap.
	 *
	 * The modern `pi_grep` frame carries both, and the shared `grep` instance
	 * is fixed to the session settings at construction — so without this the
	 * two fields are silently dropped. Callers that cannot supply it keep the
	 * shared instance and the session's defaults.
	 *
	 * The returned tool is executed as-is. Callers whose registry tools carry an
	 * approval wrapper MUST apply the same wrapper here, or a frame supplying
	 * either field silently escapes the approval gate that every other call
	 * goes through.
	 */
	createGrepTool?(options: {
		context?: number;
		contextBefore?: number;
		contextAfter?: number;
		totalMatchLimit?: number;
	}): CursorBridgeTool | undefined;
	/**
	 * The session's live MCP connections, for Cursor's resource frames.
	 *
	 * `list_mcp_resources` / `read_mcp_resource` ask what this client's servers
	 * advertise. Without this the bridge answers an empty catalog and
	 * `not_found`, hiding resources the session is in fact connected to.
	 *
	 * `getServerResources` is async because a server's catalog loads in the
	 * background after its tools register: a frame arriving in that window would
	 * otherwise read the not-yet-populated cache and report an empty catalog,
	 * which is indistinguishable from a server that advertises nothing.
	 */
	mcpResources?: CursorMcpResourceAdapter;
}

/**
 * Write a downloaded resource without following a link at the target.
 *
 * The containment check and the write are separate syscalls, so a link planted
 * at the target in between would redirect the bytes — the check cannot close
 * that window on its own. `O_NOFOLLOW` decides it atomically for symlinks.
 *
 * A hard link needs a second check: it is a regular file that passes both the
 * containment check and `O_NOFOLLOW` while sharing its inode with a file
 * anywhere else on the volume, so truncating it overwrites that file too.
 * `nlink > 1` on the OPEN handle is the test — statting the path first would
 * reintroduce the race the open just closed. Same reasoning, and the same
 * refusal, as `autolearn/managed-skills.ts`.
 *
 * Truncation therefore happens after that check rather than through `O_TRUNC`,
 * which would have already destroyed the contents by the time it ran.
 *
 * Scope: `O_NOFOLLOW` applies to the FINAL component only. A parent directory
 * swapped for an outward symlink between the check and this open is still
 * followed; refusing that needs an `openat`/dirfd walk of every segment, which
 * this does not attempt — an attacker who can rewrite the workspace tree
 * mid-download is already inside the boundary this guard defends.
 *
 * Parent directories are created first, since the frame may name a path whose
 * directories do not exist yet.
 *
 * `O_NONBLOCK` is what keeps the guard below reachable. A write-only open of a
 * FIFO blocks until a reader arrives, so a `download_path` naming one would
 * hang the turn forever WITHOUT the non-regular check ever running — the open
 * itself never returns. Non-blocking turns that into `ENXIO` when no reader is
 * attached, and hands back a descriptor the `isFile()` check refuses when one
 * is. The flag has no effect on regular files, which is every legitimate
 * target.
 */
async function writeWithoutFollowingLinks(absolutePath: string, payload: string | Buffer): Promise<void> {
	await fs.promises.mkdir(path.dirname(absolutePath), { recursive: true });
	const handle = await fs.promises
		.open(
			absolutePath,
			fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
		)
		.catch((error: NodeJS.ErrnoException) => {
			// A readerless FIFO. Reported as the refusal it is, rather than the
			// bare "no such device or address" the errno spells out.
			if (error.code === "ENXIO") {
				throw new Error(`Refusing to download onto a special file: ${absolutePath}`);
			}
			throw error;
		});
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) {
			throw new Error(`Refusing to download onto a non-regular file: ${absolutePath}`);
		}
		if (stat.nlink > 1) {
			throw new Error(
				`Refusing to download onto a file with ${stat.nlink} hard links, which would overwrite its other names: ${absolutePath}`,
			);
		}
		await handle.truncate(0);
		await handle.writeFile(payload);
	} finally {
		await handle.close();
	}
}

function createToolResultMessage(
	toolCallId: string,
	toolName: string,
	result: AgentToolResult<unknown>,
	isError: boolean,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName,
		content: result.content,
		details: result.details,
		isError,
		timestamp: Date.now(),
	};
}

/**
 * Per-call passive-context collector for tools the bridge executes directly.
 * The agent loop never sees these calls, so the bridge installs its own
 * `addAdditionalContext` sink and attaches what the call reported to the
 * result message; `Agent` injects it after the buffered Cursor results.
 *
 * Also sets `rawImages`: both read frames compose `:raw` for gutter-free text,
 * and `read` must still answer an image file with the image. The flag rides on
 * the caller's context only, because a missing context is what lets the
 * extension wrapper fall back to the session's approval settings.
 */
function createBridgeToolContext(
	options: CursorExecBridgeOptions,
	id: string,
	name: string,
	resolvedName: string,
	calledName: string,
	frame: CursorExecFrameContext | undefined,
): {
	context: AgentToolContext | undefined;
	attach(message: ToolResultMessage): ToolResultMessage;
} {
	const reported: string[] = [];
	const base = options.getToolContext?.();
	return {
		context: base && {
			...base,
			cursorToolCall: { id, name, resolvedName, calledName, earlierSettled: frame?.earlierSettled },
			rawImages: true,
			addAdditionalContext: (value: string) => {
				reported.push(value);
			},
		},
		attach: message => {
			const additionalContext = joinAdditionalContext(reported);
			if (additionalContext !== undefined) {
				(message as ToolResultWithAdditionalContext)[TOOL_RESULT_ADDITIONAL_CONTEXT] = additionalContext;
			}
			return message;
		},
	};
}

function buildToolErrorResult(message: string): AgentToolResult<unknown> {
	return {
		content: [{ type: "text", text: message }],
		details: {},
	};
}

/**
 * Validate `toolArgs` and run `tool` under the bridge context. A thrown error becomes an error result, and a result
 * flagged `isError` counts as one.
 */
function runBridgedTool(
	tool: CursorBridgeTool,
	toolCallId: string,
	toolName: string,
	toolArgs: Record<string, unknown>,
	signal: AbortSignal | undefined,
	onUpdate: AgentToolUpdateCallback<unknown> | undefined,
	context: AgentToolContext | undefined,
): BridgedToolResult | Promise<BridgedToolResult> {
	try {
		const validatedArgs = validateAgentToolArguments(tool, {
			type: "toolCall",
			id: toolCallId,
			name: toolName,
			arguments: toolArgs,
		});
		return Promise.resolve(tool.execute(toolCallId, validatedArgs, signal, onUpdate, context)).then(
			result => ({ result, isError: result.isError === true }),
			bridgedToolFailure,
		);
	} catch (error) {
		return bridgedToolFailure(error);
	}
}

interface BridgedToolResult {
	result: AgentToolResult<unknown>;
	isError: boolean;
}

function bridgedToolFailure(error: unknown): BridgedToolResult {
	return { result: buildToolErrorResult(error instanceof Error ? error.message : String(error)), isError: true };
}

function buildUnavailableToolResult(
	options: CursorExecBridgeOptions,
	toolCallId: string,
	toolName: string,
): ToolResultMessage {
	const names = [...options.tools.keys()];
	const shown = names.slice(0, 12).join(", ") || "none";
	const extra = names.length > 12 ? ` and ${names.length - 12} more` : "";
	const result = buildToolErrorResult(
		`Tool "${toolName}" not available to this agent; calling it again fails the same way. Use one of: ${shown}${extra}.`,
	);
	return createToolResultMessage(toolCallId, toolName, result, true);
}

async function executeTool(
	options: CursorExecBridgeOptions,
	toolName: string,
	toolCallId: string,
	args: Record<string, unknown>,
	/** Its signal is the run's: it cancels the tool, and the approval, rule gates and guard in front of it. */
	frame: CursorExecFrameContext | undefined,
	overrideTool?: CursorBridgeTool,
	/** The name the model's call is recorded under, when that is not `toolName`. */
	calledName = toolName,
): Promise<ToolResultMessage> {
	const tool = overrideTool ?? options.getExecutableTool?.(toolName) ?? options.tools.get(toolName);
	if (!tool) {
		return buildUnavailableToolResult(options, toolCallId, toolName);
	}

	// Same rule as synthesizeCursorExecToolCall: optional kwargs must be absent,
	// not `undefined`, or ArkType validation rejects the call.
	const toolArgs = omitUndefinedArgs(args);

	options.emitEvent?.({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });

	const onUpdate: AgentToolUpdateCallback<unknown> | undefined = options.emitEvent
		? partialResult => {
				const sanitizedResult: AgentToolResult<unknown> = {
					content: sanitizedContent(partialResult.content),
					details: partialResult.details,
				};
				options.emitEvent?.({
					type: "tool_execution_update",
					toolCallId,
					toolName,
					args: toolArgs,
					partialResult: sanitizedResult,
				});
			}
		: undefined;

	const bridgeContext = createBridgeToolContext(options, toolCallId, toolName, tool.name, calledName, frame);
	const outcome = runBridgedTool(tool, toolCallId, toolName, toolArgs, frame?.signal, onUpdate, bridgeContext.context);
	const { result, isError } = outcome instanceof Promise ? await outcome : outcome;

	const sanitizedFinalResult: AgentToolResult<unknown> = {
		content: sanitizedContent(result.content),
		details: result.details,
	};
	options.emitEvent?.({ type: "tool_execution_end", toolCallId, toolName, result: sanitizedFinalResult, isError });

	return bridgeContext.attach(createToolResultMessage(toolCallId, toolName, result, isError));
}

/** Tool result content as `executeTool` emits it: text passed through `sanitizeText`. */
function sanitizedContent(content: ToolResultMessage["content"]): ToolResultMessage["content"] {
	return content.map(c => (c.type === "text" ? { ...c, text: sanitizeText(c.text) } : c));
}

/** Bridge options whose tool runs surface no call of their own. */
function withoutEvents(options: CursorExecBridgeOptions): CursorExecBridgeOptions {
	return { ...options, emitEvent: undefined };
}

/**
 * Bridge options for the read behind StrReplace, which writes the bytes back: Spotlight must not cut or record it, and
 * the tool guard counts the read and the write as one call.
 */
function forEditRead(options: CursorExecBridgeOptions): CursorExecBridgeOptions {
	return {
		...withoutEvents(options),
		getToolContext: () => {
			const context = options.getToolContext?.();
			return context && { ...context, programmatic: true, cursorEditRead: true };
		},
	};
}

/**
 * Writes a native StrReplace or Write back as its `edit` card's result: the
 * diff against the file as it was, not a `write` call of its own.
 */
async function materializeEdit(
	options: CursorExecBridgeOptions,
	toolCallId: string,
	pathArg: string,
	content: string,
	frame: CursorExecFrameContext,
): Promise<ToolResultMessage> {
	const cwd = options.getCwd?.() ?? options.cwd;
	const internalUrl = isInternalUrlPath(pathArg);
	const absolutePath = internalUrl ? undefined : resolveToCwd(pathArg, cwd);
	let before: string | undefined;
	if (absolutePath !== undefined && !frameLookupWaits(options, pathArg)) {
		try {
			before = await fs.promises.readFile(absolutePath, "utf8");
		} catch (error) {
			if (isEnoent(error)) before = "";
		}
	}
	const args = { path: pathArg, content };
	const written = await executeTool(withoutEvents(options), "write", toolCallId, args, frame, undefined, "edit");
	const result: ToolResultMessage = { ...written, toolName: "edit" };
	if (!written.isError && absolutePath !== undefined) {
		const writeDetails =
			typeof written.details === "object" && written.details !== null ? written.details : undefined;
		const resolvedPath =
			writeDetails && "resolvedPath" in writeDetails && typeof writeDetails.resolvedPath === "string"
				? writeDetails.resolvedPath
				: absolutePath;
		const checkoutNotice = createCheckoutNotice(cwd)?.({ path: resolvedPath, followSymlinks: true });
		if (before !== undefined) {
			// `write` restores the file's CRLF and BOM, so compare both sides as `edit` does.
			const { diff, firstChangedLine } = editDiffString(
				normalizeToLF(stripBom(before).text),
				normalizeToLF(stripBom(content).text),
				resolvedPath,
			);
			const details: EditToolDetails = {
				...writeDetails,
				diff,
				firstChangedLine,
				path: resolvedPath,
				...(checkoutNotice ? { checkoutNotice } : {}),
			};
			result.details = details;
		} else if (checkoutNotice) {
			const details: EditToolDetails = { ...writeDetails, diff: "", path: resolvedPath, checkoutNotice };
			result.details = details;
		}
		if (checkoutNotice) {
			result.content = [...result.content, { type: "text", text: checkoutNotice }];
		}
	}
	options.emitEvent?.({
		type: "tool_execution_end",
		toolCallId,
		toolName: "edit",
		result: { content: sanitizedContent(result.content), details: result.details },
		isError: result.isError,
	});
	return result;
}

/** Whether looking `file` up must wait for the tool guard, which screens the call only once it runs. */
function frameLookupWaits(options: CursorExecBridgeOptions, file: string): boolean {
	const settings = options.getToolContext?.()?.settings;
	return (
		settings !== undefined &&
		toolGuardEnabled(settings) &&
		lookupContactsHost(file, options.getCwd?.() ?? options.cwd)
	);
}

function allowsDirectFileMutation(options: CursorExecBridgeOptions): boolean {
	const grant = options.allowDirectFileMutation;
	return typeof grant === "function" ? grant() : grant !== false;
}

/**
 * Resolve the user's policy for a frame that mutates the filesystem directly.
 *
 * The native `delete` and `read_mcp_resource` download frames both bypass the
 * registry, so no approval wrapper sits in front of them. `write` is the tier
 * a file creation or removal belongs to. Returns `null` when the call may
 * proceed, or the refusal text to answer with.
 */
async function refuseByWritePolicy(
	options: CursorExecBridgeOptions,
	toolName: string,
	pathArg: string,
	signal?: AbortSignal,
): Promise<string | null> {
	const context = options.getToolContext?.();
	const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
	const approval = resolveApproval(
		{ name: toolName, approval: "write" },
		{ path: pathArg },
		approvalMode,
		userPolicies,
		getApprovalGrants(context?.settings?.getAgentDir(), context?.sessionManager?.getSessionId()),
	);
	let policy: "allow" | "prompt" = "prompt";
	if (approval.policy === "allow") {
		// The frame names its file only in `pathArg`, so the restriction check keys it here.
		const cwd = options.getCwd?.() ?? options.cwd;
		const target = approvalTargetKey(cwd, pathArg, context?.settings && guardedCwdOf(context.settings, cwd));
		const restriction = restrictedFolderReason(
			{ name: toolName, approvalCacheTargets: () => (target === undefined ? undefined : [target]) },
			undefined,
			approvalRestrictions(context?.settings, cwd),
		);
		if (restriction === undefined) policy = "allow";
	} else if (approval.policy === "deny") {
		return `Tool "${toolName}" is blocked by user policy.`;
	}
	const settings = context?.settings;
	if (settings && cfgToolInterceptorEnabled.get(settings)) {
		const interception = await untilAborted(signal, () =>
			checkToolInterception(
				toolName,
				{ path: pathArg },
				{
					availableTools: context?.toolNames ?? [],
					policy,
					rules: cfgToolInterceptorRules.get(settings),
					judge: () => options.getJudge?.("tool-interceptor", settings),
					timeoutMs: cfgJudgmentAttemptTimeoutMs.get(settings),
					warnScope: settings,
					signal,
				},
			),
		);
		if (interception.block) {
			return formatInterceptionDenyReason(interception) ?? `Tool "${toolName}" was intercepted.`;
		}
	}
	return policy === "allow" ? null : `Tool "${toolName}" requires approval, which this channel cannot request.`;
}

/** The file a frame that mutates the filesystem directly changes. */
interface FrameTarget {
	/** The file as the frame names it. */
	path: string;
	/** The absolute path the frame changes. */
	location: () => string;
	/** The file that path leads to. */
	destination: (filePath: string) => Promise<string | undefined>;
}

/**
 * The tool guard's refusal of a native frame that runs outside the tool registry, where no prompt is asked; without one
 * the frame runs. `description` describes it to the guard only: the frame does the work itself, so this tool never executes.
 * `judged` holds the files a rule gate judged a frame with a `target` on: it must then change no other
 * ({@link assertJudgedTarget}).
 */
async function refuseByToolGuard(
	options: CursorExecBridgeOptions,
	toolCallId: string,
	description: Pick<
		AgentTool,
		"name" | "customWireName" | "description" | "parameters" | "approvalCacheTargets" | "matcherSections"
	> &
		Pick<TtsrTool, "openedPaths">,
	args: Record<string, unknown>,
	tier: ToolTier,
	target: FrameTarget | undefined,
	frame?: CursorExecFrameContext,
): Promise<{ refusal?: string; judged?: EditTarget[] }> {
	const tool: AgentTool = {
		...description,
		label: description.name,
		approval: tier,
		execute: async () => {
			throw new Error(`The native "${description.name}" frame runs outside the tool registry.`);
		},
	};
	const secrets = options.getToolContext?.()?.toolSecrets;
	const call: ToolGuardCall = {
		toolCallId,
		tool,
		args,
		judgmentArgs: secrets?.sanitizeArguments(args, description.name),
		sanitizeText: secrets?.sanitizeText,
		tier,
		earlierInMessage: () => frame?.earlierSettled?.(),
	};
	if (!target) return { refusal: await options.runToolGuard?.(call, frame?.signal) };
	const { path: pathArg, location, destination } = target;
	let judged: EditTarget[] | undefined;
	const findingTool: AgentTool & TargetFindingTool = {
		...tool,
		touchedFiles: () => {
			const cwd = options.getCwd?.() ?? options.cwd;
			const settings = options.getToolContext?.()?.settings;
			try {
				return [approvalCacheKeyForPath(location(), settings && guardedCwdOf(settings, cwd))];
			} catch {
				// The path names no file on disk, which the frame then reports.
				return [];
			}
		},
		findTargets: async () => {
			let absolutePath: string;
			try {
				absolutePath = location();
			} catch {
				// The path names no file on disk, which the frame then reports.
				judged = [];
				return judged;
			}
			const canonical = await destination(absolutePath);
			judged = [{ path: pathArg, file: pathArg, location: absolutePath, canonical }];
			return judged;
		},
	};
	const refusal = await options.runToolGuard?.({ ...call, tool: findingTool }, frame?.signal);
	return { refusal, judged };
}

/**
 * Pins the session and working directory a native frame starts in. The returned check throws once either changed: what
 * policy and the tool guard allowed in one never runs in another, as in `ExtensionToolWrapper`.
 */
function pinFrameContext(options: CursorExecBridgeOptions): () => void {
	const sessions = options.getToolContext?.()?.sessionManager;
	const sessionId = sessions?.getSessionId();
	const cwd = options.getCwd?.() ?? options.cwd;
	return () => {
		const sameSession = sessionId === undefined || sessions?.continuesSession(sessionId);
		if (!sameSession || cwd !== (options.getCwd?.() ?? options.cwd)) {
			throw new Error("Session or working directory changed before the tool could run");
		}
	};
}

async function executeDelete(
	options: CursorExecBridgeOptions,
	pathArg: string,
	toolCallId: string,
	frame?: CursorExecFrameContext,
) {
	const toolName = "delete";

	if (!allowsDirectFileMutation(options)) {
		return buildUnavailableToolResult(options, toolCallId, toolName);
	}

	// Unlike every other frame, this one mutates the filesystem directly instead
	// of running a registry tool, so no approval wrapper sits in front of it.
	// `allowDirectFileMutation` answers "was a mutating tool granted", which is a
	// different question from "does the user's policy allow this call" — without
	// this, a configured `deny` or an `always-ask` session still lost the file.
	const checkContext = pinFrameContext(options);
	const location = () => resolveToCwd(pathArg, options.getCwd?.() ?? options.cwd);
	const denied = await refuseByWritePolicy(options, toolName, pathArg, frame?.signal);
	const { refusal, judged } = denied
		? { refusal: denied, judged: undefined }
		: await refuseByToolGuard(
				options,
				toolCallId,
				{
					name: toolName,
					description: nativeDeleteDescription,
					parameters: type({ path: "string" }),
					approvalCacheTargets: () => [location()],
				},
				{ path: pathArg },
				"write",
				{ path: pathArg, location, destination: removalDestination },
				frame,
			);
	if (refusal) {
		return createToolResultMessage(toolCallId, toolName, buildToolErrorResult(refusal), true);
	}

	options.emitEvent?.({ type: "tool_execution_start", toolCallId, toolName, args: { path: pathArg } });

	const absolutePath = location();
	let isError = false;
	let result: AgentToolResult<unknown>;

	try {
		if (frame?.signal?.aborted) {
			throw new Error("Delete operation cancelled");
		}
		let fileStat: fs.Stats | undefined;
		try {
			fileStat = fs.statSync(absolutePath);
		} catch {
			throw new Error(`File not found: ${pathArg}`);
		}
		if (!fileStat.isFile()) {
			throw new Error(`Path is not a file: ${pathArg}`);
		}
		await assertJudgedTarget(judged, absolutePath, pathArg, removalDestination);
		if (frame?.signal?.aborted) {
			throw new Error("Delete operation cancelled");
		}
		checkContext();

		fs.rmSync(absolutePath);
		const sizeText = fileStat.size ? ` (${fileStat.size} bytes)` : "";
		const message = `Deleted ${pathArg}${sizeText}`;
		result = { content: [{ type: "text", text: message }], details: { fileSize: fileStat.size } };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		result = buildToolErrorResult(message);
		isError = true;
	}

	options.emitEvent?.({ type: "tool_execution_end", toolCallId, toolName, result, isError });
	return createToolResultMessage(toolCallId, toolName, result, isError);
}

async function resolveCursorReadOffset(
	options: CursorExecBridgeOptions,
	readPath: string,
	offset?: number,
): Promise<number | undefined> {
	if (offset === undefined || offset >= 0 || frameLookupWaits(options, readPath)) return offset;
	try {
		const cwd = options.getCwd?.() ?? options.cwd;
		const { path: filePath } = await splitPathAndSelPreferringLiteral(readPath, cwd);
		const absolutePath = await resolveReadPath(filePath, cwd);
		const handle = await fs.promises.open(absolutePath, "r");
		try {
			const stat = await handle.stat();
			if (!stat.isFile()) return offset;
			const chunk = Buffer.allocUnsafe(Math.min(stat.size, 64 * 1024));
			let lines = stat.size > 0 ? 1 : 0;
			let position = 0;
			let endsWithNewline = false;
			while (position < stat.size) {
				const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, stat.size - position), position);
				if (bytesRead === 0) break;
				for (let i = 0; i < bytesRead; i++) {
					if (chunk[i] === 10) lines++;
				}
				endsWithNewline = chunk[bytesRead - 1] === 10;
				position += bytesRead;
			}
			if (endsWithNewline) lines--;
			return Math.max(1, lines + Math.floor(offset) + 1);
		} finally {
			await handle.close();
		}
	} catch {
		return offset;
	}
}

function decodeToolCallId(toolCallId?: string): string {
	return toolCallId && toolCallId.length > 0 ? toolCallId : randomUUID();
}

function decodeMcpArgs(rawArgs: Record<string, Uint8Array>): Record<string, unknown> {
	const decoded: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(rawArgs)) {
		const text = new TextDecoder().decode(value);
		try {
			decoded[key] = JSON.parse(text);
		} catch {
			decoded[key] = text;
		}
	}
	return decoded;
}

/** The arguments an MCP call will execute with: the provider's decoded map, or the raw wire map decoded here. */
function mcpCallArgs(call: CursorMcpCall): Record<string, unknown> {
	return Object.keys(call.args ?? {}).length > 0 ? call.args : decodeMcpArgs(call.rawArgs ?? {});
}

/**
 * The tool an MCP call will actually run.
 *
 * One resolution for execution, approval preflight, and exec ordering: a
 * replace-shaped edit (an injected StrReplace name, or `edit` carrying
 * replacement fields) runs the replace-mode instance, and every other call
 * runs its execution override or registry tool. Classifying or approving by
 * the frame's name instead would judge a different tool than the one that
 * executes.
 */
function resolveMcpTool(
	options: CursorExecBridgeOptions,
	toolName: string,
	args: Record<string, unknown>,
): { tool: CursorBridgeTool | undefined; preferReplace: boolean } {
	const preferReplace = cursorMcpPrefersReplaceEdit(toolName, args);
	const tool = preferReplace
		? options.getEditReplaceTool?.()
		: (options.getExecutableTool?.(toolName) ?? options.tools.get(toolName));
	return { tool, preferReplace };
}

function formatMcpToolErrorMessage(toolName: string, availableTools: string[]): string {
	const list = availableTools.length > 0 ? availableTools.join(", ") : "none";
	return `MCP tool "${toolName}" not found. Available tools: ${list}`;
}

/**
 * One-line summary for the synthesized todo result. Cursor's server-resolved
 * call produces no local tool output, but the transcript entry still needs
 * text content alongside the phases the UI renders.
 */
function formatTodoSyncSummary(phases: TodoPhase[]): string {
	const tasks = phases.flatMap(phase => phase.tasks);
	if (tasks.length === 0) return "No todos";
	const done = tasks.filter(task => task.status === "completed").length;
	return `${done}/${tasks.length} tasks completed`;
}

/**
 * Persisted result for a server-resolved todo call.
 *
 * `details` is only attached for an authoritative snapshot, and then
 * `details.phases` is load-bearing rather than decoration: `todoToolRenderer`
 * rebuilds the rendered list exclusively from it, so a mirrored update that
 * omitted it would replay as `Todo 0 tasks` after a reload.
 *
 * A refusal or a server error carries no `details`. Echoing the current phases
 * there would replay a call that changed nothing as if it had re-asserted the
 * whole list — and `event-controller` feeds `details.phases` straight into
 * `setTodos`, so a refused `read_todos` would overwrite live UI state.
 */
function buildTodoSyncResult(
	toolCallId: string,
	phases: TodoPhase[] | undefined,
	error: string | null,
): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId,
		toolName: "todo",
		content: [
			{ type: "text", text: error ?? (phases ? formatTodoSyncSummary(phases) : "Todo snapshot not mirrored") },
		],
		details: phases ? { phases, storage: "session" } : undefined,
		isError: error !== null,
		timestamp: Date.now(),
	};
}

export class CursorExecHandlers implements ICursorExecHandlers {
	constructor(private options: CursorExecBridgeOptions) {}

	/**
	 * Modern Cursor builds paginate the legacy `read` frame with
	 * `offset`/`limit`, exactly as `pi_read` does. Dropping them returns the
	 * whole file (or its own truncation) for every page, so a model walking a
	 * large file never advances. Composed with the same helper, so both frames
	 * translate a range identically.
	 */
	async read(args: ReadArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const composed = piReadPath(
			args.path,
			await resolveCursorReadOffset(this.options, args.path, args.offset),
			args.limit,
		);
		// A present `limit: 0` asks for zero lines; no selector expresses that.
		if (composed === null) {
			return createToolResultMessage(toolCallId, "read", { content: [{ type: "text", text: "" }] }, false);
		}
		let options = this.options;
		if (frame?.editMaterialization) {
			options = forEditRead(options);
			if (frameLookupWaits(options, args.path)) {
				const text =
					"StrReplace cannot check this file's size before the tool guard has judged the call. Read a line range and use the edit tool instead.";
				return createToolResultMessage(toolCallId, "read", { content: [{ type: "text", text }] }, true);
			}
			if (!isInternalUrlPath(args.path) && !piReadPathHasRange(composed)) {
				const cwd = options.getCwd?.() ?? options.cwd;
				const { path: target } = await splitPathAndSelPreferringLiteral(composed, cwd);
				const file = await resolveReadPath(target, cwd);
				const size = await fs.promises.stat(file).then(
					stat => stat.size,
					() => 0, // A missing file or a URL is the read's to report.
				);
				if (size > SNAPSHOT_MAX_BYTES) {
					const text = `File exceeds ${SNAPSHOT_MAX_BYTES} bytes; StrReplace cannot load it whole. Use a line-range read and a targeted edit instead.`;
					return createToolResultMessage(toolCallId, "read", { content: [{ type: "text", text }] }, true);
				}
			}
		}
		return await executeTool(options, "read", toolCallId, { path: composed }, frame);
	}

	async ls(args: LsArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		// Redirect ls to read tool, which handles directories
		const toolResultMessage = await executeTool(this.options, "read", toolCallId, { path: args.path }, frame);
		return toolResultMessage;
	}

	/**
	 * Modern Cursor builds paginate this frame with `offset`. The local `grep`
	 * paginates by file through `skip`, which is the same unit its own
	 * "use skip=N for the next page" advice counts in — so an unforwarded
	 * offset re-runs the identical search and returns page one forever.
	 */
	async grep(args: GrepArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const searchPath = args.glob ? `${args.path || "."}/${args.glob}` : args.path || ".";
		const scoped = this.options.createGrepTool?.({
			contextBefore: args.contextBefore ?? args.context ?? 0,
			contextAfter: args.contextAfter ?? args.context ?? 0,
		});
		const toolResultMessage = await executeTool(
			this.options,
			"grep",
			toolCallId,
			{
				pattern: args.pattern,
				path: searchPath,
				case: args.caseInsensitive === true ? false : undefined,
				skip: piGrepSkip(args.offset),
			},
			frame,
			scoped,
		);
		return toolResultMessage;
	}

	async write(args: WriteArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const content = args.fileText ?? new TextDecoder().decode(args.fileBytes ?? new Uint8Array());
		if (frame?.editMaterialization) return await materializeEdit(this.options, toolCallId, args.path, content, frame);
		const toolResultMessage = await executeTool(
			this.options,
			"write",
			toolCallId,
			{ path: args.path, content },
			frame,
		);
		return toolResultMessage;
	}

	/** Ends the live card of a native StrReplace or Write the server completed without writing. */
	editSettled(result: ToolResultMessage): void {
		this.options.emitEvent?.({
			type: "tool_execution_end",
			toolCallId: result.toolCallId,
			toolName: "edit",
			result: { content: sanitizedContent(result.content), details: result.details },
			isError: result.isError,
		});
	}

	async delete(args: DeleteArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const toolResultMessage = await executeDelete(this.options, args.path, toolCallId, frame);
		return toolResultMessage;
	}

	async shell(args: ShellArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const timeoutSeconds = shellDeadlineSeconds(args);
		const toolResultMessage = await executeTool(
			this.options,
			"bash",
			toolCallId,
			{
				command: args.command,
				cwd: args.workingDirectory || undefined,
				timeout: timeoutSeconds,
			},
			frame,
		);
		return toolResultMessage;
	}

	async shellStream(args: ShellArgs, callbacks: CursorShellStreamCallbacks, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const toolName = "bash";
		const tool = this.options.tools.get(toolName);
		if (!tool) {
			return buildUnavailableToolResult(this.options, toolCallId, toolName);
		}

		const timeoutSeconds = shellDeadlineSeconds(args);
		const toolArgs = omitUndefinedArgs({
			command: args.command,
			cwd: args.workingDirectory || undefined,
			timeout: timeoutSeconds,
		});

		this.options.emitEvent?.({ type: "tool_execution_start", toolCallId, toolName, args: toolArgs });

		let rawText = "";
		let sanitizedRawText = "";
		let streamedSanitizedText = "";
		let canStreamSanitizedDelta = true;
		const onUpdate: AgentToolUpdateCallback<unknown> = partialResult => {
			const newRawText = partialResult.content.map(c => (c.type === "text" ? c.text : "")).join("");
			if (newRawText === rawText) {
				return;
			}
			rawText = newRawText;
			sanitizedRawText = sanitizeText(newRawText);
			const sanitizedPartialResult: AgentToolResult<unknown> = {
				content: [{ type: "text" as const, text: sanitizedRawText }],
				details: partialResult.details,
			};
			this.options.emitEvent?.({
				type: "tool_execution_update",
				toolCallId,
				toolName,
				args: toolArgs,
				partialResult: sanitizedPartialResult,
			});
			if (!canStreamSanitizedDelta) {
				return;
			}
			if (sanitizedRawText.startsWith(streamedSanitizedText)) {
				const sanitizedDelta = sanitizedRawText.slice(streamedSanitizedText.length);
				streamedSanitizedText = sanitizedRawText;
				if (sanitizedDelta) {
					callbacks.onStdout(sanitizedDelta);
				}
				return;
			}
			// Cursor's shell-stream callback is append-only. Once the sanitized snapshot
			// stops being a prefix extension, we can no longer repair the stream safely.
			// Keep emitting full snapshots via tool_execution_update, but stop stdout deltas.
			canStreamSanitizedDelta = false;
		};

		const bridgeContext = createBridgeToolContext(this.options, toolCallId, toolName, tool.name, toolName, frame);
		const outcome = runBridgedTool(
			tool,
			toolCallId,
			toolName,
			toolArgs,
			frame?.signal,
			onUpdate,
			bridgeContext.context,
		);
		const { result, isError } = outcome instanceof Promise ? await outcome : outcome;

		// onUpdate may not fire for every chunk — flush any remaining output
		// from the final result that wasn't already streamed.
		const finalRawText = result.content.map(c => (c.type === "text" ? c.text : "")).join("");
		if (finalRawText !== rawText) {
			rawText = finalRawText;
			sanitizedRawText = sanitizeText(finalRawText);
		}
		if (canStreamSanitizedDelta && sanitizedRawText.startsWith(streamedSanitizedText)) {
			const finalDelta = sanitizedRawText.slice(streamedSanitizedText.length);
			streamedSanitizedText = sanitizedRawText;
			if (finalDelta) {
				callbacks.onStdout(finalDelta);
			}
		}

		const sanitizedFinalResult: AgentToolResult<unknown> = {
			content: sanitizedContent(result.content),
			details: result.details,
		};
		this.options.emitEvent?.({
			type: "tool_execution_end",
			toolCallId,
			toolName,
			result: sanitizedFinalResult,
			isError,
		});
		return bridgeContext.attach(createToolResultMessage(toolCallId, toolName, result, isError));
	}

	async diagnostics(args: DiagnosticsArgs, frame?: CursorExecFrameContext) {
		const toolCallId = decodeToolCallId(args.toolCallId);
		const toolResultMessage = await executeTool(
			this.options,
			"lsp",
			toolCallId,
			{ action: "diagnostics", file: args.path },
			frame,
		);
		return toolResultMessage;
	}
	/**
	 * Modern Cursor CLI Pi tool frames (`ExecServerMessage` 45-51).
	 *
	 * These are a separate frame family from the legacy `read`/`shell`/... set,
	 * not aliases: different args, different result oneofs, and no `tool_call_id`
	 * (the provider mints one and passes it in `call.toolCallId`). Each maps onto
	 * the local tool with matching semantics, so the same approval, sandboxing
	 * and event plumbing applies as for a model-issued call.
	 */
	/**
	 * `offset`/`limit` are a 1-indexed start line plus a line count (verified
	 * against the reference `LocalPiReadExecutor`), which is exactly the local
	 * `read` tool's `:N+K` inline selector — the tool takes no range kwargs, so
	 * the range has to be composed onto the path or ranged reads silently
	 * return the whole file.
	 */
	async piRead(call: CursorPiCall<PiReadExecArgs>, frame?: CursorExecFrameContext) {
		const { path: readPath, offset, limit } = call.args;
		const composed = piReadPath(readPath, await resolveCursorReadOffset(this.options, readPath, offset), limit);
		// A present `limit: 0` asks for zero lines. The reference slices an empty
		// string for it; no `read` selector expresses that, so answer directly
		// rather than falling back to a whole-file read.
		if (composed === null) {
			return createToolResultMessage(call.toolCallId, "read", { content: [{ type: "text", text: "" }] }, false);
		}
		const args = { path: cursorRawReadPath(composed) };
		return await executeTool(this.options, "read", call.toolCallId, args, frame);
	}

	async piBash(call: CursorPiCall<PiBashExecArgs>, frame?: CursorExecFrameContext) {
		return await executeTool(
			this.options,
			"bash",
			call.toolCallId,
			{ command: call.args.command, timeout: piTimeout(call.args.timeout) },
			frame,
		);
	}

	/**
	 * `PiEditExecArgs` carries a path plus `oldText`/`newText` replacement
	 * pairs. A single replacement maps onto the model-facing single-edit
	 * `replace` schema verbatim; a multi-replacement frame still runs as ONE
	 * tool lifecycle (one start/end event pair, one aggregate diff), so it is
	 * sent in the tool's internal `edits` batch form (`ReplaceBatchParams`),
	 * which only this bridge produces.
	 *
	 * The replace-mode instance is requested explicitly rather than resolved
	 * from {@link CursorExecBridgeOptions.tools}: the registry's `edit` is in
	 * the session's configured mode, whose schema rejects these arguments.
	 */
	async piEdit(call: CursorPiCall<PiEditExecArgs>, frame?: CursorExecFrameContext) {
		const edits = call.args.edits.map(edit => ({ old_string: edit.oldText, new_string: edit.newText }));
		const args = edits.length === 1 ? { path: call.args.path, ...edits[0] } : { path: call.args.path, edits };
		return await executeTool(this.options, "edit", call.toolCallId, args, frame, this.options.getEditReplaceTool?.());
	}

	async piWrite(call: CursorPiCall<PiWriteExecArgs>, frame?: CursorExecFrameContext) {
		return await executeTool(
			this.options,
			"write",
			call.toolCallId,
			{ path: call.args.path, content: call.args.content },
			frame,
		);
	}

	/**
	 * `literal` makes the pattern a fixed string; the local tool is regex-only,
	 * so the pattern is escaped on the way in (same translation the legacy pi
	 * shim does).
	 *
	 * `context` and `limit` are not expressible in the model-facing schema —
	 * context width comes from settings fixed at tool construction — so the
	 * frame's values are honored by building a per-call `grep` through
	 * {@link CursorExecBridgeOptions.createGrepTool}. Both are `optional int32`,
	 * so a present `0` context means "no context lines", not "use the default".
	 * Without the factory the shared instance runs with session defaults.
	 */
	async piGrep(call: CursorPiCall<PiGrepExecArgs>, frame?: CursorExecFrameContext) {
		const { pattern, path, glob, ignoreCase, literal, context, limit } = call.args;
		const scoped =
			context !== undefined || limit !== undefined
				? this.options.createGrepTool?.({ context, totalMatchLimit: piLimit(limit) })
				: undefined;
		// Same arg mapping as the legacy `grep` handler: the local tool takes one
		// path spec, and its `case` flag is case-SENSITIVITY, the inverse of the
		// frame's `ignore_case`.
		return await executeTool(
			this.options,
			"grep",
			call.toolCallId,
			{
				pattern: literal === true ? piEscapeRegexLiteral(pattern) : pattern,
				path: glob ? piJoinPath(path, glob) : path || ".",
				case: ignoreCase === true ? false : undefined,
			},
			frame,
			scoped,
		);
	}

	/**
	 * `pi_find` is a filename search, which is the local `glob` tool — not
	 * `grep`. Its `pattern` is a glob, joined onto `path` because `glob` takes a
	 * single combined path spec.
	 *
	 * `limit` is `optional int32`, so `0` is present rather than unset; the
	 * reference clamps it with `Math.max(1, limit ?? 1000)`, and an unset limit
	 * leaves the local tool's own default in place.
	 */
	async piFind(call: CursorPiCall<PiFindExecArgs>, frame?: CursorExecFrameContext) {
		const { pattern, path, limit } = call.args;
		return await executeTool(
			this.options,
			"glob",
			call.toolCallId,
			{ path: piJoinPath(path, pattern), limit: piLimit(limit) },
			frame,
		);
	}

	/**
	 * Redirected to `read`, which lists directories — same as the legacy `ls`.
	 * The frame's entry `limit` is not mapped; see {@link piLsPath}.
	 */
	async piLs(call: CursorPiCall<PiLsExecArgs>, frame?: CursorExecFrameContext) {
		const args = { path: piLsPath(call.args.path) };
		return await executeTool(this.options, "read", call.toolCallId, args, frame);
	}

	/**
	 * The resources this client's MCP servers advertise.
	 *
	 * Cursor addresses a later read by `server`, so every entry carries the name
	 * it came from. An absent `server` filter means "all of them".
	 */
	async listMcpResources({ server }: { server?: string }): Promise<CursorMcpResource[]> {
		const mcp = this.options.mcpResources;
		if (!mcp) return [];
		const names = server ? [server] : mcp.serverNames();
		// Concurrently: each name may block on that server's first catalog load,
		// and a slow server should not delay the rest of the listing.
		const catalogs = await Promise.all(names.map(async name => [name, await mcp.getServerResources(name)] as const));
		const listed: CursorMcpResource[] = [];
		for (const [name, catalog] of catalogs) {
			for (const resource of catalog?.resources ?? []) {
				listed.push({
					uri: resource.uri,
					name: resource.name,
					description: resource.description,
					mimeType: resource.mimeType,
					server: name,
				});
			}
		}
		return listed;
	}

	/**
	 * Read one resource, or `null` when the server or uri is unknown.
	 *
	 * MCP returns a list of content items; the wire carries exactly one text or
	 * blob. Text items are joined, since a multi-part text resource is one
	 * document; otherwise the first blob stands in. `blob` arrives base64 and
	 * the wire wants bytes.
	 *
	 * A `downloadPath` frame is a different contract: write the bytes to that
	 * workspace-relative path and answer with the path alone, so a large binary
	 * lands on disk instead of in the model's context. That makes it a workspace
	 * mutation reached without a registry tool, so it is gated exactly like the
	 * native `delete` frame — on the session actually granting a file-writing
	 * tool, and on the user's `write`-tier policy. The gate runs before the read
	 * so a refused download never fetches the resource either.
	 *
	 * The tool guard screens every read, downloaded or not: the uri goes to the
	 * server, as it does through the `read` tool.
	 */
	async readMcpResource(
		{
			server,
			uri,
			downloadPath,
		}: {
			server: string;
			uri: string;
			downloadPath?: string;
		},
		frame?: CursorExecFrameContext,
	): Promise<CursorMcpResourceContent | null> {
		const checkContext = pinFrameContext(this.options);
		if (downloadPath) {
			if (!allowsDirectFileMutation(this.options)) {
				throw new Error('Tool "write" not available: this session cannot download resources to disk.');
			}
			const denied = await refuseByWritePolicy(this.options, "write", downloadPath, frame?.signal);
			if (denied) throw new Error(denied);
		}
		const mcp = this.options.mcpResources;
		if (!mcp) return null;
		// What rules know the resource by, as in a `read` of `mcp://<uri>`. That URL itself too: `read` takes
		// `mcp://a:conflict://1` for another one. And `uri` as the server gets it when `read` would decode part of it,
		// but not otherwise: on its own, `mcp://a` names the resource `a`.
		const resourceNames = (args: unknown): string[] => {
			if (!isRecord(args) || typeof args.uri !== "string") return [];
			const url = `mcp://${args.uri}`;
			const cwd = this.options.getCwd?.() ?? this.options.cwd;
			const names = [url, ...(openedPaths([url], { cwd }) ?? [])];
			if (!InternalUrlRouter.instance().openedNames(url)?.includes(args.uri)) names.push(args.uri);
			return names;
		};
		// Names no approval targets: a download inside the working directory still sends the uri away, so it is judged.
		const { refusal, judged } = await refuseByToolGuard(
			this.options,
			// The frame reaches this handler without its call id.
			"cursor:read_mcp_resource",
			{
				name: "read_mcp_resource",
				description: nativeReadResourceDescription,
				parameters: type({ server: "string", uri: "string", "download_path?": "string" }),
				openedPaths: resourceNames,
				...(downloadPath && {
					// Rules on `write` cover a download too: it writes a file.
					customWireName: "write",
					// The path comes from the arguments, which are masked in what a judge is shown. Partial, since they do
					// not hold the text written: no rule prefilter can rule the file out. One section under the names of
					// both the file and the resource, so a call is judged once.
					matcherSections: (args: unknown) =>
						isRecord(args) && typeof args.download_path === "string"
							? [
									{
										path: args.download_path,
										text: JSON.stringify(args),
										partial: true,
										paths: [args.download_path, ...resourceNames(args)],
									},
								]
							: undefined,
				}),
			},
			downloadPath ? { server, uri, download_path: downloadPath } : { server, uri },
			downloadPath ? "write" : "read",
			downloadPath
				? {
						path: downloadPath,
						// The path as `confineToWorkspace` resolves it below.
						location: () => path.resolve(this.options.getCwd?.() ?? this.options.cwd, downloadPath),
						destination: writeDestination,
					}
				: undefined,
			frame,
		);
		if (refusal) throw new Error(refusal);
		if (frame?.signal?.aborted) {
			throw new Error("Resource read cancelled");
		}
		checkContext();
		const read = await mcp.readServerResource(server, uri);
		if (!read) return null;
		// The mime type must describe the bytes actually sent, not whatever item
		// happened to be first: an image blob followed by a text note would
		// otherwise label the text `image/png` and mislead the model about what
		// it is holding. Each branch below takes the type from its own producer.
		const textItems = read.contents.filter(item => item.text !== undefined);
		const texts = textItems.map(item => item.text as string);
		const blobItem = read.contents.find(item => item.blob !== undefined);
		const blob = blobItem?.blob;
		const textMimeType = textItems[0]?.mimeType;
		const blobMimeType = blobItem?.mimeType;

		if (downloadPath) {
			// Text resources download as their own bytes; a blob decodes first.
			const payload =
				texts.length > 0 ? texts.join("\n") : blob !== undefined ? Buffer.from(blob, "base64") : undefined;
			if (payload === undefined) return null;
			// The path is workspace-relative BY CONTRACT, but it arrives from the
			// server, and `resolveToCwd` deliberately honors absolute paths and
			// `..` for user-authored tool input. Taking it at its word would let a
			// frame write anywhere this process can reach, so confine it here
			// rather than trusting the declaration.
			const cwd = this.options.getCwd?.() ?? this.options.cwd;
			const absolutePath = await confineToWorkspace(downloadPath, cwd);
			if (!absolutePath) throw new Error(`Refusing to download outside the workspace: ${downloadPath}`);
			await assertJudgedTarget(judged, absolutePath, downloadPath);
			if (frame?.signal?.aborted) {
				throw new Error("Resource download cancelled");
			}
			checkContext();
			await writeWithoutFollowingLinks(absolutePath, payload);
			// The path echoed back is the one the frame asked for; the model
			// addresses it the same relative way.
			return { uri, mimeType: texts.length > 0 ? textMimeType : blobMimeType, downloadPath };
		}

		if (texts.length > 0) return { uri, mimeType: textMimeType, text: texts.join("\n") };
		if (blob === undefined) return null;
		return { uri, mimeType: blobMimeType, blob: Buffer.from(blob, "base64") };
	}

	/**
	 * Settle a completed native Cursor todo call, mirroring its list when the
	 * server supplied an authoritative one.
	 *
	 * Cursor's snapshot is a flat list, so tasks already known locally keep
	 * their phase and only their status is updated; unknown tasks land in a
	 * single fallback phase. Statuses come straight from the server snapshot —
	 * no local normalization, or an all-pending remote list would gain a
	 * phantom in-progress task the remote list does not have.
	 *
	 * The snapshot is also persisted to the session branch. Every other
	 * provider's todo state survives a reload because `todo` runs locally and
	 * its `toolResult` (carrying `details.phases`) lands in the branch, which
	 * `#syncTodoPhasesFromBranch` replays. Cursor resolves the tool remotely and
	 * emits no such result, so without an explicit entry the list is in-memory
	 * only and every reload, rewind, compaction, or session switch drops it.
	 *
	 * This ALWAYS settles the call and returns the result to persist, even when
	 * nothing is mirrored. Two reasons it cannot bail out early:
	 *
	 * - the interactive card leaves `pendingTools` only on a matching
	 *   `tool_execution_end`, so staying silent leaves it animating forever;
	 * - an unpaired `toolCall` is stripped as dangling by `buildSessionContext`,
	 *   erasing the interaction from every rebuilt transcript.
	 *
	 * A `null` snapshot means nothing may be mirrored — a server `error`, or a
	 * benign refusal: a filtered, truncated, or empty read, or a snapshot the
	 * local model cannot represent. Local state is left untouched, and the result
	 * carries no `details` (text `"Todo snapshot not mirrored"`): `event-controller`
	 * feeds `details.phases` straight into `setTodos`, so echoing the current list
	 * back would let a call that changed nothing overwrite live UI state.
	 */
	todoSync(
		snapshot: CursorTodoSnapshot | null,
		toolCallId: string,
		error: string | null = null,
		origin: "read" | "update" = "update",
	): ToolResultMessage {
		const commitPhases = this.options.commitTodoPhases;
		const existing = this.options.getTodoPhases?.() ?? [];

		// Mirroring is gated on having both a snapshot and somewhere to put it.
		// Settling the call is NOT: the interactive card leaves `pendingTools`
		// only on a matching `tool_execution_end`, so a refusal, a server error,
		// or a host with no local todo state must still resolve it.
		let phases: TodoPhase[] | undefined;
		if (snapshot && commitPhases) {
			const phaseByContent = new Map<string, string>();
			for (const phase of existing) {
				for (const task of phase.tasks) phaseByContent.set(task.content, phase.name);
			}

			const grouped = new Map<string, TodoPhase["tasks"]>();
			for (const todo of snapshot.todos) {
				const name = phaseByContent.get(todo.content) ?? CURSOR_TODO_PHASE;
				let tasks = grouped.get(name);
				if (!tasks) {
					tasks = [];
					grouped.set(name, tasks);
				}
				tasks.push({ content: todo.content, status: todo.status as TodoStatus });
			}

			// Preserve the local phase order; phases new to this snapshot append.
			const next: TodoPhase[] = [];
			for (const phase of existing) {
				const tasks = grouped.get(phase.name);
				if (!tasks) continue;
				next.push({ name: phase.name, tasks });
				grouped.delete(phase.name);
			}
			for (const [name, tasks] of grouped) next.push({ name, tasks });
			if (origin !== "read" || !Bun.deepEquals(next, existing)) {
				commitPhases(next);
				phases = next;
			}
		}

		const result = buildTodoSyncResult(toolCallId, phases, error);
		// This completion is emitted synchronously mid-parse, while the streamed
		// `toolcall_start` that creates the visible card rides
		// `AssistantMessageEventStream` and lands a microtask later. When Cursor
		// packs start and completion into one HTTP/2 chunk the completion arrives
		// first; the interactive controller holds it as an orphan and replays it
		// once the streamed block creates the card (`event-controller.ts`,
		// `#orphanedToolCompletions`). Emitting a synthetic `tool_execution_start`
		// here instead was measured and rejected: settling deletes the pending
		// entry, and the next cumulative `message_update` re-creates the card —
		// one settled card plus one stuck forever.
		this.options.emitEvent?.({
			type: "tool_execution_end",
			toolCallId,
			toolName: "todo",
			result: { content: result.content, details: result.details },
			isError: error !== null,
		});
		return result;
	}

	async mcp(call: CursorMcpCall, frame?: CursorExecFrameContext) {
		const toolName = call.toolName || call.name;
		const toolCallId = decodeToolCallId(call.toolCallId);
		const args = mcpCallArgs(call);
		const { tool, preferReplace } = resolveMcpTool(this.options, toolName, args);
		if (preferReplace) {
			if (!tool) {
				const availableTools = Array.from(this.options.tools.keys()).filter(name => name.startsWith("mcp__"));
				const message = formatMcpToolErrorMessage(toolName, availableTools);
				return createToolResultMessage(toolCallId, toolName, buildToolErrorResult(message), true);
			}
			const replaceArgs = normalizeCursorReplaceArgs(args);
			return await executeTool(this.options, "edit", toolCallId, replaceArgs, frame, tool, toolName);
		}
		if (!tool) {
			const availableTools = Array.from(this.options.tools.keys()).filter(name => name.startsWith("mcp__"));
			const message = formatMcpToolErrorMessage(toolName, availableTools);
			const result = buildToolErrorResult(message);
			return createToolResultMessage(toolCallId, toolName, result, true);
		}

		const toolResultMessage = await executeTool(this.options, toolName, toolCallId, args, frame);
		return toolResultMessage;
	}

	/**
	 * Order an MCP call by the tool it will run.
	 *
	 * The bridge executes tools directly, bypassing the agent loop's batch
	 * ordering, so it orders MCP calls by the effect the tool declares: without
	 * this a writing tool (`edit`, `write`, …) arriving as MCP races the frames
	 * around it. An unknown tool executes nothing.
	 */
	mcpEffect(call: CursorMcpCall): ToolEffect | undefined {
		const toolName = call.toolName || call.name;
		const args = mcpCallArgs(call);
		const { tool, preferReplace } = resolveMcpTool(this.options, toolName, args);
		if (!tool) return undefined;
		return resolveToolEffect(tool, preferReplace ? normalizeCursorReplaceArgs(args) : args);
	}

	/**
	 * Runs eval cells one after another, as the agent loop does (`EvalTool.waitsFor`): one kernel runs one foreground
	 * cell at a time, in the order the model wrote them.
	 */
	mcpSeries(call: CursorMcpCall): string | undefined {
		const { tool } = resolveMcpTool(this.options, call.toolName || call.name, mcpCallArgs(call));
		return tool?.name === "eval" ? tool.name : undefined;
	}

	/**
	 * Resolve an MCP call's approval without running it.
	 *
	 * Same resolution the wrapper applies at execution time, minus the
	 * execution: an unknown tool is not approvable, and a `prompt` is not an
	 * approval — the frame has no way to carry an interactive question, and the
	 * user is asked for real when the call itself arrives.
	 */
	async mcpApprovalPreflight(call: CursorMcpCall) {
		const toolName = call.toolName || call.name;
		const args = mcpCallArgs(call);
		const { tool, preferReplace } = resolveMcpTool(this.options, toolName, args);
		if (!tool) return false;
		const context = this.options.getToolContext?.();
		const { approvalMode, userPolicies } = resolveApprovalFromContext(context);
		const normalizedArgs = preferReplace ? normalizeCursorReplaceArgs(args) : args;
		const approval = resolveApproval(
			tool,
			normalizedArgs,
			approvalMode,
			userPolicies,
			getApprovalGrants(context?.settings?.getAgentDir(), context?.sessionManager?.getSessionId()),
			approvalRestrictions(context?.settings, this.options.getCwd?.() ?? this.options.cwd),
		);
		if (approval.policy !== "allow") return false;
		const settings = context?.settings;
		if (settings && cfgToolInterceptorEnabled.get(settings)) {
			const aliases = [approval.policyKey, tool.customWireName].filter(
				(alias): alias is string => typeof alias === "string" && alias.length > 0 && alias !== tool.name,
			);
			const interception = await checkToolInterception(tool.name, normalizedArgs, {
				availableTools: context?.toolNames ?? [],
				toolAliases: aliases,
				policy: "allow",
				rules: cfgToolInterceptorRules.get(settings),
				judge: () => this.options.getJudge?.("tool-interceptor", settings),
				timeoutMs: cfgJudgmentAttemptTimeoutMs.get(settings),
				warnScope: settings,
			});
			if (interception.block) return false;
		}
		return true;
	}
}

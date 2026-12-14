/**
 * OMP extension exposing exactly one tool, `delegate_to_vibe`, which hands a
 * task to the official Mistral Vibe ACP agent (`vibe-acp`) for one scoped run.
 *
 * Not a model provider: nothing is registered with `registerProvider`, no
 * other OMP tool is exposed to Vibe, and Vibe keeps its own tool loop inside
 * the bounded cwd. Each call starts one `vibe-acp` child with the caller's
 * already-prepared environment, unchanged, and always tears its process tree
 * down. Execute/terminal requests are rejected (see PROTOCOL.md).
 */
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { spawnAgent } from "./process";
import { errorLine } from "./redact";
import { resolveSessionRoot } from "./scope";
import { runSession, type SessionResult } from "./session";
import { DEFAULT_MODEL } from "./policy";

export const TOOL_NAME = "delegate_to_vibe";
const AGENT_BASENAME = "vibe-acp";
/** Upper bound on one delegated run, on top of the caller's abort signal. */
const RUN_TIMEOUT_MS = 15 * 60_000;
const MAX_TASK_BYTES = 256 * 1024;

/** Inputs of one delegation. */
export interface DelegateParams {
	task: string;
	/** Directory for the Vibe session, relative to the OMP session cwd; must stay inside it. */
	cwd?: string;
	model?: string;
	/** Allow in-workspace file writes. */
	write?: boolean;
}

/** Tool arguments arrive untyped (the zod-like schema carries no static type here); check the four fields. */
export function parseDelegateParams(value: unknown): DelegateParams {
	if (typeof value !== "object" || value === null) throw new Error("arguments must be an object");
	const task = "task" in value ? value.task : undefined;
	const cwd = "cwd" in value ? value.cwd : undefined;
	const model = "model" in value ? value.model : undefined;
	const write = "write" in value ? value.write : undefined;
	if (typeof task !== "string") throw new Error("task must be a string");
	if (cwd !== undefined && cwd !== null && typeof cwd !== "string") throw new Error("cwd must be a string");
	if (model !== undefined && model !== null && typeof model !== "string") throw new Error("model must be a string");
	if (write !== undefined && write !== null && typeof write !== "boolean") throw new Error("write must be a boolean");
	return { task, cwd: cwd ?? undefined, model: model ?? undefined, write: write ?? undefined };
}

/** Credential-free summary returned as tool details. */
export interface DelegateDetails {
	outcome: "completed" | "failed" | "timed_out" | "aborted";
	stopReason?: string;
	error?: string;
	sessionId?: string;
	cwd: string;
	model: { requested?: string; status: string; current?: string };
	toolCalls: number;
	permissions: Record<"allow_once" | "reject_once" | "cancelled", number>;
	fileReads: number;
	fileWrites: number;
	refusedFileOps: number;
	refusedRequests: number;
	usage?: SessionResult["usage"];
	context?: SessionResult["context"];
	agentExitCode?: number | null;
}

/** Test seam: the `vibe-acp` executable; the default resolves it on PATH per call. */
export interface VibeExtensionOptions {
	agent?: string;
}

/** Runs one delegation; never spawns before the cwd and task are validated. */
export async function delegateToVibe(
	params: DelegateParams,
	baseCwd: string,
	signal: AbortSignal | undefined,
	options: VibeExtensionOptions = {},
): Promise<{ text: string; details: DelegateDetails; isError: boolean }> {
	const allowedRoot = await resolveSessionRoot(baseCwd, baseCwd);
	const root = await resolveSessionRoot(path.resolve(allowedRoot, params.cwd ?? "."), allowedRoot);
	if (params.task.trim() === "") throw new Error("task is empty");
	if (Buffer.byteLength(params.task) > MAX_TASK_BYTES) throw new Error(`task exceeds ${MAX_TASK_BYTES} bytes`);
	const agent = options.agent ?? Bun.which(AGENT_BASENAME);
	if (!agent || path.basename(agent) !== AGENT_BASENAME) throw new Error(`${AGENT_BASENAME} not found on PATH`);
	signal?.throwIfAborted();

	const timeout = AbortSignal.timeout(RUN_TIMEOUT_MS);
	const child = spawnAgent([agent], { cwd: root });
	let result: SessionResult;
	try {
		result = await runSession(child.stream, {
			root,
			prompt: params.task,
			model: params.model ?? DEFAULT_MODEL,
			allowWrite: params.write === true,
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		});
	} finally {
		await child.terminate();
	}
	const agentExitCode = await child.exited;

	const permissions = { allow_once: 0, reject_once: 0, cancelled: 0 };
	for (const permission of result.permissions) permissions[permission.decision]++;
	const details: DelegateDetails = {
		outcome: result.ok ? "completed" : result.timedOut ? (signal?.aborted ? "aborted" : "timed_out") : "failed",
		stopReason: result.stopReason,
		error: result.ok ? undefined : (result.error ?? `refused stop reason ${result.stopReason ?? "unknown"}`),
		sessionId: result.sessionId,
		cwd: path.relative(allowedRoot, root) || ".",
		model: { requested: result.model.requested, status: result.model.status, current: result.model.current },
		toolCalls: result.toolCalls.length,
		permissions,
		fileReads: result.fs.filter(op => op.allowed && op.op === "read").length,
		fileWrites: result.fs.filter(op => op.allowed && op.op === "write").length,
		refusedFileOps: result.fs.filter(op => !op.allowed).length,
		refusedRequests: result.refused.length,
		usage: result.usage,
		context: result.context,
		agentExitCode,
	};
	const summary = [
		`vibe ${details.outcome}`,
		`stop=${details.stopReason ?? "none"}`,
		`model=${details.model.current ?? "unknown"} (${details.model.status})`,
		`tools=${details.toolCalls}`,
		`permissions allow=${permissions.allow_once} reject=${permissions.reject_once} cancelled=${permissions.cancelled}`,
		`files read=${details.fileReads} written=${details.fileWrites} refused=${details.refusedFileOps}`,
		...(details.error ? [`error: ${details.error}`] : []),
	].join("; ");
	return { text: result.text ? `${result.text}\n\n[${summary}]` : `[${summary}]`, details, isError: !result.ok };
}

/** Builds the extension factory; the default export uses `vibe-acp` from PATH. */
export function createVibeExtension(options: VibeExtensionOptions = {}) {
	return (pi: ExtensionAPI): void => {
		const z = pi.zod;
		pi.registerTool({
			name: TOOL_NAME,
			label: "Delegate to Vibe",
			description:
				"Delegate one basic read/write coding task to the official Mistral Vibe agent over ACP. " +
				"Vibe works only inside the given cwd (default: the session cwd); shell/terminal requests are rejected; " +
				"file writes need write=true. Returns Vibe's final message and a run summary.",
			// `pi.zod` is what the tool runtime accepts at execution; the extension
			// `ToolDefinition` type spells its parameters as the pi-ai schema union, which
			// an omptype schema does not structurally satisfy.
			parameters: z.object({
				task: z.string().describe("Self-contained task for Vibe"),
				cwd: z.string().optional().describe("Directory inside the session cwd to run in"),
				model: z.string().optional().describe(`Vibe model (default: ${DEFAULT_MODEL})`),
				write: z.boolean().optional().describe("Allow Vibe to write files inside cwd"),
			}) as unknown as Parameters<ExtensionAPI["registerTool"]>[0]["parameters"],
			approval: args =>
				typeof args === "object" && args !== null && "write" in args && args.write === true ? "write" : "read",
			async execute(_toolCallId, params, signal, _onUpdate, ctx: ExtensionContext) {
				try {
					const { text, details, isError } = await delegateToVibe(
						parseDelegateParams(params),
						ctx.cwd,
						signal,
						options,
					);
					return { content: [{ type: "text", text }], details, isError };
				} catch (error) {
					return {
						content: [{ type: "text", text: `delegate_to_vibe refused: ${errorLine(error)}` }],
						isError: true,
					};
				}
			},
		});
	};
}

export default createVibeExtension();

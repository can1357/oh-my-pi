/** Staged-action commands, as bash commands (`resolve "<reason>"`) or tools: `resolve`/`reject` apply/discard the pending
 *  preview, `propose` submits the plan; the preview reminder and plan-mode prompt teach the call shape, not the system prompt. */
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult, CustomMessage } from "@oh-my-pi/pi-agent-core";
import { errorMessage, isRecord, prompt } from "@oh-my-pi/pi-utils";
import resolveReminderPrompt from "../prompts/system/resolve-reminder.md" with { type: "text" };
import resolveUnsatisfiedPrompt from "../prompts/system/resolve-unsatisfied.md" with { type: "text" };
import type { Tool, ToolSession } from ".";
import {
	PROPOSE_COMMAND_NAME,
	REJECT_COMMAND_NAME,
	RESOLVE_COMMAND_NAME,
	type ResolveAction,
	type ResolveDetails,
	type ResolveInvocation,
} from "./details/resolve";
import { earlierCalls, everyCall } from "./earlier-calls";
import { createReportIssueTool, isAutoQaEnabled } from "./report-tool-issue";
import { toolCommandCallName, toolCommandDispatches } from "./tool-commands";
import { ToolError } from "./tool-errors";

/** Model-visible banner on a staged preview: its diff matches applied-edit output, so without it the model reads the change as applied. */
export const PREVIEW_PENDING_NOTICE =
	"Staged as a proposal — files NOT modified yet. To apply: `resolve <one-sentence reason>`. To discard: `reject <one-sentence reason>`.";

/** Handler installed by plan mode; `propose` hands it the plan title and its call's abort signal, which closes a pending review. */
export type PlanProposalHandler = (title: string, signal?: AbortSignal) => Promise<AgentToolResult<unknown>>;

type ToolCallLike = { name: string; arguments?: Record<string, unknown> };

interface StagedAction {
	label: string;
	sourceToolName: string;
	apply(reason: string): Promise<AgentToolResult<unknown>>;
	reject?(reason: string): Promise<AgentToolResult<unknown> | undefined>;
}

function isResolutionCommand(name: string | undefined): boolean {
	return name === RESOLVE_COMMAND_NAME || name === REJECT_COMMAND_NAME;
}

/** Whether a tool call runs `resolve` or `reject`, directly or via `bash` (SoftToolRequirement compliance check). */
export function isPreviewResolutionToolCall(toolCall: ToolCallLike): boolean {
	return isResolutionCommand(toolCommandCallName(toolCall) ?? toolCall.name);
}

/** Whether an assistant tool call runs `propose`, directly or as a `bash` command (plan-mode decision detection). */
export function isProposeToolCall(toolCall: ToolCallLike): boolean {
	return (toolCommandCallName(toolCall) ?? toolCall.name) === PROPOSE_COMMAND_NAME;
}

function parseResolveInvocation(value: Record<string, unknown>): ResolveInvocation | undefined {
	const { action, reason } = value;
	return (action === "apply" || action === "discard") && typeof reason === "string" ? { action, reason } : undefined;
}

function parseResolveDetails(value: unknown): ResolveDetails | undefined {
	if (!isRecord(value)) return undefined;
	const invocation = parseResolveInvocation(value);
	if (!invocation) return undefined;
	const { sourceToolName, label } = value;
	return {
		...invocation,
		...(typeof sourceToolName === "string" ? { sourceToolName } : {}),
		...(typeof label === "string" ? { label } : {}),
		...("sourceResultDetails" in value ? { sourceResultDetails: value.sourceResultDetails } : {}),
	};
}

/** Resolution details of a completed `resolve`/`reject`, direct or the last one dispatched by `bash`. */
export function resolveDispatchDetails(toolName: string, result: unknown): ResolveDetails | undefined {
	if (isResolutionCommand(toolName)) return isRecord(result) ? parseResolveDetails(result.details) : undefined;
	for (const dispatch of toolCommandDispatches(toolName, result).toReversed()) {
		if (dispatch.mode !== "execute" || !isResolutionCommand(dispatch.tool)) continue;
		const details = parseResolveDetails(dispatch.inner);
		if (details) return details;
	}
	return undefined;
}

/** Details of a successful `propose`, direct or the last one dispatched by `bash`; `undefined` when no plan was submitted. */
export function proposeDispatchDetails(toolName: string, result: unknown): unknown {
	if (toolName === PROPOSE_COMMAND_NAME) {
		return isRecord(result) && result.isError !== true ? result.details : undefined;
	}
	return toolCommandDispatches(toolName, result).findLast(
		dispatch => dispatch.tool === PROPOSE_COMMAND_NAME && dispatch.mode === "execute" && dispatch.exitCode === 0,
	)?.inner;
}

/** Monotonic suffix making each staged preview's pending-invoker id unique, so stacked previews never clobber one another. */
let pendingPreviewSeq = 0;

/**
 * Register a staged preview's handler as a pending invoker that `resolve`/`reject` dispatch to. Non-forcing:
 * the agent-loop forces a call only if the model declines, so a compliant turn keeps tool_choice and the prompt cache.
 */
export function queueResolveHandler(session: ToolSession, options: StagedAction): void {
	const queue = session.getToolChoiceQueue?.();
	if (!queue) return;
	const { sourceToolName, label } = options;
	const id = `pending-action:${sourceToolName}:${pendingPreviewSeq++}`;
	const onInvoked = async (input: unknown): Promise<AgentToolResult<ResolveDetails>> => {
		const invocation = isRecord(input) ? parseResolveInvocation(input) : undefined;
		if (!invocation) throw new ToolError("Invalid resolution: expected an action and a reason.");
		const { action, reason } = invocation;
		let result: AgentToolResult<unknown> | undefined;
		if (action === "apply") {
			try {
				result = await options.apply(reason);
			} catch (error) {
				// Keep the preview pending under the SAME id so the model can reject or fix-and-retry
				// (e.g. overlapping ast_edit replacements); the rethrow skips the removal below.
				try {
					queue.registerPendingInvoker(id, sourceToolName, onInvoked);
				} catch {
					// Requeue failure must not mask the original apply failure.
				}
				if (error instanceof ToolError) throw error;
				throw new ToolError(`Apply failed: ${errorMessage(error)}`);
			}
		} else {
			result = await options.reject?.(reason);
		}
		// Resolved: consume the staged action exactly once.
		queue.removePendingInvoker(id);
		const details: ResolveDetails = { action, reason, sourceToolName, label };
		if (result == null)
			return { content: [{ type: "text", text: `Discarded: ${label}. Reason: ${reason}` }], details };
		const sourceResult = result.details != null ? { sourceResultDetails: result.details } : {};
		return { ...result, details: { ...details, ...sourceResult } };
	};
	queue.registerPendingInvoker(id, sourceToolName, onInvoked);
}

/** The preview reminder, delivered via `SoftToolRequirement.reminder` as a mid-history append that keeps the cached prefix. */
export function buildResolveReminderMessage(
	session: Pick<ToolSession, "toolCommands">,
	sourceToolName: string,
): CustomMessage {
	const isCommand = session.toolCommands !== undefined;
	const content = prompt.render(resolveReminderPrompt, { toolName: sourceToolName, isCommand, bashToolName: "bash" });
	return {
		role: "custom",
		customType: "resolve-reminder",
		content: content.trim(),
		display: false,
		details: { toolName: sourceToolName },
		attribution: "agent",
		timestamp: Date.now(),
	};
}

/** Skipped-result notice for a `bash` call, made while a preview is pending, whose leading command is not `resolve`/`reject`. */
export function buildResolveUnsatisfiedNotice(toolCall: ToolCallLike, sourceToolName: string): string {
	const invokedCommand = toolCommandCallName(toolCall);
	const vars = { toolName: sourceToolName, transportToolName: toolCall.name, invokedCommand };
	return prompt.render(resolveUnsatisfiedPrompt, vars).trim();
}

function isAgentToolResult(value: unknown): value is AgentToolResult<unknown> {
	return isRecord(value) && Array.isArray(value.content);
}

/** Apply or discard the pending staged action; with nothing pending, discarding succeeds (the end-state holds) and applying fails. */
async function resolvePendingAction(
	session: ToolSession,
	action: ResolveAction,
	rawReason: string,
): Promise<AgentToolResult<unknown>> {
	const reason = rawReason.trim();
	const invoker = session.peekQueueInvoker?.() ?? session.peekPendingInvoker?.();
	if (invoker) {
		const result = await invoker({ action, reason } satisfies ResolveInvocation);
		if (!isAgentToolResult(result)) throw new ToolError("The pending action returned no result.");
		return result;
	}
	session.clearPendingInvokers?.();
	const proposeHint = session.peekPlanProposalHandler?.()
		? ` To submit the plan for approval, use \`${PROPOSE_COMMAND_NAME}\` with its title instead.`
		: "";
	if (action === "apply") {
		throw new ToolError(
			`No pending action to apply — \`${RESOLVE_COMMAND_NAME}\` is only valid while a staged preview is pending.${proposeHint}`,
		);
	}
	const text = `Nothing to reject; no pending action remains.${proposeHint}`;
	return { content: [{ type: "text", text }], details: { action, reason } satisfies ResolveDetails };
}

const reasonSchema = (gerund: string) =>
	type({
		reason: type("string").describe(`One-sentence reason for ${gerund} the pending staged action.`),
		"+": "reject",
	});
const resolveSchema = reasonSchema("applying");
const rejectSchema = reasonSchema("discarding");

const proposeSchema = type({
	title: type("string").describe("Plan slug matching local://<slug>-plan.md."),
	"+": "reject",
});

const COMMAND_TOOL_FLAGS = { strict: true, intent: "omit", approval: "read", isLocalRead: true } as const;
const STAGED_ACTION_TOOLS = [
	{ action: "apply", name: RESOLVE_COMMAND_NAME, label: "Resolve", verb: "Apply", parameters: resolveSchema },
	{ action: "discard", name: REJECT_COMMAND_NAME, label: "Reject", verb: "Discard", parameters: rejectSchema },
] as const;

/** Tools behind the session's single-string special commands: `resolve`, `reject`, `propose`, and `report_issue` under Auto-QA. */
export function specialToolCommands(session: ToolSession): Tool[] {
	const tools: Tool[] = STAGED_ACTION_TOOLS.map(
		({ action, name, label, verb, parameters }): AgentTool<typeof resolveSchema> => ({
			...COMMAND_TOOL_FLAGS,
			name,
			label,
			summary: `${verb} the pending staged action`,
			description: `${verb} the pending staged action (e.g. a tool preview), giving a one-sentence reason.`,
			parameters,
			execute: async (_toolCallId, params) => resolvePendingAction(session, action, params.reason),
		}),
	);
	const propose: AgentTool<typeof proposeSchema> = {
		...COMMAND_TOOL_FLAGS,
		name: PROPOSE_COMMAND_NAME,
		label: "Propose",
		summary: "Submit the plan for approval",
		description:
			"Submit the plan for approval by its <slug> (matching local://<slug>-plan.md). Valid only while plan mode is active.",
		parameters: proposeSchema,
		async execute(_toolCallId, params, signal, _onUpdate, context) {
			// The plan is what this turn produced: everything the model sent before it, its plan write included,
			// lands first (#22180).
			const earlier = earlierCalls(context, signal, everyCall);
			if (earlier) await earlier;
			const handler = session.peekPlanProposalHandler?.();
			if (!handler) {
				throw new ToolError(
					`No plan is awaiting approval — \`${PROPOSE_COMMAND_NAME}\` only accepts a plan title while plan mode is active.`,
				);
			}
			// Plan mode needs the verdict as the calling run's own result: a run backgrounded while the user
			// decides ends the turn undecided, and the agent proposes again (#21296).
			const release = context?.awaitingVerdict?.();
			try {
				return await handler(params.title.trim(), signal);
			} finally {
				release?.();
			}
		},
	};
	tools.push(propose);
	if (isAutoQaEnabled(session.settings)) tools.push(createReportIssueTool(session));
	return tools;
}

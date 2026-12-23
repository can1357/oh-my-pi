import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import type { ApprovalOutcome, ApprovalUI } from "../tools/approval";
import { approvalPromptText } from "../tools/approval-review";
import { ToolAbortError } from "../tools/tool-errors";
import { extractPermissionLocations, PERMISSION_OPTIONS } from "./acp-permission-gate";
import { type PermissionHost, requestPermissionWithSteering } from "./acp-permission-steering";
import type { ClientBridge } from "./client-bridge";
import type { SessionToolsHost } from "./session-tools";

/** Options of an approval that may grant the rest of the session; extension approvals never persist. */
const SESSION_GRANT_OPTIONS = PERMISSION_OPTIONS.filter(option => option.kind !== "reject_always").map(option =>
	option.kind === "allow_always" ? { ...option, name: "Always allow in this session" } : option,
);
const ONCE_OPTIONS = SESSION_GRANT_OPTIONS.filter(option => option.kind !== "allow_always");

/** One tool approval the extension wrapper routes to the ACP client. */
export interface AcpApprovalCall {
	tool: Pick<AgentTool, "name" | "label" | "customWireName" | "approvalTargets">;
	toolCallId: string;
	/** The redacted arguments the approval renders. */
	args: unknown;
	cwd: string;
	/** This session's agent loop dispatched the call, so its start went out under the scheduled name. */
	loopDispatched: boolean;
	/** A handler replaced the input: the published card's title, kind and locations no longer describe it. */
	replacedInput: boolean;
	/** The approval may grant the rest of the session. */
	sessionGrant: boolean;
	sanitizeText?: (text: string) => string;
	signal: AbortSignal | undefined;
	context: Pick<AgentToolContext, "primarySessionToolCall" | "toolCall" | "cursorToolCall"> | undefined;
	/** A card the client had not seen opened: `finish` reports how the call settled. */
	onCardOpened?(finish: (status: "completed" | "failed") => void): void;
}

/** ACP tool approvals of one session: the client's permission card inside the session's steering wait. */
export interface AcpToolApprovals {
	/** Runs `ask` (the approval broker) with the ACP dialog and a signal that a hard abort or user steer aborts. */
	request(
		call: AcpApprovalCall,
		ask: (ui: ApprovalUI, signal: AbortSignal) => Promise<ApprovalOutcome>,
	): Promise<ApprovalOutcome>;
}

/** ACP approvals for `bridge`, or `undefined` when the client cannot answer permission requests. */
export function createAcpToolApprovals(
	host: PermissionHost & Pick<SessionToolsHost, "waitForUser">,
	bridge: ClientBridge,
): AcpToolApprovals | undefined {
	if (!bridge.capabilities.requestPermission || !bridge.requestPermission) return undefined;

	const isPublished = async ({ context, toolCallId, tool, loopDispatched }: AcpApprovalCall): Promise<boolean> => {
		if (!context?.primarySessionToolCall || !bridge.isToolCallPublished) return false;
		const scheduled = context.toolCall?.toolCalls[context.toolCall.index];
		const cursorCall = context.cursorToolCall;
		const emittedName =
			loopDispatched && scheduled?.id === toolCallId
				? scheduled.name
				: cursorCall?.id === toolCallId && cursorCall.resolvedName === tool.name
					? cursorCall.name
					: undefined;
		return await bridge.isToolCallPublished(toolCallId, tool.name, tool.customWireName, emittedName);
	};

	const dialog = (call: AcpApprovalCall): ApprovalUI => ({
		// `presentApproval` prefers `approve`; ACP has no free-form choice list.
		select: async () => undefined,
		approve: (prompt, dialogOptions) =>
			host.waitForUser(async () => {
				// The broker aborts this on a hard abort, a superseding steer, or an extension's answer.
				const signal = dialogOptions?.signal;
				const options = call.sessionGrant ? SESSION_GRANT_OPTIONS : ONCE_OPTIONS;
				const published = await isPublished(call);
				// An unpublished call may reuse an ID from an earlier, completed card.
				const toolCallId = published ? call.toolCallId : `omp-side:${crypto.randomUUID()}`;
				const ownCard = !published || call.replacedInput;
				const label = call.tool.label || call.tool.name;
				const locations = call.tool.approvalTargets
					? extractPermissionLocations(call.args, call.cwd, call.tool.approvalTargets(call.args))
					: published && ownCard
						? []
						: undefined;
				if (!published && !signal?.aborted) {
					call.onCardOpened?.(status => {
						bridge.finishPermissionToolCall?.(toolCallId, status).catch(error => {
							logger.warn("Failed to finish ACP permission-only tool call", {
								toolCallId,
								error: String(error),
							});
						});
					});
				}
				const answer = await bridge.requestPermission!(
					{
						toolCallId,
						status: "pending",
						rawInput: call.args,
						...(ownCard ? { title: call.sanitizeText?.(label) ?? label, kind: "other" } : {}),
						...(ownCard || prompt.review !== undefined
							? { content: [{ type: "content", content: { type: "text", text: approvalPromptText(prompt) } }] }
							: {}),
						...(locations ? { locations } : {}),
					},
					options,
					signal,
				);
				if (answer.outcome !== "selected") throw new ToolAbortError("Permission request cancelled");
				const kind = options.find(option => option.optionId === answer.optionId)?.kind;
				return kind === "allow_once" ? "once" : kind === "allow_always" ? "session" : "deny";
			}),
	});

	return {
		request: (call, ask) =>
			requestPermissionWithSteering(host, call.signal, call.context, signal => ask(dialog(call), signal)),
	};
}

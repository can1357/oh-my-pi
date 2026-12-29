import type { AgentTool, AgentToolContext, AgentToolResult, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { EditTarget } from "@oh-my-pi/pi-natives";
import type { CustomToolContext } from "../extensibility/custom-tools/types";
import type { ToolCallGuard } from "../extensibility/extensions/runner";
import type { ExtensionUIContext } from "../extensibility/extensions/types";
import type { ApprovalBroker } from "./approval";
import type { JudgeFiles } from "./earlier-calls";
import { trackUserWaits, type UserWaitTracker } from "../extensibility/extensions/user-wait";
import type { CalledToolShaper } from "../spotlight";

export interface ToolSecretBoundary {
	prepareArguments(args: Record<string, unknown>, toolName: string): Record<string, unknown>;
	sanitizeArguments(args: Record<string, unknown>, toolName: string): Record<string, unknown>;
	transformResult(result: AgentToolResult<unknown>, toolName: string): AgentToolResult<unknown>;
	/** Pass `update` to `deliver` as {@link transformResult} would; downstream redaction inside `deliver` may reuse this pass. */
	deliverUpdate(
		update: AgentToolResult<unknown>,
		toolName: string,
		deliver: (update: AgentToolResult<unknown>) => void,
	): void;
	sanitizeText(text: string): string;
}

/** Where a call the model did not send itself comes from: the model's call at the top, and every call in between. */
export interface ToolCallOrigin {
	/** The batch of the message that holds the model's call; that call's own id when it has none (Cursor ran it). */
	batchId: string;
	/** The enclosing calls, outermost first. */
	callers: readonly string[];
	/** Waits for the calls of that message before the model's call, for a check of this one that must see what they did. */
	earlierSettled?: ToolCallContext["earlierSettled"];
}

/** The parts of a tool context that place its call in the model's message. */
export type MessagePlace = Pick<AgentToolContext, "origin" | "toolCall" | "cursorToolCall" | "earlierSettled">;

/**
 * How a call running under `context` waits for the earlier calls of the model's message: by its own place in the
 * batch, its place among a Cursor run's calls, that of the model's call it runs for, or as a custom tool was told.
 */
export function messageEarlierSettled(context: MessagePlace | undefined): ToolCallContext["earlierSettled"] {
	return (
		context?.toolCall?.earlierSettled ??
		context?.cursorToolCall?.earlierSettled ??
		context?.origin?.earlierSettled ??
		context?.earlierSettled
	);
}

/** The origin of the calls that `toolCallId`, itself running under `context`, makes. */
export function nestedCallOrigin(context: MessagePlace | undefined, toolCallId: string): ToolCallOrigin {
	const origin = context?.origin;
	return {
		batchId: origin?.batchId ?? context?.toolCall?.batchId ?? toolCallId,
		callers: origin ? [...origin.callers, toolCallId] : [toolCallId],
		earlierSettled: origin ? origin.earlierSettled : messageEarlierSettled(context),
	};
}

/**
 * The name the model's call `toolCallId` is recorded under when Cursor runs `tool` for it by another name, as `write`
 * for its native StrReplace (`edit`); undefined for any other call.
 */
export function cursorCalledName(
	context: Pick<AgentToolContext, "cursorToolCall"> | undefined,
	toolCallId: string | undefined,
	tool: Pick<AgentTool, "name" | "customWireName">,
): string | undefined {
	const call = context?.cursorToolCall;
	if (!call || call.id !== toolCallId) return undefined;
	const { calledName } = call;
	return calledName === tool.name || calledName === tool.customWireName ? undefined : calledName;
}

declare module "@oh-my-pi/pi-agent-core" {
	interface AgentToolContext extends CustomToolContext {
		ui?: ExtensionUIContext;
		hasUI?: boolean;
		toolNames?: string[];
		toolCall?: ToolCallContext;
		/** The tool call belongs to this session's primary agent loop. */
		primarySessionToolCall?: boolean;
		/**
		 * Cursor bridge identity of the selected call, including its emitted spelling. `calledName` is the name the
		 * model's call is recorded under, which can be another tool's than the one that runs.
		 */
		cursorToolCall?: {
			id: string;
			name: string;
			resolvedName: string;
			calledName: string;
			/** Waits for every call the model issued before this one; the run already started it after those it depends on. */
			earlierSettled?(): Promise<void> | undefined;
		};
		/** Called right before a tool asks the user for approval. */
		onApprovalPrompt?(): void;
		/**
		 * Called when a tool's approval dialog opens: the calling run's deadline pauses, since the user's
		 * time is not the run's, until the returned release runs as the approval settles.
		 */
		awaitingApproval?(): () => void;
		/**
		 * Called when a tool waits on a user's verdict that the calling run must return in its own
		 * result (`propose` in plan mode): a call waiting on the run keeps it in the foreground until
		 * the returned release runs. Absent when nothing would background the run.
		 */
		awaitingVerdict?(): () => void;
		/** Set when no approval prompt may open: a call that would need one fails, saying why (a reason clause). */
		approvalUnavailable?: string;
		/** Arguments an ACP client approved: tier and explicit prompts are skipped while the input stays equal. */
		acpApprovedArgs?: unknown;
		/** The user approved `acpApprovedArgs` in a permission dialog for this call, not through a remembered answer. */
		acpPrompted?: boolean;
		/** The tool guard of the agent making the call: the session's own, or that of an advisor or side turn. */
		toolGuard?: ToolCallGuard;
		/** The files a rule gate judged this very call on: it writes to no other, and searches for none. */
		judgedTargets?: EditTarget[];
		/** Set for a tool that finds the files it changes while it runs; it changes none this rejects. */
		judgeFiles?: JudgeFiles;
		/** Reports the approval tier resolved after an extension rewrites a tool command's input, so dispatch metadata describes the input that ran. */
		toolCommandTierResolved?(tier: "read" | "write" | "exec"): void;
		/** Set only after an interactive prompt approves provider computer safety checks. */
		providerSafetyApproved?: boolean;
		/** Cursor exec bridge: `:raw` reads still return images as images, not decoded bytes Cursor rejects (#15630). */
		rawImages?: boolean;
		/** A program consumes the result (eval's tool bridge, tool commands): no artifact spill or display notices; `:raw` and web URLs read whole. */
		programmatic?: boolean;
		/** Cursor's own read for a native StrReplace, whose write frame follows as the same call of the model's. */
		cursorEditRead?: boolean;
		/** Enclosing eval or `bash` invocation for a host-dispatched session tool. */
		parentToolCallId?: string;
		/**
		 * The calls this one runs for (an extension tool that delegates to a built-in included) and the message they
		 * start in; unset for a call the model sent itself.
		 */
		origin?: ToolCallOrigin;
		/** Spotlight experiment: shapes the final result of each of the agent's own calls. */
		spotlightShape?: CalledToolShaper;
		/** The session's open approvals, so a tool's own prompt (an eval prelude's) can be answered by an extension. */
		approvalBroker?: ApprovalBroker;
		toolSecrets?: ToolSecretBoundary;
	}
}

/** What every tool context of a session starts from: the custom-tool context and the session-wide hooks. */
export type ToolBaseContext = CustomToolContext &
	Pick<AgentToolContext, "spotlightShape" | "approvalBroker" | "toolGuard" | "toolSecrets">;

/**
 * Pins the session and working directory a call starts in. The returned check throws once either changed: what policy
 * and the tool guard allowed in one never runs in another, as in `ExtensionToolWrapper`.
 */
export function pinCallContext(
	sessions: Pick<CustomToolContext["sessionManager"], "getSessionId" | "continuesSession"> | undefined,
	getCwd: () => string,
): () => void {
	const sessionId = sessions?.getSessionId();
	const cwd = getCwd();
	return () => {
		const sameSession = sessionId === undefined || sessions?.continuesSession(sessionId);
		if (!sameSession || cwd !== getCwd()) {
			throw new Error("Session or working directory changed before the tool could run");
		}
	};
}

export class ToolContextStore {
	#uiContext: ExtensionUIContext | undefined;
	#hasUI = false;
	#toolNames: string[] = [];

	constructor(
		private readonly getBaseContext: () => ToolBaseContext,
		/** Runs each dialog a tool opens (`ask`, eval prelude approvals, computer control) as a wait for the user. */
		private readonly trackUserWait?: UserWaitTracker,
	) {}

	/** `primarySessionToolCall` marks calls of the session's own agent loop, not its advisors or side loops. */
	getContext(toolCall?: ToolCallContext, primarySessionToolCall?: boolean): AgentToolContext {
		return {
			...this.getBaseContext(),
			ui: this.#uiContext,
			hasUI: this.#hasUI,
			toolNames: this.#toolNames,
			toolCall,
			primarySessionToolCall,
			// Direct (non-loop) executors such as the Cursor bridge install their own sink.
			addAdditionalContext: toolCall?.addAdditionalContext,
		};
	}

	setUIContext(uiContext: ExtensionUIContext, hasUI: boolean): void {
		this.#uiContext = this.trackUserWait ? trackUserWaits(uiContext, this.trackUserWait) : uiContext;
		this.#hasUI = hasUI;
	}

	setToolNames(names: string[]): void {
		this.#toolNames = names;
	}
}

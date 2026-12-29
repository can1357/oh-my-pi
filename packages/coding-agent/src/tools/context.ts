import type { AgentToolContext, AgentToolResult, ToolCallContext } from "@oh-my-pi/pi-agent-core";
import type { CustomToolContext } from "../extensibility/custom-tools/types";
import type { ToolCallGuard } from "../extensibility/extensions/runner";
import type { ExtensionUIContext } from "../extensibility/extensions/types";
import type { ApprovalBroker } from "./approval";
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

declare module "@oh-my-pi/pi-agent-core" {
	interface AgentToolContext extends CustomToolContext {
		ui?: ExtensionUIContext;
		hasUI?: boolean;
		toolNames?: string[];
		toolCall?: ToolCallContext;
		/** The tool call belongs to this session's primary agent loop. */
		primarySessionToolCall?: boolean;
		/** Cursor bridge identity of the selected call, including its emitted spelling. */
		cursorToolCall?: { id: string; name: string; resolvedName: string };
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
		/** Reports the approval tier resolved after an extension rewrites a tool command's input, so dispatch metadata describes the input that ran. */
		toolCommandTierResolved?(tier: "read" | "write" | "exec"): void;
		/** Set only after an interactive prompt approves provider computer safety checks. */
		providerSafetyApproved?: boolean;
		/** Cursor exec bridge: `:raw` reads still return images as images, not decoded bytes Cursor rejects (#15630). */
		rawImages?: boolean;
		/** A program consumes the result (eval's tool bridge, tool commands): no artifact spill or display notices; `:raw` and web URLs read whole. */
		programmatic?: boolean;
		/** Enclosing eval or `bash` invocation for a host-dispatched session tool. */
		parentToolCallId?: string;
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

import type { AgentMessage, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import type { AiuTotals } from "../session/aiu-billing";

/** Identity of the ambient main session in the agent roster. */
export const MAIN_AGENT_ID = "Main";

/** Lifecycle state shown in the roster. */
export type AgentStatus = "running" | "idle" | "parked" | "aborted";

/** Usage summary consumed by the roster and inspector. */
export interface AgentMetricsSummary {
	tokens: number;
	requests: number;
	tools: number;
	cost: number;
	durationMs: number;
	durationKind?: "active" | "span" | "unknown";
	contextTokens?: number;
	contextWindow?: number;
}

/** Where an agent runs when not in this process, as the extension that runs it reports it (`ctx.startAgent`). */
export interface AgentExecution {
	/** Machine or host label. */
	host?: string;
	/** Its job id on that host. */
	jobId?: string;
	/** Its session id on that host. */
	sessionId?: string;
	/** When it started there, as epoch milliseconds. */
	startedAt?: number;
	/** When it finished there, as epoch milliseconds. */
	finishedAt?: number;
}

/** Live session data and actions used by the agent hub. */
export interface AgentHubSession {
	readonly thinkingLevel: ThinkingLevel | undefined;
	readonly model: Model | undefined;
	readonly servingModel?: { selector: string; isFallback: boolean; picked?: { selector: string } };
	readonly agent?: { state: { messages: AgentMessage[] } };
	/** Existing session ledger includes off-transcript model usage and nested-task attribution. */
	readonly sessionManager?: {
		getUsageStatistics(): { cost: number; subagentCost: number; aiuNano?: number; aiuUnknownCalls?: number };
	};
	getSessionStats(): {
		tokens: { input: number; output: number; cacheWrite: number };
		assistantMessages: number;
		toolCalls: number;
		cost: number;
		contextUsage?: { tokens: number; contextWindow: number } | null;
	};
	abort(options?: { reason?: string }): Promise<void>;
}

/** Structural view of an agent-registry record. */
export interface AgentRecordLike {
	id: string;
	displayName: string;
	kind: "main" | "sub" | "advisor";
	parentId?: string;
	status: AgentStatus;
	session: AgentHubSession | null;
	sessionFile: string | null;
	/** Driven by an extension that runs it elsewhere: no local session to focus or revive. */
	runsElsewhere?: true;
	createdAt: number;
	lastActivity: number;
	activity?: string;
	history?: {
		agent?: string;
		modelRole?: string;
		resolvedModel?: string;
		resolvedModelIsFallback?: boolean;
		metrics?: AgentMetricsSummary;
		/** Cumulative own-session assistant and model_usage cost, excluding nested task results. */
		directCost?: number;
		/** Cumulative own-session AI credits, counted where calls are recorded (assistant messages, model_usage). */
		directAiu?: AiuTotals;
		readOnly?: boolean;
		/** Id of the main session whose subagent tree this agent belongs to; scopes the roster to that session. */
		rootSessionId?: string;
		outputPath?: string;
		patchPath?: string;
		branchName?: string;
		nestedPatchPaths?: string[];
		/** Where it ran, when an extension runs it elsewhere. */
		execution?: AgentExecution;
	};
	lifecycle?: { responseAt?: number; acceptedAt?: number; terminalAt?: number };
}

/** Registry operations needed to display a live roster. */
export interface AgentHubRegistry<TRecord extends AgentRecordLike = AgentRecordLike> {
	list(): readonly TRecord[];
	get(id: string): TRecord | undefined;
	onChange(listener: () => void): () => void;
}

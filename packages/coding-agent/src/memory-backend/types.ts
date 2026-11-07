/**
 * Memory backend abstraction.
 *
 * Backends are mutually exclusive — `await resolveMemoryBackend(settings)` returns
 * exactly one. Implementations MUST be self-contained: they own the per-session
 * state they create in `start()` and tear it down on `clear()`.
 */

import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import type { HindsightSessionStateApi } from "../hindsight/state";
import type { MnemopiSessionStateApi } from "../mnemopi/state";
import type { AgentSession } from "../session/agent-session";
import type { SessionManager } from "../session/session-manager";

export type MemoryBackendId = "off" | "local" | "hindsight" | "mnemopi" | "sharpshooter";

export interface MemoryBackendStatus {
	backend: MemoryBackendId;
	active: boolean;
	writable: boolean;
	searchable: boolean;
	scope?: string;
	retainBank?: string;
	recallBanks?: string[];
	workingCount?: number;
	episodicCount?: number;
	tripleCount?: number;
	lastMemory?: string;
	lastRecall?: boolean;
	database?: string;
	message?: string;
	error?: string;
}

export interface MemoryBackendSearchOptions {
	limit?: number;
	/** Best-effort abort signal. Backends may only observe it before/after an underlying recall call. */
	signal?: AbortSignal;
}

export interface MemoryBackendSearchItem {
	id?: string;
	content: string;
	source?: string;
	timestamp?: string;
	score?: number;
}

export interface MemoryBackendSearchResult {
	backend: MemoryBackendId;
	query: string;
	count: number;
	items: MemoryBackendSearchItem[];
	message?: string;
}

export interface MemoryBackendSaveInput {
	content: string;
	context?: string;
	source?: string;
	importance?: number;
}

export interface MemoryBackendSaveResult {
	backend: MemoryBackendId;
	stored: number;
	ids?: string[];
	queued?: boolean;
	message?: string;
}

export interface MemoryBackendOperationContext {
	agentDir: string;
	cwd: string;
	session?: AgentSession;
}

/**
 * The memory block staged for a session's prompt, and the commit that records
 * it.
 */
export interface PendingInstructionsCommit {
	/**
	 * The callback that records the staged memory block in the transcript once
	 * the prompt carrying it commits, or `undefined` when the prompt does not
	 * carry it.
	 *
	 * A prompt that replaced the staged block — an override that dropped it, or
	 * an empty prompt — cancels the staging: the transcript must not claim a
	 * memory block the session never sent, and the next build reads the
	 * current memory state instead of the rejected one.
	 */
	commit(promptParts: readonly string[]): (() => void) | undefined;
}

export interface MemoryRuntimeContext {
	status(): Promise<MemoryBackendStatus>;
	search(query: string, options?: MemoryBackendSearchOptions): Promise<MemoryBackendSearchResult>;
	save(input: string | MemoryBackendSaveInput): Promise<MemoryBackendSaveResult>;
}

export interface MemoryBackendStartOptions {
	session: AgentSession;
	settings: Settings;
	modelRegistry: ModelRegistry;
	agentDir: string;
	taskDepth: number;
	parentHindsightSessionState?: HindsightSessionStateApi;
	parentMnemopiSessionState?: MnemopiSessionStateApi;
}

/** A successful recall, including an empty result, staged until user-turn delivery. */
export interface MemoryPromptPreparation {
	context?: string;
	/**
	 * Model-facing note delivered with this turn's user message, e.g. what changed in the
	 * memories a reused recall holds. Persisted in the transcript as a hidden custom message
	 * whose `details` carry the backend's bookkeeping, so both land only once delivered.
	 */
	notice?: { content: string; details: unknown };
	/** Commit synchronously after delivery validation; false rejects lost ownership without state writes. */
	commit(): boolean;
}

export interface MemoryBackend {
	readonly id: MemoryBackendId;

	/**
	 * Wire any background work or session subscriptions for this backend.
	 *
	 * Called once per agent session at startup. Implementations MUST be
	 * non-throwing: failures should be logged and swallowed so a misconfigured
	 * memory backend cannot break the agent loop.
	 */
	start(options: MemoryBackendStartOptions): void | Promise<void>;

	/**
	 * Markdown injected as the system-prompt append section.
	 * Returned on every prompt rebuild via `refreshBaseSystemPrompt()`.
	 * `cwd` is the session's project directory and selects project-scoped memory.
	 * `taskDepth` is the session's task recursion depth (0 or absent for a top-level
	 * session). The first rebuild runs before `start`, so a backend whose instructions
	 * differ for a subagent reads it here, not from its own session state.
	 * `sessionManager` is the transcript the prompt is built for; the SDK passes
	 * it even for the initial prompt, which is built before the session exists, so a
	 * backend that records per-session state can resume it from the session file.
	 */
	buildDeveloperInstructions(
		agentDir: string,
		cwd: string,
		settings: Settings,
		session?: AgentSession,
		taskDepth?: number,
		sessionManager?: SessionManager,
	): Promise<string | undefined>;

	/**
	 * The memory block staged by the last `buildDeveloperInstructions` call for
	 * `sessionManager`, and the commit that records it.
	 *
	 * `undefined` when nothing is staged.
	 */
	pendingInstructionsCommit?(sessionManager: SessionManager): PendingInstructionsCommit | undefined;

	/** Wipe all persisted state for this backend (slash `/memory clear`). */
	clear(agentDir: string, cwd: string, session?: AgentSession): Promise<void>;

	/** Force consolidation/retain to happen now (slash `/memory enqueue`). */
	enqueue(agentDir: string, cwd: string, session?: AgentSession): Promise<void>;

	/** Structured state for UI, slash commands, and extensions. */
	status?(context: MemoryBackendOperationContext): Promise<MemoryBackendStatus>;

	/** Explicit user-facing semantic/lexical search. */
	search?(
		context: MemoryBackendOperationContext,
		query: string,
		options?: MemoryBackendSearchOptions,
	): Promise<MemoryBackendSearchResult>;

	/** Explicit user-facing save operation. */
	save?(context: MemoryBackendOperationContext, input: MemoryBackendSaveInput): Promise<MemoryBackendSaveResult>;

	/** Render backend-specific memory statistics as markdown (`/memory stats`). */
	stats?(agentDir: string, cwd: string, session?: AgentSession): Promise<string | undefined>;

	/** Render backend-specific memory diagnostics as markdown (`/memory diagnose`). */
	diagnose?(agentDir: string, cwd: string, session?: AgentSession): Promise<string | undefined>;
	/** Render pending deltas awaiting consolidation (`/memory queue`). */
	queuePreview?(context: MemoryBackendOperationContext): Promise<string | undefined>;
	/**
	 * Optional hook to inject a backend-specific block into the current turn's
	 * system prompt before the agent starts generating.
	 *
	 * This is the only place a backend can affect the very first answer of a
	 * fresh session. Context is appended to the winning base prompt at delivery;
	 * commit publishes the cached snippet and first-turn consumption together.
	 * Return undefined when the turn should not count as the first one (ineligible or
	 * cancelled); a context-less preparation consumes the turn without changing the prompt.
	 */
	beforeAgentStartPrompt?(
		session: AgentSession,
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined>;

	/**
	 * Optional hook to splice extra context into a compaction summarization.
	 *
	 * Called from the compaction call site before the LLM summary is requested.
	 * Returning a string appends one entry to the compaction's `extraContext`
	 * list (which becomes part of the summarization prompt). Return `undefined`
	 * to inject nothing — the local backend takes this branch because its
	 * summary is already part of the system prompt. `signal` aborts when the
	 * compaction pass is cancelled or superseded.
	 */
	preCompactionContext?(
		messages: AgentMessage[],
		settings: Settings,
		session?: AgentSession,
		signal?: AbortSignal,
	): Promise<string | undefined>;

	/**
	 * Optional hook to apply live edits to this backend's own `<id>.*` settings
	 * (`changed` lists them) in a running top-level session. When omitted, the
	 * session re-applies the whole backend (`applyMemoryBackend`), which rebuilds
	 * its runtime state, memory tools, and prompt from the current settings.
	 */
	applySettings?(session: AgentSession, changed: readonly string[]): Promise<void>;
}

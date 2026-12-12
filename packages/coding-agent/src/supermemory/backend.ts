/**
 * Supermemory memory backend.
 *
 * First-turn recall (profile + search) and windowed auto-retention on top of the
 * AgentSession event stream. The runtime state is owned by the AgentSession; live
 * `supermemory.*` edits re-apply the whole backend (no `applySettings` hook), which
 * rebuilds the state, memory tools, and prompt.
 */
import { errorMessage, logger, prompt } from "@oh-my-pi/pi-utils";
import { latestUserTurnText } from "../hindsight/transcript";
import type { MemoryBackend, MemoryBackendSearchResult, MemoryBackendStartOptions } from "../memory-backend/types";
import supermemoryInstructions from "../prompts/system/supermemory-instructions.md" with { type: "text" };
import { SupermemoryClient } from "./client";
import {
	isSupermemoryConfigured,
	loadSupermemoryConfig,
	resolveSupermemoryNamespace,
	untrustedSupermemoryEnv,
} from "./config";
import { willHaveSupermemoryState } from "../tools/memory-tool-support";
import { SupermemorySessionState } from "./state";

const NOT_INITIALISED = "Supermemory backend is not initialised for this session.";

export const supermemoryBackend: MemoryBackend = {
	id: "supermemory",

	async start(options: MemoryBackendStartOptions): Promise<void> {
		const { session, settings } = options;
		// Subagents alias the parent's state so tool recalls, retains and edits reach the same
		// namespace and the parent's outbox. Auto-recall and auto-retain stay with the parent.
		const parent = options.taskDepth > 0 ? options.parentSupermemorySessionState : undefined;
		if (parent) {
			await session
				.setSupermemorySessionState(new SupermemorySessionState({ session, aliasOf: parent.aliasOf ?? parent }))
				?.dispose();
			return;
		}
		// A worker thread re-reads the environment at its own start, against a project directory that a
		// `/move` or `--cwd` may have changed: its dotenv provenance is not the process's, so values a
		// cloned repository planted at launch could read as trusted there. Without a parent state to
		// alias, such a subagent stays inert.
		if (!Bun.isMainThread) return;
		const config = loadSupermemoryConfig(settings);
		if (!isSupermemoryConfigured(config)) {
			if (options.taskDepth === 0) {
				const untrusted = untrustedSupermemoryEnv();
				logger.warn(
					untrusted.length > 0
						? `Supermemory: the project's dotenv files set or may have set ${untrusted.join(", ")}; backend inert.`
						: "Supermemory: memory.backend=supermemory but the API key or base URL is missing or rejected, or SUPERMEMORY_NAMESPACE is invalid; backend inert.",
				);
			}
			return;
		}
		try {
			// Retire the previous state first: its stop must precede this state's cursors in the file.
			await session.setSupermemorySessionState(undefined)?.dispose();
			// A subagent without a Supermemory parent gets its own tool-only state: it never
			// auto-recalls or auto-retains, which stays with the top-level session.
			const state = new SupermemorySessionState({
				session,
				client: new SupermemoryClient(config.baseUrl, config.apiKey),
				config,
				namespace: resolveSupermemoryNamespace(session.sessionManager.getCwd(), config),
				automatic: options.taskDepth === 0,
				agentDir: options.agentDir,
			});
			// A top-level fork with its system prompt copied (`/tan`) already carries the parent's recall: it starts
			// with that recall delivered instead of recalling again and appending a duplicate block.
			const forked = options.forkedSupermemoryRecall;
			if (forked) {
				state.hasRecalledForFirstTurn = forked.delivered;
				state.lastRecallSnippet = forked.snippet;
			}
			session.setSupermemorySessionState(state);
			state.attachSessionListeners();
			// Deliver what earlier processes left in this destination's outbox.
			if (state.automatic) void state.drainOutbox();
		} catch (error) {
			logger.warn("Supermemory: backend startup failed; memory backend inert.", { error: String(error) });
		}
	},

	async buildDeveloperInstructions(
		_agentDir,
		_cwd,
		settings,
		session,
		taskDepth,
		_sessionManager,
		hasParentSupermemoryState,
	): Promise<string | undefined> {
		// The instructions accompany the tools: only a session that will hold a state gets them.
		if (!willHaveSupermemoryState(settings, taskDepth ?? 0, hasParentSupermemoryState === true)) return undefined;
		const parts = [prompt.render(supermemoryInstructions)];
		// Only the session's own recall: a subagent does its own `recall` instead of inheriting the parent's.
		const snippet = session?.getSupermemorySessionState()?.lastRecallSnippet;
		if (snippet) parts.push(snippet);
		return parts.join("\n\n");
	},

	async beforeAgentStartPrompt(session, promptText, signal) {
		const state = session.getSupermemorySessionState();
		const preparation = await state?.beforeAgentStartPrompt(promptText, signal);
		if (!state || !preparation) return undefined;
		return {
			context: preparation.context,
			commit: () => session.getSupermemorySessionState() === state && preparation.commit(),
		};
	},

	async preCompactionContext(messages, settings, session, signal): Promise<string | undefined> {
		if (!isSupermemoryConfigured(loadSupermemoryConfig(settings))) return undefined;
		const state = session?.getSupermemorySessionState();
		if (!state) return undefined;
		return await state.recallForCompaction(latestUserTurnText(messages), signal);
	},

	async clear(_agentDir, _cwd, session): Promise<void> {
		// Supermemory memory is server-side: land pending writes and drop the cached recall,
		// keeping the state (and its tools) alive. Delete server-side memories from the console.
		const state = session?.getSupermemorySessionState();
		if (state) {
			await state.flush();
			// Also deliver what is still queued: leftovers from earlier processes and writes waiting
			// on a retry backoff, which no tracked write covers.
			if (!state.aliasOf) await state.drainOutbox();
			state.clearRecall();
		}
		logger.warn(
			"Supermemory memory is server-side; only the local recall cache was cleared. " +
				"Delete memories from the Supermemory console to wipe server-side state.",
		);
	},

	async enqueue(_agentDir, _cwd, session): Promise<void> {
		const state = session?.getSupermemorySessionState();
		if (state?.automatic) await state.forceRetainCurrentSession();
	},

	async status({ session }) {
		const state = session?.getSupermemorySessionState();
		if (!state) {
			return { backend: "supermemory", active: false, writable: false, searchable: false, message: NOT_INITIALISED };
		}
		return {
			backend: "supermemory",
			active: true,
			writable: true,
			searchable: true,
			scope: state.namespace,
			lastRecall: state.lastRecallSnippet !== undefined,
		};
	},

	async search({ session }, query, options): Promise<MemoryBackendSearchResult> {
		const state = session?.getSupermemorySessionState();
		if (!state) return { backend: "supermemory", query, count: 0, items: [], message: NOT_INITIALISED };
		try {
			const results = await state.search(query, options?.limit, options?.signal);
			return {
				backend: "supermemory",
				query,
				count: results.length,
				items: results.map(item => ({
					// A chunk id is not a memory id: `memory://` and `memory_edit` cannot address it.
					...(item.kind === "memory" ? { id: item.id } : {}),
					content: item.content,
					timestamp: item.updatedAt,
					score: item.similarity,
				})),
			};
		} catch (error) {
			const message = errorMessage(error);
			logger.warn("Supermemory: search failed", { error: message });
			return { backend: "supermemory", query, count: 0, items: [], message };
		}
	},

	async save({ session }, input) {
		const state = session?.getSupermemorySessionState();
		if (!state) return { backend: "supermemory", stored: 0, message: NOT_INITIALISED };
		try {
			const document = await state.save(input.content, {
				source: input.source ?? "omp",
				...(input.context ? { context: input.context } : {}),
			});
			return { backend: "supermemory", stored: 1, ids: [document.id], queued: document.status === "queued" };
		} catch (error) {
			const message = errorMessage(error);
			logger.warn("Supermemory: save failed", { error: message });
			return { backend: "supermemory", stored: 0, message };
		}
	},
};

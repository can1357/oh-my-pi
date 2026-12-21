import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { extractUserText } from "../hindsight/transcript";
import type { Settings } from "../config/settings";
import type {
	MemoryBackend,
	MemoryBackendOperationContext,
	MemoryBackendSaveInput,
	MemoryBackendSaveResult,
	MemoryBackendSearchOptions,
	MemoryBackendSearchResult,
	MemoryBackendStartOptions,
	MemoryBackendStatus,
	MemoryPromptPreparation,
} from "../memory-backend/types";
import { clearPersistedRecall } from "../memory-backend/recall-entry";
import cogneeInstructions from "../prompts/system/cognee-instructions.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { createCogneeClient } from "./client";
import { computeCogneeDatasetScope, isCogneeConfigured, isCogneeOperatorEnabled, loadCogneeConfig } from "./config";
import {
	clearCogneeCaptureHandoff,
	COGNEE_NOTICE_SOURCE,
	cogneeRecallScopeKey,
	CogneeSessionState,
	getCogneeSessionState,
	setCogneeSessionState,
} from "./state";
function extractLastUserQuery(messages: AgentMessage[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (!msg || msg.role !== "user") continue;
		const text = extractUserText(msg);
		return text.trim() ? text : undefined;
	}
	return undefined;
}

function formatDatasetMemoryStatus(status: Record<string, unknown> | undefined): string {
	if (!status) return "unknown";
	const state =
		typeof status.state === "string"
			? status.state
			: typeof status.status === "string"
				? status.status
				: typeof status.searchable === "boolean"
					? status.searchable
						? "searchable"
						: "not searchable"
					: "unknown";
	const message = typeof status.message === "string" && status.message.trim() ? status.message.trim() : undefined;
	return message ? `${state} — ${message}` : state;
}

export const cogneeBackend: MemoryBackend = {
	id: "cognee",

	start(options: MemoryBackendStartOptions): void {
		const { session, settings } = options;
		const sessionId = session.sessionId;
		if (!sessionId) return;

		if (options.taskDepth > 0) {
			const parent = options.parentCogneeMemory;
			if (!parent) return;
			const previous = setCogneeSessionState(
				session,
				new CogneeSessionState({
					session,
					sessionId,
					config: parent.config,
					scope: parent.scope,
					client: createCogneeClient(parent.config),
					// An alias inherits through the preparation seam, which bypasses the first-turn
					// autoRecall gate — so honour cognee.autoRecall here, where the snippet is published.
					alias: { lastRecallSnippet: parent.config.autoRecall ? parent.lastRecallSnippet : undefined },
				}),
			);
			previous?.dispose();
			return;
		}

		if (!isCogneeOperatorEnabled(settings)) {
			clearCogneeCaptureHandoff(session);
			logger.warn(
				"Cognee: memory.backend=cognee was requested only by project settings; backend inert without operator authorization.",
			);
			return;
		}

		const config = loadCogneeConfig(settings);
		if (!isCogneeConfigured(config)) {
			clearCogneeCaptureHandoff(session);
			logger.warn("Cognee: memory.backend=cognee but cognee.apiUrl is empty; backend inert.");
			return;
		}
		const scope = computeCogneeDatasetScope(config, session.sessionManager.getCwd());
		const state = new CogneeSessionState({
			session,
			sessionId,
			config,
			scope,
			client: createCogneeClient(config),
		});
		const previous = setCogneeSessionState(session, state);
		previous?.dispose();
		state.attachSessionListeners();
		if (state.pendingEntries > 0) void state.flushCaptured();
	},

	async buildDeveloperInstructions(_agentDir, _cwd, settings, session): Promise<string | undefined> {
		if (!isCogneeOperatorEnabled(settings)) return undefined;
		const config = loadCogneeConfig(settings);
		if (!isCogneeConfigured(config)) return undefined;

		const parts = [prompt.render(cogneeInstructions)];
		const recallSnippet = getCogneeSessionState(session)?.lastRecallSnippet;
		if (recallSnippet) parts.push(recallSnippet);
		return parts.join("\n\n");
	},

	async beforeAgentStartPrompt(
		session: AgentSession,
		promptText: string,
		signal?: AbortSignal,
	): Promise<MemoryPromptPreparation | undefined> {
		const state = getCogneeSessionState(session);
		if (!state) return undefined;

		const preparation = await state.beforeAgentStartPrompt(promptText, signal);
		if (!preparation) return undefined;
		return {
			context: preparation.context,
			commit: () => getCogneeSessionState(session) === state && preparation.commit(),
		};
	},

	async clear(_agentDir, cwd, session): Promise<void> {
		const state = getCogneeSessionState(session);
		state?.clearRecallCache();
		if (!session) return;
		const config = state?.config ?? loadCogneeConfig(session.settings);
		const scope = state?.scope ?? computeCogneeDatasetScope(config, cwd);
		if (!state && isCogneeOperatorEnabled(session.settings) && isCogneeConfigured(config)) {
			clearPersistedRecall(session.sessionManager, cogneeRecallScopeKey(config, scope));
		}
		const names = scope.recallDatasetNames.join(", ");
		session.emitNotice(
			"info",
			`Cognee memory lives on the server; only omp's cached recall was cleared. To delete stored memories, forget dataset(s) ${names} in Cognee (POST /api/v1/forget).`,
			COGNEE_NOTICE_SOURCE,
		);
	},

	async enqueue(_agentDir, _cwd, session): Promise<void> {
		const state = getCogneeSessionState(session);
		if (!state || state.isAlias) return;
		// The explicit force-retain entry point: capture regardless of `cognee.autoCapture`, which gates
		// only the automatic per-turn capture.
		state.captureNow({ force: true });
		await state.flushCaptured();
		await state.improveSession({ force: true });
	},

	async preCompactionContext(
		messages: AgentMessage[],
		settings: Settings,
		session?: AgentSession,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		if (!isCogneeOperatorEnabled(settings)) return undefined;
		const config = loadCogneeConfig(settings);
		if (!isCogneeConfigured(config)) return undefined;
		const state = getCogneeSessionState(session);
		if (!state) return undefined;
		const query = extractLastUserQuery(messages);
		if (!query) return undefined;
		return await state.recallForCompaction(query, signal);
	},

	async status({ session }: MemoryBackendOperationContext): Promise<MemoryBackendStatus> {
		const state = getCogneeSessionState(session);
		if (!state) {
			const authorized = session ? isCogneeOperatorEnabled(session.settings) : false;
			const configured = authorized && session ? isCogneeConfigured(loadCogneeConfig(session.settings)) : false;
			return {
				backend: "cognee",
				active: false,
				writable: false,
				searchable: false,
				message: !authorized
					? "Cognee is disabled: project settings cannot enable memory.backend=cognee without operator authorization."
					: configured
						? "Cognee backend is not initialised for this session."
						: "Cognee is not configured: set cognee.apiUrl.",
			};
		}
		return {
			backend: "cognee",
			active: true,
			writable: true,
			searchable: true,
			scope: state.scope.datasetName,
			retainBank: state.scope.datasetName,
			recallBanks: [...state.scope.recallDatasetNames],
			message: `Cognee at ${state.config.apiUrl}; session ${state.cogneeSessionId}; ${state.pendingEntries} turn(s) pending`,
		};
	},

	async search(
		{ session }: MemoryBackendOperationContext,
		query: string,
		options?: MemoryBackendSearchOptions,
	): Promise<MemoryBackendSearchResult> {
		const state = getCogneeSessionState(session);
		if (!state) {
			return {
				backend: "cognee",
				query,
				count: 0,
				items: [],
				message: "Cognee backend is not initialised for this session.",
			};
		}
		const blocks = await state.recallContext(query, { signal: options?.signal, limit: options?.limit });
		const items = blocks.map(block => ({ content: block.text, source: block.datasetName }));
		return {
			backend: "cognee",
			query,
			count: items.length,
			items,
		};
	},

	async save(
		{ session }: MemoryBackendOperationContext,
		input: MemoryBackendSaveInput,
	): Promise<MemoryBackendSaveResult> {
		const state = getCogneeSessionState(session);
		if (!state) {
			return {
				backend: "cognee",
				stored: 0,
				message: "Cognee backend is not initialised for this session.",
			};
		}
		const result = await state.retain([{ content: input.content, context: input.context }], "save");
		return {
			backend: "cognee",
			stored: result.count,
			queued: true,
			message: `Queued for ingestion into Cognee dataset ${result.datasetNames.join(", ")}.`,
		};
	},

	async diagnose(_agentDir, cwd, session): Promise<string | undefined> {
		if (!session) return undefined;
		const state = getCogneeSessionState(session);
		if (!state && !isCogneeOperatorEnabled(session.settings)) {
			return "Cognee is disabled: project settings cannot enable memory.backend=cognee. Enable it in user or CLI config.";
		}
		const config = state?.config ?? loadCogneeConfig(session.settings);
		if (!isCogneeConfigured(config)) {
			return "Cognee is not configured: set cognee.apiUrl (or COGNEE_BASE_URL).";
		}
		const scope = state?.scope ?? computeCogneeDatasetScope(config, cwd);
		const client = state?.client ?? createCogneeClient(config);

		const lines = ["# Cognee diagnostics", `- Server: ${config.apiUrl}`];

		try {
			const health = await client.health();
			const label = health.health ?? health.status;
			const version = health.version ? ` (version ${health.version})` : "";
			lines.push(`- Health: ${label}${version}`);
		} catch (err) {
			lines.push(`- Health: error — ${err instanceof Error ? err.message : String(err)}`);
		}

		const authLabel = config.apiKey ? "API key set" : "no API key";
		let datasetIdByName: Map<string, string> | undefined;
		try {
			const datasets = await client.listDatasets();
			datasetIdByName = new Map(datasets.map(ds => [ds.name, ds.id]));
			lines.push(`- Auth: ${authLabel} — ${datasets.length} readable datasets`);
		} catch (err) {
			lines.push(`- Auth: ${authLabel} — error: ${err instanceof Error ? err.message : String(err)}`);
		}

		if (state) {
			lines.push(`- Session: ${state.cogneeSessionId}, ${state.pendingEntries} turn(s) pending`);
		}

		const distinctNames = Array.from(new Set([scope.datasetName, ...scope.recallDatasetNames]));
		lines.push("- Datasets:");

		let statusesById: Record<string, Record<string, unknown>> | undefined;
		let statusError: string | undefined;
		if (datasetIdByName) {
			const ids = distinctNames
				.map(name => datasetIdByName.get(name))
				.filter((id): id is string => id !== undefined && id.length > 0);
			if (ids.length > 0) {
				try {
					statusesById = await client.datasetMemoryStatus(ids);
				} catch (err) {
					statusError = err instanceof Error ? err.message : String(err);
				}
			}
		}

		for (const name of distinctNames) {
			const roles: string[] = [];
			if (name === scope.datasetName) roles.push("write");
			if (scope.recallDatasetNames.includes(name)) roles.push("recall");
			const roleLabel = roles.join(", ");

			if (!datasetIdByName) {
				lines.push(`  - ${name} (${roleLabel}): unavailable`);
				continue;
			}
			const id = datasetIdByName.get(name);
			if (!id) {
				lines.push(`  - ${name} (${roleLabel}): not created yet`);
				continue;
			}
			if (statusError !== undefined) {
				lines.push(`  - ${name} (${roleLabel}): status error — ${statusError}`);
				continue;
			}
			lines.push(`  - ${name} (${roleLabel}): ${formatDatasetMemoryStatus(statusesById?.[id])}`);
		}

		return lines.join("\n");
	},
};

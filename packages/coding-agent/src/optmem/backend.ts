/**
 * OptMem memory backend: append-only memories with a rebuildable summary tree.
 *
 * The log is the only source of truth. Nothing runs in the background:
 * compressions arrive one at a time in `retain` / `memory_compress` output.
 */
import { logger, prompt } from "@oh-my-pi/pi-utils";
import { isSettingsInitialized, Settings } from "../config/settings";
import type {
	MemoryBackend,
	MemoryBackendOperationContext,
	MemoryBackendSaveInput,
	MemoryBackendSearchOptions,
	MemoryBackendSearchResult,
	MemoryPromptPreparation,
	MemoryBackendStartOptions,
	MemoryBackendStatus,
} from "../memory-backend/types";
import optmemInstructions from "../prompts/system/optmem-instructions.md" with { type: "text" };
import type { AgentSession } from "../session/agent-session";
import { loadOptmemConfig, type OptmemConfig } from "./config";
import { clearStore, nextNap, note, pending, pendingCount, recall, stats as storeStats, storeExists } from "./store";
import { getOptmemSessionState, OptmemSessionState, setOptmemSessionState } from "./state";

function settingsFor(context: MemoryBackendOperationContext): Settings | undefined {
	return context.session?.settings ?? (isSettingsInitialized() ? Settings.instance : undefined);
}

function configFor(context: MemoryBackendOperationContext): OptmemConfig | undefined {
	const settings = settingsFor(context);
	return settings ? loadOptmemConfig(settings, context.agentDir) : undefined;
}

function configForSession(session: AgentSession | undefined, agentDir: string): OptmemConfig | undefined {
	if (session) return loadOptmemConfig(session.settings, agentDir);
	return isSettingsInitialized() ? loadOptmemConfig(Settings.instance, agentDir) : undefined;
}

export const optmemBackend: MemoryBackend = {
	id: "optmem",

	async start(options: MemoryBackendStartOptions): Promise<void> {
		if (options.taskDepth > 0 || options.session.agentKind === "sub") return;
		const config = loadOptmemConfig(options.settings, options.agentDir);
		setOptmemSessionState(options.session, new OptmemSessionState(options.session, config));
	},

	async buildDeveloperInstructions(agentDir, _cwd, settings, session, taskDepth): Promise<string | undefined> {
		if ((taskDepth ?? 0) > 0 || session?.agentKind === "sub") return undefined;
		const config = loadOptmemConfig(settings, agentDir);
		const parts = [
			prompt.render(optmemInstructions, {
				store: config.dir,
				entryBytes: config.entryBytes,
			}),
		];
		const snippet = session ? getOptmemSessionState(session)?.wakeSnippet : undefined;
		if (snippet) parts.push(snippet);
		return parts.join("\n\n");
	},

	async beforeAgentStartPrompt(session, promptText, signal): Promise<MemoryPromptPreparation | undefined> {
		const state = getOptmemSessionState(session);
		if (!state) return undefined;
		try {
			return await state.beforeAgentStartPrompt(promptText, signal);
		} catch (error) {
			logger.warn("OptMem: first-turn wake failed", { error: String(error) });
			return undefined;
		}
	},

	async clear(agentDir, _cwd, session): Promise<void> {
		const config = configForSession(session, agentDir);
		if (config) clearStore(config);
		if (session) setOptmemSessionState(session, undefined);
	},

	async enqueue(): Promise<void> {
		// Compressions are agent-driven; there is no background consolidation to force.
	},

	async status(context): Promise<MemoryBackendStatus> {
		const config = configFor(context);
		if (!config) {
			return { backend: "optmem", active: false, writable: false, searchable: false, message: "No active session." };
		}
		const s = storeStats(config);
		return {
			backend: "optmem",
			active: true,
			writable: true,
			searchable: true,
			scope: "global",
			database: config.dir,
			message: `${s.count} ${s.count === 1 ? "memory" : "memories"}, ${s.pending} pending ${s.pending === 1 ? "compression" : "compressions"}.`,
		};
	},

	async search(context, query: string, options?: MemoryBackendSearchOptions): Promise<MemoryBackendSearchResult> {
		const config = configFor(context);
		if (!config || options?.signal?.aborted) {
			return { backend: "optmem", query, count: 0, items: [] };
		}
		const found = recall(config, query);
		const limit = Math.max(1, options?.limit ?? 20);
		const entries = found.entries.slice(-limit).reverse();
		return {
			backend: "optmem",
			query,
			count: found.total,
			items: entries.map(entry => ({
				id: String(entry.id),
				content: entry.text,
				source: "optmem",
				timestamp: entry.date,
			})),
		};
	},

	async save(context, input: MemoryBackendSaveInput) {
		const config = configFor(context);
		if (!config) return { backend: "optmem" as const, stored: 0, message: "No active session." };
		const saved = note(config, input.content);
		return {
			backend: "optmem" as const,
			stored: 1,
			ids: [String(saved.id)],
			message: saved.next,
		};
	},

	async stats(agentDir, _cwd, session): Promise<string | undefined> {
		const config = configForSession(session, agentDir);
		if (!config) return undefined;
		const s = storeStats(config);
		return [
			"### OptMem",
			"",
			`- Store: \`${s.dir}\``,
			`- Memories: ${s.count}`,
			`- Pending compressions: ${s.pending}`,
			`- Log bytes: ${s.bytes}`,
			`- Wake budget: ${s.wakeLines} lines`,
			`- Entry limit: ${s.entryBytes} bytes`,
		].join("\n");
	},

	async diagnose(agentDir, _cwd, session): Promise<string | undefined> {
		const config = configForSession(session, agentDir);
		if (!config) return undefined;
		const s = storeStats(config);
		const todo = pending(config.dir).slice(0, 12);
		const lines = [
			"### OptMem diagnostics",
			"",
			`- Store exists: ${storeExists(config)}`,
			`- Log entries: ${s.count}`,
			`- Pending compressions: ${s.pending}`,
			`- Log bytes: ${s.bytes}`,
			`- Store: \`${s.dir}\``,
		];
		if (todo.length > 0) {
			lines.push("", "Pending blocks (smallest first):");
			for (const block of todo) lines.push(`- ${block.lo}-${block.hi - 1}`);
			const nap = nextNap(config);
			if (nap) lines.push("", "Next compression:", "", nap);
		}
		return lines.join("\n");
	},

	async queuePreview(context): Promise<string | undefined> {
		const config = configFor(context);
		if (!config) return undefined;
		const todo = pending(config.dir);
		if (todo.length === 0) return "No pending compressions.";
		const shown = todo.slice(0, 20).map(block => `${block.lo}-${block.hi - 1}`);
		return `Pending compressions: ${pendingCount(config.dir)} (${shown.join(", ")}${todo.length > 20 ? ", …" : ""})`;
	},
};

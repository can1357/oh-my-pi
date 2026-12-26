/** OpenRecall remote encrypted memory backend. */
import openRecallInstructions from "../prompts/system/openrecall-instructions.md" with { type: "text" };
import type { MemoryBackend, MemoryBackendStatus, MemoryBackendOperationContext } from "../memory-backend/types";
import type { AgentSession } from "../session/agent-session";
import { createOpenRecallClient, resolveOpenRecallConfig } from "./config";
import { formatOpenRecallHits } from "./client";

function requireSessionValue(session: AgentSession | undefined): AgentSession {
	if (!session) throw new Error("OpenRecall memory requires an active agent session.");
	return session;
}

function requireSession(context: MemoryBackendOperationContext): AgentSession {
	return requireSessionValue(context.session);
}

async function clientFor(session: AgentSession | undefined) {
	const active = requireSessionValue(session);
	return createOpenRecallClient(active.settings);
}

export const openRecallBackend: MemoryBackend = {
	id: "openrecall",

	async start() {
		// Connections are opened per operation; nothing background-owned to wire.
	},

	async buildDeveloperInstructions() {
		return openRecallInstructions;
	},

	async clear(_agentDir, _cwd, session) {
		const client = await clientFor(session);
		await client.clear();
	},

	async enqueue() {
		// Writes are synchronous; there is no consolidation queue.
	},

	async status(context): Promise<MemoryBackendStatus> {
		const session = context.session;
		if (!session) {
			return {
				backend: "openrecall",
				active: false,
				writable: false,
				searchable: false,
				message: "No active agent session.",
			};
		}
		const config = resolveOpenRecallConfig(session.settings);
		try {
			const client = await clientFor(session);
			const keys = await client.listKeys();
			return {
				backend: "openrecall",
				active: true,
				writable: true,
				searchable: true,
				scope: `${config.url} · ${config.namespace}`,
				message: `${keys.length} encrypted ${keys.length === 1 ? "entry" : "entries"}; ${config.passphraseFile ? `passphrase file ${config.passphraseFile}` : "OPENRECALL_PASSPHRASE"}`,
			};
		} catch (error) {
			return {
				backend: "openrecall",
				active: false,
				writable: false,
				searchable: false,
				scope: `${config.url} · ${config.namespace}`,
				error: error instanceof Error ? error.message : String(error),
				message: "OpenRecall is selected but unavailable.",
			};
		}
	},

	async search(context, query, options) {
		const session = requireSession(context);
		const client = await clientFor(session);
		const hits = await client.recall(query, options?.limit ?? 10, options?.signal);
		return {
			backend: "openrecall",
			query,
			count: hits.length,
			items: hits.map(hit => ({
				id: hit.key,
				content: hit.content,
				source: "openrecall",
				score: hit.score,
			})),
			message: hits.length === 0 ? "No matching OpenRecall entries." : formatOpenRecallHits(hits).slice(0, 2000),
		};
	},

	async save(context, input) {
		const session = requireSession(context);
		if (!input.content.trim())
			return { backend: "openrecall", stored: 0, message: "Nothing stored: content is empty." };
		const client = await clientFor(session);
		const key = await client.save({
			content: input.content,
			context: input.context,
			source: input.source,
		});
		return { backend: "openrecall", stored: 1, ids: [key] };
	},

	async stats(_agentDir, _cwd, session) {
		const active = requireSessionValue(session);
		const client = await createOpenRecallClient(active.settings);
		const config = resolveOpenRecallConfig(active.settings);
		const raw = await client.getEntriesRaw();
		const total = Object.keys(raw).length;
		const hits = await client.recall("", Math.max(total, 1));
		const undecryptable = Math.max(0, total - hits.length);
		return [
			"# OpenRecall Memory Stats",
			"",
			`- Server: ${config.url}`,
			`- Namespace: ${config.namespace}`,
			`- Entries: ${total}`,
			`- Decryptable: ${hits.length}`,
			`- Undecryptable: ${undecryptable}`,
		].join("\n");
	},

	async diagnose(_agentDir, _cwd, session) {
		const active = requireSessionValue(session);
		const config = resolveOpenRecallConfig(active.settings);
		const client = await createOpenRecallClient(active.settings);
		const lines = [
			"# OpenRecall Diagnostics",
			"",
			`- Server: ${config.url}`,
			`- Namespace: ${config.namespace}`,
			`- Passphrase source: ${config.passphraseFile ? `file ${config.passphraseFile}` : "OPENRECALL_PASSPHRASE"}`,
			`- API key: ${config.apiKey ? "configured" : "none"}`,
		];
		try {
			const health = await client.health();
			lines.push(`- Health: ${JSON.stringify(health)}`);
			const keys = await client.listKeys();
			lines.push(`- Entries: ${keys.length}`);
			const hits = await client.recall("", Math.max(keys.length, 1));
			lines.push(`- Decryptable entries: ${hits.length}/${keys.length}`);
		} catch (error) {
			lines.push(`- Probe error: ${error instanceof Error ? error.message : String(error)}`);
		}
		return lines.join("\n");
	},

	async queuePreview() {
		return "OpenRecall writes synchronously; no consolidation queue is pending.";
	},
};

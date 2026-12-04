import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { pluralize, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import { archiveBackend } from "../memory-backend/archive/backend";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, logFailure, requireHindsight, requireMnemopi } from "./memory-tool-support";

const memoryRecallSchema = type({
	query: type("string").describe("natural language search query"),
});

export type MemoryRecallParams = typeof memoryRecallSchema.infer;

export class MemoryRecallTool implements AgentTool<typeof memoryRecallSchema> {
	readonly name = "recall";
	readonly approval = "read" as const;
	readonly label = "Recall";
	get description(): string {
		return prompt.render(recallDescription);
	}
	readonly parameters = memoryRecallSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search memory for relevant prior context";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryRecallTool | null {
		const servesRecall = hasRecallBackend(session) || cfgMemoryBackend.get(session.settings) === "archive";
		return servesRecall ? new MemoryRecallTool(session) : null;
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const found = await this.#recall(params.query, signal);
			if (!found)
				return { content: [{ type: "text", text: "No relevant memories found." }], details: {}, useless: true };
			const text = `Found ${found.count} relevant ${pluralize("memory", found.count)} (as of ${formatCurrentTime()} UTC):\n\n${found.formatted}`;
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	/** The backend's matches, formatted; `undefined` when nothing matched. */
	#recall(query: string, signal?: AbortSignal): Promise<{ count: number; formatted: string } | undefined> {
		if (cfgMemoryBackend.get(this.session.settings) === "archive") {
			return logFailure("recall", { backend: "archive" }, async () => {
				const result = await archiveBackend.search?.(
					{ agentDir: this.session.settings.getAgentDir(), cwd: this.session.cwd },
					query,
					{ signal },
				);
				const items = result?.items ?? [];
				if (items.length === 0) return undefined;
				const formatted = items
					.map(item => {
						const meta = [item.id ? `id:${item.id}` : undefined, item.source, item.timestamp]
							.filter(Boolean)
							.join(" · ");
						return meta ? `- [${meta}] ${item.content}` : `- ${item.content}`;
					})
					.join("\n\n");
				return { count: items.length, formatted };
			});
		}
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const results = await state.recallResultsScoped(query);
				if (results.length === 0) return undefined;
				return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("recall", { bankId: state.bankId }, async () => {
			const response = await state.client.recall(state.bankId, query, {
				budget: state.config.recallBudget,
				maxTokens: state.config.recallMaxTokens,
				types: state.config.recallTypes.length > 0 ? state.config.recallTypes : undefined,
				tags: state.recallTags,
				tagsMatch: state.recallTagsMatch,
			});
			const results = response.results ?? [];
			if (results.length === 0) return undefined;
			return { count: results.length, formatted: formatMemories(results) };
		});
	}
}

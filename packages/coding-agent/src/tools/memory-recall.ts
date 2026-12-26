import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { pluralize, prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { formatCurrentTime, formatMemories } from "../hindsight/content";
import recallDescription from "../prompts/tools/recall.md" with { type: "text" };
import type { ToolSession } from ".";
import { formatOpenRecallHits } from "../openrecall/client";
import { cfgMemoryBackend } from "../memory-backend/settings";
import {
	createSessionOpenRecallClient,
	hasRecallBackend,
	logFailure,
	requireHindsight,
	requireMnemopi,
} from "./memory-tool-support";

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
		return hasRecallBackend(session) ? new MemoryRecallTool(session) : null;
	}

	async execute(_id: string, params: MemoryRecallParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const found = await this.#recall(params.query);
			if (!found)
				return { content: [{ type: "text", text: "No relevant memories found." }], details: {}, useless: true };
			const text = `Found ${found.count} relevant ${pluralize("memory", found.count)} (as of ${formatCurrentTime()} UTC):\n\n${found.formatted}`;
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	/** The backend's matches, formatted; `undefined` when nothing matched. */
	async #recall(query: string): Promise<{ count: number; formatted: string } | undefined> {
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("recall", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const results = await state.recallResultsScoped(query);
				if (results.length === 0) return undefined;
				return { count: results.length, formatted: state.formatScopedRecallWithIds(results) };
			});
		}
		if (cfgMemoryBackend.get(this.session.settings) === "openrecall") {
			const client = await createSessionOpenRecallClient(this.session);
			return logFailure("recall", { backend: "openrecall", namespace: client.namespace }, async () => {
				const hits = await client.recall(query, 10);
				if (hits.length === 0) return undefined;
				return { count: hits.length, formatted: formatOpenRecallHits(hits) };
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

import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt, untilAborted } from "@oh-my-pi/pi-utils";
import { ensureBankExists } from "../hindsight/bank";
import reflectDescription from "../prompts/tools/reflect.md" with { type: "text" };
import type { ToolSession } from ".";
import { cfgMemoryBackend } from "../memory-backend/settings";
import { hasRecallBackend, logFailure, requireHindsight, requireMnemopi } from "./memory-tool-support";
import { redactMemorySecrets } from "../memory-backend/redact";
import { obfuscateTextWithBoundary } from "../secrets/side-completion";

const memoryReflectSchema = type({
	query: type("string").describe("question to answer"),
	"context?": type("string").describe("optional context"),
});

export type MemoryReflectParams = typeof memoryReflectSchema.infer;

const NOTHING_FOUND = "No relevant information found to reflect on.";

export class MemoryReflectTool implements AgentTool<typeof memoryReflectSchema> {
	readonly name = "reflect";
	readonly approval = "read" as const;
	readonly label = "Reflect";
	get description(): string {
		return prompt.render(reflectDescription);
	}
	readonly parameters = memoryReflectSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Synthesize an answer from long-term memory";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): MemoryReflectTool | null {
		return hasRecallBackend(session) ? new MemoryReflectTool(session) : null;
	}

	async execute(_id: string, params: MemoryReflectParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const text = await this.#reflect(params);
			return { content: [{ type: "text", text }], details: {} };
		});
	}

	#reflect({ query, context }: MemoryReflectParams): Promise<string> {
		if (cfgMemoryBackend.get(this.session.settings) === "mnemopi") {
			const state = requireMnemopi(this.session);
			return logFailure("reflect", { backend: "mnemopi", bank: state.config.bank }, async () => {
				const extra = context?.trim();
				const results = await state.recallResultsScoped(
					extra ? `${query.trim()}\n\nAdditional context:\n${extra}` : query,
				);
				if (results.length === 0) return NOTHING_FOUND;
				return `Based on recalled memories:\n\n${await state.formatContextScoped(results)}`;
			});
		}
		const state = requireHindsight(this.session);
		return logFailure("reflect", { bankId: state.bankId }, async () => {
			await ensureBankExists(state.client, state.bankId, state.config, state.banksSet);
			const obfuscator = this.session.getObfuscator?.();
			const safeQuery = redactMemorySecrets(obfuscateTextWithBoundary(obfuscator, query));
			const safeContext =
				context === undefined ? undefined : redactMemorySecrets(obfuscateTextWithBoundary(obfuscator, context));
			const response = await state.client.reflect(state.bankId, safeQuery, {
				context: safeContext,
				budget: state.config.recallBudget,
				tags: state.recallTags,
				tagsMatch: state.recallTagsMatch,
			});
			return response.text?.trim() || NOTHING_FOUND;
		});
	}
}

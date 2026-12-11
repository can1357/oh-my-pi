import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { prompt, sanitizeText, toError, untilAborted } from "@oh-my-pi/pi-utils";
import { isHindsightConfigured, loadHindsightConfig } from "../hindsight/config";
import { cfgMemoryBackend } from "../memory-backend/settings";
import searchMentalModelsDescription from "../prompts/tools/search-mental-models.md" with { type: "text" };
import type { ToolSession } from ".";
import { logFailure, requireHindsight } from "./memory-tool-support";

const searchMentalModelsSchema = type({
	query: type("string").describe("what to look for"),
	"limit?": type("number.integer >= 1").describe("max models to return"),
});

export type SearchMentalModelsParams = typeof searchMentalModelsSchema.infer;

const NOTHING_FOUND = "No mental models matched.";

/** Whether the session's memory backend is a configured Hindsight, the only backend with mental models. */
export function hasMentalModelBackend(session: ToolSession): boolean {
	return (
		cfgMemoryBackend.get(session.settings) === "hindsight" &&
		isHindsightConfigured(loadHindsightConfig(session.settings))
	);
}

/** Searches the session bank's Hindsight mental models (curated reflect summaries). */
export class SearchMentalModelsTool implements AgentTool<typeof searchMentalModelsSchema> {
	readonly name = "search_mental_models";
	readonly approval = "read" as const;
	readonly label = "Search Mental Models";
	get description(): string {
		return prompt.render(searchMentalModelsDescription);
	}
	readonly parameters = searchMentalModelsSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Search curated mental models in long-term memory";

	constructor(private readonly session: ToolSession) {}

	static createIf(session: ToolSession): SearchMentalModelsTool | null {
		return hasMentalModelBackend(session) ? new SearchMentalModelsTool(session) : null;
	}

	async execute(_id: string, params: SearchMentalModelsParams, signal?: AbortSignal): Promise<AgentToolResult> {
		return untilAborted(signal, async () => {
			const state = requireHindsight(this.session);
			const models = await logFailure("search_mental_models", { bankId: state.bankId }, async () => {
				try {
					return await state.searchMentalModels(params.query, params.limit, signal);
				} catch (err) {
					// Server error detail is echoed in the message. Safe messages and aborts pass through
					// untouched; an unsafe one is replaced by a sanitized error that keeps the original as cause.
					const error = toError(err);
					const message = sanitizeText(error.message);
					if (message === error.message || signal?.aborted) throw error;
					throw new Error(message, { cause: error });
				}
			});
			if (models.length === 0) {
				return { content: [{ type: "text", text: NOTHING_FOUND }], details: { count: 0 } };
			}
			const noun = models.length === 1 ? "mental model" : "mental models";
			// Names, ids and snippets are server data: the heading stays one line so a name cannot
			// forge another entry, and no escape sequences reach the terminal or shell output.
			const blocks = models.map((m, i) => {
				const heading = sanitizeText(`${m.name} (${m.id})`).replace(/\s+/g, " ").trim();
				return `${i + 1}. [${m.score.toFixed(2)}] ${heading}\n${sanitizeText(m.content).trim()}`;
			});
			const text = `Found ${models.length} ${noun}:\n\n${blocks.join("\n\n")}`;
			return { content: [{ type: "text", text }], details: { count: models.length } };
		});
	}
}

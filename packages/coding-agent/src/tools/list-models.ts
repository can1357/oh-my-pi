import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { formatModelStringWithRouting } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import listModelsDescription from "../prompts/tools/list-models.md" with { type: "text" };
import { perCallModelEnabled, perCallModelSetting } from "../task/settings";
import { listRolePresets, listSpawnableModels, offlineSpawnProvider, type RolePreset } from "../task/spawnable-models";
import type { ToolSession } from ".";
import type { OutputMeta } from "./output-meta-format";
import { ToolError, throwIfAborted } from "./tool-errors";
import { toolResult } from "./tool-result";

const listModelsSchema = type({
	"filter?": type("string").describe("case-insensitive substring of provider/model-id"),
});

export interface ListModelsToolDetails {
	/** Chat role presets and the exact selector each resolves to now. */
	roles: RolePreset[];
	/** Exact `provider/model-id[@upstream]` selectors, after `filter`. */
	models: string[];
	/** Spawnable models before `filter`. */
	total: number;
	filter?: string;
	/** Whether `task.perCallModel` accepts `model` on task items and in eval agent()/workpool(). */
	perCallModel: { task: boolean; eval: boolean };
	meta?: OutputMeta;
}

/** Where a per-call `model` is accepted, phrased for the usage note. */
function usageNote(perCallModel: ListModelsToolDetails["perCallModel"], settings: Settings): string {
	if (!perCallModel.task && !perCallModel.eval) {
		return `Per-call \`model\` is disabled by task.perCallModel (${perCallModelSetting(settings)}); subagents run on their configured models.`;
	}
	const where = perCallModel.task ? "on task items, eval agent() or workpool()" : "in eval agent() or workpool()";
	return `Pass a role preset or one model above as \`model\` ${where}; append :level for a thinking level.`;
}

/** Lists the role presets and exact models a subagent can run on now. */
export class ListModelsTool implements AgentTool<typeof listModelsSchema, ListModelsToolDetails> {
	readonly name = "list_models";
	readonly approval = "read" as const;
	readonly label = "List Models";
	readonly summary = "List the models and role presets subagents can use";
	readonly description = listModelsDescription;
	readonly parameters = listModelsSchema;
	// Strict mode marks every property required, forcing a `filter` on every call.
	readonly strict = false;
	readonly loadMode = "discoverable";
	readonly intent = (args: Partial<typeof listModelsSchema.infer>) =>
		args.filter ? `listing models: ${args.filter}` : "listing models";
	readonly #session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	async execute(
		_toolCallId: string,
		params: typeof listModelsSchema.infer,
		signal?: AbortSignal,
	): Promise<AgentToolResult<ListModelsToolDetails>> {
		const registry = this.#session.modelRegistry;
		if (!registry) throw new ToolError("No model registry is available in this session.");
		if (registry.isBackgroundRefreshPending()) await registry.awaitBackgroundRefresh();
		throwIfAborted(signal);

		const { settings } = this.#session;
		// `models.offline` confines subagents to the caller's provider.
		const offlineProvider = offlineSpawnProvider(settings, this.#session.getActiveModel?.()?.provider);
		const roles = listRolePresets(
			settings,
			registry,
			this.#session.getActiveModelString?.() ?? this.#session.getModelString?.(),
			offlineProvider,
		);
		const spawnable = listSpawnableModels(settings, registry, offlineProvider).map(formatModelStringWithRouting);
		const filter = params.filter?.trim() || undefined;
		const needle = filter?.toLowerCase();
		const models = needle ? spawnable.filter(selector => selector.toLowerCase().includes(needle)) : spawnable;
		const perCallModel = { task: perCallModelEnabled(settings, "task"), eval: perCallModelEnabled(settings, "eval") };

		const lines = ["Role presets:"];
		for (const { role, configured, selector, inherited } of roles) {
			const source = inherited ? " (your model)" : configured || !selector ? "" : " (built-in default)";
			lines.push(`  ${role} → ${selector ?? "(no available model)"}${source}`);
		}
		lines.push(
			filter
				? `Models matching ${JSON.stringify(filter)} (${models.length} of ${spawnable.length}):`
				: `Models (${models.length}):`,
		);
		if (models.length === 0) lines.push("  (none)");
		for (const selector of models) lines.push(`  ${selector}`);
		lines.push(usageNote(perCallModel, settings));

		const details: ListModelsToolDetails = { roles, models, total: spawnable.length, perCallModel };
		if (filter) details.filter = filter;
		return toolResult(details).text(lines.join("\n")).done();
	}
}

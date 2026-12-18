import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext, AgentToolResult, AgentToolUpdateCallback } from "@oh-my-pi/pi-agent-core";
import { truncate } from "@oh-my-pi/pi-utils";
import lookupDescription from "../prompts/tools/lookup.md" with { type: "text" };
import { discoverSessionAuthStorage } from "../session/auth-broker-config";
import { LOOKUP_BACKENDS, type LookupFailure, type LookupResponse, runLookup } from "../web/lookup";
import { LOOKUP_ENTITY_TYPES, LOOKUP_KINDS, LOOKUP_PROVIDER_IDS, LookupError } from "../web/lookup/types";
import { cfgLookupProvider } from "../web/settings";
import type { FileTouchingTool } from "./earlier-calls";
import type { ToolSession } from "./index";
import { ToolError, throwIfAborted } from "./tool-errors";

export const lookupSchema = type({
	kind: type.enumerated(...LOOKUP_KINDS),
	query: "string?",
	location: "string?",
	origin: "string?",
	destination: "string?",
	depart: "string?",
	return: "string?",
	checkin: "string?",
	checkout: "string?",
	guests: "number?",
	limit: "number?",
	"entity_type?": type.enumerated(...LOOKUP_ENTITY_TYPES),
	"provider?": type.enumerated("auto", ...LOOKUP_PROVIDER_IDS),
});

export type LookupToolParams = typeof lookupSchema.infer;

export interface LookupToolDetails {
	response: LookupResponse;
	failures?: LookupFailure[];
}

const MAX_DESCRIPTION_CHARS = 280;

/** Numbered, one field per line, so prices and links survive any later truncation of the tool output. */
export function formatLookupResponse(response: LookupResponse, failures: readonly LookupFailure[] = []): string {
	const label = LOOKUP_BACKENDS[response.provider].label;
	const lines = [
		`${label} · ${response.kind} · ${response.items.length} result${response.items.length === 1 ? "" : "s"}`,
	];
	for (const failure of failures) lines.push(`Note: ${failure.provider} failed first: ${failure.message}`);
	for (const warning of response.warnings ?? []) lines.push(`Warning: ${warning}`);
	for (const [index, item] of response.items.entries()) {
		const head = [
			item.title,
			item.price !== undefined ? `${item.price}${item.currency ? ` ${item.currency}` : ""}` : undefined,
			item.rating !== undefined ? `rating ${item.rating}` : undefined,
			item.reviews !== undefined ? `${item.reviews} reviews` : undefined,
		].filter(fact => fact !== undefined);
		lines.push(`[${index + 1}] ${head.join(" · ")}`);
		if (item.url) lines.push(`    ${item.url}`);
		const contact = [item.address, item.phone].filter(part => part !== undefined);
		if (contact.length > 0) lines.push(`    ${contact.join(" · ")}`);
		if (item.lat !== undefined && item.lng !== undefined) lines.push(`    ${item.lat},${item.lng}`);
		if (item.times) lines.push(`    ${item.times}`);
		if (item.description) lines.push(`    ${truncate(item.description, MAX_DESCRIPTION_CHARS)}`);
		lines.push(`    source: ${item.source}`);
	}
	if (response.items.length === 0) lines.push("No results.");
	return lines.join("\n");
}

export class LookupTool implements AgentTool<typeof lookupSchema, LookupToolDetails>, FileTouchingTool {
	readonly name = "lookup";
	readonly label = "Lookup";
	readonly approval = "read" as const;
	readonly description = lookupDescription;
	readonly parameters = lookupSchema;
	readonly strict = true;
	readonly loadMode = "discoverable";
	readonly summary = "Find places, products, flights, hotels, images, entities, jobs, events, news and trends";

	#session: ToolSession;

	constructor(session: ToolSession) {
		this.#session = session;
	}

	/** Touches no file: later edits need not wait for the lookup. */
	touchedFiles(): readonly string[] {
		return [];
	}

	async execute(
		_toolCallId: string,
		params: LookupToolParams,
		signal?: AbortSignal,
		_onUpdate?: AgentToolUpdateCallback<LookupToolDetails>,
		_context?: AgentToolContext,
	): Promise<AgentToolResult<LookupToolDetails>> {
		const authStorage = this.#session.authStorage ?? (await discoverSessionAuthStorage());
		try {
			const { response, failures } = await runLookup(params, {
				authStorage,
				preference: cfgLookupProvider.get(this.#session.settings),
				sessionId: this.#session.getSessionId?.() ?? undefined,
				signal,
			});
			return {
				content: [{ type: "text", text: formatLookupResponse(response, failures) }],
				details: failures.length > 0 ? { response, failures } : { response },
			};
		} catch (error) {
			throwIfAborted(signal);
			if (error instanceof LookupError) throw new ToolError(error.message);
			throw error;
		}
	}
}

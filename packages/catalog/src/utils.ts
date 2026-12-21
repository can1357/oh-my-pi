import { type FetchImpl, wrapFetchForExtraCa } from "@oh-my-pi/pi-utils";
import rules from "./compat/rules.json";

export { isRecord } from "@oh-my-pi/pi-utils";

/**
 * Fetch implementation for catalog discovery probes: the caller's override
 * when given, otherwise global fetch wrapped for `NODE_EXTRA_CA_CERTS`.
 */
export function discoveryFetch(override?: FetchImpl): FetchImpl {
	return override ?? wrapFetchForExtraCa(fetch);
}

export function toNumber(value: unknown): number | undefined {
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (typeof value === "string" && value.trim()) {
		const parsed = Number(value);
		if (Number.isFinite(parsed)) {
			return parsed;
		}
	}
	return undefined;
}

export function toPositiveNumber(value: unknown, fallback: number): number;
export function toPositiveNumber(value: unknown, fallback: number | null): number | null;
export function toPositiveNumber(value: unknown, fallback: number | null): number | null {
	const parsed = toNumber(value);
	return parsed !== undefined && parsed > 0 ? parsed : fallback;
}

export function toBoolean(value: unknown): boolean | undefined {
	return typeof value === "boolean" ? value : undefined;
}

/**
 * A listed input-modality array as a model's input types: text, with image when listed.
 * `audio` is read only where the caller asks for it: an endpoint's own description of a
 * row (`withEndpointDescription`), which a configured `input` can still override.
 */
export function toInputCapabilities(value: unknown, options?: { audio?: boolean }): ("text" | "image" | "audio")[] {
	const input: ("text" | "image" | "audio")[] = ["text"];
	if (!Array.isArray(value)) return input;
	if (value.includes("image")) input.push("image");
	if (options?.audio && value.includes("audio")) input.push("audio");
	return input;
}

const UTC_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

/**
 * Unix ms of an ISO UTC instant as KDL rules write it (`YYYY-MM-DDTHH:mm:ssZ`,
 * optional milliseconds); undefined for any other shape or for a date the
 * calendar lacks (`2026-02-30T00:00:00Z`).
 */
export function utcInstant(text: string): number | undefined {
	if (!UTC_INSTANT.test(text)) return undefined;
	const instant = Date.parse(text);
	const canonical = text.includes(".") ? text : text.replace("Z", ".000Z");
	return Number.isFinite(instant) && new Date(instant).toISOString() === canonical ? instant : undefined;
}

/**
 * Service-tier ids from a discovery row's `service_tiers` array, deduplicated
 * in advertisement order. Entries may be codex-rs `{ id, name, description }`
 * objects or bare id strings (OpenAI-compatible relays). Returns `undefined`
 * when the value is not an array; an empty array is kept, since it is a
 * statement that the model offers no optional tier.
 */
export function parseServiceTierIds(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const ids: string[] = [];
	for (const tier of value) {
		const raw = tier !== null && typeof tier === "object" && "id" in tier ? tier.id : tier;
		const id = typeof raw === "string" ? raw.trim() : "";
		if (id && !ids.includes(id)) ids.push(id);
	}
	return ids;
}

export function isAnthropicOAuthToken(key: string): boolean {
	return key.includes("sk-ant-oat");
}

/**
 * Gateway author prefix ("OpenAI: ", "Z.ai: ", "Arcee AI: ") as emitted by
 * aggregator catalogs (OpenRouter, Kilo, NanoGPT, ZenMux).
 */
const AUTHOR_PREFIX = /^[A-Za-z][A-Za-z0-9 .+&'-]{0,23}: /;

/**
 * Model-extrinsic name decorations: alias markers ("(latest)"), price tiers ("($$$$)"), and promo/lifecycle
 * tags ("(20% off)", "(retires Jun 5)"). Variant tags that map to distinct
 * wire ids — "(Thinking)", "(free)", "(Fast)", dates, regions, sizes — stay.
 */
const NOISE_TAGS = /\s*\((?:latest|\$+|>?\d+% off|retires [^)]*)\)/g;

let displayTokens: { pattern: RegExp; spelling: Map<string, string> } | undefined;

/** Respell `display-token` brands (`taxonomy/_discovery.kdl`) canonically: `Glm 5.3` → `GLM 5.3`. */
function respellDisplayTokens(name: string): string {
	if (!displayTokens) {
		const spelling = new Map(rules.taxonomy.discovery.displayTokens.map(token => [token.toLowerCase(), token]));
		const pattern = new RegExp(`(?<![A-Za-z])(?:${[...spelling.keys()].join("|")})(?![A-Za-z])`, "gi");
		displayTokens = { pattern, spelling };
	}
	const { pattern, spelling } = displayTokens;
	return spelling.size > 0 ? name.replace(pattern, token => spelling.get(token.toLowerCase()) ?? token) : name;
}

/**
 * Normalize a model display name: drop the gateway author prefix and
 * model-extrinsic decorations, and respell brand tokens canonically
 * (`Glm 5.3` → `GLM 5.3`). Returns the input verbatim when stripping would
 * leave an empty name.
 */
export function cleanModelName(name: string): string {
	const cleaned = name.replace(AUTHOR_PREFIX, "").replace(NOISE_TAGS, "").replace(/ {2,}/g, " ").trim();
	return cleaned.length > 0 ? respellDisplayTokens(cleaned) : name;
}

/** In-memory cache of hosted model schemas with parsing, summary rendering and request deduplication. */
import { stencilCloudOrigin } from "@oh-my-pi/pi-catalog/wire/stencil-cloud";
import { untilAborted } from "@oh-my-pi/pi-utils";
import type { MediaJobClient, MediaModelDetail } from "../../stencil/media-client";
import { extractRootSchema, isNullable, leaves, type RootSchema, type SchemaNode } from "./heal";
import { normalizeHostedModelId } from "./types";

/** One cached model schema with its parsed root fields and compact summary. */
export interface ModelSchemaEntry {
	id: string;
	name: string;
	kind: string;
	category: string;
	description: string;
	rawSchema: Record<string, unknown>;
	parsed: RootSchema;
	summary: string;
	fetchedAt: number;
}

const MAX_ENTRIES = 256;
const TTL_MS = 30 * 60_000;
const ENUM_DISPLAY_MAX = 12;
const SUMMARY_DESCRIPTION_MAX = 140;
const SUMMARY_DEFAULT_MAX = 60;
const SUMMARY_DEPTH_MAX = 6;

function collapseWhitespace(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, max: number): string {
	return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

function formatChoice(value: unknown): string {
	const text = typeof value === "string" ? value : (JSON.stringify(value) ?? String(value));
	return truncateText(text, SUMMARY_DEFAULT_MAX);
}

function leafTypeText(leaf: SchemaNode): string {
	const raw = leaf.type;
	if (typeof raw === "string") return raw;
	if (Array.isArray(raw)) {
		const names = raw.filter((name): name is string => typeof name === "string");
		if (names.length > 0) return names.join(" | ");
	}
	if (leaf.properties !== undefined) return "object";
	if (leaf.items !== undefined) return "array";
	if (Array.isArray(leaf.enum)) {
		const names = new Set<string>();
		for (const value of leaf.enum) {
			if (value === null) names.add("null");
			else if (typeof value === "string") names.add("string");
			else if (typeof value === "number") names.add(Number.isInteger(value) ? "integer" : "number");
			else if (typeof value === "boolean") names.add("boolean");
		}
		if (names.size > 0) return [...names].join(" | ");
	}
	return "value";
}

function leafLabel(leaf: SchemaNode): string {
	if (leaf.properties !== undefined) {
		const names: string[] = [];
		for (const name in leaf.properties) {
			if (!Object.hasOwn(leaf.properties, name)) continue;
			names.push(name);
		}
		const shown = names.slice(0, 8).join(", ");
		const more = names.length > 8 ? `, +${names.length - 8} more` : "";
		return `object{${shown}${more}}`;
	}
	if (leaf.items !== undefined) {
		const item = leaf.items;
		if (item.properties !== undefined) return "array<object>";
		if (item.enum !== undefined) return `array<enum>`;
		return `array<${leafTypeText(item)}>`;
	}
	if (leaf.enum !== undefined && leaf.type === undefined) return "enum";
	return leafTypeText(leaf);
}

function summarizeField(
	displayPath: string,
	required: boolean,
	node: SchemaNode,
	depth: number,
	lines: string[],
	seen: Set<string>,
): void {
	const branches = leaves(node).filter(leaf => leafTypeText(leaf) !== "null" || leaf.enum !== undefined);
	const nullable = isNullable(node);
	const typeNames: string[] = [];
	const choices: unknown[] = [];
	const seenChoices = new Set<string>();
	for (const leaf of branches) {
		const label = leafLabel(leaf);
		if (!typeNames.includes(label)) typeNames.push(label);
		if (Array.isArray(leaf.enum)) {
			for (const value of leaf.enum) {
				if (value === null) continue;
				const key = formatChoice(value);
				if (seenChoices.has(key)) continue;
				seenChoices.add(key);
				choices.push(value);
			}
		}
		if (leaf.const !== undefined) {
			const key = formatChoice(leaf.const);
			if (!seenChoices.has(key)) {
				seenChoices.add(key);
				choices.push(leaf.const);
			}
		}
	}
	const facts: string[] = [];
	if (typeNames.length > 0) facts.push(typeNames.join(" | "));
	if (nullable) facts.push("nullable");
	if (choices.length > 0) {
		const shown = choices.slice(0, ENUM_DISPLAY_MAX).map(formatChoice).join(", ");
		const more = choices.length > ENUM_DISPLAY_MAX ? `, +${choices.length - ENUM_DISPLAY_MAX} more` : "";
		facts.push(`choices: ${shown}${more}`);
	}
	const defaultNode = node.default !== undefined ? node : branches.find(leaf => leaf.default !== undefined);
	if (defaultNode?.default !== undefined) {
		facts.push(
			`default ${truncateText(JSON.stringify(defaultNode.default) ?? String(defaultNode.default), SUMMARY_DEFAULT_MAX)}`,
		);
	}
	const descriptionSource = node.description ?? branches.find(leaf => leaf.description)?.description;
	if (descriptionSource) facts.push(truncateText(collapseWhitespace(descriptionSource), SUMMARY_DESCRIPTION_MAX));
	const marker = required ? "*" : "";
	if (!seen.has(displayPath)) {
		seen.add(displayPath);
		lines.push(`- ${displayPath}${marker}: ${facts.join(" — ")}`);
	}
	if (depth >= SUMMARY_DEPTH_MAX) return;
	for (const leaf of branches) {
		if (leaf.properties) {
			const childRequired = new Set(leaf.required ?? []);
			for (const name in leaf.properties) {
				if (!Object.hasOwn(leaf.properties, name)) continue;
				const child = leaf.properties[name];
				if (!child) continue;
				summarizeField(`${displayPath}.${name}`, childRequired.has(name), child, depth + 1, lines, seen);
			}
		}
		if (leaf.items?.properties) {
			const childRequired = new Set(leaf.items.required ?? []);
			for (const name in leaf.items.properties) {
				if (!Object.hasOwn(leaf.items.properties, name)) continue;
				const child = leaf.items.properties[name];
				if (!child) continue;
				summarizeField(`${displayPath}[].${name}`, childRequired.has(name), child, depth + 1, lines, seen);
			}
		}
	}
}

/** Render a compact markdown field table for a model schema, capping huge enums at 12 entries. */
export function summarizeSchema(detail: MediaModelDetail, parsed: RootSchema): string {
	const category = detail.category ? `, ${detail.category}` : "";
	const lines = [`${detail.id}: ${detail.name} (${detail.kind}${category})`];
	if (detail.description) lines.push(truncateText(collapseWhitespace(detail.description), 200));
	lines.push("Fields (* = required):");
	const required = new Set(parsed.required);
	const seen = new Set<string>();
	let fieldCount = 0;
	for (const name in parsed.fields) {
		if (!Object.hasOwn(parsed.fields, name)) continue;
		const node = parsed.fields[name];
		if (!node) continue;
		fieldCount++;
		summarizeField(name, required.has(name), node, 0, lines, seen);
	}
	if (fieldCount === 0) lines.push("- (none)");
	if (parsed.requiredAlternatives.length > 0) {
		const alternatives = parsed.requiredAlternatives.map(alt => alt.join(" + ")).join(" | ");
		lines.push(`Requires one of: ${alternatives}`);
	}
	return lines.join("\n");
}

function cacheKey(modelId: string): string {
	return `${stencilCloudOrigin()}::${normalizeHostedModelId(modelId)}`;
}

/** Bounded LRU cache of parsed model schemas with TTL, in-flight dedup and explicit invalidation. */
export class SchemaCache {
	readonly #entries = new Map<string, ModelSchemaEntry>();
	readonly #pending = new Map<string, Promise<ModelSchemaEntry>>();
	readonly #maxEntries: number;
	readonly #ttlMs: number;

	constructor(maxEntries = MAX_ENTRIES, ttlMs = TTL_MS) {
		this.#maxEntries = maxEntries;
		this.#ttlMs = ttlMs;
	}

	/** Cached schema entry for `modelId`, fetching through `client` when missing or stale. */
	async get(client: MediaJobClient, modelId: string, signal?: AbortSignal): Promise<ModelSchemaEntry> {
		const key = cacheKey(modelId);
		const hit = this.#entries.get(key);
		if (hit) {
			if (Date.now() - hit.fetchedAt < this.#ttlMs) {
				this.#entries.delete(key);
				this.#entries.set(key, hit);
				return hit;
			}
			this.#entries.delete(key);
		}
		let pending = this.#pending.get(key);
		if (!pending) {
			pending = this.#load(client, modelId)
				.then(entry => {
					this.#store(key, entry);
					return entry;
				})
				.finally(() => {
					this.#pending.delete(key);
				});
			this.#pending.set(key, pending);
		}
		return signal ? untilAborted(signal, pending) : pending;
	}

	/** Drop any cached schema for `modelId` so the next request refetches it. */
	invalidate(modelId: string): void {
		this.#entries.delete(cacheKey(modelId));
	}

	async #load(client: MediaJobClient, modelId: string): Promise<ModelSchemaEntry> {
		const normalized = normalizeHostedModelId(modelId);
		const detail = await client.modelDetail(normalized);
		const rawSchema = detail.inputSchema;
		const parsed = extractRootSchema(rawSchema);
		return {
			id: detail.id || normalized,
			name: detail.name || detail.id || normalized,
			kind: detail.kind,
			category: detail.category,
			description: detail.description,
			rawSchema,
			parsed,
			summary: summarizeSchema(detail, parsed),
			fetchedAt: Date.now(),
		};
	}

	#store(key: string, entry: ModelSchemaEntry): void {
		this.#entries.delete(key);
		this.#entries.set(key, entry);
		while (this.#entries.size > this.#maxEntries) {
			const oldest = this.#entries.keys().next().value;
			if (oldest === undefined) break;
			this.#entries.delete(oldest);
		}
	}
}

/** Shared schema cache of the hosted models every media namespace runs. */
export const mediaSchemaCache = new SchemaCache();

/** Fetch or reuse the parsed schema entry for `client`'s model `modelId`. */
export function getModelSchema(
	client: MediaJobClient,
	modelId: string,
	signal?: AbortSignal,
): Promise<ModelSchemaEntry> {
	return (client.schemas ?? mediaSchemaCache).get(client, modelId, signal);
}

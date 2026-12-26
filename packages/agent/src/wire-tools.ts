import type { Model, Tool } from "@oh-my-pi/pi-ai";
import type { Dialect } from "@oh-my-pi/pi-ai/dialect";
import { getUpstreamPin } from "@oh-my-pi/pi-catalog/models";
import { comparableToolSchema } from "@oh-my-pi/pi-ai/utils/schema";
import { sameToolDefinition } from "@oh-my-pi/pi-ai/utils/tool-changes";

/**
 * The tool half of a committed request head: the exact specs, standby specs, dialect and
 * intent mode requests to one model send until the host commits another. Live tool getters
 * (descriptions over settings, approval rules, schemas over registries) may change at any
 * time; requests read this snapshot instead, so the provider prefix only moves when the host
 * folds a new head.
 */
export interface WireTools {
	/** {@link wireModelKey} of the model the specs were normalized for. */
	readonly modelKey: string;
	readonly tools: readonly Tool[];
	/** Standby definitions a provider that keeps withdrawn tools declared re-declares. */
	readonly standby: readonly Tool[];
	/**
	 * The declared definitions of tools {@link tools} has redefined since (`redefinableTools`): the
	 * provider keeps declaring these, so the cached prefix holds. A full commit clears them.
	 */
	readonly superseded?: readonly Tool[];
	readonly dialect: Dialect | undefined;
	readonly intentTracing: boolean;
	/** Whether {@link tools} ship without descriptions (the catalog rides the system prompt). */
	readonly pruned: boolean;
}

const contentHashes = new WeakMap<object, string>();

function contentHash(value: object): string {
	let hash = contentHashes.get(value);
	if (hash === undefined) {
		hash = Bun.hash(JSON.stringify(value)).toString(36);
		contentHashes.set(value, hash);
	}
	return hash;
}

/**
 * Content hash of a committed tool head or a system prompt: equal hashes, equal bytes on the
 * wire. Memoized per object, so repeated checks of the same head cost a lookup. Both are
 * treated as immutable once committed.
 */
export function wireToolsHash(wire: WireTools): string {
	return contentHash(wire);
}

/** {@link sameToolDefinition}, cheap for specs that serialize the same. */
export function sameToolSpec(left: Tool, right: Tool): boolean {
	return left === right || contentHash(left) === contentHash(right) || sameToolDefinition(left, right);
}

function sameToolSpecs(left: readonly Tool[] = [], right: readonly Tool[] = []): boolean {
	return left.length === right.length && left.every((tool, index) => sameToolSpec(tool, right[index]!));
}

/** Whether two heads declare the same tools in the same form ({@link sameToolSpec}), standby ones included. */
export function sameWireTools(left: WireTools, right: WireTools): boolean {
	return (
		left.modelKey === right.modelKey &&
		sameActiveTools(left, right) &&
		sameToolSpecs(left.standby, right.standby) &&
		sameToolSpecs(left.superseded, right.superseded)
	);
}

/**
 * Whether two heads offer the model the same callable tools in the same form, whatever else they
 * keep declared for a provider that carries tool changes.
 */
export function sameActiveTools(left: WireTools, right: WireTools): boolean {
	return (
		left.dialect === right.dialect &&
		left.intentTracing === right.intentTracing &&
		left.pruned === right.pruned &&
		sameToolSpecs(left.tools, right.tools)
	);
}

/** {@link wireToolsHash} for system prompt blocks. */
export function systemPromptHash(blocks: readonly string[]): string {
	return contentHash(blocks);
}

/** Identity of the reader a head is rendered for: provider, model and upstream pin. */
export function wireModelKey(model: Model): string {
	return `${model.provider}\u0000${model.id}\u0000${getUpstreamPin(model) ?? ""}`;
}

/** Whether two tool lists match in everything but descriptions (names, schemas, strictness, loading, wire format). */
export function sameToolSchemas(left: readonly Tool[], right: readonly Tool[]): boolean {
	if (left.length !== right.length) return false;
	for (let index = 0; index < left.length; index++) {
		const a = left[index]!;
		const b = right[index]!;
		if (
			a.name !== b.name ||
			a.strict !== b.strict ||
			a.deferLoading !== b.deferLoading ||
			JSON.stringify(a.native) !== JSON.stringify(b.native) ||
			a.customFormat !== b.customFormat ||
			a.customWireName !== b.customWireName ||
			(a.parameters !== b.parameters && comparableToolSchema(a) !== comparableToolSchema(b))
		) {
			return false;
		}
	}
	return true;
}

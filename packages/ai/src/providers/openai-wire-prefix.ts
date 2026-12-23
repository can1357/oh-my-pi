/**
 * Frozen wire-prefix snapshot and cursor contracts shared by OpenAI
 * Responses and Codex transports.
 */

export type OpenAIWireApi = "openai-responses" | "azure-openai-responses" | "openai-codex-responses";

/** Transport mode participating in OpenAI's server-side image encoding. */
export type OpenAIWireTransport = "websocket" | "sse";

/**
 * Cursor role against a session's prefix lineage:
 * - `"main"`: owns the live root snapshot, live transport lineage, and pooled main socket.
 * - `"fork"`: read-only branch off the main lineage (never mutates main root/transport/turn metadata).
 */
export type OpenAICursorRole = "main" | "fork";

/** Shallowly frozen wire prefix snapshot in the conversation radix tree. */
export interface OpenAIWirePrefix {
	readonly modelId: string;
	readonly root: Readonly<Record<string, unknown>>;
	readonly input: readonly unknown[];
}

/** Per-frame dispatch fields excluded from `OpenAIWirePrefix.root`. */
const FRAME_CONTROL_KEYS: Readonly<Record<string, true>> = {
	input: true,
	type: true,
	store: true,
	stream: true,
	background: true,
	previous_response_id: true,
	client_metadata: true,
};

/** Root fields preserved on the wire that do not alter server-side prompt caching. */
const NON_CACHE_ROOT_KEYS: Readonly<Record<string, true>> = {
	service_tier: true,
	max_output_tokens: true,
	stream_options: true,
};

/** Extract cache-defining root fields without touching or freezing `body.input`. */
export function extractOpenAIWireCacheRoot(body: Readonly<Record<string, unknown>>): Record<string, unknown> {
	const cacheRoot: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(body)) {
		if (value === undefined || FRAME_CONTROL_KEYS[key] || NON_CACHE_ROOT_KEYS[key]) continue;
		cacheRoot[key] = value;
	}
	return cacheRoot;
}

/** Wrap a serialized request body into a shallowly frozen top-level prefix snapshot. */
export function freezeOpenAIWirePrefix(body: Record<string, unknown>): OpenAIWirePrefix {
	const root: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(body)) {
		if (value === undefined || FRAME_CONTROL_KEYS[key]) continue;
		root[key] = value;
	}
	return Object.freeze({
		modelId: typeof body.model === "string" ? body.model : "",
		root: Object.freeze(root),
		input: Array.isArray(body.input) ? Object.freeze(body.input) : Object.freeze([]),
	});
}

/** Extend a frozen prefix snapshot with leaf items without mutating `prefix.root` or `prefix.input`. */
export function extendOpenAIWirePrefix<TBody extends Record<string, unknown> = Record<string, unknown>>(
	prefix: OpenAIWirePrefix,
	leafItems: readonly unknown[],
	dispatchFields?: Readonly<Record<string, unknown>>,
): TBody {
	return {
		...prefix.root,
		...dispatchFields,
		input: [...prefix.input, ...leafItems],
	} as unknown as TBody;
}

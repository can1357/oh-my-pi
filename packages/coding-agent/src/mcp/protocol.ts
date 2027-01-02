/**
 * MCP 2026-07-28 wire model: the one protocol revision a session speaks.
 *
 * Every omp session talks this stateless revision to the MCP host
 * (`mcp/host/`), which serves it for modern and handshake-era servers alike.
 * Nothing here is connection state: each request carries its own revision,
 * capabilities and identity in `_meta`, every result names its `resultType`,
 * and server-to-client asks arrive as `input_required` results instead of
 * JSON-RPC requests.
 */
import { type } from "@oh-my-pi/omptype";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { MCPClientCapabilities, MCPImplementation, MCPServerCapabilities } from "./types";

/** Protocol revision sent on every request. */
export const MCP_PROTOCOL_VERSION = "2026-07-28";

/**
 * Newest handshake-era revision. Only the host's legacy adapter negotiates it,
 * with servers that still require `initialize`.
 */
export const MCP_LEGACY_PROTOCOL_VERSION = "2025-11-25";

/** Reserved `_meta` keys of the 2026-07-28 revision. */
export const MCPMeta = {
	protocolVersion: "io.modelcontextprotocol/protocolVersion",
	clientCapabilities: "io.modelcontextprotocol/clientCapabilities",
	clientInfo: "io.modelcontextprotocol/clientInfo",
	serverInfo: "io.modelcontextprotocol/serverInfo",
	subscriptionId: "io.modelcontextprotocol/subscriptionId",
	progressToken: "progressToken",
} as const;

/** JSON-RPC error codes the client branches on. */
export const MCPErrorCode = {
	InternalError: -32603,
	MethodNotFound: -32601,
	InvalidParams: -32602,
	HeaderMismatch: -32020,
	MissingRequiredClientCapability: -32021,
	UnsupportedProtocolVersion: -32022,
} as const;

/**
 * Whether `code` is specific to MCP 2026-07-28. The era probe also checks
 * the advertised revisions on an unsupported-version error.
 */
export function isModernErrorCode(code: unknown): boolean {
	return (
		code === MCPErrorCode.HeaderMismatch ||
		code === MCPErrorCode.MissingRequiredClientCapability ||
		code === MCPErrorCode.UnsupportedProtocolVersion
	);
}

/** Identity omp reports in `_meta` on every request. */
export const MCP_CLIENT_INFO: MCPImplementation = { name: "omp-coding-agent", version: "1.0.0" };

/**
 * The client capability that allows each `input_required` ask. A request
 * declares exactly the capabilities of the asks its caller can answer.
 */
export const MCP_ASK_CAPABILITIES = {
	"roots/list": { roots: {} },
	"elicitation/create": { elicitation: { form: {} } },
} as const satisfies Record<string, MCPClientCapabilities>;

/** An ask method omp can answer. */
export type MCPAskMethod = keyof typeof MCP_ASK_CAPABILITIES;

/** Capabilities of a request that answers only roots, which every caller can. */
export const MCP_CLIENT_CAPABILITIES: MCPClientCapabilities = MCP_ASK_CAPABILITIES["roots/list"];

const CACHEABLE_METHODS: Record<string, true> = {
	"server/discover": true,
	"tools/list": true,
	"prompts/list": true,
	"resources/list": true,
	"resources/templates/list": true,
	"resources/read": true,
};

const MRTR_METHODS: Record<string, true> = { "tools/call": true, "prompts/get": true, "resources/read": true };

/** Whether complete results of `method` carry `ttlMs` and `cacheScope`. */
export function isCacheableMethod(method: string): boolean {
	return Object.hasOwn(CACHEABLE_METHODS, method);
}

/** Whether a server may answer `method` with `input_required`. */
export function isMrtrMethod(method: string): boolean {
	return Object.hasOwn(MRTR_METHODS, method);
}

/** Fields every result carries. An absent `resultType` means `"complete"`. */
export interface MCPResult {
	resultType?: string;
	_meta?: Record<string, unknown>;
}

/** Caching hints on results of cacheable methods; see {@link isCacheableMethod}. */
export interface MCPCacheableResult extends MCPResult {
	/** Freshness window in milliseconds; absent or negative means immediately stale. */
	ttlMs?: number;
	/** `private` results are reusable only within the authorization context that fetched them. */
	cacheScope?: "public" | "private";
}

/** Result of `server/discover`: what `initialize` used to return, minus the session. */
export interface MCPDiscoverResult extends MCPCacheableResult {
	supportedVersions: string[];
	capabilities: MCPServerCapabilities;
	instructions?: string;
}

/** One server ask inside an `input_required` result. */
export interface MCPInputRequest {
	method: string;
	params?: Record<string, unknown>;
}

/** Interim result of a Multi Round-Trip Request: the server needs input before it can finish. */
export interface MCPInputRequiredResult extends MCPResult {
	resultType: "input_required";
	/** Asks keyed by server-assigned id; every key must be answered in the retry's `inputResponses`. */
	inputRequests?: Record<string, MCPInputRequest>;
	/** Opaque; echoed verbatim on the retry when present, never sent otherwise. */
	requestState?: string;
}

/** A titled choice: an entry of a field's `oneOf` or `items.anyOf`. */
const ElicitChoice = type({ "+": "delete", const: "string", "title?": "string" });
const ELICIT_FIELD_COMMON = { "+": "delete", "title?": "string", "description?": "string" } as const;
const ELICIT_NUMBER_FIELD = {
	...ELICIT_FIELD_COMMON,
	"minimum?": "number",
	"maximum?": "number",
	"default?": "number",
} as const;

/**
 * Params of a form-mode `elicitation/create` ask: the flat primitive fields
 * form mode allows. Decoding drops every key form mode does not define and
 * rejects a value of the wrong type, so nothing else a server sends reaches the form.
 */
export const MCPElicitRequest = type({
	"+": "delete",
	"mode?": "'form'",
	/** What the server asks and why, shown to the user. */
	message: "string",
	requestedSchema: {
		"+": "delete",
		type: "'object'",
		properties: {
			"[string]": type({
				...ELICIT_FIELD_COMMON,
				type: "'string'",
				"minLength?": "number",
				"maxLength?": "number",
				"format?": "'email' | 'uri' | 'date' | 'date-time'",
				"default?": "string",
				"enum?": "string[]",
				// The spec's legacy titled enum, which servers still send; see `choices`.
				"enumNames?": "string[]",
				"oneOf?": ElicitChoice.array(),
			})
				// One literal `type` per branch, so a bad key reports that branch's problem alone.
				.or({ ...ELICIT_NUMBER_FIELD, type: "'number'" })
				.or({ ...ELICIT_NUMBER_FIELD, type: "'integer'" })
				.or({ ...ELICIT_FIELD_COMMON, type: "'boolean'", "default?": "boolean" })
				.or({
					...ELICIT_FIELD_COMMON,
					type: "'array'",
					"minItems?": "number",
					"maxItems?": "number",
					items: type({
						"+": "delete",
						"type?": "'string'",
						"enum?": "string[]",
						"enumNames?": "string[]",
						"anyOf?": ElicitChoice.array(),
					}).narrow(
						(items, ctx) =>
							items.enum !== undefined || items.anyOf !== undefined || ctx.mustBe("a list of choices"),
					),
					"default?": "string[]",
				}),
		},
		"required?": "string[]",
	},
});
export type MCPElicitRequest = typeof MCPElicitRequest.infer;

/** One field of an elicitation form. */
export type MCPElicitFieldSchema = MCPElicitRequest["requestedSchema"]["properties"][string];

/** A value of an accepted elicitation's `content`. */
export type MCPElicitValue = string | number | boolean | string[];

/**
 * The user's answer to an elicitation: `accept` with the form's content,
 * `decline` when they refused, `cancel` when they dismissed it without choosing.
 */
export type MCPElicitResult =
	| { action: "accept"; content: Record<string, MCPElicitValue> }
	| { action: "decline" | "cancel" };

/** A server's `elicitation/create` as the form can put it, or why it cannot be shown. */
export type MCPElicitAsk = { request: MCPElicitRequest } | { problem: string };

/**
 * Decode the params of an `elicitation/create` into a form-mode request, or
 * name what makes it unusable: URL mode, a field shape the form cannot draw, a
 * required field the form never shows, or a choice list with a repeated entry.
 * Every path that shows a server's form reads its request through here.
 */
export function readElicitAsk(params: unknown): MCPElicitAsk {
	const request = MCPElicitRequest(params);
	if (request instanceof type.errors) return { problem: request.summary };
	const { properties, required } = request.requestedSchema;
	// A required field the form never shows could never be answered.
	const missing = required?.find(name => !Object.hasOwn(properties, name));
	if (missing !== undefined) return { problem: `it requires "${missing}", a field it does not define` };
	// `oneOf` matches exactly one entry: a repeated choice could never be picked.
	for (const name of Object.keys(properties)) {
		const field = properties[name];
		if (field.type === "string" && field.oneOf && new Set(field.oneOf.map(c => c.const)).size < field.oneOf.length) {
			return { problem: `its field "${name}" repeats a choice` };
		}
	}
	return { request };
}

/** Opt-in notification filter of `subscriptions/listen`. */
export interface MCPSubscriptionFilter {
	toolsListChanged?: boolean;
	promptsListChanged?: boolean;
	resourcesListChanged?: boolean;
	resourceSubscriptions?: string[];
}

/** First notification of every subscription; `params.notifications` is the subset the server honours. */
export const MCP_SUBSCRIPTION_ACKNOWLEDGED = "notifications/subscriptions/acknowledged";

/** `_meta` every request must carry: revision, capabilities, identity. */
export function requestMeta(capabilities: MCPClientCapabilities = MCP_CLIENT_CAPABILITIES): Record<string, unknown> {
	return {
		[MCPMeta.protocolVersion]: MCP_PROTOCOL_VERSION,
		[MCPMeta.clientCapabilities]: capabilities,
		[MCPMeta.clientInfo]: MCP_CLIENT_INFO,
	};
}

/**
 * `params` with the required request metadata merged over any caller `_meta`
 * (a progress token, private host hints), declaring `capabilities`. Never mutates `params`.
 */
export function withRequestMeta(
	params: Record<string, unknown> | undefined,
	capabilities?: MCPClientCapabilities,
): Record<string, unknown> {
	const callerMeta = isRecord(params?._meta) ? params._meta : undefined;
	return { ...params, _meta: { ...callerMeta, ...requestMeta(capabilities) } };
}

/**
 * Classify a result by its `resultType`.
 *
 * @throws when the result is not an object or names a type this client does not implement.
 */
export function resultTypeOf(result: unknown): "complete" | "input_required" {
	if (!isRecord(result)) throw new Error("MCP result is not an object");
	const type = result.resultType;
	if (type === undefined || type === "complete") return "complete";
	if (type === "input_required") return "input_required";
	throw new Error(`Unsupported MCP result type: ${String(type)}`);
}

/** The subscription a listen-stream notification belongs to: the id of its `subscriptions/listen` request. */
export function subscriptionIdOf(params: unknown): string | number | undefined {
	const meta = isRecord(params) && isRecord(params._meta) ? params._meta : undefined;
	const id = meta?.[MCPMeta.subscriptionId];
	return typeof id === "string" || typeof id === "number" ? id : undefined;
}

/** Whether `filter` asks for anything beyond the three list-change streams. */
export function hasResourceSubscriptions(filter: MCPSubscriptionFilter): boolean {
	return (filter.resourceSubscriptions?.length ?? 0) > 0;
}

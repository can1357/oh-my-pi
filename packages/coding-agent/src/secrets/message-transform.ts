import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { registerMessageCacheInvalidator } from "@oh-my-pi/pi-agent-core/compaction/message-cache";
import type {
	AnthropicCompactionPayload,
	AssistantMessage,
	Context,
	Message,
	ProviderPayload,
	ToolResultMessage,
	UserContentBlock,
} from "@oh-my-pi/pi-ai";
import { dropReasoningDetailsEnvelopes, isReasoningSourceSignature } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { collectJsonRegexSecretValues, mapJsonStrings } from "./placeholder-scan";
import { SecretValueSet } from "./placeholder";
import { kSeal, type SealableDetail } from "./sealed-details";

/**
 * Restore keyed placeholders in argument values for the executing tool only.
 * Argument keys name tool parameters and must remain unchanged.
 */
export function deobfuscateToolArguments(
	obfuscator: SecretObfuscator,
	args: Record<string, unknown>,
): Record<string, unknown> {
	if (!obfuscator.hasSecrets()) return args;
	return mapJsonStrings(args as JsonValue, s => obfuscator.deobfuscate(s)) as Record<string, unknown>;
}

/** Redact secrets inside a tool call's arguments (same JSON-walk exception as {@link deobfuscateToolArguments}). */
export function obfuscateToolArguments(
	obfuscator: SecretObfuscator,
	args: Record<string, unknown>,
	sharedRegexSecretValues?: ReadonlySet<string>,
): Record<string, unknown> {
	if (!obfuscator.hasSecrets()) return args;
	// `batch()` joins an outer batch when one is already open.
	return obfuscator.batch(() => {
		const regexSecretValues = sharedRegexSecretValues ?? collectJsonRegexSecretValues(obfuscator, args as JsonValue);
		return mapJsonStrings(args as JsonValue, s => obfuscator.obfuscate(s, regexSecretValues)) as Record<
			string,
			unknown
		>;
	});
}

/** Copy native replay containers only when a provider-visible plaintext field changes. */
function mapNativeArray(value: unknown, transform: (value: unknown) => unknown): unknown {
	if (!Array.isArray(value)) return value;
	let result: unknown[] | undefined;
	for (let index = 0; index < value.length; index++) {
		const next = transform(value[index]);
		if (next !== value[index]) {
			result ??= value.slice();
			result![index] = next;
		}
	}
	return result ?? value;
}

function mapNativeField(
	item: Record<string, unknown>,
	key: string,
	transform: (value: unknown) => unknown,
): Record<string, unknown> {
	const next = transform(item[key]);
	return next === item[key] ? item : { ...item, [key]: next };
}

/** Schema maps name properties/definitions; their keys are identifiers, not annotations. */
function mapNativeSchemaMap(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	let mapped: Record<string, unknown> | undefined;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		// Legacy dependencies can contain property-name arrays instead of schemas.
		const next = Array.isArray(value[key]) ? value[key] : mapNativeSchema(value[key], transform);
		if (next !== value[key]) {
			mapped ??= { ...value };
			mapped[key] = next;
		}
	}
	return mapped ?? value;
}

/** Walk schema-valued positions, rewriting only descriptive annotations and examples. */
function mapNativeSchema(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	let mapped: Record<string, unknown> | undefined;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const child = value[key];
		let next: unknown;
		switch (key) {
			case "title":
			case "description":
			case "$comment":
			case "example":
			case "examples":
				next = mapJsonStrings(child as JsonValue, transform);
				break;
			case "properties":
			case "patternProperties":
			case "$defs":
			case "definitions":
			case "dependentSchemas":
			case "dependencies":
				next = mapNativeSchemaMap(child, transform);
				break;
			case "items":
			case "additionalItems":
			case "additionalProperties":
			case "unevaluatedItems":
			case "unevaluatedProperties":
			case "contains":
			case "propertyNames":
			case "not":
			case "if":
			case "then":
			case "else":
			case "contentSchema":
			case "allOf":
			case "anyOf":
			case "oneOf":
			case "prefixItems":
				next = Array.isArray(child)
					? mapNativeArray(child, schema => mapNativeSchema(schema, transform))
					: mapNativeSchema(child, transform);
				break;
			default:
				// Constraints (including enum/const), execution defaults and unknown
				// extensions are not prose. Rewriting them can invalidate tool inputs.
				continue;
		}
		if (next !== child) {
			mapped ??= { ...value };
			mapped[key] = next;
		}
	}
	return mapped ?? value;
}

/** Dynamic history definitions only; static request tools are intentionally outside this visitor. */
function mapNativeToolDefinition(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	const text = (value: unknown): unknown => (typeof value === "string" ? transform(value) : value);
	switch (value.type) {
		case "function":
		case "tool_search":
			return mapNativeField(mapNativeField(value, "description", text), "parameters", schema =>
				mapNativeSchema(schema, transform),
			);
		case "namespace":
			return mapNativeField(mapNativeField(value, "description", text), "tools", tools =>
				mapNativeArray(tools, tool => mapNativeToolDefinition(tool, transform)),
			);
		case "custom":
			// Grammar definitions are executable validation controls, not prose.
			return mapNativeField(value, "description", text);
		case "mcp":
			// Connection credentials, endpoints and tool/approval selectors are transport controls.
			return mapNativeField(value, "server_description", text);
		case "shell":
			return mapNativeField(value, "environment", environment => {
				if (!isRecord(environment) || (environment.type !== "local" && environment.type !== "container_auto"))
					return environment;
				return mapNativeField(environment, "skills", skills =>
					mapNativeArray(skills, skill => {
						// Only descriptions are prose; references, paths and bundled bytes stay opaque.
						if (!isRecord(skill) || (environment.type === "container_auto" && skill.type !== "inline"))
							return skill;
						return mapNativeField(skill, "description", text);
					}),
				);
			});
		default:
			return value;
	}
}

/**
 * Responses history is a protocol, not arbitrary JSON. Only its plaintext slots
 * are walked; encrypted reasoning, IDs, tool names, images and file bytes stay
 * opaque. The same walk collects collisions and rewrites replay/preserve data.
 */
function mapNativeReplayItem(value: unknown, transform: (text: string) => string): unknown {
	if (!isRecord(value)) return value;
	const text = (value: unknown): unknown => (typeof value === "string" ? transform(value) : value);
	const content = (value: unknown): unknown =>
		typeof value === "string"
			? transform(value)
			: mapNativeArray(value, part => mapNativeReplayItem(part, transform));
	const args = (value: unknown): unknown => {
		if (typeof value !== "string") return mapJsonStrings(value as JsonValue, transform);
		let parsed: JsonValue;
		try {
			parsed = JSON.parse(value) as JsonValue;
		} catch {
			return transform(value);
		}
		const next = mapJsonStrings(parsed, transform);
		return next === parsed ? value : JSON.stringify(next);
	};
	switch (value.type) {
		case undefined:
			if (
				value.role !== "user" &&
				value.role !== "assistant" &&
				value.role !== "developer" &&
				value.role !== "system"
			)
				return value;
			return mapNativeField(value, "content", content);
		case "message":
			return mapNativeField(value, "content", content);
		case "input_text":
		case "output_text":
		case "summary_text":
		case "reasoning_text":
			return mapNativeField(value, "text", text);
		case "refusal":
			return mapNativeField(value, "refusal", text);
		case "reasoning":
			return mapNativeField(mapNativeField(value, "summary", content), "content", content);
		case "compaction":
		case "compaction_summary":
			return mapNativeField(value, "summary", content);
		case "function_call":
			// Nonempty encrypted argument metadata denotes opaque collaboration data.
			if (Array.isArray(value.encrypted_function_args) && value.encrypted_function_args.length > 0) return value;
			return mapNativeField(value, "arguments", args);
		case "file_search_call":
			return mapNativeField(
				mapNativeField(value, "queries", queries => mapNativeArray(queries, text)),
				"results",
				results =>
					mapNativeArray(results, result => {
						if (!isRecord(result)) return result;
						return mapNativeField(
							mapNativeField(mapNativeField(result, "text", text), "filename", text),
							"attributes",
							attributes => {
								if (!isRecord(attributes)) return attributes;
								// File-search attributes are a flat string/number/boolean map, not arbitrary JSON.
								let mapped: Record<string, unknown> | undefined;
								for (const key of Object.keys(attributes)) {
									const next = text(attributes[key]);
									if (next !== attributes[key]) {
										mapped ??= { ...attributes };
										mapped[key] = next;
									}
								}
								return mapped ?? attributes;
							},
						);
					}),
			);
		case "web_search_call":
			return mapNativeField(value, "action", action => {
				if (!isRecord(action)) return action;
				switch (action.type) {
					case "search":
						return mapNativeField(
							mapNativeField(
								mapNativeField(action, "queries", queries => mapNativeArray(queries, text)),
								"query",
								text,
							),
							"sources",
							sources =>
								mapNativeArray(sources, source =>
									isRecord(source) && source.type === "url" ? mapNativeField(source, "url", text) : source,
								),
						);
					case "open_page":
						return mapNativeField(action, "url", text);
					case "find_in_page":
						return mapNativeField(mapNativeField(action, "pattern", text), "url", text);
					default:
						return action;
				}
			});
		case "tool_search_call":
		case "mcp_approval_request":
			return mapNativeField(value, "arguments", args);
		case "tool_search_output":
		case "additional_tools":
			return mapNativeField(value, "tools", tools =>
				mapNativeArray(tools, tool => mapNativeToolDefinition(tool, transform)),
			);
		case "mcp_call":
			return mapNativeField(mapNativeField(mapNativeField(value, "arguments", args), "output", text), "error", text);
		case "custom_tool_call":
			return mapNativeField(value, "input", text);
		case "function_call_output":
		case "custom_tool_call_output":
		case "local_shell_call_output":
		case "apply_patch_call_output":
			return mapNativeField(value, "output", content);
		case "code_interpreter_call":
			return mapNativeField(mapNativeField(value, "code", text), "outputs", content);
		case "logs":
			return mapNativeField(value, "logs", text);
		case "computer_call":
			return mapNativeField(
				mapNativeField(value, "action", action => mapNativeReplayItem(action, transform)),
				"actions",
				content,
			);
		case "type":
			return mapNativeField(value, "text", text);
		case "shell_call":
		case "local_shell_call":
			return mapNativeField(value, "action", action => {
				if (!isRecord(action)) return action;
				let result = mapNativeField(action, "commands", commands => mapNativeArray(commands, text));
				result = mapNativeField(result, "command", command => mapNativeArray(command, text));
				result = mapNativeField(result, "env", env => mapJsonStrings(env as JsonValue, transform));
				return mapNativeField(result, "working_directory", text);
			});
		case "shell_call_output":
			return mapNativeField(value, "output", output =>
				mapNativeArray(output, part =>
					isRecord(part) ? mapNativeField(mapNativeField(part, "stdout", text), "stderr", text) : part,
				),
			);
		case "apply_patch_call":
			return mapNativeField(value, "operation", operation =>
				isRecord(operation) ? mapNativeField(mapNativeField(operation, "path", text), "diff", text) : operation,
			);
		case "mcp_list_tools":
			return mapNativeField(mapNativeField(value, "error", text), "tools", tools =>
				mapNativeArray(tools, tool => {
					if (!isRecord(tool)) return tool;
					return mapNativeField(
						mapNativeField(mapNativeField(tool, "description", text), "input_schema", schema =>
							mapNativeSchema(schema, transform),
						),
						"annotations",
						annotations => mapJsonStrings(annotations as JsonValue, transform),
					);
				}),
			);
		case "mcp_approval_response":
			return mapNativeField(value, "reason", text);
		default:
			return value;
	}
}

/** Collect native plaintext before any replay fields lose regex values through redaction. */
export function collectNativeReplayRegexSecretValues(
	obfuscator: SecretObfuscator,
	message: { providerPayload?: ProviderPayload; preserveData?: Record<string, unknown> },
	values: Set<string>,
): void {
	if (!obfuscator.hasSecrets()) return;
	const payload = message.providerPayload;
	const remote = message.preserveData?.openaiRemoteCompaction;
	if (payload?.type !== "openaiResponsesHistory" && !isRecord(remote)) return;
	const collectItem = (item: unknown): unknown =>
		mapNativeReplayItem(item, text => {
			for (const value of obfuscator.collectRegexSecretValuesForObfuscation(text)) values.add(value);
			return text;
		});
	if (payload?.type === "openaiResponsesHistory") mapNativeArray(payload.items, collectItem);
	if (isRecord(remote)) {
		if (payload?.type !== "openaiResponsesHistory" || remote.replacementHistory !== payload.items) {
			mapNativeArray(remote.replacementHistory, collectItem);
		}
		collectItem(remote.compactionItem);
	}
}

/** Re-obfuscate native replay and its next-compaction source with one collision set. */
export function obfuscateNativeReplay<
	T extends { providerPayload?: ProviderPayload; preserveData?: Record<string, unknown> },
>(obfuscator: SecretObfuscator, message: T, sharedRegexSecretValues: ReadonlySet<string>): T {
	if (!obfuscator.hasSecrets()) return message;
	return transformNativeReplayText(message, text => obfuscator.obfuscate(text, sharedRegexSecretValues));
}

export function transformNativeReplayText<
	T extends { providerPayload?: ProviderPayload; preserveData?: Record<string, unknown> },
>(message: T, transform: (text: string) => string): T {
	const payload = message.providerPayload;
	const remote = message.preserveData?.openaiRemoteCompaction;
	if (payload?.type !== "openaiResponsesHistory" && !isRecord(remote)) return message;
	const mapItem = (item: unknown): unknown => mapNativeReplayItem(item, transform);
	const items = payload?.type === "openaiResponsesHistory" ? mapNativeArray(payload.items, mapItem) : undefined;
	const providerPayload =
		payload?.type === "openaiResponsesHistory" && items !== payload.items
			? { ...payload, items: items as Array<Record<string, unknown>> }
			: payload;
	let preserveData = message.preserveData;
	if (isRecord(remote)) {
		const replacementHistory =
			payload?.type === "openaiResponsesHistory" && remote.replacementHistory === payload.items
				? items
				: mapNativeArray(remote.replacementHistory, mapItem);
		const compactionItem = mapItem(remote.compactionItem);
		if (replacementHistory !== remote.replacementHistory || compactionItem !== remote.compactionItem) {
			preserveData = {
				...preserveData,
				openaiRemoteCompaction: {
					...remote,
					replacementHistory,
					...(compactionItem !== remote.compactionItem ? { compactionItem } : {}),
				},
			};
		}
	}
	return providerPayload === payload && preserveData === message.preserveData
		? message
		: {
				...message,
				...(providerPayload !== payload ? { providerPayload } : {}),
				...(preserveData !== message.preserveData ? { preserveData } : {}),
			};
}

// ═══════════════════════════════════════════════════════════════════════════
// Outbound obfuscation (local → provider)
// ═══════════════════════════════════════════════════════════════════════════

type UserFacingMessage = Extract<Message, { role: "user" | "developer" | "toolResult" }>;

/**
 * What one {@link redactToolResult} pass learned about a result's `details`
 * object under the obfuscator's `projection`.
 */
export interface ToolDetailsRedaction {
	readonly details: unknown;
	readonly projection: object;
	/** Regex values collected from the details, in collection order. */
	readonly values: readonly string[];
	/** Whether redaction could change some detail key or string. */
	readonly dirty: boolean;
	/** `contentKey` of a shared-values set under which redacting the details is the identity. */
	readonly fixedUnder: string;
}

/** Mask execution output before it crosses into hooks, events, or history. */
export function obfuscateToolResult(
	obfuscator: SecretObfuscator,
	result: AgentToolResult<unknown>,
	known?: ToolDetailsRedaction,
): AgentToolResult<unknown> {
	return redactToolResult(obfuscator, result, known).result;
}

/**
 * {@link obfuscateToolResult}, also reporting what it learned about the
 * details when it returns them as-is. Given such a report for the same
 * details object under the current projection, the details are not walked
 * again: pass one only when nothing can have mutated them since.
 */
export function redactToolResult(
	obfuscator: SecretObfuscator,
	result: AgentToolResult<unknown>,
	known?: ToolDetailsRedaction,
): { result: AgentToolResult<unknown>; details?: ToolDetailsRedaction } {
	if (!obfuscator.obfuscates()) return { result };
	return obfuscator.batch(() => {
		const sharedRegexSecretValues = new SecretValueSet();
		const projectionKey = obfuscator.projectionKey;
		let contentDirty = false;
		const collectContent = (text: string): string => {
			if (obfuscator.collectTextForObfuscation(text, sharedRegexSecretValues)) contentDirty = true;
			return text;
		};
		const content = result.content;
		const metadata = result.providerMetadata;
		for (const block of content) mapToolResultBlock(block, collectContent);
		const reused =
			known !== undefined && known.details === result.details && known.projection === obfuscator.projectionKey
				? known
				: undefined;
		let detailsValues: readonly string[];
		let detailsDirty = false;
		let cleanNodes: Set<object> | undefined;
		// Live updates and hook results can be mutated in place. Only the
		// synchronous delivery report above is safe to reuse by identity.
		if (reused) {
			detailsValues = reused.values;
			detailsDirty = reused.dirty;
			for (const value of detailsValues) sharedRegexSecretValues.add(value);
		} else {
			const collected = sharedRegexSecretValues.size === 0 ? sharedRegexSecretValues : new SecretValueSet();
			detailsDirty = collectToolResultDetails(
				result.details,
				text => obfuscator.collectTextForObfuscation(text, collected),
				node => (cleanNodes ??= new Set()).add(node),
				projectionKey,
			);
			detailsValues = [...collected];
			if (collected !== sharedRegexSecretValues) {
				for (const value of detailsValues) sharedRegexSecretValues.add(value);
			}
		}
		let metadataDirty = false;
		if (metadata) {
			mapToolResultMetadata(metadata, text => {
				if (obfuscator.collectTextForObfuscation(text, sharedRegexSecretValues)) metadataDirty = true;
				return text;
			});
		}
		const learned = (): ToolDetailsRedaction | undefined =>
			projectionKey === obfuscator.projectionKey
				? {
						details: result.details,
						projection: projectionKey,
						values: detailsValues,
						dirty: detailsDirty,
						fixedUnder: sharedRegexSecretValues.contentKey,
					}
				: undefined;
		// All strings (including detail keys) were clean under one registry, so
		// a second tree walk with the empty shared set cannot change any field.
		if (!contentDirty && !detailsDirty && !metadataDirty && projectionKey === obfuscator.projectionKey)
			return { result, details: learned() };
		const redact = (text: string): string => obfuscator.obfuscate(text, sharedRegexSecretValues);
		const mapContent = (): typeof content | undefined => {
			let mapped: typeof content | undefined;
			for (let index = 0; index < content.length; index++) {
				const block = content[index];
				const next = mapToolResultBlock(block, redact);
				if (next === block) continue;
				mapped ??= content.slice();
				mapped[index] = next;
			}
			return mapped;
		};
		const skippedContent = !contentDirty && projectionKey === obfuscator.projectionKey && content.length > 0;
		let mappedContent = skippedContent ? undefined : mapContent();
		const skippedMetadata = Boolean(metadata) && !metadataDirty && projectionKey === obfuscator.projectionKey;
		let providerMetadata = metadata && (skippedMetadata ? metadata : mapToolResultMetadata(metadata, redact));
		// Redaction is a function of the text, the shared values and the
		// registry: clean details (no literals, regex values or `$$` candidates)
		// and details known fixed under these values stay as they are, unless
		// something minted since Pass 1.
		const keepDetails =
			projectionKey === obfuscator.projectionKey &&
			(!detailsDirty || reused?.fixedUnder === sharedRegexSecretValues.contentKey);
		const prunedDetails = !keepDetails && !reused && projectionKey === obfuscator.projectionKey;
		const isClean = (node: SealableDetail): boolean =>
			node[kSeal]?.cleanUnder === projectionKey || cleanNodes?.has(node) === true;
		let details = keepDetails
			? result.details
			: mapToolResultDetails(result.details, redact, prunedDetails ? isClean : undefined);
		// A lazy key resolution or mint mid-Pass-2 invalidates earlier clean skips.
		if (projectionKey !== obfuscator.projectionKey) {
			if (skippedContent) mappedContent = mapContent();
			if (skippedMetadata && metadata) providerMetadata = mapToolResultMetadata(metadata, redact);
			if (prunedDetails || (keepDetails && result.details !== null && result.details !== undefined))
				details = mapToolResultDetails(result.details, redact);
		}
		const detailsReport = details === result.details ? learned() : undefined;
		if (!mappedContent && details === result.details && providerMetadata === metadata)
			return { result, details: detailsReport };
		return {
			result: { ...result, content: mappedContent ?? content, details, providerMetadata },
			details: detailsReport,
		};
	});
}

function mapToolResultBlock(block: UserContentBlock, transform: (text: string) => string): typeof block {
	if (block.type === "text") {
		const text = transform(block.text);
		return text === block.text ? block : { ...block, text };
	}
	if (block.type === "image") {
		const { providerFile } = block;
		const url = typeof block.url === "string" ? transform(block.url) : block.url;
		let mappedFile = providerFile;
		if (providerFile) {
			const id = typeof providerFile.id === "string" ? transform(providerFile.id) : providerFile.id;
			const uri = typeof providerFile.uri === "string" ? transform(providerFile.uri) : providerFile.uri;
			if (id !== providerFile.id || uri !== providerFile.uri) mappedFile = { ...providerFile, id, uri };
		}
		return url === block.url && mappedFile === providerFile ? block : { ...block, url, providerFile: mappedFile };
	}
	if (block.type === "video" && block.preview) {
		const preview = mapToolResultBlock(block.preview, transform);
		return preview === block.preview
			? block
			: { ...block, preview: preview.type === "image" ? preview : block.preview };
	}
	return block;
}

function isDetailRecord(value: object): value is Record<string, unknown> {
	return isRecord(value) && !ArrayBuffer.isView(value) && !(value instanceof ArrayBuffer) && !(value instanceof Blob);
}

function isBinaryDetail(record: Record<string, unknown>, key: string): boolean {
	return (
		(key === "data" && (record.type === "image" || record.type === "audio")) ||
		(key === "blob" && typeof record.mimeType === "string")
	);
}

/**
 * Remember only verified clean containers: a getter can return a different object during redaction.
 * A sealed record that scanned clean under `projection` holds nothing to collect and is not walked again.
 */
function collectToolResultDetails(
	value: unknown,
	collect: (text: string) => boolean,
	markClean: (node: object) => void,
	projection: object,
): boolean {
	if (typeof value === "string") return collect(value);
	if (value === null || typeof value !== "object") return false;
	const { [kSeal]: seal }: SealableDetail = value;
	if (seal?.cleanUnder === projection) return false;
	let dirty = false;
	if (Array.isArray(value)) {
		for (let i = 0; i < value.length; i++)
			if (collectToolResultDetails(value[i], collect, markClean, projection)) dirty = true;
	} else if (value instanceof Headers) {
		for (const [, header] of value) if (collect(header)) dirty = true;
	} else if (isDetailRecord(value)) {
		for (const key in value) {
			if (!Object.hasOwn(value, key)) continue;
			if (collect(key)) dirty = true;
			const child = value[key];
			if (typeof child !== "string" && (child === null || typeof child !== "object")) continue;
			if (!isBinaryDetail(value, key) && collectToolResultDetails(child, collect, markClean, projection))
				dirty = true;
		}
	}
	if (dirty) return true;
	if (seal) seal.cleanUnder = projection;
	else markClean(value);
	return false;
}

/** Details are tool-defined data, including dynamic keys (such as filenames). */
function mapToolResultDetails(
	value: unknown,
	transform: (text: string) => string,
	isClean?: (node: object) => boolean,
): unknown {
	if (typeof value === "string") return transform(value);
	if (value === null || typeof value !== "object") return value;
	if (isClean?.(value)) return value;
	if (Array.isArray(value)) return mapNativeArray(value, item => mapToolResultDetails(item, transform, isClean));
	if (value instanceof Headers) {
		let mapped: Headers | undefined;
		for (const [name, header] of value) {
			const next = transform(header);
			if (next === header) continue;
			mapped ??= new Headers(value);
			mapped.set(name, next);
		}
		return mapped ?? value;
	}
	if (!isDetailRecord(value)) return value;
	let mapped: Record<string, unknown> | undefined;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const mappedKey = transform(key);
		const child = value[key];
		if (mappedKey === key && typeof child !== "string" && (child === null || typeof child !== "object")) continue;
		const next = isBinaryDetail(value, key) ? child : mapToolResultDetails(child, transform, isClean);
		if (mappedKey === key && next === child) continue;
		mapped ??= { ...value };
		if (mappedKey !== key) delete mapped[key];
		Object.defineProperty(mapped, mappedKey, { value: next, enumerable: true, configurable: true, writable: true });
	}
	return mapped ?? value;
}

function mapToolResultMetadata(
	metadata: NonNullable<AgentToolResult["providerMetadata"]>,
	transform: (text: string) => string,
): NonNullable<AgentToolResult["providerMetadata"]> {
	if (metadata.type !== "computer") return metadata;
	const { screenshot, acknowledgedSafetyChecks } = metadata;
	let mappedScreenshot = screenshot;
	if (screenshot.file_id !== undefined) {
		const file_id = transform(screenshot.file_id);
		if (file_id !== screenshot.file_id) mappedScreenshot = { type: screenshot.type, file_id };
	} else if (typeof screenshot.image_url === "string" && !screenshot.image_url.startsWith("data:")) {
		const image_url = transform(screenshot.image_url);
		if (image_url !== screenshot.image_url) mappedScreenshot = { type: screenshot.type, image_url };
	}
	let mappedChecks: typeof acknowledgedSafetyChecks | undefined;
	for (let index = 0; index < acknowledgedSafetyChecks.length; index++) {
		const check = acknowledgedSafetyChecks[index];
		const id = transform(check.id);
		const code = typeof check.code === "string" ? transform(check.code) : check.code;
		const message = typeof check.message === "string" ? transform(check.message) : check.message;
		if (id === check.id && code === check.code && message === check.message) continue;
		mappedChecks ??= acknowledgedSafetyChecks.slice();
		mappedChecks[index] = { ...check, id, code, message };
	}
	return mappedScreenshot === screenshot && !mappedChecks
		? metadata
		: {
				...metadata,
				screenshot: mappedScreenshot,
				acknowledgedSafetyChecks: mappedChecks ?? acknowledgedSafetyChecks,
			};
}

/**
 * Obfuscate `text` blocks of a content array; image and other blocks pass through. Returns `content`
 * itself when nothing changed. Shared by outbound provider redaction and the advisor's context view.
 */
export function obfuscateTextBlocks<C extends readonly UserContentBlock[]>(
	obfuscator: SecretObfuscator,
	content: C,
	sharedRegexSecretValues?: ReadonlySet<string>,
): C | UserContentBlock[] {
	let result: UserContentBlock[] | undefined;
	for (let index = 0; index < content.length; index++) {
		const block = content[index];
		if (block.type !== "text") continue;
		const text = obfuscator.obfuscate(block.text, sharedRegexSecretValues);
		if (text === block.text) continue;
		result ??= content.slice();
		result[index] = { ...block, text };
	}
	return result ?? content;
}

/**
 * Re-obfuscate assistant content before it returns to a provider after session
 * restoration, removing friendly prefixes made unsafe by this batch. A changed
 * thinking block loses its byte-bound replay signature, and so does a tool call
 * whose arguments changed: the Gemini `thoughtSignature` is an encrypted
 * attestation over the function call it rides on, so replaying obfuscated
 * arguments under a signature issued for the raw ones pairs a valid signature
 * with a payload it does not cover. `intent` and `rawBlock` are harness-side
 * fields the signed part never carries, so they keep it. Either change also
 * drops the turn's chat-completions `reasoning_details` envelope, which holds
 * the raw reasoning text and every call's signature.
 * https://ai.google.dev/gemini-api/docs/thought-signatures
 *
 * `keepSignedThinking` leaves signed thinking as received, for transforms that
 * redact nothing and so do not justify losing the signature.
 */
export function transformAssistantReplayText(
	content: AssistantMessage["content"],
	transform: (text: string) => string,
	options?: { keepSignedThinking?: boolean },
): AssistantMessage["content"] {
	let changed = false;
	let replayStateChanged = false;
	const result = content.map((block): AssistantMessage["content"][number] => {
		if (block.type === "text") {
			const text = transform(block.text);
			if (text === block.text) return block;
			changed = true;
			return { ...block, text };
		}
		if (block.type === "thinking") {
			const signature = block.thinkingSignature;
			if (options?.keepSignedThinking && signature && !isReasoningSourceSignature(signature)) return block;
			const thinking = transform(block.thinking);
			if (thinking === block.thinking) return block;
			changed = true;
			replayStateChanged = true;
			return { ...block, thinking, thinkingSignature: undefined };
		}
		if (block.type === "toolCall") {
			const args = mapJsonStrings(block.arguments as JsonValue, transform) as Record<string, unknown>;
			const intent = block.intent === undefined ? undefined : transform(block.intent);
			const rawBlock = block.rawBlock === undefined ? undefined : transform(block.rawBlock);
			if (args === block.arguments && intent === block.intent && rawBlock === block.rawBlock) return block;
			changed = true;
			if (args === block.arguments) return { ...block, intent, rawBlock };
			replayStateChanged = true;
			return { ...block, arguments: args, intent, rawBlock, thoughtSignature: undefined };
		}
		return block;
	});
	if (!changed) return content;
	return replayStateChanged ? dropReasoningDetailsEnvelopes(result) : result;
}

/**
 * Harness file metadata riding on a natively-replayed compaction summary.
 * The provider converter emits it beside the verbatim block's retained tail, so it must pass
 * the same outbound boundary as the summary text it was split from. The
 * verbatim block content itself stays untouched: it must match the opaque
 * provider state replayed beside it.
 */
function anthropicCompactionPayload(message: Message): AnthropicCompactionPayload | undefined {
	if (message.role !== "user" && message.role !== "developer" && message.role !== "assistant") return undefined;
	const payload = message.providerPayload;
	return payload?.type === "anthropicCompaction" ? payload : undefined;
}

function anthropicCompactionFilesText(message: Message): string | undefined {
	const filesText = anthropicCompactionPayload(message)?.filesText;
	return typeof filesText === "string" && filesText.length > 0 ? filesText : undefined;
}

function obfuscateAnthropicCompactionFiles(
	obfuscator: SecretObfuscator,
	payload: AnthropicCompactionPayload,
	sharedRegexSecretValues: SecretValueSet,
): AnthropicCompactionPayload {
	const filesText =
		payload.filesText === undefined ? undefined : obfuscator.obfuscate(payload.filesText, sharedRegexSecretValues);
	let retainedChanged = false;
	const retainedFiles = payload.retainedFiles?.map(files => {
		const text = obfuscator.obfuscate(files.text, sharedRegexSecretValues);
		if (text === files.text) return files;
		retainedChanged = true;
		return { ...files, text };
	});
	if (filesText === payload.filesText && !retainedChanged) return payload;
	return { ...payload, filesText, retainedFiles };
}

/**
 * Only settled history has the message-cache immutability contract. Remember
 * results that contributed no regex values and the batch in which their text
 * was safe to replay. Never store plaintext secrets on another message.
 */
const kToolHistoryScan = Symbol("toolHistoryScan");
interface HistoryToolResult extends ToolResultMessage {
	[kToolHistoryScan]?: { projection?: object; fixedUnder?: number; texts?: readonly string[] };
}

registerMessageCacheInvalidator(message => {
	if (message.role !== "toolResult") return;
	const result: HistoryToolResult = message;
	delete result[kToolHistoryScan];
});

/** SDK callers can also edit a message without going through the history owner. */
function matchesToolTexts(message: ToolResultMessage, texts: readonly string[]): boolean {
	let index = 0;
	for (const block of message.content) {
		if (block.type === "text" && block.text !== texts[index++]) return false;
	}
	return index === texts.length;
}

function collectToolHistory(obfuscator: SecretObfuscator, message: HistoryToolResult, shared: SecretValueSet): void {
	const projection = obfuscator.projectionKey;
	const scan = message[kToolHistoryScan];
	if (scan?.projection === projection && scan.texts && matchesToolTexts(message, scan.texts)) return;
	if (scan) {
		scan.projection = undefined;
		scan.texts = undefined;
		scan.fixedUnder = undefined;
	}
	let empty = true;
	for (const block of message.content) {
		if (block.type !== "text") continue;
		for (const value of obfuscator.collectRegexSecretValuesForObfuscation(block.text)) {
			empty = false;
			shared.add(value);
		}
	}
	if (!empty || projection !== obfuscator.projectionKey) return;
	if (scan) {
		scan.projection = projection;
	} else if (Object.isExtensible(message)) {
		// Non-enumerable: spreading a message with replaced content must not copy the scan.
		Object.defineProperty(message, kToolHistoryScan, { value: { projection }, configurable: true });
	}
}

function obfuscateToolHistory(
	obfuscator: SecretObfuscator,
	message: HistoryToolResult,
	shared: SecretValueSet,
): UserContentBlock[] {
	// A mint earlier in either pass can invalidate a scan from collection.
	// A later message can also make a previously safe friendly prefix unsafe.
	const scan = message[kToolHistoryScan];
	if (scan?.projection !== obfuscator.projectionKey) return obfuscateTextBlocks(obfuscator, message.content, shared);
	const epoch = obfuscator.sharedEpoch(shared);
	if (epoch !== undefined && scan.fixedUnder === epoch) return message.content;
	const content = obfuscateTextBlocks(obfuscator, message.content, shared);
	if (content === message.content && scan.projection === obfuscator.projectionKey) {
		if (!scan.texts) {
			const texts: string[] = [];
			for (const block of content) {
				if (block.type === "text") texts.push(block.text);
			}
			scan.texts = texts;
		}
		scan.fixedUnder = epoch;
	}
	return content;
}

function collectMessageRegexSecretValues(obfuscator: SecretObfuscator, messages: Message[]): SecretValueSet {
	const values = new SecretValueSet();
	const addText = (text: string | undefined): void => {
		if (text === undefined) return;
		for (const value of obfuscator.collectRegexSecretValuesForObfuscation(text)) {
			values.add(value);
		}
	};
	for (const message of messages) {
		// File metadata replayed beside a native compaction block carries the
		// same harness paths as the summary text, so its regex-secret values
		// join the shared set.
		const compactionFiles = anthropicCompactionFilesText(message);
		if (compactionFiles !== undefined) addText(compactionFiles);
		for (const files of anthropicCompactionPayload(message)?.retainedFiles ?? []) addText(files.text);
		if (message.role === "user" || message.role === "developer" || message.role === "assistant") {
			collectNativeReplayRegexSecretValues(obfuscator, message, values);
		}
		if (message.role === "assistant") {
			for (const block of message.content) {
				if (block.type === "text") addText(block.text);
				else if (block.type === "thinking") addText(block.thinking);
				else if (block.type === "toolCall") {
					for (const value of collectJsonRegexSecretValues(obfuscator, block.arguments as JsonValue)) {
						values.add(value);
					}
					addText(block.intent);
					addText(block.rawBlock);
				}
			}
			continue;
		}
		if (message.role !== "user" && message.role !== "toolResult" && message.role !== "developer") {
			continue;
		}
		const target = message as UserFacingMessage;
		if (typeof target.content === "string") {
			addText(target.content);
			continue;
		}
		if (target.role === "toolResult") {
			collectToolHistory(obfuscator, target, values);
			continue;
		}
		for (const block of target.content) {
			if (block.type === "text") addText(block.text);
		}
	}
	return values;
}

/**
 * Redact secrets from outbound messages. User messages, tool results, and
 * developer messages of any attribution are obfuscated: agent-attributed
 * notices (background job results, hook and extension messages) carry command
 * text and output just like tool results do.
 * Assistant replay is also scanned for plaintext (including in legacy history).
 * Inline image bytes are never walked.
 */
export function obfuscateMessages(obfuscator: SecretObfuscator, messages: Message[]): Message[] {
	if (!obfuscator.obfuscates()) return messages;
	return obfuscator.batch(() => obfuscateMessageBatch(obfuscator, messages), "history");
}

function obfuscateMessageBatch(obfuscator: SecretObfuscator, messages: Message[]): Message[] {
	const sharedRegexSecretValues = collectMessageRegexSecretValues(obfuscator, messages);
	let changed = false;
	const result = messages.map((message): Message => {
		let current = message;
		const compactionPayload = anthropicCompactionPayload(current);
		if (compactionPayload !== undefined) {
			const providerPayload = obfuscateAnthropicCompactionFiles(
				obfuscator,
				compactionPayload,
				sharedRegexSecretValues,
			);
			if (providerPayload !== compactionPayload) {
				current = { ...current, providerPayload } as Message;
				changed = true;
			}
		}
		if (current.role === "user" || current.role === "developer" || current.role === "assistant") {
			const replay = obfuscateNativeReplay(obfuscator, current, sharedRegexSecretValues);
			if (replay !== current) {
				changed = true;
				current = replay;
			}
		}
		if (current.role !== "user" && current.role !== "toolResult" && current.role !== "developer") {
			if (current.role !== "assistant") return current;
			const content = transformAssistantReplayText(current.content, text =>
				obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(
					obfuscator.obfuscate(text, sharedRegexSecretValues),
					sharedRegexSecretValues,
				),
			);
			if (content === current.content) return current;
			changed = true;
			return { ...current, content };
		}
		const target = current as UserFacingMessage;
		if (typeof target.content === "string") {
			const content = obfuscator.obfuscate(target.content, sharedRegexSecretValues);
			if (content === target.content) return current;
			changed = true;
			return { ...target, content } as Message;
		}
		const content =
			target.role === "toolResult"
				? obfuscateToolHistory(obfuscator, target, sharedRegexSecretValues)
				: obfuscateTextBlocks(obfuscator, target.content, sharedRegexSecretValues);
		if (content === target.content) return current;
		changed = true;
		return { ...target, content } as Message;
	});
	return changed ? result : messages;
}

/**
 * Redact outbound provider context. Only conversation messages are rewritten;
 * the static system prompt and tool schemas pass through unchanged.
 */
export function obfuscateProviderContext(obfuscator: SecretObfuscator | undefined, context: Context): Context {
	if (!obfuscator?.obfuscates()) return context;
	const messages = obfuscateMessages(obfuscator, context.messages);
	return messages === context.messages ? context : { ...context, messages };
}

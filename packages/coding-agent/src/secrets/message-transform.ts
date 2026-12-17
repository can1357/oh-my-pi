import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import type {
	AnthropicCompactionPayload,
	AssistantMessage,
	Context,
	Message,
	ProviderPayload,
	UserContentBlock,
} from "@oh-my-pi/pi-ai";
import { clearStreamingPartialJson, getStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { dropReasoningDetailsEnvelopes, parseReasoningDetailsSignature } from "@oh-my-pi/pi-ai/utils/reasoning-source";
import { isRecord, tryParseJson } from "@oh-my-pi/pi-utils";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { collectJsonRegexSecretValues, mapJsonKeysAndStrings, mapJsonStrings } from "./placeholder-scan";
import { SecretValueSet } from "./placeholder";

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
export function mapNativeSchema(value: unknown, transform: (text: string) => string): unknown {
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

/**
 * Return true when a JSON Schema is cyclic or when any non-annotation schema
 * key or string value (such as property names, `required`, `$ref`, `enum`,
 * `const`, `default`, or `pattern`) changes under secret obfuscation — meaning
 * annotation-only scrubbing (`mapNativeSchema`) cannot safely send the schema
 * without leaking a secret or altering its validation contract.
 */
export function schemaHasSecretConstraint(value: unknown, obfuscator: SecretObfuscator): boolean {
	if (!isRecord(value) || !obfuscator.obfuscates()) return false;
	const visiting = new WeakSet<object>();
	const visited = new WeakSet<object>();
	const hasCycle = (node: unknown): boolean => {
		if (node === null || typeof node !== "object") return false;
		if (visiting.has(node)) return true;
		if (visited.has(node)) return false;
		visiting.add(node);
		if (Array.isArray(node)) {
			for (const item of node) {
				if (hasCycle(item)) return true;
			}
		} else {
			for (const key in node) {
				if (Object.hasOwn(node, key) && hasCycle((node as Record<string, unknown>)[key])) return true;
			}
		}
		visiting.delete(node);
		visited.add(node);
		return false;
	};
	if (hasCycle(value)) return true;
	return obfuscator.batch(() => {
		const redact = (text: string): string => obfuscator.obfuscate(text);
		const proseScrubbed = mapNativeSchema(value, redact);
		const fullyScrubbed = mapJsonKeysAndStrings(proseScrubbed as JsonValue, redact);
		return fullyScrubbed !== proseScrubbed;
	});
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
		case "computer_call": {
			let mapped = mapNativeField(
				mapNativeField(value, "action", action => mapNativeReplayItem(action, transform)),
				"actions",
				content,
			);
			mapped = mapNativeField(mapped, "pending_safety_checks", checks =>
				mapNativeArray(checks, check => (isRecord(check) ? mapNativeField(check, "message", text) : check)),
			);
			return mapped;
		}
		case "computer_call_output": {
			let mapped = mapNativeField(value, "output", output => {
				if (!isRecord(output)) return output;
				let next = mapNativeField(output, "file_id", text);
				if (typeof next.image_url === "string" && !next.image_url.startsWith("data:")) {
					next = mapNativeField(next, "image_url", text);
				}
				return next;
			});
			mapped = mapNativeField(mapped, "acknowledged_safety_checks", checks =>
				mapNativeArray(checks, check =>
					isRecord(check) ? mapNativeField(mapNativeField(check, "code", text), "message", text) : check,
				),
			);
			return mapped;
		}
		case "input_image":
			return typeof value.image_url === "string" && !value.image_url.startsWith("data:")
				? mapNativeField(value, "image_url", text)
				: value;
		case "input_file":
			return mapNativeField(mapNativeField(value, "file_url", text), "filename", text);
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
		let needsRedaction = false;
		const collect = (text: string): string => {
			if (obfuscator.collectTextForObfuscation(text, sharedRegexSecretValues)) needsRedaction = true;
			return text;
		};
		const content = result.content;
		const metadata = result.providerMetadata;
		for (const block of content) mapToolResultBlock(block, collect);
		const reused =
			known !== undefined && known.details === result.details && known.projection === projectionKey
				? known
				: undefined;
		let detailsValues: readonly string[];
		let detailsDirty = false;
		if (reused) {
			detailsValues = reused.values;
			detailsDirty = reused.dirty;
		} else {
			const collected = new SecretValueSet();
			mapToolResultDetails(result.details, text => {
				if (obfuscator.collectTextForObfuscation(text, collected)) detailsDirty = true;
				return text;
			});
			detailsValues = [...collected];
		}
		for (const value of detailsValues) sharedRegexSecretValues.add(value);
		needsRedaction ||= detailsDirty;
		if (metadata) mapToolResultMetadata(metadata, collect);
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
		if (!needsRedaction && projectionKey === obfuscator.projectionKey) return { result, details: learned() };
		const redact = (text: string): string => obfuscator.obfuscate(text, sharedRegexSecretValues);
		let mappedContent: typeof content | undefined;
		for (let index = 0; index < content.length; index++) {
			const block = content[index];
			const mapped = mapToolResultBlock(block, redact);
			if (mapped === block) continue;
			mappedContent ??= content.slice();
			mappedContent[index] = mapped;
		}
		// Redaction is a function of the text, the shared values and the
		// registry: details known fixed under these values stay as they are,
		// unless something minted since they were learned.
		const keepDetails =
			projectionKey === obfuscator.projectionKey &&
			((!detailsDirty && sharedRegexSecretValues.size === 0) ||
				reused?.fixedUnder === sharedRegexSecretValues.contentKey);
		const details = keepDetails ? result.details : mapToolResultDetails(result.details, redact);
		const providerMetadata = metadata && mapToolResultMetadata(metadata, redact);
		const detailsReport = details === result.details ? learned() : undefined;
		if (!mappedContent && details === result.details && providerMetadata === metadata)
			return { result, details: detailsReport };
		return {
			result: { ...result, content: mappedContent ?? content, details, providerMetadata },
			details: detailsReport,
		};
	});
}

function redactImageReferences(
	block: Extract<UserContentBlock, { type: "image" }>,
	transform: (text: string) => string,
): Extract<UserContentBlock, { type: "image" }> {
	const { providerFile } = block;
	const urlChanged = typeof block.url === "string" && transform(block.url) !== block.url;
	let providerFileChanged = false;
	if (providerFile) {
		const idChanged = typeof providerFile.id === "string" && transform(providerFile.id) !== providerFile.id;
		const uriChanged = typeof providerFile.uri === "string" && transform(providerFile.uri) !== providerFile.uri;
		providerFileChanged = idChanged || uriChanged;
	}
	if (!urlChanged && !providerFileChanged) return block;
	return {
		...block,
		url: urlChanged ? undefined : block.url,
		providerFile: providerFileChanged ? undefined : providerFile,
	};
}

export function mapToolResultBlock(block: UserContentBlock, transform: (text: string) => string): typeof block {
	if (block.type === "text") {
		const text = transform(block.text);
		return text === block.text ? block : { ...block, text };
	}
	if (block.type === "image") return redactImageReferences(block, transform);
	if (block.type === "video" && block.preview) {
		const preview = mapToolResultBlock(block.preview, transform);
		return preview === block.preview
			? block
			: { ...block, preview: preview.type === "image" ? preview : block.preview };
	}
	return block;
}

/** Details are tool-defined data, including dynamic keys (such as filenames). */
function mapToolResultDetails(value: unknown, transform: (text: string) => string): unknown {
	if (typeof value === "string") return transform(value);
	if (Array.isArray(value)) return mapNativeArray(value, item => mapToolResultDetails(item, transform));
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
	if (!isRecord(value) || ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Blob)
		return value;
	let mapped: Record<string, unknown> | undefined;
	for (const key in value) {
		if (!Object.hasOwn(value, key)) continue;
		const mappedKey = transform(key);
		const child = value[key];
		const binaryField =
			(key === "data" && (value.type === "image" || value.type === "audio")) ||
			(key === "blob" && typeof value.mimeType === "string");
		const next = binaryField ? child : mapToolResultDetails(child, transform);
		if (mappedKey === key && next === child) continue;
		mapped ??= { ...value };
		if (mappedKey !== key) delete mapped[key];
		Object.defineProperty(mapped, mappedKey, { value: next, enumerable: true, configurable: true, writable: true });
	}
	return mapped ?? value;
}

export function mapToolResultMetadata(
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
		const code = typeof check.code === "string" ? transform(check.code) : check.code;
		const message = typeof check.message === "string" ? transform(check.message) : check.message;
		if (code === check.code && message === check.message) continue;
		mappedChecks ??= acknowledgedSafetyChecks.slice();
		mappedChecks[index] = { ...check, code, message };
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
 * Obfuscate `text` blocks and clear `image` URL/providerFile references that
 * match a secret so providers fall back to inline bytes; image bytes and
 * unaffected blocks pass through. Returns `content` itself when nothing
 * changed. Shared by outbound provider redaction and the advisor's context view.
 */
export function obfuscateTextBlocks<C extends readonly UserContentBlock[]>(
	obfuscator: SecretObfuscator,
	content: C,
	sharedRegexSecretValues?: ReadonlySet<string>,
): C | UserContentBlock[] {
	const redact = (text: string): string => obfuscator.obfuscate(text, sharedRegexSecretValues);
	let changed = false;
	const result = content.map((block): UserContentBlock => {
		const mapped = mapToolResultBlock(block, redact);
		if (mapped === block) return block;
		changed = true;
		return mapped;
	});
	return changed ? result : content;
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
 */
export function transformAssistantReplayText(
	content: AssistantMessage["content"],
	transform: (text: string) => string,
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

/** Read only documented textual fields; signatures, identifiers and opaque bytes are not redactable text. */
function maskTextFields<T>(value: T, keys: readonly string[], mask: (text: string) => string): T {
	if (!isRecord(value)) return value;
	let result: Record<string, unknown> | undefined;
	for (const key of keys) {
		const text = value[key];
		if (typeof text !== "string") continue;
		const projected = mask(text);
		if (projected === text) continue;
		(result ??= { ...value })[key] = projected;
	}
	return (result as T | undefined) ?? value;
}

function mapChanged<T>(items: T[], project: (item: T) => T): T[] {
	let result: T[] | undefined;
	for (let index = 0; index < items.length; index++) {
		const item = items[index];
		const next = project(item);
		if (next !== item) (result ??= items.slice())[index] = next;
	}
	return result ?? items;
}

function cursorRecordHasSecret(record: string, hasSecret: (value: unknown) => boolean): boolean {
	const parsed = tryParseJson(record);
	if (parsed === null) return hasSecret(record);
	if (!isRecord(parsed)) return typeof parsed === "string" && hasSecret(parsed);
	const { content } = parsed;
	if (typeof content === "string") return hasSecret(content);
	return (
		Array.isArray(content) &&
		content.some(part => {
			if (!isRecord(part)) return typeof part === "string" && hasSecret(part);
			switch (part.type) {
				case "text":
				case "reasoning":
					return hasSecret(part.text);
				case "tool-call":
					return hasSecret(part.args);
				case "tool-result":
					return hasSecret(part.result);
				default:
					return false;
			}
		})
	);
}

function geminiPartHasSecret(part: Record<string, unknown>, hasSecret: (value: unknown) => boolean): boolean {
	return (
		hasSecret(part.text) ||
		(isRecord(part.functionCall) && hasSecret(part.functionCall.args)) ||
		(isRecord(part.functionResponse) && hasSecret(part.functionResponse.response)) ||
		(isRecord(part.executableCode) && hasSecret(part.executableCode.code)) ||
		(isRecord(part.codeExecutionResult) && hasSecret(part.codeExecutionResult.output)) ||
		(isRecord(part.fileData) && hasSecret(part.fileData.fileUri))
	);
}

/**
 * Scrub provider-specific assistant metadata, server tool blocks, images, replay
 * payloads, and error envelopes using `redact`. Shared between live stream masking
 * (`maskAssistantMessage`) and historical replay (`obfuscateMessageBatch`).
 */
export function maskAssistantMessageExtras(
	message: AssistantMessage,
	redact: (text: string) => string,
	options?: {
		rawContent?: AssistantMessage["content"];
		clearStreamingPartial?: boolean;
		shouldDropRawBlock?: (
			source: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
			current: Extract<AssistantMessage["content"][number], { type: "toolCall" }>,
		) => boolean;
	},
): AssistantMessage {
	const redactData = <T>(value: T): T => mapJsonStrings(value as JsonValue, redact) as T;
	const rawContent = options?.rawContent;
	const clearStreamingPartial = options?.clearStreamingPartial === true;
	let result = message;
	for (let index = 0; index < message.content.length; index++) {
		const block = message.content[index];
		let projected = block;
		switch (block.type) {
			case "thinking": {
				const envelope = parseReasoningDetailsSignature(block.thinkingSignature);
				if (
					envelope?.reasoningDetails?.some(detail =>
						detail.type === "reasoning.text"
							? maskTextFields(detail, ["text"], redact) !== detail
							: detail.type === "reasoning.summary" && maskTextFields(detail, ["summary"], redact) !== detail,
					)
				) {
					projected = { ...block, thinkingSignature: envelope.field };
				}
				break;
			}
			case "toolCall": {
				let { providerMetadata } = block;
				if (providerMetadata?.type === "computer") {
					const actions = mapChanged(providerMetadata.actions, action =>
						action.type === "type" ? maskTextFields(action, ["text"], redact) : action,
					);
					const pendingSafetyChecks = mapChanged(providerMetadata.pendingSafetyChecks, check =>
						maskTextFields(check, ["message"], redact),
					);
					if (
						actions !== providerMetadata.actions ||
						pendingSafetyChecks !== providerMetadata.pendingSafetyChecks
					) {
						providerMetadata = { ...providerMetadata, actions, pendingSafetyChecks };
					}
				}
				const source = rawContent?.[index];
				// Owned-tool syntax can carry a JSON-escaped copy that a literal
				// scan cannot match. A rewritten call cannot reuse that syntax.
				const argsRewritten = source?.type === "toolCall" && source.arguments !== block.arguments;
				const trimmedRaw = block.rawBlock?.trim();
				const parsedRawBlock =
					trimmedRaw !== undefined && (trimmedRaw.startsWith("{") || trimmedRaw.startsWith("["))
						? tryParseJson(trimmedRaw)
						: null;
				const rawBlockHasSecretJson =
					parsedRawBlock !== null && mapJsonStrings(parsedRawBlock as JsonValue, redact) !== parsedRawBlock;
				const shouldDropRaw =
					rawBlockHasSecretJson ||
					(argsRewritten && (options?.shouldDropRawBlock ? options.shouldDropRawBlock(source, block) : true));
				const rawBlock = shouldDropRaw ? undefined : block.rawBlock;
				const hasPartialJson = clearStreamingPartial && getStreamingPartialJson(block) !== undefined;
				if (hasPartialJson || providerMetadata !== block.providerMetadata || rawBlock !== block.rawBlock) {
					projected = { ...block, providerMetadata, rawBlock };
					if (clearStreamingPartial) clearStreamingPartialJson(projected);
				}
				break;
			}
			case "anthropicServerTool": {
				const native = block.block;
				if (native.type === "server_tool_use") {
					const input = redactData(native.input);
					if (input !== native.input) projected = { ...block, block: { ...native, input } };
				} else {
					const content = Array.isArray(native.content)
						? mapChanged(native.content, item => maskTextFields(item, ["text", "title", "url"], redact))
						: typeof native.content === "string"
							? redact(native.content)
							: maskTextFields(native.content, ["message"], redact);
					if (content !== native.content) projected = { ...block, block: { ...native, content } };
				}
				break;
			}
			case "image":
				projected = redactImageReferences(block, redact);
				break;
		}
		if (projected !== block) {
			if (result === message) result = { ...message, content: message.content.slice() };
			result.content[index] = projected;
		}
	}
	let { providerPayload, fallbackCreditHandle, stopDetails } = result;
	// These payloads retain a byte-exact second copy of the output. If it
	// contains secrets, omit the native state and replay the projected blocks.
	const hasSecret = (value: unknown) => redactData(value) !== value;
	switch (providerPayload?.type) {
		case "cursorHistory":
			if (providerPayload.records.some(record => cursorRecordHasSecret(record, hasSecret))) {
				providerPayload = undefined;
			}
			break;
		case "geminiNativeContent":
			if (providerPayload.content.parts.some(part => geminiPartHasSecret(part, hasSecret))) {
				providerPayload = undefined;
			}
			break;
		case "anthropicCompaction":
			if (hasSecret(providerPayload.content)) providerPayload = undefined;
			break;
	}
	if (fallbackCreditHandle?.refusedContent !== undefined) {
		const preTransformedRefusedContent = transformAssistantReplayText(fallbackCreditHandle.refusedContent, redact);
		const refusedWrapper = maskAssistantMessageExtras(
			{
				...result,
				providerPayload: undefined,
				fallbackCreditHandle: undefined,
				content: preTransformedRefusedContent,
			},
			redact,
			{ rawContent: fallbackCreditHandle.refusedContent, clearStreamingPartial },
		);
		const refusedContent = refusedWrapper.content;
		if (refusedContent !== fallbackCreditHandle.refusedContent) {
			fallbackCreditHandle = { ...fallbackCreditHandle, refusedContent };
		}
	}
	if (stopDetails) {
		const explanation = redactData(stopDetails.explanation);
		if (explanation !== stopDetails.explanation) stopDetails = { ...stopDetails, explanation };
	}
	const errorMessage = redactData(result.errorMessage);
	const errorClassificationMessage = redactData(result.errorClassificationMessage);
	const toolCallAbortMessages = redactData(result.toolCallAbortMessages);
	const inputTransformations =
		result.inputTransformations &&
		mapChanged(result.inputTransformations, change => maskTextFields(change, ["path", "reason"], redact));
	if (
		providerPayload === result.providerPayload &&
		fallbackCreditHandle === result.fallbackCreditHandle &&
		stopDetails === result.stopDetails &&
		errorMessage === result.errorMessage &&
		errorClassificationMessage === result.errorClassificationMessage &&
		toolCallAbortMessages === result.toolCallAbortMessages &&
		inputTransformations === result.inputTransformations
	) {
		return result;
	}
	return {
		...result,
		providerPayload,
		fallbackCreditHandle,
		stopDetails,
		errorMessage,
		errorClassificationMessage,
		toolCallAbortMessages,
		inputTransformations,
	};
}

export function collectMessageRegexSecretValues(obfuscator: SecretObfuscator, messages: Message[]): SecretValueSet {
	const values = new SecretValueSet();
	const addText = (text: string | null | undefined): void => {
		if (typeof text !== "string") return;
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
			const addJson = (value: unknown): void => {
				if (value === undefined) return;
				for (const secret of collectJsonRegexSecretValues(obfuscator, value as JsonValue)) {
					values.add(secret);
				}
			};
			const collectBlocks = (blocks: AssistantMessage["content"]): void => {
				for (const block of blocks) {
					if (block.type === "text") {
						addText(block.text);
					} else if (block.type === "thinking") {
						addText(block.thinking);
						const envelope = parseReasoningDetailsSignature(block.thinkingSignature);
						for (const detail of envelope?.reasoningDetails ?? []) {
							if (detail.type === "reasoning.text" && typeof detail.text === "string") addText(detail.text);
							else if (detail.type === "reasoning.summary" && typeof detail.summary === "string")
								addText(detail.summary);
						}
					} else if (block.type === "toolCall") {
						addJson(block.arguments);
						addText(block.intent);
						addText(block.rawBlock);
						if (block.providerMetadata?.type === "computer") {
							for (const action of block.providerMetadata.actions) {
								if (action.type === "type") addText(action.text);
							}
							for (const check of block.providerMetadata.pendingSafetyChecks) {
								addText(check.message);
							}
						}
					} else if (block.type === "anthropicServerTool") {
						const native = block.block;
						if (native.type === "server_tool_use") {
							addJson(native.input);
						} else if (Array.isArray(native.content)) {
							for (const item of native.content) {
								if (!isRecord(item)) continue;
								if (typeof item.text === "string") addText(item.text);
								if (typeof item.title === "string") addText(item.title);
								if (typeof item.url === "string") addText(item.url);
							}
						} else if (typeof native.content === "string") {
							addText(native.content);
						} else if (isRecord(native.content) && typeof native.content.message === "string") {
							addText(native.content.message);
						}
					} else if (block.type === "image") {
						addText(block.url);
						addText(block.providerFile?.id);
						addText(block.providerFile?.uri);
					}
				}
			};
			collectBlocks(message.content);
			if (message.fallbackCreditHandle?.refusedContent) {
				collectBlocks(message.fallbackCreditHandle.refusedContent);
			}
			addText(message.stopDetails?.explanation);
			addText(message.errorMessage);
			addText(message.errorClassificationMessage);
			addJson(message.toolCallAbortMessages);
			for (const change of message.inputTransformations ?? []) {
				addText(change.path);
				addText(change.reason);
			}
			continue;
		}
		if (message.role !== "user" && message.role !== "toolResult" && message.role !== "developer") {
			continue;
		}
		if (message.role === "toolResult" && message.providerMetadata?.type === "computer") {
			const { screenshot, acknowledgedSafetyChecks } = message.providerMetadata;
			addText(screenshot.file_id);
			if (typeof screenshot.image_url === "string" && !screenshot.image_url.startsWith("data:")) {
				addText(screenshot.image_url);
			}
			for (const check of acknowledgedSafetyChecks) {
				addText(check.code);
				addText(check.message);
			}
		}
		const target = message as UserFacingMessage;
		if (typeof target.content === "string") {
			addText(target.content);
			continue;
		}
		for (const block of target.content) {
			if (block.type === "text") {
				addText(block.text);
			} else if (block.type === "image") {
				addText(block.url);
				addText(block.providerFile?.id);
				addText(block.providerFile?.uri);
			}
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
export function obfuscateMessages(
	obfuscator: SecretObfuscator,
	messages: Message[],
	sharedRegexSecretValues?: SecretValueSet,
): Message[] {
	if (!obfuscator.obfuscates()) return messages;
	return obfuscator.batch(() => obfuscateMessageBatch(obfuscator, messages, sharedRegexSecretValues), "history");
}

function obfuscateMessageBatch(
	obfuscator: SecretObfuscator,
	messages: Message[],
	providedRegexSecretValues?: SecretValueSet,
): Message[] {
	const sharedRegexSecretValues = providedRegexSecretValues ?? collectMessageRegexSecretValues(obfuscator, messages);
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
			const redactAssistantText = (text: string): string =>
				obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(
					obfuscator.obfuscate(text, sharedRegexSecretValues),
					sharedRegexSecretValues,
				);
			const origContent = current.content;
			const content = transformAssistantReplayText(origContent, redactAssistantText);
			const updatedContent = content === origContent ? current : { ...current, content };
			const masked = maskAssistantMessageExtras(updatedContent, redactAssistantText, {
				rawContent: origContent,
				shouldDropRawBlock: (source, current) => {
					const strippedOnly = mapJsonStrings(source.arguments as JsonValue, text =>
						obfuscator.stripUnsafeFriendlyPlaceholderPrefixes(text, sharedRegexSecretValues),
					);
					if (!Bun.deepEquals(strippedOnly, current.arguments, true)) return true;
					if (typeof source.rawBlock === "string") {
						const trimmed = source.rawBlock.trim();
						if (trimmed.startsWith("{") || trimmed.startsWith("[") || trimmed.includes("\\")) {
							return true;
						}
					}
					return false;
				},
			});
			if (masked !== current) changed = true;
			return masked;
		}
		if (current.role === "toolResult" && current.providerMetadata) {
			const providerMetadata = mapToolResultMetadata(current.providerMetadata, text =>
				obfuscator.obfuscate(text, sharedRegexSecretValues),
			);
			if (providerMetadata !== current.providerMetadata) {
				current = { ...current, providerMetadata };
				changed = true;
			}
		}
		const target = current as UserFacingMessage;
		if (typeof target.content === "string") {
			const content = obfuscator.obfuscate(target.content, sharedRegexSecretValues);
			if (content === target.content) return current;
			changed = true;
			return { ...target, content } as Message;
		}
		const content = obfuscateTextBlocks(obfuscator, target.content, sharedRegexSecretValues);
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
export function obfuscateProviderContext(
	obfuscator: SecretObfuscator | undefined,
	context: Context,
	sharedRegexSecretValues?: SecretValueSet,
): Context {
	if (!obfuscator?.obfuscates()) return context;
	const messages = obfuscateMessages(obfuscator, context.messages, sharedRegexSecretValues);
	return messages === context.messages ? context : { ...context, messages };
}

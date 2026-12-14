import type { AssistantMessage, Context, Message, ProviderTools } from "@oh-my-pi/pi-ai";
import { markProviderExecuted } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isRecord } from "@oh-my-pi/pi-utils";
import {
	formatWireReference,
	formatWireXmlTag,
	isReservedWireReferenceBase,
	scanWireReferences,
} from "../atoms/wire-reference";
import { transformToolResultText } from "./message-transform";
import type { JsonValue, SecretObfuscator } from "./obfuscator";
import { PLACEHOLDER_RE, placeholderWithoutFriendlyName } from "./placeholder";
import { mapJsonStrings } from "./placeholder-scan";

type TextTransform = (text: string, allowDeclarations: boolean) => string;

// Own the scanner's cursor: obfuscator calls use and reset PLACEHOLDER_RE.
const KEYED_RE = new RegExp(PLACEHOLDER_RE.source, "g");

/** Scan keyed secret placeholders while ignoring bare reserved typed tokens (`$$SEC1$$`, `$$IMG1$$`, ...). */
function* scanKeyed(text: string): IterableIterator<RegExpExecArray> {
	if (!text.includes("$$")) return;
	for (const match of text.matchAll(KEYED_RE)) {
		if (!isReservedWireReferenceBase(match[0].slice(2, -2))) yield match;
	}
}

/** Stable numbering is cosmetic. Only a request's actual projection authorizes a number. */
export class SecretWireNumbers {
	readonly #byCapability = new Map<string, number>();

	numberFor(token: string): number {
		const capability = placeholderWithoutFriendlyName(token) ?? token;
		let number = this.#byCapability.get(capability);
		if (number === undefined) {
			number = this.#byCapability.size + 1;
			this.#byCapability.set(capability, number);
		}
		return number;
	}
}

interface ProjectedSecret {
	readonly bare: string;
	readonly declaration?: string;
}

/** A short reference belongs to one dispatch, never to the session registry alone. */
export class SecretWireRequest {
	readonly #eligible = new Set<string>();
	readonly #sent = new Map<number, string>();

	constructor(
		readonly obfuscator: SecretObfuscator,
		readonly numbers: SecretWireNumbers,
		context: Context,
	) {
		mapContext(context, text => {
			for (const [token] of scanKeyed(text)) {
				if (obfuscator.describePlaceholder(token)) this.#eligible.add(token);
			}
			return text;
		});
	}

	/** A registered stream receives Context, rather than a built-in serialized payload. */
	projectContext(context: Context): Context {
		return this.#project(context, mapContext, this.#eligible);
	}

	/** Provider-owned tools report outside the assistant stream, but share its wire vocabulary. */
	projectProviderTools(tools: ProviderTools): ProviderTools {
		if (!this.#eligible.size) return tools;
		const { canonicalize } = this;
		return {
			start(call) {
				// The provider streams the original block. The reporter snapshots a live
				// view: arguments can be replaced or filled in place right up to settle.
				markProviderExecuted(call);
				tools.start({
					...call,
					get arguments() {
						return mapJsonStrings(call.arguments as JsonValue, canonicalize) as Record<string, unknown>;
					},
					get intent() {
						return call.intent === undefined ? undefined : canonicalize(call.intent);
					},
				});
			},
			update: (id, partial) =>
				tools.update(id, this.#sent.size ? transformToolResultText(partial, canonicalize) : partial),
			settle: result => tools.settle(this.#sent.size ? transformToolResultText(result, canonicalize) : result),
		};
	}

	/** Bind only supported prompt fields surviving conversion AND the extension payload hook. */
	projectPayload(original: unknown): (final: unknown) => unknown {
		const eligible = new Set<string>();
		if (this.#eligible.size) {
			mapPayload(original, text => {
				for (const [token] of scanKeyed(text)) {
					if (this.#eligible.has(token)) eligible.add(token);
				}
				return text;
			});
		}
		return final => this.obfuscator.withOutputRedaction(() => this.#project(final, mapPayload, eligible));
	}

	#project<T>(value: T, walk: (value: T, transform: TextTransform) => T, eligible: ReadonlySet<string>): T {
		this.#sent.clear();
		if (!eligible.size) return value;
		const occupied = new Set<number>();
		walk(value, text => {
			for (const ref of scanWireReferences(text)) if (ref.kind === "SEC") occupied.add(ref.n);
			return text;
		});
		const projected = new Map<string, ProjectedSecret | null>();
		const declared = new Set<string>();
		return this.obfuscator.batch(() =>
			walk(value, (text, allowDeclarations) => {
				let result = "";
				let cursor = 0;
				let declarations: string[] | undefined;
				for (const match of scanKeyed(text)) {
					const token = match[0];
					if (!eligible.has(token)) continue;
					let entry = projected.get(token);
					if (entry === undefined) {
						entry = this.#define(token, occupied);
						projected.set(token, entry);
					}
					if (entry === null) continue;
					result += text.slice(cursor, match.index) + entry.bare;
					cursor = match.index + token.length;
					if (allowDeclarations && entry.declaration && !declared.has(entry.bare)) {
						declared.add(entry.bare);
						(declarations ??= []).push(entry.declaration);
					}
				}
				if (!cursor) return text;
				const replaced = result + text.slice(cursor);
				return declarations ? `${replaced}\n${declarations.join("\n")}` : replaced;
			}),
		);
	}

	#define(token: string, occupied: ReadonlySet<number>): ProjectedSecret | null {
		const info = this.obfuscator.describePlaceholder(token);
		if (info === undefined) return null;
		const n = this.numbers.numberFor(token);
		if (occupied.has(n)) return null;
		const bare = formatWireReference("SEC", n);
		// Even fixed syntax can collide with a deliberately short named secret.
		if (this.obfuscator.obfuscate(bare) !== bare) return null;
		if (!this.#sent.has(n)) this.#sent.set(n, token);
		const underscore = token.indexOf("_");
		const name =
			underscore >= 0 && !info.ephemeral
				? info.id && this.obfuscator.placeholderForNamedSecret(info.id) === token
					? info.id
					: info.id === undefined
						? token.slice(2, underscore)
						: undefined
				: undefined;
		const candidate = name ? formatWireXmlTag("SEC", { id: String(n), name }) : undefined;
		const declaration = candidate && this.obfuscator.obfuscate(candidate) === candidate ? candidate : undefined;
		return { bare, declaration };
	}

	canonicalize = (text: string): string => canonicalizeSecretWireReferences(this.obfuscator, text, this.#sent);
}

/** Bare `$$SECn$$` echoes normalize back to their request-authorized HMAC capability; unknown tokens stay inert. */
export function canonicalizeSecretWireReferences(
	_obfuscator: SecretObfuscator,
	text: string,
	sent?: ReadonlyMap<number, string>,
): string {
	if (!sent?.size || !text.includes("$$SEC")) return text;
	let result = "";
	let cursor = 0;
	for (const ref of scanWireReferences(text)) {
		if (ref.kind !== "SEC") continue;
		const canonical = sent.get(ref.n);
		if (canonical === undefined) continue;
		result += text.slice(cursor, ref.index) + canonical;
		cursor = ref.index + ref.token.length;
	}
	return cursor ? result + text.slice(cursor) : text;
}

function mapArray<T>(items: T[], map: (item: T) => T): T[] {
	let next: T[] | undefined;
	for (let i = 0; i < items.length; i++) {
		const item = items[i];
		const mapped = map(item);
		if (mapped !== item) {
			next ??= items.slice();
			next[i] = mapped;
		}
	}
	return next ?? items;
}

function mapField(value: Record<string, unknown>, key: string, map: (value: unknown) => unknown) {
	const previous = value[key];
	const next = map(previous);
	return next === previous ? value : { ...value, [key]: next };
}

/** Only ordinary prompt projections here. Native/tied replay stays canonical. */
function mapContext(context: Context, transform: TextTransform): Context {
	const messages = mapArray(context.messages, (message): Message => {
		if (message.role !== "toolResult" && message.providerPayload !== undefined) return message;
		if (message.role === "assistant") {
			const content = mapArray(message.content, (block): AssistantMessage["content"][number] => {
				if (block.type === "text" && block.textSignature === undefined) {
					const text = transform(block.text, false);
					return text === block.text ? block : { ...block, text };
				}
				if (
					block.type === "toolCall" &&
					block.rawBlock === undefined &&
					block.thoughtSignature === undefined &&
					block.providerMetadata === undefined
				) {
					const args = mapJsonStrings(block.arguments as JsonValue, value => transform(value, false)) as Record<
						string,
						unknown
					>;
					return args === block.arguments ? block : { ...block, arguments: args };
				}
				return block;
			});
			return content === message.content ? message : { ...message, content };
		}
		const allowDeclarations = message.role === "user" || message.role === "developer";
		if (allowDeclarations && typeof message.content === "string") {
			const content = transform(message.content, true);
			return content === message.content ? message : { ...message, content };
		}
		if (typeof message.content === "string") return message;
		const content = mapArray(message.content, block => {
			if (block.type !== "text") return block;
			const text = transform(block.text, allowDeclarations);
			return text === block.text ? block : { ...block, text };
		});
		return content === message.content ? message : ({ ...message, content } as Message);
	});
	return messages === context.messages ? context : { ...context, messages };
}

/** Known model-visible fields of Messages, Chat Completions, Responses and GenerateContent. */
function mapPayload(payload: unknown, transform: TextTransform): unknown {
	if (!isRecord(payload)) return payload;
	const text =
		(allowDeclarations: boolean) =>
		(value: unknown): unknown =>
			typeof value === "string" ? transform(value, allowDeclarations) : value;
	const json = (value: unknown) => mapJsonStrings(value as JsonValue, item => transform(item, false));
	const encodedJson = (value: unknown): unknown => {
		if (typeof value !== "string") return value;
		let parsed: JsonValue;
		try {
			parsed = JSON.parse(value) as JsonValue;
		} catch {
			return value;
		}
		const mapped = json(parsed);
		return mapped === parsed ? value : JSON.stringify(mapped);
	};
	const blocks =
		(allowDeclarations: boolean) =>
		(value: unknown): unknown => {
			if (!Array.isArray(value)) return text(allowDeclarations)(value);
			return mapArray<unknown>(value, block => {
				if (!isRecord(block) || block.thoughtSignature !== undefined) return block;
				switch (block.type) {
					case "text":
					case "input_text":
					case "output_text":
						return mapField(block, "text", text(allowDeclarations));
					case undefined: // Gemini and Bedrock parts
						return mapField(mapField(block, "text", text(allowDeclarations)), "functionCall", call =>
							isRecord(call) ? mapField(call, "args", json) : call,
						);
					case "tool_use":
						return mapField(block, "input", json);
					case "tool_result":
						return mapField(block, "content", blocks(false));
					default:
						return block;
				}
			});
		};
	const messages = (value: unknown): unknown =>
		Array.isArray(value)
			? mapArray<unknown>(value, message => {
					if (!isRecord(message)) return message;
					switch (message.type) {
						case "function_call_output":
						case "custom_tool_call_output":
							return mapField(message, "output", blocks(false));
						case "function_call":
							return Array.isArray(message.encrypted_function_args) && message.encrypted_function_args.length > 0
								? message
								: mapField(message, "arguments", encodedJson);
						case "custom_tool_call":
							return mapField(message, "input", text(false));
					}
					if (
						message.role === "user" ||
						message.role === "developer" ||
						message.role === "tool" ||
						message.role === "assistant" ||
						message.role === "model"
					) {
						const allowDeclarations = message.role === "user" || message.role === "developer";
						const projected = mapField(
							mapField(message, "content", blocks(allowDeclarations)),
							"parts",
							blocks(allowDeclarations),
						);
						if (message.role !== "assistant" || message.reasoning_details !== undefined) return projected;
						return mapField(projected, "tool_calls", calls =>
							Array.isArray(calls)
								? mapArray<unknown>(calls, call => {
										if (!isRecord(call)) return call;
										return mapField(call, "function", fn =>
											isRecord(fn) ? mapField(fn, "arguments", encodedJson) : fn,
										);
									})
								: calls,
						);
					}
					return message;
				})
			: value;
	return mapField(mapField(mapField(payload, "messages", messages), "input", messages), "contents", messages);
}

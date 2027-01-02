/**
 * Append baselines for `previous_response_id` chaining, shared by Responses HTTP, Responses
 * websocket and Codex websocket.
 *
 * A request may chain only when it repeats the previous request and its response exactly and then
 * appends. That check needs equality, never content, so a conversation keeps digests here instead
 * of a copy of its transcript.
 */
import { stableStringifyJson } from "@oh-my-pi/pi-utils";
import type { InputItem } from "./openai-codex/request-transformer";
import type { ResponseInputItem } from "./openai-responses-wire";

interface ResponsesRequestShape<TItem> {
	input?: string | TItem[] | null;
}

/** What the server holds after a response: the anchor to chain on and a fingerprint of everything before it. */
export interface ResponsesAppendBaseline {
	responseId: string;
	/** Input items plus response items the server holds. */
	itemCount: number;
	itemsHash: string;
	optionsHash: string;
	/** Top-level options that may differ between chained requests, besides `input` and `client_metadata`. */
	ignoredOptions?: readonly string[];
}

/** Digest of `request`'s options. Per-turn `client_metadata` (e.g. rotating turn ids) never breaks a chain. */
function hashOptions(request: object, ignoredOptions: readonly string[] | undefined): string {
	const options: Record<string, unknown> = { ...request, input: undefined, client_metadata: undefined };
	if (ignoredOptions) for (const key of ignoredOptions) options[key] = undefined;
	return Bun.SHA256.hash(stableStringifyJson(options), "base64");
}

/**
 * Feed the first `count` items to `hasher` by their replay identity. Canonical JSON makes key order,
 * `undefined` fields and symbol-keyed streaming scratch state irrelevant. Output-only metadata is left
 * out because replay sanitization strips it: `status` everywhere, and `id` on message, function and
 * custom tool calls, whose semantic key is `call_id`.
 */
function hashItems(hasher: Bun.CryptoHasher, items: readonly (ResponseInputItem | InputItem)[], count: number): void {
	for (let index = 0; index < count; index++) {
		const item = items[index]!;
		const { type } = item;
		const identity =
			type === "message" || type === "function_call" || type === "custom_tool_call"
				? { ...item, status: undefined, id: undefined }
				: { ...item, status: undefined };
		hasher.update(stableStringifyJson(identity));
		hasher.update("\n");
	}
}

/** Fingerprint of a request as sent, waiting for the response that completes its baseline. */
export class SentResponsesRequest {
	readonly #hasher = new Bun.CryptoHasher("sha256");
	readonly #optionsHash: string;

	/** Covers the first `itemCount` items of `input`; items after them are not part of the history. */
	constructor(
		request: object,
		input: readonly (ResponseInputItem | InputItem)[],
		private readonly itemCount: number = input.length,
		private readonly ignoredOptions?: readonly string[],
	) {
		this.#optionsHash = hashOptions(request, ignoredOptions);
		hashItems(this.#hasher, input, itemCount);
	}

	/** Baseline once the server answered with `responseItems` (replay-sanitized). Call at most once. */
	complete(responseId: string, responseItems: readonly (ResponseInputItem | InputItem)[]): ResponsesAppendBaseline {
		hashItems(this.#hasher, responseItems, responseItems.length);
		return {
			responseId,
			itemCount: this.itemCount + responseItems.length,
			itemsHash: this.#hasher.digest("base64"),
			optionsHash: this.#optionsHash,
			ignoredOptions: this.ignoredOptions,
		};
	}
}

/**
 * The input items `current` appends to what the server holds (never empty), or null when its options
 * differ, its history was rewritten, or it appends nothing: the chain must break.
 */
export function buildResponsesDeltaInput<TItem extends ResponseInputItem | InputItem>(
	baseline: ResponsesAppendBaseline | undefined,
	current: ResponsesRequestShape<TItem>,
): TItem[] | null {
	const { input } = current;
	if (!baseline || !Array.isArray(input) || input.length <= baseline.itemCount) return null;
	if (hashOptions(current, baseline.ignoredOptions) !== baseline.optionsHash) return null;
	const hasher = new Bun.CryptoHasher("sha256");
	hashItems(hasher, input, baseline.itemCount);
	return hasher.digest("base64") === baseline.itemsHash ? input.slice(baseline.itemCount) : null;
}

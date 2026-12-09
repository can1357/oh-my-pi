/**
 * Step summaries (`display.stepSummaries`): after each agent step that called
 * tools, one plain-English line saying what came of it leads the step's usage
 * row.
 *
 * Steps made only of successful `read`, `grep`, and `glob` calls are captioned
 * locally from their arguments and result counts, with no model request.
 * Every other step goes to a small model, which sees a bounded digest of the
 * step (thinking, calls with their purposes, the head of each result, the
 * request it serves, and the last few captions) rather than the conversation,
 * so a caption costs a few hundred input tokens whatever the session's context
 * size. The model comes from the `tiny` role. Any failure, timeout, or missing
 * model yields no caption: the row stays as it was.
 */
import { type AgentTelemetryConfig, instrumentedCompleteSimple, resolveTelemetry } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	SimpleStreamOptions,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { parseTextSignature } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { markPerCallContextMessage } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { resolveSideRequestTinyModel } from "../config/model-resolver";
import type { Settings } from "../config/settings";
import stepSummaryPrompt from "../prompts/system/step-summary.md" with { type: "text" };
import stepSummaryUserPrompt from "../prompts/system/step-summary-user.md" with { type: "text" };
import type { SecretObfuscator } from "../secrets/obfuscator";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import type { CostGateApi } from "../session/cost-gate";
import { splitPathAndSel } from "../tools/details/read";
import { shortenEmbeddedPaths } from "../utils/render-utils";

const SYSTEM_PROMPT = prompt.render(stepSummaryPrompt);

/** Session custom-entry type that persists a caption for replay: data is {@link StepSummaryEntryData}. */
export const STEP_SUMMARY_CUSTOM_TYPE = "step-summary";

export interface StepSummaryEntryData {
	/** `timestamp` of the assistant message the caption describes. */
	messageTimestamp: number;
	summary: string;
}

/** Hard cap; a caption is ~20 tokens, the headroom covers backends that ignore `disableReasoning`. */
const MAX_TOKENS = 512;
/** A caption that lands later than this is not worth the wait. */
const TIMEOUT_MS = 15_000;
/** Longest caption shown; the prompt asks for 12 words. */
const MAX_SUMMARY_CHARS = 120;
/** Captions of earlier steps given as context, newest last. */
const RECENT_SUMMARIES = 2;

const REQUEST_CHARS = 400;
const THINKING_CHARS = 2000;
const TEXT_CHARS = 600;
const ARGS_CHARS = 300;
const RESULT_CHARS = 600;
const DIGEST_CHARS = 6000;
/** File names a local `read` caption lists before counting the rest. */
const LOCAL_NAMES_SHOWN = 3;
/** Longest search pattern quoted in a local caption. */
const LOCAL_PATTERN_CHARS = 40;

export interface StepSummaryInput {
	message: AssistantMessage;
	toolResults: readonly ToolResultMessage[];
	/** The user request this step serves. */
	request?: string;
}

export interface StepSummarizerDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionId: string;
	/** The session model's provider: with `models.offline` on, captions go to that provider or nowhere. */
	getSessionProvider?: () => string | undefined;
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined;
	/** The session's secret obfuscator, read per request so toggles apply. */
	obfuscator?: () => SecretObfuscator | undefined;
	/** The session's cost gate: a capped session sends no captions, and each reply's cost is charged to it. */
	costGate?: () => CostGateApi | undefined;
	telemetry?: () => AgentTelemetryConfig | undefined;
	/**
	 * The session's side-request option preparation (`AgentSession.prepareSimpleStreamOptions`): applies
	 * `providers.maxInFlightRequests` and the session's stream hooks, since captions run beside its stream.
	 */
	prepareStreamOptions?: (options: SimpleStreamOptions, provider: string) => SimpleStreamOptions;
	/**
	 * Told once per summarizer when the caption model's provider rejects the
	 * account (bad key, no credit, usage limit), since every later step would
	 * fail the same way and leave its row uncaptioned.
	 */
	onUnavailable?: (message: string) => void;
}

/**
 * Characters read per character kept. Collapsing whitespace only shrinks text, so a window this many times
 * the cap still yields the full head of anything but whitespace-padded input, and a huge request, thinking
 * block, argument, or tool result is never scanned or copied whole.
 */
const READ_FACTOR = 4;

/** The first `n` UTF-16 units of `text`, one fewer when the cut would split a surrogate pair. */
function head(text: string, n: number): string {
	if (text.length <= n) return text;
	const code = text.charCodeAt(n - 1);
	return text.slice(0, code >= 0xd800 && code <= 0xdbff ? n - 1 : n);
}

/** `text` on one line, cut to `max` characters with an ellipsis; reads at most `max * READ_FACTOR` of it. */
function clip(text: string, max: number): string {
	const window = max * READ_FACTOR;
	const cut = text.length > window;
	const flat = (cut ? head(text, window) : text).replace(/\s+/g, " ").trim();
	return !cut && flat.length <= max ? flat : `${head(flat, max - 1)}…`;
}

/** {@link clip} of `parts` joined by `separator`, reading parts only until the window is full. */
function clipParts(parts: Iterable<string>, separator: string, max: number): string {
	const limit = max * READ_FACTOR + 1;
	let out = "";
	for (const part of parts) {
		out += head(part, limit - out.length) + separator;
		if (out.length >= limit) break;
	}
	return clip(out, max);
}

/**
 * {@link clip} of the compact JSON of `value`, serializing only until the window is full: later array items
 * and object members are never read, and a long string is cut before it is escaped. Members `JSON.stringify`
 * drops are dropped here too; a cycle prints as `"[circular]"`.
 */
function clipJson(value: unknown, max: number): string {
	const limit = max * READ_FACTOR + 1;
	let out = "";
	const open = new Set<object>();
	// Members and items read, counting ones that write nothing (`undefined`, functions): bounds the walk itself.
	let reads = limit;
	const read = (): boolean => {
		reads -= 1;
		if (reads >= 0) return true;
		if (reads === -1) out += "…";
		return false;
	};
	// Each writer returns whether the window has room for more.
	const write = (chunk: string): boolean => {
		out += head(chunk, limit - out.length);
		return out.length < limit;
	};
	const visit = (node: unknown): boolean => {
		if (typeof node === "string") return write(JSON.stringify(head(node, limit - out.length)));
		if (typeof node === "number") return write(Number.isFinite(node) ? String(node) : "null");
		if (typeof node === "boolean" || typeof node === "bigint") return write(String(node));
		if (node === null || typeof node !== "object") return write("null");
		if (open.has(node)) return write('"[circular]"');
		open.add(node);
		let more: boolean;
		if (Array.isArray(node)) {
			more = write("[");
			for (let i = 0; more && i < node.length; i++) more = read() && (i === 0 || write(",")) && visit(node[i]);
			more &&= write("]");
		} else {
			more = write("{");
			let first = true;
			for (const key in node) {
				more = read();
				if (!more) break;
				if (!Object.hasOwn(node, key)) continue;
				const item: unknown = (node as Record<string, unknown>)[key];
				if (item === undefined || typeof item === "function" || typeof item === "symbol") continue;
				more = (first || write(",")) && write(`${JSON.stringify(head(key, limit - out.length))}:`) && visit(item);
				first = false;
				if (!more) break;
			}
			more &&= write("}");
		}
		open.delete(node);
		return more;
	};
	visit(value ?? {});
	return clip(out, max);
}

/** Text of each content block, `[image]` for an image; lazy so blocks past the budget are never read. */
function* resultParts(result: ToolResultMessage): Generator<string> {
	for (const block of result.content) yield block.type === "text" ? block.text : "[image]";
}

/** Thinking or reply text of each assistant block of that kind; lazy like {@link resultParts}. */
function* blockTexts(content: AssistantMessage["content"], kind: "thinking" | "text"): Generator<string> {
	for (const block of content) {
		if (kind === "thinking" && block.type === "thinking") yield block.thinking;
		else if (kind === "text" && block.type === "text") yield block.text;
	}
}

/**
 * The model's answer text. Codex-style backends can stream a `commentary`
 * preamble before the `final_answer` item; only the answer is the caption.
 */
function replyText(content: AssistantMessage["content"]): string {
	const texts = content.filter((block): block is TextContent => block.type === "text" && block.text.trim() !== "");
	const answers = texts.filter(block => parseTextSignature(block.textSignature)?.phase === "final_answer");
	if (answers.length > 0) return answers.map(block => block.text).join("\n");
	return texts.at(-1)?.text ?? "";
}

/** One tool call of a step as the digest template lays it out; every text field is already clipped. */
interface DigestCall {
	n: number;
	name: string;
	intent: string;
	args: string;
	/** Head of the call's result; empty when the result had no text. */
	result: string;
	isError: boolean;
	/** The step ended without a result for this call. */
	missing: boolean;
}

/**
 * The bounded text a caption is written from, or `undefined` when the step
 * called no tools (its reply text already says what it did). Every field is
 * read only as far as its cap, and calls past the digest cap are not read.
 * The fields are clipped here; `step-summary-user.md` lays them out.
 */
export function buildStepDigest(input: StepSummaryInput, recent: readonly string[] = []): string | undefined {
	const content = input.message.content;
	if (!content.some(block => block.type === "toolCall")) return undefined;
	const request = input.request ? clip(input.request, REQUEST_CHARS) : "";
	// The summarizer passes its last RECENT_SUMMARIES captions; clip anyway since the export takes any list.
	const earlier = recent.slice(-RECENT_SUMMARIES).map(caption => clip(caption, MAX_SUMMARY_CHARS));
	const thinking = clipParts(blockTexts(content, "thinking"), " ", THINKING_CHARS);
	const said = clipParts(blockTexts(content, "text"), " ", TEXT_CHARS);
	// Field characters gathered so far: once they fill the digest, later calls are not read.
	let size = request.length + thinking.length + said.length;
	for (const caption of earlier) size += caption.length;
	// Indexes ids only, one per call the step made; no result content is read here.
	const results = new Map(input.toolResults.map(result => [result.toolCallId, result]));
	const calls: DigestCall[] = [];
	for (const call of content) {
		if (call.type !== "toolCall") continue;
		if (size >= DIGEST_CHARS) break;
		const result = results.get(call.id);
		const entry: DigestCall = {
			n: calls.length + 1,
			name: call.name,
			intent: call.intent ? clip(call.intent, 120) : "",
			args: clipJson(call.arguments, ARGS_CHARS),
			result: result ? clipParts(resultParts(result), "\n", RESULT_CHARS) : "",
			isError: result?.isError === true,
			missing: !result,
		};
		calls.push(entry);
		size += entry.name.length + entry.intent.length + entry.args.length + entry.result.length;
	}
	const digest = prompt.render(stepSummaryUserPrompt, { request, earlier, thinking, said, calls }).trimEnd();
	return digest.length <= DIGEST_CHARS ? digest : `${head(digest, DIGEST_CHARS - 1)}…`;
}

function countOf(details: unknown, key: string): number | undefined {
	if (!isRecord(details)) return undefined;
	const value = details[key];
	return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function plural(count: number, noun: string, nouns = `${noun}s`): string {
	return `${count} ${count === 1 ? noun : nouns}`;
}

function listNames(names: readonly string[]): string {
	if (names.length <= LOCAL_NAMES_SHOWN) {
		return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
	}
	return `${names.slice(0, LOCAL_NAMES_SHOWN).join(", ")} and ${names.length - LOCAL_NAMES_SHOWN} more`;
}

/**
 * A caption written without a model, for steps made only of successful
 * `read`, `grep`, and `glob` calls: their outcome is fully stated by the
 * files read and the match counts. `undefined` for any other step, including
 * one where such a call failed, reached a URL, or lacks the counts.
 */
export function localStepSummary(input: StepSummaryInput): string | undefined {
	const calls = input.message.content.filter(block => block.type === "toolCall");
	if (calls.length === 0) return undefined;
	const results = new Map(input.toolResults.map(result => [result.toolCallId, result]));
	const read: string[] = [];
	const searches: string[] = [];
	for (const call of calls) {
		const result = results.get(call.id);
		if (!result || result.isError) return undefined;
		if (isRecord(result.details) && result.details.error !== undefined) return undefined;
		const args = isRecord(call.arguments) ? call.arguments : {};
		const target = typeof args.path === "string" ? args.path.trim() : "";
		if (call.name === "read") {
			if (!target || target.includes("://")) return undefined;
			const name = splitPathAndSel(target)
				.path.split(/[\\/]/)
				.findLast(part => part !== "");
			if (!name) return undefined;
			if (!read.includes(name)) read.push(name);
		} else if (call.name === "grep") {
			const pattern = typeof args.pattern === "string" ? clip(args.pattern, LOCAL_PATTERN_CHARS) : "";
			const matches = countOf(result.details, "matchCount");
			if (!pattern || matches === undefined) return undefined;
			const files = countOf(result.details, "fileCount");
			searches.push(
				matches === 0
					? `No matches for ${pattern}`
					: `Found ${plural(matches, "match", "matches")} for ${pattern}${files ? ` in ${plural(files, "file")}` : ""}`,
			);
		} else if (call.name === "glob") {
			const files = countOf(result.details, "fileCount");
			if (files === undefined) return undefined;
			const pattern = target ? ` matching ${clip(target, LOCAL_PATTERN_CHARS)}` : "";
			searches.push(files === 0 ? `No files${pattern}` : `Found ${plural(files, "file")}${pattern}`);
		} else {
			return undefined;
		}
	}
	const parts = [...searches];
	if (read.length > 0) parts.push(`Read ${listNames(read)}`);
	const caption = parts.map((part, index) => (index === 0 ? part : part[0]!.toLowerCase() + part.slice(1))).join("; ");
	return caption.length <= MAX_SUMMARY_CHARS ? caption : `${caption.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

/**
 * First line of a reply with markdown, quotes, and the trailing period stripped and home paths shortened;
 * `undefined` when nothing is left.
 */
export function normalizeStepSummary(reply: string): string | undefined {
	const line = reply
		.split("\n")
		.map(part => part.trim())
		.find(part => part.length > 0);
	if (!line) return undefined;
	// Emphasis and code marks go first so the label, quote, and period checks see bare text;
	// `_` stays because captions name snake_case identifiers.
	const cleaned = line
		.replace(/[*`]/g, "")
		.replace(/^[->#\s]+/, "")
		.replace(/^(?:summary|caption)\s*:\s*/i, "")
		.replace(/[.\s]+$/, "")
		.replace(/^["'“‘]+|["'”’]+$/g, "")
		.replace(/[.\s]+$/, "")
		.trim();
	if (!cleaned) return undefined;
	const caption = shortenEmbeddedPaths(cleaned);
	return caption.length <= MAX_SUMMARY_CHARS ? caption : `${caption.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
}

/** Per-session caption service. One instance per event controller; {@link dispose} cancels requests in flight. */
export class StepSummarizer {
	readonly #deps: StepSummarizerDeps;
	readonly #abort = new AbortController();
	readonly #recent: string[] = [];
	#reportedUnavailable = false;

	constructor(deps: StepSummarizerDeps) {
		this.#deps = deps;
	}

	/**
	 * Caption one step; `undefined` when the step needs none or no caption could be produced.
	 * `onUsage` receives the model's reply, a failed one included, so the caller can journal its usage
	 * against this step for `/usage` and `omp stats`.
	 */
	async summarize(input: StepSummaryInput, onUsage?: (reply: AssistantMessage) => void): Promise<string | undefined> {
		if (this.#abort.signal.aborted) return undefined;
		const local = localStepSummary(input);
		if (local) return this.#remember(local);
		const digest = buildStepDigest(input, this.#recent);
		if (!digest) return undefined;
		const { settings, registry } = this.#deps;
		// Credentials resolve under the session's own id so captions use its sticky or pinned account,
		// matching the metadata sent with them.
		const sessionId = this.#deps.sessionId;
		let modelLabel: string | undefined;
		try {
			// Offline mode keeps side requests on the session's provider, like the session's own stream.
			const model = resolveSideRequestTinyModel(settings, registry, this.#deps.getSessionProvider?.());
			if (!model) return undefined;
			modelLabel = `${model.provider}/${model.id}`;
			const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(TIMEOUT_MS)]);
			const apiKey = await registry.getApiKey(model, sessionId, { signal });
			if (!apiKey || signal.aborted) return undefined;
			// Captions run outside the session's metered stream, so they pass its cost gate here.
			const costGate = this.#deps.costGate?.();
			if (costGate?.check()) return undefined;
			const obfuscator = this.#deps.obfuscator?.();
			const message: UserMessage = {
				role: "user",
				content: obfuscator?.obfuscate(digest) ?? digest,
				timestamp: Date.now(),
			};
			// The system prompt is the reusable prefix; a step's digest never repeats.
			markPerCallContextMessage(message);
			const options: SimpleStreamOptions = {
				apiKey: registry.resolver(model, sessionId),
				// A dedicated routing id keeps caption traffic out of the foreground conversation's provider state.
				sessionId: `${sessionId}-step-summary`,
				maxTokens: MAX_TOKENS,
				disableReasoning: true,
				temperature: 0,
				metadata: this.#deps.metadataResolver?.(model.provider),
				signal,
			};
			// The digest carries the user's request and tool output, so it follows the session's
			// credential redaction policy like its conversation requests.
			const response = await withCredentialRedaction(isSecretsScannerEnabled(cfgSecretsEnabled.get(settings)), () =>
				instrumentedCompleteSimple(
					model,
					{ systemPrompt: [SYSTEM_PROMPT], messages: [message] },
					// The session's side-request plumbing applies its in-flight cap and stream hooks.
					this.#deps.prepareStreamOptions?.(options, model.provider) ?? options,
					{ telemetry: resolveTelemetry(this.#deps.telemetry?.(), sessionId), oneshotKind: "step_summary" },
				),
			);
			costGate?.record(response.usage.cost.total);
			// An on-device model bills nothing and its failure may never have reached the worker,
			// so only a caption it produced is journaled.
			if (model.api !== "local-inference" || response.stopReason === "stop") onUsage?.(response);
			if (response.stopReason === "error" || response.stopReason === "aborted") {
				logger.debug("step-summary: request failed", { model: model.id, error: response.errorMessage });
				if (response.stopReason === "error") this.#reportIfUnavailable(response, modelLabel, response.errorMessage);
				return undefined;
			}
			const reply = replyText(response.content);
			const summary = normalizeStepSummary(obfuscator ? obfuscator.deobfuscate(reply) : reply);
			if (!summary) return undefined;
			return this.#remember(summary);
		} catch (error) {
			if (!this.#abort.signal.aborted) {
				const message = error instanceof Error ? error.message : String(error);
				logger.debug("step-summary: request threw", { error: message });
				this.#reportIfUnavailable(error, modelLabel, message);
			}
			return undefined;
		}
	}

	/** Surface an account-level rejection once; transient failures stay in the debug log. */
	#reportIfUnavailable(error: unknown, modelLabel: string | undefined, detail: string | undefined): void {
		if (this.#reportedUnavailable || !this.#deps.onUnavailable || !AIError.isAuthRetryableError(error)) return;
		this.#reportedUnavailable = true;
		const source = modelLabel ?? "The step summary model";
		const reason = detail ? `: ${detail}` : "";
		this.#deps.onUnavailable(
			`Step summaries are failing: ${source} rejected the request${reason}. Fix that account or assign another model to the tiny role.`,
		);
	}

	/** Keep a caption as context for the next ones, newest last. */
	#remember(summary: string): string {
		this.#recent.push(summary);
		if (this.#recent.length > RECENT_SUMMARIES) this.#recent.shift();
		return summary;
	}

	dispose(): void {
		this.#abort.abort();
	}
}

/** Persisted captions by assistant-message timestamp, for transcript replay. */
export function stepSummariesFromEntries(
	entries: readonly { type: string; customType?: string; data?: unknown }[],
): Map<number, string> {
	const summaries = new Map<number, string>();
	for (const entry of entries) {
		if (entry.type !== "custom" || entry.customType !== STEP_SUMMARY_CUSTOM_TYPE) continue;
		const data = entry.data;
		if (!isRecord(data)) continue;
		const { messageTimestamp, summary } = data;
		if (typeof messageTimestamp === "number" && typeof summary === "string" && summary) {
			summaries.set(messageTimestamp, summary);
		}
	}
	return summaries;
}

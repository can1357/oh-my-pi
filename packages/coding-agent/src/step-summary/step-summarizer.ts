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
 * size. The model comes from the `tiny` role, tried down its fallback chain; a local primary is the
 * exception and is tried alone, so a failing on-device model never sends a digest online. A few
 * requests may be in flight at once, and a step that finds them taken gets no model caption. Any
 * failure, timeout, or missing model yields no caption: the row stays as it was.
 */
import type { AgentMessage, AgentTelemetryConfig } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, SimpleStreamOptions, TextContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { withCredentialRedaction } from "@oh-my-pi/pi-ai/providers/transform-messages";
import { isRecord, logger, prompt } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import stepSummaryPrompt from "../prompts/system/step-summary.md" with { type: "text" };
import stepSummaryUserPrompt from "../prompts/system/step-summary-user.md" with { type: "text" };
import type { SecretObfuscator } from "../secrets/obfuscator";
import { cfgSecretsEnabled, isSecretsScannerEnabled } from "../secrets/settings";
import { CostCapError, type CostGateApi } from "../session/cost-gate";
import { isUserInvokedSkillPrompt, isUserTurnInitiator } from "../session/transcript/messages";
import { textContent } from "../session/transcript/transcript-entry";
import { splitPathAndSel } from "../tools/details/read";
import { normalizeCaption, safeHead, STEP_CAPTION_MAX_WIDTH } from "../utils/caption";
import { completeSideRequest, SideRequestError } from "../utils/side-request";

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
/** Model requests one summarizer keeps in flight; a burst of fast steps does not queue behind a slow model. */
const MAX_IN_FLIGHT = 2;
/** Captions of earlier steps given as context, newest last. */
const RECENT_SUMMARIES = 2;
/** How long an account-level rejection pauses model requests: every step in between would fail the same way. */
const UNAVAILABLE_PAUSE_MS = 60_000;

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

/**
 * The operator request the run of `step` serves, read from the session's own `messages` so no view's
 * history matters: the latest operator prompt before the step. Agent-attributed `user` messages (advisor
 * redirects) and prompts without text are skipped. `undefined` when the run has no operator text of its
 * own: it started from a synthetic developer prompt (auto-continue, `/goal`, an approved plan) or a
 * `/skill:` invocation (its text is the skill body, not the operator's words), or an earlier run's final
 * reply lies between the step and that prompt, so a caption never describes an earlier task.
 */
export function stepRequestFromMessages(messages: readonly AgentMessage[], step: AssistantMessage): string | undefined {
	for (let index = messages.length - 1; index >= 0; index--) {
		const message = messages[index]!;
		switch (message.role) {
			case "user": {
				if (message.attribution === "agent") break;
				const text = textContent(message.content, "\n");
				if (text.trim()) return text;
				break;
			}
			case "custom": {
				if (!isUserTurnInitiator(message)) break;
				if (isUserInvokedSkillPrompt(message)) return undefined;
				// A collab peer's prompt is its own request.
				const text = textContent(message.content, "\n");
				return text.trim() ? text : undefined;
			}
			case "developer":
				if (message.synthetic) return undefined;
				break;
			case "assistant":
				if (message.timestamp !== step.timestamp && message.stopReason !== "toolUse") return undefined;
				break;
		}
	}
	return undefined;
}

export interface StepSummarizerDeps {
	settings: Settings;
	registry: ModelRegistry;
	sessionId: string;
	/** The session model's provider: with `models.offline` on, captions go to that provider or nowhere. */
	getSessionProvider?: () => string | undefined;
	/** The session's secret obfuscator, read per request so toggles apply. */
	obfuscator?: () => SecretObfuscator | undefined;
	/** The session's cost gate: a capped session sends no captions, and each reply's cost is charged to it. */
	costGate?: () => CostGateApi | undefined;
	telemetry?: () => AgentTelemetryConfig | undefined;
	/**
	 * The session's side-request option preparation (`AgentSession.prepareSimpleStreamOptions`): applies the
	 * session's provider metadata and stream hooks, since captions run beside its stream. Captions skip any
	 * provider `providers.maxInFlightRequests` caps, so the agent's next request never queues behind one.
	 */
	prepareStreamOptions?: (options: SimpleStreamOptions, provider: string) => SimpleStreamOptions;
	/**
	 * Whether the step whose assistant message has timestamp `at` is still on the session's selected branch.
	 * Captions of steps a rewind left behind are not offered as context to later steps.
	 */
	onSelectedBranch?: (at: number) => boolean;
	/**
	 * Told when the caption model's provider rejects the account (bad key, no credit, usage limit). Model
	 * requests then pause for a minute, since every step in between would fail the same way. Returns
	 * whether the message was shown: one that was not (the owner is out of view) is offered again when a
	 * later caption fails, and a shown one is not repeated.
	 */
	onUnavailable?: (message: string) => boolean;
}

/**
 * Characters read per character kept. Collapsing whitespace only shrinks text, so a window this many times
 * the cap still yields the full head of anything but whitespace-padded input, and a huge request, thinking
 * block, argument, or tool result is never scanned or copied whole.
 */
const READ_FACTOR = 4;

/** Hides secrets in text; the identity when the session has none. */
type Mask = (text: string) => string;
const keep: Mask = text => text;

/**
 * The first `n` units of `text` to read. A cut that falls inside a word drops the word's stub when it began
 * in the window's second half (a longer run is more than any cap keeps), so the secret-hiding `mask` never
 * sees half a secret that sits at the edge of the window.
 */
function readHead(text: string, n: number): string {
	const window = safeHead(text, n);
	if (window.length === text.length || /\s/.test(text[window.length]!)) return window;
	for (let i = window.length; i > window.length >> 1; i--) {
		if (/\s/.test(window[i - 1]!)) return window.slice(0, i);
	}
	return window;
}

/** `text` on one line, cut to `max` characters with an ellipsis; `cut` when `text` is itself the head of more. */
function oneLine(text: string, max: number, cut: boolean): string {
	const flat = text.replace(/\s+/g, " ").trim();
	return !cut && flat.length <= max ? flat : `${safeHead(flat, max - 1)}…`;
}

/** `text` masked, then on one line, cut to `max` characters with an ellipsis; reads at most `max * READ_FACTOR` of it. */
function clip(text: string, max: number, mask: Mask = keep): string {
	const window = max * READ_FACTOR;
	return oneLine(mask(readHead(text, window)), max, text.length > window);
}

/** {@link clip} of `parts` joined by `separator`, masking each and reading parts only until the window is full. */
function clipParts(parts: Iterable<string>, separator: string, max: number, mask: Mask): string {
	let room = max * READ_FACTOR + 1;
	let out = "";
	let cut = false;
	for (const part of parts) {
		const window = readHead(part, room);
		out += mask(window) + separator;
		room -= window.length + separator.length;
		if (window.length < part.length || room <= 0) {
			cut = true;
			break;
		}
	}
	return oneLine(out, max, cut);
}

/**
 * {@link clip} of the compact JSON of `value`, serializing only until the window is full: later array items
 * and object members are never read, and a long string is cut before it is escaped. Members `JSON.stringify`
 * drops are dropped here too; a cycle prints as `"[circular]"`. Strings, keys, and numbers are masked before
 * they are written.
 */
function clipJson(value: unknown, max: number, mask: Mask): string {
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
		out += safeHead(chunk, limit - out.length);
		return out.length < limit;
	};
	const visit = (node: unknown): boolean => {
		if (typeof node === "string") return write(JSON.stringify(mask(readHead(node, limit - out.length))));
		if (typeof node === "number") return write(Number.isFinite(node) ? mask(String(node)) : "null");
		if (typeof node === "bigint") return write(mask(String(node)));
		if (typeof node === "boolean") return write(String(node));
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
				const name = JSON.stringify(mask(readHead(key, limit - out.length)));
				more = (first || write(",")) && write(`${name}:`) && visit(item);
				first = false;
				if (!more) break;
			}
			more &&= write("}");
		}
		open.delete(node);
		return more;
	};
	visit(value ?? {});
	return oneLine(out, max, out.length > max * READ_FACTOR);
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

/** The model's reply: its last non-empty text block. */
function replyText(content: AssistantMessage["content"]): string {
	const answer = content.findLast((block): block is TextContent => block.type === "text" && block.text.trim() !== "");
	return answer?.text ?? "";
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
 *
 * `mask` hides secrets in text bound for the model. It runs on each field's
 * raw head before the field is flattened and cut, so a secret the cut would
 * have split is replaced whole rather than sent in part.
 */
export function buildStepDigest(
	input: StepSummaryInput,
	recent: readonly string[] = [],
	mask: (text: string) => string = keep,
): string | undefined {
	const content = input.message.content;
	if (!content.some(block => block.type === "toolCall")) return undefined;
	const request = input.request ? clip(input.request, REQUEST_CHARS, mask) : "";
	// The summarizer passes its last RECENT_SUMMARIES captions; clip anyway since the export takes any list.
	const earlier = recent.slice(-RECENT_SUMMARIES).map(caption => clip(caption, STEP_CAPTION_MAX_WIDTH, mask));
	const thinking = clipParts(blockTexts(content, "thinking"), " ", THINKING_CHARS, mask);
	const said = clipParts(blockTexts(content, "text"), " ", TEXT_CHARS, mask);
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
			name: clip(call.name, 120, mask),
			intent: call.intent ? clip(call.intent, 120, mask) : "",
			args: clipJson(call.arguments, ARGS_CHARS, mask),
			result: result ? clipParts(resultParts(result), "\n", RESULT_CHARS, mask) : "",
			isError: result?.isError === true,
			missing: !result,
		};
		calls.push(entry);
		size += entry.name.length + entry.intent.length + entry.args.length + entry.result.length;
	}
	const digest = prompt.render(stepSummaryUserPrompt, { request, earlier, thinking, said, calls }).trimEnd();
	return digest.length <= DIGEST_CHARS ? digest : `${safeHead(digest, DIGEST_CHARS - 1)}…`;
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
 * one where such a call failed, reached a URL, or lacks the counts. `mask`
 * hides secrets in each name and pattern before it is cut.
 */
export function localStepSummary(input: StepSummaryInput, mask: Mask = keep): string | undefined {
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
			const shown = mask(name);
			if (!read.includes(shown)) read.push(shown);
		} else if (call.name === "grep") {
			const pattern = typeof args.pattern === "string" ? clip(args.pattern, LOCAL_PATTERN_CHARS, mask) : "";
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
			const pattern = target ? ` matching ${clip(target, LOCAL_PATTERN_CHARS, mask)}` : "";
			searches.push(files === 0 ? `No files${pattern}` : `Found ${plural(files, "file")}${pattern}`);
		} else {
			return undefined;
		}
	}
	const parts = [...searches];
	if (read.length > 0) parts.push(`Read ${listNames(read)}`);
	const caption = parts.map((part, index) => (index === 0 ? part : part[0]!.toLowerCase() + part.slice(1))).join("; ");
	return caption.length <= STEP_CAPTION_MAX_WIDTH ? caption : `${safeHead(caption, STEP_CAPTION_MAX_WIDTH - 1)}…`;
}

/**
 * First line of a reply with markdown, quotes, and the trailing period stripped and home paths shortened;
 * `undefined` when nothing is left.
 */
export function normalizeStepSummary(reply: string): string | undefined {
	// Emphasis and code marks go first so the label, quote, and period checks see bare text;
	// `_` stays because captions name snake_case identifiers.
	return normalizeCaption(reply.replace(/[*`]/g, ""), STEP_CAPTION_MAX_WIDTH);
}

/** Per-session caption service. One instance per event controller; {@link dispose} cancels requests in flight. */
export class StepSummarizer {
	readonly #deps: StepSummarizerDeps;
	readonly #abort = new AbortController();
	/** Finished captions, each with the timestamp of the step it describes, earliest step first. */
	readonly #recent: { at: number; caption: string }[] = [];
	#reportedUnavailable = false;
	#inFlight = 0;
	/** `Date.now()` before which no model request is sent, after the account was rejected. */
	#pausedUntil = 0;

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
		try {
			const at = input.message.timestamp;
			const obfuscator = this.#deps.obfuscator?.();
			// Each field is masked as it is read, before any cut can split a secret in two.
			const mask = obfuscator?.obfuscates() ? (text: string) => obfuscator.obfuscate(text) : undefined;
			const local = localStepSummary(input);
			if (local) {
				// Kept as later steps' context in masked form, like a model's caption: the pattern shown on
				// screen may hold a secret cut to a stub no mask matches.
				const context = mask ? localStepSummary(input, mask) : local;
				if (context) this.#remember(at, context);
				return local;
			}
			// Captions of steps before this one still on the selected branch, whatever order their requests finished in.
			const onBranch = this.#deps.onSelectedBranch;
			const earlier = this.#recent
				.filter(entry => entry.at < at && (!onBranch || onBranch(entry.at)))
				.map(entry => entry.caption);
			const digest = buildStepDigest(input, earlier, mask);
			if (!digest) return undefined;
			if (this.#inFlight >= MAX_IN_FLIGHT) {
				logger.debug("step-summary: skipped, caption requests already in flight", { inFlight: this.#inFlight });
				return undefined;
			}
			if (Date.now() < this.#pausedUntil) {
				logger.debug("step-summary: skipped, the caption model's account was rejected recently");
				return undefined;
			}
			const { settings, registry, sessionId } = this.#deps;
			const signal = AbortSignal.any([this.#abort.signal, AbortSignal.timeout(TIMEOUT_MS)]);
			// The digest carries the user's request and tool output, so it follows the session's
			// credential redaction policy like its conversation requests.
			const redact = isSecretsScannerEnabled(cfgSecretsEnabled.get(settings));
			this.#inFlight++;
			const response = await withCredentialRedaction(redact, () =>
				completeSideRequest(
					{
						settings,
						modelRegistry: registry,
						// Credentials resolve under the session's own id so captions use its sticky or pinned account,
						// matching the metadata sent with them.
						sessionId: () => sessionId,
						telemetry: this.#deps.telemetry,
						// Captions run outside the session's metered stream, so they pass its cost gate there.
						costGate: this.#deps.costGate,
						// Offline mode keeps side requests on the session's provider, like the session's own stream.
						getSessionProvider: this.#deps.getSessionProvider,
						// The session's side-request plumbing applies its in-flight cap and stream hooks.
						prepareStreamOptions: this.#deps.prepareStreamOptions,
						// An on-device model bills nothing and its failure may never have reached the worker,
						// so only a caption it produced is journaled.
						onUsage: (reply, _prompt, model) => {
							if (model.api !== "local-inference" || reply.stopReason === "stop") onUsage?.(reply);
						},
					},
					{
						role: "tiny",
						systemPrompt: SYSTEM_PROMPT,
						// The system prompt is the reusable prefix; a step's digest never repeats.
						prompt: digest,
						maxTokens: MAX_TOKENS,
						temperature: 0,
						// A dedicated routing id keeps caption traffic out of the foreground conversation's provider state.
						routingSessionId: `${sessionId}-step-summary`,
						oneshotKind: "step_summary",
						// A local primary is an explicit on-device boundary: its failure leaves the step uncaptioned.
						localBoundary: true,
						// A caption never takes a rationed slot the conversation's next request could be waiting for.
						avoidCappedProviders: true,
					},
					signal,
				),
			).finally(() => {
				this.#inFlight--;
			});
			if (!response) return undefined;
			const reply = replyText(response.content);
			// Kept as the model wrote it, secrets still hidden: a restored secret cut to the caption cap would
			// leave part of it in the next step's digest, where no mask matches it.
			const written = normalizeStepSummary(reply);
			if (!written) return undefined;
			this.#remember(at, written);
			return normalizeStepSummary(obfuscator ? obfuscator.deobfuscate(reply) : reply);
		} catch (error) {
			if (this.#abort.signal.aborted || error instanceof CostCapError) return undefined;
			const detail = error instanceof Error ? error.message : String(error);
			logger.debug("step-summary: request failed", { error: detail });
			if (error instanceof SideRequestError) {
				if (error.response.stopReason === "error") {
					this.#reportIfUnavailable(error.response, `${error.model.provider}/${error.model.id}`, detail);
				}
			} else {
				this.#reportIfUnavailable(error, undefined, detail);
			}
			return undefined;
		}
	}

	/**
	 * After an account-level rejection, pause model requests and surface the rejection once it is shown;
	 * transient failures stay in the debug log.
	 */
	#reportIfUnavailable(error: unknown, modelLabel: string | undefined, detail: string | undefined): void {
		if (!AIError.isAuthRetryableError(error)) return;
		this.#pausedUntil = Date.now() + UNAVAILABLE_PAUSE_MS;
		if (this.#reportedUnavailable || !this.#deps.onUnavailable) return;
		const source = modelLabel ?? "The step summary model";
		const reason = detail ? `: ${detail}` : "";
		this.#reportedUnavailable = this.#deps.onUnavailable(
			`Step summaries are failing: ${source} rejected the request${reason}. Fix that account or assign another model to the tiny role.`,
		);
	}

	/** Keep a caption as context for the steps after its own; the newest few are kept. */
	#remember(at: number, caption: string): void {
		this.#recent.splice(this.#recent.findLastIndex(entry => entry.at <= at) + 1, 0, { at, caption });
		if (this.#recent.length > RECENT_SUMMARIES) this.#recent.shift();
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

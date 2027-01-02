/**
 * Generate session titles using a smol, fast model.
 */
import { dlopen, FFIType, ptr } from "bun:ffi";
import * as os from "node:os";
import * as path from "node:path";
import * as url from "node:url";
import {
	type Api,
	type AssistantMessage,
	completeSimple,
	type Message,
	type Model,
	retryTransientCompletion,
} from "@oh-my-pi/pi-ai";
import { MarkupHealingScanner } from "@oh-my-pi/pi-ai/utils/stream-markup-healing";
import { SPINNER_FRAMES } from "../modes/view-model/theme/symbols";
import { $env, isTerminalHeadless, isWsl, logger, prompt } from "@oh-my-pi/pi-utils";
import { cfgOffline } from "../config/auxiliary-model-policy";
import type { ModelRegistry } from "../config/model-registry";
import { roleCandidatePool } from "../config/model-roles";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { collectOnlineTinyCandidates, expandOnlineTinyModelFallbacks } from "../tiny/online-candidates";
import type { Settings } from "../config/settings";
import titleMarkerInstruction from "../prompts/system/title-marker-instruction.md" with { type: "text" };
import titleSystemPrompt from "../prompts/system/title-system.md" with { type: "text" };
import { cfgRetryModelFallback } from "../session/settings";
import { isLowSignalTitleInput, isNoTitleSentinel, normalizeGeneratedTitle } from "../tiny/text";
import { tinyTitleClient } from "../tiny/title-client";
import { DEFAULT_TITLE_SPINNER_INTERVAL_MS, SPINNER_INTERVAL_STATIC } from "../config/spinner-interval";
import { createRoot, effect, nativeRendering, untrack } from "@oh-my-pi/pi-tui";
import { detectTerminalId } from "@oh-my-pi/pi-tui/driver/caps/identity";
import { deferTerminalOutput, writeTerminalSequence } from "@oh-my-pi/pi-tui/driver/session";
import { reportProgramResume } from "./program-resume";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { formatTitleUserMessage } from "../tiny/message-preproc";

const TITLE_SYSTEM_PROMPT = prompt.render(titleSystemPrompt);
const TITLE_MARKER_INSTRUCTION = prompt.render(titleMarkerInstruction);

/** The example replies (`<title>…</title>`) the default title prompt shows, lowercased. */
const TITLE_SYSTEM_EXAMPLE_TITLES = new Set(
	Array.from(TITLE_SYSTEM_PROMPT.matchAll(/<title>([^<\n]+)<\/title>/gi), ([, title]) => title.trim().toLowerCase()),
);

/**
 * Whether `title` repeats an example from the default title prompt. Small title
 * models copy the example closest to their input (a long replan `<chat>` copied
 * the multi-step example into every session), so such a reply names nothing and
 * is discarded. Custom prompts are exempt: short-name prompts such as `/tan`'s
 * show examples that are often the right answer.
 */
function copiesPromptExample(title: string, customSystemPrompt: string | undefined): boolean {
	return customSystemPrompt === undefined && TITLE_SYSTEM_EXAMPLE_TITLES.has(title.trim().toLowerCase());
}

// Plain π, not the nerd-font `icon.omp` glyph: window/tab titles render in the
// OS UI font, which has no nerd-font PUA coverage.
const DEFAULT_TERMINAL_TITLE = "π";
/** The native tab title without a session name. */
const NATIVE_TERMINAL_TITLE = "omp";
const TERMINAL_TITLE_CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Console titles longer than this read back truncated, so they always count
 * as drifted: harmless, it only re-sets the same title.
 */
const CONSOLE_TITLE_READ_CHARS = 1024;

interface WindowsConsoleTitleApi {
	set(title: string): boolean;
	/** The live console title, or `undefined` when it cannot be read. */
	get(): string | undefined;
	close(): void;
}

let windowsConsoleTitleApi: WindowsConsoleTitleApi | null | undefined;
let lastTerminalTitle: string | undefined;

function getWindowsConsoleTitleApi(): WindowsConsoleTitleApi | null {
	if (process.platform !== "win32") return null;
	if (windowsConsoleTitleApi !== undefined) return windowsConsoleTitleApi;
	try {
		const kernel32 = dlopen("kernel32.dll", {
			SetConsoleTitleW: { args: [FFIType.ptr], returns: FFIType.bool },
			GetConsoleTitleW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.u32 },
		});
		const readBuffer = new Uint16Array(CONSOLE_TITLE_READ_CHARS);
		windowsConsoleTitleApi = {
			set(title) {
				const wideTitle = Buffer.from(`${title}\0`, "utf16le");
				return kernel32.symbols.SetConsoleTitleW(ptr(wideTitle));
			},
			get() {
				readBuffer.fill(0);
				if (kernel32.symbols.GetConsoleTitleW(ptr(readBuffer), readBuffer.length) === 0) return undefined;
				const end = readBuffer.indexOf(0);
				return Buffer.from(readBuffer.buffer, 0, (end < 0 ? readBuffer.length : end) * 2).toString("utf16le");
			},
			close: () => kernel32.close(),
		};
	} catch {
		windowsConsoleTitleApi = null;
	}
	return windowsConsoleTitleApi;
}

function setWindowsConsoleTitle(title: string): boolean {
	const api = getWindowsConsoleTitleApi();
	if (!api) return false;
	try {
		return api.set(title);
	} catch {
		try {
			api.close();
		} catch {
			// Ignore cleanup failures after the native title path has already failed.
		}
		windowsConsoleTitleApi = null;
		return false;
	}
}

/**
 * Whether the live console title differs from `title`, the one omp last set.
 * The console title is shared by every process attached to the console, so a
 * child (a worker, `browser-relay`, an npm `.cmd` shim's `title`) can replace
 * it behind the dedupe cache. Unreadable titles and the latched OSC fallback
 * report no drift, keeping the dedupe in force.
 */
function windowsConsoleTitleDrifted(title: string): boolean {
	if (terminalTitleRuntime.nativeTitleFailed) return false;
	const api = getWindowsConsoleTitleApi();
	if (!api) return false;
	try {
		const live = api.get();
		return live !== undefined && live !== title;
	} catch {
		return false;
	}
}

function disposeWindowsConsoleTitleApi(): void {
	try {
		windowsConsoleTitleApi?.close();
	} catch {
		// Terminal teardown must remain best-effort.
	}
	windowsConsoleTitleApi = undefined;
}

// Cover the "backend ignores `disableReasoning`" case unconditionally: the
// static `model.reasoning` catalog flag can't distinguish a thinking model that
// was declared with `reasoning: false` (e.g. Qwen3 served locally via llama.cpp,
// whose bundled jinja chat template forces `enable_thinking: true`) from one
// that never emits thinking. `maxTokens` is a hard cap, not a target — the
// happy-path completion still returns in a handful of tokens, so raising the
// ceiling costs nothing when thinking is genuinely suppressed and keeps the
// `<title>` marker output reachable when it isn't (issue #4355).
const TITLE_MAX_TOKENS = 1024;

/** Matches the title the model wraps in `<title>...</title>`. */
const TITLE_MARKER_GLOBAL_RE = /<title>([\s\S]*?)<\/title>|<title\s*\/>|<title>\s*$/gi;
const TITLE_VISIBILITY_SENTINEL = "\uE000omp-title-visible\uE000";
const THINKING_TAG_ENVELOPE_RE = /<(think|thinking|reasoning)>\s*[\s\S]*?<\/\1>/gi;
const THINKING_FENCE_ENVELOPE_RE = /```(?:thinking|reasoning)\b[\s\S]*?```/gi;
const LEADING_THINKING_TAG_RE = /^\s*<(think|thinking|reasoning)>\s*[\s\S]*?<\/\1>\s*/i;
const LEADING_THINKING_FENCE_RE = /^\s*```(?:thinking|reasoning)\b[\s\S]*?```\s*/i;
const LEADING_PROSE_THINKING_PREAMBLE_RE =
	/^[ \t]*(?:(?:here(?:['’]s| is)[ \t]+(?:a|the|my)[ \t]+)|my[ \t]+)?(?:thinking|thought|reasoning)[ \t]+process[ \t]*:?[ \t]*(?:\r?\n|$)/i;

function getTitleModels(registry: ModelRegistry, settings: Settings, currentModel?: Model<Api>): Model<Api>[] {
	const offline = cfgOffline.get(settings);
	if (offline && !currentModel?.provider) return [];
	const availableModels = roleCandidatePool("tiny", settings, registry);
	if (availableModels.length === 0) return [];

	const models = collectOnlineTinyCandidates(["tiny", "commit", "smol"], settings, availableModels).map(
		candidate => candidate.model,
	);
	if (offline) {
		const seen = new Set(models.map(formatModelStringWithRouting));
		const sameProviderModels = availableModels.filter(model => model.provider === currentModel?.provider);
		for (const { model } of collectOnlineTinyCandidates(["tiny", "commit", "smol"], settings, sameProviderModels)) {
			const key = formatModelStringWithRouting(model);
			if (seen.has(key)) continue;
			seen.add(key);
			models.push(model);
		}
	}
	if (
		currentModel &&
		(models.length === 0 ||
			(offline && !models.some(model => model.provider === currentModel.provider)) ||
			cfgRetryModelFallback.get(settings) !== false) &&
		!models.some(model => formatModelStringWithRouting(model) === formatModelStringWithRouting(currentModel))
	) {
		// Append currentModel and expand its own chain separately — never merge it
		// into the tiny/commit/smol role collection (that would apply role defaults).
		const seen = new Set(models.map(formatModelStringWithRouting));
		for (const model of expandOnlineTinyModelFallbacks(currentModel, settings, availableModels)) {
			const key = formatModelStringWithRouting(model);
			if (seen.has(key)) continue;
			seen.add(key);
			models.push(model);
		}
	}
	return offline ? models.filter(model => model.provider === currentModel?.provider) : models;
}

/**
 * Receives each title request that ran, with the user-turn text it was sent, for the caller's
 * usage ledger: every attempt a provider billed, and a local model's title, which bills nothing.
 * Must not throw: accounting never fails a title.
 */
export type TitleUsageReporter = (message: AssistantMessage, prompt: string) => void;

/** Hand one title attempt to the caller's ledger. Best-effort: accounting never fails a title. */
function reportTitleAttempt(
	onUsage: TitleUsageReporter | undefined,
	message: AssistantMessage,
	prompt: string,
	context: Record<string, unknown>,
): void {
	try {
		onUsage?.(message, prompt);
	} catch (err) {
		logger.debug("title-generator: usage report failed", {
			...context,
			error: err instanceof Error ? err.message : String(err),
		});
	}
}

/** An assistant message for `model` that no provider metered: an assistant prefill, or a local worker's reply. */
export function unmeteredMessage(model: Model<Api>, text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: Date.now(),
	};
}

/**
 * Generate a title for a session based on the first user message.
 *
 * @param firstMessage The first user message
 * @param registry Model registry
 * @param settings Settings used to resolve the smol role
 * @param sessionId Optional session id for sticky API key selection
 * @param currentModel Current model (used to derive title model)
 * @param metadataResolver Optional resolver evaluated after credential selection
 *   to produce request metadata (e.g. user_id for session attribution). Using a
 *   resolver instead of a pre-evaluated value ensures the metadata's account_uuid
 *   reflects the credential actually selected for this request.
 * @param customSystemPrompt Optional title-specific system prompt override
 * @param signal Session-lifecycle cancellation for background title requests
 * @param credentialSourceSessionId Optional foreground session whose selected
 *   OAuth credential should seed an isolated title-request session.
 * @param onUsage Optional reporter for every title attempt the provider billed
 *   and for a local model's title, so the caller can journal the request on
 *   the session's cost ledger.
 */
export async function generateSessionTitle(
	firstMessage: string,
	registry: ModelRegistry,
	settings: Settings,
	sessionId?: string,
	currentModel?: Model<Api>,
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined,
	customSystemPrompt?: string,
	signal?: AbortSignal,
	credentialSourceSessionId?: string,
	onUsage?: TitleUsageReporter,
): Promise<string | null> {
	// Defer titling for greetings / acknowledgements / empty input. The default
	// tiny title model can't reliably decline trivial input, so this happens
	// deterministically before any model is invoked; the caller retries on the
	// next user message while the session stays unnamed.
	if (isLowSignalTitleInput(firstMessage)) {
		logger.debug("title-generator: skipped low-signal input", { titleSessionId: sessionId, reason: "low-signal" });
		return null;
	}

	const models = getTitleModels(registry, settings, currentModel);
	const firstModel = models[0];
	if (!firstModel) {
		logger.warn("title-generator: no title model found", { titleSessionId: sessionId, reason: "no-title-model" });
		return null;
	}

	const titleSystemPrompt = customSystemPrompt?.trim() || undefined;
	if (firstModel.api !== "local-inference") {
		return generateTitleOnlineWithModels(
			firstMessage,
			models,
			registry,
			sessionId,
			metadataResolver,
			signal,
			titleSystemPrompt,
			credentialSourceSessionId,
			onUsage,
		);
	}

	// A local role selection is an explicit no-billing boundary. If the worker
	// fails (download missing, runtime crash, abort, or no output), leave the
	// session untitled rather than advancing into a paid fallback candidate.
	try {
		const started = performance.now();
		let localTitle: string | null;
		if (signal) {
			localTitle = await tinyTitleClient.generate(
				firstModel.id,
				firstMessage,
				titleSystemPrompt ? { signal, systemPrompt: titleSystemPrompt } : { signal },
			);
		} else if (titleSystemPrompt) {
			localTitle = await tinyTitleClient.generate(firstModel.id, firstMessage, {
				systemPrompt: titleSystemPrompt,
			});
		} else {
			localTitle = await tinyTitleClient.generate(firstModel.id, firstMessage);
		}
		if (!localTitle) {
			logger.warn("title-generator: local tiny model produced no title; skipping (no online fallback)", {
				titleSessionId: sessionId,
				model: firstModel.id,
				reason: "local-no-output",
			});
			return null;
		}
		// A null result may never have reached the worker (failed model, abort), so only a
		// produced title is journaled.
		reportTitleAttempt(
			onUsage,
			{ ...unmeteredMessage(firstModel, localTitle), duration: Math.round(performance.now() - started) },
			formatTitleUserMessage(firstMessage),
			{ titleSessionId: sessionId, model: firstModel.id },
		);
		if (copiesPromptExample(localTitle, titleSystemPrompt)) {
			logger.debug("title-generator: local tiny model copied a prompt example; skipping", {
				titleSessionId: sessionId,
				model: firstModel.id,
				title: localTitle,
				reason: "copied-example",
			});
			return null;
		}
		return localTitle;
	} catch (err) {
		logger.warn("title-generator: local tiny model errored; skipping (no online fallback)", {
			titleSessionId: sessionId,
			model: firstModel.id,
			error: err instanceof Error ? err.message : String(err),
		});
		return null;
	}
}

async function generateTitleOnlineWithModels(
	firstMessage: string,
	models: Model<Api>[],
	registry: ModelRegistry,
	sessionId?: string,
	metadataResolver?: (provider: string) => Record<string, unknown> | undefined,
	signal?: AbortSignal,
	customSystemPrompt?: string,
	credentialSourceSessionId?: string,
	onUsage?: TitleUsageReporter,
): Promise<string | null> {
	const titleSystemPrompt = customSystemPrompt?.trim() || undefined;
	// The model is always asked to wrap the title in `<title>...</title>` and
	// the title is parsed from text. A forced `set_title` tool call was the old
	// scheme, but hosts that ignore or reject forced `tool_choice` then echoed
	// the prompt's `{"title": ...}` JSON example verbatim as the session title;
	// markers work uniformly everywhere.
	const systemPrompt = titleSystemPrompt ? [titleSystemPrompt, TITLE_MARKER_INSTRUCTION] : [TITLE_SYSTEM_PROMPT];
	const userMessage = formatTitleUserMessage(firstMessage);

	for (const model of models) {
		const modelName = `${model.provider}/${model.id}`;
		const modelContext = {
			titleSessionId: sessionId,
			provider: model.provider,
			id: model.id,
			model: modelName,
		};
		logger.debug("title-generator: start", modelContext);

		if (signal?.aborted) {
			logger.debug("title-generator: aborted before attempt", {
				...modelContext,
				reason: "aborted",
			});
			return null;
		}

		try {
			if (credentialSourceSessionId && sessionId && credentialSourceSessionId !== sessionId) {
				const foregroundCredential = registry.authStorage.oauth
					.accounts(model.provider, credentialSourceSessionId)
					.find(account => account.active);
				if (foregroundCredential) {
					registry.authStorage.sessions.pin(model.provider, sessionId, foregroundCredential.credentialId);
				}
			}
			const apiKey = await registry.getApiKey(model, sessionId);
			if (!apiKey) {
				logger.warn("title-generator: no API key", { ...modelContext, reason: "missing-api-key" });
				continue;
			}
			if (signal?.aborted) {
				logger.debug("title-generator: aborted after credential", {
					...modelContext,
					reason: "aborted",
				});
				return null;
			}
			// Resolve metadata after getApiKey so the session-sticky credential for this
			// request is already recorded; metadataResolver can then return the correct
			// account_uuid rather than the snapshot-at-call-site value.
			const metadata = metadataResolver?.(model.provider);

			// Title generation is a 3-7 word task, but the ceiling has to survive
			// backends that ignore `disableReasoning` (see TITLE_MAX_TOKENS above).
			const maxTokens = TITLE_MAX_TOKENS;
			logger.debug("title-generator: request", { ...modelContext, maxTokens });

			const messages: Message[] = [{ role: "user", content: userMessage, timestamp: Date.now() }];
			// Open the `<title>` marker as a trailing assistant turn on hosts that continue it
			// verbatim. Some Ollama chat templates (LFM2.5) open a reasoning channel regardless
			// of the disable flag, burning the whole output budget on thinking and never emitting
			// a title. Committing the marker first skips the reasoning channel entirely.
			if (model.supportsAssistantPrefill) messages.push(unmeteredMessage(model, "<title>"));

			const response = await retryTransientCompletion(
				async () => {
					const message = await completeSimple(
						model,
						{
							systemPrompt,
							messages,
						},
						{
							apiKey: registry.resolver(model, sessionId),
							sessionId,
							maxTokens,
							disableReasoning: true,
							// Greedy decode: titling is extraction, not generation. Backends that
							// default temperature high (e.g. Ollama's 0.8) otherwise garble names
							// from the message ("hashline" → "HasHroshi"). Providers whose models
							// reject sampling params drop this via `supportsSamplingParams`.
							temperature: 0,
							metadata,
							signal,
							oneOff: true,
						},
					);
					// Every attempt that reached the provider was billed, failures included,
					// so a transient retry must not discard the attempt it replaced.
					reportTitleAttempt(onUsage, message, userMessage, modelContext);
					return message;
				},
				{ signal, provider: model.provider, baseUrl: model.baseUrl },
			);

			if (response.stopReason === "aborted" || signal?.aborted) {
				logger.debug("title-generator: aborted", {
					...modelContext,
					reason: "aborted",
					stopReason: response.stopReason,
				});
				return null;
			}

			if (response.stopReason === "error") {
				logger.warn("title-generator: response error", {
					...modelContext,
					reason: "provider-response-error",
					stopReason: response.stopReason,
					errorMessage: response.errorMessage,
				});
				continue;
			}

			const extractedTitle = extractGeneratedTitle(response.content);
			const normalized = normalizeGeneratedTitle(extractedTitle, firstMessage);
			const copiedExample = normalized !== null && copiesPromptExample(normalized, titleSystemPrompt);
			const title = copiedExample ? null : normalized;

			if (!title) {
				logger.debug("title-generator: no title returned", {
					...modelContext,
					reason:
						extractedTitle === null ? "model-returned-none" : copiedExample ? "copied-example" : "invalid-title",
					usage: response.usage,
					stopReason: response.stopReason,
				});
				if (extractedTitle === null) return null;
				continue;
			}

			logger.debug("title-generator: success", {
				...modelContext,
				title,
				usage: response.usage,
				stopReason: response.stopReason,
			});

			return title;
		} catch (err) {
			if (signal?.aborted || (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"))) {
				logger.debug("title-generator: aborted", {
					...modelContext,
					reason: "aborted",
					error: err instanceof Error ? err.message : String(err),
				});
				return null;
			}
			logger.warn("title-generator: error", {
				...modelContext,
				reason: "exception",
				error: err instanceof Error ? err.message : String(err),
			});
		}
	}
	return null;
}

function extractGeneratedTitle(contentBlocks: AssistantMessage["content"]): string | null {
	let textTitle = "";
	for (const content of contentBlocks) {
		if (content.type === "text") {
			textTitle += content.text;
		}
	}
	// Stay lenient: prefer the first closed title marker in visible text, then
	// fall back to a plain sentence after stripping only known leading leaked
	// thinking envelopes plus any stray/unclosed title tag fragment. Reject a
	// prose thinking preamble only on the markerless path: a later marked title
	// remains authoritative.
	// A closed marker with nothing in it (`<title/>`) or the sentinel is a decline
	// (null); an unclosed trailing `<title>` is a cut-off reply, not a decline.
	const marked = extractVisibleMarkedTitle(textTitle);
	let candidate: string;
	if (marked) {
		candidate = marked.content;
	} else {
		candidate = stripLeadingLeakedThinkingMarkup(textTitle)
			.replace(/<\/?title>/gi, "")
			.trim();
		if (LEADING_PROSE_THINKING_PREAMBLE_RE.test(candidate)) return "";
	}
	const title = unwrapJsonTitle(candidate);
	if (marked?.closed && !title.trim()) return null;
	return isNoTitleSentinel(title) ? null : title;
}

function extractVisibleMarkedTitle(text: string): { content: string; closed: boolean } | undefined {
	TITLE_MARKER_GLOBAL_RE.lastIndex = 0;
	let marker: RegExpExecArray | null = TITLE_MARKER_GLOBAL_RE.exec(text);
	while (marker !== null) {
		if (isVisibleTitleMarker(text, marker.index)) {
			return { content: marker[1]?.trim() ?? "", closed: !/^<title>\s*$/i.test(marker[0]) };
		}
		marker = TITLE_MARKER_GLOBAL_RE.exec(text);
	}
	return undefined;
}

function isVisibleTitleMarker(text: string, markerIndex: number): boolean {
	if (isInsideKnownThinkingEnvelope(text, markerIndex)) return false;
	return stripLeakedThinkingMarkup(`${text.slice(0, markerIndex)}${TITLE_VISIBILITY_SENTINEL}`).endsWith(
		TITLE_VISIBILITY_SENTINEL,
	);
}

function isInsideKnownThinkingEnvelope(text: string, index: number): boolean {
	return (
		isInsideEnvelopeMatchedBy(THINKING_TAG_ENVELOPE_RE, text, index) ||
		isInsideEnvelopeMatchedBy(THINKING_FENCE_ENVELOPE_RE, text, index)
	);
}

function isInsideEnvelopeMatchedBy(pattern: RegExp, text: string, index: number): boolean {
	pattern.lastIndex = 0;
	let marker = pattern.exec(text);
	while (marker !== null) {
		const start = marker.index;
		const end = start + marker[0].length;
		if (index > start && index < end) return true;
		if (start > index) return false;
		marker = pattern.exec(text);
	}
	return false;
}

function stripLeadingLeakedThinkingMarkup(text: string): string {
	let current = text;
	while (true) {
		const withoutTag = current.replace(LEADING_THINKING_TAG_RE, "");
		const withoutFence = withoutTag.replace(LEADING_THINKING_FENCE_RE, "");
		if (withoutFence === current) return current;
		current = withoutFence;
	}
}

function stripLeakedThinkingMarkup(text: string): string {
	const healer = new MarkupHealingScanner();
	let visible = "";
	for (const event of [...healer.feed(text), ...healer.flush()]) {
		if (event.type === "text") visible += event.text;
	}
	return visible;
}

/**
 * Unwrap a JSON-shaped response (`{"title": "..."}`, optionally code-fenced)
 * into the bare title. Models occasionally emit the structured shape they were
 * trained on for title tasks instead of plain text; without this the raw JSON
 * became the session title.
 */
function unwrapJsonTitle(candidate: string): string {
	const text = candidate
		.replace(/^```(?:json)?\s*/i, "")
		.replace(/```$/, "")
		.trim();
	if (!text.startsWith("{")) return candidate;
	try {
		const parsed: unknown = JSON.parse(text);
		if (parsed && typeof parsed === "object" && "title" in parsed && typeof parsed.title === "string") {
			return parsed.title.trim();
		}
	} catch {
		// Truncated/malformed JSON: salvage the quoted title value if present.
		const quoted = /"title"\s*:\s*("(?:[^"\\]|\\.)*")/.exec(text);
		if (quoted) {
			const salvaged: unknown = JSON.parse(quoted[1]);
			if (typeof salvaged === "string") return salvaged.trim();
		}
	}
	return candidate;
}

/**
 * Remove control characters so model-generated titles cannot inject terminal escapes.
 */
function sanitizeTerminalTitlePart(value: string | undefined): string | undefined {
	if (!value) return undefined;
	const sanitized = value.replace(TERMINAL_TITLE_CONTROL_CHARS, "").trim();
	return sanitized || undefined;
}

function getFallbackTerminalTitle(cwd: string | undefined): string | undefined {
	if (!cwd) return undefined;
	const resolvedCwd = path.resolve(cwd);
	const baseName = path.basename(resolvedCwd);
	if (!baseName || baseName === path.parse(resolvedCwd).root) return undefined;
	return sanitizeTerminalTitlePart(baseName);
}

/** Emit a sanitized title to the native console, else through the ordered OSC fallback. */
function applyTerminalTitle(next: string, recomposeStaticOnFailure: boolean): void {
	if (!terminalTitleRuntime.nativeTitleFailed && setWindowsConsoleTitle(next)) {
		lastTerminalTitle = next;
		return;
	}
	// Native path failed on a Windows console (or is already latched): every later frame must
	// cross the ordered OSC path, never the native call behind the driver's back. Latch static
	// and stop the interval now. WSL never reaches this branch (the API getter returns null off
	// win32); the platform guard keeps a mocked win32 in tests from mislatching.
	if (process.platform === "win32" && !terminalTitleRuntime.nativeTitleFailed) {
		terminalTitleRuntime.nativeTitleFailed = true;
		stopTerminalTitleSpinner();
	}
	if (process.platform === "win32" && recomposeStaticOnFailure) {
		const latched =
			terminalTitleRuntime.extensionOverride ??
			prefixTerminalTitle(
				terminalTitleRuntime.prefix,
				buildTerminalTitleWithState(
					terminalTitleRuntime.label,
					terminalTitleRuntime.state,
					terminalTitleRuntime.frame,
					titleShowsState(),
					process.platform,
					terminalTitleRuntime.style,
					$env as NodeJS.ProcessEnv,
					true,
				),
			);
		if (latched === lastTerminalTitle) return;
		writeTerminalSequence(`\x1b]0;${latched}\x07`);
		lastTerminalTitle = latched;
		return;
	}
	writeTerminalSequence(`\x1b]0;${next}\x07`);
	lastTerminalTitle = next;
}

function applyPendingWindowsTitle(pending: { title: string; recomposeStaticOnFailure: boolean }): void {
	if (terminalTitleRuntime.disposed) return;
	if (pending.title === lastTerminalTitle && !windowsConsoleTitleDrifted(pending.title)) return;
	applyTerminalTitle(pending.title, pending.recomposeStaticOnFailure);
}

function flushPendingWindowsTitle(): void {
	const pending = terminalTitleRuntime.pendingWindowsTitle;
	if (!pending) return;
	terminalTitleRuntime.pendingWindowsTitle = undefined;
	if (terminalTitleRuntime.disposed) return;
	if (!terminalTitleRuntime.flushingWindowsTitle) {
		terminalTitleRuntime.flushingWindowsTitle = true;
		try {
			// If another drain waiter queued output before us, wait for it too; a driver that
			// completes inline re-enters with `flushingWindowsTitle` set and applies directly.
			terminalTitleRuntime.pendingWindowsTitle = pending;
			if (deferTerminalOutput(flushPendingWindowsTitle)) return;
			if (terminalTitleRuntime.pendingWindowsTitle !== pending) return;
			terminalTitleRuntime.pendingWindowsTitle = undefined;
		} finally {
			terminalTitleRuntime.flushingWindowsTitle = false;
		}
	}
	applyPendingWindowsTitle(pending);
}

/**
 * The sink every title write funnels through, so the teardown latch lives
 * here: a write firing from a delayed callback after
 * `disposeTerminalTitleState()` would otherwise land in the parent shell's tab
 * whose title teardown just restored.
 *
 * When `recomposeStaticOnFailure` is set (only the composed working title
 * passes it), a native-path failure on Windows re-composes the title with the
 * failure latched — the static `:` separator — instead of emitting the
 * animated frame that just failed as OSC. Direct titles always preserve
 * verbatim: the caller's own sanitized title is the OSC fallback. The latch
 * check runs on every failure, not just the first: a direct write may latch
 * first, and a later working emit must still collapse to static rather than
 * emit one animated OSC frame.
 */
function writeTerminalTitle(title: string, recomposeStaticOnFailure = false): void {
	if (terminalTitleRuntime.disposed) return;
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	const next = sanitizeTerminalTitlePart(title) ?? DEFAULT_TERMINAL_TITLE;
	const pending = terminalTitleRuntime.pendingWindowsTitle;
	if (!pending && next === lastTerminalTitle && !windowsConsoleTitleDrifted(next)) return;
	// A native console title bypasses the driver's output queue. Under ConPTY a title change
	// between two chunks of an in-flight write terminates the sequence there and prints the rest
	// as text (a cut SIXEL image leaves its payload on screen); keep only the latest title and
	// apply it once the sink drains.
	if (
		process.platform === "win32" &&
		!terminalTitleRuntime.nativeTitleFailed &&
		getWindowsConsoleTitleApi() !== null
	) {
		if (pending) {
			pending.title = next;
			pending.recomposeStaticOnFailure = recomposeStaticOnFailure;
			return;
		}
		const staged = { title: next, recomposeStaticOnFailure };
		terminalTitleRuntime.pendingWindowsTitle = staged;
		if (deferTerminalOutput(flushPendingWindowsTitle)) return;
		if (terminalTitleRuntime.pendingWindowsTitle !== staged) return; // drained inline and applied
		terminalTitleRuntime.pendingWindowsTitle = undefined;
	}
	applyTerminalTitle(next, recomposeStaticOnFailure);
}

/**
 * Set the session's base terminal title: the session name, which a generated
 * title carries in the card form `<icon> <CODE>: <name>` that Tern indexes
 * parked panes by, else the cwd.
 */
export function setSessionTerminalTitle(sessionName: string | undefined, cwd?: string): void {
	// An authoritative session title (rename, new session, focus swap) supersedes
	// any extension override so the base title tracks the real session again.
	//
	// It does NOT release the teardown latch. Every caller here is a routine
	// session update, and several arrive from async transitions that can resume
	// AFTER teardown restored the shell's title (an extension `newSession()`
	// continuing past its `await`, a collab host frame) — work `stop()` cannot
	// cancel. Releasing here would let the emit below, and a re-armed spinner,
	// write into the parent shell's tab. Only `initTerminalTitleState()`, the
	// explicit terminal-ownership path, releases the latch.
	const hadOverride = terminalTitleRuntime.extensionOverride !== undefined;
	terminalTitleRuntime.extensionOverride = undefined;
	if (hadOverride && terminalTitleRuntime.state === "working" && titleShowsState()) startTerminalTitleSpinner();
	terminalTitleRuntime.sessionName = sanitizeTerminalTitlePart(sessionName);
	terminalTitleRuntime.label = terminalTitleRuntime.sessionName ?? getFallbackTerminalTitle(cwd);
	emitTerminalTitle();
	reportTernSession();
}

/**
 * Whether the effective symbol preset is `nerd`: under `nf+emoji` title icons,
 * the title fork then asks the model for a Nerd Fonts glyph to head the title.
 */
export function nerdGlyphsActive(): boolean {
	return currentTheme().symbols.preset === "nerd";
}

/** The OSC 1337 user variable Tern reads the session file from (for `/fork`, cloud, and session links). */
const TERN_SESSION_FILE_VAR = "omp_session_file";

/** The live session as Tern hears about it (read from the interactive session manager). */
export interface TerminalSessionSource {
	/** The session file, if the session persists to one. */
	file(): string | undefined;
	/** The session's working directory. */
	cwd(): string;
}

/** Where the current session's file and directory are read from. */
let sessionSource: TerminalSessionSource | undefined;
/** The session file Tern was last told about. */
let reportedSessionFile: string | undefined;
/** The working directory Tern was last told about. */
let reportedCwd: string | undefined;

/**
 * Name the live session's source. Every session title update (start, new
 * session, resume, cwd switch) and {@link reportTernSession} re-read it and, in
 * Tern, report what changed: the file, so Tern's daemon can relaunch
 * `omp --resume <file>` after it restarts, and the directory, which Tern names
 * in omp's composer bar.
 */
export function setTerminalSessionSource(source: TerminalSessionSource | undefined): void {
	sessionSource = source;
	reportTernSession();
}

/**
 * The OSC 7 URL for working directory `cwd`: `file://<this host>/<path>`, the
 * authority naming the machine omp runs on, as a shell reports it. A UNC share
 * keeps its server in the path (`//server/share/x`), which Tern reads back as
 * `\\server\share\x`; `pathToFileURL` alone moves it into the authority.
 */
export function osc7Url(cwd: string, options?: url.PathToFileUrlOptions): string {
	const fileUrl = url.pathToFileURL(cwd, options);
	const server = fileUrl.host ? `//${fileUrl.host}` : "";
	return `file://${os.hostname()}${server}${fileUrl.pathname}`;
}

/**
 * Tell Tern (`TERM_PROGRAM=tern`, nowhere else) what changed about the session:
 * the file as an OSC 1337 user variable holding its absolute path in base64 (no
 * file removes the variable), preceded by {@link TERN_RESTORE_VAR}, and the working
 * directory as OSC 7 ({@link osc7Url}), as a shell reports it at each prompt.
 */
export function reportTernSession(): void {
	// OSC 7577 works in any supporting terminal (Tern, Rex, ...), gated by OSC7577_TOKEN.
	reportProgramResume();
	if (terminalTitleRuntime.disposed || $env.TERM_PROGRAM?.toLowerCase() !== "tern") return;
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	const file = sessionSource?.file();
	const resolvedFile = file ? path.resolve(file) : undefined;
	if (resolvedFile !== reportedSessionFile) {
		reportedSessionFile = resolvedFile;
		const value = resolvedFile ? `=${Buffer.from(resolvedFile).toString("base64")}` : "";
		writeTerminalSequence(`\x1b]1337;SetUserVar=${TERN_SESSION_FILE_VAR}${value}\x07`);
	}
	// Without a session the shell takes the directory back at its next prompt.
	const cwd = sessionSource ? path.resolve(sessionSource.cwd()) : undefined;
	if (cwd && cwd !== reportedCwd) {
		writeTerminalSequence(`\x1b]7;${osc7Url(cwd)}\x07`);
	}
	reportedCwd = cwd;
}

/**
 * The branch's pull request number for the native tab title, which carries it
 * after the session name (a TSP terminal has no status strip to show it in).
 */
export function setTerminalTitlePullRequest(pr: number | undefined): void {
	terminalTitleRuntime.pullRequest = pr;
	emitTerminalTitle();
}

/**
 * Set a terminal title from an extension's `setTitle()`. Unlike the session base
 * title, this owns the terminal verbatim: periodic and run-state updates will not
 * rewrite it. Cleared when the app next sets an authoritative session title via
 * {@link setSessionTerminalTitle}, or when the extension passes an empty or blank
 * title to release its claim.
 */
export function setExtensionTerminalTitle(title: string): void {
	// A title that renders to nothing RELEASES the override rather than owning the
	// terminal with it: `emitTerminalTitle` falls through on nullish only, so a
	// latched blank would strand the title at the bare brand and silence every
	// subsequent run-state change. Reuse the sink's own emptiness predicate so
	// "releases its claim" means the same thing here as it does at the sink, and
	// so the stored override is the value that will actually render.
	terminalTitleRuntime.extensionOverride = sanitizeTerminalTitlePart(title);
	if (terminalTitleRuntime.extensionOverride !== undefined) stopTerminalTitleSpinner();
	else if (terminalTitleRuntime.state === "working" && titleShowsState()) startTerminalTitleSpinner();
	emitTerminalTitle();
}

export type TerminalTitleState = "idle" | "working" | "attention";

export type TerminalTitleSpinnerStyle = "braille" | "centered" | "pulse" | "dots" | "line";

/**
 * Working-state spinner frames per `tui.titleSpinner` style. `centered` (the
 * default) runs a three-dot snake around the full 8-dot braille cell, so each
 * lap centers on the title text; `braille` is the classic sweep, drawn in the
 * top three rows of the cell; `pulse` fills and empties a moon; `dots` cycles
 * single braille dots; `line` is plain ASCII (`- \ | /`) for fonts without
 * braille coverage. Every frame is a single column so the separator never
 * reflows the title.
 */
export const TERMINAL_TITLE_SPINNER_STYLES: Record<TerminalTitleSpinnerStyle, readonly string[]> = {
	braille: SPINNER_FRAMES.unicode.activity,
	centered: ["⠙", "⠸", "⢰", "⣠", "⣄", "⡆", "⠇", "⠋"],
	pulse: ["○", "◔", "◑", "◕", "●", "◕", "◑", "◔"],
	dots: ["⠁", "⠂", "⠄", "⠠", "⠐", "⠈"],
	line: ["-", "\\", "|", "/"],
};

/** WSL (ConPTY cost) and VS Code (each title change redraws the tab list, dropping close clicks) keep the working title static (`:`). */
const isStaticTitleHost = (
	platform: NodeJS.Platform = process.platform,
	env: NodeJS.ProcessEnv = $env as NodeJS.ProcessEnv,
): boolean => isWsl(platform, env) || detectTerminalId(env) === "vscode";
const STATIC_TITLE_WORKING_SEPARATOR = ":";
/** The user's turn: the title reads like a shell prompt awaiting input. */
const TITLE_IDLE_SEPARATOR = ">";
/** Agent blocked on the user (ask / approval prompt). */
const TITLE_ATTENTION_SEPARATOR = "!";

const terminalTitleRuntime: {
	/** The classic title's label: the session name, else the cwd. */
	label: string | undefined;
	/** The session's own name, without the cwd fallback `label` uses. */
	sessionName: string | undefined;
	/** The branch's pull request, shown in the native title only. */
	pullRequest: number | undefined;
	/** Unsubscribes the native-rendering watch taken by `initTerminalTitleState()`. */
	unwatchNative: (() => void) | undefined;
	state: TerminalTitleState;
	frame: number;
	/** `tui.titleState`. */
	enabled: boolean;
	/** Set by {@link setTerminalTitleStateShownByTerminal}. */
	stateShownByTerminal: boolean;
	style: TerminalTitleSpinnerStyle;
	/** The `tui.titlePrefix` marker put before the composed title; empty for none. */
	prefix: string;
	/** Spinner period in ms; `SPINNER_INTERVAL_STATIC` (0) pins the working separator to `:`. */
	intervalMs: number;
	timer: NodeJS.Timeout | undefined;
	/** A title an extension set via `setTitle()`. While set, it owns the terminal
	 *  title verbatim: the run-state separator never rewrites it. Cleared when the
	 *  app next establishes an authoritative session title (rename, new session,
	 *  focus swap) via `setSessionTerminalTitle`. */
	extensionOverride: string | undefined;
	/** Set by `disposeTerminalTitleState()` at teardown. While set, nothing may
	 *  re-arm the spinner or emit an OSC title — teardown restores the shell's own
	 *  title, so a later write would land in the parent shell's tab. Cleared only
	 *  by `initTerminalTitleState()`, when the app takes the terminal over again. */
	disposed: boolean;
	/** Latched the first time the sink falls back to OSC on a Windows console.
	 *  The spinner interval is only cheap through `SetConsoleTitleW`; once
	 *  the native path fails, every new frame would cross ConPTY as OSC and
	 *  reintroduce the write-loop CPU cost the static separator exists to avoid.
	 *  While latched the working separator stays `:` and no interval is
	 *  scheduled. */
	nativeTitleFailed: boolean;
	/** Another program holds the terminal (see {@link setTerminalTitleHandoff}). */
	handoff: boolean;
	/** The console title `initTerminalTitleState()` read on a Windows console.
	 *  The console has no title stack, so teardown puts it back through
	 *  `SetConsoleTitleW`. */
	initialWindowsConsoleTitle: string | undefined;
	/** Set when teardown restored `initialWindowsConsoleTitle` natively. ConPTY
	 *  turns OSC 0 into a console-title set, so `popTerminalTitle()` must then
	 *  skip its clear or it blanks the title just restored. */
	nativeTitleRestored: boolean;
	/** The latest native console title waiting for the terminal sink to drain. */
	pendingWindowsTitle: { title: string; recomposeStaticOnFailure: boolean } | undefined;
	/** A drain callback is currently applying `pendingWindowsTitle`; inline re-entry applies directly. */
	flushingWindowsTitle: boolean;
	/** Bumped when a session claims or releases the terminal, invalidating its deferred writes. */
	titleEpoch: number;
} = {
	label: undefined,
	sessionName: undefined,
	pullRequest: undefined,
	unwatchNative: undefined,
	state: "idle",
	frame: 0,
	enabled: true,
	stateShownByTerminal: false,
	style: "centered",
	prefix: "",
	intervalMs: DEFAULT_TITLE_SPINNER_INTERVAL_MS,
	timer: undefined,
	extensionOverride: undefined,
	disposed: false,
	nativeTitleFailed: false,
	handoff: false,
	initialWindowsConsoleTitle: undefined,
	nativeTitleRestored: false,
	pendingWindowsTitle: undefined,
	flushingWindowsTitle: false,
	titleEpoch: 0,
};

/** Whether the title's separator shows the run state: `tui.titleState` on, and the terminal not showing it instead. */
function titleShowsState(): boolean {
	return terminalTitleRuntime.enabled && !terminalTitleRuntime.stateShownByTerminal;
}

/**
 * Compose the terminal title from the `π` brand, a state-carrying separator, and
 * the session label. Pure (no I/O) so the state→separator contract is testable:
 *   - `idle` (user's turn):  `π > label`;
 *   - `working`:             `π ⠙ label` (static `π : label` under WSL, or when `staticSpinner` is set);
 *   - `attention`:           `π ! label`;
 *   - disabled:              `π: label`.
 * Without a label the separator trails the brand (`π >`) so the state stays visible.
 * The `working` separator cycles `TERMINAL_TITLE_SPINNER_STYLES[style]`; `style`
 * defaults to `centered`, the `tui.titleSpinner` default.
 * `staticSpinner` is the caller's own reasons to pin the working separator: the
 * Windows native-title path has failed, or `tui.spinnerInterval` is `0`.
 */
export function buildTerminalTitleWithState(
	label: string | undefined,
	state: TerminalTitleState,
	frame: number,
	enabled: boolean,
	platform: NodeJS.Platform = process.platform,
	style: TerminalTitleSpinnerStyle = "centered",
	env: NodeJS.ProcessEnv = $env as NodeJS.ProcessEnv,
	staticSpinner = false,
): string {
	if (!enabled) return label ? `${DEFAULT_TERMINAL_TITLE}: ${label}` : DEFAULT_TERMINAL_TITLE;
	const frames = TERMINAL_TITLE_SPINNER_STYLES[style] ?? TERMINAL_TITLE_SPINNER_STYLES.centered;
	const staticHost = staticSpinner || isStaticTitleHost(platform, env);
	const separator =
		state === "working"
			? staticHost
				? STATIC_TITLE_WORKING_SEPARATOR
				: frames[frame % frames.length]
			: state === "attention"
				? TITLE_ATTENTION_SEPARATOR
				: TITLE_IDLE_SEPARATOR;
	return label ? `${DEFAULT_TERMINAL_TITLE} ${separator} ${label}` : `${DEFAULT_TERMINAL_TITLE} ${separator}`;
}

/**
 * The tab title while a TSP terminal renders: the session name (`omp` before
 * there is one) and the branch's pull request. The terminal shows run state
 * itself, so there is no brand or state separator.
 */
export function buildNativeTerminalTitle(sessionName: string | undefined, pullRequest: number | undefined): string {
	const name = sessionName ?? NATIVE_TERMINAL_TITLE;
	return pullRequest === undefined ? name : `${name} · #${pullRequest}`;
}

/**
 * Put the `tui.titlePrefix` marker (e.g. a per-profile emoji) before a composed
 * title, space-separated: `🔵 π > label`. An empty prefix leaves the title as is.
 */
export function prefixTerminalTitle(prefix: string, title: string): string {
	return prefix ? `${prefix} ${title}` : title;
}

function emitTerminalTitle(): void {
	// The teardown latch lives at the sink (`writeTerminalTitle`), so every path
	// here is covered without a second check.
	// An extension override owns the terminal verbatim; the terminal sink
	// deduplicates repeated state updates.
	const native = untrack(nativeRendering) && !terminalTitleRuntime.handoff;
	const next =
		terminalTitleRuntime.extensionOverride ??
		prefixTerminalTitle(
			terminalTitleRuntime.prefix,
			native
				? buildNativeTerminalTitle(terminalTitleRuntime.sessionName, terminalTitleRuntime.pullRequest)
				: buildTerminalTitleWithState(
						terminalTitleRuntime.label,
						terminalTitleRuntime.state,
						terminalTitleRuntime.frame,
						titleShowsState(),
						process.platform,
						terminalTitleRuntime.style,
						$env as NodeJS.ProcessEnv,
						(process.platform === "win32" && terminalTitleRuntime.nativeTitleFailed) ||
							terminalTitleRuntime.intervalMs === SPINNER_INTERVAL_STATIC,
					),
		);
	// The composed working title is the only write that can fail into an
	// animated OSC frame: on native failure it re-pins static (`:`), while a
	// direct `setTerminalTitle` preserves its caller's title verbatim.
	const recomposeStaticOnFailure =
		!native &&
		terminalTitleRuntime.extensionOverride === undefined &&
		terminalTitleRuntime.state === "working" &&
		titleShowsState() &&
		terminalTitleRuntime.intervalMs !== SPINNER_INTERVAL_STATIC &&
		!isStaticTitleHost();
	writeTerminalTitle(next, recomposeStaticOnFailure);
}

function stopTerminalTitleSpinner(): void {
	clearInterval(terminalTitleRuntime.timer);
	terminalTitleRuntime.timer = undefined;
}

function startTerminalTitleSpinner(): void {
	if (
		untrack(nativeRendering) ||
		isStaticTitleHost() ||
		terminalTitleRuntime.disposed ||
		terminalTitleRuntime.timer ||
		terminalTitleRuntime.extensionOverride !== undefined ||
		terminalTitleRuntime.nativeTitleFailed ||
		terminalTitleRuntime.intervalMs === SPINNER_INTERVAL_STATIC ||
		!process.stdout.isTTY
	)
		return;

	terminalTitleRuntime.timer = setInterval(() => {
		terminalTitleRuntime.frame =
			(terminalTitleRuntime.frame + 1) % TERMINAL_TITLE_SPINNER_STYLES[terminalTitleRuntime.style].length;
		emitTerminalTitle();
	}, terminalTitleRuntime.intervalMs);
	// Never keep the event loop alive for a cosmetic animation.
	terminalTitleRuntime.timer.unref?.();
}

/**
 * Reflect the agent run state in the terminal title's separator: `working`
 * animates (static `:` under WSL and VS Code), `idle` shows `>` (your turn), and
 * `attention` shows `!` (agent blocked on you). Gated off by `tui.titleState`.
 */
export function setTerminalTitleState(state: TerminalTitleState): void {
	terminalTitleRuntime.state = state;
	if (state === "working" && titleShowsState()) startTerminalTitleSpinner();
	else stopTerminalTitleSpinner();
	emitTerminalTitle();
}

/**
 * The terminal is handed to another program (an external editor, a suspend)
 * or taken back. A Tern pane shows no surface meanwhile, so its tab gets the
 * title terminal rows use until the surface is back; in rows nothing changes.
 */
export function setTerminalTitleHandoff(on: boolean): void {
	if (terminalTitleRuntime.handoff === on) return;
	terminalTitleRuntime.handoff = on;
	emitTerminalTitle();
}

/** Enable/disable the run-state separator (driven by the `tui.titleState` setting). */
export function setTerminalTitleStateEnabled(enabled: boolean): void {
	terminalTitleRuntime.enabled = enabled;
	syncTitleSeparator();
}

/**
 * The terminal confirmed it shows the run state itself (an OSC 7501 receiver
 * holding omp's record), or stopped doing so. While it does, the title drops
 * the run-state separator and its spinner, as with `tui.titleState` off: the
 * state would show twice, and every spinner frame rewrites the tab's label.
 */
export function setTerminalTitleStateShownByTerminal(shown: boolean): void {
	if (terminalTitleRuntime.stateShownByTerminal === shown) return;
	terminalTitleRuntime.stateShownByTerminal = shown;
	syncTitleSeparator();
}

function syncTitleSeparator(): void {
	if (terminalTitleRuntime.state === "working" && titleShowsState()) startTerminalTitleSpinner();
	else stopTerminalTitleSpinner();
	emitTerminalTitle();
}

/**
 * Set the marker put before omp's composed title (driven by `tui.titlePrefix`).
 * Surrounding whitespace is dropped; an extension's `setTitle()` override stays
 * verbatim.
 */
export function setTerminalTitlePrefix(prefix: string): void {
	// Control characters (BEL, ESC) could end the OSC title early and inject sequences on the raw fallback path.
	const next = sanitizeTerminalTitlePart(prefix) ?? "";
	if (next === terminalTitleRuntime.prefix) return;
	terminalTitleRuntime.prefix = next;
	emitTerminalTitle();
}

/**
 * Select the working-state spinner glyph set (driven by `tui.titleSpinner`).
 * Unknown values fall back to `centered`; switching style resets the frame so a
 * shorter set never indexes out of range, and re-arms the live interval when
 * `working` so the tick cadence stays on the new frames.
 */
export function setTerminalTitleSpinnerStyle(style: string | undefined): void {
	const next: TerminalTitleSpinnerStyle =
		style === "braille" || style === "centered" || style === "pulse" || style === "dots" || style === "line"
			? style
			: "centered";
	if (next === terminalTitleRuntime.style) return;
	terminalTitleRuntime.style = next;
	terminalTitleRuntime.frame = 0;
	if (terminalTitleRuntime.state === "working" && titleShowsState()) {
		stopTerminalTitleSpinner();
		startTerminalTitleSpinner();
	}
	emitTerminalTitle();
}

/**
 * Set the working-state spinner period (driven by `tui.spinnerInterval` /
 * `--spinner-interval`, already validated by the setting layer). `0` pins
 * the working separator to a static `:` and schedules no interval. Re-arms a
 * live spinner so the new cadence applies immediately.
 */
export function setTerminalTitleSpinnerInterval(intervalMs: number): void {
	if (intervalMs === terminalTitleRuntime.intervalMs) return;
	terminalTitleRuntime.intervalMs = intervalMs;
	terminalTitleRuntime.frame = 0;
	if (terminalTitleRuntime.state === "working" && titleShowsState()) {
		stopTerminalTitleSpinner();
		startTerminalTitleSpinner();
	}
	emitTerminalTitle();
}

/**
 * Take ownership of the terminal title: the counterpart to
 * {@link disposeTerminalTitleState}, called once when the UI claims the terminal.
 * This is the ONLY release of the teardown latch. Routine updates — session
 * rename, cwd change, focus swap, collab host state — must not release it: they
 * can arrive from an async transition that resumes after teardown already handed
 * the tab back to the shell.
 */
export function initTerminalTitleState(): void {
	terminalTitleRuntime.disposed = false;
	terminalTitleRuntime.titleEpoch++;
	terminalTitleRuntime.pendingWindowsTitle = undefined;
	terminalTitleRuntime.flushingWindowsTitle = false;
	// The native-failure latch is claim-scoped like the spinner timer: a fresh
	// owner gets a re-probed native path, so a transient SetConsoleTitleW
	// failure in one session must not pin every later session static. The next
	// write re-latches only if the native path still fails. Reset the cached
	// binding too — tests swap the dlopen double per case via beforeEach, and a
	// stale failure-shaped binding would otherwise survive the reset.
	disposeWindowsConsoleTitleApi();
	terminalTitleRuntime.nativeTitleFailed = false;
	terminalTitleRuntime.nativeTitleRestored = false;
	// `??=` keeps the shell's title across a repeat claim, which would otherwise
	// read omp's own title back.
	try {
		terminalTitleRuntime.initialWindowsConsoleTitle ??= getWindowsConsoleTitleApi()?.get();
	} catch {
		// Unreadable: teardown falls back to the OSC clear in `popTerminalTitle()`.
	}
	// A fresh claim starts from the shell's title, not whatever the previous
	// session last emitted: the dedupe cache must not swallow the first write.
	// Releasing the latch alone would leave a stopped timer behind a `working`
	// state — a frozen spinner frame. Mirror the enable path and re-arm.
	if (terminalTitleRuntime.state === "working" && titleShowsState()) startTerminalTitleSpinner();
	// A TSP terminal takes the plain native title while it renders; the
	// classic `π > label` (and its spinner) comes back when it stops.
	terminalTitleRuntime.unwatchNative ??= createRoot(dispose => {
		let previous = untrack(nativeRendering);
		effect(() => {
			const native = nativeRendering();
			if (native === previous) return;
			previous = native;
			untrack(() => {
				if (native) stopTerminalTitleSpinner();
				else if (terminalTitleRuntime.state === "working" && titleShowsState()) startTerminalTitleSpinner();
				emitTerminalTitle();
			});
		});
		return dispose;
	});
}

/**
 * Stop the spinner timer and latch the runtime off; call on session/UI teardown.
 * The latch is the load-bearing half: `shutdown()` disposes and restores the shell
 * title BEFORE it unsubscribes the session, so a live `#handleAgentStart` in that
 * window would otherwise re-arm the spinner and write `π ⠋ …` into the parent
 * shell's tab. Released only by {@link initTerminalTitleState}.
 */
export function disposeTerminalTitleState(): void {
	// The session ends with the UI: Tern must not resume it in this pane.
	sessionSource = undefined;
	reportTernSession();
	terminalTitleRuntime.disposed = true;
	terminalTitleRuntime.titleEpoch++;
	const epoch = terminalTitleRuntime.titleEpoch;
	terminalTitleRuntime.pendingWindowsTitle = undefined;
	terminalTitleRuntime.flushingWindowsTitle = false;
	terminalTitleRuntime.unwatchNative?.();
	terminalTitleRuntime.unwatchNative = undefined;
	// `popTerminalTitle()` hands the terminal back to the shell, so the runtime no
	// longer knows what is on screen: the stale dedupe cache (`lastTerminalTitle`,
	// cleared below) must not swallow the first write after the latch releases.
	stopTerminalTitleSpinner();
	const initialTitle = terminalTitleRuntime.initialWindowsConsoleTitle;
	terminalTitleRuntime.initialWindowsConsoleTitle = undefined;
	if (initialTitle !== undefined) {
		let restored = false;
		const restore = (): void => {
			if (restored) return;
			restored = true;
			if (terminalTitleRuntime.titleEpoch !== epoch) return;
			terminalTitleRuntime.nativeTitleRestored = setWindowsConsoleTitle(initialTitle);
			disposeWindowsConsoleTitleApi();
		};
		if (!deferTerminalOutput(restore)) restore();
	} else {
		disposeWindowsConsoleTitleApi();
	}
	lastTerminalTitle = undefined;
}

/**
 * Save the current terminal title on terminals that support xterm window ops.
 */
export function pushTerminalTitle(): void {
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	writeTerminalSequence("\x1b[22;2t");
}

/**
 * Hand the terminal title back to the shell on teardown, after
 * {@link disposeTerminalTitleState}.
 *
 * Clears the title (OSC 0) before popping the one {@link pushTerminalTitle} saved
 * (CSI 23;2t): a terminal with a title stack (xterm, iTerm2, VTE, mintty) restores
 * the saved title over the clear, and one without a stack ignores the pop and
 * keeps the clear instead of omp's title. Writes nothing when teardown already
 * restored a Windows console title natively.
 */
export function popTerminalTitle(): void {
	if (!process.stdout.isTTY || isTerminalHeadless()) return;
	if (terminalTitleRuntime.nativeTitleRestored) {
		terminalTitleRuntime.nativeTitleRestored = false;
		return;
	}
	writeTerminalSequence("\x1b]0;\x07\x1b[23;2t");
}

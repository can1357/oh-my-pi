import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type {
	AssistantMessage,
	ImageContent,
	Message,
	TextContent,
	ToolResultMessage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { createMockModel, type MockResponseSource } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type BashExecutionMessage,
	type CustomMessage,
	convertToLlm,
	type FileMentionMessage,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	hasActiveContextImages,
	isRejectedImageProviderError,
	STRIPPED_IMAGE_PLACEHOLDER,
	stripActiveContextImagesInEntries,
} from "@oh-my-pi/pi-coding-agent/session/rejected-image-recovery";
import type { TranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type {
	CompactionEntry,
	CustomMessageEntry,
	SessionEntry,
	SessionMessageEntry,
} from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type RecoveryCompactionResult,
	TurnRecovery,
	type TurnRecoveryHost,
} from "@oh-my-pi/pi-coding-agent/session/turn-recovery";
import { TempDir } from "@oh-my-pi/pi-utils";

function requireBundled(provider: string, id: string): Model {
	const found = getBundledModel(provider, id);
	if (!found) throw new Error(`Expected bundled ${provider}/${id}`);
	return found;
}

const model = requireBundled("anthropic", "claude-sonnet-4-5");
const mini = requireBundled("openai", "gpt-4o-mini");
const SONNET = `${model.provider}/${model.id}`;
const MINI = `${mini.provider}/${mini.id}`;

const USAGE: Usage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
const IMAGE: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
const PLACEHOLDER_BLOCK: TextContent = { type: "text", text: STRIPPED_IMAGE_PLACEHOLDER };

let tempDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

function providerError(
	errorMessage: string,
	errorStatus?: number,
	overrides?: Partial<AssistantMessage>,
): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "error",
		errorMessage,
		errorStatus,
		timestamp: Date.now(),
		...overrides,
	};
}

function userMessage(content: (TextContent | ImageContent)[]): UserMessage {
	return {
		role: "user",
		content,
		timestamp: Date.now(),
	};
}

function toolResultMessage(content: (TextContent | ImageContent)[]): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content,
		isError: false,
		timestamp: Date.now(),
	};
}

function assistantTurn(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: { ...USAGE },
		stopReason: "stop",
		timestamp,
	};
}

let entrySequence = 0;
function nextEntryBase() {
	entrySequence++;
	return { id: `entry-${entrySequence}`, parentId: null, timestamp: new Date().toISOString() };
}

function messageEntry(message: AgentMessage): SessionMessageEntry {
	return { type: "message", ...nextEntryBase(), message };
}

function customEntry(
	content: (TextContent | ImageContent)[],
	overrides?: Partial<CustomMessageEntry>,
): CustomMessageEntry {
	return { type: "custom_message", ...nextEntryBase(), customType: "test", content, display: true, ...overrides };
}

function compactionEntry(firstKeptEntryId: string): CompactionEntry {
	return { type: "compaction", ...nextEntryBase(), summary: "summary", firstKeptEntryId, tokensBefore: 1_000 };
}

function resetBoundaryEntry(): SessionEntry {
	return { type: "reset_boundary", ...nextEntryBase() };
}

function contentOf(entry: SessionEntry): unknown {
	if (entry.type === "custom_message") return entry.content;
	if (entry.type !== "message") return undefined;
	return "content" in entry.message ? entry.message.content : undefined;
}

interface ScheduledContinue {
	source: string;
	shouldContinue?: () => boolean;
	onError?: (error: unknown) => void;
}

interface HostFixture {
	messages: AgentMessage[];
	continues: string[];
	scheduledContinues: ScheduledContinue[];
	events: AgentSessionEvent[];
	stripCalls: number;
	responsesResets: string[];
	host: TurnRecoveryHost;
}

function createHost(options: {
	currentModel?: Model;
	initialMessages?: AgentMessage[];
	retryEnabled?: boolean;
	maxRetries?: number;
	modelFallback?: boolean;
	fallbackChains?: Record<string, string[]>;
	contextFitsModel?: (candidate: Model) => boolean;
	abortInProgress?: () => boolean;
	isDisposed?: () => boolean;
	stripActiveContextImages?: (messages: AgentMessage[]) => Promise<{ removed: number }>;
}): HostFixture {
	const messages = [...(options.initialMessages ?? [])];
	const continues: string[] = [];
	const scheduledContinues: ScheduledContinue[] = [];
	const events: HostFixture["events"] = [];
	const responsesResets: string[] = [];
	const fixture = {
		messages,
		continues,
		scheduledContinues,
		events,
		stripCalls: 0,
		responsesResets,
	} as HostFixture;
	const settings = Settings.isolated({
		"retry.enabled": options.retryEnabled ?? true,
		"retry.baseDelayMs": 1,
		"retry.maxRetries": options.maxRetries ?? 3,
		"retry.maxDelayMs": 1_000,
		"retry.modelFallback": options.modelFallback ?? false,
		...(options.fallbackChains ? { "retry.fallbackChains": options.fallbackChains } : {}),
	});
	const activeModel = options.currentModel ?? model;
	const host: TurnRecoveryHost = {
		agent: {
			state: { messages },
			appendMessage: (message: AgentMessage) => messages.push(message),
			replaceMessages: (next: AgentMessage[]) => {
				messages.splice(0, messages.length, ...next);
			},
		} as never,
		sessionManager: {
			getSessionId: () => "test-session",
			getBranchView: () => [],
			getLastModelChangeRole: () => undefined,
		} as never,
		settings,
		modelRegistry,
		configWarnings: [],
		model: () => activeModel,
		contextFitsModel: candidate => options.contextFitsModel?.(candidate) ?? true,
		textOutputCommitted: () => true,
		thinkingLevel: () => undefined,
		configuredThinkingLevel: () => undefined,
		setThinkingLevel: () => {},
		thinkingLevelCeiling: () => undefined,
		isDisposed: () => options.isDisposed?.() ?? false,
		isStreaming: () => false,
		isCompacting: () => false,
		abortInProgress: () => options.abortInProgress?.() ?? false,
		streamingEditAbortTriggered: () => false,
		promptGeneration: () => 0,
		promptSequence: () => 0,
		sessionId: () => "test-session",
		emitSessionEvent: async event => {
			events.push(event);
		},
		scheduleAgentContinue: continueOptions => {
			continues.push(continueOptions.source);
			scheduledContinues.push({
				source: continueOptions.source,
				shouldContinue: continueOptions.shouldContinue,
				onError: continueOptions.onError,
			});
		},
		waitForSessionMessagePersistence: async () => {},
		appendSessionMessage: () => {},
		persistedAssistantEntryId: () => undefined,
		sessionMessageAlreadyPersisted: () => false,
		setModelWithProviderSessionReset: async () => {},
		resolveActiveEditMode: () => "hashline",
		syncAfterModelChange: async () => {},
		resetCurrentResponsesProviderSession: reason => {
			responsesResets.push(reason);
		},
		maybeAutoRedeemReset: async () => ({ restored: false }),
		runAutoCompaction: async () => ({ continuationScheduled: false }) as RecoveryCompactionResult,
		shakeForRequestBodyReadTimeout: async () => false,
		withBashBranchTransition: <T>(operation: () => T): T => operation(),
		stripActiveContextImages: options.stripActiveContextImages
			? async () => {
					fixture.stripCalls++;
					return options.stripActiveContextImages!(messages);
				}
			: undefined,
	};
	fixture.host = host;
	return fixture;
}

function imageRejection(status = 400, overrides?: Partial<AssistantMessage>): AssistantMessage {
	return providerError(
		`${status} invalid_request_error: messages.0.content.1.image.source.base64.data: Could not process image`,
		status,
		overrides,
	);
}

beforeAll(async () => {
	tempDir = TempDir.createSync("@pi-turn-recovery-rejected-image-");
	authStorage = await AuthStorage.create(tempDir.join("testauth.db"));
	authStorage.keys.setRuntime("anthropic", "test-key");
	modelRegistry = new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() });
});

afterAll(() => {
	authStorage.close();
	tempDir.removeSync();
});

describe("rejected-image classifiers", () => {
	it.each([
		["invalid image", providerError("400 Bad Request: invalid image data", 400)],
		["could not process image", providerError("400 invalid_request_error: Could not process image", 400)],
		[
			"unsupported image format",
			providerError("400 invalid_request_error: unsupported image format: image/heic", 400),
		],
		["unsupported image MIME type", providerError("400 Bad Request: Unsupported MIME type: image/heic", 400)],
		[
			"image dimensions",
			providerError(
				"400 invalid_request_error: At least one of the image dimensions exceed max allowed size: 8000 pixels",
				400,
			),
		],
		["invalid base64 image", providerError("422 invalid_request_error: invalid base64 image", 422)],
		[
			"image_url rejected",
			providerError("400 invalid_request_error: messages.0.content.1.image_url was rejected", 400),
		],
		[
			"input_image rejected",
			providerError("422 invalid_request_error: input_image is not supported by this model", 422),
		],
		[
			"responses input image path",
			providerError("400 invalid_request_error: input.0.content.1.input_image: invalid payload", 400),
		],
		[
			"vision capability unsupported",
			providerError("400 Bad Request: This model does not support vision inputs", 400),
		],
		[
			"image input unsupported for this model",
			providerError("400 Bad Request: Image input for this model is not supported", 400),
		],
		[
			"image input unsupported for named model",
			providerError("400 Bad Request: Image input for model gpt-4 is not supported", 400),
		],
		[
			"too many images",
			providerError("400 invalid_request_error: Request contains too many images (105 > 100)", 400),
		],
		[
			"maximum number of images",
			providerError("400 Bad Request: You have exceeded the maximum number of images allowed per request (50)", 400),
		],
		[
			"at most N images",
			providerError("400 invalid_request_error: At most 100 images may be provided in a single request", 400),
		],
		["image count limit", providerError("400 Bad Request: Image count limit exceeded (max 50)", 400)],
		["only N image allowed", providerError("422 Unprocessable Entity: Only 1 image is allowed per request", 422)],
		["status-less invalid image", providerError("invalid image data")],
		["status-less image input error", providerError("image input error: could not process image")],
	])("accepts %s", (_label, message) => {
		expect(isRejectedImageProviderError(message)).toBe(true);
	});

	it.each([
		[
			"effort validation",
			providerError("400 invalid_request_error: reasoning_effort is not supported for this model", 400),
		],
		["thinking signature", providerError("400 invalid_request_error: Invalid `signature` in `thinking` block", 400)],
		["rate limit", providerError("429 Too Many Requests: could not process image", 429)],
		["server error", providerError("500 Internal Server Error: could not process image", 500)],
		[
			"context overflow",
			providerError("400 invalid_request_error: prompt is too long: 213500 tokens > 200000 maximum", 400),
		],
		[
			"tool schema",
			providerError("400 invalid_request_error: tools.0.custom.input_schema: invalid image property in schema", 400),
		],
		["bare 429 code", providerError("upstream code 429: could not process image")],
		["bare 503 code", providerError("upstream code 503: could not process image")],
		[
			"text content mentioning image",
			providerError("400 invalid_request_error: messages.0.content.0.text: invalid value 'image'", 400),
		],
		["invalid model containing vision", providerError("400 Bad Request: Invalid model: llava-vision", 400)],
		[
			"model containing vision not found",
			providerError("400 Bad Request: model 'gpt-4-vision-preview' not found", 400),
		],
		[
			"model containing vision does not exist",
			providerError("400 Bad Request: The model 'claude-vision' does not exist", 400),
		],
		["model named vision unsupported", providerError("400 Bad Request: model vision is not supported", 400)],
		[
			"model containing image unsupported",
			providerError("400 Bad Request: model 'gpt-image-1' is not supported", 400),
		],
		["non-image MIME application/pdf", providerError("400 Bad Request: Unsupported MIME type: application/pdf", 400)],
		[
			"non-image MIME audio/mpeg",
			providerError("400 invalid_request_error: unsupported media_type: audio/mpeg", 400),
		],
		[
			"non-image MIME listing allowed image types",
			providerError("400 Bad Request: Unsupported MIME type: application/pdf (only image/png supported)", 400),
		],
	])("rejects %s", (_label, message) => {
		expect(isRejectedImageProviderError(message)).toBe(false);
	});

	it("keeps image-dimension 400s recoverable despite generic overflow classification", () => {
		const message = providerError("400 Bad Request: image exceeds the limit of 8000 pixels", 400);
		const id = AIError.classifyMessage(message);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		expect(isRejectedImageProviderError(message)).toBe(true);

		const fixture = createHost({
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async () => ({ removed: 0 }),
		});
		fixture.messages.push(message);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });
		expect(recovery.canRecoverRejectedContext(message)).toBe(true);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("detects active images only on non-assistant messages", () => {
		const assistant = providerError("400 bad request", 400);
		expect(hasActiveContextImages([assistant])).toBe(false);
		expect(hasActiveContextImages([userMessage([{ type: "text", text: "look" }, IMAGE])])).toBe(true);
		expect(hasActiveContextImages([toolResultMessage([IMAGE])])).toBe(true);

		const custom: CustomMessage = {
			role: "custom",
			customType: "test",
			content: [IMAGE],
			display: true,
			timestamp: Date.now(),
		};
		expect(hasActiveContextImages([custom])).toBe(true);

		const bash: BashExecutionMessage = {
			role: "bashExecution",
			command: "imgcat shot.png",
			output: "",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			images: [IMAGE],
			timestamp: Date.now(),
		};
		expect(hasActiveContextImages([bash])).toBe(true);
		expect(hasActiveContextImages([{ ...bash, excludeFromContext: true }])).toBe(false);

		const mention: FileMentionMessage = {
			role: "fileMention",
			files: [{ path: "shot.png", content: "", image: IMAGE }],
			timestamp: Date.now(),
		};
		expect(hasActiveContextImages([mention])).toBe(true);
	});
});

describe("stripActiveContextImagesInEntries", () => {
	it("strips only the window the provider receives after a reset or readable compaction", () => {
		const preReset = messageEntry(userMessage([IMAGE]));
		const postReset = messageEntry(userMessage([IMAGE]));
		expect(stripActiveContextImagesInEntries([preReset, resetBoundaryEntry(), postReset], model).removed).toBe(1);
		expect(contentOf(preReset)).toEqual([IMAGE]);
		expect(contentOf(postReset)).toEqual([PLACEHOLDER_BLOCK]);

		const summarized = messageEntry(userMessage([IMAGE]));
		const retained = messageEntry(userMessage([{ type: "text", text: "kept" }, IMAGE]));
		const afterCompaction = messageEntry(toolResultMessage([IMAGE]));
		const compacted: SessionEntry[] = [summarized, retained, compactionEntry(retained.id), afterCompaction];
		expect(stripActiveContextImagesInEntries(compacted, model).removed).toBe(2);
		expect(contentOf(summarized)).toEqual([IMAGE]);
		expect(contentOf(retained)).toEqual([{ type: "text", text: "kept" }, PLACEHOLDER_BLOCK]);
		expect(contentOf(afterCompaction)).toEqual([PLACEHOLDER_BLOCK]);

		// A reset after the compaction hides the compaction and its retained tail too.
		const oldTail = messageEntry(userMessage([IMAGE]));
		const fresh = messageEntry(userMessage([IMAGE]));
		const resetAfterCompaction: SessionEntry[] = [oldTail, compactionEntry(oldTail.id), resetBoundaryEntry(), fresh];
		expect(stripActiveContextImagesInEntries(resetAfterCompaction, model).removed).toBe(1);
		expect(contentOf(oldTail)).toEqual([IMAGE]);
		expect(contentOf(fresh)).toEqual([PLACEHOLDER_BLOCK]);
	});

	it("replaces images in every sent entry kind and leaves rows kept out of context alone", () => {
		const bash: BashExecutionMessage = {
			role: "bashExecution",
			command: "imgcat shot.png",
			output: "shown",
			exitCode: 0,
			cancelled: false,
			truncated: false,
			images: [IMAGE],
			timestamp: Date.now(),
		};
		const excludedBash: BashExecutionMessage = { ...bash, images: [IMAGE], excludeFromContext: true };
		const mention: FileMentionMessage = {
			role: "fileMention",
			files: [{ path: "shot.png", content: "", image: IMAGE }],
			timestamp: Date.now(),
		};
		const user = messageEntry(userMessage([{ type: "text", text: "look" }, IMAGE]));
		const toolResult = messageEntry(toolResultMessage([{ type: "text", text: "read" }, IMAGE]));
		const custom = customEntry([{ type: "text", text: "note" }, IMAGE]);
		const excludedCustom = customEntry([IMAGE], { excludeFromContext: true });
		const entries: SessionEntry[] = [
			user,
			toolResult,
			messageEntry(bash),
			messageEntry(excludedBash),
			messageEntry(mention),
			custom,
			excludedCustom,
		];

		expect(stripActiveContextImagesInEntries(entries, model).removed).toBe(5);
		expect(contentOf(user)).toEqual([{ type: "text", text: "look" }, PLACEHOLDER_BLOCK]);
		expect(contentOf(toolResult)).toEqual([{ type: "text", text: "read" }, PLACEHOLDER_BLOCK]);
		expect(contentOf(custom)).toEqual([{ type: "text", text: "note" }, PLACEHOLDER_BLOCK]);
		expect(bash.images).toBeUndefined();
		expect(bash.output).toBe("shown");
		expect(mention.files[0]).toEqual({ path: "shot.png", content: STRIPPED_IMAGE_PLACEHOLDER, image: undefined });
		expect(excludedBash.images).toEqual([IMAGE]);
		expect(contentOf(excludedCustom)).toEqual([IMAGE]);

		// Nothing the provider receives carries an image any more, so a second pass is a no-op.
		expect(stripActiveContextImagesInEntries(entries, model).removed).toBe(0);
	});

	it("keeps native Responses computer screenshots and strips them where the content image is sent", () => {
		const computerResult = (): SessionMessageEntry =>
			messageEntry({
				...toolResultMessage([{ type: "text", text: "clicked" }, IMAGE]),
				toolName: "computer",
				providerMetadata: {
					type: "computer",
					screenshot: { type: "computer_screenshot", image_url: `data:image/png;base64,${IMAGE.data}` },
					acknowledgedSafetyChecks: [],
				},
			});
		const responsesModel: Model = { ...mini, api: "openai-responses" };

		const onResponses = computerResult();
		expect(stripActiveContextImagesInEntries([onResponses], responsesModel).removed).toBe(0);
		expect(contentOf(onResponses)).toEqual([{ type: "text", text: "clicked" }, IMAGE]);

		const onAnthropic = computerResult();
		expect(stripActiveContextImagesInEntries([onAnthropic], model).removed).toBe(1);
		expect(contentOf(onAnthropic)).toEqual([{ type: "text", text: "clicked" }, PLACEHOLDER_BLOCK]);
	});

	it("marks a history rewrite on the nearest user turn before downstream signed thinking", () => {
		const prompt = userMessage([{ type: "text", text: "inspect the page" }]);
		const signedCall = assistantTurn(
			[
				{ type: "thinking", thinking: "take a screenshot", thinkingSignature: "sig-1" },
				{ type: "toolCall", id: "call-1", name: "read", arguments: {} },
			],
			1_000,
		);
		const screenshot = toolResultMessage([IMAGE]);
		const signedAnswer = assistantTurn(
			[
				{ type: "thinking", thinking: "looks fine", thinkingSignature: "sig-2" },
				{ type: "text", text: "done" },
			],
			2_000,
		);
		const assistantSnapshot = structuredClone([signedCall, signedAnswer]);
		const entries = [prompt, signedCall, screenshot, signedAnswer].map(messageEntry);

		const before = Date.now();
		expect(stripActiveContextImagesInEntries(entries, model).removed).toBe(1);
		expect(prompt.historyRewriteAt).toBeGreaterThanOrEqual(before);
		expect([signedCall, signedAnswer]).toEqual(assistantSnapshot);
		expect("historyRewriteAt" in screenshot).toBe(false);

		// The edited user turn carries the marker itself when it is the nearest one.
		const imagePrompt = userMessage([{ type: "text", text: "look" }, IMAGE]);
		const redacted = assistantTurn([{ type: "redactedThinking", data: "opaque" }], 3_000);
		stripActiveContextImagesInEntries([imagePrompt, redacted].map(messageEntry), model);
		expect(imagePrompt.historyRewriteAt).toBeGreaterThanOrEqual(3_000);
	});

	it("leaves history rewrite markers off when no signed thinking follows the edit", () => {
		const unsignedPrompt = userMessage([{ type: "text", text: "look" }, IMAGE]);
		const unsigned = assistantTurn([{ type: "thinking", thinking: "plain" }], 1_000);
		stripActiveContextImagesInEntries([unsignedPrompt, unsigned].map(messageEntry), model);
		expect(unsignedPrompt.historyRewriteAt).toBeUndefined();

		// Signed thinking before the edit is bound to an unchanged prefix.
		const earlierPrompt = userMessage([{ type: "text", text: "first" }]);
		const signed = assistantTurn([{ type: "thinking", thinking: "plan", thinkingSignature: "sig" }], 1_000);
		const laterPrompt = userMessage([{ type: "text", text: "now this" }, IMAGE]);
		stripActiveContextImagesInEntries([earlierPrompt, signed, laterPrompt].map(messageEntry), model);
		expect(earlierPrompt.historyRewriteAt).toBeUndefined();
		expect(laterPrompt.historyRewriteAt).toBeUndefined();
	});

	it("reports freed tokens per edited branch index through measure", () => {
		const measure = (entry: TranscriptEntry): number => {
			const content = contentOf(entry);
			return Array.isArray(content) ? content.filter(block => block.type === "image").length * 100 : 0;
		};
		const entries = [
			messageEntry(userMessage([{ type: "text", text: "text only" }])),
			messageEntry(userMessage([IMAGE, IMAGE])),
			customEntry([IMAGE]),
		];
		const { removed, tokensFreedByIndex } = stripActiveContextImagesInEntries(entries, model, { measure });
		expect(removed).toBe(3);
		expect([...tokensFreedByIndex]).toEqual([
			[1, 200],
			[2, 100],
		]);
	});
});

describe("TurnRecovery rejected-context repair", () => {
	it("strips active-context images once and retries immediately without a fallback walk", async () => {
		const fixture = createHost({
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async messages => {
				const index = messages.findIndex(
					message =>
						message.role === "user" &&
						Array.isArray(message.content) &&
						message.content.some(block => block.type === "image"),
				);
				if (index < 0) return { removed: 0 };
				messages.splice(index, 1, userMessage([{ type: "text", text: "look" }]));
				return { removed: 1 };
			},
		});
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });
		const failed = imageRejection();
		fixture.messages.push(failed);

		expect(recovery.canRecoverRejectedContext(failed)).toBe(true);
		expect(recovery.isRetryableError(failed)).toBe(true);
		expect(await recovery.handleRetryableError(failed)).toBe(true);
		expect(fixture.stripCalls).toBe(1);
		expect(fixture.continues).toEqual(["automatic-retry"]);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);
		expect(recovery.attempt).toBe(0);
		expect(fixture.events).toContainEqual(
			expect.objectContaining({ type: "auto_retry_start", delayMs: 0, errorMessage: failed.errorMessage }),
		);
		expect(fixture.events.some(event => event.type === "notice" && event.level === "warning")).toBe(true);

		const second = imageRejection();
		fixture.messages.push(second);
		expect(recovery.canRecoverRejectedContext(second)).toBe(false);
		expect(recovery.isRetryableError(second)).toBe(false);
		expect(await recovery.handleRetryableError(second)).toBe(false);
		expect(fixture.stripCalls).toBe(1);
		expect(fixture.continues).toHaveLength(1);
	});

	it("preserves ordinary OpenAI Responses stale-item 400 retry", async () => {
		const responsesModel: Model = { ...mini, api: "openai-responses" };
		const staleItemError = providerError(
			"HTTP 400: Item with id 'rs_0123456789' not found. Items are not persisted when `store` is set to false.",
			400,
			{ api: "openai-responses", provider: responsesModel.provider, model: responsesModel.id },
		);
		const fixture = createHost({
			currentModel: responsesModel,
			stripActiveContextImages: async () => ({ removed: 0 }),
		});
		fixture.messages.push(staleItemError);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(recovery.canRecoverRejectedContext(staleItemError)).toBe(false);
		expect(recovery.isRetryableError(staleItemError)).toBe(true);
		expect(await recovery.handleRetryableError(staleItemError)).toBe(true);
		expect(fixture.stripCalls).toBe(0);
		expect(fixture.responsesResets).toEqual(["stale replay error"]);
		expect(fixture.continues).toEqual(["automatic-retry"]);
	});

	it("never replays an unchanged request when context repair fails and fallback consult cannot switch", async () => {
		const fixture = createHost({
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			modelFallback: true,
			fallbackChains: { [SONNET]: [MINI] },
			// Candidate exists in the chain so isHardErrorFallbackEligible is true,
			// but context-fit vetoes switching to it.
			contextFitsModel: candidate => candidate.id !== mini.id,
			// Removing 0 images leaves active images in context so isRetryableError()
			// would still return true if the fallback consult re-evaluated it.
			stripActiveContextImages: async () => ({ removed: 0 }),
		});
		const failed = imageRejection();
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(recovery.isHardErrorFallbackEligible(failed)).toBe(true);
		expect(await recovery.handleRetryableError(failed)).toBe(false);
		expect(fixture.stripCalls).toBe(1);
		expect(fixture.continues).toHaveLength(0);

		// Also when entered directly with hardErrorFallback or fireworksFastFallback.
		expect(await recovery.handleRetryableError(failed, { hardErrorFallback: true })).toBe(false);
		expect(await recovery.handleRetryableError(failed, { fireworksFastFallback: true })).toBe(false);
		expect(fixture.continues).toHaveLength(0);
	});

	it("does not overwrite errorMessage as retry-budget-exhausted on a failed switch-only fallback with maxRetries: 0", async () => {
		const fixture = createHost({
			maxRetries: 0,
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			modelFallback: true,
			fallbackChains: { [SONNET]: [MINI] },
			contextFitsModel: candidate => candidate.id !== mini.id,
			stripActiveContextImages: async () => ({ removed: 0 }),
		});
		const failed = imageRejection();
		const originalMessage = failed.errorMessage;
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(failed)).toBe(false);
		expect(fixture.continues).toHaveLength(0);
		expect(failed.errorMessage).toBe(originalMessage);
		expect(fixture.events.some(event => event.type === "auto_retry_end")).toBe(false);
	});

	it("gives context repair its own once-per-prompt allowance even with maxRetries: 0", async () => {
		const fixture = createHost({
			maxRetries: 0,
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async messages => {
				messages.splice(0, 1, userMessage([{ type: "text", text: "look" }]));
				return { removed: 1 };
			},
		});
		const failed = imageRejection();
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(failed)).toBe(true);
		expect(recovery.attempt).toBe(0);
		expect(fixture.continues).toEqual(["automatic-retry"]);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);

		// Settling a healthy turn closes the context-repair retry saga cleanly.
		await recovery.onAssistantSettledSuccessfully({
			...providerError("", undefined),
			stopReason: "stop",
			errorMessage: undefined,
			content: [{ type: "text", text: "Recovered answer" }],
		});
		expect(fixture.events).toContainEqual(
			expect.objectContaining({ type: "auto_retry_end", success: true, attempt: 1 }),
		);
		expect(recovery.isRetrying).toBe(false);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(false);
	});

	it("still repairs context after transient retries exhausted retry.maxRetries", async () => {
		const fixture = createHost({
			maxRetries: 1,
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async messages => {
				messages.splice(0, 1, userMessage([{ type: "text", text: "look" }]));
				return { removed: 1 };
			},
		});
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		// Spend the sole normal retry attempt on a transient 503.
		const transient = providerError("503 Service Unavailable", 503);
		fixture.messages.push(transient);
		expect(await recovery.handleRetryableError(transient)).toBe(true);
		expect(recovery.attempt).toBe(1);

		// A subsequent rejected-image 400 still gets its own repair continuation.
		const rejected = imageRejection();
		fixture.messages.push(rejected);
		expect(await recovery.handleRetryableError(rejected)).toBe(true);
		expect(fixture.stripCalls).toBe(1);
		expect(recovery.attempt).toBe(1);
		expect(fixture.continues).toEqual(["automatic-retry", "automatic-retry"]);
		expect(fixture.scheduledContinues[1]?.shouldContinue?.()).toBe(true);
	});

	it("clears switch-only flags when context repair succeeds so the repaired turn runs on the current model", async () => {
		for (const options of [{ hardErrorFallback: true }, { fireworksFastFallback: true }]) {
			const fixture = createHost({
				initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
				stripActiveContextImages: async messages => {
					messages.splice(0, 1, userMessage([{ type: "text", text: "look" }]));
					return { removed: 1 };
				},
			});
			const failed = imageRejection();
			fixture.messages.push(failed);
			const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

			expect(await recovery.handleRetryableError(failed, options)).toBe(true);
			expect(fixture.stripCalls).toBe(1);
			expect(fixture.continues).toEqual(["automatic-retry"]);
			expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);
		}
	});

	it("cancels a pending context-repair continuation cleanly on abortRetry and local continue errors", async () => {
		const fixture = createHost({
			maxRetries: 0,
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async messages => {
				messages.splice(0, 1, userMessage([{ type: "text", text: "look" }]));
				return { removed: 1 };
			},
		});
		const failed = imageRejection();
		fixture.messages.push(failed);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(failed)).toBe(true);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);

		// Local continue failure closes the saga cleanly with localError preserved.
		const pendingRetry = recovery.retryPromise;
		expect(pendingRetry).toBeDefined();
		fixture.scheduledContinues[0]?.onError?.(new Error("agent busy"));
		await pendingRetry;
		expect(fixture.events).toContainEqual(
			expect.objectContaining({
				type: "auto_retry_end",
				success: false,
				finalError: expect.stringContaining("Retry continuation failed locally: agent busy"),
			}),
		);
		expect(recovery.isRetrying).toBe(false);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(false);

		// abortRetry() cancels a pending context-repair continuation immediately.
		const abortFixture = createHost({
			maxRetries: 0,
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async messages => {
				messages.splice(0, 1, userMessage([{ type: "text", text: "look" }]));
				return { removed: 1 };
			},
		});
		const abortError = imageRejection();
		abortFixture.messages.push(abortError);
		const abortRecovery = new TurnRecovery(abortFixture.host, { deferFallbackChainValidation: true });
		expect(await abortRecovery.handleRetryableError(abortError)).toBe(true);
		expect(abortFixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);
		abortRecovery.abortRetry();
		expect(abortRecovery.isRetrying).toBe(false);
		expect(abortFixture.scheduledContinues[0]?.shouldContinue?.()).toBe(false);
	});

	it("emits auto_retry_end when resolveRetry runs before onErrorSettledWithoutRetry after a context-repair retry", async () => {
		const fixture = createHost({
			maxRetries: 0,
			initialMessages: [userMessage([{ type: "text", text: "look" }, IMAGE])],
			stripActiveContextImages: async messages => {
				messages.splice(0, 1, userMessage([{ type: "text", text: "look" }]));
				return { removed: 1 };
			},
		});
		const first = imageRejection();
		fixture.messages.push(first);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(await recovery.handleRetryableError(first)).toBe(true);
		expect(recovery.attempt).toBe(0);

		const terminal = providerError("400 invalid_request_error: bad request after repair", 400);
		fixture.messages.push(terminal);
		// AgentSession resolves the retry promise before settling the terminal error.
		recovery.resolveRetry();
		await recovery.onErrorSettledWithoutRetry(terminal, { continuationScheduled: false });

		const endEvents = fixture.events.filter(event => event.type === "auto_retry_end");
		expect(endEvents).toEqual([
			expect.objectContaining({
				type: "auto_retry_end",
				success: false,
				attempt: 1,
				finalError: terminal.errorMessage,
			}),
		]);

		// State is cleared after terminal settlement so a duplicate call does not re-emit.
		await recovery.onErrorSettledWithoutRetry(terminal, { continuationScheduled: false });
		expect(fixture.events.filter(event => event.type === "auto_retry_end")).toHaveLength(1);
	});

	it("canRecoverRejectedContext respects retry.enabled, replay-safety, and session lifecycle guards", () => {
		const activeImages = [userMessage([{ type: "text", text: "look" }, IMAGE])];

		const disabledFixture = createHost({
			retryEnabled: false,
			initialMessages: activeImages,
			stripActiveContextImages: async () => ({ removed: 1 }),
		});
		const disabledRecovery = new TurnRecovery(disabledFixture.host, { deferFallbackChainValidation: true });
		expect(disabledRecovery.canRecoverRejectedContext(imageRejection())).toBe(false);

		const fixture = createHost({
			initialMessages: activeImages,
			stripActiveContextImages: async () => ({ removed: 1 }),
		});
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		// Committed visible text makes replay unsafe.
		expect(
			recovery.canRecoverRejectedContext(
				imageRejection(400, { content: [{ type: "text", text: "Already rendered partial output" }] }),
			),
		).toBe(false);
		// Thinking-only output stays replay-safe.
		expect(
			recovery.canRecoverRejectedContext(
				imageRejection(400, { content: [{ type: "thinking", thinking: "internal reasoning" }] }),
			),
		).toBe(true);

		const abortingFixture = createHost({
			initialMessages: activeImages,
			abortInProgress: () => true,
			stripActiveContextImages: async () => ({ removed: 1 }),
		});
		expect(
			new TurnRecovery(abortingFixture.host, { deferFallbackChainValidation: true }).canRecoverRejectedContext(
				imageRejection(),
			),
		).toBe(false);
	});
});

describe("AgentSession rejected-image recovery", () => {
	const cleanups: Array<() => void> = [];
	afterEach(() => {
		while (cleanups.length > 0) cleanups.pop()?.();
	});

	async function createSession(responses: MockResponseSource) {
		const sessionDir = TempDir.createSync("@pi-rejected-image-session-");
		const sessionAuth = await AuthStorage.create(":memory:");
		sessionAuth.keys.setRuntime("mock", "test-key");
		cleanups.push(() => {
			sessionAuth.close();
			sessionDir.removeSync();
		});
		const mock = createMockModel({ responses });
		mock.input.push("image");
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": true,
			"retry.baseDelayMs": 1,
			"retry.maxDelayMs": 10,
			"todo.enabled": false,
			"todo.eager": "default",
			"todo.reminders": false,
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: [], messages: [] },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(sessionDir.path()),
			settings,
			modelRegistry: new ModelRegistry(sessionAuth, sessionDir.join("models.yml")),
			toolRegistry: new Map(),
		});
		cleanups.push(() => {
			void session.dispose();
		});
		return { session, mock };
	}

	function requestCarriesImage(messages: readonly Message[]): boolean {
		return messages.some(
			message => Array.isArray(message.content) && message.content.some(block => block.type === "image"),
		);
	}

	function messageText(message: AgentMessage): string {
		if (!("content" in message)) return "";
		if (typeof message.content === "string") return message.content;
		const parts: string[] = [];
		for (const block of message.content) {
			if (block.type === "text") parts.push(block.text);
		}
		return parts.join("\n");
	}

	it("auto-strips rejected user images on HTTP 400 vision error and retries cleanly", async () => {
		const { session, mock } = await createSession([
			{
				content: [],
				stopReason: "error",
				errorMessage: "HTTP 400 invalid_request_error: could not process image: corrupt PNG data",
			},
			{ content: ["CONTINUED_WITHOUT_IMAGE"], stopReason: "stop" },
		]);

		await session.prompt("look at this image", {
			images: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
		});
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(requestCarriesImage(mock.calls[1]!.context.messages)).toBe(false);
		const lastAssistant = session.messages.findLast(message => message.role === "assistant");
		expect(lastAssistant ? messageText(lastAssistant) : "").toContain("CONTINUED_WITHOUT_IMAGE");

		const persistedPrompt = session.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		expect(persistedPrompt && contentOf(persistedPrompt)).toContainEqual(PLACEHOLDER_BLOCK);
	});

	it("does not loop back to the rejected image when the repaired retry fails with an unrelated 400", async () => {
		const { session, mock } = await createSession([
			{
				content: [],
				stopReason: "error",
				errorMessage: "HTTP 400 invalid_request_error: could not process image: corrupt PNG data",
			},
			{
				content: [],
				stopReason: "error",
				errorMessage: "HTTP 400 invalid_request_error: unrelated bad request",
			},
		]);

		await session.prompt("bad image", {
			images: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }],
		});
		await session.waitForIdle();

		// Call 1 failed with an image error -> image stripped -> call 2 failed with an unrelated 400.
		// The strip must stick: no third call carrying the rejected image again.
		expect(mock.calls).toHaveLength(2);
		expect(requestCarriesImage(mock.calls[1]!.context.messages)).toBe(false);
	});
});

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
	convertToLlm,
	type FileMentionMessage,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import {
	hasStrippableActiveContextImages,
	planRejectedImageRepair,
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
	projectShakeBranch,
	SHAKE_DELTA_TYPE,
	STRIPPED_IMAGE_PLACEHOLDER,
} from "@oh-my-pi/pi-coding-agent/session/shake-delta";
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

function computerResultMessage(): ToolResultMessage {
	return {
		...toolResultMessage([{ type: "text", text: "clicked" }, IMAGE]),
		toolName: "computer",
		providerMetadata: {
			type: "computer",
			screenshot: { type: "computer_screenshot", image_url: `data:image/png;base64,${IMAGE.data}` },
			acknowledgedSafetyChecks: [],
		},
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
	onSkip?: () => void;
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
				onSkip: continueOptions.onSkip,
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
		rejectedImageRecovery: options.stripActiveContextImages
			? {
					hasStrippableImages: () => hasStrippableActiveContextImages(messages.map(messageEntry), activeModel),
					strip: async () => {
						fixture.stripCalls++;
						return options.stripActiveContextImages!(messages);
					},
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

function projectRepairedHistory(entries: SessionEntry[], model: Model) {
	const repair = planRejectedImageRepair(entries, model);
	if (!repair) return { entries, removed: 0 };
	return {
		entries: projectShakeBranch([
			...entries,
			{ ...nextEntryBase(), type: "custom", customType: SHAKE_DELTA_TYPE, data: repair.delta },
		]),
		removed: repair.removed,
	};
}

function rewriteTimeOf(entry: SessionEntry | undefined): number | undefined {
	if (entry?.type !== "message" || entry.message.role !== "user") throw new Error("Expected a user message");
	return entry.message.historyRewriteAt;
}

describe("rejected-image history projection", () => {
	it("strips only the window the provider receives after a reset or readable compaction", () => {
		const preReset = messageEntry(userMessage([IMAGE]));
		const postReset = messageEntry(userMessage([IMAGE]));
		const reset = projectRepairedHistory([preReset, resetBoundaryEntry(), postReset], model);
		expect(reset.removed).toBe(1);
		expect(contentOf(reset.entries[0]!)).toEqual([IMAGE]);
		expect(contentOf(reset.entries[2]!)).toEqual([PLACEHOLDER_BLOCK]);

		const summarized = messageEntry(userMessage([IMAGE]));
		const retained = messageEntry(userMessage([{ type: "text", text: "kept" }, IMAGE]));
		const afterCompaction = messageEntry(toolResultMessage([IMAGE]));
		const compacted: SessionEntry[] = [summarized, retained, compactionEntry(retained.id), afterCompaction];
		const keptTail = projectRepairedHistory(compacted, model);
		expect(keptTail.removed).toBe(2);
		expect(contentOf(keptTail.entries[0]!)).toEqual([IMAGE]);
		expect(contentOf(keptTail.entries[1]!)).toEqual([{ type: "text", text: "kept" }, PLACEHOLDER_BLOCK]);
		expect(contentOf(keptTail.entries[3]!)).toEqual([PLACEHOLDER_BLOCK]);

		// A reset after the compaction hides the compaction and its retained tail too.
		const oldTail = messageEntry(userMessage([IMAGE]));
		const fresh = messageEntry(userMessage([IMAGE]));
		const resetAfterCompaction: SessionEntry[] = [oldTail, compactionEntry(oldTail.id), resetBoundaryEntry(), fresh];
		const resetTail = projectRepairedHistory(resetAfterCompaction, model);
		expect(resetTail.removed).toBe(1);
		expect(contentOf(resetTail.entries[0]!)).toEqual([IMAGE]);
		expect(contentOf(resetTail.entries[3]!)).toEqual([PLACEHOLDER_BLOCK]);
	});

	it("strips only the newest accepted image carrier when none are unaccepted", () => {
		const older = messageEntry(userMessage([IMAGE]));
		const newer = messageEntry(userMessage([IMAGE, IMAGE]));
		const accepted = () => messageEntry(assistantTurn([{ type: "text", text: "seen" }], 1_000));
		const entries = [older, accepted(), newer, accepted(), messageEntry(imageRejection())];

		const repaired = projectRepairedHistory(entries, model);
		expect(repaired.removed).toBe(2);
		expect(contentOf(repaired.entries[0]!)).toEqual([IMAGE]);
		expect(contentOf(repaired.entries[2]!)).toEqual([PLACEHOLDER_BLOCK, PLACEHOLDER_BLOCK]);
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

		const repaired = projectRepairedHistory(entries, model);
		expect(repaired.removed).toBe(5);
		expect(contentOf(repaired.entries[0]!)).toEqual([{ type: "text", text: "look" }, PLACEHOLDER_BLOCK]);
		expect(contentOf(repaired.entries[1]!)).toEqual([{ type: "text", text: "read" }, PLACEHOLDER_BLOCK]);
		expect(repaired.entries[2]).toMatchObject({ message: { images: undefined, output: "shown" } });
		expect(repaired.entries[3]).toMatchObject({ message: { images: [IMAGE] } });
		expect(repaired.entries[4]).toMatchObject({
			message: { files: [{ path: "shot.png", content: STRIPPED_IMAGE_PLACEHOLDER, image: undefined }] },
		});
		expect(contentOf(repaired.entries[5]!)).toEqual([{ type: "text", text: "note" }, PLACEHOLDER_BLOCK]);
		expect(contentOf(repaired.entries[6]!)).toEqual([IMAGE]);

		// Nothing the provider receives carries an image any more, so a second pass is a no-op.
		expect(planRejectedImageRepair(repaired.entries, model)).toBeUndefined();
	});

	it("keeps native Responses computer screenshots and strips them where the content image is sent", () => {
		const computerResult = () => messageEntry(computerResultMessage());
		const responsesModel: Model = { ...mini, api: "openai-responses" };

		const onResponses = computerResult();
		const native = projectRepairedHistory([onResponses], responsesModel);
		expect(native.removed).toBe(0);
		expect(contentOf(native.entries[0]!)).toEqual([{ type: "text", text: "clicked" }, IMAGE]);

		const contentWire = projectRepairedHistory([computerResult()], model);
		expect(contentWire.removed).toBe(1);
		expect(contentOf(contentWire.entries[0]!)).toEqual([{ type: "text", text: "clicked" }, PLACEHOLDER_BLOCK]);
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
		const repaired = projectRepairedHistory(entries, model);
		expect(repaired.removed).toBe(1);
		const [markedPrompt, call, editedScreenshot, answer] = repaired.entries as SessionMessageEntry[];
		expect(rewriteTimeOf(markedPrompt)).toBeGreaterThanOrEqual(before);
		expect([call!.message, answer!.message]).toEqual(assistantSnapshot);
		expect("historyRewriteAt" in editedScreenshot!.message).toBe(false);

		// The edited user turn carries the marker itself when it is the nearest one.
		const imagePrompt = userMessage([{ type: "text", text: "look" }, IMAGE]);
		const redacted = assistantTurn([{ type: "redactedThinking", data: "opaque" }], 3_000);
		const redactedRepair = projectRepairedHistory([imagePrompt, redacted].map(messageEntry), model);
		expect(rewriteTimeOf(redactedRepair.entries[0])).toBeGreaterThanOrEqual(3_000);
	});

	it("leaves history rewrite markers off when no signed thinking follows the edit", () => {
		const unsignedPrompt = userMessage([{ type: "text", text: "look" }, IMAGE]);
		const unsigned = assistantTurn([{ type: "thinking", thinking: "plain" }], 1_000);
		const unsignedRepair = projectRepairedHistory([unsignedPrompt, unsigned].map(messageEntry), model);
		expect(rewriteTimeOf(unsignedRepair.entries[0])).toBeUndefined();

		// Signed thinking before the edit is bound to an unchanged prefix.
		const earlierPrompt = userMessage([{ type: "text", text: "first" }]);
		const signed = assistantTurn([{ type: "thinking", thinking: "plan", thinkingSignature: "sig" }], 1_000);
		const laterPrompt = userMessage([{ type: "text", text: "now this" }, IMAGE]);
		const signedRepair = projectRepairedHistory([earlierPrompt, signed, laterPrompt].map(messageEntry), model);
		for (const index of [0, 2]) {
			expect(rewriteTimeOf(signedRepair.entries[index])).toBeUndefined();
		}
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
		expect(planRejectedImageRepair(entries, model, measure)).toMatchObject({
			removed: 3,
			savings: [
				[1, 200],
				[2, 100],
			],
		});
	});
});

describe("TurnRecovery rejected-context repair", () => {
	it("routes image dimensions to context repair despite the generic overflow classification", () => {
		const message = providerError("400 Bad Request: image exceeds the limit of 8000 pixels", 400);
		const id = AIError.classifyMessage(message);
		expect(AIError.is(id, AIError.Flag.ContextOverflow)).toBe(true);
		const fixture = createHost({
			initialMessages: [userMessage([IMAGE]), message],
			stripActiveContextImages: async () => ({ removed: 1 }),
		});
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(recovery.canRecoverRejectedContext(message)).toBe(true);
		expect(recovery.isRetryableError(message)).toBe(true);
	});

	it("does not enter image repair or consult switch-only fallback for native Responses screenshots", async () => {
		let fallbackConsults = 0;
		const failed = imageRejection(400, { api: "openai-responses", provider: mini.provider, model: mini.id });
		const responsesModel: Model = { ...mini, api: "openai-responses" };
		const fixture = createHost({
			currentModel: responsesModel,
			initialMessages: [computerResultMessage(), failed],
			modelFallback: true,
			fallbackChains: { [MINI]: [SONNET] },
			contextFitsModel: () => {
				fallbackConsults++;
				return false;
			},
			stripActiveContextImages: async messages => ({
				removed: projectRepairedHistory(messages.map(messageEntry), responsesModel).removed,
			}),
		});
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });

		expect(recovery.isHardErrorFallbackEligible(failed)).toBe(true);
		expect(recovery.canRecoverRejectedContext(failed)).toBe(false);
		expect(recovery.isRetryableError(failed)).toBe(false);
		expect(await recovery.handleRetryableError(failed)).toBe(false);
		expect(fixture.stripCalls).toBe(0);
		expect(fallbackConsults).toBe(0);
		expect(fixture.continues).toEqual([]);
	});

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

	it("defers to the active model's ordinary Responses stale-item retry even with image rejection wording", async () => {
		const responsesModel: Model = { ...mini, api: "openai-responses" };
		const staleItemError = providerError(
			"HTTP 400: Item with id 'rs_0123456789' not found. Items are not persisted when `store` is set to false. Could not process image.",
			400,
		);
		const fixture = createHost({
			currentModel: responsesModel,
			initialMessages: [userMessage([IMAGE])],
			stripActiveContextImages: async () => ({ removed: 1 }),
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

	it("does not strip images when an in-flight ordinary retry was cancelled", async () => {
		const fixture = createHost({
			initialMessages: [userMessage([IMAGE])],
			stripActiveContextImages: async () => ({ removed: 1 }),
		});
		const transient = providerError("503 service unavailable", 503);
		fixture.messages.push(transient);
		const recovery = new TurnRecovery(fixture.host, { deferFallbackChainValidation: true });
		expect(await recovery.handleRetryableError(transient)).toBe(true);
		expect(fixture.scheduledContinues[0]?.shouldContinue?.()).toBe(true);
		recovery.abortRetry();

		const rejected = imageRejection();
		fixture.messages.push(rejected);
		expect(await recovery.handleRetryableError(rejected)).toBe(false);
		expect(fixture.stripCalls).toBe(0);
		expect(fixture.events.filter(event => event.type === "auto_retry_end")).toEqual([
			expect.objectContaining({ success: false, attempt: 1, finalError: rejected.errorMessage }),
		]);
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
		abortFixture.scheduledContinues[0]?.onSkip?.();
		await abortRecovery.finishAbortedRetry();
		expect(abortFixture.events.filter(event => event.type === "auto_retry_end")).toEqual([
			expect.objectContaining({ attempt: 1, success: false, finalError: "Retry cancelled" }),
		]);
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
	const cleanups: Array<() => void | Promise<void>> = [];
	afterEach(async () => {
		while (cleanups.length > 0) await cleanups.pop()?.();
	});

	async function createSession(responses: MockResponseSource, persist = false) {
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
			sessionManager: persist
				? SessionManager.create(sessionDir.path(), sessionDir.path())
				: SessionManager.inMemory(sessionDir.path()),
			settings,
			modelRegistry: new ModelRegistry(sessionAuth, sessionDir.join("models.yml")),
			toolRegistry: new Map(),
		});
		cleanups.push(() => session.dispose());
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

	it("strips only the rejected turn's image, preserving an image accepted on the previous turn", async () => {
		const { session, mock } = await createSession(
			[
				{ content: ["FIRST_IMAGE_ACCEPTED"], stopReason: "stop" },
				{
					content: [],
					stopReason: "error",
					errorMessage: "HTTP 400 invalid_request_error: could not process image: corrupt PNG data",
				},
				{ content: ["CONTINUED_WITHOUT_REJECTED_IMAGE"], stopReason: "stop" },
			],
			true,
		);
		const image: ImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

		await session.prompt("first image", { images: [image] });
		await session.waitForIdle();
		await session.prompt("second image", { images: [image] });
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(3);
		const retriedPrompts = mock.calls[2]!.context.messages.filter(message => message.role === "user");
		expect(retriedPrompts.find(message => messageText(message).includes("first image"))?.content).toContainEqual(
			image,
		);
		const retriedSecond = retriedPrompts.find(message => messageText(message).includes("second image"));
		expect(retriedSecond?.content).toContainEqual(PLACEHOLDER_BLOCK);
		expect(retriedSecond?.content).not.toContainEqual(image);
		const lastAssistant = session.messages.findLast(message => message.role === "assistant");
		expect(lastAssistant ? messageText(lastAssistant) : "").toContain("CONTINUED_WITHOUT_REJECTED_IMAGE");

		const manager = session.sessionManager;
		await manager.flush();
		const path = manager.getSessionFile();
		if (!path) throw new Error("Expected a persisted image-recovery session");
		const reopened = await SessionManager.open(path, manager.getCwd());
		try {
			const userContent = (entries: SessionEntry[]) =>
				entries.filter(entry => entry.type === "message" && entry.message.role === "user").map(contentOf);
			expect(userContent(reopened.getBranch())).toEqual([
				expect.arrayContaining([image]),
				expect.arrayContaining([image]),
			]);
			expect(userContent(reopened.getModelBranch())).toEqual([
				expect.arrayContaining([image]),
				expect.arrayContaining([PLACEHOLDER_BLOCK]),
			]);
		} finally {
			await reopened.close();
		}
	});

	it("does not retry a hard image rejection using images already dropped from the model view", async () => {
		const { session, mock } = await createSession([
			{ content: ["accepted"], stopReason: "stop" },
			{ content: [], stopReason: "error", errorMessage: "HTTP 422 unprocessable entity: invalid image data" },
		]);
		const image: ImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

		await session.prompt("first image", { images: [image] });
		await session.waitForIdle();
		await session.dropImages();
		await session.prompt("no new images");
		await session.waitForIdle();

		expect(mock.calls.map(call => requestCarriesImage(call.context.messages))).toEqual([true, false]);
		const lastAssistant = session.getLastAssistantMessage();
		expect(lastAssistant?.errorMessage).toContain("invalid image data");
	});

	it("keeps images when the provider's 400 fetch error advises retrying", async () => {
		const { session, mock } = await createSession([
			{ content: [], stopReason: "error", errorMessage: "400 Failed to fetch image from URL, please retry" },
			{ content: ["RETRIED_WITH_IMAGE"], stopReason: "stop" },
		]);
		const image: ImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

		await session.prompt("image fetch", { images: [image] });
		await session.waitForIdle();

		const requestsWithImage = mock.calls.map(call => requestCarriesImage(call.context.messages));
		expect(requestsWithImage).toContain(true);
		expect(requestsWithImage).not.toContain(false);
		const prompt = session.sessionManager
			.getBranch()
			.find(entry => entry.type === "message" && entry.message.role === "user");
		expect(prompt && contentOf(prompt)).toContainEqual(image);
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

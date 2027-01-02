import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { type } from "@oh-my-pi/omptype";
import {
	AGGRESSIVE_SHAKE_CONFIG,
	Agent,
	type AgentMessage,
	RESCUE_SHAKE_CONFIG,
	Tokenizer,
} from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type {
	AssistantMessage,
	ImageContent,
	Model,
	ProviderSessionState,
	ToolResultMessage,
	Usage,
	UserMessage,
} from "@oh-my-pi/pi-ai";
import { type AgyConnection, AgyHost } from "@oh-my-pi/pi-ai/providers/antigravity-cli/host";
import { StepWriter } from "@oh-my-pi/pi-ai/providers/antigravity-cli/step-writer";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	cfgCompactionDropUseless,
	cfgCompactionKeepRecentTokens,
	cfgCompactionMethodOrder,
	cfgCompactionSpotlightTargetTokens,
	cfgCompactionThresholdPercent,
	cfgCompactionThresholdTokens,
	cfgContextPromotionEnabled,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import {
	convertToLlm,
	INTERRUPTED_THINKING_MESSAGE_TYPE,
	USER_INTERRUPT_LABEL,
} from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SHAKE_DELTA_TYPE } from "@oh-my-pi/pi-coding-agent/session/shake-delta";
import { formatShakeSummary, type ShakeResult } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { ContentBlock } from "@oh-my-pi/pi-utils/acp";

const usage: Usage = {
	input: 16,
	output: 8,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 24,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};
/** Usage anchoring the provider-reported context at 20,000 tokens. */
const ANCHOR_USAGE: Usage = { ...usage, input: 20_000, totalTokens: 20_008 };
const PNG: ImageContent = { type: "image", data: "iVBORw0KGgo", mimeType: "image/png" };
const PRUNE = { excludeEncryptedReasoning: true };

function bundled(provider: string, id: string): Model {
	const model = getBundledModel(provider, id);
	if (!model) throw new Error(`Expected bundled ${provider} test model to exist`);
	return model;
}

const SONNET = bundled("anthropic", "claude-sonnet-4-5");
const GLM47 = bundled("openrouter", "z-ai/glm-4.7");

function assistant(
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
	model: Model = SONNET,
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: model.api,
		provider: model.provider,
		model: model.id,
		stopReason: "stop",
		usage,
		timestamp: Date.now(),
		...extra,
	};
}

const userText = (text: string, timestamp = Date.now()): UserMessage => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

/** An assistant turn as a real Responses request stores it: reasoning items plus the answer item. */
function nativeTurn(
	model: Model,
	thinking: string,
	answer: string,
	items: ReadonlyArray<Record<string, unknown>>,
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return assistant(
		[
			{ type: "thinking", thinking },
			{ type: "text", text: answer },
		],
		{
			providerPayload: { type: "openaiResponsesHistory", provider: model.provider, dt: true, items: [...items] },
			...extra,
		},
		model,
	);
}

/** The native output item a real turn carries alongside its reasoning. */
const answerItem = (text: string, id: string | undefined = "msg_answer") => ({
	type: "message",
	...(id ? { id } : {}),
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text, annotations: [] }],
});
const encryptedReasoning = (id: string) => ({
	type: "reasoning",
	id,
	summary: [],
	encrypted_content: "e".repeat(2_000),
});

describe("AgentSession shake", () => {
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let authStorage: AuthStorage;
	let events: AgentSessionEvent[];

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-shake-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		events = [];
		const agent = new Agent({ initialState: { model: SONNET, systemPrompt: ["Test"], tools: [], messages: [] } });
		session = new AgentSession({
			agent,
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": true, "compaction.autoContinue": false }),
			modelRegistry: new ModelRegistry(authStorage),
		});
		session.subscribe(event => events.push(event));
	});

	afterEach(async () => {
		if (session) await session.dispose();
		authStorage.close();
		try {
			await tempDir.remove();
		} catch {}
		vi.restoreAllMocks();
	});

	/** Seed a user → assistant(toolCall) → toolResult turn carrying a heavy tool result. */
	function seedToolResult(
		text: string,
		toolName = "bash",
		args: Record<string, unknown> = { command: "ls" },
		details?: unknown,
		image?: ImageContent,
	): void {
		const toolCallId = `call_${toolName}_${Math.random().toString(36).slice(2)}`;
		sessionManager.appendMessage(userText("do it", Date.now() - 3));
		sessionManager.appendMessage(
			assistant(
				[
					{ type: "text", text: "working" },
					{ type: "toolCall", id: toolCallId, name: toolName, arguments: args },
				],
				{ stopReason: "toolUse", timestamp: Date.now() - 2 },
			),
		);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName,
			content: [{ type: "text", text }, ...(image ? [image] : [])],
			...(details === undefined ? {} : { details }),
			isError: false,
			timestamp: Date.now() - 1,
		});
	}

	/** Enough recent content to place a seeded result outside manual shake's protected tail. */
	const recentProtectedTail = (label: string) => `${label}\n${"tail ".repeat(4_000)}`;
	const appendRecentProtectedTail = () =>
		sessionManager.appendMessage(userText(recentProtectedTail("newer context"), Date.now() + 2));
	const syncAgent = () => session.agent.replaceMessages(session.buildDisplaySessionContext().messages);

	function branchToolResults(): ToolResultMessage[] {
		return sessionManager
			.getModelBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "toolResult" ? [entry.message] : []));
	}

	function branchUsers(): UserMessage[] {
		return sessionManager
			.getModelBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "user" ? [entry.message] : []));
	}

	function branchAssistants(manager = sessionManager): AssistantMessage[] {
		return manager
			.getModelBranch()
			.flatMap(entry => (entry.type === "message" && entry.message.role === "assistant" ? [entry.message] : []));
	}

	async function withPersisted<T>(read: (persisted: SessionManager) => T): Promise<T> {
		const sessionFile = sessionManager.getSessionFile();
		if (!sessionFile) throw new Error("Expected persisted shake session");
		const persisted = await SessionManager.open(sessionFile, tempDir.path());
		try {
			return read(persisted);
		} finally {
			await persisted.close();
		}
	}

	describe("elide", () => {
		it("drops the tool result, offloads to an artifact, and embeds the recovery link", async () => {
			seedToolResult("X".repeat(4000));
			appendRecentProtectedTail();
			const replaceSpy = vi.spyOn(session.agent, "replaceMessages");
			const rewrite = vi.spyOn(sessionManager, "rewriteEntries");
			await sessionManager.flush();
			const file = Bun.file(sessionManager.getSessionFile()!);
			const journalBefore = await file.text();

			const result = await session.shake("elide");

			expect(result).toMatchObject({ mode: "elide", toolResultsDropped: 1 });
			expect(result.artifactId).toBeString();
			expect(result.tokensFreed).toBeGreaterThan(0);
			expect(replaceSpy).toHaveBeenCalled();
			const [toolResult] = branchToolResults();
			expect(toolResult!.prunedAt).toBeGreaterThan(0);
			const text = toolResult!.content.map(block => (block.type === "text" ? block.text : "")).join("");
			expect(text).toContain(`local://${result.artifactId}.log`);
			expect(text).toContain("shaken");

			await sessionManager.flush();
			const journalAfter = await file.text();
			expect(journalAfter.startsWith(journalBefore)).toBe(true);
			expect(journalBefore).toContain("X".repeat(4000));
			expect(journalAfter.slice(journalBefore.length)).not.toContain("X".repeat(4000));
			expect(journalAfter.slice(journalBefore.length)).toContain(SHAKE_DELTA_TYPE);
			expect(session.buildTranscriptSessionContext().messages).toContainEqual(
				expect.objectContaining({ role: "toolResult", content: [{ type: "text", text: "X".repeat(4000) }] }),
			);
			expect(await session.shake("elide")).toMatchObject({ tokensFreed: 0 });
			await sessionManager.flush();
			expect(await file.text()).toBe(journalAfter);
			expect(rewrite).not.toHaveBeenCalled();
		});

		it("elides history behind an OpenAI remote compaction that the active model reads instead of replaying", async () => {
			seedToolResult("X".repeat(4000));
			const keptId = sessionManager.appendMessage(userText("kept", Date.now()));
			const compactionItem = { type: "compaction", encrypted_content: "opaque-native-state" };
			sessionManager.appendCompaction("Remote compaction placeholder", "Remote compaction", keptId, 10_000, {
				method: "remote",
				preserveData: {
					openaiRemoteCompaction: { provider: "openai", replacementHistory: [compactionItem], compactionItem },
				},
			});
			appendRecentProtectedTail();
			syncAgent();

			const result = await session.shake("elide");

			expect(result).toMatchObject({ mode: "elide", toolResultsDropped: 1 });
			expect(branchToolResults()[0]!.prunedAt).toBeGreaterThan(0);
		});

		it.each([
			["/shake", () => session.shake("elide")],
			["/compact shake", () => session.compact(undefined, { mode: "shake" })],
		])("%s drops a paste in the newest message that a large tool result follows", async (_command, run) => {
			// `/compact shake` only trims down to this target.
			cfgCompactionSpotlightTargetTokens.set(session.settings, 20_000);
			const paste = `\`\`\`\n${"pasted log line\n".repeat(10_000)}\`\`\``;
			sessionManager.appendMessage(userText(`Find the error:\n${paste}`, Date.now() - 3));
			sessionManager.appendMessage(
				assistant([{ type: "toolCall", id: "call_big", name: "bash", arguments: { command: "ls" } }], {
					stopReason: "toolUse",
				}),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "call_big",
				toolName: "bash",
				content: [{ type: "text", text: "listed file\n".repeat(5_000) }],
				isError: false,
				timestamp: Date.now(),
			});

			await run();
			const text = JSON.stringify(branchUsers().at(-1)?.content);
			expect(text).toContain("Find the error:");
			// A shake down to a target may leave a short preview of the block.
			expect(text.split("pasted log line").length).toBeLessThan(20);
		});

		it("does not commit an asynchronous shake to a different branch", async () => {
			seedToolResult("X".repeat(4_000));
			appendRecentProtectedTail();
			const fork = sessionManager.getBranch()[0]!.id;
			const started = Promise.withResolvers<void>();
			const resume = Promise.withResolvers<void>();
			vi.spyOn(sessionManager, "allocateArtifactPath").mockImplementation(async () => {
				started.resolve();
				await resume.promise;
				return {};
			});

			const pending = session.shake("elide");
			await started.promise;
			sessionManager.branch(fork);
			resume.resolve();

			await expect(pending).rejects.toBeInstanceOf(compactionModule.CompactionCancelledError);
			expect(sessionManager.getLeafId()).toBe(fork);
			expect(
				sessionManager.getEntries().some(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE),
			).toBe(false);
		});

		it("continues artifact-less when ordinary shake cannot allocate an artifact", async () => {
			seedToolResult("X".repeat(4000));
			appendRecentProtectedTail();
			vi.spyOn(sessionManager, "allocateArtifactPath").mockRejectedValue(
				new Error("artifact directory unavailable"),
			);
			vi.spyOn(sessionManager, "saveArtifact").mockResolvedValue(undefined);

			const result = await session.shake("elide");

			expect(result.toolResultsDropped).toBe(1);
			expect(result.artifactId).toBeUndefined();
			const [toolResult] = branchToolResults();
			expect(toolResult!.content).toEqual([{ type: "text", text: expect.stringContaining("[shaken ~") }]);
			expect(toolResult!.content).not.toEqual([{ type: "text", text: expect.stringContaining("local://") }]);
		});

		it("preserves mixed tool-result images while eliding only recoverable text", async () => {
			const largeText = "mixed tool output ".repeat(2_000);
			const image: ImageContent = {
				type: "image",
				data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
				mimeType: "image/png",
				detail: "original",
				providerFile: { provider: "openai", id: "file_shake_image" },
				url: "https://images.example.invalid/shake.png",
			};
			const imageSnapshot = structuredClone(image);
			seedToolResult(largeText, "bash", { command: "ls" }, undefined, image);
			appendRecentProtectedTail();

			const result = await session.shake("elide");

			expect(result.toolResultsDropped).toBe(1);
			expect(result.imagesDropped).toBeUndefined();
			if (!result.artifactId) throw new Error("Expected shake artifact");
			const [mixedResult] = branchToolResults();
			const placeholder = mixedResult!.content[0];
			if (placeholder?.type !== "text") throw new Error("Expected shake placeholder text");
			expect(placeholder.text).toContain("shaken");
			expect(placeholder.text).toContain(`local://${result.artifactId}.log`);
			expect(mixedResult!.content[1]).toEqual(imageSnapshot);
			const source = sessionManager
				.getBranch()
				.find(entry => entry.type === "message" && entry.message.role === "toolResult");
			expect(source).toMatchObject({ message: { content: [{ type: "text", text: largeText }, imageSnapshot] } });
			const tokenizer = new Tokenizer();
			expect(result.tokensFreed).toBe(tokenizer.countTokens(largeText) - tokenizer.countTokens(placeholder.text));
			expect(result.tokensFreed).toBeGreaterThan(0);
			const artifactPath = await sessionManager.getArtifactPath(result.artifactId);
			expect(await Bun.file(artifactPath!).text()).toContain(largeText);
			// The protected tail is untouched.
			expect(branchUsers().at(-1)?.content).toEqual([{ type: "text", text: recentProtectedTail("newer context") }]);
			const persistedImage = await withPersisted(persisted => {
				const entry = persisted
					.getModelBranch()
					.find(
						entry =>
							entry.type === "message" &&
							entry.message.role === "toolResult" &&
							entry.message.toolCallId === mixedResult!.toolCallId,
					);
				return entry?.type === "message" && entry.message.role === "toolResult"
					? entry.message.content.find(block => block.type === "image")
					: undefined;
			});
			expect(persistedImage).toEqual(imageSnapshot);

			expect((await session.shake("images")).imagesDropped).toBe(1);
			expect(branchToolResults()[0]?.content.some(block => block.type === "image")).toBe(false);
			expect(mixedResult!.content[1]).toEqual(imageSnapshot);
		});

		it("saves the tokens it elides from an assistant turn with the turn", async () => {
			const fence = `\`\`\`ts\n${"const value = compute(a, b, c, d, e);\n".repeat(200)}\`\`\``;
			sessionManager.appendMessage(userText("write it", Date.now() - 2));
			sessionManager.appendMessage(
				assistant([{ type: "text", text: `Here it is:\n${fence}\nDone.` }], { timestamp: Date.now() - 1 }),
			);
			appendRecentProtectedTail();

			const result = await session.shake("elide");

			expect(result.blocksDropped).toBe(1);
			expect(result.tokensFreed).toBeGreaterThan(0);
			expect(await withPersisted(persisted => branchAssistants(persisted)[0]?.elidedOutputTokens)).toBe(
				result.tokensFreed,
			);
		});

		it.each([false, true])(
			"credits the rewrite to the provider-anchored usage it corrects (trailing response-only usage: %s)",
			async responseOnly => {
				seedToolResult("X".repeat(20_000));
				sessionManager.appendMessage(
					assistant([{ type: "text", text: recentProtectedTail("anchored") }], { usage: ANCHOR_USAGE }),
				);
				if (responseOnly) {
					sessionManager.appendMessage(
						assistant([{ type: "text", text: "response-only" }], {
							usage: { ...usage, input: 0, output: 8, totalTokens: 8 },
							timestamp: Date.now() + 1,
						}),
					);
				}
				syncAgent();
				const before = session.getContextUsage()?.tokens ?? 0;
				if (!responseOnly) expect(before).toBe(20_000);

				const result = await session.shake("elide");

				expect(result.tokensFreed).toBeGreaterThan(0);
				expect(session.getContextUsage()?.tokens).toBe(before - result.tokensFreed);
				const rewrites = branchAssistants().map(message => message.contextSnapshot?.historyRewriteTokensRemoved);
				expect(rewrites.slice(-2)).toEqual(
					responseOnly ? [result.tokensFreed, undefined] : [undefined, result.tokensFreed],
				);
			},
		);

		it("does not subtract remote-compacted entries omitted from the provider prompt", async () => {
			seedToolResult("X".repeat(20_000));
			const firstKeptEntryId = sessionManager.getBranch()[0]!.id;
			sessionManager.appendCompaction("remote summary", undefined, firstKeptEntryId, 10_000, {
				details: {},
				preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: [] } },
			});
			sessionManager.appendMessage(
				assistant([{ type: "text", text: recentProtectedTail("post-compaction") }], { usage: ANCHOR_USAGE }),
			);
			syncAgent();
			expect(session.getContextUsage()?.tokens).toBe(20_000);

			const result = await session.shake("elide");

			expect(result.tokensFreed).toBeGreaterThan(0);
			expect(session.getContextUsage()?.tokens).toBe(20_000);
			expect(branchAssistants().at(-1)?.contextSnapshot?.historyRewriteTokensRemoved).toBeUndefined();
		});

		it("drops older turns' thinking into the artifact beside their elided blocks and keeps the tail's", async () => {
			const reasoning = "older reasoning ".repeat(1_000);
			const fence = `\`\`\`ts\n${"const value = compute(a, b, c, d, e);\n".repeat(200)}\`\`\``;
			sessionManager.appendMessage(userText("plan it", Date.now() - 3));
			const older = assistant(
				[
					{ type: "thinking", thinking: reasoning },
					{ type: "redactedThinking", data: "opaque-reasoning" },
					{ type: "text", text: `Plan:\n${fence}` },
				],
				{ timestamp: Date.now() - 2 },
			);
			sessionManager.appendMessage(older);
			appendRecentProtectedTail();
			const latest = assistant(
				[
					{ type: "thinking", thinking: "current reasoning" },
					{ type: "text", text: "latest answer" },
				],
				{ timestamp: Date.now() + 3 },
			);
			sessionManager.appendMessage(latest);

			const result = await session.shake("elide");

			expect(result).toMatchObject({ thinkingBlocksDropped: 2, blocksDropped: 1 });
			expect(formatShakeSummary(result)).toContain("2 thinking blocks");
			// The block region addresses its text by content index: it must land although the thinking before it is gone.
			expect(branchAssistants()[0]?.content).toEqual([{ type: "text", text: expect.stringContaining("[shaken ~") }]);
			expect(older.content[0]).toEqual({ type: "thinking", thinking: reasoning });
			expect(latest.content.map(block => block.type)).toEqual(["thinking", "text"]);
			if (!result.artifactId) throw new Error("Expected shake artifact");
			const artifact = await Bun.file((await sessionManager.getArtifactPath(result.artifactId))!).text();
			expect(artifact).toContain(reasoning);
			expect(artifact).toContain(fence);
			const persisted = await withPersisted(persisted =>
				branchAssistants(persisted).map(message => message.content.map(block => block.type)),
			);
			expect(persisted).toEqual([["text"], ["thinking", "text"]]);
		});

		it("drops a signed empty thinking block only from turns whose text it rewrites", async () => {
			const fence = `\`\`\`ts\n${"const value = compute(a, b, c, d, e);\n".repeat(200)}\`\`\``;
			const signedEmpty = (id: string) => ({
				type: "thinking" as const,
				thinking: "",
				thinkingSignature: `sig-${id}`,
			});
			sessionManager.appendMessage(userText("plan it", Date.now() - 4));
			sessionManager.appendMessage(
				assistant([signedEmpty("rewritten"), { type: "text", text: `Plan:\n${fence}` }], {
					timestamp: Date.now() - 3,
				}),
			);
			sessionManager.appendMessage(
				assistant([signedEmpty("untouched"), { type: "text", text: "short reply" }], { timestamp: Date.now() - 2 }),
			);
			appendRecentProtectedTail();

			expect(await session.shake("elide")).toMatchObject({ blocksDropped: 1, thinkingBlocksDropped: 1 });

			const expected: AssistantMessage["content"][] = [
				[{ type: "text", text: expect.stringContaining("[shaken ~") }],
				[signedEmpty("untouched"), { type: "text", text: "short reply" }],
			];
			expect(branchAssistants().map(message => message.content)).toEqual(expected);
			expect(await withPersisted(persisted => branchAssistants(persisted).map(message => message.content))).toEqual(
				expected,
			);
		});

		it("keeps thinking the Responses request replays from native history", async () => {
			session.agent.setModel(GLM47);
			const replayed = nativeTurn(
				GLM47,
				"replayed reasoning ".repeat(1_000),
				"answer",
				[encryptedReasoning("rs_elide"), answerItem("answer")],
				{ timestamp: Date.now() - 1 },
			);
			sessionManager.appendMessage(replayed);
			appendRecentProtectedTail();
			const contentBefore = structuredClone(replayed.content);
			const rewrite = vi.spyOn(sessionManager, "rewriteEntries");

			expect(await session.shake("elide")).toMatchObject({ tokensFreed: 0 });
			expect(replayed.content).toEqual(contentBefore);
			expect(rewrite).not.toHaveBeenCalled();
		});

		it("returns zero counts for an empty branch", async () => {
			expect(await session.shake("elide")).toMatchObject({
				toolResultsDropped: 0,
				blocksDropped: 0,
				tokensFreed: 0,
			});
		});
	});

	describe("images", () => {
		it("mirrors dropImages and reports the removed image count", async () => {
			const withImage: UserMessage = {
				role: "user",
				content: [{ type: "text", text: "look" }, PNG],
				timestamp: Date.now(),
			};
			sessionManager.appendMessage(withImage);

			const result = await session.shake("images");

			expect(result).toMatchObject({ mode: "images", imagesDropped: 1 });
			expect(JSON.stringify(branchUsers()[0]?.content)).not.toContain('"image"');
			expect(withImage.content).toContainEqual(PNG);
			expect(await session.shake("images")).toMatchObject({ imagesDropped: 0 });
		});

		it.each([true, false])(
			"credits the removed image tokens against the provider-anchored meter (image before the anchor: %s)",
			async imageFirst => {
				const withImage: UserMessage = {
					role: "user",
					content: [{ type: "text", text: "look" }, PNG],
					timestamp: Date.now() + (imageFirst ? -1 : 1),
				};
				const anchor = assistant([{ type: "text", text: "latest answer" }], { usage: ANCHOR_USAGE });
				for (const message of imageFirst ? [withImage, anchor] : [anchor, withImage])
					sessionManager.appendMessage(message);
				syncAgent();
				// What the image block alone costs: the same message with and without it.
				const tokenizer = session.agent.tokenizer;
				const imageTokens =
					tokenizer.countMessage(withImage) -
					tokenizer.countMessage({ ...withImage, content: [{ type: "text", text: "look" }] });
				expect(imageTokens).toBeGreaterThan(0);
				const before = session.getContextUsage()?.tokens ?? 0;
				if (imageFirst) expect(before).toBe(20_000);
				else expect(before).toBeGreaterThan(20_000);

				const result = await session.shake("images");

				expect(result.imagesDropped).toBe(1);
				expect(result.tokensFreed).toBe(imageTokens);
				expect(session.getContextUsage()?.tokens).toBe(before - imageTokens);
				if (!imageFirst)
					expect(branchAssistants().at(-1)?.contextSnapshot?.historyRewriteTokensRemoved).toBeUndefined();
			},
		);

		it("drops images from custom messages through the projected message", async () => {
			sessionManager.appendCustomMessageEntry("test-note", [{ type: "text", text: "note" }, PNG], true);
			syncAgent();

			const result = await session.shake("images");

			expect(result.imagesDropped).toBe(1);
			expect(result.tokensFreed).toBeGreaterThan(0);
			const custom = sessionManager.getModelBranch().find(entry => entry.type === "custom_message");
			expect(JSON.stringify(custom)).not.toContain('"image"');
			expect(sessionManager.getEntry(custom!.id)).toMatchObject({ content: [{ type: "text", text: "note" }, PNG] });
		});
	});

	describe("thinking", () => {
		const blockTypes = (messages: AssistantMessage[]) =>
			messages.flatMap(message => message.content.map(block => block.type));

		it("drops both thinking variants, keeps empty turns empty, and refreshes persisted and runtime state", async () => {
			const mixed = assistant([
				{ type: "thinking", thinking: "reasoning ".repeat(1_000) },
				{ type: "redactedThinking", data: "opaque-reasoning" },
				{ type: "text", text: "visible answer" },
			]);
			const thinkingOnly = assistant([{ type: "thinking", thinking: "private reasoning" }], {
				timestamp: Date.now() + 1,
			});
			sessionManager.appendMessage(mixed);
			sessionManager.appendMessage(thinkingOnly);
			syncAgent();
			const tokenizer = new Tokenizer();
			const count = () => tokenizer.countMessages(branchAssistants(), PRUNE);
			const before = count();

			const result = await session.shake("thinking");

			expect(result.thinkingBlocksDropped).toBe(3);
			expect(branchAssistants().map(message => message.content)).toEqual([
				[{ type: "text", text: "visible answer" }],
				[],
			]);
			expect(blockTypes([mixed, thinkingOnly])).toEqual(["thinking", "redactedThinking", "text", "thinking"]);
			expect(before - count()).toBeGreaterThan(0);
			expect(result.tokensFreed).toBe(before - count());
			expect(formatShakeSummary(result)).toContain(`~${result.tokensFreed} tokens freed`);
			const runtime = session.agent.state.messages.filter(
				(message): message is AssistantMessage => message.role === "assistant",
			);
			for (const assistants of [runtime, await withPersisted(persisted => branchAssistants(persisted))]) {
				expect(blockTypes(assistants)).toEqual(["text"]);
				expect(assistants.some(message => message.content.length === 0)).toBe(true);
			}
		});

		it("durably clears a surviving continuity note after its typed thinking was already shaken", async () => {
			const model = bundled("openai", "gpt-5.2");
			session.agent.setModel(model);
			const quote = "interrupted reasoning ".repeat(80);
			const noteId = sessionManager.appendCustomMessageEntry(INTERRUPTED_THINKING_MESSAGE_TYPE, quote, false);
			const siblingId = sessionManager.appendMessageToBranch(
				{ role: "user", content: "other branch", timestamp: Date.now() },
				noteId,
			);
			const keepId = sessionManager.appendCustomMessageEntry("project-fact", "keep this fact", false);
			const anchorId = sessionManager.appendMessage(
				assistant([{ type: "text", text: "latest answer" }], { usage: ANCHOR_USAGE }, model),
			);
			syncAgent();
			expect(JSON.stringify(convertToLlm(session.agent.state.messages, model))).toContain(quote);
			const rewrite = vi.spyOn(sessionManager, "rewriteEntries");

			const result = await session.shake("thinking");

			expect(result.thinkingBlocksDropped).toBe(0);
			expect(result.interruptedThinkingNotesDropped).toBe(1);
			expect(result.tokensFreed).toBe(session.agent.tokenizer.countTokens(quote));
			expect(session.getContextUsage()?.tokens).toBe(20_000 - result.tokensFreed);
			expect(formatShakeSummary(result)).toContain("Dropped 1 interrupted-thinking note");
			expect(JSON.stringify(session.agent.state.messages)).not.toContain(quote);
			expect((await session.shake("thinking")).interruptedThinkingNotesDropped).toBe(0);
			expect(rewrite).not.toHaveBeenCalled();
			expect(await Bun.file(sessionManager.getSessionFile()!).text()).toContain(quote);
			await withPersisted(persisted => {
				const delta = persisted
					.getBranch()
					.find(entry => entry.type === "custom" && entry.customType === SHAKE_DELTA_TYPE);
				expect(delta?.parentId).toBe(anchorId);
				expect(persisted.getEntry(keepId)?.parentId).toBe(noteId);
				expect(persisted.getBranch(siblingId).map(entry => entry.id)).toContain(noteId);
				expect(
					convertToLlm(persisted.buildSessionContext().messages, model).map(message => message.content),
				).toEqual([[{ type: "text", text: "keep this fact" }], [{ type: "text", text: "latest answer" }]]);
				persisted.branch(siblingId);
				expect(JSON.stringify(convertToLlm(persisted.buildSessionContext().messages, model))).toContain(quote);
			});
		});

		it.each([true, false])(
			"credits the quote only if replayed, not the demoted copy (eligible: %s)",
			async eligible => {
				const model = eligible ? bundled("openai", "gpt-5.2") : SONNET;
				session.agent.setModel(model);
				const reasoning = "my unfinished thought ".repeat(40);
				sessionManager.appendMessage(
					assistant(
						[{ type: "thinking", thinking: reasoning }],
						{ stopReason: "aborted", errorMessage: USER_INTERRUPT_LABEL },
						model,
					),
				);
				const quote = `Interrupted: ${reasoning}`;
				sessionManager.appendCustomMessageEntry(INTERRUPTED_THINKING_MESSAGE_TYPE, quote, false);

				const result = await session.shake("thinking");

				expect(result.interruptedThinkingNotesDropped).toBe(1);
				expect(result.thinkingBlocksDropped).toBe(1);
				expect(result.tokensFreed).toBe(eligible ? session.agent.tokenizer.countTokens(quote) : 0);
			},
		);

		it("does not inflate reported savings with opaque signature bytes", async () => {
			const signed = assistant([
				{ type: "thinking", thinking: "short", thinkingSignature: "S".repeat(20_000) },
				{ type: "text", text: "answer" },
			]);
			sessionManager.appendMessage(signed);
			syncAgent();
			const tokenizer = new Tokenizer();
			const before = tokenizer.countMessage(signed, PRUNE);
			const rawBefore = tokenizer.countMessage(signed);

			const result = await session.shake("thinking");

			expect(result.thinkingBlocksDropped).toBe(1);
			const projected = branchAssistants()[0]!;
			expect(result.tokensFreed).toBe(before - tokenizer.countMessage(projected, PRUNE));
			expect(result.tokensFreed).toBeLessThan(rawBefore - tokenizer.countMessage(projected));
		});

		it("updates the provider-anchored context meter for earlier thinking", async () => {
			sessionManager.appendMessage(
				assistant(
					[
						{ type: "thinking", thinking: "old reasoning ".repeat(1_000) },
						{ type: "text", text: "old answer" },
					],
					{ timestamp: Date.now() - 1 },
				),
			);
			sessionManager.appendMessage(assistant([{ type: "text", text: "latest answer" }], { usage: ANCHOR_USAGE }));
			syncAgent();
			expect(session.getContextUsage()?.tokens).toBe(20_000);

			const result = await session.shake("thinking");

			expect(result.tokensFreed).toBeGreaterThan(0);
			expect(session.getContextUsage()?.tokens).toBe(20_000 - result.tokensFreed);
		});

		it("does not credit thinking that the Responses request replays from native history", async () => {
			const model = bundled("openrouter", "z-ai/glm-5.3-flash");
			session.agent.setModel(model);
			const prior = nativeTurn(
				model,
				"reasoning ".repeat(1_000),
				"answer",
				[
					{ type: "reasoning", id: "rs_1", summary: [{ type: "summary_text", text: "reasoning" }] },
					{ type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "answer" }] },
				],
				{ timestamp: Date.now() - 1 },
			);
			sessionManager.appendMessage(prior);
			sessionManager.appendMessage(
				assistant([{ type: "text", text: "latest answer" }], { usage: ANCHOR_USAGE }, model),
			);
			syncAgent();
			expect(session.getContextUsage()?.tokens).toBe(20_000);

			const result = await session.shake("thinking");

			expect(result.tokensFreed).toBe(0);
			expect(session.getContextUsage()?.tokens).toBe(20_000);
			expect(prior.content[0]?.type).toBe("thinking");
			const wire = buildResponsesInput({
				model,
				context: { messages: [prior] },
				strictResponsesPairing: false,
				supportsImageDetailOriginal: false,
				nativeHistory: { replay: true, filterReasoning: false },
			});
			expect(wire.some(item => item.type === "reasoning" && item.summary?.[0]?.text === "reasoning")).toBe(true);
		});

		it.each([
			{ name: "an encrypted-reasoning turn", items: [encryptedReasoning("rs_replayed"), answerItem("answer")] },
			// The payload carries the answer item and no reasoning item: the content thinking never reaches the wire.
			{ name: "an answer-only turn", items: [answerItem("answer", "msg_x")] },
			// A warmed-then-closed session: cold, but nothing in the items is bound to a connection.
			{
				name: "plaintext reasoning in a cold session",
				model: bundled("openai", "gpt-5"),
				cold: true,
				items: [
					{ type: "reasoning", summary: [], content: [{ type: "reasoning_text", text: "plaintext reasoning" }] },
					answerItem("answer", undefined),
				],
			},
		])("reports replayed thinking of $name as kept and rewrites nothing", async ({ items, model = GLM47, cold }) => {
			if (cold) {
				const state: ProviderSessionState & { nativeHistoryReplayWarmed: boolean } = {
					close: () => {},
					nativeHistoryReplayWarmed: false,
				};
				session.agent.providerSessionState = new Map<string, ProviderSessionState>([
					["openai-responses:openai", state],
				]);
			}
			session.agent.setModel(model);
			const replayed = nativeTurn(model, "reasoning the payload replays ".repeat(1_000), "answer", items, {
				timestamp: Date.now() - 1,
			});
			sessionManager.appendMessage(replayed);
			sessionManager.appendMessage(
				assistant([{ type: "text", text: "latest answer" }], { usage: ANCHOR_USAGE }, model),
			);
			syncAgent();
			expect(session.getContextUsage()?.tokens).toBe(20_000);
			const contentBefore = structuredClone(replayed.content);
			const spies = [
				vi.spyOn(sessionManager, "rewriteEntries"),
				vi.spyOn(session.agent, "replaceMessages"),
				vi.spyOn(sessionManager, "appendShakeDelta"),
			];

			const result = await session.shake("thinking");

			expect(result).toMatchObject({ thinkingBlocksDropped: 0, thinkingBlocksKept: 1, tokensFreed: 0 });
			expect(replayed.content).toEqual(contentBefore);
			expect(session.getContextUsage()?.tokens).toBe(20_000);
			// No rewrite at all: the transcript is what the wire already sends.
			for (const spy of spies) expect(spy).not.toHaveBeenCalled();
			// The wording is not part of this contract: it must say blocks were kept and must not claim a drop.
			const summary = formatShakeSummary(result);
			expect(summary).toContain("1 thinking block");
			expect(summary).toContain("kept");
			expect(summary).not.toContain("Dropped");
		});

		it("keeps live Antigravity thinking and sends only the next user message after block elisions", async () => {
			const model = bundled("antigravity-cli", "gemini-4-neon");
			session.agent.setModel(model);
			const conversationId = crypto.randomUUID();
			const prompts: ContentBlock[][] = [];
			const stopped = Promise.withResolvers<number>();
			const host = new AgyHost({
				startTransport: async options => {
					const connection: AgyConnection = {
						signal: new AbortController().signal,
						initialize: async () => ({ protocolVersion: 1 }),
						newSession: async () => ({ sessionId: conversationId }),
						loadSession: async () => ({}),
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						cancel: async () => {},
						prompt: async ({ prompt, sessionId }) => {
							prompts.push(prompt);
							options.onUpdate({
								sessionId,
								update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "reasoning" } },
							});
							options.onUpdate({
								sessionId,
								update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
							});
							return { stopReason: "end_turn" };
						},
					};
					return { connection, exited: stopped.promise, close: () => stopped.resolve(0) };
				},
			});
			session.agent.providerSessionState?.set(`antigravity-acp:${session.sessionId}`, host);
			const step = async () => {
				const writer = new StepWriter(model, new AssistantMessageEventStream());
				const messages = convertToLlm(sessionManager.buildSessionContext().messages, model);
				await host.step(model, { messages }, { geminiDir: tempDir.path() }, writer);
				return writer.output;
			};
			try {
				sessionManager.appendMessage(userText("start\n```ts\nconst old = true;\n```"));
				sessionManager.appendCustomMessageEntry("notice", "<notice>\nold instructions\n</notice>", false);
				const answer = await step();
				sessionManager.appendMessage(answer);
				syncAgent();

				const elision = await session.shake("elide", {
					config: { ...RESCUE_SHAKE_CONFIG, fenceMinTokens: 1 },
				});
				expect(elision.blocksDropped).toBe(2);
				expect(await session.shake("thinking")).toMatchObject({
					thinkingBlocksDropped: 0,
					thinkingBlocksKept: 1,
					tokensFreed: 0,
				});
				sessionManager.appendMessage(userText("latest request"));
				await step();
				expect(prompts[1]).toEqual([{ type: "text", text: "latest request" }]);
				host.close();
				expect(await session.shake("thinking")).toMatchObject({ thinkingBlocksDropped: 1, thinkingBlocksKept: 0 });
			} finally {
				host.close();
			}
		});

		it("keeps live Antigravity conversation intact after compacting tool results", async () => {
			const model = bundled("antigravity-cli", "gemini-4-neon");
			session.agent.setModel(model);
			const conversationId = crypto.randomUUID();
			const prompts: ContentBlock[][] = [];
			const stopped = Promise.withResolvers<number>();
			const host = new AgyHost({
				startTransport: async options => {
					const connection: AgyConnection = {
						signal: new AbortController().signal,
						initialize: async () => ({ protocolVersion: 1 }),
						newSession: async () => ({ sessionId: conversationId }),
						loadSession: async () => ({}),
						closeSession: async () => ({}),
						setSessionConfigOption: async () => ({ configOptions: [] }),
						cancel: async () => {},
						prompt: async ({ prompt, sessionId }) => {
							prompts.push(prompt);
							options.onUpdate({
								sessionId,
								update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "answer" } },
							});
							return { stopReason: "end_turn" };
						},
					};
					return { connection, exited: stopped.promise, close: () => stopped.resolve(0) };
				},
			});
			session.agent.providerSessionState?.set(`antigravity-acp:${session.sessionId}`, host);
			const step = async () => {
				const writer = new StepWriter(model, new AssistantMessageEventStream());
				const messages = convertToLlm(sessionManager.buildSessionContext().messages, model);
				await host.step(model, { messages }, { geminiDir: tempDir.path() }, writer);
				return writer.output;
			};
			const bigText = (label: string) =>
				Array.from({ length: 80 }, (_, index) => `${label} line ${index}: ${"payload ".repeat(6)}`).join("\n");
			const result = (toolCallId: string, text: string, toolName: string): ToolResultMessage => ({
				role: "toolResult",
				toolCallId,
				toolName,
				content: [{ type: "text", text }],
				isError: false,
				timestamp: Date.now(),
			});
			try {
				sessionManager.appendMessage(userText("inspect files"));
				for (const name of ["first", "second", "third"]) {
					sessionManager.appendMessage(
						assistant(
							[{ type: "toolCall", id: `call_${name}`, name: "read", arguments: { path: `${name}.txt` } }],
							{ stopReason: "toolUse" },
							model,
						),
					);
					sessionManager.appendMessage(result(`call_${name}`, bigText(name), "read"));
				}
				const answer = await step();
				sessionManager.appendMessage(answer);
				syncAgent();

				const elision = await session.shake("elide", {
					config: { ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0 },
				});
				expect(elision.toolResultsCompacted).toBeGreaterThanOrEqual(1);
				const afterShake = sessionManager.buildSessionContext().messages;
				expect(
					afterShake.some(
						message =>
							message.role === "toolResult" &&
							message.compactedAt !== undefined &&
							message.prunedAt === undefined,
					),
				).toBe(true);
				sessionManager.appendMessage(userText("latest request"));
				await step();
				expect(prompts[1]).toEqual([{ type: "text", text: "latest request" }]);
			} finally {
				host.close();
			}
		});

		// GitHub Copilot binds native items to one connection (an answer item with an id is bound), so the
		// session starts cold and the turn is rebuilt from `content`: its thinking leaves the wire form.
		it.each([
			{ name: "answer-only", items: [answerItem("answer", "msg_x")] },
			{ name: "encrypted-reasoning", items: [encryptedReasoning("rs_cold"), answerItem("answer")] },
		])("drops thinking of an $name turn a cold session rebuilds from content", async ({ items }) => {
			const model = bundled("github-copilot", "gpt-5.2");
			session.agent.setModel(model);
			const rebuilt = nativeTurn(model, "reasoning rebuilt from content ".repeat(1_000), "answer", items);
			sessionManager.appendMessage(rebuilt);
			syncAgent();
			const before = session.agent.tokenizer.countMessage(rebuilt, PRUNE);

			const result = await session.shake("thinking");

			expect(result).toMatchObject({ thinkingBlocksDropped: 1, thinkingBlocksKept: 0 });
			const projected = branchAssistants()[0]!;
			expect(projected.content).toEqual([{ type: "text", text: "answer" }]);
			expect(rebuilt.content[0]?.type).toBe("thinking");
			// Cold Responses rebuilds already drop plaintext thinking on the wire (#23771), so stripping it frees 0 wire tokens.
			expect(result.tokensFreed).toBe(0);
			expect(result.tokensFreed).toBe(before - session.agent.tokenizer.countMessage(projected, PRUNE));
		});

		it("keeps a replayed turn while dropping a rebuilt one, and persists the payload", async () => {
			const model = GLM47;
			session.agent.setModel(model);
			const items = [encryptedReasoning("rs_turn"), answerItem("first answer")];
			const replayed = nativeTurn(model, "first reasoning ".repeat(1_000), "first answer", items, {
				timestamp: Date.now() - 2,
			});
			// Same provider and payload shape, but the turn belongs to another model.
			const rebuilt = nativeTurn(model, "second reasoning ".repeat(1_000), "second answer", items, {
				model: "z-ai/glm-4.6",
				timestamp: Date.now() - 1,
			});
			sessionManager.appendMessage(replayed);
			sessionManager.appendMessage(rebuilt);
			syncAgent();
			const before = session.agent.tokenizer.countMessage(rebuilt, PRUNE);
			const rewriteEntries = vi.spyOn(sessionManager, "rewriteEntries");

			const result = await session.shake("thinking");

			expect(result).toMatchObject({ thinkingBlocksDropped: 1, thinkingBlocksKept: 1 });
			expect(replayed.content.map(block => block.type)).toEqual(["thinking", "text"]);
			const projected = branchAssistants()[1]!;
			expect(projected.content).toEqual([{ type: "text", text: "second answer" }]);
			expect(rebuilt.content[0]?.type).toBe("thinking");
			expect(result.tokensFreed).toBe(before - session.agent.tokenizer.countMessage(projected, PRUNE));
			expect(rewriteEntries).not.toHaveBeenCalled();
			const summary = formatShakeSummary(result);
			expect(summary).toContain("Dropped 1 thinking block");
			expect(summary).toContain("kept");

			const assistants = await withPersisted(persisted => branchAssistants(persisted));
			const keptTurn = assistants.find(message => message.content.some(block => block.type === "thinking"));
			expect(keptTurn?.model).toBe(model.id);
			// The reasoning item and its answer item are still exactly what the request replays.
			expect(keptTurn?.providerPayload).toMatchObject({ type: "openaiResponsesHistory", items });
			expect(blockTypes(assistants.filter(message => message.model === "z-ai/glm-4.6"))).toEqual(["text"]);
		});
	});

	describe("protected tools", () => {
		const firstTexts = () => branchToolResults().map(message => (message.content[0] as { text: string }).text[0]);

		it("never shakes skill results", async () => {
			seedToolResult("S".repeat(4000), "skill");
			expect((await session.shake("elide")).toolResultsDropped).toBe(0);
		});

		it("rescue config never re-elides artifact recovery reads, by path or by source meta, but elides ordinary results", async () => {
			seedToolResult("B".repeat(4000));
			seedToolResult("R".repeat(4000), "read", { path: "local://0.log" });
			seedToolResult(
				"F".repeat(4000),
				"read",
				{ path: "/tmp/artifacts/3.shake.log" },
				{
					meta: { source: { type: "internal", value: "local://3.log" } },
				},
			);
			const result = await session.shake("elide", { config: RESCUE_SHAKE_CONFIG });
			expect(result.toolResultsDropped).toBe(1);
			const texts = firstTexts();
			expect(texts).not.toContain("B");
			expect(texts).toContain("R");
			expect(texts).toContain("F");
		});
	});

	describe("auto-shake strategy", () => {
		const shakeResult = (tokensFreed: number) =>
			vi
				.spyOn(session, "shake")
				.mockResolvedValue({ mode: "elide", toolResultsDropped: 1, blocksDropped: 0, tokensFreed });

		/** End an agent turn whose final assistant message reports `turnUsage`. */
		function endTurn(turnUsage: Partial<Usage> = {}, extra: Partial<AssistantMessage> = {}): AssistantMessage {
			const message = assistant([{ type: "text", text: "trigger" }], {
				usage: { ...usage, input: 10_000, output: 1_000, totalTokens: 11_000, ...turnUsage },
				...extra,
			});
			session.agent.emitExternalEvent({ type: "message_end", message });
			session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
			return message;
		}

		const findEvent = (type: "auto_compaction_start" | "auto_compaction_end", action: string) =>
			events.find(event => event.type === type && event.action === action);

		function useShake(threshold: { percent?: number; tokens?: number }): void {
			cfgCompactionMethodOrder.set(session.settings, ["shake", "soft"]);
			if (threshold.percent !== undefined) cfgCompactionThresholdPercent.set(session.settings, threshold.percent);
			if (threshold.tokens !== undefined) cfgCompactionThresholdTokens.set(session.settings, threshold.tokens);
			cfgContextPromotionEnabled.set(session.settings, false);
		}

		/** Real Spotlight passes, with every candidate ranked the same. */
		function rankWithStub() {
			vi.spyOn(session, "isSpotlightCompactionAvailable").mockReturnValue(true);
			const shake = session.shake.bind(session);
			return vi.spyOn(session, "shake").mockImplementation((mode, options) =>
				shake(mode, {
					...options,
					spotlightClient: {
						rank: async ({ items }) => ({
							scores: { state: items.map(() => 0.1) },
							inputTokens: 0,
							costUsd: 0,
							ms: 0,
							requestId: "test",
						}),
					},
				}),
			);
		}

		it("dispatches the elide path and emits a shake action for threshold maintenance, with isCompacting already set", async () => {
			useShake({ percent: 1 });
			// Reclaim enough that the corrected (provider − tokensFreed) figure lands inside the
			// 80% recovery band — otherwise the #2275 post-shake check falls back to context-full.
			const shakeSpy = shakeResult(10_000);
			// The controller backing isCompacting must be installed before auto_compaction_start is
			// emitted, so a message typed as the loader appears is queued safely.
			let capturedIsCompacting: boolean | undefined;
			session.subscribe(event => {
				if (event.type === "auto_compaction_start") capturedIsCompacting = session.isCompacting;
			});

			endTurn();
			await session.waitForIdle();

			expect(shakeSpy).toHaveBeenCalledWith("elide", expect.anything());
			expect(capturedIsCompacting).toBe(true);
			const ofType = (type: string) => events.filter(event => event.type === type);
			expect(ofType("auto_compaction_start")).toEqual([
				expect.objectContaining({ reason: "threshold", action: "shake" }),
			]);
			expect(ofType("auto_compaction_end")).toEqual([expect.objectContaining({ action: "shake" })]);
		});

		it.each([
			{
				name: "an overflow error",
				extra: { stopReason: "error", errorMessage: "prompt is too long: 250000 tokens > 200000 maximum" },
				turnUsage: { input: 250_000, output: 0, totalTokens: 250_000 },
			},
			// Over threshold: the window, not the output cap, ran out, so recovery compacts.
			{
				name: "a length stop",
				thresholdTokens: 10_000,
				extra: { stopReason: "length" },
				turnUsage: { input: 20_000, output: 5_000, totalTokens: 25_000 },
			},
		] as const)(
			"keeps a successful shake retry after $name committed before retrying",
			async ({ extra, turnUsage, thresholdTokens }) => {
				useShake({ tokens: thresholdTokens });
				if (thresholdTokens === undefined) {
					// A real shake over a useless result the model already saw.
					seedToolResult("X ".repeat(20000));
					branchToolResults()[0]!.useless = true;
					sessionManager.appendMessage(assistant([{ type: "text", text: "No useful output." }]));
				} else {
					shakeResult(20_000);
				}
				vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
				vi.spyOn(session.agent, "continue").mockResolvedValue();
				vi.spyOn(session, "getContextUsage").mockReturnValue({ tokens: 1000, contextWindow: 200000, percent: 0.5 });
				const compactionDone = Promise.withResolvers<void>();
				session.subscribe(event => {
					if (event.type === "auto_compaction_end" && event.action === "shake") compactionDone.resolve();
				});

				const failed = endTurn(turnUsage, extra);
				await compactionDone.promise;
				await session.waitForIdle();

				expect(findEvent("auto_compaction_end", "shake")).toMatchObject({ willRetry: true });
				const failedShape = { role: "assistant", stopReason: failed.stopReason, timestamp: failed.timestamp };
				expect(sessionManager.getBranch()).not.toContainEqual(
					expect.objectContaining({ type: "message", message: expect.objectContaining(failedShape) }),
				);
				expect(session.agent.state.messages).not.toContainEqual(expect.objectContaining(failedShape));
				if (thresholdTokens === undefined) {
					const raw = sessionManager
						.getBranch()
						.find(entry => entry.type === "message" && entry.message.role === "toolResult");
					expect(raw).toMatchObject({ message: { content: [{ type: "text", text: "X ".repeat(20000) }] } });
					expect(branchToolResults()[0]?.content[0]).toMatchObject({ text: expect.stringContaining("shaken") });
					expect(sessionManager.getBranch()).toContainEqual(
						expect.objectContaining({ type: "custom", customType: SHAKE_DELTA_TYPE }),
					);
				}
			},
		);

		it.each([
			// Regression #2119: the post-shake estimate stays well above the 1% threshold; the
			// pre-fix bug auto-continued, re-triggering shake on every agent_end.
			{ name: "shake cannot drop context below the threshold (#2119)", percent: 1, text: "x".repeat(40000) },
			// Regression #2275: the local estimate (empty state) reads below the 5K threshold, but
			// provider-reported usage (11K) stays above it — e.g. uncounted thinkingSignature payloads.
			{ name: "provider usage stays above the threshold though the estimate is below it (#2275)", tokens: 5_000 },
		])("advances to context-full when $name", async ({ text, percent, tokens }) => {
			useShake({ percent, tokens });
			session.agent.replaceMessages(text ? [userText(text)] : []);
			const shakeSpy = shakeResult(10);

			endTurn();
			await session.waitForIdle();

			// The method fires once; a one-shot fallback replaces the loop. The dead-end rescue sets no `useSpotlight`.
			expect(shakeSpy.mock.calls.filter(([, options]) => options?.useSpotlight !== undefined)).toHaveLength(1);
			const shakeEnd = findEvent("auto_compaction_end", "shake");
			expect(shakeEnd?.type === "auto_compaction_end" && shakeEnd.errorMessage).toMatch(
				/trying the next preferred compaction method/i,
			);
			expect(findEvent("auto_compaction_start", "context-full")).toBeDefined();
		});

		it.each([
			// ~11K trigger, 10K threshold → 8K recovery band. Each 1.8K trim alone leaves ~9.2K,
			// but both together land at ~7.4K — inside the band, so the chain must stop at shake.
			{ name: "stops once spotlight + shake savings reach the recovery band", tokensFreed: 1_800, fallsBack: false },
			{
				name: "still advances when spotlight + shake savings stay above the band",
				tokensFreed: 1_000,
				fallsBack: true,
			},
		])("$name", async ({ tokensFreed, fallsBack }) => {
			useShake({ tokens: 10_000 });
			cfgCompactionMethodOrder.set(session.settings, ["spotlight", "shake", "soft"]);
			vi.spyOn(session, "isSpotlightCompactionAvailable").mockReturnValue(true);
			const shakeSpy = shakeResult(tokensFreed);

			endTurn();
			await session.waitForIdle();

			// The dead-end rescue after a fallback sets no `useSpotlight`.
			const methods = shakeSpy.mock.calls.map(([, options]) => options?.useSpotlight);
			expect(methods.filter(method => method !== undefined)).toEqual([true, false]);
			expect(findEvent("auto_compaction_start", "context-full") !== undefined).toBe(fallsBack);
		});

		it.each([
			{ name: "leaves old answers whole when older tool output frees enough", toolLines: 10_000, trimmed: false },
			{ name: "trims old answers only down to the recovery band", toolLines: 0, trimmed: true },
		])("Spotlight keeps recent output and $name", async ({ toolLines, trimmed }) => {
			useShake({ tokens: 70_000 });
			cfgCompactionMethodOrder.set(session.settings, ["spotlight", "soft"]);
			cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
			const shakeSpy = rankWithStub();

			const recovered = "recovered line\n".repeat(200);
			const recent = "recent output\n".repeat(3_000);
			seedToolResult(recovered, "read", { path: "local://0.log" });
			if (toolLines > 0) seedToolResult("earlier output\n".repeat(toolLines));
			const answers = Array.from(
				{ length: 20 },
				(_, index) => `Answer ${index}: ${"keep the pump driver as it is. ".repeat(250)}`,
			);
			for (const [index, answer] of answers.entries()) {
				sessionManager.appendMessage(userText(`question ${index}`));
				sessionManager.appendMessage(assistant([{ type: "text", text: answer }]));
			}
			seedToolResult(recent);
			syncAgent();
			// The recovery band is 56K. The 40K of earlier output brings 92K below it; without them, answers have to free 15K.
			endTurn({ input: 70_000, output: 1_000, totalTokens: 71_000 });
			await session.waitForIdle();

			const results = branchToolResults().map(result => result.content[0]);
			expect(results[0]).toEqual({ type: "text", text: recovered });
			expect(results.at(-1)).toEqual({ type: "text", text: recent });
			const sent = branchAssistants().flatMap(message =>
				message.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
			);
			const whole = answers.filter(answer => sent.includes(answer)).length;
			expect(whole < answers.length).toBe(trimmed);
			expect(whole).toBeGreaterThan(answers.length / 2);
			expect(shakeSpy).toHaveBeenCalledTimes(1);
			expect(findEvent("auto_compaction_start", "context-full")).toBeUndefined();
		});

		it("Spotlight trims old answers after an overflow until the provider's count fits", async () => {
			useShake({ tokens: 50_000 });
			cfgCompactionMethodOrder.set(session.settings, ["spotlight", "soft"]);
			cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
			session.agent.setModel({ ...SONNET, contextWindow: 64_000 });
			rankWithStub();
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "Earlier work summarized.",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

			// Usage is anchored by timestamp, so the billed turn needs one of its own.
			const now = Date.now();
			for (let index = 0; index < 24; index++) {
				sessionManager.appendMessage(userText(`question ${index}`, now - 100));
				const answer = `Answer ${index}: ${"keep the pump driver as it is. ".repeat(250)}`;
				sessionManager.appendMessage(assistant([{ type: "text", text: answer }], { timestamp: now - 100 }));
			}
			sessionManager.appendMessage(userText("read the log", now - 60));
			// The provider billed 62K for a history that counts less locally, and the unread result adds to that.
			sessionManager.appendMessage(
				assistant([{ type: "toolCall", id: "call_log", name: "bash", arguments: { command: "cat log" } }], {
					stopReason: "toolUse",
					usage: { ...usage, input: 62_000, output: 10, totalTokens: 62_010 },
					timestamp: now - 50,
				}),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "call_log",
				toolName: "bash",
				content: [{ type: "text", text: "pump started again\n".repeat(5_000) }],
				isError: false,
				timestamp: now - 40,
			});
			syncAgent();
			expect(session.getContextUsage()?.tokens).toBeGreaterThan(64_000 + 50_000 * 0.2);

			endTurn(
				{ input: 0, output: 0, totalTokens: 0 },
				{ stopReason: "error", errorMessage: "prompt is too long: 82000 tokens > 64000 maximum" },
			);
			await session.waitForIdle();

			expect(findEvent("auto_compaction_end", "spotlight")).toMatchObject({ willRetry: true });
			expect(findEvent("auto_compaction_start", "context-full")).toBeUndefined();
			expect(session.getContextUsage()?.tokens).toBeLessThan(50_000);
		});

		it.each([
			{ name: "trims old answers until the retry fits", rejected: 76_000, fallsBack: false },
			{ name: "hands over to the next method when it cannot free enough", rejected: 100_000, fallsBack: true },
		])("Spotlight counts the usage of the rejected request and $name", async ({ rejected, fallsBack }) => {
			useShake({ tokens: 50_000 });
			cfgCompactionMethodOrder.set(session.settings, ["spotlight", "soft"]);
			cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
			session.agent.setModel({ ...SONNET, contextWindow: 64_000 });
			const shakeSpy = rankWithStub();
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "Earlier work summarized.",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));
			for (let index = 0; index < 29; index++) {
				sessionManager.appendMessage(userText(`question ${index}`));
				const answer = `Answer ${index}: ${"keep the pump driver as it is. ".repeat(250)}`;
				sessionManager.appendMessage(assistant([{ type: "text", text: answer }]));
			}
			sessionManager.appendMessage(userText("go on"));
			syncAgent();
			// Our own count is below the window: it has never seen the size the provider reports below.
			expect(session.getContextUsage()?.tokens).toBeLessThan(64_000);

			endTurn(
				{ input: rejected, output: 0, totalTokens: rejected },
				{ stopReason: "error", errorMessage: `prompt is too long: ${rejected} tokens > 64000 maximum` },
			);
			await session.waitForIdle();

			const freed = shakeSpy.mock.results.map(result => result.value as Promise<ShakeResult>);
			// The recovery band is 40K.
			expect(rejected - (await freed[0]!).tokensFreed > 41_000).toBe(fallsBack);
			expect(findEvent("auto_compaction_start", "context-full") !== undefined).toBe(fallsBack);
		});

		it("retries when only the last-resort shake frees anything and the window is unknown", async () => {
			useShake({});
			cfgCompactionMethodOrder.set(session.settings, ["spotlight"]);
			session.agent.setModel({ ...SONNET, contextWindow: null });
			rankWithStub();
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			// The model has not read this result, so Spotlight itself has nothing to cut.
			seedToolResult("pump started again\n".repeat(5_000));
			syncAgent();

			endTurn(
				{ input: 70_000, output: 0, totalTokens: 70_000 },
				{ stopReason: "error", errorMessage: "prompt is too long: 70000 tokens > 64000 maximum" },
			);
			await session.waitForIdle();

			expect(branchToolResults()[0]?.content[0]).toMatchObject({ text: expect.stringContaining("shaken") });
			expect(findEvent("auto_compaction_end", "spotlight")).toMatchObject({ willRetry: true });
		});

		// The reserve leaves 170K of the 200K window for the prompt, and Spotlight frees about 75K.
		it.each([
			{ name: "the prompt budget but is over the trigger", trigger: 100_000, rejected: 210_000 },
			{ name: "a trigger inside the reserve", trigger: 190_000, rejected: 255_000 },
		])("retries after Spotlight when the provider's count of the rest fits $name", async ({ trigger, rejected }) => {
			useShake({ tokens: trigger });
			cfgCompactionMethodOrder.set(session.settings, ["spotlight"]);
			const shakeSpy = rankWithStub();
			vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
			vi.spyOn(session.agent, "continue").mockResolvedValue();
			seedToolResult("earlier output\n".repeat(20_000));
			sessionManager.appendMessage(assistant([{ type: "text", text: "Earlier output reviewed." }]));
			sessionManager.appendMessage(userText("tail ".repeat(20_000)));
			syncAgent();

			endTurn(
				{ input: rejected, output: 0, totalTokens: rejected },
				{ stopReason: "error", errorMessage: `prompt is too long: ${rejected} tokens > 200000 maximum` },
			);
			await session.waitForIdle();

			const { tokensFreed } = await (shakeSpy.mock.results[0]!.value as Promise<ShakeResult>);
			expect(rejected - tokensFreed).toBeGreaterThan(Math.min(trigger, 170_000));
			expect(rejected - tokensFreed).toBeLessThan(Math.max(trigger, 170_000));
			expect(findEvent("auto_compaction_end", "spotlight")).toMatchObject({ willRetry: true });
		});

		it.each([
			{ name: "a byte limit", errorMessage: "413 request exceeds the maximum size" },
			// Classified as an overflow too, which the free room in the window contradicts.
			{ name: "a 413 without a reason", errorMessage: "413 status code (no body)" },
		])(
			"Spotlight leaves old answers whole after $name rejects a context below the recovery band",
			async ({ errorMessage }) => {
				useShake({ tokens: 50_000 });
				cfgCompactionMethodOrder.set(session.settings, ["spotlight", "soft"]);
				cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
				session.agent.setModel({ ...SONNET, contextWindow: 64_000 });
				rankWithStub();
				vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
				vi.spyOn(session.agent, "continue").mockResolvedValue();
				seedToolResult("earlier output\n".repeat(1_000));
				const answers = Array.from(
					{ length: 14 },
					(_, index) => `Answer ${index}: ${"keep the pump driver as it is. ".repeat(250)}`,
				);
				// Usage is anchored by timestamp, so the billed turn needs one of its own.
				const now = Date.now();
				for (const [index, answer] of answers.entries()) {
					sessionManager.appendMessage(userText(`question ${index}`, now - 100));
					sessionManager.appendMessage(assistant([{ type: "text", text: answer }], { timestamp: now - 100 }));
				}
				sessionManager.appendMessage(userText("is it running?", now - 60));
				// More than the 16K tail, so some answers are old enough to cut, and less than the 40K recovery band.
				sessionManager.appendMessage(
					assistant([{ type: "text", text: "It is." }], {
						usage: { ...usage, input: 32_000, totalTokens: 32_008 },
						timestamp: now - 50,
					}),
				);
				sessionManager.appendMessage(userText("go on", now - 40));
				syncAgent();

				endTurn({ input: 0, output: 0, totalTokens: 0 }, { stopReason: "error", errorMessage });
				await session.waitForIdle();

				expect(findEvent("auto_compaction_end", "spotlight")).toMatchObject({ willRetry: true });
				expect(branchToolResults()[0]?.content[0]).toMatchObject({
					text: expect.stringContaining("recover: local://"),
				});
				const sent = branchAssistants().flatMap(message =>
					message.content.flatMap(block => (block.type === "text" ? [block.text] : [])),
				);
				expect(answers.filter(answer => !sent.includes(answer))).toEqual([]);
			},
		);

		it.each([
			{
				name: "an overflow",
				turnUsage: { input: 0, output: 0, totalTokens: 0 },
				extra: { stopReason: "error", errorMessage: "prompt is too long: 65000 tokens > 64000 maximum" },
			},
			{
				name: "an incomplete reply",
				turnUsage: { input: 64_000, output: 0, totalTokens: 64_000 },
				extra: { stopReason: "length" },
			},
		] as const)(
			"Spotlight counts what shake freed before it when it trims old answers after $name",
			async ({ turnUsage, extra }) => {
				useShake({ tokens: 50_000 });
				cfgCompactionMethodOrder.set(session.settings, ["shake", "spotlight", "soft"]);
				cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
				session.agent.setModel({ ...SONNET, contextWindow: 64_000 });
				const shakeSpy = rankWithStub();
				vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
				vi.spyOn(session.agent, "continue").mockResolvedValue();

				// Shake frees about 10K here, which leaves the 64K context above the 50K trigger.
				seedToolResult("earlier output\n".repeat(2_500));
				const now = Date.now();
				for (let index = 0; index < 26; index++) {
					sessionManager.appendMessage(userText(`question ${index}`, now - 100));
					const answer = `Answer ${index}: ${"keep the pump driver as it is. ".repeat(250)}`;
					sessionManager.appendMessage(assistant([{ type: "text", text: answer }], { timestamp: now - 100 }));
				}
				sessionManager.appendMessage(userText("is it running?", now - 60));
				sessionManager.appendMessage(
					assistant([{ type: "text", text: "It is." }], {
						usage: { ...usage, input: 64_000, output: 0, totalTokens: 64_000 },
						timestamp: now - 50,
					}),
				);
				sessionManager.appendMessage(userText("go on", now - 40));
				syncAgent();

				endTurn(turnUsage, extra);
				await session.waitForIdle();

				expect(shakeSpy.mock.calls.map(([, options]) => options?.useSpotlight)).toEqual([false, true]);
				expect(findEvent("auto_compaction_end", "spotlight")).toMatchObject({ willRetry: true });
				expect(findEvent("auto_compaction_start", "context-full")).toBeUndefined();
				// The recovery band is 40K, and one answer is about 2K.
				const tokens = session.getContextUsage()?.tokens;
				expect(tokens).toBeLessThan(41_000);
				expect(tokens).toBeGreaterThan(36_000);
			},
		);

		it("keeps the unread parallel batch in the next request when Spotlight falls back to soft compaction", async () => {
			useShake({ tokens: 10_000 });
			cfgCompactionMethodOrder.set(session.settings, ["spotlight", "soft"]);
			cfgCompactionSpotlightTargetTokens.set(session.settings, 1_000);
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			rankWithStub();
			vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "Earlier work summarized.",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));

			seedToolResult("earlier output\n".repeat(1_000));
			sessionManager.appendMessage(assistant([{ type: "text", text: "Earlier output reviewed." }]));
			syncAgent();

			// The second result alone exceeds Spotlight's 4K protected tail, but both fit after the summary.
			const outputs = { first: "first batch output\n".repeat(250), second: "second batch output\n".repeat(1_000) };
			session.agent.setTools([
				{
					name: "inspect",
					label: "Inspect",
					description: "Inspect one source.",
					parameters: type({ source: "'first' | 'second'" }),
					async execute(_id, { source }) {
						return { content: [{ type: "text", text: source === "first" ? outputs.first : outputs.second }] };
					},
				},
			]);
			const mock = createMockModel({
				responses: [
					{
						content: [
							{ type: "toolCall", id: "batch-first", name: "inspect", arguments: { source: "first" } },
							{ type: "toolCall", id: "batch-second", name: "inspect", arguments: { source: "second" } },
						],
						stopReason: "toolUse",
						usage: { input: 12_000 },
					},
					{ content: ["Both sources reviewed."] },
				],
			});
			const received: ToolResultMessage[][] = [];
			session.agent.streamFn = (model, context, options) => {
				received.push(context.messages.filter(message => message.role === "toolResult"));
				return mock.stream(model, context, options);
			};

			await session.prompt("Inspect both sources.");
			await session.waitForIdle();

			const batch = received[1]?.filter(result => result.toolCallId.startsWith("batch-"));
			expect(batch?.map(result => result.toolCallId)).toEqual(["batch-first", "batch-second"]);
			expect(batch?.[0]?.content).toEqual([{ type: "text", text: outputs.first }]);
			expect(batch?.[1]?.content).toEqual([{ type: "text", text: outputs.second }]);
			expect(findEvent("auto_compaction_start", "spotlight")).toMatchObject({ reason: "threshold" });
			expect(findEvent("auto_compaction_start", "context-full")).toMatchObject({ reason: "threshold" });
		});

		it("counts pre-shake prune savings when deciding whether to fall back to context-full", async () => {
			useShake({ tokens: 76384, percent: -1 });
			cfgCompactionDropUseless.set(session.settings, true);
			const now = Date.now();
			sessionManager.appendMessage({
				role: "user",
				content: "Investigate every module of the project.",
				timestamp: now - 200,
			});
			const bigCallId = "call-big-useless-for-shake";
			sessionManager.appendMessage(
				assistant([{ type: "toolCall", id: bigCallId, name: "grep", arguments: { pattern: "TODO" } }], {
					stopReason: "toolUse",
					timestamp: now - 180,
				}),
			);
			sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: bigCallId,
				toolName: "grep",
				content: [{ type: "text", text: "match line\n".repeat(20000) }],
				isError: false,
				useless: true,
				timestamp: now - 170,
			});
			syncAgent();
			const shakeSpy = shakeResult(100);

			endTurn({ input: 5000, output: 1000, cacheRead: 85000, totalTokens: 91000 }, { timestamp: now });
			await session.waitForIdle();

			expect(shakeSpy).toHaveBeenCalledTimes(1);
			expect(findEvent("auto_compaction_start", "context-full")).toBeUndefined();
		});

		it("falls back after pre-prompt shake when the floored stored conversation remains over threshold", async () => {
			useShake({ tokens: 8_000 });
			cfgCompactionKeepRecentTokens.set(session.settings, 1);
			const seedUser: AgentMessage = userText("seed", Date.now() - 2);
			const seedAssistant = assistant([{ type: "text", text: "alpha beta gamma delta epsilon ".repeat(3_000) }], {
				usage: { ...usage, input: 1_000, output: 10, totalTokens: 1_010 },
				timestamp: Date.now() - 1,
			});
			sessionManager.appendMessage(seedUser);
			sessionManager.appendMessage(seedAssistant);
			session.agent.replaceMessages([seedUser, seedAssistant]);
			const shakeSpy = shakeResult(10);
			const compactSpy = vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
				summary: "pre-prompt shake fallback compacted",
				shortSummary: undefined,
				firstKeptEntryId: preparation.firstKeptEntryId,
				tokensBefore: preparation.tokensBefore,
				details: {},
			}));
			vi.spyOn(session.agent, "prompt").mockImplementation(async () => {});
			expect(session.getContextUsage({ contextWindow: 200_000 })?.tokens).toBe(1_000);

			await session.prompt("small pending prompt", { skipCompactionCheck: true });

			expect(shakeSpy).toHaveBeenCalledTimes(1);
			expect(compactSpy).toHaveBeenCalled();
			expect(findEvent("auto_compaction_start", "context-full")).toBeDefined();
		});
	});

	it("keeps the in-flight tool call and lowers context usage when shaking mid-turn", async () => {
		seedToolResult("X".repeat(20_000));
		appendRecentProtectedTail();
		syncAgent();
		const toolEntered = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		session.agent.setTools([
			{
				name: "block",
				label: "Block",
				description: "Blocks until released",
				parameters: type({}),
				async execute() {
					toolEntered.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: "released" }] };
				},
			},
		]);
		session.agent.streamFn = createMockModel({
			responses: [
				{
					content: [{ type: "toolCall", id: "call_block", name: "block", arguments: {} }],
					stopReason: "toolUse",
					usage: { cacheRead: 50_000 },
				},
				{ content: ["done"], stopReason: "stop", usage: { cacheRead: 1_000 } },
			],
		}).stream;

		const run = session.prompt("continue");
		await toolEntered.promise;
		expect(session.getContextUsage()?.tokens).toBe(50_000);
		const result = await session.shake("elide");
		expect(result.tokensFreed).toBeGreaterThan(0);
		expect(session.getContextUsage()?.tokens).toBe(50_000 - result.tokensFreed);
		releaseTool.resolve();
		await run;

		const messages = convertToLlm(session.agent.state.messages, SONNET);
		const blockCall = messages.findIndex(
			message =>
				message.role === "assistant" &&
				message.content.some(block => block.type === "toolCall" && block.id === "call_block"),
		);
		expect(blockCall).toBeGreaterThan(-1);
		expect(messages[blockCall + 1]).toMatchObject({ role: "toolResult", toolCallId: "call_block" });
	});

	it("drops an earlier turn's unpaired tool call from a rebuild while the next turn streams", async () => {
		const staleUser = userText("start", Date.now() - 2);
		const staleAssistant = assistant(
			[{ type: "toolCall", id: "call_stale", name: "bash", arguments: { command: "ls" } }],
			{ stopReason: "toolUse", timestamp: Date.now() - 1 },
		);
		sessionManager.appendMessage(staleUser);
		sessionManager.appendMessage(staleAssistant);
		session.agent.replaceMessages([staleUser, staleAssistant]);
		const promptRecorded = Promise.withResolvers<void>();
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "user") promptRecorded.resolve();
		});
		session.agent.streamFn = createMockModel({
			responses: [{ content: ["done"], stopReason: "stop", delayMs: 5_000 }],
		}).stream;

		const run = session.prompt("continue");
		await promptRecorded.promise;
		expect(session.agent.state.isStreaming).toBe(true);
		const rebuilt = session.buildDisplaySessionContext().messages;
		await session.abort();
		await run.catch(() => undefined);

		expect(JSON.stringify(rebuilt)).not.toContain("call_stale");
	});
});

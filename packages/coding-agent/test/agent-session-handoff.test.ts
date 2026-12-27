import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentOptions, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Message, Model } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModel, type MockModelOptions } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import {
	type ExtensionFactory,
	ExtensionRunner,
	loadExtensionFromFactory,
	loadExtensions,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { DEFAULT_COMPACTION_METHOD_ORDER } from "@oh-my-pi/pi-coding-agent/session/compaction";
import { IDLE_COMPACTION_MARKER_MESSAGE_TYPE } from "../src/session/compaction/labels";
import {
	cfgCompactionEnabled,
	cfgCompactionHandoffSaveToDisk,
	cfgCompactionIdleMethodOrder,
	cfgCompactionMethodOrder,
	cfgCompactionNumberCheck,
} from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { fileToolSession } from "./helpers/Ucodingagen24";

const HANDOFF_SECRET = "HANDOFF_SECRET_TOKEN_12345";
const HANDOFF_ARTIFACTS = new Bun.Glob("**/handoff-*.md");
const UNRENDERABLE_SNAPCOMPACT_TEXT = "\u{378}".repeat(10);
const HANDOFF_TEXT = "## Goal\nContinue from here";
const BASE_SETTINGS = {
	"compaction.enabled": true,
	"compaction.autoContinue": false,
	"compaction.asyncEnabled": false,
	"compaction.keepRecentTokens": 1,
};

const usage = (input: number, output: number): AssistantMessage["usage"] => ({
	input,
	output,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: input + output,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
});

const userMessage = (text: string, timestamp = Date.now()): Message => ({
	role: "user",
	content: [{ type: "text", text }],
	timestamp,
});

function assistantMessage(
	from: Model,
	content: AssistantMessage["content"],
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: from.api,
		provider: from.provider,
		model: from.id,
		stopReason: "stop",
		usage: usage(1, 1),
		timestamp: Date.now(),
		...extra,
	};
}

interface BuildOptions {
	agent?: AgentOptions;
	settings?: Record<string, unknown>;
	/** History appended after construction; defaults to a seed user/assistant exchange. */
	seed?: Message[];
	config?: Partial<AgentSessionConfig>;
}

describe("AgentSession handoff", () => {
	// The registry's bundled-model load dominates setup; the auth store and model never change.
	let sharedDir: TempDir;
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;

	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let events: AgentSessionEvent[];
	let obfuscator: SecretObfuscator;

	/** One loop turn lets post-turn maintenance schedule its task; `waitForIdle()` drains it. */
	async function drainMaintenance(): Promise<void> {
		await Bun.sleep(0);
		await session.waitForIdle();
	}

	function build({ agent, settings, seed, config }: BuildOptions = {}): void {
		events = [];
		session = new AgentSession({
			agent: new Agent({
				convertToLlm: compactionModule.defaultConvertToLlm,
				...agent,
				initialState: { model, systemPrompt: ["Test"], tools: [], messages: [], ...agent?.initialState },
			}),
			sessionManager,
			settings: Settings.isolated({ ...BASE_SETTINGS, ...settings }),
			modelRegistry,
			obfuscator,
			...config,
		});
		session.subscribe(event => {
			events.push(event);
		});
		const history = seed ?? [
			userMessage("seed", Date.now() - 2),
			assistantMessage(model, [{ type: "text", text: "seed response" }], {
				usage: usage(16, 8),
				timestamp: Date.now() - 1,
			}),
		];
		for (const message of history) sessionManager.appendMessage(message);
	}

	/** Replace the session with a fresh one; `extension` installs a real extension runner. */
	async function rebuild({ extension, ...options }: BuildOptions & { extension?: ExtensionFactory } = {}) {
		await session.dispose();
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		if (extension) {
			const { runtime } = await loadExtensions([], tempDir.path());
			const cwd = tempDir.path();
			const loaded = await loadExtensionFromFactory(extension, cwd, new EventBus(), runtime, "test-extension");
			const extensionRunner = new ExtensionRunner([loaded], runtime, cwd, sessionManager, modelRegistry);
			options.config = { ...options.config, extensionRunner };
		}
		build(options);
	}

	function useMock(responses: MockModelOptions["responses"]): MockModel {
		const mock = createMockModel({ responses });
		session.agent.streamFn = mock.stream;
		session.agent.getApiKey = () => "test-key";
		return mock;
	}

	function mockHandoff(text = HANDOFF_TEXT) {
		return vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue(text);
	}

	/** Handoff generation that stays pending until `document` settles or its request signal aborts. */
	function pendingHandoff() {
		const started = Promise.withResolvers<void>();
		const document = Promise.withResolvers<string>();
		const spy = vi
			.spyOn(compactionModule, "generateHandoffFromContext")
			.mockImplementation((_context, _model, options) => {
				started.resolve();
				options.streamOptions.signal?.addEventListener("abort", () => document.reject(new Error("aborted")), {
					once: true,
				});
				return document.promise;
			});
		return { started: started.promise, document, spy };
	}

	function mockPreparation(
		overrides: Partial<compactionModule.CompactionPreparation> = {},
	): compactionModule.CompactionPreparation {
		const firstKeptEntryId = sessionManager.getBranch().at(-1)?.id;
		if (!firstKeptEntryId) throw new Error("Expected seeded history");
		const preparation: compactionModule.CompactionPreparation = {
			firstKeptEntryId,
			messagesToSummarize: [userMessage("old", 1)],
			turnPrefixMessages: [],
			recentMessages: [],
			isSplitTurn: false,
			tokensBefore: 100,
			fileOps: { read: new Set(), written: new Set(), edited: new Set() },
			settings: compactionModule.DEFAULT_COMPACTION_SETTINGS,
			...overrides,
		};
		vi.spyOn(compactionModule, "prepareCompaction").mockReturnValue(preparation);
		return preparation;
	}

	function mockCompact(summary: string, extra: Partial<compactionModule.CompactionResult> = {}) {
		return vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
			summary,
			shortSummary: undefined,
			firstKeptEntryId: preparation.firstKeptEntryId,
			tokensBefore: preparation.tokensBefore,
			details: {},
			...extra,
		}));
	}

	function lastCompaction() {
		const entry = sessionManager.getBranch().findLast(e => e.type === "compaction");
		if (entry?.type !== "compaction") throw new Error("Expected a compaction entry");
		return entry;
	}

	const hasCompaction = () => sessionManager.getBranch().some(entry => entry.type === "compaction");
	const countEvents = (eventType: AgentSessionEvent["type"]) => events.filter(e => e.type === eventType).length;

	beforeAll(async () => {
		sharedDir = TempDir.createSync("pi-handoff-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "testauth.db"));
		authStorage.keys.setRuntime("anthropic", "test-key");
		authStorage.keys.setRuntime("openai", "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
	});

	afterAll(async () => {
		authStorage.close();
		await sharedDir.remove().catch(() => {});
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-handoff-");
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		obfuscator = new SecretObfuscator([{ type: "plain", content: HANDOFF_SECRET }]);
		build();
	});

	afterEach(async () => {
		await session?.dispose();
		await tempDir.remove().catch(() => {});
		vi.restoreAllMocks();
	});

	it.each([
		["a Goal-first document", HANDOFF_TEXT],
		["a Goal section after a title line", `# Handoff\n\n${HANDOFF_TEXT}`],
	])("commits %s as a persisted in-place compaction", async (_label, handoffText) => {
		const { sessionFile, sessionId } = session;
		const spy = mockHandoff(handoffText);

		const result = await session.compact(undefined, { mode: "handoff" });
		await drainMaintenance();

		expect(spy).toHaveBeenCalledTimes(1);
		expect(result.summary).toContain(handoffText);
		expect(session.sessionFile).toBe(sessionFile);
		expect(session.sessionId).toBe(sessionId);
		expect(sessionManager.getBranch().at(-1)?.type).toBe("compaction");
		expect(lastCompaction().summary).toContain(handoffText);
		expect(session.agent.state.messages.some(message => message.role === "compactionSummary")).toBe(true);
		expect(await Bun.file(sessionFile!).text()).toContain(JSON.stringify(handoffText));
		expect(countEvents("auto_compaction_start")).toBe(0);
		expect(countEvents("auto_compaction_end")).toBe(0);
	});

	it("marks only applied edits as modified in the handoff, including a partially rejected batch", async () => {
		const tools = fileToolSession(tempDir.path(), Settings.isolated({ "edit.mode": "sloppy" }));
		session.agent.setTools([new ReadTool(tools), new EditTool(tools, "sloppy")]);
		for (const file of ["one.txt", "two.txt", "three.txt"]) await Bun.write(tempDir.join(file), "old\n");
		const edit = (input: string) => ({ type: "toolCall" as const, name: "edit", arguments: { input } });
		useMock([
			{ content: [{ type: "toolCall", name: "read", arguments: { path: "one.txt:1" } }] },
			{ content: [edit("@@:open one.txt\n@@:find\nold\n@@:rep\nnew")] },
			{
				content: [
					edit("@@:open two.txt\n@@:find\nold\n@@:rep\nnew\n@@:open three.txt\n@@:find\nmissing\n@@:rep\nnew"),
				],
			},
			{ content: ["Done"] },
		]);
		await session.prompt("Update the files");
		mockHandoff();
		const result = await session.compact(undefined, { mode: "handoff" });
		expect(result.summary).toContain("one.txt (RW)");
		expect(result.summary).toContain("two.txt (Write)");
		expect(lastCompaction().details).toEqual({ readFiles: [], modifiedFiles: ["one.txt", "two.txt"] });
	});

	it("lists a wrapped direct edit path once, by its file name, in the handoff", async () => {
		const tools = fileToolSession(tempDir.path(), Settings.isolated({ "edit.mode": "replace" }));
		session.agent.setTools([new EditTool(tools, "replace")]);
		await Bun.write(tempDir.join("one.txt"), "old\n");
		const args = { path: "[one.txt]", old_string: "old", new_string: "new" };
		useMock([{ content: [{ type: "toolCall", name: "edit", arguments: args }] }, { content: ["Done"] }]);
		await session.prompt("Update the file");
		expect(await Bun.file(tempDir.join("one.txt")).text()).toBe("new\n");
		mockHandoff();
		await session.compact(undefined, { mode: "handoff" });
		expect(lastCompaction().details).toEqual({ readFiles: [], modifiedFiles: ["one.txt"] });
	});

	it("records deleted files and both ends of a move in the handoff even without changed lines", async () => {
		const tools = fileToolSession(tempDir.path(), Settings.isolated({ "edit.mode": "apply_patch" }));
		session.agent.setTools([new EditTool(tools, "apply_patch")]);
		await Bun.write(tempDir.join("old.txt"), "old\n");
		await Bun.write(tempDir.join("obsolete.txt"), "");
		const input =
			"*** Begin Patch\n*** Update File: old.txt\n*** Move to: new.txt\n*** Delete File: obsolete.txt\n*** End Patch";
		useMock([{ content: [{ type: "toolCall", name: "edit", arguments: { input } }] }, { content: ["Done"] }]);
		await session.prompt("Move and remove the files");
		mockHandoff();
		await session.compact(undefined, { mode: "handoff" });
		expect(lastCompaction().details).toEqual({
			readFiles: [],
			modifiedFiles: ["new.txt", "obsolete.txt", "old.txt"],
		});
	});

	it("applies the handoff before the next tool-loop request without losing its result or queued input", async () => {
		cfgCompactionEnabled.set(session.settings, false);
		const toolStarted = Promise.withResolvers<void>();
		const releaseTool = Promise.withResolvers<void>();
		const text = "## Goal\nContinue from the checkpoint";
		const lateResult = "result completed after the handoff snapshot";
		const mock = useMock([
			{ content: [{ type: "toolCall", name: "checkpoint", arguments: {} }] },
			{ content: ["Checkpoint processed"] },
			{ content: ["Follow-up completed"] },
		]);
		session.agent.setTools([
			{
				name: "checkpoint",
				label: "Checkpoint",
				description: "Read the checkpoint",
				parameters: type({}),
				async execute() {
					toolStarted.resolve();
					await releaseTool.promise;
					return { content: [{ type: "text", text: lateResult }], details: undefined };
				},
			},
		]);
		const { started, document } = pendingHandoff();

		const run = session.prompt("Read the checkpoint");
		try {
			await toolStarted.promise;
			const compaction = session.compact(undefined, { mode: "handoff" });
			await started;
			// Dispatching a follow-up while the summary is still running must not wait for it.
			await session.prompt("Continue with the queued request", { streamingBehavior: "followUp" });

			const ready = Promise.withResolvers<void>();
			const waitForIdle = session.waitForIdle.bind(session);
			vi.spyOn(session, "waitForIdle").mockImplementationOnce(() => {
				ready.resolve();
				return waitForIdle();
			});
			document.resolve(text);
			await ready.promise;
			expect(hasCompaction()).toBe(false);
			releaseTool.resolve();
			await compaction;
			await run;

			const nextRequest = JSON.stringify(mock.calls[1]?.context.messages);
			expect(nextRequest).toContain("Continue from the checkpoint");
			expect(nextRequest).toContain(lateResult);
			expect(JSON.stringify(mock.calls[2]?.context.messages)).toContain("Continue with the queued request");
			const compactionIndex = sessionManager.getBranch().findIndex(entry => entry.type === "compaction");
			expect(compactionIndex).toBeGreaterThan(0);
			expect(JSON.stringify(sessionManager.getBranch().slice(0, compactionIndex))).toContain(lateResult);
		} finally {
			releaseTool.resolve();
			document.resolve(text);
			await run;
		}
	});

	it("discards a completed handoff when the conversation was cleared during generation", async () => {
		const { started, document } = pendingHandoff();
		const compaction = session.compact(undefined, { mode: "handoff" });
		await started;
		await session.resetSessionContext();
		document.resolve("## Goal\nDo not restore this cleared conversation");

		await expect(compaction).rejects.toThrow("Conversation changed while compacting");
		expect(session.messages).toEqual([]);
		expect(hasCompaction()).toBe(false);
	});

	it("masks custom instructions and keeps the echoed secret masked in the handoff", async () => {
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const spy = mockHandoff(`## Goal\nKeep ${placeholder}`);

		const result = await session.compact(`preserve ${HANDOFF_SECRET}`, { mode: "handoff" });

		// Instructions are obfuscated and appended as the trailing context message.
		const trailingText = JSON.stringify(spy.mock.calls[0]?.[0].messages.at(-1)?.content);
		expect(trailingText).toContain(`preserve ${placeholder}`);
		expect(trailingText).not.toContain(HANDOFF_SECRET);
		expect(result.summary).toContain(`Keep ${placeholder}`);
		expect(result.summary).not.toContain(HANDOFF_SECRET);
		expect(lastCompaction().summary).toContain(`Keep ${placeholder}`);
		expect(lastCompaction().summary).not.toContain(HANDOFF_SECRET);
	});

	it("obfuscates the previous summary and snapcompact archive text but preserves opaque replay data", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["soft"]);
		const placeholder = obfuscator.obfuscate(HANDOFF_SECRET);
		const replaySlot = { replacementHistory: [{ role: "user", content: `history ${HANDOFF_SECRET}` }] };
		mockPreparation({
			previousSummary: `summary ${HANDOFF_SECRET}`,
			previousPreserveData: {
				openaiRemoteCompaction: replaySlot,
				[snapcompact.PRESERVE_KEY]: {
					frames: [],
					totalChars: 32,
					truncatedChars: 0,
					text: `archived ${HANDOFF_SECRET}`,
					textHead: `head ${HANDOFF_SECRET}`,
					withoutThinking: {
						summary: `variant summary ${HANDOFF_SECRET}`,
						archive: { frames: [], totalChars: 16, truncatedChars: 0, text: `variant ${HANDOFF_SECRET}` },
					},
				},
			},
		});
		const compactSpy = mockCompact("new summary");

		await session.compact();

		const call = compactSpy.mock.calls[0]?.[0];
		expect(call?.previousSummary).toBe(`summary ${placeholder}`);
		const preserve = call?.previousPreserveData;
		if (!preserve) throw new Error("Expected previousPreserveData");
		// Archive plaintext migrated into the summary prompt is redacted, no-reasoning variant included.
		const archive = snapcompact.getPreservedArchive(preserve)!;
		expect(archive.text).toBe(`archived ${placeholder}`);
		expect(archive.textHead).toBe(`head ${placeholder}`);
		expect(archive.withoutThinking?.summary).toBe(`variant summary ${placeholder}`);
		expect(archive.withoutThinking?.archive.text).toBe(`variant ${placeholder}`);
		expect(JSON.stringify(preserve[snapcompact.PRESERVE_KEY])).not.toContain(HANDOFF_SECRET);
		// Opaque replay state keeps its reference: rewriting it would corrupt OpenAI remote compaction.
		expect(preserve.openaiRemoteCompaction).toBe(replaySlot);
	});

	describe("with a transcript snapcompact cannot render", () => {
		beforeEach(() => {
			mockPreparation({
				messagesToSummarize: [userMessage(UNRENDERABLE_SNAPCOMPACT_TEXT.repeat(100), 1)],
				settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "snapcompact" },
			});
		});

		it("does not call the LLM summarizer when manual snapcompact preflight fails", async () => {
			const compactSpy = vi.spyOn(compactionModule, "compact").mockRejectedValue(new Error("429 quota exhausted"));

			await expect(session.compact(undefined, { mode: "snapcompact" })).rejects.toThrow(
				"snapcompact cannot render this conversation",
			);
			expect(compactSpy).not.toHaveBeenCalled();
		});

		it("advances from auto snapcompact to soft compaction", async () => {
			cfgCompactionMethodOrder.set(session.settings, ["snapcompact", "soft"]);
			cfgCompactionIdleMethodOrder.set(session.settings, ["snapcompact", "soft"]);
			const compactSpy = mockCompact("compacted");

			await session.runIdleCompaction();

			expect(compactSpy).toHaveBeenCalled();
			expect(events).toContainEqual({ type: "auto_compaction_start", reason: "idle", action: "snapcompact" });
			const end = events.find(e => e.type === "auto_compaction_end" && e.action === "context-full");
			expect(end).toBeDefined();
			expect(end).not.toHaveProperty("errorMessage", expect.anything());
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "notice",
					source: "compaction",
					message: expect.stringMatching(
						/^snapcompact disabled: no installed font covers the whole transcript.*trying the next preferred compaction method\./s,
					),
				}),
			);
		});
	});

	it.each(["compact", "runIdleCompaction"] as const)(
		"strips hook-supplied snapcompact data when persisting context-full compaction via %s",
		async method => {
			const promptCacheKey = "inherited-parent-cache";
			await rebuild({
				agent: { promptCacheKey },
				settings: { "compaction.methodOrder": ["soft"], "compaction.idleMethodOrder": ["soft"] },
				extension: pi => {
					pi.on("session.compacting", () => ({
						preserveData: {
							otherState: "keep-me",
							[snapcompact.PRESERVE_KEY]: { frames: [], totalChars: 0, truncatedChars: 0 },
						},
					}));
				},
			});
			mockPreparation({ settings: { ...compactionModule.DEFAULT_COMPACTION_SETTINGS, strategy: "context-full" } });
			const compactSpy = mockCompact("context-full summary", { preserveData: { resultState: "keep-result" } });

			await session[method]();

			expect(compactSpy).toHaveBeenCalledTimes(1);
			expect(compactSpy.mock.calls[0]?.[5]?.promptCacheKey).toBe(promptCacheKey);
			expect(lastCompaction().preserveData).toEqual({ otherState: "keep-me", resultState: "keep-result" });
		},
	);

	describe("pre-prompt context-full checks", () => {
		async function rebuildOpenAI(
			responses: MockModelOptions["responses"],
			options: {
				seed?: (mock: MockModel) => Message[];
				systemPrompt?: string[];
				settings?: Record<string, unknown>;
			},
		): Promise<MockModel> {
			const mock = createMockModel({ id: "gpt-5.5", provider: "openai", contextWindow: 10_000, responses });
			const history = options.seed?.(mock) ?? [];
			await rebuild({
				agent: {
					getApiKey: () => "test-key",
					streamFn: mock.stream,
					initialState: { model: mock, systemPrompt: options.systemPrompt ?? ["Test"], messages: history },
				},
				seed: history,
				settings: {
					"compaction.methodOrder": ["soft"],
					"compaction.thresholdTokens": 8_000,
					"contextPromotion.enabled": false,
					...options.settings,
				},
			});
			return mock;
		}

		it("stay aligned with provider-anchored usage", async () => {
			const mock = await rebuildOpenAI([{ content: ["ok"], stopReason: "stop", usage: usage(1_005, 20) }], {
				seed: openai => [
					userMessage("seed"),
					assistantMessage(
						openai,
						[
							{
								type: "thinking",
								thinking: "short reasoning",
								thinkingSignature: JSON.stringify({
									id: "rs_repro",
									type: "reasoning",
									content: [],
									encrypted_content: "blob ".repeat(30_000),
									summary: [],
								}),
							},
							{ type: "text", text: "done" },
						],
						{ usage: usage(1_000, 10) },
					),
				],
			});
			const compactSpy = mockCompact("pre-prompt compacted");

			expect(session.getContextUsage({ contextWindow: 10_000 })).toMatchObject({
				tokens: 1_000,
				contextWindow: 10_000,
				percent: 10,
			});
			await session.prompt("small pending prompt");

			expect(compactSpy).not.toHaveBeenCalled();
			expect(countEvents("auto_compaction_start")).toBe(0);
			expect(mock.calls).toHaveLength(1);
		});

		it("floor by the stored conversation when provider usage is deflated", async () => {
			// ~20k tokens of compressible text (what a before_provider_request hook like Headroom
			// shrinks), but the provider billed only ~1k prompt tokens — compaction MUST still fire.
			const bulkText = "alpha beta gamma delta epsilon ".repeat(3_000);
			await rebuildOpenAI([{ content: ["ok"], stopReason: "stop" }], {
				seed: openai => [
					userMessage("seed"),
					assistantMessage(openai, [{ type: "text", text: bulkText }], { usage: usage(1_000, 10) }),
				],
			});
			const compactSpy = mockCompact("pre-prompt compacted");

			// Display keeps the provider-anchored usage; only the compaction decision takes the floor.
			expect(session.getContextUsage({ contextWindow: 10_000 })?.tokens).toBe(1_000);
			await session.prompt("small pending prompt");

			expect(compactSpy).toHaveBeenCalled();
		});

		it("do not double-count unchanged non-message tokens", async () => {
			const mock = await rebuildOpenAI(
				[
					{ content: ["seed response"], stopReason: "stop", usage: usage(8_500, 10) },
					{ content: ["ok"], stopReason: "stop" },
				],
				{
					systemPrompt: ["expanded system prompt ".repeat(30_000)],
					settings: { "compaction.enabled": false, "compaction.thresholdTokens": 9_500 },
				},
			);
			await session.prompt("seed prompt");
			expect(mock.calls).toHaveLength(1);
			cfgCompactionEnabled.set(session.settings, true);
			const compactSpy = mockCompact("pre-prompt compacted");

			await session.prompt("small pending prompt");
			await drainMaintenance();

			expect(compactSpy).not.toHaveBeenCalled();
			expect(countEvents("auto_compaction_start")).toBe(0);
			expect(mock.calls).toHaveLength(2);
		});
	});

	it("records the number check on the handoff compaction entry when compaction.numberCheck is on", async () => {
		cfgCompactionNumberCheck.set(session.settings, true);
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async (_context, _model, options) => {
			if (!options.numberCheck) throw new Error("Expected the number check to be enabled");
			// The writer's fix reply fails, so the fabricated count is blanked.
			return options.numberCheck.verify(
				"## Goal\n- 9731 files left",
				new compactionModule.SeenNumbers([]),
				async () => undefined,
			);
		});

		const result = await session.compact(undefined, { mode: "handoff" });
		const compaction = sessionManager.getBranch().at(-1);

		expect(result.summary).toContain("## Goal\n- ? files left");
		expect(result.details).toMatchObject({ numberCheck: { unseenNumbers: ["9731"], blanked: ["9731"] } });
		if (compaction?.type !== "compaction") throw new Error("Expected handoff compaction entry");
		expect(compaction.summary).toContain("- ? files left");
		expect(compaction.details).toMatchObject({ numberCheck: { unseenNumbers: ["9731"], blanked: ["9731"] } });
	});

	it.each([
		["after a final yield", ["handoff", "soft"], true],
		["when the method order is empty", [], false],
	])("does not run auto maintenance %s", async (_label, methodOrder, yielded) => {
		await rebuild({
			settings: {
				"compaction.methodOrder": methodOrder,
				"compaction.thresholdPercent": 1,
				"contextPromotion.enabled": false,
			},
		});
		const callId = "call_yield_done";
		const message = assistantMessage(
			model,
			yielded
				? [{ type: "toolCall", id: callId, name: "yield", arguments: { data: { done: true } } }]
				: [{ type: "text", text: "maintenance trigger" }],
			{ stopReason: yielded ? "toolUse" : "stop", usage: usage(10_000, 1_000) },
		);
		session.agent.emitExternalEvent({ type: "message_end", message });
		if (yielded) {
			session.agent.emitExternalEvent({
				type: "tool_execution_end",
				toolCallId: callId,
				toolName: "yield",
				result: {
					content: [{ type: "text", text: "Result submitted." }],
					details: { status: "success", data: { done: true } },
				},
				isError: false,
			});
		}
		session.agent.emitExternalEvent({ type: "agent_end", messages: [message] });
		await drainMaintenance();

		expect(countEvents("auto_compaction_start")).toBe(0);
		expect(countEvents("auto_compaction_end")).toBe(0);
	});

	it("restores default methods when enabling auto-compaction from an empty order", () => {
		cfgCompactionMethodOrder.set(session.settings, []);
		expect(session.autoCompactionEnabled).toBe(false);

		session.setAutoCompactionEnabled(true);

		expect(cfgCompactionMethodOrder.get(session.settings)).toEqual(DEFAULT_COMPACTION_METHOD_ORDER);
		expect(session.autoCompactionEnabled).toBe(true);
	});

	// With auto-continue on, a terminal text answer still never continues after compaction:
	// the run must end, or RPC hosts wait forever for the prompt's `prompt_result`.
	it.each([false, true])(
		"completes a threshold auto-handoff after a final answer and ends the run (autoContinue=%p)",
		async autoContinue => {
			const extensionAgentEnds: string[] = [];
			await rebuild({
				settings: {
					"compaction.autoContinue": autoContinue,
					"compaction.methodOrder": ["handoff", "soft"],
					"compaction.thresholdPercent": 1,
					"contextPromotion.enabled": false,
				},
				extension: pi => {
					pi.on("agent_end", event => {
						extensionAgentEnds.push(event.type);
					});
				},
			});
			const mock = useMock([{ content: ["maintenance trigger"], stopReason: "stop", usage: usage(190_000, 1_000) }]);
			const spy = mockHandoff();

			await session.prompt("Trigger threshold handoff");
			await session.waitForRunEnd();

			expect(mock.calls).toHaveLength(1);
			expect(spy).toHaveBeenCalledTimes(1);
			expect(extensionAgentEnds).toEqual(["agent_end"]);
			const endEvents = events.filter(event => event.type === "auto_compaction_end");
			expect(endEvents).toEqual([expect.objectContaining({ action: "handoff", aborted: false })]);
			expect(endEvents[0]).not.toMatchObject({ errorMessage: expect.any(String) });
			expect(sessionManager.getEntries().filter(entry => entry.type === "compaction")).toHaveLength(1);
			expect(events.filter(event => event.type === "agent_end" || event.type === "agent_pause")).toEqual([
				expect.objectContaining({ type: "agent_end" }),
			]);
		},
	);

	it("generates the handoff over the live prompt prefix, cache-routed to the main conversation", async () => {
		// The live loop routes on the agent's promptCacheKey, so handoff must reuse it rather
		// than this.sessionId — otherwise sessions built with a distinct key cold-miss the cache.
		await rebuild({
			agent: { promptCacheKey: "shared-cache-key", sessionId: "provider-session-id" },
			settings: { "compaction.enabled": false },
		});
		useMock([{ content: ["normal response"] }]);

		await session.prompt("hello from user");
		// The handoff is one more turn over the prefix the live turn sends, not the base prompt.
		session.agent.setSystemPrompt(["Live prompt"]);
		const spy = mockHandoff();
		await session.compact(undefined, { mode: "handoff" });

		const [context, , { streamOptions }] = spy.mock.calls[0]!;
		expect(context.systemPrompt).toEqual(["Live prompt"]);
		expect(streamOptions.promptCacheKey).toBe("shared-cache-key");
		// Side-request lineage stays unique so append-only provider state never mixes,
		// while cache affinity follows the main conversation.
		expect(streamOptions.sessionId).toContain(":side:");
		expect(streamOptions.parentSessionId).toBe(session.sessionId);
	});

	describe("handoff-session live", () => {
		/** A session whose next turn ends over the compaction threshold. */
		async function rebuildLive(handoffSession: "fork" | "live" = "live") {
			await rebuild({
				agent: { initialState: { model: { ...model, handoffSession } } },
				settings: {
					"compaction.idleMethodOrder": ["handoff"],
					"compaction.methodOrder": ["handoff"],
					"compaction.thresholdPercent": 1,
					"contextPromotion.enabled": false,
				},
			});
			return vi.spyOn(session, "releaseSideSession");
		}
		const overThreshold = { content: ["main reply"], stopReason: "stop" as const, usage: usage(190_000, 1_000) };

		it("runs a turn-end threshold handoff on the session main turns use, without releasing it", async () => {
			const release = await rebuildLive();
			const main = useMock([overThreshold]);
			const spy = mockHandoff();
			await session.prompt("main question");
			await session.waitForRunEnd();

			const mainSessionId = main.calls[0]!.options?.sessionId;
			if (!mainSessionId) throw new Error("Expected the main turn to send a session id");
			const options = spy.mock.calls[0]![2];
			expect(options.liveSession).toBe(true);
			expect(options.streamOptions.sessionId).toBe(mainSessionId);
			expect(options.streamOptions.cursorRole).toBe("fork");
			expect(release).not.toHaveBeenCalled();
			expect(hasCompaction()).toBe(true);
		});

		it("keeps a rejected live handoff out of the next turn", async () => {
			await rebuildLive();
			const spy = mockHandoff("not a handoff document");
			useMock([overThreshold]);
			await session.prompt("main question");
			await session.waitForRunEnd();
			expect(spy.mock.calls[0]![2].liveSession).toBe(true);
			expect(hasCompaction()).toBe(false);

			const mock = useMock([{ content: ["next reply"] }]);
			await session.prompt("next question");
			const sent = JSON.stringify(mock.calls[0]!.context.messages);
			expect(sent).toContain("next question");
			expect(sent).not.toContain("not a handoff document");
			expect(sent).not.toContain("## Goal");
		});

		it("still forks, and releases the fork, for manual, idle, and not opted-in handoffs", async () => {
			const spy = mockHandoff();
			const expectFork = (release: { mock: { calls: string[][] } }) => {
				const options = spy.mock.calls.at(-1)![2];
				expect(options.liveSession).toBe(false);
				expect(options.streamOptions.sessionId).toContain(":side:");
				expect(release.mock.calls).toEqual([[options.streamOptions.sessionId!]]);
			};
			let release = await rebuildLive();
			await session.compact(undefined, { mode: "handoff" });
			expectFork(release);

			release = await rebuildLive();
			await session.runIdleCompaction();
			expectFork(release);

			release = await rebuildLive("fork");
			useMock([overThreshold]);
			await session.prompt("main question");
			await session.waitForRunEnd();
			expectFork(release);
			expect(spy).toHaveBeenCalledTimes(3);
		});
	});

	it("saves auto-handoff but not manual handoff when artifact writing is enabled", async () => {
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);
		cfgCompactionMethodOrder.set(session.settings, ["handoff"]);
		cfgCompactionIdleMethodOrder.set(session.settings, ["handoff"]);
		const artifacts = { cwd: tempDir.path(), absolute: true };
		mockHandoff();

		await session.runIdleCompaction();
		const files = await Array.fromAsync(HANDOFF_ARTIFACTS.scan(artifacts));
		if (!files[0]) throw new Error("Expected a saved handoff document");
		expect(await Bun.file(files[0]).text()).toContain(HANDOFF_TEXT);

		useMock([{ content: ["Worked on the next task"] }]);
		await session.prompt("Do the next task");
		await session.compact(undefined, { mode: "handoff" });
		expect(await Array.fromAsync(HANDOFF_ARTIFACTS.scan(artifacts))).toEqual(files);
	});

	it("cancels a handoff through the provided signal or a harness abort", async () => {
		const { started, spy } = pendingHandoff();
		await expect(session.compact(undefined, { mode: "handoff", signal: AbortSignal.abort() })).rejects.toThrow(
			"Compaction cancelled",
		);
		expect(spy).not.toHaveBeenCalled();

		const controller = new AbortController();
		const handoff = session.compact(undefined, { mode: "handoff", signal: controller.signal });
		await started;
		controller.abort();

		await expect(handoff).rejects.toThrow("Compaction cancelled");
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy.mock.calls[0]?.[2].streamOptions.signal?.aborted).toBe(true);

		const harness = pendingHandoff();
		const aborted = session.compact(undefined, { mode: "handoff" });
		await harness.started;
		await session.abort({ reason: "Harness stopped the session" });
		await expect(aborted).rejects.toMatchObject({ cause: "Harness stopped the session" });
	});

	// Providers throw name==="AbortError" on non-user conditions (stalls); with the signal never
	// aborted, it must surface verbatim, not as "Handoff cancelled" (#7904). Empty output is a real
	// failure too, not a silent cancel (#7993). A final answer is not a handoff document.
	it.each([
		["a provider AbortError", Object.assign(new Error("stream stalled"), { name: "AbortError" }), "stream stalled"],
		["empty output", "   \n  ", "Handoff generation produced no content"],
		["a final answer", "Here are the exact texts.", "Handoff generation produced an invalid document"],
	])("fails a manual handoff on %s without committing it", async (_label, outcome, message) => {
		const spy = vi.spyOn(compactionModule, "generateHandoffFromContext").mockImplementation(async () => {
			if (outcome instanceof Error) throw outcome;
			return outcome;
		});

		await expect(session.compact(undefined, { mode: "handoff" })).rejects.toThrow(message);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(hasCompaction()).toBe(false);
		expect(session.isBackgroundCompacting).toBe(false);
	});

	it("falls through to soft after an oversized cross-provider handoff without sending it", async () => {
		const sideStreamFn = vi.fn<StreamFn>();
		await rebuild({
			// Room for the base request, not for the oversized history below.
			agent: { initialState: { model: { ...model, contextWindow: 16_384, maxTokens: 128 } } },
			settings: {
				"compaction.methodOrder": ["handoff", "soft"],
				"compaction.idleMethodOrder": ["handoff", "soft"],
				"contextPromotion.enabled": false,
			},
			config: { sideStreamFn },
		});
		sessionManager.appendMessage(userMessage("unreadable native history ".repeat(6000)));
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		const compactSpy = mockCompact("## Goal\nContinue with the original request");

		await session.runIdleCompaction();

		expect(sideStreamFn).not.toHaveBeenCalled();
		expect(compactSpy).toHaveBeenCalled();
		expect(events).toContainEqual({ type: "auto_compaction_start", reason: "idle", action: "handoff" });
		expect(events).toContainEqual({ type: "auto_compaction_start", reason: "idle", action: "context-full" });
		expect(
			events.some(
				event =>
					event.type === "message_start" &&
					event.message.role === "custom" &&
					event.message.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE,
			),
		).toBe(false);
		const transcript = sessionManager.buildSessionContext({ transcript: true });
		expect(
			transcript.messages.filter(
				m =>
					m.role === "compactionSummary" ||
					(m.role === "custom" && m.customType === IDLE_COMPACTION_MARKER_MESSAGE_TYPE),
			),
		).toMatchObject([
			{ role: "compactionSummary", method: "soft", idle: { trigger: "idle-timer", fallbackFrom: "handoff" } },
		]);
	});

	it("falls back from malformed auto-handoff to soft compaction", async () => {
		cfgCompactionMethodOrder.set(session.settings, ["handoff", "soft"]);
		cfgCompactionIdleMethodOrder.set(session.settings, ["handoff", "soft"]);
		cfgCompactionHandoffSaveToDisk.set(session.settings, true);
		mockHandoff("Let me find where the message was created.");
		mockPreparation({ messagesToSummarize: [{ role: "user", content: "original goal", timestamp: 1 }] });
		mockCompact("## Goal\nFollow the original read-only request");

		await session.runIdleCompaction();

		const compaction = lastCompaction();
		expect(compaction.method).toBe("soft");
		expect(compaction.summary).toContain("Follow the original read-only request");
		expect(compaction.summary).not.toContain("Let me find");
	});

	describe("when the number check's fix request hangs", () => {
		const TIMEOUT_SECONDS = 1234;
		let requests: number;
		let deadline: AbortController;

		/** Writes a document with an unseen number, or hangs from request `hangsFrom` on; `onHang` runs once it does. */
		async function rebuildHanging(hangsFrom: number, onHang: () => void) {
			requests = 0;
			deadline = new AbortController();
			const timeout = AbortSignal.timeout.bind(AbortSignal);
			vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
				ms === TIMEOUT_SECONDS * 1000 ? deadline.signal : timeout(ms),
			);
			const sideStreamFn: StreamFn = (requestModel, _context, options) => {
				const stream = new AssistantMessageEventStream();
				const message = assistantMessage(requestModel, [{ type: "text", text: "## Goal\n- 9731 files left" }]);
				if (++requests < hangsFrom) {
					stream.push({ type: "done", reason: "stop", message });
					return stream;
				}
				options?.signal?.addEventListener(
					"abort",
					() => stream.push({ type: "error", reason: "aborted", error: { ...message, stopReason: "aborted" } }),
					{ once: true },
				);
				queueMicrotask(onHang);
				return stream;
			};
			await rebuild({
				settings: { "compaction.numberCheck": true, "compaction.handoffTimeoutSeconds": TIMEOUT_SECONDS },
				config: { sideStreamFn },
			});
		}

		it("keeps the finished document, blanked, when the deadline passes", async () => {
			await rebuildHanging(2, () => deadline.abort());

			const result = await session.compact(undefined, { mode: "handoff" });

			expect(requests).toBe(2);
			expect(result.summary).toContain("## Goal\n- ? files left");
			expect(result.details).toMatchObject({ numberCheck: { unseenNumbers: ["9731"], blanked: ["9731"] } });
		});

		it("still cancels the handoff on the caller's abort", async () => {
			const cancel = new AbortController();
			await rebuildHanging(2, () => cancel.abort());

			await expect(session.compact(undefined, { mode: "handoff", signal: cancel.signal })).rejects.toThrow(
				"Compaction cancelled",
			);
			expect(requests).toBe(2);
			expect(hasCompaction()).toBe(false);
		});

		it("times out without a fix request when the document itself is unfinished", async () => {
			await rebuildHanging(1, () => deadline.abort());

			await expect(session.compact(undefined, { mode: "handoff" })).rejects.toThrow("Handoff timed out after 1234s");
			expect(requests).toBe(1);
			expect(hasCompaction()).toBe(false);
		});
	});

	describe("with a handoff model that never stops streaming", () => {
		let requests: { maxTokens?: number; sessionId?: string }[];

		/** Streams `## Goal` text forever; only an abort of the request signal ends it. */
		const endlessSideStreamFn: StreamFn = (requestModel, _context, options) => {
			requests.push({ maxTokens: options?.maxTokens, sessionId: options?.sessionId });
			const stream = new AssistantMessageEventStream();
			const partial = assistantMessage(requestModel, [{ type: "text", text: "## Goal\nKeep going" }]);
			queueMicrotask(() => stream.push({ type: "text_delta", contentIndex: 0, delta: " and going", partial }));
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: { ...partial, stopReason: "aborted" } }),
				{ once: true },
			);
			return stream;
		};

		beforeEach(async () => {
			requests = [];
			await rebuild({
				settings: {
					"compaction.methodOrder": ["handoff", "soft"],
					"compaction.idleMethodOrder": ["handoff", "soft"],
					// A real 50ms deadline: `AbortSignal.timeout` is not driven by fake timers.
					"compaction.handoffTimeoutSeconds": 0.05,
				},
				config: { sideStreamFn: endlessSideStreamFn },
			});
		});

		it("fails the auto-handoff at the deadline and falls through to the next method", async () => {
			mockPreparation({ messagesToSummarize: [{ role: "user", content: "original goal", timestamp: 1 }] });
			mockCompact("## Goal\nSoft summary after the handoff timed out");

			await session.runIdleCompaction();

			// Generation is routed through the configured side stream on a side-session lineage.
			expect(requests).toEqual([
				{
					maxTokens: compactionModule.MAX_SUMMARY_TOKENS,
					sessionId: expect.stringMatching(new RegExp(`^${session.sessionId}:side:`)),
				},
			]);
			expect(events).toContainEqual(
				expect.objectContaining({
					type: "auto_compaction_end",
					action: "handoff",
					aborted: false,
					errorMessage: expect.stringContaining("Handoff timed out after 0.05s"),
				}),
			);
			const compaction = lastCompaction();
			expect(compaction.method).toBe("soft");
			expect(compaction.summary).not.toContain("Keep going");
		});

		it("reports a manual handoff timeout as a failure, not a cancel", async () => {
			await expect(session.compact(undefined, { mode: "handoff" })).rejects.toThrow(
				"Handoff timed out after 0.05s (compaction.handoffTimeoutSeconds)",
			);
			expect(hasCompaction()).toBe(false);
			expect(session.isBackgroundCompacting).toBe(false);
		});
	});
});

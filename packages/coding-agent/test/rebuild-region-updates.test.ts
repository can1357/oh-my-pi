import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ImageContent, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { RichTextPart } from "@oh-my-pi/pi-wire";
import { createRoot, effect } from "@oh-my-pi/pi-tui";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { AssistantView, PendingTool } from "../src/modes/types";
import type { TranscriptBlock } from "../src/ui/shell";
import { initTheme } from "../src/ui/theme/service";
import { liveAfterGc } from "./helpers/gc";
import { createModeTerminal, renderRows, transcriptText } from "./helpers/mode-terminal";

function assistant(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp: Date.now(),
	};
}

const assistantWithBash = (command: string) =>
	assistant([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command } }]);

/**
 * An in-place rebuild (compaction, `/shake`, a display setting change) replays the whole session
 * into the transcript. The drawn main region must update once for the replay, not once per
 * replayed block (each Tern update walks the whole transcript, making rebuilds quadratic).
 *
 * A rebuild in the pre-streaming window after a submission must keep the optimistically painted
 * user message: `startPendingSubmission` paints it before `session.prompt(...)` appends it to the
 * session entries, so the replay has no record of it.
 */
describe("in-place transcript rebuild", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-rebuild-region-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "testauth.db"));
		const modelRegistry = new ModelRegistry(authStorage);
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5")!;
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(tempDir.path(), tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry,
		});
		mode = new InteractiveMode(
			session,
			"test",
			undefined,
			undefined,
			undefined,
			undefined,
			createModeTerminal().frame,
		);
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		mode?.stop();
		HistoryStorage.close();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	const setStreaming = (streaming: boolean) =>
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => streaming });
	const blocks = (): readonly TranscriptBlock[] => mode.shell.transcript.blocks();

	it("updates the main region once for the removal and the whole replay", () => {
		for (let i = 0; i < 20; i++) {
			session.sessionManager.appendMessage({ role: "user", content: `prompt ${i}`, timestamp: i + 1 });
		}
		// A drawn transcript to replace, as compaction or `/shake` finds it.
		mode.rebuildChatFromMessages();
		let updates = 0;
		createRoot(dispose => {
			effect(() => {
				mode.shell.surface.main();
				updates++;
			});
			updates = 0;
			mode.rebuildChatFromMessages();
			dispose();
		});
		expect(updates).toBe(1);
		const rendered = transcriptText(mode.shell);
		expect(rendered).toContain("prompt 0");
		expect(rendered).toContain("prompt 19");
	});

	it("releases the read groups of the transcript it replaces", async () => {
		for (let i = 0; i < 6; i++) {
			const id = `read-${i}`;
			const read = assistant([{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }]);
			session.sessionManager.appendMessage({ role: "user", content: `prompt ${i}`, timestamp: i + 1 });
			session.sessionManager.appendMessage(read);
			session.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: id,
				toolName: "read",
				content: [{ type: "text", text: "contents" }],
				isError: false,
				timestamp: i + 1,
			});
		}
		mode.rebuildChatFromMessages();
		expect(transcriptText(mode.shell)).toContain("read-5.ts");
		const replaced = blocks().flatMap(block => {
			// Drawing a transcript asks each block how it packs, which follows the display settings.
			block.compact();
			const entry = mode.transcriptEntry(block);
			return entry?.kind === "tool" && entry.tool.group ? [new WeakRef<object>(entry.tool.group)] : [];
		});
		expect(replaced).toHaveLength(6);

		mode.rebuildChatFromMessages();
		// The conservative stack scan may pin the last one dropped.
		expect(await liveAfterGc(replaced)).toBeLessThanOrEqual(1);
		expect(transcriptText(mode.shell)).toContain("read-5.ts");
	});

	it("keeps the optimistic user message in chat after rebuildChatFromMessages before streaming starts", () => {
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");
		mode.startPendingSubmission({ text: "hello world" });
		expect(mode.optimisticUserMessageSignature).toBe("hello world\u00000");
		expect(mode.streaming).toBeUndefined();

		mode.rebuildChatFromMessages();
		// The signature stays set until EventController processes the user message_start,
		// and the replay re-renders the message once.
		expect(mode.optimisticUserMessageSignature).toBe("hello world\u00000");
		expect(addMessageSpy).toHaveBeenCalledTimes(2);
		expect(addMessageSpy.mock.calls[1]?.[0]).toMatchObject({
			role: "user",
			content: [{ type: "text", text: "hello world" }],
			attribution: "user",
		});
		expect(blocks().length).toBeGreaterThan(0);
	});

	it("restores atoms and attachment positions when a pending prompt is cancelled after newer input", () => {
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");
		const secret = { type: "secret", id: "session-fixture", ephemeral: true, n: 1 } as const;
		const imageAtom = { type: "image", n: 1 } as const;
		const image: ImageContent = { type: "image", data: "aW1hZ2U=", mimeType: "image/png" };
		const richText: readonly RichTextPart[] = ["Use ", secret, " ", imageAtom];
		mode.startPendingSubmission({
			text: "Use [Image #1]",
			richText,
			images: [image],
			followUps: [{ text: "Next", richText: ["Next ", imageAtom], images: [image] }],
		});
		mode.rebuildChatFromMessages();
		expect(addMessageSpy.mock.lastCall?.[0]).toMatchObject({ role: "user", richText });

		mode.composer.setRichText(["Later ", imageAtom], [image]);
		expect(mode.cancelPendingSubmission()).toBe(true);
		expect(mode.composer.richText()).toEqual([
			"=>\n1. Use ",
			secret,
			" ",
			imageAtom,
			"\n2. Next ",
			{ type: "image", n: 2 },
			"\nLater ",
			{ type: "image", n: 3 },
		]);
		expect(mode.composer.pendingImages).toEqual([image, image, image]);
	});

	it.each([
		{
			label: "once message_start has cleared the optimistic signature",
			settle: () => {
				// EventController#handleMessageStart confirmed the user message.
				mode.optimisticUserMessageSignature = undefined;
			},
		},
		// `cancelPendingSubmission` already rebuilds; a later rebuild must not resurrect it.
		{ label: "after the submission is cancelled", settle: () => mode.cancelPendingSubmission() },
	])("does not replay the user message $label", ({ settle }) => {
		const addMessageSpy = vi.spyOn(mode, "addMessageToChat");
		mode.startPendingSubmission({ text: "hello again" });
		settle();
		const calls = addMessageSpy.mock.calls.length;
		mode.rebuildChatFromMessages();
		expect(addMessageSpy).toHaveBeenCalledTimes(calls);
		expect(mode.optimisticUserMessageSignature).toBeUndefined();
	});

	/**
	 * A rebuild while the LLM is still streaming (`/shake`, snap-compaction) replays only committed
	 * `state.messages`. The in-flight `streamMessage` and its pending tool calls live outside them
	 * until `message_end`, so the rebuild re-appends the live components after the replay and
	 * restores `pendingTools` so streaming continues into the same on-screen components.
	 */
	describe("mid-stream rebuild preserves the in-flight assistant turn", () => {
		function makeStreamingFixture(streaming = true): { streamingComponent: AssistantView; pendingTool: PendingTool } {
			const streamingComponent = mode.presentAssistant();
			const pendingTool = mode.presentToolCall({
				name: "bash",
				args: { command: "echo hi" },
				tool: undefined,
				id: "call-1",
				cwd: tempDir.path(),
			});
			mode.streaming = streamingComponent;
			mode.streamingMessage = assistantWithBash("echo hi");
			mode.pendingTools.set("call-1", pendingTool);
			setStreaming(streaming);
			return { streamingComponent, pendingTool };
		}

		async function startRead(toolCallId: string, file: string): Promise<string> {
			const message = assistant([{ type: "toolCall", id: toolCallId, name: "read", arguments: { path: file } }]);
			const entryId = session.sessionManager.appendMessage(message);
			await mode.eventController.handleEvent({ type: "message_start", message });
			await mode.eventController.syncAssistantMessage(message);
			await mode.eventController.handleEvent({ type: "message_end", message });
			await mode.eventController.handleEvent({
				type: "tool_execution_start",
				toolCallId,
				toolName: "read",
				args: { path: file },
			});
			return entryId;
		}

		async function finishRead(toolCallId: string): Promise<void> {
			const result: ToolResultMessage = {
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: "file contents" }],
				isError: false,
				timestamp: Date.now(),
			};
			session.sessionManager.appendMessage(result);
			await mode.eventController.handleEvent({
				type: "tool_execution_end",
				toolCallId,
				toolName: "read",
				result,
				isError: false,
			});
		}

		const occurrences = (pattern: RegExp) => transcriptText(mode.shell).match(pattern)?.length ?? 0;

		it("shows subsequent read-only replies after mid-turn snap-compaction", async () => {
			setStreaming(true);
			const firstKeptEntryId = await startRead("before", "before-compaction.ts");
			await finishRead("before");
			session.sessionManager.appendCompaction("Earlier history", undefined, firstKeptEntryId, 425_000, {
				method: "snapcompact",
				tokensAfter: 59_000,
			});
			await mode.eventController.handleEvent({
				type: "auto_compaction_end",
				action: "snapcompact",
				result: { summary: "Earlier history", firstKeptEntryId, tokensBefore: 425_000 },
				aborted: false,
				willRetry: false,
			});
			await startRead("after", "after-compaction.ts");
			await finishRead("after");

			expect(occurrences(/before-compaction\.ts/g)).toBe(1);
			expect(occurrences(/after-compaction\.ts/g)).toBe(1);
		});

		it("keeps pending and subsequent reads in the same visible group across a rebuild", async () => {
			setStreaming(true);
			await startRead("pending", "pending-read.ts");
			mode.rebuildChatFromMessages();
			await finishRead("pending");
			await startRead("next", "next-read.ts");
			await finishRead("next");

			expect(occurrences(/pending-read\.ts/g)).toBe(1);
			expect(occurrences(/next-read\.ts/g)).toBe(1);
			const groups = blocks().filter(block => {
				const entry = mode.transcriptEntry(block);
				return entry?.kind === "tool" && entry.tool.group !== undefined;
			});
			expect(groups).toHaveLength(1);
			expect(mode.pendingTools.size).toBe(0);
		});

		it("re-appends the live components after the replay and routes later deltas into them", async () => {
			const { streamingComponent, pendingTool } = makeStreamingFixture();
			const updateArgs = vi.spyOn(pendingTool, "updateArgs");

			mode.rebuildChatFromMessages();
			expect(mode.streaming).toBe(streamingComponent);
			const streamingIdx = blocks().indexOf(streamingComponent.block);
			expect(streamingIdx).toBeGreaterThanOrEqual(0);
			expect(blocks().indexOf(pendingTool.block)).toBeGreaterThan(streamingIdx);

			await mode.eventController.handleEvent({
				type: "message_update",
				message: assistantWithBash("echo after"),
			} as AgentSessionEvent);
			expect(mode.pendingTools.get("call-1")).toBe(pendingTool);
			expect(updateArgs).toHaveBeenCalledWith({ command: "echo after" }, "call-1");
		});

		it("keeps text streamed after a tool call attached across a mid-stream rebuild", async () => {
			const toolCall = assistantWithBash("echo hi").content[0]!;
			const reply = assistant([
				{ type: "text", text: "Before the call." },
				toolCall,
				{ type: "text", text: "After the call." },
			]);
			setStreaming(true);
			Object.defineProperty(session.agent.state, "streamMessage", { configurable: true, value: reply });
			await mode.eventController.handleEvent({ type: "message_start", message: reply } as AgentSessionEvent);
			await mode.eventController.handleEvent({ type: "message_update", message: reply } as AgentSessionEvent);
			const drawsAfter = (block: TranscriptBlock) =>
				mode.transcriptEntry(block)?.kind === "assistant" &&
				renderRows(() => block.node, 80)
					.join("\n")
					.includes("After the call.");
			const segment = blocks().find(drawsAfter);
			if (!segment) throw new Error("expected a block drawing the post-tool text");

			mode.rebuildChatFromMessages();
			expect(blocks()).toContain(segment);
			expect(blocks().filter(drawsAfter)).toHaveLength(1);
		});

		it("keeps a backgrounded Bash card above later committed replies after a mid-turn rebuild", async () => {
			const call = assistantWithBash("run benchmark");
			session.sessionManager.appendMessage(call);
			session.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "bash",
				content: [{ type: "text", text: "Benchmark backgrounded" }],
				details: { async: { state: "running", jobId: "bash-1", type: "bash" } },
				isError: false,
				timestamp: call.timestamp + 1,
			});
			session.sessionManager.appendMessage({
				...call,
				content: [{ type: "text", text: "Later committed reply" }],
				stopReason: "stop",
				timestamp: call.timestamp + 2,
			});
			const update = (
				text: string,
				state: "running" | "completed",
			): Extract<AgentSessionEvent, { type: "tool_execution_update" }> => ({
				type: "tool_execution_update",
				toolCallId: "call-1",
				toolName: "bash",
				args: {},
				partialResult: {
					content: [{ type: "text", text }],
					details: { async: { state, jobId: "bash-1", type: "bash" } },
				},
			});
			vi.spyOn(session, "activeToolExecutionUpdates").mockReturnValue([update("First benchmark sample", "running")]);
			mode.rebuildChatFromMessages();
			setStreaming(true);
			mode.rebuildChatFromMessages();
			const shown = () => transcriptText(mode.shell);
			expect(shown()).toMatch(/First benchmark sample[\s\S]*Later committed reply/);
			expect(occurrences(/run benchmark/g)).toBe(1);

			await mode.eventController.handleEvent(update("Final benchmark sample", "completed"));
			expect(shown()).toMatch(/Final benchmark sample[\s\S]*Later committed reply/);
			expect(shown()).not.toContain("First benchmark sample");
		});

		it("uses the rendered view session when preserving a focused subagent stream", () => {
			const { streamingComponent, pendingTool } = makeStreamingFixture(false);
			Object.defineProperty(mode, "viewSession", {
				configurable: true,
				get: () => ({
					isStreaming: true,
					buildTranscriptSessionContext: () => ({ messages: [] }),
					getToolByName: () => undefined,
					sessionManager: { getCwd: () => tempDir.path(), getEntries: () => [] },
					retryAttempt: undefined,
					agent: { state: {} },
				}),
			});
			mode.rebuildChatFromMessages();
			expect(blocks()).toContain(streamingComponent.block);
			expect(blocks()).toContain(pendingTool.block);
			expect(mode.pendingTools.get("call-1")).toBe(pendingTool);
		});

		it("discards the stale streaming view when the session is idle", () => {
			// Idle rebuilds (resume, /compact post-flush, theme overlay close) redraw purely from committed messages.
			const { streamingComponent } = makeStreamingFixture(false);
			mode.rebuildChatFromMessages();
			expect(blocks()).not.toContain(streamingComponent.block);
		});
	});
});

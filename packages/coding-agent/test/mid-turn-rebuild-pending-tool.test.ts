import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { cfgTerminalShowImages } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { UiHelpers } from "@oh-my-pi/pi-coding-agent/modes/utils/ui-helpers";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { buildSessionContext, type SessionContext } from "@oh-my-pi/pi-coding-agent/session/session-context";
import type { SessionEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { isSettled } from "@oh-my-pi/pi-tui";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { TranscriptBlock } from "../src/ui/shell";
import { initTheme } from "../src/ui/theme/service";
import { createInteractiveModeContext, renderTranscript } from "./helpers/interactive-mode-context";
import { createModeTerminal, renderRows, transcriptText } from "./helpers/mode-terminal";

const usage = {
	input: 1,
	output: 1,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 2,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

function toolUseTurn(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "toolUse",
		usage,
		timestamp: 2,
	};
}

function call(name: string, args: ToolCall["arguments"], id = "call-1"): ToolCall {
	return { type: "toolCall", id, name, arguments: args };
}

function toolResult(tool: ToolCall, text: string, details?: unknown): ToolResultMessage {
	return {
		role: "toolResult",
		toolCallId: tool.id,
		toolName: tool.name,
		content: [{ type: "text", text }],
		isError: false,
		details,
		timestamp: 3,
	};
}

const danglingAssistant = toolUseTurn([call("bash", { command: "sleep 60" })]);

function createFixture(opts: { isStreaming: boolean }) {
	const ctx = createInteractiveModeContext({
		session: { isStreaming: opts.isStreaming },
	});
	const helpers = new UiHelpers(ctx);
	ctx.addMessageToChat = helpers.addMessageToChat.bind(helpers);
	const controller = new EventController(ctx);
	ctx.eventController = controller;
	return { ctx, helpers, controller };
}

const imageMarks = (ctx: InteractiveModeContext) =>
	renderTranscript(ctx)
		.join("\n")
		.match(/\[Image: image\/png\]/g);

describe("mid-turn transcript rebuild keeps in-flight tool calls", () => {
	const created: PendingTool[] = [];

	beforeAll(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
	});

	afterEach(() => {
		for (const tool of created.splice(0)) tool.seal();
		vi.restoreAllMocks();
	});

	it("renders a dangling toolCall as pending, tracks it, and routes the live result into it", async () => {
		const { ctx, helpers, controller } = createFixture({ isStreaming: true });

		helpers.renderSessionContext({
			messages: [danglingAssistant],
		} as SessionContext);

		// Still awaiting its result: the block stays live and the map keeps
		// routing events into it after the rebuild.
		const component = ctx.pendingTools.get("call-1")!;
		expect(component).toBeDefined();
		created.push(component);
		expect(ctx.shell.transcript.blocks()).toContain(component.block);
		expect(isSettled(component.block.node)).toBe(false);

		// The tool finishes after the rebuild: the result must land in the same
		// rebuilt component instead of being dropped.
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: "call-1",
			toolName: "bash",
			result: { content: [{ type: "text", text: "done" }], details: {} },
			isError: false,
		});

		expect(isSettled(component.block.node)).toBe(true);
		expect(ctx.pendingTools.size).toBe(0);
		expect(renderTranscript(ctx).join("\n")).toContain("done");
	});

	for (const arrival of ["buffered", "live", "persisted", "during-replay"] as const) {
		it(`keeps replayed read images visible after ${arrival} completion`, async () => {
			const { ctx, helpers, controller } = createFixture({ isStreaming: true });
			const showImages = cfgTerminalShowImages.get(ctx.settings);
			cfgTerminalShowImages.set(ctx.settings, true);
			try {
				const assistant = toolUseTurn([
					{ type: "text", text: "Inspecting the image." },
					call("read", { path: "pixel.png" }, "image-read"),
					{ type: "text", text: "Continuing after the read." },
				]);
				const result: ToolResultMessage = {
					role: "toolResult",
					toolCallId: "image-read",
					toolName: "read",
					content: [
						{
							type: "image",
							mimeType: "image/png",
							data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
						},
					],
					isError: false,
					timestamp: 2,
				};
				ctx.viewSession.agent.getPendingToolResults = () => (arrival === "buffered" ? [result] : []);
				controller.resetTranscriptAnchors();
				if (arrival === "during-replay") {
					let completion: Promise<void> | undefined;
					const messages: AgentMessage[] = [assistant];
					for (let i = 0; i < 100; i++) {
						messages.push({
							role: "user",
							content: `Replay message ${i}`,
							timestamp: i + 3,
						});
					}
					await helpers.renderSessionContextIncrementally({ messages } as SessionContext, {}, () => {
						completion ??= controller.handleEvent({
							type: "tool_execution_end",
							toolCallId: result.toolCallId,
							toolName: result.toolName,
							result: { content: result.content },
							isError: false,
						});
					});
					await completion;
				} else {
					helpers.renderSessionContext({
						messages: arrival === "persisted" ? [assistant, result] : [assistant],
					} as SessionContext);
				}
				controller.restorePendingToolResults();
				if (arrival !== "live") {
					expect(imageMarks(ctx)).toHaveLength(1);
					expect(ctx.pendingTools.size).toBe(0);
				}
				await controller.handleEvent({
					type: "tool_execution_end",
					toolCallId: result.toolCallId,
					toolName: result.toolName,
					result: { content: result.content },
					isError: false,
				});
				expect(imageMarks(ctx)).toHaveLength(1);
				expect(ctx.pendingTools.size).toBe(0);
			} finally {
				cfgTerminalShowImages.set(ctx.settings, showImages);
			}
		});
	}

	it("seals dangling toolCalls on idle rebuilds instead of leaving a live spinner", async () => {
		const { ctx, helpers } = createFixture({ isStreaming: false });

		helpers.renderSessionContext({
			messages: [danglingAssistant],
		} as SessionContext);
		await Promise.resolve();

		// No result is coming: the block freezes as history and live tracking
		// stays empty so historical components never receive live events.
		expect(renderTranscript(ctx).join("\n")).toContain("sleep 60");
		expect(ctx.shell.transcript.blocks().every(block => isSettled(block.node))).toBe(true);
		expect(ctx.pendingTools.size).toBe(0);
	});
});

describe("InteractiveMode rebuild renders each tool call once", () => {
	const CMD = "mvn -q -pl module -Dmaven.gitcommitid.skip=true -DskipTests clean compile";

	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;
	let settingsDir: TempDir;

	beforeAll(async () => {
		initTheme();
		resetSettingsForTest();
		settingsDir = TempDir.createSync("pi-rebuild-tool-once-settings-");
		await Settings.init({ inMemory: true, cwd: settingsDir.path() });
		authStorage = await AuthStorage.create(":memory:");
		modelRegistry = new ModelRegistry(authStorage, undefined, { cacheDbPath: ":memory:" });
	});

	beforeEach(() => {
		tempDir = TempDir.createSync("pi-rebuild-tool-once-");
		const model = modelRegistry.find("anthropic", "claude-sonnet-4-5");
		if (!model) throw new Error("Expected claude-sonnet-4-5 test model");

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
		mode?.stop();
		vi.restoreAllMocks();
		await session?.dispose();
		tempDir?.removeSync();
	});

	afterAll(() => {
		authStorage.close();
		settingsDir.removeSync();
		resetSettingsForTest();
	});

	function countCommand(): number {
		return transcriptText(mode.shell).split(CMD).length - 1;
	}

	function presentLive(tool: ToolCall): PendingTool {
		const pending = mode.presentToolCall({
			name: tool.name,
			args: tool.arguments,
			tool: undefined,
			id: tool.id,
			cwd: tempDir.path(),
		});
		mode.pendingTools.set(tool.id, pending);
		return pending;
	}

	function mockReplay(calls: ToolCall[], ...results: ToolResultMessage[]) {
		const messages: AgentMessage[] = [
			{ role: "user", content: [{ type: "text", text: "run it" }], timestamp: 1 },
			toolUseTurn(calls),
			...results,
		];
		const entries = messages.map((message, index): SessionEntry => ({
			type: "message",
			id: `m${index}`,
			parentId: index ? `m${index - 1}` : null,
			timestamp: new Date(message.timestamp).toISOString(),
			message,
		}));
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		vi.spyOn(session, "buildTranscriptSessionContext").mockReturnValue(
			buildSessionContext(entries, undefined, undefined, { transcript: true }),
		);
	}

	/** The transcript's tool entries (cards and read groups). */
	function toolEntries(): PendingTool[] {
		return mode.shell.transcript.blocks().flatMap(block => {
			const entry = mode.transcriptEntry(block);
			return entry?.kind === "tool" ? [entry.tool] : [];
		});
	}

	/** Transcript blocks whose painted rows contain `text`. */
	function blocksShowing(text: string): TranscriptBlock[] {
		return mode.shell.transcript.blocks().filter(block =>
			renderRows(() => block.node)
				.join("\n")
				.includes(text),
		);
	}

	it.each([false, true])("shows one bash call after rebuilding (completed: %s)", completed => {
		const bash = call("bash", { command: CMD });
		mockReplay([bash], ...(completed ? [toolResult(bash, "")] : []));
		const live = presentLive(bash);

		mode.rebuildChatFromMessages();

		expect(countCommand()).toBe(1);
		expect(mode.pendingTools.get(bash.id)).toBe(completed ? undefined : live);
	});

	it("keeps a still-running background task's live handle across a rebuild", () => {
		const task = call("task", { description: "run", prompt: "go" });
		const running = toolResult(task, "running…", { async: { state: "running", jobId: "job-1", type: "task" } });
		mockReplay([task], running);
		const live = presentLive(task);
		live.updateResult(running, true, task.id);

		mode.rebuildChatFromMessages();

		expect(mode.pendingTools.get(task.id)).toBe(live);
		expect(toolEntries()).toHaveLength(1);
	});

	it("keeps a shared read group attached while a sibling read is still in flight", () => {
		const first = call("read", { path: "a.txt" });
		const second = call("read", { path: "b.txt" }, "call-2");
		mockReplay([first, second], toolResult(first, "contents of a"));
		// One group component shared by both read ids, exactly as the live path
		// wires it (ui-helpers sets the same ReadToolGroupComponent per read id).
		const group = mode.presentReadGroup();
		group.updateArgs({ path: "a.txt" }, "call-1");
		group.updateArgs({ path: "b.txt" }, "call-2");
		mode.pendingTools.set("call-1", group);
		mode.pendingTools.set("call-2", group);

		mode.rebuildChatFromMessages();

		// The shared group must stay the sole on-screen owner for both the completed
		// call-1 and pending call-2 — splicing it would detach the pending read's
		// display, while replaying call-1 would duplicate the group.
		expect(mode.pendingTools.get("call-1")).toBeUndefined();
		expect(mode.pendingTools.get("call-2")).toBe(group);
		expect(mode.shell.transcript.blocks().includes(group.block)).toBe(true);
		expect(toolEntries().filter(tool => tool.group !== undefined)).toHaveLength(1);
	});

	it("keeps a successful internal read single when replay beats its live completion", async () => {
		// The session has no tools; read is a built-in in real sessions, so
		// provenance-gated rendering must treat it as one here.
		vi.spyOn(session, "hasBuiltInTool").mockReturnValue(true);
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		const ec = mode.eventController;
		const memoryPath = "memory://root/rollout_summaries/successful-read";
		const readCall: ToolCall = {
			type: "toolCall",
			id: "read-success",
			name: "read",
			arguments: { path: memoryPath, i: "Read successful memory" },
		};
		await ec.handleEvent({ type: "agent_start" } as Extract<AgentSessionEvent, { type: "agent_start" }>);
		await ec.handleEvent({ type: "message_start", message: toolUseTurn([]) } as Extract<
			AgentSessionEvent,
			{ type: "message_start" }
		>);
		await ec.handleEvent({
			type: "message_update",
			message: toolUseTurn([readCall]),
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: readCall,
				partial: toolUseTurn([readCall]),
			},
		} as Extract<AgentSessionEvent, { type: "message_update" }>);
		await ec.handleEvent({
			type: "message_end",
			message: toolUseTurn([readCall]),
		} as Extract<AgentSessionEvent, { type: "message_end" }>);
		await ec.handleEvent({
			type: "tool_execution_start",
			toolCallId: readCall.id,
			toolName: readCall.name,
			args: readCall.arguments,
		} as Extract<AgentSessionEvent, { type: "tool_execution_start" }>);

		mockReplay([readCall], toolResult(readCall, "successful memory contents"));
		mode.rebuildChatFromMessages();

		expect(blocksShowing(memoryPath)).toHaveLength(1);
		const replayChildCount = mode.shell.transcript.blocks().length;

		// Persistence/replay won the race; the delayed live completion must not
		// create a fallback read group beside the completed replay card.
		await ec.handleEvent({
			type: "tool_execution_end",
			toolCallId: readCall.id,
			toolName: readCall.name,
			result: { content: [{ type: "text", text: "successful memory contents" }] },
			isError: false,
		} as Extract<AgentSessionEvent, { type: "tool_execution_end" }>);

		expect(blocksShowing(memoryPath)).toHaveLength(1);
		expect(mode.shell.transcript.blocks()).toHaveLength(replayChildCount);
	});
});

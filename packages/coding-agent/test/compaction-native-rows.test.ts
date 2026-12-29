import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { setImmediate as nextTurn } from "node:timers/promises";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { HistoryStorage } from "@oh-my-pi/pi-coding-agent/session/history-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { FakeTern } from "../../tui/test/native/fake-tern";
import { cfgDisplayCollapseCompacted } from "../src/modes/settings";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal } from "./helpers/mode-terminal";
import { nativeShell } from "./helpers/native-shell";

/** The Tern peer of a {@link nativeShell} and the id of its session surface. */
interface NativeUi {
	readonly tern: FakeTern;
	readonly sf: string;
}

const PROMPT = "the last prompt";
/** Rows this long make a whole redraw exceed one 512 KB frame. */
const LONG = "x".repeat(40 * 1024);

function assistant(content: AssistantMessage["content"], timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: content.some(block => block.type === "toolCall") ? "toolUse" : "stop",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		timestamp,
	};
}

/**
 * Tern draws every frame it acknowledges, and a redraw over the frame limit takes several. Compaction
 * must therefore keep the rows it did not change: sent again, they stand beside the old ones meanwhile.
 */
describe("compaction in Tern", () => {
	let authStorage: AuthStorage;
	let mode: InteractiveMode;
	let session: AgentSession;
	let tempDir: TempDir;

	beforeAll(() => {
		initTheme();
	});

	beforeEach(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-compaction-native-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
		cfgDisplayCollapseCompacted.set(Settings.instance, false);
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
		// The first event would otherwise start the mode on its own row terminal, replacing the Tern one.
		mode.isInitialized = true;
	});

	afterEach(async () => {
		mode?.stop();
		HistoryStorage.close();
		await session?.dispose();
		authStorage?.close();
		tempDir?.removeSync();
		resetSettingsForTest();
	});

	/** Long turns, a bash call, then the last prompt; returns the entry compaction keeps from. */
	function fillSession(): string {
		const { sessionManager } = session;
		for (let i = 0; i < 20; i++) {
			sessionManager.appendMessage({ role: "user", content: `prompt ${i}`, timestamp: i * 10 + 1 });
			sessionManager.appendMessage(assistant([{ type: "text", text: `reply ${i} ${LONG}` }], i * 10 + 2));
		}
		sessionManager.appendMessage(
			assistant([{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: "echo hi" } }], 300),
		);
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: "call-1",
			toolName: "bash",
			content: [{ type: "text", text: "hi" }],
			isError: false,
			timestamp: 301,
		};
		sessionManager.appendMessage(result);
		for (const id of ["read-1", "read-2"]) {
			const read = assistant([{ type: "toolCall", id, name: "read", arguments: { path: `${id}.ts` } }], 301);
			read.usage.input = 1200;
			sessionManager.appendMessage(read);
			sessionManager.appendMessage({ ...result, toolCallId: id, toolName: "read" });
		}
		return sessionManager.appendMessage({ role: "user", content: PROMPT, timestamp: 302 });
	}

	async function compact(firstKeptEntryId: string): Promise<void> {
		session.sessionManager.appendCompaction("Earlier history", undefined, firstKeptEntryId, 425_000, {
			tokensAfter: 59_000,
		});
		await mode.eventController.handleEvent({
			type: "auto_compaction_end",
			action: "context-full",
			result: { summary: "Earlier history", firstKeptEntryId, tokensBefore: 425_000 },
			aborted: false,
			willRetry: false,
		});
	}

	/** Acknowledge frames until none is owed, as a terminal that keeps up does. */
	async function drain(ui: NativeUi): Promise<void> {
		for (let sent = -1; sent !== ui.tern.frames.length;) {
			sent = ui.tern.frames.length;
			ui.tern.ackAll();
			ui.tern.pump();
			await nextTurn();
		}
		expect(ui.tern.errors).toEqual([]);
	}

	const drawn = (ui: NativeUi, text: string) => JSON.stringify(ui.tern.doc(ui.sf).tree("main")).split(text).length - 1;

	function evict(ui: NativeUi, text: string): void {
		const doc = ui.tern.doc(ui.sf);
		const row = doc.tree("main").c?.find(node => JSON.stringify(node).includes(text));
		if (!row) throw new Error(`Missing row: ${text}`);
		expect(doc.settled.has(row.id)).toBe(true);
		expect(doc.apply([["del", row.id]])).toEqual([]);
		ui.tern.event({ ev: "gone", sf: ui.sf, ids: [row.id] });
		ui.tern.pump();
		expect(drawn(ui, text)).toBe(0);
	}

	it("restores an evicted compact run in collapsed history", async () => {
		cfgDisplayCollapseCompacted.set(Settings.instance, true);
		// Concise rows stand in one wrapper node, which Tern evicts whole.
		mode.toolActivity = "concise";
		const calls = ["first-pattern", "second-pattern"].map((pattern, i) => ({
			type: "toolCall" as const,
			id: `grep-${i}`,
			name: "grep",
			arguments: { pattern },
		}));
		const kept = session.sessionManager.appendMessage(assistant(calls, 300));
		for (const call of calls) {
			session.sessionManager.appendMessage({
				role: "toolResult",
				toolCallId: call.id,
				toolName: call.name,
				content: [{ type: "text", text: "No matches found" }],
				isError: false,
				timestamp: 301,
			});
		}
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		await drain(ui);
		evict(ui, "first-pattern");
		expect(drawn(ui, "second-pattern")).toBe(0);
		await compact(kept);
		await drain(ui);
		expect(drawn(ui, "first-pattern")).toBe(1);
		expect(drawn(ui, "second-pattern")).toBe(1);
	});

	it("restores an evicted prompt retained in collapsed history", async () => {
		cfgDisplayCollapseCompacted.set(Settings.instance, true);
		const kept = fillSession();
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		await drain(ui);
		evict(ui, PROMPT);
		await compact(kept);
		await drain(ui);
		expect(drawn(ui, PROMPT)).toBe(1);
	});

	it("keeps a finished read's Spotlight notice final when compaction redraws it", async () => {
		const call = {
			type: "toolCall" as const,
			id: "read-shaped",
			name: "read",
			arguments: { path: "https://docs.example.com/landlock.html" },
		};
		const result = {
			content: [{ type: "text" as const, text: "Landlock ABI versions" }],
			details: { spotlight: { tool: "read", holdout: true, savedTokens: 2535, plainTokens: 3253, outTokens: 718 } },
		};
		const message = assistant([call], 300);
		const prompt = { role: "user" as const, content: PROMPT, timestamp: 302 };
		const { sessionManager } = session;
		const kept = sessionManager.appendMessage({ role: "user", content: "read the docs", timestamp: 299 });
		await using ui = await nativeShell(mode.shell);
		const openRows = (): (string | undefined)[] => {
			const doc = ui.tern.doc(ui.sf);
			return (doc.tree("main").c ?? []).filter(row => !doc.settled.has(row.id)).map(row => row.p?.role);
		};
		const { eventController } = mode;
		const { id: toolCallId, name: toolName, arguments: args } = call;
		await eventController.handleEvent({ type: "message_start", message });
		await eventController.handleEvent({ type: "message_end", message });
		await eventController.handleEvent({ type: "tool_execution_start", toolCallId, toolName, args });
		await eventController.handleEvent({ type: "tool_execution_end", toolCallId, toolName, result, isError: false });
		await eventController.handleEvent({ type: "message_start", message: prompt });
		await drain(ui);
		expect(drawn(ui, "held out")).toBe(1);
		expect(openRows()).toEqual([]);

		// The live read is dated by its call, the replayed one by its result: compaction redraws its rows.
		sessionManager.appendMessage(message);
		sessionManager.appendMessage({
			role: "toolResult",
			toolCallId,
			toolName,
			...result,
			isError: false,
			timestamp: 301,
		});
		sessionManager.appendMessage(prompt);
		await compact(kept);
		await drain(ui);
		expect(drawn(ui, "held out")).toBe(1);
		expect(openRows()).toEqual([]);
	});

	it("does not resend evicted rows in full history", async () => {
		const kept = fillSession();
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		await drain(ui);
		evict(ui, "reply 0 ");
		const from = ui.tern.frames.length;
		await compact(kept);
		await drain(ui);
		expect(drawn(ui, "reply 0 ")).toBe(0);
		expect(JSON.stringify(ui.tern.opsSince(from)).length).toBeLessThan(LONG.length);
	});

	it("never shows a message twice when a notice above it goes", async () => {
		// Live-only rows are not redrawn: every row under one moves up when compaction redraws the chat.
		mode.showWarning("a live-only notice");
		const kept = fillSession();
		for (const message of session.sessionManager.buildSessionContext().messages) mode.addMessageToChat(message);
		await using ui = await nativeShell(mode.shell);
		await drain(ui);
		expect(drawn(ui, "a live-only notice")).toBe(1);
		expect(drawn(ui, PROMPT)).toBe(1);

		const from = ui.tern.frames.length;
		await compact(kept);
		const copies = new Set<number>();
		for (let i = 0; i < 12; i++) {
			ui.tern.pump();
			await nextTurn();
			copies.add(drawn(ui, PROMPT));
			ui.tern.ackAll();
		}
		await drain(ui);
		expect([...copies]).toEqual([1]);
		expect(drawn(ui, "a live-only notice")).toBe(0);
		expect(JSON.stringify(ui.tern.opsSince(from)).length).toBeLessThan(LONG.length);
	});

	it("draws what a full rebuild draws, compaction after compaction", async () => {
		const kept = fillSession();
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		const shape = async () => {
			await drain(ui);
			return ui.tern.doc(ui.sf).shape("main");
		};
		for (let round = 0; round < 2; round++) {
			await compact(kept);
			mode.rebuildChatFromMessages({ reuseRows: true });
			const reused = await shape();
			mode.rebuildChatFromMessages();
			expect(reused).toEqual(await shape());
			session.sessionManager.appendMessage({ role: "user", content: `later ${round}`, timestamp: 400 + round });
		}
		await drain(ui);
		expect(drawn(ui, PROMPT)).toBe(1);
	});

	it("drops the rows a collapsed history no longer holds", async () => {
		cfgDisplayCollapseCompacted.set(Settings.instance, true);
		const kept = fillSession();
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		await drain(ui);
		await compact(kept);
		await drain(ui);
		expect(drawn(ui, "reply 3 ")).toBe(0);
		expect(drawn(ui, PROMPT)).toBe(1);
	});

	it("keeps a just-submitted prompt last and drawn once", async () => {
		const kept = fillSession();
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		mode.startPendingSubmission({ text: "not in the session yet" });
		await drain(ui);
		await compact(kept);
		await drain(ui);
		expect(drawn(ui, "not in the session yet")).toBe(1);
		const main = JSON.stringify(ui.tern.doc(ui.sf).tree("main"));
		expect(main.indexOf("not in the session yet")).toBeGreaterThan(main.indexOf(PROMPT));
	});

	function stream(): void {
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
	}

	async function startRead(id: string): Promise<string> {
		const args = { path: `${id}.ts` };
		const message = assistant([{ type: "toolCall", id, name: "read", arguments: args }], 400);
		const entry = session.sessionManager.appendMessage(message);
		await mode.eventController.handleEvent({ type: "message_start", message });
		await mode.eventController.syncAssistantMessage(message);
		await mode.eventController.handleEvent({ type: "message_end", message });
		await mode.eventController.handleEvent({ type: "tool_execution_start", toolCallId: id, toolName: "read", args });
		return entry;
	}

	async function finishRead(toolCallId: string): Promise<void> {
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId,
			toolName: "read",
			content: [{ type: "text", text: "file contents" }],
			isError: false,
			timestamp: 401,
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

	it.each([false, true])("groups new reads with a previous read only if it is pending: %p", async pending => {
		await using ui = await nativeShell(mode.shell);
		stream();
		const kept = await startRead("before-compaction");
		const previous = mode.pendingTools.get("before-compaction")!;
		if (!pending) await finishRead("before-compaction");
		await drain(ui);
		await compact(kept);
		expect(mode.shell.transcript.blocks()).toContain(previous.block);
		if (pending) await finishRead("before-compaction");
		await startRead("after-compaction");
		const next = mode.pendingTools.get("after-compaction")!;
		await finishRead("after-compaction");
		await drain(ui);
		const nodes = ui.tern.doc(ui.sf).tree("main").c ?? [];
		const reads = nodes.flatMap(node =>
			node.k === "tool" && node.p?.role === "omp.tool.read" ? [[node.p.target, node.p.status]] : [],
		);
		expect(reads).toEqual(
			pending
				? [["before-compaction.ts, after-compaction.ts", "done"]]
				: [
						["before-compaction.ts", "done"],
						["after-compaction.ts", "done"],
					],
		);
		expect(next.block === previous.block).toBe(pending);
	});

	it("keeps the streaming reply below the history", async () => {
		const kept = fillSession();
		await using ui = await nativeShell(mode.shell);
		mode.rebuildChatFromMessages();
		stream();
		await mode.eventController.handleEvent({ type: "message_start", message: assistant([], 400) });
		const update = async (delta: string, text: string) => {
			const message = assistant([{ type: "text", text }], 400);
			await mode.eventController.handleEvent({
				type: "message_update",
				message,
				assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
			});
		};
		await update("streamed before", "streamed before");
		await drain(ui);
		expect(drawn(ui, "streamed before")).toBe(1);
		await compact(kept);
		await update(" and after", "streamed before and after");
		await drain(ui);
		const main = JSON.stringify(ui.tern.doc(ui.sf).tree("main"));
		expect(drawn(ui, "streamed before")).toBe(1);
		expect(main.indexOf("streamed before and after")).toBeGreaterThan(main.indexOf(PROMPT));
		expect(drawn(ui, PROMPT)).toBe(1);
	});
});

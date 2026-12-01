/**
 * Regression: a provider whose streamed tool-call id only materializes at agent-loop's `done`-time
 * mint (`ensureUniqueToolCallIds`) shows the change only on the final snapshot, so
 * `#handleMessageEnd` must reconcile per-index ids itself. Otherwise the `""`-keyed card ghosts
 * while `tool_execution_start` under the minted id mounts a second one and loses the stream preview.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { isSettled } from "@oh-my-pi/pi-tui";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import {
	assistantMessage,
	feed,
	messageUpdate,
	toolEnd,
	toolStart,
	useInteractiveMode,
} from "../../helpers/tcodingagen17";
import { blockText, transcriptText } from "../../helpers/transcript-text";

beforeAll(() => initTheme());

const call = (id: string, name: string, args: Record<string, unknown>): ToolCall => ({
	type: "toolCall",
	id,
	name,
	arguments: args,
});
const argsA = { file_path: "/tmp/a.ts", content: "x" };
const argsB = { file_path: "/tmp/b.ts", content: "y" };

describe("EventController reconciles streamed tool-call ids at message_end", () => {
	// Contexts built by a test; their pending tool cards are sealed in afterEach.
	const contexts: InteractiveModeContext[] = [];

	function setup(streaming: AssistantMessage = assistantMessage()) {
		const ctx = createInteractiveModeContext({ streamingMessage: streaming });
		ctx.streaming = ctx.presentAssistant();
		contexts.push(ctx);
		const controller = new EventController(ctx);
		const cards = (): PendingTool[] =>
			ctx.shell.transcript.blocks().flatMap(block => {
				const entry = ctx.transcriptEntry(block);
				return entry?.kind === "tool" && entry.tool.call ? [entry.tool] : [];
			});
		return { ctx, controller, cards, feed: (...events: object[]) => feed(controller, ...events) };
	}

	beforeEach(async () => {
		await Settings.init({ inMemory: true, cwd: process.cwd(), overrides: { "display.smoothStreaming": false } });
	});
	afterEach(() => {
		for (const ctx of contexts.splice(0)) for (const tool of ctx.pendingTools.values()) tool.seal();
		resetSettingsForTest();
		vi.restoreAllMocks();
	});

	it("settles the streamed empty-id card under the minted id, renamed, with no ghost at execution start", async () => {
		const streamed = assistantMessage([call("", "write", argsA)]);
		const { ctx, controller, cards, feed } = setup(streamed);
		await feed(messageUpdate(streamed));
		const card = ctx.pendingTools.get("");
		if (!card?.rename) throw new Error("Expected the streamed card");
		const rename = vi.spyOn(card, "rename");

		await feed({ type: "message_end", message: assistantMessage([call("call_1", "write", argsA)]) });
		// Presenters and refreshes by the final id see the live card.
		expect(rename).toHaveBeenCalledWith("call_1");
		await feed(toolStart("call_1", "write", argsA));

		expect([...ctx.pendingTools.keys()]).toEqual(["call_1"]);
		expect(ctx.pendingTools.get("call_1")).toBe(card);
		expect(cards()).toHaveLength(1);
		controller.dispose();
	});

	it("keeps one settled card per sibling when a reused id splits at message_end", async () => {
		// Both siblings stream under one reused id, sharing one card; agent-loop re-keys the second
		// at `done`. The still-referenced id keeps the streamed card (and preview); the sibling gets its own.
		const streamed = assistantMessage([call("call-1", "write", argsA), call("call-1", "write", argsB)]);
		const { ctx, controller, cards, feed } = setup(streamed);
		await feed(messageUpdate(streamed));
		const shared = ctx.pendingTools.get("call-1")!;
		const preview = vi.spyOn(shared, "updateStreamPreview");
		const args = vi.spyOn(shared, "updateArgs");
		await feed({ type: "tool_stream_update", toolCallId: "call-1", update: { text: "writing" } });
		expect(preview).toHaveBeenCalledWith({ text: "writing" });

		await feed({
			type: "message_end",
			message: assistantMessage([call("call-1", "write", argsA), call("call-1_dup1", "write", argsB)]),
		});
		expect(ctx.pendingTools.get("call-1")).toBe(shared);
		expect(ctx.pendingTools.has("call-1_dup1")).toBe(false);
		// The kept card renders its own args, not the sibling's (the last writer while shared).
		expect(args).toHaveBeenLastCalledWith(argsA, "call-1");

		await feed(toolStart("call-1", "write", argsA), toolStart("call-1_dup1", "write", argsB));
		const split = ctx.pendingTools.get("call-1_dup1");
		expect(ctx.pendingTools.get("call-1")).toBe(shared);
		expect(split).toBeDefined();
		expect(new Set(cards())).toEqual(new Set([shared, split!]));

		await feed(toolEnd("call-1", "write", "ok:a"), toolEnd("call-1_dup1", "write", "ok:b"));
		expect(ctx.pendingTools.size).toBe(0);
		controller.dispose();
	});

	it("retires later output after a provider replay discards a streamed tool preview", async () => {
		const stale = call("discarded-attempt", "write", { path: "/tmp/stale.ts", content: "draft" });
		const streamed = assistantMessage([
			{ type: "thinking", thinking: "First attempt" },
			{ type: "thinking", thinking: "Still preparing" },
			stale,
		]);
		const { ctx, controller } = setup(streamed);
		const dispatch = async (...events: object[]) => {
			for (const event of events) await controller.dispatchSessionEvent(event as never);
		};
		try {
			await dispatch(
				messageUpdate(streamed, { type: "toolcall_start", contentIndex: 2 }),
				// Flush the first preview before the transport retries.
				{ type: "tool_stream_update", toolCallId: stale.id, toolName: stale.name, update: {} },
			);
			const staleCard = ctx.pendingTools.get(stale.id);
			expect(staleCard?.call).toBeDefined();

			const recoveredCall = call("recovered-attempt", "write", { path: "/tmp/recovered.ts", content: "complete" });
			const recovered = assistantMessage([{ type: "thinking", thinking: "Recovered attempt" }, recoveredCall]);
			// A second provider `start` arrives as message_update; its empty snapshot may be coalesced away.
			await dispatch(
				messageUpdate(assistantMessage(), { type: "start" }),
				messageUpdate(recovered, { type: "toolcall_start", contentIndex: 1 }),
				{ type: "message_end", message: recovered },
				toolStart(recoveredCall.id, "write", recoveredCall.arguments),
				toolEnd(recoveredCall.id, "write", "Written"),
			);

			ctx.presentAssistant(assistantMessage("Following final answer"));
			// A finished reply settles on the next microtask.
			await Promise.resolve();
			// Nothing pins retirement: every block can move into scrollback.
			for (const block of ctx.shell.transcript.blocks()) expect(isSettled(block.node)).toBe(true);
			const rendered = transcriptText(ctx.shell, 100);
			expect(rendered).toContain("Following final answer");
			expect(rendered).toContain("Recovered attempt");
			expect(rendered).not.toContain("First attempt");
			expect(rendered).not.toContain("stale.ts");
			expect(ctx.shell.transcript.blocks()).not.toContain(staleCard!.block);
			expect(ctx.pendingTools.size).toBe(0);
		} finally {
			controller.dispose();
		}
	});

	it.each(["mounted", "deferred"] as const)(
		"retires a running read after replay drops its %s sibling preview",
		async state => {
			const { ctx, controller, feed } = setup();
			try {
				const preview = assistantMessage([
					call("executing-read", "read", { path: "/tmp/running.ts" }),
					call("discarded-read", "read", state === "mounted" ? { path: "/tmp/discarded.ts" } : {}),
				]);
				await feed(
					messageUpdate(preview, { type: "toolcall_start", contentIndex: 1 }),
					toolStart("executing-read", "read", { path: "/tmp/running.ts" }),
				);
				const group = ctx.pendingTools.get("executing-read");
				if (!group?.group) throw new Error("Expected a grouped read");
				expect(ctx.pendingTools.get("discarded-read")).toBe(state === "mounted" ? group : undefined);
				await feed(messageUpdate(assistantMessage(), { type: "start" }));

				expect(blockText(group.block, 100)).not.toContain("discarded.ts");
				expect(isSettled(group.block.node)).toBe(false);
				await feed(toolEnd("executing-read", "read", "Read completed"));
				expect(isSettled(group.block.node)).toBe(true);
				expect(ctx.pendingTools.size).toBe(0);
			} finally {
				controller.dispose();
			}
		},
	);

	it("replaces post-tool text when a replay reuses an id whose preview card was deferred", async () => {
		const { ctx, controller, feed } = setup();
		const segment = (args: Record<string, unknown>, text: string) =>
			messageUpdate(assistantMessage([call("reused-read", "read", args), { type: "text", text }]), {
				type: "text_delta",
				contentIndex: 1,
				delta: text,
			});
		try {
			await feed(segment({}, "Discarded assistant segment"));
			expect(ctx.pendingTools.has("reused-read")).toBe(false);
			await feed(
				messageUpdate(assistantMessage(), { type: "start" }),
				segment({ path: "/tmp/recovered.ts" }, "Recovered assistant segment"),
			);
			const rendered = transcriptText(ctx.shell, 100);
			expect(rendered).toContain("Recovered assistant segment");
			expect(rendered).not.toContain("Discarded assistant segment");
		} finally {
			controller.dispose();
		}
	});
});

describe("InteractiveMode re-keys a streamed tool card when its id changes mid-stream", () => {
	const CMD = "which psql";
	const READ_PATH = "src/index.ts";
	const bash = (id: string) => call(id, "bash", { command: CMD });
	const toolUse = (content: AssistantMessage["content"]) => assistantMessage(content, { stopReason: "toolUse" });

	const fixture = useInteractiveMode({ streaming: true });
	const { send } = fixture;

	const blocksShowing = (text: string) =>
		fixture.mode.shell.transcript.blocks().filter(block => blockText(block).includes(text));

	/** Streams `at(from)`, then a delta that fills its id to `at(to)`. */
	async function streamIdChange(at: (id: string) => ToolCall, from: string, to: string) {
		await send(
			{ type: "agent_start" },
			{ type: "message_start", message: toolUse([]) },
			messageUpdate(toolUse([at(from)]), { type: "toolcall_start", contentIndex: 0 }),
			messageUpdate(toolUse([at(to)]), { type: "toolcall_delta", contentIndex: 0, delta: "{}" }),
		);
	}

	// Copilot streams the block before its id (empty, then filled) or grows a piped id across deltas.
	it.each([
		["populated after the block appears", "", "call-real"],
		["grown across deltas (piped copilot id)", "call-x", "call-x|abc123=="],
	])("reuses one bash card when its id is %s", async (_label, from, to) => {
		await streamIdChange(bash, from, to);
		expect(blocksShowing(CMD)).toHaveLength(1);
		await send(
			{ type: "message_end", message: toolUse([bash(to)]) },
			toolStart(to, "bash", { command: CMD }),
			toolEnd(to, "bash", "(no output)", { isError: true }),
			{ type: "message_end", message: toolUse([bash(to)]) },
		);
		expect(blocksShowing(CMD)).toHaveLength(1);
		// The result routes into the surviving card (no orphaned pending preview).
		expect(transcriptText(fixture.mode.shell)).toContain("(no output)");
	});

	it("re-keys a grouped read when its id is populated after the block appears", async () => {
		await streamIdChange(id => call(id, "read", { path: READ_PATH, i: "Inspect entrypoint" }), "", "read-real");
		expect(fixture.mode.pendingTools.has("")).toBeFalse();
		expect(fixture.mode.pendingTools.has("read-real")).toBeTrue();
		expect(blocksShowing(READ_PATH)).toHaveLength(1);
	});

	it("settles a held server-resolved completion after the tool-call id is re-keyed", async () => {
		const todo = (id: string) => call(id, "todo", {});
		await send(
			{ type: "agent_start" },
			{ type: "message_start", message: toolUse([]) },
			messageUpdate(toolUse([todo("")]), { type: "toolcall_start", contentIndex: 0 }),
			// A server-resolved completion (Cursor todo) arrives under the real id before the id delta: held.
			toolEnd("todo-real", "todo", "todo done", { details: { phases: [] } }),
		);
		expect(fixture.mode.pendingTools.has("todo-real")).toBeFalse();
		// The re-key consumes the held completion and settles the migrated card.
		await send(messageUpdate(toolUse([todo("todo-real")]), { type: "toolcall_delta", contentIndex: 0, delta: "{}" }));
		expect(fixture.mode.pendingTools.has("todo-real")).toBeFalse();
		expect(fixture.mode.pendingTools.has("")).toBeFalse();
	});
});

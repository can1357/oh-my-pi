/**
 * While a tool call's arguments stream (`partialJson` still open), ToolArgsRevealController paces the
 * pending preview with growing prefixes of the raw stream; once the JSON closes the final parsed
 * arguments render as-is (snap), mirroring how assistant text snaps at message_end.
 */
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { kStreamingPartialJson } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { resetSettingsForTest, Settings, settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import { STREAMING_REVEAL_FRAME_MS } from "@oh-my-pi/pi-coding-agent/modes/controllers/streaming-reveal";
import { cfgDisplaySmoothStreaming } from "@oh-my-pi/pi-coding-agent/modes/settings";
import type { PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import { initTheme } from "../../../src/ui/theme/service";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistantMessage, feed, messageUpdate, toolStart } from "../../helpers/tcodingagen17";
import { blockText } from "../../helpers/transcript-text";

beforeAll(() => initTheme());
beforeEach(async () => {
	await Settings.init({ inMemory: true, cwd: process.cwd() });
});
afterEach(() => {
	vi.useRealTimers();
	resetSettingsForTest();
	vi.restoreAllMocks();
});

/** A one-call message whose call streams `partial` (omitted once the JSON closed). */
function streaming(id: string, name: string, partial?: string, args: Record<string, unknown> = {}): AssistantMessage {
	const call = { type: "toolCall" as const, id, name, arguments: args };
	return assistantMessage([partial === undefined ? call : { ...call, [kStreamingPartialJson]: partial }]);
}

function setup(message: AssistantMessage, tool?: AgentTool) {
	const pendingTools = new Map<string, PendingTool>();
	let approvalWaiter: ((toolCallId: string) => Promise<void>) | undefined;
	const extensionRunner = {
		setToolApprovalPreviewWaiter(waiter: (toolCallId: string) => Promise<void>) {
			approvalWaiter = waiter;
			return () => {
				if (approvalWaiter === waiter) approvalWaiter = undefined;
			};
		},
	};
	const ctx = createInteractiveModeContext({
		streamingMessage: message,
		pendingTools,
		session: { getToolByName: () => tool, extensionRunner },
	});
	ctx.streaming = ctx.presentAssistant();
	// Every args frame a card receives after it mounts (its first args come with the spec).
	const argsFrames: Record<string, unknown>[] = [];
	const presentToolCall = ctx.presentToolCall;
	ctx.presentToolCall = (spec, options) => {
		const card = presentToolCall(spec, options);
		const updateArgs = card.updateArgs.bind(card);
		card.updateArgs = (args, toolCallId) => {
			argsFrames.push(args as Record<string, unknown>);
			updateArgs(args, toolCallId);
		};
		return card;
	};
	const controller = new EventController(ctx);
	return {
		controller,
		argsFrames,
		text: (id: string) => blockText(pendingTools.get(id)!.block, 100),
		card: (id: string) => pendingTools.get(id)!,
		feed: (...events: object[]) => feed(controller, ...events),
		approvalWaiter: () => approvalWaiter,
	};
}

/** Advances `frames` reveal frames and reports whether any args frame landed meanwhile. */
function ticked(argsFrames: unknown[], frames: number): boolean {
	const before = argsFrames.length;
	vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * frames);
	return argsFrames.length !== before;
}

describe("EventController paces streamed tool args", () => {
	it("reveals the initial slice immediately, then paces growth across message_updates", async () => {
		vi.useFakeTimers();
		const content = "x".repeat(400);
		const target = `{"path":"/tmp/a.ts","content":"${content}"}`;
		// The seed holds the complete `path` field, so the first dispatch already shows the real path.
		const seed = target.slice(0, 35);
		const first = streaming("tc-1", "write", seed);
		const { argsFrames, text, feed } = setup(first);
		await feed(messageUpdate(first));
		// Mounted with the seeded prefix; no updateArgs yet.
		expect(argsFrames).toHaveLength(0);
		expect(text("tc-1")).toContain("/tmp/a.ts");

		await feed(messageUpdate(streaming("tc-1", "write", target)));
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 3);
		expect(argsFrames.length).toBeGreaterThan(0);
		let previousLength = seed.length;
		for (const frame of argsFrames) {
			const prefix = frame.__partialJson;
			if (typeof prefix !== "string") throw new Error("Expected __partialJson string on paced frame");
			expect(target.startsWith(prefix)).toBe(true);
			expect(prefix.length).toBeLessThan(target.length);
			expect(prefix.length).toBeGreaterThanOrEqual(previousLength);
			previousLength = prefix.length;
		}

		// The JSON closed: providers drop `partialJson` and deliver final args, which snap in.
		const finalArgs = { path: "/tmp/a.ts", content };
		await feed(messageUpdate(streaming("tc-1", "write", undefined, finalArgs)));
		expect(argsFrames.at(-1)).toBe(finalArgs);
		expect(ticked(argsFrames, 5)).toBe(false);
	});

	it("streams the full target through unpaced when smoothing is disabled", async () => {
		cfgDisplaySmoothStreaming.set(settings, false);
		vi.useFakeTimers();
		const target = `{"path":"/tmp/a.ts","content":"abc"}`;
		const message = streaming("tc-1", "write", target, { path: "/tmp/a.ts" });
		const { argsFrames, feed } = setup(message);
		await feed(messageUpdate(message), messageUpdate(message));
		expect(argsFrames.at(-1)?.__partialJson).toBe(target);
		expect(ticked(argsFrames, 5)).toBe(false);
	});

	it("reconciles validated full args on tool_execution_start when the closing args update never lands", async () => {
		vi.useFakeTimers();
		const content = "y".repeat(50);
		const message = streaming("tc-1", "write", `{"path":"/tmp/exec.ts","content":"${content}"}`);
		const { text, feed } = setup(message);
		await feed(messageUpdate(message));
		expect(text("tc-1")).toContain("/tmp/exec.ts");
		// tool_execution_start is the one event every path emits with validated args.
		await feed(toolStart("tc-1", "write", { path: "/tmp/exec.ts", content }));
		expect(text("tc-1")).toContain("/tmp/exec.ts");
		// The reveal entry was cancelled: a late tick cannot re-truncate the body.
		vi.advanceTimersByTime(STREAMING_REVEAL_FRAME_MS * 5);
		expect(text("tc-1")).toContain("/tmp/exec.ts");
	});

	it("names a streaming hashline edit's file from its payload header before the args close", async () => {
		// The path lives only inside `input`: the card must parse it with the tool's mode.
		const message = streaming("tc-hl", "edit", `{"input":"[src/streamed-target.ts#A1B2]\\nPUT 3\\n+hello`);
		const { text, feed } = setup(message, { mode: "hashline" } as unknown as AgentTool);
		await feed(messageUpdate(message));
		expect(text("tc-hl")).toContain("src/streamed-target.ts");
	});

	it("holds approval until the native final edit preview is ready", async () => {
		const args = { path: "/tmp/approval.ts", old_string: "old", new_string: "ISSUE_7957_PROPOSED_EDIT" };
		const message = streaming("tc-approval", "edit", undefined, args);
		const { card, feed, approvalWaiter } = setup(message, { mode: "replace" } as unknown as AgentTool);
		const previewUpdate = (generation: number, streaming: boolean) => ({
			type: "tool_stream_update",
			toolCallId: "tc-approval",
			toolName: "edit",
			update: {
				generation,
				streaming,
				files: [{ path: args.path, diff: "@@ -1 +1 @@\n-old\n+ISSUE_7957_PROPOSED_EDIT", firstChangedLine: 1 }],
			},
		});
		await feed(previewUpdate(1, true), messageUpdate(message));

		const waiter = approvalWaiter();
		if (!waiter) throw new Error("expected the TUI approval-preview waiter");
		let approvalReady = false;
		const waiting = waiter("tc-approval").then(() => {
			approvalReady = true;
		});
		await feed(toolStart("tc-approval", "edit", args));
		await Promise.resolve();
		expect(approvalReady).toBe(false);

		await feed(previewUpdate(2, false));
		await waiting;
		// The card holds the final preview the approval dialog was waiting for.
		expect(JSON.stringify(card("tc-approval").call?.state().renderContext?.streamPreview)).toContain(
			"ISSUE_7957_PROPOSED_EDIT",
		);
	});
});

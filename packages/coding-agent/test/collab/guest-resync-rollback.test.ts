/**
 * A failed collab guest resync (the staged transcript rebuild throws) keeps the
 * visible transcript, so every live tool block it orphaned — still pending, or
 * settled into the event controller's displaceable wait/todo trackers — must be
 * sealed in place (animation stopped, row kept), and the trackers emptied.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fsp from "node:fs/promises";
import { CollabGuestLink } from "@oh-my-pi/pi-coding-agent/collab/guest";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { InteractiveModeContext, PendingTool } from "@oh-my-pi/pi-coding-agent/modes/types";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { currentTheme, setCurrentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { cleanupCollab, guestContext, welcomingRoom } from "../helpers/ucodingagen12";
import { installInMemoryRelay } from "./helpers/in-memory-relay";

const restoreTheme = currentTheme();
afterAll(() => setCurrentTheme(restoreTheme));

beforeEach(async () => {
	resetSettingsForTest();
	await Settings.init({ inMemory: true });
	installInMemoryRelay();
	spyOn(Bun, "write").mockResolvedValue(0);
	spyOn(fsp, "rename").mockResolvedValue(undefined);
});

afterEach(async () => {
	await cleanupCollab();
	mock.restore();
	resetSettingsForTest();
});

/** A context whose transcript rebuild fails like a broken staged replay. */
function failingResyncContext(): InteractiveModeContext {
	const ctx = guestContext({ renderInitialMessages: () => Promise.reject(new Error("staged rebuild boom")) });
	Object.defineProperty(ctx, "eventController", { value: new EventController(ctx), configurable: true });
	return ctx;
}

/** Join `ctx` to a room whose host welcomes it, expecting the join to fail on the rebuild. */
async function joinFailingRoom(ctx: InteractiveModeContext, roomId: string): Promise<void> {
	const room = await welcomingRoom(roomId);
	const guest = new CollabGuestLink(ctx);
	try {
		await expect(guest.join(room.link)).rejects.toThrow("staged rebuild boom");
	} finally {
		room.socket.close();
		await guest.leave("test cleanup").catch(() => {});
	}
}

const evalCall = (id: string, ctx: InteractiveModeContext) =>
	ctx.presentToolCall({ name: "eval", args: { language: "py", code: "x" }, tool: undefined, id, cwd: process.cwd() });

describe("collab guest resync rollback", () => {
	it("seals a displaceable wait card in place and empties the controller's trackers", async () => {
		const ctx = failingResyncContext();
		const controller = ctx.eventController;
		// A `wait` whose result settles while its job still runs: a displaceable card.
		await controller.handleEvent({
			type: "tool_execution_start",
			toolCallId: "wait-1",
			toolName: "wait",
			args: {},
		} as AgentSessionEvent);
		await controller.handleEvent({
			type: "tool_execution_end",
			toolCallId: "wait-1",
			toolName: "wait",
			isError: false,
			result: {
				content: [{ type: "text", text: "" }],
				details: {
					op: "wait",
					jobs: [{ id: "j0", type: "task", status: "running", label: "job 0", durationMs: 1 }],
				},
			},
		} as AgentSessionEvent);
		// The running wait left `pendingTools` for the controller's displaceable tracker.
		expect(ctx.pendingTools.size).toBe(0);
		const entry = ctx.shell.transcript
			.blocks()
			.map(block => ctx.transcriptEntry(block))
			.find(e => e?.kind === "tool");
		if (entry?.kind !== "tool") throw new Error("expected the wait to present a tool card");
		const seal = spyOn(entry.tool, "seal");

		await joinFailingRoom(ctx, "resync-displaceable-room");
		expect(seal).toHaveBeenCalledTimes(1);
		expect(controller.takeDisplaceableComponents()).toEqual([]);
		expect(ctx.shell.transcript.blocks()).toContain(entry.tool.block);
	});

	it("seals both pending and displaceable blocks, keeping their rows", async () => {
		const ctx = failingResyncContext();
		const pending = evalCall("call-1", ctx);
		ctx.pendingTools.set("call-1", pending);
		const displaceable = evalCall("call-2", ctx);
		const takeDisplaceable = spyOn(ctx.eventController, "takeDisplaceableComponents").mockReturnValue([
			displaceable,
		] as PendingTool[]);
		const seals = [spyOn(pending, "seal"), spyOn(displaceable, "seal")];

		await joinFailingRoom(ctx, "resync-pending-room");
		expect(takeDisplaceable).toHaveBeenCalledTimes(1);
		for (const seal of seals) expect(seal).toHaveBeenCalledTimes(1);
		expect(ctx.shell.transcript.blocks()).toEqual(expect.arrayContaining([pending.block, displaceable.block]));
	});
});

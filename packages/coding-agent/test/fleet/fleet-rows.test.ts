/**
 * Fleet rows (receipts, sent rows) a native host draws the moment they happen: the session saves
 * each at once, kept out of context, even while a run is live, and after the boundary of a `/clear`
 * that is clearing the conversation, drawn once saved.
 */
import { describe, expect, it, vi } from "bun:test";
import { AgentLifecycleManager } from "../../src/registry/agent-lifecycle";
import type { AgentSessionHandle } from "../../src/session/agent-session-handle";
import { SessionMemory } from "../../src/session/session-memory";
import { FLEET_SENT_MESSAGE_TYPE } from "../../src/ui/fleet/types";
import { useInteractiveMode } from "../helpers/tcodingagen17";
import { transcriptText } from "../helpers/transcript-text";

describe("fleet rows", () => {
	const fixture = useInteractiveMode({ streaming: true });

	it("are saved where they showed while a run is live, kept out of context", async () => {
		const prompt = vi.fn(async () => {});
		const live = { activeToolExecutionUpdates: () => [], prompt } as unknown as AgentSessionHandle;
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(live);
		await fixture.mode.sendToAgent("UxDialogs", "tighten the radius");
		const rows = fixture.session.sessionManager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === FLEET_SENT_MESSAGE_TYPE);
		expect(rows).toMatchObject([
			{ display: true, excludeFromContext: true, details: { ref: "UxDialogs", text: "tighten the radius" } },
		]);
		expect(prompt).toHaveBeenCalledTimes(1);
	});
});

describe("fleet rows across /clear", () => {
	const fixture = useInteractiveMode();

	it("are saved after the boundary of a /clear that clears the conversation while they are written", async () => {
		const live = {
			activeToolExecutionUpdates: () => [],
			prompt: vi.fn(async () => {}),
		} as unknown as AgentSessionHandle;
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(live);
		// `/clear` parks in its memory reset: after its reset point and before its boundary write.
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
		});
		const clearing = fixture.session.resetSessionContext();
		await reached.promise;
		try {
			await fixture.mode.sendToAgent("UxDialogs", "tighten the radius");
		} finally {
			release.resolve();
		}
		expect(await clearing).toBeDefined();
		await fixture.session.waitForIdle();
		const entries = fixture.session.sessionManager.getEntries();
		const boundary = entries.findIndex(entry => entry.type === "reset_boundary");
		const row = entries.findIndex(
			entry => entry.type === "custom_message" && entry.customType === FLEET_SENT_MESSAGE_TYPE,
		);
		expect(boundary).toBeGreaterThan(-1);
		expect(row).toBeGreaterThan(boundary);
	});

	it("are drawn once saved, and drawn again after /clear replaces the transcript", async () => {
		const live = {
			activeToolExecutionUpdates: () => [],
			prompt: vi.fn(async () => {}),
		} as unknown as AgentSessionHandle;
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockResolvedValue(live);
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		vi.spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockImplementationOnce(async () => {
			reached.resolve();
			await release.promise;
		});
		const savedAtPaint: boolean[] = [];
		const present = fixture.mode.presentMessage.bind(fixture.mode);
		vi.spyOn(fixture.mode, "presentMessage").mockImplementation((message, options) => {
			if (message.role === "custom" && message.customType === FLEET_SENT_MESSAGE_TYPE) {
				savedAtPaint.push(
					fixture.session.sessionManager
						.getEntries()
						.some(
							entry =>
								entry.type === "custom_message" &&
								entry.customType === FLEET_SENT_MESSAGE_TYPE &&
								JSON.stringify(entry).includes("tighten the radius"),
						),
				);
			}
			return present(message, options);
		});
		const resetting = fixture.mode.handleResetContextCommand();
		await reached.promise;
		let drawnWhileHeld = "";
		try {
			await fixture.mode.sendToAgent("UxDialogs", "tighten the radius");
			drawnWhileHeld = transcriptText(fixture.mode.shell);
		} finally {
			release.resolve();
		}
		await resetting;
		await fixture.session.waitForIdle();
		expect(drawnWhileHeld).not.toContain("tighten the radius");
		expect(transcriptText(fixture.mode.shell)).toContain("tighten the radius");
		expect(savedAtPaint).toEqual([true, true]);
	});
});

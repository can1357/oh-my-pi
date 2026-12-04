import { describe, expect, it, vi } from "bun:test";
import { EventController } from "@oh-my-pi/pi-coding-agent/modes/controllers/event-controller";
import type { SyncEndUpdate } from "@oh-my-pi/pi-coding-agent/session/sync-end-gate";
import { createInteractiveModeContext } from "../../helpers/interactive-mode-context";
import { assistant } from "../../helpers/t-coding-agen-1";

function fixture() {
	let notify: ((update: SyncEndUpdate) => void) | undefined;
	const ctx = createInteractiveModeContext({
		session: {
			onSyncEnd: listener => {
				notify = listener;
				return () => {};
			},
		},
	});
	const workingRow = vi.spyOn(ctx, "setWorkingMessage");
	const controller = new EventController(ctx);
	controller.subscribeToAgent();
	return { ctx, controller, workingRow, notify: (update: SyncEndUpdate) => notify!(update) };
}

describe("EventController advisor.syncEnd working row", () => {
	it("names each phase of a held reply and gives the row back when the reply shows", () => {
		const { workingRow, notify } = fixture();
		notify({ phase: "writing" });
		notify({ phase: "reviewing" });
		notify({ phase: undefined });
		expect(workingRow.mock.calls).toEqual([["Writing reply…"], ["Reviewing reply…"], []]);
	});

	it("draws a replaced draft folded while the rewrite runs", async () => {
		const { ctx, controller, workingRow, notify } = fixture();
		const draft = assistant("draft answer");
		notify({ phase: "revising", replacedDraft: draft });
		await controller.runSerialized(async () => {});

		expect(workingRow.mock.calls).toEqual([["Revising reply…"]]);
		expect(ctx.presentAssistant).toHaveBeenCalledWith(draft, { replacedDraft: true });
	});
});

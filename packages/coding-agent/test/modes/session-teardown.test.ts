import { describe, expect, it } from "bun:test";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createSessionTeardown } from "../../src/modes/session-teardown";

describe("createSessionTeardown (#4080)", () => {
	it.each([
		{ draft: "unsent text", reason: postmortem.Reason.SIGTERM },
		{ draft: "", reason: undefined },
	])("persists the first draft and shutdown reason exactly once ($reason)", async ({ draft, reason }) => {
		let editorText: string = draft;
		const events: unknown[] = [];
		const release = Promise.withResolvers<void>();
		const teardown = createSessionTeardown({
			getDraftText: () => {
				events.push("snapshot");
				return editorText;
			},
			beginDispose: () => {
				events.push("begin dispose");
			},
			saveDraft: async text => {
				events.push({ save: text });
				await release.promise;
				events.push("saved");
			},
			disposeSession: async reason => {
				events.push({ dispose: reason });
			},
		});

		const first = teardown(reason);
		editorText = "late edit";
		const second = teardown(postmortem.Reason.MANUAL);
		try {
			expect(events).toEqual(["snapshot", "begin dispose", { save: draft }]);
		} finally {
			release.resolve();
		}
		await Promise.all([first, second]);
		await teardown();
		expect(events).toEqual(["snapshot", "begin dispose", { save: draft }, "saved", { dispose: reason }]);
	});

	it("still disposes when saving the draft fails", async () => {
		let disposed = false;
		const teardown = createSessionTeardown({
			getDraftText: () => "draft",
			beginDispose: () => {},
			saveDraft: async () => {
				throw new Error("disk full");
			},
			disposeSession: async () => {
				disposed = true;
			},
		});
		await teardown();
		expect(disposed).toBe(true);
	});
});

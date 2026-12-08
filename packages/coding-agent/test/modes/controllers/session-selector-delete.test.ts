import { afterEach, beforeAll, describe, expect, it, vi } from "bun:test";
import { initTheme } from "../../../src/ui/theme/service";
import { mountSessionSelector, sessionEntry } from "../../helpers/session-selector";

beforeAll(() => initTheme());
afterEach(() => vi.restoreAllMocks());

function mount(result: () => Promise<boolean>) {
	const onDelete = vi.fn(result);
	const picker = mountSessionSelector({
		sessions: [
			sessionEntry("session-a", "Alpha", "2024-01-03T00:00:00Z"),
			sessionEntry("session-b", "Beta", "2024-01-02T00:00:00Z"),
		],
		onDelete,
	});
	return {
		picker,
		onDelete,
		/** Resolves once every delete the picker asked for has settled (its reaction runs first). */
		deletes: () => Promise.allSettled(onDelete.mock.results.map(result => result.value)),
	};
}

describe("session picker delete confirmation", () => {
	it.each([
		["Delete", "delete", async () => true, false, undefined],
		["Backspace on an empty query (macOS Fn+Backspace)", "backspace", async () => true, false, undefined],
		["Delete when delete is canceled upstream", "delete", async () => false, true, undefined],
		[
			"Delete when the delete fails",
			"delete",
			async () => {
				throw new Error("disk failed");
			},
			true,
			"Error: disk failed",
		],
	])("%s asks about the selected session, then applies the outcome", async (_name, key, result, kept, error) => {
		const { picker, onDelete, deletes } = mount(result);
		picker.press(key);
		expect(picker.screen()).toContain("Delete session?");
		expect(picker.screen()).toContain("Alpha");
		expect(picker.screen()).not.toContain("Beta");

		picker.press("enter");
		await deletes();
		const screen = picker.screen();
		expect(onDelete).toHaveBeenCalledTimes(1);
		expect(screen.includes("Alpha")).toBe(kept);
		expect(screen).toContain("Beta");
		expect(screen).not.toContain("Delete session?");
		if (error) expect(screen).toContain(error);
		else expect(screen).not.toContain("Error:");
	});

	it("Backspace with a non-empty search query edits the query, not the session", async () => {
		const { picker, onDelete, deletes } = mount(async () => true);
		picker.press(..."alpha");
		expect(picker.screen()).toContain("alpha");

		picker.press("backspace");
		await deletes();
		const screen = picker.screen();
		expect(onDelete).not.toHaveBeenCalled();
		expect(screen).not.toContain("Delete session?");
		expect(screen).toContain("alph");
		expect(screen).not.toContain("alpha");
	});
});

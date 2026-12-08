import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

describe("/fresh slash command", () => {
	it("awaits provider-state refresh before resolving", async () => {
		const deferred = Promise.withResolvers<void>();
		const h = tuiSlash({ handleFreshCommand: vi.fn(() => deferred.promise) });
		let settled = false;
		const execution = h.run("/fresh").then(result => {
			settled = true;
			return result;
		});
		await Promise.resolve();
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
		expect(h.handleFreshCommand).toHaveBeenCalledTimes(1);
		expect(settled).toBe(false);

		deferred.resolve();
		expect(await execution).toBe(true);
	});
});

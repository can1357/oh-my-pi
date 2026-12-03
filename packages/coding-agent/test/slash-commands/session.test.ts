import { describe, expect, it, vi } from "bun:test";
import { tuiSlash } from "../helpers/codingagen-29";

const harness = () =>
	tuiSlash({
		handleSessionCommand: vi.fn(async () => {}),
		handleSessionDeleteCommand: vi.fn(async () => {}),
		showSessionPinSelector: vi.fn(async () => {}),
	});
type Handler = "handleSessionCommand" | "handleSessionDeleteCommand" | "showSessionPinSelector";

describe("/session slash command", () => {
	// Info and the account picker clear the editor once they finish; delete clears it up front.
	it.each([
		["/session", "handleSessionCommand", false],
		["/session pin", "showSessionPinSelector", false],
		["/session delete", "handleSessionDeleteCommand", true],
	] as const)("awaits %s before resolving", async (input, handler: Handler, clearsFirst) => {
		const h = harness();
		const deferred = Promise.withResolvers<void>();
		h[handler].mockImplementation(() => deferred.promise);
		let settled = false;
		const execution = h.run(input).then(result => {
			settled = true;
			return result;
		});
		await Promise.resolve();
		expect(h[handler]).toHaveBeenCalledTimes(1);
		expect(h.composer.clearDraft.mock.calls.length).toBe(clearsFirst ? 1 : 0);
		expect(settled).toBe(false);

		deferred.resolve();
		expect(await execution).toBe(true);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});

	it.each([
		["/session info", "handleSessionCommand", false],
		["/session delete", "handleSessionDeleteCommand", true],
	] as const)("propagates %s failures", async (input, handler: Handler, clearsFirst) => {
		const h = harness();
		const failure = new Error("failed");
		h[handler].mockImplementation(async () => {
			throw failure;
		});
		await expect(h.run(input)).rejects.toBe(failure);
		expect(h[handler]).toHaveBeenCalledTimes(1);
		expect(h.composer.clearDraft.mock.calls.length).toBe(clearsFirst ? 1 : 0);
		if (handler === "handleSessionCommand") expect(h.handleSessionDeleteCommand).not.toHaveBeenCalled();
	});
});

import { describe, expect, it, vi } from "bun:test";
import { acpSlash, tuiSlash } from "../helpers/codingagen-29";

describe("/retry slash command", () => {
	it.each([
		[true, 0],
		[false, 1],
	])("clears the editor after a retry that started: %p", async (didRetry, statuses) => {
		const retry = vi.fn(async () => didRetry);
		const h = tuiSlash({ session: { retry }, viewSession: { retry } });
		expect(await h.run("/retry")).toBe(true);
		expect(retry).toHaveBeenCalledTimes(1);
		expect(h.showStatus.mock.calls).toEqual(statuses ? [["Nothing to retry"]] : []);
		expect(h.composer.clearDraft).toHaveBeenCalledWith({ recall: false });
	});
});

describe("/retry dispatch (ACP)", () => {
	const acp = ({ isStreaming = false, retryResult = false, withKeepOpen = true } = {}) => {
		const retry = vi.fn(async () => retryResult);
		const keepTurnOpenUntilIdle = vi.fn(async () => {});
		return {
			retry,
			keepTurnOpenUntilIdle,
			...acpSlash({ isStreaming, retry }, withKeepOpen ? { keepTurnOpenUntilIdle } : {}),
		};
	};

	it("refuses to retry while streaming", async () => {
		const h = acp({ isStreaming: true });
		expect(await h.run("/retry")).toEqual({ consumed: true, failed: true });
		expect(h.retry).not.toHaveBeenCalled();
		expect(h.printed()).toContain("before retrying");
	});

	it("reports when there is nothing to retry", async () => {
		const h = acp();
		expect(await h.run("/retry")).toEqual({ consumed: true, failed: true });
		expect(h.output).toHaveBeenCalledWith("Nothing to retry.");
		expect(h.keepTurnOpenUntilIdle).not.toHaveBeenCalled();
	});

	// RPC/TUI hosts stream the continuation themselves: RPC's `prompt` awaits this dispatcher before
	// responding, so blocking would break `RpcClient.prompt()`'s immediate return and strand an `abort`.
	it.each([true, false])(
		"announces the retry, holding the turn open only when the host can: %p",
		async withKeepOpen => {
			const h = acp({ retryResult: true, withKeepOpen });
			expect(await h.run("/retry")).toEqual({ consumed: true, agentInvoked: true });
			expect(h.output.mock.calls[0]?.[0]).toBe("Retrying the last failed turn.");
			expect(h.keepTurnOpenUntilIdle).toHaveBeenCalledTimes(withKeepOpen ? 1 : 0);
		},
	);
});

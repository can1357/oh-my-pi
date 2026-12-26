/**
 * Issue #5260: disposing a headless handle awaited `browser.close()` with no cap, so a wedged Chromium froze the
 * "Closing tab" phase forever. The dispose now caps the wait and force-kills the process tree.
 */
import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as attach from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import { type BrowserHandle, releaseBrowser } from "@oh-my-pi/pi-coding-agent/tools/browser/registry";

/** Release a headless handle whose `browser.close()` never resolves; `closed` counts the close calls. */
function releaseHanging(pid: number | undefined): { released: Promise<void>; closed: number[] } {
	const closed: number[] = [];
	const close = () => {
		closed.push(Date.now());
		return new Promise<void>(() => {});
	};
	const browser = { connected: true, process: () => (pid === undefined ? null : { pid }), close };
	const handle = { key: "headless:1", kind: { kind: "headless", headless: true }, refCount: 1, browser, stealth: {} };
	return { released: releaseBrowser(handle as unknown as BrowserHandle, { kill: false }), closed };
}

describe("headless browser dispose", () => {
	let killSpy: Mock<typeof attach.gracefulKillTreeOnce>;
	beforeEach(() => {
		vi.useFakeTimers();
		killSpy = spyOn(attach, "gracefulKillTreeOnce").mockResolvedValue(undefined);
	});
	afterEach(() => {
		killSpy.mockRestore();
		vi.useRealTimers();
	});

	it("bounds a wedged browser.close() at 5s and force-kills the process tree", async () => {
		const { released, closed } = releaseHanging(4242);
		expect(closed).toHaveLength(1);
		vi.advanceTimersByTime(4_999);
		await Promise.resolve();
		expect(killSpy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		await released;
		expect(killSpy).toHaveBeenCalledTimes(1);
		expect(killSpy.mock.calls[0]?.[0]).toBe(4242);
	});

	it("does not attempt a force-kill when no process handle is available", async () => {
		const { released } = releaseHanging(undefined);
		vi.advanceTimersByTime(5_000);
		await released;
		expect(killSpy).not.toHaveBeenCalled();
	});
});

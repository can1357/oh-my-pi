/** @jsxImportSource @oh-my-pi/pi-tui */
import { expect, it } from "bun:test";
import { memoryHost } from "../helpers/ttui1";

it("host.suspend runs the callback without restarting when stopped before suspend or during run", async () => {
	await using s = await memoryHost(() => ({ main: <rows lines={["hello"]} /> }));
	const outputBefore = s.term.output.length;

	const inside = await s.host.suspend(async () => {
		await s.host.stop();
		return "stopped-inside";
	});
	expect(inside).toBe("stopped-inside");
	const outputAfterStopInside = s.term.output.length;

	const afterStop = await s.host.suspend(async () => "already-stopped");
	expect(afterStop).toBe("already-stopped");
	expect(s.term.output.length).toBe(outputAfterStopInside);
	expect(outputAfterStopInside).toBeGreaterThanOrEqual(outputBefore);
});

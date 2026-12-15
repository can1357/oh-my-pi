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
	expect(outputAfterStopInside).toBeGreaterThan(outputBefore);
});

it("host.suspend awaits an in-flight host.stop() before running the callback", async () => {
	await using s = await memoryHost(() => ({ main: <rows lines={["hello"]} /> }));
	const outputBefore = s.term.output.length;
	let outputAtRun = 0;
	const stopPromise = s.host.stop();
	const result = await s.host.suspend(async () => {
		outputAtRun = s.term.output.length;
		return "ran-after-stop";
	});
	await stopPromise;
	expect(outputAtRun).toBeGreaterThan(outputBefore);
	expect(outputAtRun).toBe(s.term.output.length);
	expect(result).toBe("ran-after-stop");
});

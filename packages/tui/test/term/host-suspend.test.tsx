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
	const originalStop = s.host.driver.stop.bind(s.host.driver);
	const { promise: stopGate, resolve: releaseStop } = Promise.withResolvers<void>();
	let stopFinished = false;
	s.host.driver.stop = async () => {
		await stopGate;
		await originalStop();
		stopFinished = true;
	};

	let finishedBeforeRun = false;
	const stopPromise = s.host.stop();
	const suspendPromise = s.host.suspend(async () => {
		finishedBeforeRun = stopFinished;
		return "ran-after-stop";
	});
	await Promise.resolve();
	expect(stopFinished).toBe(false);
	releaseStop();
	const [result] = await Promise.all([suspendPromise, stopPromise]);
	expect(finishedBeforeRun).toBe(true);
	expect(result).toBe("ran-after-stop");
});

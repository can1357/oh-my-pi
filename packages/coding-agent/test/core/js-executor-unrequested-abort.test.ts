/**
 * Contract: a JavaScript cell reports as cancelled only when a cancellation
 * was requested (the caller's signal or the cell timeout). An error that
 * merely carries a cancellation-like name, thrown by the cell's own code, is
 * a failure: exit code 1, with its text in the output.
 */
import { describe, expect, it } from "bun:test";
import { useJsCellSandbox } from "../helpers/tcodingagen33-halvejstests";

describe("executeJs reports a failure nobody cancelled as a failure", () => {
	const run = useJsCellSandbox("js-unrequested-abort");

	it("a TimeoutError the cell's own code throws is a failure with its text", async () => {
		const result = await run('throw new DOMException("upstream request timed out", "TimeoutError");');
		expect(result.cancelled).toBe(false);
		expect(result.exitCode).toBe(1);
		expect(result.output).toContain("upstream request timed out");
	});

	it("a cell the caller cancels still reports as cancelled", async () => {
		const controller = new AbortController();
		const pending = run("await new Promise(() => {});", undefined, controller.signal);
		// The cell runs in a real worker; let it start before the caller aborts.
		await Bun.sleep(200);
		controller.abort();
		const result = await pending;
		expect(result.cancelled).toBe(true);
		expect(result.exitCode).toBeUndefined();
	});
});

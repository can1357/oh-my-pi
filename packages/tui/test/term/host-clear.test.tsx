/** @jsxImportSource @oh-my-pi/pi-tui */
/**
 * `HostOptions.clear`: a program started below another one's screen (a restart, a fresh
 * launch) erases the display in the same write as its first frame, never drawing it below.
 */
import { expect, it } from "bun:test";
import { memoryHost } from "../helpers/ttui1";

it("startHost clear erases the display in the write that draws the first frame", async () => {
	await using s = await memoryHost(() => ({ main: <rows lines={["welcome"]} /> }), {
		terminal: { cursor: () => ({ x: 0, y: 3 }) },
		host: { clear: true },
	});
	const first = s.term.output.find(chunk => chunk.includes("welcome")) ?? "";
	expect(first.indexOf("\x1b[2J")).toBeGreaterThanOrEqual(0);
	expect(first.indexOf("\x1b[2J")).toBeLessThan(first.indexOf("welcome"));
});

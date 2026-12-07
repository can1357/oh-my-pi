import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { validateAgentToolArguments } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { Tool } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

/** Line `n` of the fixture; zero-padded so no line's text contains another's. */
const row = (n: number) => `row-${String(n).padStart(3, "0")}`;

/** Runs a `read` of the 40-line fixture `n.txt` with these extra arguments, as the agent loop would. */
async function read(args: Record<string, unknown>): Promise<string> {
	using tmp = TempDir.createSync("@omp-read-range-");
	await Bun.write(path.join(tmp.path(), "n.txt"), Array.from({ length: 40 }, (_, i) => row(i + 1)).join("\n"));
	const settings = Settings.isolated({ "read.summarize.enabled": false });
	const tool: Tool = new ReadTool(fileToolSession(tmp.path(), { settings }));
	const call = { type: "toolCall" as const, id: "read-1", name: "read", arguments: { path: "n.txt", ...args } };
	return textOutput(await tool.execute("read-1", validateAgentToolArguments(tool, call)));
}

describe("read calls that name a range the way other harnesses do", () => {
	it.each([
		["offset and limit", { offset: 20, limit: 5 }, [20, 24], [10, 35]],
		["offset and limit as numeric strings", { offset: "20", limit: "5" }, [20, 24], [10, 35]],
		["an offset alone", { offset: 30 }, [30, 40], [20]],
		["a limit alone", { limit: 5 }, [1, 5], [20]],
		["start_line and end_line", { start_line: 20, end_line: 24 }, [20, 24], [10, 35]],
		["view_range", { view_range: [20, 24] }, [20, 24], [10, 35]],
		["a view_range ending at -1", { view_range: [30, -1] }, [30, 40], [20]],
		["range", { range: "20-24" }, [20, 24], [10, 35]],
		// The range once fell away after a bare `:raw`, and the whole raw file came back.
		["offset and limit after a bare :raw", { path: "n.txt:raw", offset: 20, limit: 5 }, [20, 24], [10, 35]],
	])("reads the lines named by %s", async (_label, args, shown, hidden) => {
		const text = await read(args);
		for (const n of shown) expect(text).toContain(row(n));
		for (const n of hidden) expect(text).not.toContain(row(n));
	});

	it("keeps the selector a path already carries", async () => {
		const text = await read({ path: "n.txt:5-8", offset: 30, limit: 5 });
		expect(text).toContain(row(5));
		expect(text).not.toContain(row(30));
	});

	it("still refuses a call with a range but no path", () => {
		const tool: Tool = new ReadTool(fileToolSession(".", { settings: Settings.isolated() }));
		const call = { type: "toolCall" as const, id: "read-1", name: "read", arguments: { offset: 5, limit: 10 } };
		expect(() => validateAgentToolArguments(tool, call)).toThrow("(was missing)");
	});
});

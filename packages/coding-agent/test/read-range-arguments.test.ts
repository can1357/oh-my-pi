import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { TempDir } from "@oh-my-pi/pi-utils";
import { fileToolSession } from "./helpers/Ucodingagen24";

describe("read range arguments", () => {
	let temp: TempDir;
	let tool: ReadTool;
	beforeEach(async () => {
		temp = TempDir.createSync("@read-range-args-");
		await Bun.write(temp.join("n.txt"), `${Array.from({ length: 40 }, (_, i) => `line ${i + 1}`).join("\n")}\n`);
		tool = new ReadTool(
			fileToolSession(temp.path(), Settings.isolated({ "edit.mode": "replace", readLineNumbers: false })),
		);
	});
	afterEach(() => {
		temp.removeSync();
	});

	async function readText(args: Record<string, unknown>): Promise<string> {
		const { content } = await tool.execute("read", args as { path: string });
		return content.map(block => (block.type === "text" ? block.text : "")).join("\n");
	}

	it.each([
		[{ offset: 20, limit: 5 }, "n.txt:20-24"],
		[{ offset: "20", limit: "5" }, "n.txt:20-24"],
		[{ limit: 5 }, "n.txt:1-5"],
		[{ offset: 35 }, "n.txt:35-"],
		[{ start_line: 3, end_line: 6 }, "n.txt:3-6"],
		[{ view_range: [10, -1] }, "n.txt:10-"],
		[{ range: "20-24" }, "n.txt:20-24"],
		[{ limit: "all" }, "n.txt:A-B"],
	])("refuses %j and names the path selector %s", async (range, selector) => {
		await expect(readText({ path: "n.txt", ...range })).rejects.toThrow(
			`Put the line range in path instead: ${selector}`,
		);
	});

	it("reads normally when range arguments are sent as null", async () => {
		const text = await readText({ path: "n.txt", offset: null, limit: null });
		expect(text).toContain("line 1\n");
		expect(text).toContain("line 40");
	});

	it("names a selector that keeps :raw and reads exactly the requested lines", async () => {
		const message = await readText({ path: "n.txt:raw", offset: 20, limit: 3 }).then(
			() => "",
			(error: Error) => error.message,
		);
		const suggested = /in path instead: (\S+)$/.exec(message)?.[1];
		expect(suggested).toBe("n.txt:raw:20-22");
		expect(await readText({ path: suggested! })).toBe("line 20\nline 21\nline 22\n");
	});
});

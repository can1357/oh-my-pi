import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { writeArchive } from "@oh-my-pi/pi-utils/ar";

const lines = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);
const terminated = `${lines.join("\n")}\n`;

describe("raw read display line numbers", () => {
	let root: string;
	let tool: ReadTool;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "read-raw-line-numbers-"));
		const session: ToolSession = {
			cwd: root,
			hasUI: false,
			getSessionFile: () => path.join(root, "session.jsonl"),
			getSessionSpawns: () => "*",
			settings: Settings.isolated({ "read.summarize.enabled": false, "tools.outputMaxColumns": 0 }),
		};
		tool = new ReadTool(session);
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	async function readDisplay(selector: string) {
		const result = await tool.execute("raw", { path: selector });
		const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		return { text, display: result.details?.displayContent };
	}

	it("numbers only the returned lines of a ranged read on a newline-terminated file", async () => {
		await Bun.write(path.join(root, "module.txt"), terminated);
		const { text, display } = await readDisplay("module.txt:raw:5-9");
		expect(text).toBe(`${lines.slice(4, 9).join("\n")}\n`);
		expect(display?.lineNumbers).toEqual([5, 6, 7, 8, 9]);
	});

	it("numbers only the file's lines for a whole-file raw read of a newline-terminated file", async () => {
		await Bun.write(path.join(root, "module.txt"), terminated);
		const { text, display } = await readDisplay("module.txt:raw");
		expect(text).toBe(terminated);
		expect(display?.lineNumbers).toEqual(lines.map((_, i) => i + 1));
	});

	it("numbers only the returned lines of an in-memory raw range", async () => {
		await writeArchive(path.join(root, "bundle.zip"), "zip", [["module.txt", terminated]]);
		const ranged = await readDisplay("bundle.zip:module.txt:raw:5-9");
		expect(ranged.text).toBe(`${lines.slice(4, 9).join("\n")}\n`);
		expect(ranged.display?.lineNumbers).toEqual([5, 6, 7, 8, 9]);
		const whole = await readDisplay("bundle.zip:module.txt:raw");
		expect(whole.display?.lineNumbers).toEqual(lines.map((_, i) => i + 1));
	});
});

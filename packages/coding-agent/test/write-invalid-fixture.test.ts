import { afterEach, beforeAll, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";

const dirs: string[] = [];
beforeAll(async () => {
	await Settings.init({ inMemory: true });
});
afterEach(async () => {
	for (const dir of dirs.splice(0)) await fs.rm(dir, { recursive: true, force: true });
});
async function fixture() {
	const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "write-invalid-"));
	dirs.push(cwd);
	const session: ToolSession = {
		cwd,
		hasUI: false,
		getSessionFile: () => path.join(cwd, "session.jsonl"),
		getSessionSpawns: () => "*",
		getArtifactsDir: () => path.join(cwd, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "a", path: path.join(cwd, "a.log") }),
		settings: Settings.isolated(),
		enableLsp: false,
	};
	return { cwd, tool: new WriteTool(session) };
}

test.each(["{\n", 'key: "unterminated\n', "\uFEFF{\r\n", "1: [fixture#ABCD]\n2: {\n"])(
	"explicit fixture preserves supplied content %j",
	async content => {
		const { cwd, tool } = await fixture();
		const target = path.join(cwd, "bad.json");
		// The registered schema, not only a TypeScript cast, must accept the public option.
		const args = tool.parameters.assert({ path: target, content, invalid: true });
		const result = await tool.execute("fixture", args);
		expect(result.content.some(block => block.type === "text" && block.text.includes("Successfully wrote"))).toBe(
			true,
		);
		expect(await fs.readFile(target)).toEqual(Buffer.from(content));
		await fs.writeFile(target, "\uFEFFold\r\n");
		await tool.execute("overwrite", args);
		expect(await fs.readFile(target)).toEqual(Buffer.from(content));
	},
);

test.each(["local://bad.json", "bundle.zip:bad.json", "db.sqlite:items"])(
	"rejects fixture mode for unsupported %s",
	async target => {
		const { tool } = await fixture();
		await expect(tool.execute("fixture", { path: target, content: "{\n", invalid: true } as never)).rejects.toThrow(
			/plain.*file/i,
		);
	},
);

test("fixture mode retains truncated read protection", async () => {
	const { cwd, tool } = await fixture();
	const target = path.join(cwd, "source.txt");
	const source = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
	await fs.writeFile(target, source);
	await expect(
		tool.execute("fixture", {
			path: target,
			content: "line 0\n\n[Showing lines 1-1 of 60. Use :2- to continue]",
			invalid: true,
		} as never),
	).rejects.toThrow(/incomplete read projection/);
	expect(await fs.readFile(target, "utf8")).toBe(source);
});

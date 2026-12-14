import { afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

import { fileToolSession, textOutput } from "./helpers/Ucodingagen26";

const COLUMN_CAP = 64;
const LONG_LINE = `note: ${"abcdefghij".repeat(80)} END-OF-LINE-TAIL`;

function createSession(cwd: string, maxColumns = COLUMN_CAP): ToolSession {
	return fileToolSession(cwd, {
		settings: Settings.isolated({
			"edit.mode": "hashline",
			"tools.outputMaxColumns": maxColumns,
			"read.summarize.enabled": false,
		}),
	});
}

async function read(session: ToolSession, path: string) {
	return textOutput(await new ReadTool(session).execute("read", { path }));
}

function extractHeader(text: string): { header: string; tag: string } {
	const match = /^\[[^#\r\n]+#([0-9A-F]{4})\]$/m.exec(text);
	if (!match) throw new Error(`no hashline header in:\n${text}`);
	return { header: match[0], tag: match[1]! };
}

async function edit(session: ToolSession, header: string, patch: string) {
	return textOutput(await new EditTool(session, "hashline").execute("edit", { input: `${header}\n${patch}` }));
}

describe("read tool column truncation vs hashline snapshot", () => {
	let tmpDir: string;

	beforeAll(async () => {
		await Settings.init({ inMemory: true });
	});

	beforeEach(async () => {
		tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-column-trunc-test-"));
	});

	afterEach(async () => {
		await removeWithRetries(tmpDir);
	});

	it.each(["", ":1-3", ":1-2,5-6"])("retains source text in a truncated read snapshot (%j)", async range => {
		const file = path.join(tmpDir, "wide.txt");
		const original = `intro\n${LONG_LINE}\nthird\nfourth\n${LONG_LINE}\nlast\n`;
		await Bun.write(file, original);
		const session = createSession(tmpDir);
		const text = await read(session, `${file}${range}`);
		expect(text).toContain("…");
		expect(text).not.toContain(LONG_LINE);
		const { header, tag } = extractHeader(text);
		expect(getEditStore(session).byHashText(file, tag)).toBe(original);
		if (range === "") {
			await edit(session, header, "PUT 3-3:\n+replacement\n");
			expect(await Bun.file(file).text()).toBe(original.replace("third", "replacement"));
		}
	});

	it("rejects a PUT or CUT of a column-cut line until a raw read shows its tail", async () => {
		const filePath = path.join(tmpDir, "tail.txt");
		const longLine = LONG_LINE;
		const original = `first\n${longLine}\nlast\n`;
		await fs.writeFile(filePath, original);

		const session = createSession(tmpDir, 768);
		const readTool = new ReadTool(session);
		const readText = textOutput(await readTool.execute("read-cut", { path: filePath }));
		const { header } = extractHeader(readText);
		const shownLine = readText
			.split("\n")
			.find(line => line.startsWith("2:"))!
			.slice(2);
		expect(shownLine.endsWith("…")).toBe(true);

		const editTool = new EditTool(session, "hashline");
		for (const body of [
			`PUT 2.=2:\n+${shownLine.slice(0, -1).replace("note:", "NOTE:")}\n`,
			`PUT 2.=2:\n+${shownLine.replace("note:", "NOTE:")}\n`,
			"CUT 2.=2\n",
		]) {
			const result = await editTool.execute("edit-cut", { input: `${header}\n${body}` });
			expect(textOutput(result)).toContain("tail.txt:2:raw");
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		}

		const raw = textOutput(await readTool.execute("read-raw", { path: `${filePath}:2-2:raw` }));
		expect(raw).toContain(longLine);
		await editTool.execute("edit-full", {
			input: `${header}\nPUT 2.=2:\n+${longLine.replace("note:", "NOTE:")}\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe(original.replace("note:", "NOTE:"));
	});

	it("rejects a cut line in a multi-range read but allows edits to the other displayed range", async () => {
		const filePath = path.join(tmpDir, "multi-cut.txt");
		const longLine = LONG_LINE;
		const original = `first\n${longLine}\nthird\nfourth\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir, 768);
		const readText = textOutput(
			await new ReadTool(session).execute("read-multi-cut", { path: `${filePath}:2-2,4-4` }),
		);
		const { header } = extractHeader(readText);
		const editTool = new EditTool(session, "hashline");
		const cut = await editTool.execute("edit-multi-cut", {
			input: `${header}\nCUT 2.=2\n`,
		});
		expect(textOutput(cut)).toContain("multi-cut.txt:2:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
		await editTool.execute("edit-multi-full", {
			input: `${header}\nPUT 4.=4:\n+FOURTH\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe(original.replace("fourth", "FOURTH"));
	});

	it("rejects a block PUT or CUT whose interior holds a column-cut line", async () => {
		const filePath = path.join(tmpDir, "block.ts");
		const longLine = LONG_LINE;
		const original = `function f() {\n\tconst x = "${longLine}";\n\treturn x;\n}\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir, 768);
		const readText = textOutput(await new ReadTool(session).execute("read-block", { path: filePath }));
		const { header } = extractHeader(readText);
		const shownLine = readText
			.split("\n")
			.find(line => line.startsWith("2:"))!
			.slice(2, -1);
		const editTool = new EditTool(session, "hashline");
		for (const body of [`PUT 1*:\n+function f() {\n+${shownLine}\n+\treturn x.trim();\n+}\n`, "CUT 1*\n"]) {
			const result = await editTool.execute("edit-block", { input: `${header}\n${body}` });
			expect(textOutput(result)).toContain("block.ts:2:raw");
			expect(await fs.readFile(filePath, "utf8")).toBe(original);
		}
	});

	it("marks a line seen when column capping is disabled", async () => {
		const filePath = path.join(tmpDir, "uncapped.txt");
		const longLine = LONG_LINE;
		await fs.writeFile(filePath, `${longLine}\n`);
		const session = createSession(tmpDir, 0);
		const readText = textOutput(await new ReadTool(session).execute("read-full", { path: filePath }));
		const { header } = extractHeader(readText);
		await new EditTool(session, "hashline").execute("edit-full", {
			input: `${header}\nPUT 1.=1:\n+${longLine.replace("note:", "NOTE:")}\n`,
		});
		expect(await fs.readFile(filePath, "utf8")).toBe(`${longLine.replace("note:", "NOTE:")}\n`);
	});

	it("does not treat a clipped grep match as an editable full line", async () => {
		const filePath = path.join(tmpDir, "grep-wide.txt");
		const longLine = LONG_LINE;
		const original = `${longLine}\n`;
		await fs.writeFile(filePath, original);
		const session = createSession(tmpDir);
		const grepText = textOutput(
			await new GrepTool(session).execute("grep-cut", {
				pattern: "note:",
				path: filePath,
			}),
		);
		expect(grepText).not.toContain("END-OF-LINE-TAIL");
		const tag = getEditStore(session).headHash(filePath);
		expect(tag).not.toBeNull();
		const result = await new EditTool(session, "hashline").execute("edit-grep-cut", {
			input: `[${filePath}#${tag}]\nPUT 1.=1:\n+NOTE: cut\n`,
		});
		expect(textOutput(result)).toContain("grep-wide.txt:1:raw");
		expect(await fs.readFile(filePath, "utf8")).toBe(original);
	});

	it("keeps a genuine blank line editable without exposing the EOF sentinel", async () => {
		const filePath = path.join(tmpDir, "eof-blank.txt");
		await fs.writeFile(filePath, "first\n\nlast\n");

		const session = createSession(tmpDir);
		const readText = textOutput(await new ReadTool(session).execute("call-eof-blank", { path: filePath }));
		expect(readText).toContain("1:first\n2:\n3:last");
		expect(readText).not.toContain("\n4:");

		const { header } = extractHeader(readText);
		await edit(session, header, "CUT 2\n");

		expect(await fs.readFile(filePath, "utf8")).toBe("first\nlast\n");
	});
});

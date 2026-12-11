import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { cfgReadLineNumbers } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { resultText as textOutput, toolSession } from "../helpers/ucodingagen7";

function rawSuffixHelp(description: string): string {
	const line = description.split("\n").find(entry => entry.trimStart().startsWith("- :raw "));
	if (!line) throw new Error(`Missing :raw suffix line in description:\n${description}`);
	return line;
}

function makeSession(
	cwd: string,
	options: {
		editMode?: "hashline" | "replace";
		readLineNumbers?: boolean;
		hasEditTool?: boolean;
	} = {},
): ToolSession {
	const settings = Settings.isolated({
		"edit.mode": options.editMode ?? "hashline",
		readLineNumbers: options.readLineNumbers ?? false,
		"read.summarize.enabled": false,
	});
	return toolSession(cwd, {
		hasEditTool: options.hasEditTool,
		getSessionSpawns: () => "*",
		settings,
	});
}

describe("ReadTool.description matches active line-prefix mode", () => {
	let testDir: string;
	let filePath: string;

	beforeEach(async () => {
		testDir = await fs.mkdtemp(path.join(os.tmpdir(), "read-description-"));
		filePath = path.join(testDir, "example.py");
		await Bun.write(filePath, "alpha = 1\nbeta = 2\n");
	});

	afterEach(async () => {
		await removeWithRetries(testDir);
	});

	it.each([
		["hashline", true, false, true, /^\[\S+#[0-9A-Z]+\]\n1:alpha = 1\n2:beta = 2$/],
		["hashline", false, true, false, /^1\|alpha = 1\n2\|beta = 2$/],
		["replace", true, true, false, /^1\|alpha = 1\n2\|beta = 2$/],
		["hashline", false, false, false, /^alpha = 1\nbeta = 2$/],
		["replace", true, false, false, /^alpha = 1\nbeta = 2$/],
	] as const)(
		"describes the actual prefixes in %s mode (edit: %s, line numbers: %s)",
		async (editMode, hasEditTool, readLineNumbers, anchors, output) => {
			const tool = new ReadTool(makeSession(testDir, { editMode, hasEditTool, readLineNumbers }));
			const help = rawSuffixHelp(tool.description);
			expect(help.includes("anchors")).toBe(anchors);
			expect(help.includes("prefixes")).toBe(anchors || readLineNumbers);
			expect(textOutput(await tool.execute("read-preview", { path: filePath }))).toMatch(output);
		},
	);

	it("updates description dynamically when display settings change", () => {
		const session = makeSession(testDir, { editMode: "replace", readLineNumbers: false });
		const tool = new ReadTool(session);

		expect(rawSuffixHelp(tool.description)).not.toContain("anchors");
		expect(rawSuffixHelp(tool.description)).not.toContain("prefixes");

		cfgReadLineNumbers.override(session.settings, true);
		expect(rawSuffixHelp(tool.description)).toContain("prefixes");
		expect(rawSuffixHelp(tool.description)).not.toContain("anchors");

		cfgEditMode.override(session.settings, "hashline");
		expect(rawSuffixHelp(tool.description)).toContain("anchors");
		expect(rawSuffixHelp(tool.description)).toContain("prefixes");
	});
});

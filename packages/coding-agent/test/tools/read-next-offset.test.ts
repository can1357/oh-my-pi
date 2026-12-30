import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ReadToolDetails } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { readStructuredContent } from "@oh-my-pi/pi-coding-agent/tools/details/read";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const temporaryDirectories: string[] = [];
afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map(directory => removeWithRetries(directory)));
});

async function tempDirectory(): Promise<string> {
	const directory = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "read-next-offset-")));
	temporaryDirectories.push(directory);
	return directory;
}

function createSession(directory: string): ToolSession {
	return {
		cwd: directory,
		hasUI: false,
		skills: [],
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "read.defaultLimit": 10 }),
		getClientBridge: () => undefined,
		getArtifactsDir: () => path.join(directory, "artifacts"),
		allocateOutputArtifact: async () => ({ id: "test", path: path.join(directory, "artifacts", "test.log") }),
	} as unknown as ToolSession;
}

const rows = (count: number) => `${Array.from({ length: count }, (_, i) => `row-${i + 1}.`).join("\n")}\n`;
const PROGRAMMATIC = { programmatic: true } as AgentToolContext;

describe("read structured nextOffset", () => {
	it("reports the next page offset on a limited read instead of hiding it in the notice", async () => {
		const directory = await tempDirectory();
		await fs.writeFile(path.join(directory, "data.txt"), rows(25));
		const tool = new ReadTool(createSession(directory));
		// Each page is bounded by read.defaultLimit; following nextOffset reaches EOF and clears it.
		let path_ = "data.txt";
		let nextOffset: number | undefined;
		const seen: number[] = [];
		for (let page = 0; page < 5; page++) {
			const result = await tool.execute(`r${page}`, { path: path_ });
			nextOffset = (result.details as ReadToolDetails | undefined)?.nextOffset;
			if (nextOffset === undefined) break;
			seen.push(nextOffset);
			path_ = `data.txt:${nextOffset}-`;
		}
		expect(seen).toEqual([11, 21]);
		expect(nextOffset).toBeUndefined();
		const finalRead = await tool.execute("rf", { path: "data.txt:21-" });
		expect((finalRead.details as ReadToolDetails | undefined)?.totalLines).toBe(25);
	}, 30_000);

	it("reports the continuation line on a byte-capped truncation", async () => {
		const directory = await tempDirectory();
		// Long lines force the byte budget to stop before the requested window ends (200 x 400 B > 50 KiB page).
		await fs.writeFile(
			path.join(directory, "long.txt"),
			`${Array.from({ length: 200 }, () => "x".repeat(400)).join("\n")}\n`,
		);
		const tool = new ReadTool(createSession(directory));
		const result = await tool.execute("r4", { path: "long.txt:raw:1-200" });
		const details = result.details as ReadToolDetails | undefined;
		expect(details?.truncation?.truncated).toBe(true);
		expect(details?.nextOffset).toBe((details?.truncation?.outputLines ?? 0) + 1);
	}, 30_000);
});

describe("built-in structuredContent contract", () => {
	it("projects read's final result: text, truncation, nextOffset", async () => {
		const directory = await tempDirectory();
		await fs.writeFile(path.join(directory, "data.txt"), rows(25));
		const tool = new ReadTool(createSession(directory));
		const limited = await tool.execute("r1", { path: "data.txt" }, undefined, undefined, PROGRAMMATIC);
		const limitedValue = limited.details?.structuredContent;
		expect(limitedValue?.truncated).toBe(true);
		expect(limitedValue?.nextOffset).toBe(11);
		expect(limitedValue?.text).toBe(
			limited.content
				.filter((block): block is { type: "text"; text: string } => block.type === "text")
				.map(block => block.text)
				.join("\n"),
		);
		const finalRead = await tool.execute("rf", { path: "data.txt:21-" }, undefined, undefined, PROGRAMMATIC);
		expect(finalRead.details?.structuredContent).toEqual({
			text: expect.any(String),
			truncated: false,
		});
	}, 30_000);

	it("marks a column-capped read truncated and falls back to meta nextOffset", () => {
		// The projection reads `meta.limits.columnTruncated`: a cut line is a partial view even with
		// no page boundary and no `nextOffset`.
		const value = readStructuredContent({
			content: [
				{ type: "text", text: "long line…" },
				{ type: "text", text: "second block" },
			],
			details: { meta: { limits: { columnTruncated: { maxColumn: 768 } } } },
		});
		expect(value).toEqual({ text: "long line…\nsecond block", truncated: true });
		expect(value?.nextOffset).toBeUndefined();
		// A meta truncation without `details.truncation` is also a partial view.
		expect(
			readStructuredContent({
				content: [{ type: "text", text: "cut" }],
				details: {
					meta: {
						truncation: {
							direction: "head",
							nextOffset: 40,
							truncatedBy: "lines",
							totalLines: 100,
							totalBytes: 1000,
							outputLines: 39,
							outputBytes: 400,
						},
					},
				},
			}),
		).toEqual({ text: "cut", truncated: true, nextOffset: 40 });
	});

	it("projects every read kind through the same outer boundary", async () => {
		const directory = await tempDirectory();
		await fs.writeFile(path.join(directory, "small.txt"), "alpha\nbeta\n");
		const session = createSession(directory);
		const tool = new ReadTool(session);
		// Filesystem read.
		const file = await tool.execute("rf", { path: "small.txt" }, undefined, undefined, PROGRAMMATIC);
		expect(file.details?.structuredContent?.truncated).toBe(false);
		expect(file.details?.structuredContent?.text).toContain("alpha");
		// Directory read.
		const dir = await tool.execute("rd", { path: "." }, undefined, undefined, PROGRAMMATIC);
		expect(dir.details?.structuredContent?.text).toContain("small.txt");
		// Delimited read: one call over two parts still projects one final value.
		const delimited = await tool.execute("rl", { path: "small.txt;small.txt" }, undefined, undefined, PROGRAMMATIC);
		expect(delimited.details?.structuredContent?.text).toContain("beta");
	}, 30_000);
});

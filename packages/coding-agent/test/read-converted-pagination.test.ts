import { expect, test } from "bun:test";
import type { AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../src/config/settings";
import type { ToolSession } from "../src/sdk";
import { postProcessToolResult } from "../src/tools/output-meta";
import { buildInMemoryTextResult } from "../src/tools/read-format";
import { cfgToolsArtifactSpillThreshold } from "../src/tools/settings";

const spillContext = (settings: Settings, saveArtifact: (text: string) => Promise<string>) =>
	({ settings, sessionManager: { saveArtifact } }) as AgentToolContext;

function reader(threshold: number) {
	const settings = Settings.isolated({ "edit.mode": "hashline", "read.summarize.enabled": false });
	cfgToolsArtifactSpillThreshold.set(settings, threshold);
	const session = { cwd: "/tmp", settings, enableLsp: false } as ToolSession;
	return { settings, session };
}

function textOutput(result: { content: readonly { type: string; text?: string }[] }): string {
	return result.content.flatMap(part => (part.type === "text" ? [part.text] : [])).join("\n");
}

for (const { words, count, threshold } of [
	{ words: 20, count: 900, threshold: 50 },
	{ words: 3, count: 3000, threshold: 50 },
	{ words: 20, count: 900, threshold: 20 },
]) {
	test(`in-memory pagination preserves source coordinates (${words} words, ${threshold} KiB)`, async () => {
		const { settings, session } = reader(threshold);
		const source = Array.from({ length: count }, (_, i) => `paragraph ${i + 1} ${"evidence ".repeat(words)}`).join(
			"\n",
		);
		let spills = 0;
		const context = spillContext(settings, async () => {
			spills++;
			return "unexpected";
		});
		const read = async (offset?: number) =>
			postProcessToolResult(
				await buildInMemoryTextResult(session, source, offset, undefined, {
					details: {},
					sourcePath: "/tmp/converted.pdf",
					entityLabel: "document",
				}),
				"read",
				context,
			);
		const first = await read();
		expect(first.details.totalLines).toBe(count);
		expect(first.details.meta.truncation.totalLines).toBe(count);
		expect(first.details.meta.truncation.direction).toBe("head");
		const next = first.details.meta.truncation.nextOffset;
		expect(next).toBeGreaterThan(1);
		expect(next).toBeLessThan(count);
		const second = await read(next);
		const body = textOutput(second);
		expect(body).toContain(`paragraph ${next} `);
		expect(second.details.meta.truncation.nextOffset).toBeGreaterThan(next);
		expect(spills).toBe(0);
	});
}

test("an in-memory page exceeding the rendered allowance retains the spill fallback", async () => {
	const { settings, session } = reader(4);
	const source = Array.from({ length: 10000 }, () => "").join("\n");
	const page = await buildInMemoryTextResult(session, source, undefined, undefined, {
		details: {},
		sourcePath: "/tmp/converted.pdf",
		entityLabel: "document",
	});
	expect(page.details?.meta?.pagedSource).not.toBe(true);
	let saved = "";
	const result = await postProcessToolResult(
		page,
		"read",
		spillContext(settings, async text => {
			saved = text;
			return "bounded";
		}),
	);
	expect(saved).toBe(textOutput(page));
	expect(result.details.meta.truncation.artifactId).toBe("bounded");
});

test("formatting slack does not turn a complete in-memory read into an artifact preview", async () => {
	const { settings, session } = reader(20);
	const source = "x".repeat(20 * 1024 - 10);
	const page = await buildInMemoryTextResult(session, source, undefined, undefined, {
		details: {},
		sourcePath: "/tmp/formatting-slack.txt",
		entityLabel: "file",
	});
	const text = textOutput(page);
	expect(Buffer.byteLength(text)).toBeGreaterThan(20 * 1024);
	expect(Buffer.byteLength(text)).toBeLessThanOrEqual(22 * 1024);
	let spills = 0;
	const result = await postProcessToolResult(
		page,
		"read",
		spillContext(settings, async () => {
			spills++;
			return "unexpected";
		}),
	);
	expect(textOutput(result)).toContain(source);
	expect(spills).toBe(0);
});

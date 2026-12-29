import { describe, expect, it } from "bun:test";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import { formatOutputNotice, type OutputMeta } from "@oh-my-pi/pi-coding-agent/tools/output-meta-format";

function makeMeta(): OutputMeta {
	return {
		truncation: {
			direction: "tail",
			truncatedBy: "bytes",
			totalLines: 100,
			totalBytes: 10_000,
			outputLines: 40,
			outputBytes: 4_000,
			maxBytes: 4_000,
			shownRange: { start: 61, end: 100 },
			artifactId: "abc123",
		},
	};
}

function makeFakeTool(name: string, execute: AgentTool["execute"]): AgentTool {
	return {
		name,
		label: name,
		description: name,
		parameters: { type: "object", properties: {} } as AgentTool["parameters"],
		execute,
	};
}

function countOccurrences(haystack: string, needle: string): number {
	return haystack.split(needle).length - 1;
}

describe("wrapToolWithMetaNotice", () => {
	it("appends the output notice only once when an outer wrapper returns a wrapped native tool result directly", async () => {
		const meta = makeMeta();
		const notice = formatOutputNotice(meta).trim();
		const native = wrapToolWithMetaNotice(
			makeFakeTool("bash", async () => ({
				content: [{ type: "text", text: "tail output" }],
				details: { meta },
			})),
		);
		const shadow = wrapToolWithMetaNotice(
			makeFakeTool("bash", async (toolCallId, params, signal, onUpdate, context) =>
				native.execute(toolCallId, params, signal, onUpdate, context),
			),
		);

		const result = await shadow.execute("call-1", {});
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(countOccurrences(text, notice)).toBe(1);
	});

	it("appends the output notice only once when an outer wrapper spreads result and details", async () => {
		const meta = makeMeta();
		const notice = formatOutputNotice(meta).trim();
		const native = wrapToolWithMetaNotice(
			makeFakeTool("eval", async () => ({
				content: [{ type: "text", text: "tail output" }],
				details: { meta },
			})),
		);
		const shadow = wrapToolWithMetaNotice(
			makeFakeTool("eval", async (toolCallId, params, signal, onUpdate, context) => {
				const inner = await native.execute(toolCallId, params, signal, onUpdate, context);
				return {
					...inner,
					details: { ...inner.details },
				};
			}),
		);

		const result = await shadow.execute("call-2", {});
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(countOccurrences(text, notice)).toBe(1);
	});

	it("appends the output notice only once for non-text-only content", async () => {
		const meta = makeMeta();
		const notice = formatOutputNotice(meta).trim();
		const native = wrapToolWithMetaNotice(
			makeFakeTool("bash", async () => ({
				content: [],
				details: { meta },
			})),
		);
		const shadow = wrapToolWithMetaNotice(
			makeFakeTool("bash", async (toolCallId, params, signal, onUpdate, context) =>
				native.execute(toolCallId, params, signal, onUpdate, context),
			),
		);

		const result = await shadow.execute("call-3", {});
		const textBlocks = result.content.filter(block => block.type === "text");
		expect(textBlocks).toHaveLength(1);
		expect(textBlocks[0]?.text).toBe(notice);
	});
});

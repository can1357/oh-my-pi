import { describe, expect, it } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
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

	it("appends the output notice only once when an outer wrapper clones details.meta", async () => {
		const meta = makeMeta();
		const notice = formatOutputNotice(meta).trim();
		const native = wrapToolWithMetaNotice(
			makeFakeTool("bash", async () => ({
				content: [{ type: "text", text: "tail output" }],
				details: { meta },
			})),
		);
		const shadow = wrapToolWithMetaNotice(
			makeFakeTool("bash", async (toolCallId, params, signal, onUpdate, context) => {
				const inner = await native.execute(toolCallId, params, signal, onUpdate, context);
				return {
					...inner,
					details: { ...inner.details, meta: { ...inner.details?.meta } },
				};
			}),
		);

		const result = await shadow.execute("call-4", {});
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(countOccurrences(text, notice)).toBe(1);
	});

	it("re-appends the output notice when a shadowing tool replaces content but keeps details", async () => {
		const meta = makeMeta();
		const notice = formatOutputNotice(meta).trim();
		const native = wrapToolWithMetaNotice(
			makeFakeTool("bash", async () => ({
				content: [{ type: "text", text: "original tail output" }],
				details: { meta },
			})),
		);
		const shadow = wrapToolWithMetaNotice(
			makeFakeTool("bash", async (toolCallId, params, signal, onUpdate, context) => {
				const inner = await native.execute(toolCallId, params, signal, onUpdate, context);
				return { ...inner, content: [{ type: "text", text: "rewritten output" }] };
			}),
		);

		const result = await shadow.execute("call-5", {});
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(text).toContain("rewritten output");
		expect(text).not.toContain("original tail output");
		expect(countOccurrences(text, notice)).toBe(1);
	});

	it("does not spill or duplicate a notice when the inner notice pushes a near-threshold body over", async () => {
		const settings = Settings.isolated({
			"tools.artifactSpillThreshold": 1,
			"tools.artifactHeadBytes": 0,
			"tools.artifactTailBytes": 1,
		});
		const meta: OutputMeta = { limits: { matchLimit: { reached: 10, suggestion: 20 } } };
		const notice = formatOutputNotice(meta).trim();
		const body = "x".repeat(1024 - 8);
		expect(body.length + notice.length).toBeGreaterThan(1024);
		const native = wrapToolWithMetaNotice(
			makeFakeTool("bash", async () => ({
				content: [{ type: "text", text: body }],
				details: { meta },
			})),
		);
		const shadow = wrapToolWithMetaNotice(
			makeFakeTool("bash", async (toolCallId, params, signal, onUpdate, context) =>
				native.execute(toolCallId, params, signal, onUpdate, context),
			),
		);
		let spills = 0;
		const context = {
			settings,
			sessionManager: {
				saveArtifact: async () => {
					spills++;
					return "0";
				},
			},
		} as unknown as AgentToolContext;

		const result = await shadow.execute("call-6", {}, undefined, undefined, context);
		const text = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
		expect(spills).toBe(0);
		expect(countOccurrences(text, notice)).toBe(1);
		expect(result.details?.meta?.truncation).toBeUndefined();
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

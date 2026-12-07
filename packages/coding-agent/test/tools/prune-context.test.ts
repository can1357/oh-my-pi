import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ContextPruneInspection,
	ElideToolResultsRequest,
	PruneContextHost,
} from "@oh-my-pi/pi-coding-agent/session/context-prune";
import { resolveBuiltinToolPlan } from "@oh-my-pi/pi-coding-agent/tools";
import { PruneContextTool } from "@oh-my-pi/pi-coding-agent/tools/prune-context";
import { ToolError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { toolSession } from "../helpers/tcodingagen12";

type PruneContextParams = PruneContextTool["parameters"]["infer"];

const inspection: ContextPruneInspection = {
	totalMessages: 42,
	totalImages: 3,
	totalImageTokens: 4_800,
	prunableToolResults: 2,
	topToolResults: [
		{
			entryId: "e1",
			toolCallId: "toolu_big",
			toolName: "read",
			turnIndex: 4,
			tokens: 12_400,
			imageCount: 1,
			preview: "export function main() {",
			alreadyPruned: false,
		},
		{
			entryId: "e2",
			toolCallId: "toolu_old",
			toolName: "bash",
			turnIndex: 2,
			tokens: 20,
			imageCount: 0,
			preview: "[pruned: bash output]",
			alreadyPruned: true,
		},
	],
};

function fakeHost() {
	const calls: Array<[string, unknown]> = [];
	const host: PruneContextHost = {
		inspectContext: limit => {
			calls.push(["inspect", limit]);
			return inspection;
		},
		pruneImages: async options => {
			calls.push(["images", options]);
			return { removed: 3, tokensFreed: 4_500 };
		},
		elideToolResults: async (request: ElideToolResultsRequest) => {
			calls.push(["elide", request]);
			return { elided: 2, tokensFreed: 15_000, artifactId: "7", skippedIds: ["toolu_gone"] };
		},
		shakeContext: async () => {
			calls.push(["shake", undefined]);
			return { toolResultsDropped: 4, blocksDropped: 1, tokensFreed: 30_000, artifactId: "8" };
		},
	};
	const tool = PruneContextTool.createIf({ getContextPruneHost: () => host });
	if (!tool) throw new Error("expected the prune_context tool");
	return { tool, calls };
}

function textOf(result: { content: Array<{ type: string; text?: string }> }): string {
	return result.content.map(block => block.text ?? "").join("");
}

describe("PruneContextTool", () => {
	it("inspects by default and lists the heaviest results with their ids", async () => {
		const { tool, calls } = fakeHost();

		const result = await tool.execute("call", {});

		expect(calls).toEqual([["inspect", undefined]]);
		expect(result.details?.inspection).toEqual(inspection);
		const text = textOf(result);
		expect(text).toContain("42 messages, 3 images (~4.8K tokens), 2 prunable tool results");
		expect(text).toContain('- toolu_big · read · turn 4 · 12K · 1 image · "export function main() {"');
		expect(text).toContain("- toolu_old · bash · turn 2 · 20 · pruned ·");
	});

	it("passes the inspect limit through and rejects a non-positive one", async () => {
		const { tool, calls } = fakeHost();

		await tool.execute("call", { mode: "inspect", limit: 3 });
		await expect(tool.execute("call", { limit: 0 })).rejects.toThrow(ToolError);

		expect(calls).toEqual([["inspect", 3]]);
	});

	it("prunes images keeping the newest keepRecent", async () => {
		const { tool, calls } = fakeHost();

		const result = await tool.execute("call", { mode: "images", keepRecent: 2 });

		expect(calls).toEqual([["images", { keepRecent: 2 }]]);
		expect(textOf(result)).toBe("Pruned 3 images, ~4.5K tokens freed.");
		expect(result.details).toEqual({ mode: "images", removed: 3, tokensFreed: 4_500 });
	});

	it("elides trimmed tool call ids with a cleaned summary and reports the artifact and skipped ids", async () => {
		const { tool, calls } = fakeHost();

		const result = await tool.execute("call", {
			mode: "elide",
			toolCallIds: [" toolu_big ", "", "toolu_gone"],
			keepRecent: 1,
			summary: "  stale listing  ",
		});

		expect(calls).toEqual([
			[
				"elide",
				{
					toolCallIds: ["toolu_big", "toolu_gone"],
					minTokens: undefined,
					keepRecentTurns: 1,
					summary: "stale listing",
				},
			],
		]);
		expect(textOf(result)).toBe(
			"Elided 2 tool results, ~15K tokens freed. Full output: local://7.log\nSkipped (unknown, protected, already pruned, or too small): toolu_gone",
		);
		expect(result.details).toEqual({
			mode: "elide",
			elided: 2,
			tokensFreed: 15_000,
			artifactId: "7",
			skippedIds: ["toolu_gone"],
		});
	});

	it("elides by minTokens alone", async () => {
		const { tool, calls } = fakeHost();

		await tool.execute("call", { mode: "elide", minTokens: 2_000 });

		expect(calls).toEqual([
			["elide", { toolCallIds: undefined, minTokens: 2_000, keepRecentTurns: undefined, summary: undefined }],
		]);
	});

	const invalidArgs: PruneContextParams[] = [
		{ mode: "elide" },
		{ mode: "elide", toolCallIds: [" "] },
		{ mode: "elide", minTokens: 0 },
		{ mode: "elide", minTokens: 1.5 },
		{ mode: "elide", toolCallIds: ["toolu_big"], keepRecent: -1 },
		{ mode: "images", keepRecent: 0.5 },
	];
	it.each(invalidArgs)("rejects invalid arguments %p without touching context", async params => {
		const { tool, calls } = fakeHost();

		await expect(tool.execute("call", params)).rejects.toThrow(ToolError);
		expect(calls).toEqual([]);
	});

	it("shakes the context", async () => {
		const { tool, calls } = fakeHost();

		const result = await tool.execute("call", { mode: "shake" });

		expect(calls).toEqual([["shake", undefined]]);
		expect(textOf(result)).toBe("Shook 4 tool results and 1 block, ~30K tokens freed. Recover: local://8.log");
	});

	it("does not mutate context once the call is aborted", async () => {
		const { tool, calls } = fakeHost();
		const controller = new AbortController();
		controller.abort();

		await expect(tool.execute("call", { mode: "shake" }, controller.signal)).rejects.toThrow();
		expect(calls).toEqual([]);
	});

	it("fails clearly when the session has no prune host", async () => {
		const tool = PruneContextTool.createIf({ getContextPruneHost: () => undefined });
		if (!tool) throw new Error("expected the prune_context tool");

		await expect(tool.execute("call", {})).rejects.toThrow("Context pruning is unavailable in this session.");
		expect(PruneContextTool.createIf({})).toBeNull();
	});

	it("rejects an unknown mode", async () => {
		const { tool, calls } = fakeHost();
		const params = JSON.parse('{"mode":"purge"}') as PruneContextParams;

		await expect(tool.execute("call", params)).rejects.toThrow("Unknown prune_context mode: purge");
		expect(calls).toEqual([]);
	});

	it("asks read approval only for inspection", () => {
		const { tool } = fakeHost();

		expect(tool.approval({})).toBe("read");
		expect(tool.approval({ mode: "inspect" })).toBe("read");
		expect(tool.approval({ mode: "images" })).toBe("write");
		expect(tool.approval({ mode: "elide", toolCallIds: ["x"] })).toBe("write");
		expect(tool.approval({ mode: "shake" })).toBe("write");
	});

	it("is offered only once pruneContext.enabled opts in", async () => {
		const allowed = async (settings: Settings) =>
			(await resolveBuiltinToolPlan(toolSession({ settings }))).isAllowed("prune_context");

		expect(await allowed(Settings.isolated())).toBe(false);
		expect(await allowed(Settings.isolated({ "pruneContext.enabled": true }))).toBe(true);
	});

	it("propagates recovery artifact failures from elide and shake", async () => {
		const host: PruneContextHost = {
			inspectContext: () => inspection,
			pruneImages: async () => ({ removed: 0, tokensFreed: 0 }),
			elideToolResults: async () => {
				throw new Error("prune_context could not save a recovery artifact");
			},
			shakeContext: async () => {
				throw new Error("shake could not save a recovery artifact");
			},
		};
		const tool = PruneContextTool.createIf({ getContextPruneHost: () => host })!;

		await expect(tool.execute("call", { mode: "elide", toolCallIds: ["toolu_big"] })).rejects.toThrow(
			/recovery artifact/i,
		);
		await expect(tool.execute("call", { mode: "shake" })).rejects.toThrow(/recovery artifact/i);
	});
});

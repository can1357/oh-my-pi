import { describe, expect, it } from "bun:test";
import { readdir } from "node:fs/promises";
import { AGGRESSIVE_SHAKE_CONFIG, CompactionCancelledError, Tokenizer } from "@oh-my-pi/pi-agent-core";
import { logger } from "@oh-my-pi/pi-utils";
import { shakeCompactFooter, shakePlaceholder } from "@oh-my-pi/pi-utils/shake-text";
import type { ExtensionFactory, SpotlightPlanResult } from "../src/extensibility/extensions/types";
import type { SpotlightRanker } from "../src/session/compaction";
import { SessionManager } from "../src/session/session-manager";
import { SHAKE_DELTA_TYPE } from "../src/session/shake-delta";
import {
	assistantMessage,
	inlineExtensionRunner,
	sonnet,
	useSessionHarness,
	userMessage,
} from "./helpers/agent-session-8";

const ranker: SpotlightRanker = {
	async rank({ items, questions }) {
		return {
			scores: Object.fromEntries(Object.keys(questions).map(key => [key, items.map(() => 0.4)])),
			inputTokens: 10,
			costUsd: 0,
			ms: 1,
			requestId: null,
		};
	},
};
const tokenizer = new Tokenizer(sonnet());
// Omitting the short header alone costs more in recovery markers than it saves.
const lines = [
	"log",
	...Array.from({ length: 119 }, (_, i) => `record ${i + 1} value ${i * 701} ${"output ".repeat(12)}`),
];
const original = lines.join("\n");
const stale = "nothing new to report\n".repeat(160);

function addResult(manager: SessionManager, id: string, text: string, useless = false) {
	manager.appendMessage(
		assistantMessage([{ type: "toolCall", id, name: "bash", arguments: { command: id } }], { stopReason: "toolUse" }),
	);
	manager.appendMessage({
		role: "toolResult",
		toolName: "bash",
		toolCallId: id,
		isError: false,
		useless,
		content: [{ type: "text", text }],
		timestamp: Date.now(),
	});
}

function projected(manager: SessionManager) {
	return manager.getModelBranch().flatMap(entry => {
		if (entry.type !== "message" || entry.message.role !== "toolResult") return [];
		return entry.message.content.flatMap(block => (block.type === "text" ? [block.text] : []));
	});
}

describe("spotlight_plan", () => {
	const harness = useSessionHarness();
	async function start(factory?: ExtensionFactory) {
		const manager = SessionManager.create(harness.cwd, harness.cwd);
		manager.appendMessage(userMessage("find the relevant records"));
		addResult(manager, "records", original);
		const extensionRunner = factory ? await inlineExtensionRunner(harness, manager, factory) : undefined;
		const { session } = harness.create({ sessionManager: manager, config: { extensionRunner } });
		return { session, manager };
	}
	const options = {
		useSpotlight: true,
		spotlightClient: ranker,
		config: { ...AGGRESSIVE_SHAKE_CONFIG, protectTokens: 0, targetTokens: 500 },
	};

	it("credits automatic elision inside the protected tail and recovers both originals in document order", async () => {
		let offered: string[] = [];
		const { session, manager } = await start(pi => {
			pi.on("spotlight_plan", ({ results }) => {
				offered = results.map(result => result.toolCallId);
				return { selections: [{ entryId: results[0].entryId, keepLines: [32, 57] }] };
			});
		});
		addResult(manager, "poll", stale, true);
		const result = await session.shake("elide", { ...options, config: { ...options.config, protectTokens: 100 } });
		expect(offered).toEqual(["records"]);
		const id = result.artifactId;
		if (!id) throw new Error("Missing recovery artifact");
		const selected = [
			"… [31 lines omitted]",
			lines[31],
			"… [24 lines omitted]",
			lines[56],
			"… [63 lines omitted]",
			shakeCompactFooter(118, tokenizer.countTokens(original), 1, id),
		].join("\n");
		const dropped = shakePlaceholder(tokenizer.countTokens(stale), 2, id);
		expect(projected(manager)).toEqual([selected, dropped]);
		expect(result).toMatchObject({
			toolResultsCompacted: 1,
			toolResultsDropped: 1,
			tokensFreed:
				tokenizer.countTokens(original) +
				tokenizer.countTokens(stale) -
				tokenizer.countTokens(selected) -
				tokenizer.countTokens(dropped),
		});
		const path = await manager.getArtifactPath(id);
		if (!path) throw new Error("Unresolvable recovery link");
		const regions = (await Bun.file(path).text()).split("### region ");
		expect(regions[1]).toContain(original);
		expect(regions[2]).toContain(stale);
	});

	it("uses the first proposal after a decline without invoking later handlers", async () => {
		let later = false;
		const { session, manager } = await start(pi => {
			pi.on("spotlight_plan", () => undefined);
			pi.on("spotlight_plan", ({ results }) => ({ selections: [{ entryId: results[0].entryId, keepLines: [63] }] }));
			pi.on("spotlight_plan", () => {
				later = true;
			});
		});
		await session.shake("elide", options);
		expect(projected(manager)[0]).toContain(lines[62]);
		expect(later).toBe(false);
	});

	const half = Array.from({ length: 60 }, (_, i) => i + 1);
	const rejections: [string, (entryId: string) => SpotlightPlanResult, number?][] = [
		["empty proposal", () => ({ selections: [] })],
		["unknown entry", () => ({ selections: [{ entryId: "unknown", keepLines: [1] }] })],
		[
			"duplicate entry",
			entryId => ({
				selections: [
					{ entryId, keepLines: [] },
					{ entryId, keepLines: [2] },
				],
			}),
		],
		["descending lines", entryId => ({ selections: [{ entryId, keepLines: [5, 2] }] })],
		["repeated line", entryId => ({ selections: [{ entryId, keepLines: [2, 2] }] })],
		["zero-based index", entryId => ({ selections: [{ entryId, keepLines: [0] }] })],
		["out-of-range line", entryId => ({ selections: [{ entryId, keepLines: [121] }] })],
		["no savings", entryId => ({ selections: [{ entryId, keepLines: lines.slice(1).map((_, i) => i + 2) }] })],
		["target exceeded", entryId => ({ selections: [{ entryId, keepLines: half }] }), 0],
		[
			"idle savings floor",
			entryId => ({ selections: [{ entryId, keepLines: half }] }),
			Math.floor(tokenizer.countTokens(original) * 0.75),
		],
	];
	for (const [name, propose, floor] of rejections) {
		it(`reports ${name} and falls back to the no-handler result`, async () => {
			const config = {
				...options.config,
				minSavings: floor ?? 0,
				targetTokens: floor ? tokenizer.countTokens(original) - 100 : 500,
			};
			const baseline = await start();
			const expected = await baseline.session.shake("elide", { ...options, config });
			const { session, manager } = await start(pi => {
				pi.on("spotlight_plan", ({ results }) => propose(results[0].entryId));
			});
			const logs: logger.LogEvent[] = [];
			const unsubscribe = logger.registerLogSink(event => {
				if (event.message.includes("spotlight_plan")) logs.push(event);
			});
			try {
				const result = await session.shake("elide", { ...options, config });
				expect(result.tokensFreed).toBe(expected.tokensFreed);
				expect(projected(manager)).toEqual(projected(baseline.manager));
			} finally {
				unsubscribe();
			}
			expect(logs).toMatchObject([
				{ level: floor === undefined ? "warn" : "debug", context: { reason: expect.any(String) } },
			]);
			if (floor !== undefined) {
				const context = logs[0].context;
				expect(context).toMatchObject({ targetTokens: config.targetTokens, minSavings: floor });
				if (floor) {
					expect(context?.tokensAfter).toBeLessThanOrEqual(config.targetTokens);
					expect(context?.tokensFreed).toBeLessThan(floor);
				} else expect(context?.tokensAfter).toBeGreaterThan(config.targetTokens);
			}
		});
	}

	it("cancels a pending handler without publishing edits or leaving its reservation", async () => {
		const controller = new AbortController();
		const entered = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const { session, manager } = await start(pi => {
			pi.on("spotlight_plan", () => {
				entered.resolve();
				return release.promise;
			});
		});
		const pending = session.shake("elide", { ...options, signal: controller.signal });
		await Promise.race([entered.promise, pending]);
		const dir = manager.getArtifactManager().dir;
		try {
			expect(await readdir(dir)).toHaveLength(1);
			controller.abort();
			await expect(pending).rejects.toBeInstanceOf(CompactionCancelledError);
		} finally {
			release.resolve();
		}
		expect(manager.getBranch().some(e => e.type === "custom" && e.customType === SHAKE_DELTA_TYPE)).toBe(false);
		expect(await readdir(dir)).toEqual([]);
	});

	it("skips the hook for plain Shake", async () => {
		let invoked = false;
		const { session } = await start(pi => {
			pi.on("spotlight_plan", () => {
				invoked = true;
			});
		});
		const result = await session.shake("elide", { ...options, useSpotlight: false });
		expect(result.tokensFreed).toBeGreaterThan(0);
		expect(invoked).toBe(false);
	});
});

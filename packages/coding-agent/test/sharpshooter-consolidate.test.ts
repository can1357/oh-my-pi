import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as ai from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	renderSharpshooterSessions,
	runSharpshooterConsolidation,
	sharpshooterConsolidationMaxTokens,
	sharpshooterNextConsolidationAt,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/consolidate";
import {
	readSharpshooterState,
	sharpshooterBankDir,
	sharpshooterMemoryFilePath,
	writeSharpshooterState,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/paths";
import {
	appendSharpshooterDelta,
	listSharpshooterDeltas,
	type SharpshooterSessionDeltas,
} from "@oh-my-pi/pi-coding-agent/sharpshooter/queue";
import type { SharpshooterDelta } from "@oh-my-pi/pi-coding-agent/sharpshooter/types";
import { startSharpshooterScheduler } from "@oh-my-pi/pi-coding-agent/sharpshooter/scheduler";
import { logger, TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "./helpers/agent-session-setup";

interface Harness {
	agentDir: string;
	cwd: string;
	settings: Settings;
	modelRegistry: ModelRegistry;
	sessionId: string;
}

function createHarness(root: string): Harness {
	const agentDir = path.join(root, "agent");
	const cwd = path.join(root, "project");
	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("anthropic", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(root, "models.yml"));
	if (!modelRegistry.find("anthropic", "claude-haiku-4-5")) {
		throw new Error("Expected bundled anthropic/claude-haiku-4-5 model");
	}
	return {
		agentDir,
		cwd,
		settings: Settings.isolated({
			"sharpshooter.model": "anthropic/claude-haiku-4-5",
			"sharpshooter.intervalMinutes": 5,
		}),
		modelRegistry,
		sessionId: "01900000-0000-7000-8000-000000000001",
	};
}

function delta(
	sessionId: string,
	ts: number,
	statement: string,
	overrides: Partial<SharpshooterDelta> = {},
): SharpshooterDelta {
	return {
		v: 1,
		kind: "architecture_decision",
		statement,
		source: "explicit_user",
		evidence: statement,
		friction: { corrective: false, regression: false, subtle: true },
		sessionId,
		ts,
		...overrides,
	};
}

function completion(files: readonly { name: string; content: string }[]): ai.AssistantMessage {
	return {
		...createAssistantMessage(""),
		api: "openai-completions",
		provider: "test",
		model: "claude-haiku-4-5",
		stopReason: "toolUse",
		content: [{ type: "toolCall", id: "replace-1", name: "replace_memory_files", arguments: { files } }],
	};
}

const completeFiles = [
	{ name: "architecture.md", content: "# Architecture\n\n- Keep boundaries explicit." },
	{ name: "product.md", content: "# Product\n\n- Prefer the direct workflow." },
	{ name: "style.md", content: "# Style\n\n- Use restrained contrast." },
];

afterEach(() => {
	vi.restoreAllMocks();
});

describe("runSharpshooterConsolidation", () => {
	let temp: TempDir;
	let harness: Harness;
	beforeEach(() => {
		temp = TempDir.createSync("@pi-sharpshooter-consolidate-");
		harness = createHarness(temp.path());
	});
	afterEach(async () => {
		await temp.remove();
	});

	const append = (sessionId: string, ts: number, statement: string, overrides?: Partial<SharpshooterDelta>) =>
		appendSharpshooterDelta(harness.agentDir, harness.cwd, delta(sessionId, ts, statement, overrides));
	const queued = () => listSharpshooterDeltas(harness.agentDir, harness.cwd);
	const state = () => readSharpshooterState(harness.agentDir, harness.cwd);
	const run = (force = false) => runSharpshooterConsolidation({ ...harness, force });
	const complete = (files: readonly { name: string; content: string }[] = completeFiles) =>
		vi.spyOn(ai, "completeSimple").mockResolvedValue(completion(files));
	it("short-circuits while not due and force bypasses the due check", async () => {
		await append("session-a", 1, "Keep one boundary.");
		await writeSharpshooterState(harness.agentDir, harness.cwd, {
			v: 1,
			lastConsolidatedAt: Date.now(),
		});
		const completeSpy = complete();

		const skipped = await run();
		expect(skipped).toEqual({ ran: false, reason: "not_due" });
		expect(completeSpy).not.toHaveBeenCalled();

		const forced = await run(true);
		expect(forced).toEqual({ ran: true, sessions: 1, deltas: 1 });
		expect(completeSpy).toHaveBeenCalledTimes(1);
	});

	it("stamps an empty queue without calling the model", async () => {
		const before = Date.now();
		const completeSpy = vi.spyOn(ai, "completeSimple");

		const result = await run(true);
		const stored = await state();

		expect(result).toEqual({ ran: false, reason: "empty" });
		expect(completeSpy).not.toHaveBeenCalled();
		expect(stored.lastConsolidatedAt).toBeGreaterThanOrEqual(before);
	});

	it("writes all returned files, consumes only the listed deltas, and records the result", async () => {
		await append("session-a", 10, "Keep one boundary.");
		await append("session-b", 20, "Keep the product direct.", { kind: "product_decision" });
		const listed = await queued();
		const listedFiles = listed.flatMap(group => group.deltas.map(item => item.file));
		vi.spyOn(ai, "completeSimple").mockImplementation(async () => {
			await append("session-a", 30, "Late arrival.");
			return completion(completeFiles);
		});

		const result = await run(true);

		expect(result).toEqual({ ran: true, sessions: 2, deltas: 2 });
		for (const file of completeFiles) {
			expect(await Bun.file(sharpshooterMemoryFilePath(harness.agentDir, harness.cwd, file.name)).text()).toBe(
				file.content,
			);
		}
		for (const file of listedFiles) expect(await Bun.file(file).exists()).toBe(false);
		const remaining = await queued();
		expect(remaining).toHaveLength(1);
		expect(remaining[0]?.deltas.map(item => item.delta.statement)).toEqual(["Late arrival."]);
		const stored = await state();
		expect(stored.lastResult).toMatchObject({ sessions: 2, deltas: 2, model: "claude-haiku-4-5" });
		expect(stored.lastResult?.at).toBe(stored.lastConsolidatedAt);
	});

	const emptyFiles = completeFiles.map(file => ({ ...file, content: "" }));
	it.each([
		{
			error: "120-line limit",
			files: [{ ...completeFiles[0], content: "line\n".repeat(121) }, ...completeFiles.slice(1)],
		},
		{
			error: "all-empty",
			files: emptyFiles.map((file, index) => ({ ...file, content: index === 1 ? "  \n\t" : "" })),
		},
	])("keeps the queued deltas and existing memory on $error", async ({ error, files }) => {
		await append("session-a", 1, "Keep one boundary.");
		const bank = sharpshooterBankDir(harness.agentDir, harness.cwd);
		for (const { name } of completeFiles) await Bun.write(path.join(bank, name), `old ${name}`);
		complete(files);

		expect(await run(true)).toMatchObject({ ran: false, reason: "error", error: expect.stringContaining(error) });
		for (const { name } of completeFiles) expect(await Bun.file(path.join(bank, name)).text()).toBe(`old ${name}`);
		expect(await queued()).toHaveLength(1);
		expect((await state()).lastError?.message).toContain(error);
	});

	it("accepts an all-empty replacement when current memory is empty", async () => {
		await append("session-a", 1, "One-shot decision.", {
			friction: { corrective: false, regression: false, subtle: false },
		});
		complete(emptyFiles);
		expect(await run(true)).toEqual({ ran: true, sessions: 1, deltas: 1 });
		expect(await queued()).toEqual([]);
		const stored = await state();
		expect(stored.lastConsolidatedAt).toBeGreaterThan(0);
		expect(stored.lastError).toBeUndefined();
	});

	it("reports a truncated reply as truncation and backs off instead of retrying on the next tick", async () => {
		await append("session-a", 1, "Keep one boundary.");
		const completeSpy = vi.spyOn(ai, "completeSimple").mockResolvedValue({
			...completion([]),
			stopReason: "length",
			content: [{ type: "thinking", thinking: "Folding the backlog into architecture.md" }],
		});

		const first = await run();
		expect(first.reason).toBe("error");
		expect(first.error).toContain("truncated");
		expect(first.error).not.toContain("exactly once");
		const stored = await state();
		expect(stored.lastError?.failures).toBe(1);
		expect(await queued()).toHaveLength(1);

		const nextTick = await run();
		expect(nextTick).toEqual({ ran: false, reason: "not_due" });
		expect(completeSpy).toHaveBeenCalledTimes(1);

		completeSpy.mockResolvedValue(completion(completeFiles));
		const forced = await run(true);
		expect(forced).toEqual({ ran: true, sessions: 1, deltas: 1 });
		expect((await readSharpshooterState(harness.agentDir, harness.cwd)).lastError).toBeUndefined();
	});
	it("refuses a reply that returns only some of the files and keeps its deltas", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-partial-");
		const harness = createHarness(temp.path());
		await appendSharpshooterDelta(harness.agentDir, harness.cwd, delta("session-a", 1, "Keep one boundary."));
		const listed = await listSharpshooterDeltas(harness.agentDir, harness.cwd);
		const listedFiles = listed.flatMap(group => group.deltas.map(item => item.file));
		const bankDir = sharpshooterBankDir(harness.agentDir, harness.cwd);
		await Bun.write(path.join(bankDir, "product.md"), "old product");
		await Bun.write(path.join(bankDir, "style.md"), "old style");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			completion([{ name: "architecture.md", content: "new architecture" }]),
		);

		const result = await runSharpshooterConsolidation({ ...harness, force: true });

		// Writing the returned file and consuming every delta would lose any decision
		// meant for product.md or style.md, with nothing recording that it existed.
		expect(result.ran).toBe(false);
		expect(result.error).toContain("product.md, style.md");
		expect(await Bun.file(path.join(bankDir, "architecture.md")).exists()).toBe(false);
		expect(await Bun.file(path.join(bankDir, "product.md")).text()).toBe("old product");
		expect(await Bun.file(path.join(bankDir, "style.md")).text()).toBe("old style");
		for (const file of listedFiles) expect(await Bun.file(file).exists()).toBe(true);
	});

	it("aborts when an existing memory file cannot be read", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-unreadable-");
		const harness = createHarness(temp.path());
		await appendSharpshooterDelta(harness.agentDir, harness.cwd, delta("session-a", 1, "Keep one boundary."));
		const bankDir = sharpshooterBankDir(harness.agentDir, harness.cwd);
		await Bun.write(path.join(bankDir, "architecture.md"), "old architecture");
		// A directory fails the read with EISDIR for any user, where mode 000 is
		// readable as root and on a runner holding CAP_DAC_OVERRIDE.
		await fs.mkdir(path.join(bankDir, "product.md"), { recursive: true });
		// A complete reply, so only the read error can end this run. An incomplete one
		// would also mention product.md and the assertions would pass either way.
		const completeSpy = vi.spyOn(ai, "completeSimple").mockResolvedValue(completion(completeFiles));

		const result = await runSharpshooterConsolidation({ ...harness, force: true });

		expect(result.ran).toBe(false);
		expect(result.reason).toBe("error");
		expect(result.error).toContain("cannot read product.md");
		// The read precedes the model call, so an abort here costs no tokens.
		expect(completeSpy).not.toHaveBeenCalled();
		expect(await Bun.file(path.join(bankDir, "architecture.md")).text()).toBe("old architecture");
	});

	it("refuses an incomplete reply even when it empties a file that still has content", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-partial-wipe-");
		const harness = createHarness(temp.path());
		await appendSharpshooterDelta(harness.agentDir, harness.cwd, delta("session-a", 1, "Keep one boundary."));
		const listed = await listSharpshooterDeltas(harness.agentDir, harness.cwd);
		const listedFiles = listed.flatMap(group => group.deltas.map(item => item.file));
		const bankDir = sharpshooterBankDir(harness.agentDir, harness.cwd);
		await Bun.write(path.join(bankDir, "architecture.md"), "old architecture");
		await Bun.write(path.join(bankDir, "product.md"), "old product");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			completion([
				{ name: "architecture.md", content: "" },
				{ name: "product.md", content: "kept product" },
			]),
		);

		const result = await runSharpshooterConsolidation({ ...harness, force: true });

		expect(result.ran).toBe(false);
		expect(result.error).toContain("style.md");
		// Nothing written, nothing consumed: the next cycle gets another attempt.
		expect(await Bun.file(path.join(bankDir, "architecture.md")).text()).toBe("old architecture");
		expect(await Bun.file(path.join(bankDir, "product.md")).text()).toBe("old product");
		for (const file of listedFiles) expect(await Bun.file(file).exists()).toBe(true);
		const state = await readSharpshooterState(harness.agentDir, harness.cwd);
		expect(state.lastError?.message).toContain("style.md");
	});

	it("still lets a complete reply empty one file", async () => {
		using temp = TempDir.createSync("@pi-sharpshooter-complete-empty-");
		const harness = createHarness(temp.path());
		await appendSharpshooterDelta(harness.agentDir, harness.cwd, delta("session-a", 1, "Keep one boundary."));
		const bankDir = sharpshooterBankDir(harness.agentDir, harness.cwd);
		await Bun.write(path.join(bankDir, "style.md"), "old style");
		vi.spyOn(ai, "completeSimple").mockResolvedValue(
			completion([
				{ name: "architecture.md", content: "new architecture" },
				{ name: "product.md", content: "new product" },
				{ name: "style.md", content: "" },
			]),
		);

		const result = await runSharpshooterConsolidation({ ...harness, force: true });

		// A reply that considered all three may empty one; the admission law allows it.
		expect(result.ran).toBe(true);
		expect(await Bun.file(path.join(bankDir, "style.md")).text()).toBe("");
	});
});

describe("sharpshooterNextConsolidationAt", () => {
	const minute = 60_000;

	it("doubles the retry delay per consecutive failure up to a six-hour cap", () => {
		const at = 1_000 * minute;
		const failing = (failures: number) => ({
			v: 1 as const,
			lastConsolidatedAt: 0,
			lastError: { at, message: "boom", failures },
		});
		expect(sharpshooterNextConsolidationAt(failing(1), 5)).toBe(at + 5 * minute);
		expect(sharpshooterNextConsolidationAt(failing(3), 5)).toBe(at + 20 * minute);
		expect(sharpshooterNextConsolidationAt(failing(40), 5)).toBe(at + 360 * minute);
		// A zero interval still waits at least one scheduler tick after a failure.
		expect(sharpshooterNextConsolidationAt(failing(1), 0)).toBe(at + minute);
	});

	it("ignores an error older than the last completed pass", () => {
		const state = {
			v: 1 as const,
			lastConsolidatedAt: 100 * minute,
			lastError: { at: 50 * minute, message: "boom", failures: 9 },
		};
		expect(sharpshooterNextConsolidationAt(state, 5)).toBe(105 * minute);
	});
});

describe("sharpshooterConsolidationMaxTokens", () => {
	it("caps the budget by the model output limit and by the context the prompt leaves free", () => {
		const roomy = { maxTokens: 64_000, contextWindow: 200_000 };
		expect(sharpshooterConsolidationMaxTokens(roomy, 10_000)).toBe(32_768);
		expect(sharpshooterConsolidationMaxTokens({ maxTokens: 8192, contextWindow: 200_000 }, 10_000)).toBe(8192);
		// 100k prompt reserves 110k + 1024 framing, leaving 20_976 of a 132k window.
		expect(sharpshooterConsolidationMaxTokens({ maxTokens: 64_000, contextWindow: 132_000 }, 100_000)).toBe(20_976);
		// A prompt that already fills the window still requests a usable floor.
		expect(sharpshooterConsolidationMaxTokens({ maxTokens: 64_000, contextWindow: 32_000 }, 40_000)).toBe(1024);
		expect(sharpshooterConsolidationMaxTokens({ maxTokens: null, contextWindow: null }, 500_000)).toBe(32_768);
	});
});

describe("renderSharpshooterSessions", () => {
	it("orders sessions and deltas chronologically and includes every consolidation field", () => {
		const groups: SharpshooterSessionDeltas[] = [
			{
				sessionId: "later",
				deltas: [
					{ delta: delta("later", 30, "Third."), file: "/queue/third" },
					{
						delta: delta("later", 20, "Second.", {
							kind: "rejected_approach",
							evidence: 'Use "B".',
							rejectedAlternative: "A",
							rationale: "B avoids drift",
							friction: { corrective: true, regression: true, subtle: false },
						}),
						file: "/queue/second",
					},
				],
			},
			{
				sessionId: "earlier",
				deltas: [{ delta: delta("earlier", 10, "First."), file: "/queue/first" }],
			},
		];

		const rendered = renderSharpshooterSessions(groups);

		expect(rendered.indexOf("### session earlier")).toBeLessThan(rendered.indexOf("### session later"));
		expect(rendered.indexOf('statement="Second."')).toBeLessThan(rendered.indexOf('statement="Third."'));
		expect(rendered).toContain("kind=rejected_approach");
		expect(rendered).toContain('evidence="Use \\"B\\"."');
		expect(rendered).toContain("friction(corrective=true, regression=true, subtle=false)");
		expect(rendered).toContain('rejectedAlternative="A"');
		expect(rendered).toContain('rationale="B avoids drift"');
	});
});

describe("sharpshooter scheduler failure logging", () => {
	it("stays quiet for a failure the bank state already records", async () => {
		// An in-lock failure writes `lastError`, which status and diagnose report. Warning for it
		// as well would repeat the same line on every due tick.
		using temp = TempDir.createSync("@sharpshooter-scheduler-recorded-");
		const harness = createHarness(temp.path());
		await appendSharpshooterDelta(harness.agentDir, harness.cwd, delta(harness.sessionId, 1, "Use tabs."));
		vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error("model exploded"));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const dispose = startSharpshooterScheduler(harness);
		try {
			for (let attempt = 0; attempt < 400; attempt++) {
				const state = await readSharpshooterState(harness.agentDir, harness.cwd);
				if (state.lastError) break;
				await Bun.sleep(5);
			}
			expect((await readSharpshooterState(harness.agentDir, harness.cwd)).lastError?.message).toContain(
				"model exploded",
			);
			await Bun.sleep(20);
			expect(warn).not.toHaveBeenCalledWith("sharpshooter consolidation failed", expect.anything());
		} finally {
			dispose();
		}
	});

	it("warns for a failure before the lock, which has nowhere else to be recorded", async () => {
		using temp = TempDir.createSync("@sharpshooter-scheduler-unrecorded-");
		const harness = createHarness(temp.path());
		// The bank directory cannot be created, which fails before the lock is taken.
		vi.spyOn(fs, "mkdir").mockRejectedValue(new Error("EACCES: cannot create the bank directory"));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});

		const dispose = startSharpshooterScheduler(harness);
		try {
			for (let attempt = 0; attempt < 400 && warn.mock.calls.length === 0; attempt++) await Bun.sleep(5);
			expect(warn).toHaveBeenCalledWith("sharpshooter consolidation failed", expect.anything());
		} finally {
			dispose();
		}
	});
});

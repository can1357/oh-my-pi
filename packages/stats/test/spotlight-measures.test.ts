import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { syncAllSessions } from "@oh-my-pi/omp-stats/aggregator";
import { closeDb, initDb } from "@oh-my-pi/omp-stats/db";
import type { SpotlightAgentScope, SpotlightDashboardStats } from "@oh-my-pi/omp-stats/shared-types";
import { buildSpotlightDashboard } from "@oh-my-pi/omp-stats/spotlight-aggregator";
import { editedPaths, editFindBlocks, locateFind } from "@oh-my-pi/omp-stats/spotlight-ingest";
import { getSessionsDir, spillFileName, spillUrl } from "@oh-my-pi/pi-utils";
import { type ShapeSpec, SpotlightSessionBuilder } from "./helpers/spotlight-session";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("pi-stats-spotlight-measures-");

it("attributes colon edits to actual files, raw Find rows and whole-word repn matches", () => {
	const input = [
		"@@:begin",
		'@@:open " main.ts "',
		"@@:find",
		"*** Edit File: ghost.ts",
		"*** ReplaceN",
		"*** End Patch",
		"\\@@:open ghost.ts",
		"\\\\@@:find",
		" \\@@:rep",
		"@@:Rep",
		"@@:before",
		"-added source",
		"@@:open lib.ts",
		"@@:find",
		"id",
		"@@:repn",
		"*** Update File: another-ghost.ts",
		"@@:end",
	].join("\n");
	expect(editedPaths("edit", { input })).toEqual([" main.ts ", "lib.ts"]);
	const blocks = editFindBlocks(input);
	expect(blocks).toEqual([
		{
			file: " main.ts ",
			lines: [
				"*** Edit File: ghost.ts",
				"*** ReplaceN",
				"*** End Patch",
				"@@:open ghost.ts",
				"\\@@:find",
				" \\@@:rep",
				"@@:Rep",
			],
			all: false,
		},
		{ file: "lib.ts", lines: ["id"], all: true },
	]);
	const original = ["id()", "const $id = id;", "width", "$id", "id_2", "αid"];
	expect(locateFind(original, blocks[1].lines, blocks[1].all)).toEqual([
		[1, 1],
		[2, 2],
	]);
});

const DAY = 24 * 60 * 60 * 1000;
const T0 = Date.parse("2026-10-20T10:00:00Z");
const TEN_LINES = Array.from({ length: 10 }, (_, i) => `line ${i + 1}`);

function sessionPath(rel: string): string {
	return path.join(getSessionsDir(), "--repo--", rel);
}

async function write(rel: string, b: SpotlightSessionBuilder): Promise<string> {
	const file = sessionPath(rel);
	await Bun.write(file, b.text());
	return file;
}

async function dashboard(scope: SpotlightAgentScope = "all"): Promise<SpotlightDashboardStats> {
	await syncAllSessions({ workers: 1 });
	return buildSpotlightDashboard(await initDb(), { cutoff: null, bucketMs: DAY }, scope);
}

/** A marked session at `start` that asked "go". */
function session(start = T0): SpotlightSessionBuilder {
	const b = new SpotlightSessionBuilder(start).header("/repo").marker();
	b.user("go");
	return b;
}

/** Append what `b` journaled since `written` to `file`; returns the new transcript text. */
async function appendSince(file: string, b: SpotlightSessionBuilder, written: string): Promise<string> {
	const text = b.text();
	await fs.appendFile(file, text.slice(written.length));
	return text;
}

const HELD = { holdout: { shapedUrl: spillUrl(9) } };

function call(b: SpotlightSessionBuilder, name: string, args: Record<string, unknown>, text = "ok"): string {
	const [id] = b.request({ cacheRead: 12_000, cacheWrite: 300, calls: [{ name, args }] });
	b.result(id, { text });
	return id;
}

/** A shaped call whose result the experiment evaluated with `shape`. */
function shaped(b: SpotlightSessionBuilder, name: string, args: Record<string, unknown>, shape: ShapeSpec): string {
	const [id] = b.request({ cacheRead: 10_000, cacheWrite: 500, calls: [{ name, args }] });
	b.result(id, { text: "shaped", shape });
	return id;
}

/** A shaped whole-file read of `file` (`lines` lines, original spill `N`, or `url` as given) that kept `kept`. */
function shapedRead(
	b: SpotlightSessionBuilder,
	file: string,
	opts: {
		lines?: number;
		kept?: [number, number][];
		heat?: string;
		artifact?: number;
		url?: string;
	} & Partial<Pick<ShapeSpec, "holdout" | "scoreFree" | "inTokens" | "outTokens" | "plainTokens" | "gated">> = {},
): string {
	return shaped(
		b,
		"read",
		{ path: file },
		{
			inTokens: opts.inTokens ?? 3000,
			outTokens: opts.outTokens ?? 1000,
			costUsd: 0.001,
			...(opts.holdout ? { holdout: opts.holdout } : {}),
			...(opts.scoreFree ? { scoreFree: true } : {}),
			...(opts.gated ? { gated: true } : {}),
			...(opts.plainTokens === undefined ? {} : { plainTokens: opts.plainTokens }),
			original: {
				url: opts.url ?? spillUrl(opts.artifact ?? 0),
				lines: opts.lines ?? 60,
				path: file,
				kept: opts.kept ?? [[1, 10]],
				...(opts.heat ? { heat: opts.heat } : {}),
			},
		},
	);
}

/** An edit of `file` replacing the `find` lines. */
function edit(b: SpotlightSessionBuilder, file: string, find: string[]): void {
	call(b, "edit", {
		input: [`@@:open ${file}`, "@@:find", ...find, "@@:rep", "changed"].join("\n"),
	});
}

describe("Spotlight savings against plain", () => {
	it("prefers the logged plain size, estimates older traces from the inline cap, and counts a cut wider than plain as a loss", async () => {
		const b = session();
		const original = { url: spillUrl(0), lines: 4000, kept: [[1, 10]] as [number, number][] };
		// 120,000 chars over bash's 52 KiB cap: plain shows 30,000 × 53,248 / 120,000 = 13,312 tokens.
		shaped(b, "bash", { command: "make all" }, { inTokens: 30_000, outTokens: 1000, original });
		const logged = shaped(
			b,
			"bash",
			{ command: "make test" },
			{ inTokens: 30_000, outTokens: 1000, plainTokens: 12_000, original },
		);
		// A read under the cap: plain is the whole input.
		shaped(
			b,
			"read",
			{ path: "src/a.ts" },
			{ inTokens: 2000, outTokens: 500, original: { ...original, lines: 200, path: "src/a.ts" } },
		);
		// A score-free cut showing more than plain would have: 8,000 tokens lost.
		shaped(
			b,
			"bash",
			{ command: "make lint" },
			{ inTokens: 30_000, outTokens: 20_000, plainTokens: 12_000, scoreFree: true, original },
		);
		// A cut wider than plain pi did not apply: the model got plain's text, nothing saved, not a cut.
		shaped(
			b,
			"bash",
			{ command: "make docs" },
			{
				inTokens: 30_000,
				outTokens: 12_000,
				plainTokens: 12_000,
				cappedTokens: 20_000,
				steps: ["window", "plain-cap"],
			},
		);
		await write("plain.jsonl", b);

		const stats = await dashboard();
		expect(stats.gross).toMatchObject({
			savedTokens: 12_312 + 11_000 + 1500 - 8000,
			shaped: 4,
			widerThanPlain: 2,
			fullSavedTokens: 29_000 + 29_000 + 1500 + 10_000,
			plainTokens: 13_312 + 12_000 + 2000 + 12_000 + 12_000,
			estimatedPlain: 2,
		});
		expect(stats.gross.byTool.find(t => t.tool === "bash")?.savedTokens).toBe(12_312 + 11_000 - 8000);
		expect(stats.scoreFree).toBe(1);
		const row = stats.recent.find(r => r.toolCallId === logged);
		expect(row).toMatchObject({ plainTokens: 12_000, savedTokens: 11_000, scoreFree: false });
		const bash = (group: string) => stats.fetchBack.find(c => c.tool === "bash" && c.group === group)?.results;
		expect([bash("applied"), bash("scoreFree")]).toEqual([2, 1]);
	});
});

describe("Spotlight needed lines", () => {
	// Spills sit at the session's `local://` root; transcripts from before that named `artifact://N` (file `N.*`).
	it.each([
		["spill", spillUrl(3), `main/local/${spillFileName(3)}`],
		["legacy artifact", "artifact://3", "main/3.spotlight-read.log"],
	])(
		"records re-read selections and edit Find spans from a subagent's %s in its parent's directory, until the first edit",
		async (_, url, file) => {
			const parent = new SpotlightSessionBuilder(T0).header("/repo");
			parent.user("delegate");
			await write("main.jsonl", parent);
			await Bun.write(sessionPath(file), TEN_LINES.join("\n"));

			const b = session(T0 + 60_000);
			shapedRead(b, "src/x.ts", { lines: 10, kept: [[1, 3]], url });
			call(b, "read", { path: "src/x.ts:5-6" });
			call(b, "read", { path: "src/other.ts:1-2" });
			if (url.startsWith("artifact://")) {
				// A raw replacement row resembling a deletion is still new text, never an old-side read.
				call(b, "edit", {
					input: "*** Edit File: /repo/src/x.ts\n*** Find\nline 7\nline 8\n*** Replace\n-line 9",
				});
			} else {
				edit(b, "/repo/src/x.ts", ["line 7", "line 8"]);
			}
			// After the file's first edit: new content, not the original's lines.
			call(b, "read", { path: "src/x.ts:9-10" });
			await write("main/Sub.jsonl", b);

			const stats = await dashboard();
			expect(stats.ranking.sources).toEqual({ reread: 1, edit: 1 });
			const cell = stats.ranking.cells.find(c => c.group === "applied");
			expect(cell).toMatchObject({ results: 1, neededLines: 4 });
			// None of lines 5–8 was kept: a random cut of the same size would have kept 3/10 of them.
			expect(cell?.keptLift.value).toBe(0);
		},
	);

	it.each([
		[
			"raw pairs",
			"*** Find\n-anchor\n*** Update File: literal.ts\n  removed\n*** Replace\nadded\n*** Find\nid\n*** ReplaceN\n-added",
		],
		[
			"archived diff hunks",
			"*** Replace\n -anchor\n *** Update File: literal.ts\n-  removed\n+added\n*** ReplaceN\n-id\n+label",
		],
		[
			"archived Find all",
			"*** Find\n-anchor\n*** Update File: literal.ts\n  removed\n*** Replace\nadded\n*** Find all\nid\n*** Replace\n-added",
		],
	])("attributes only source rows and whole-word matches from %s", async (_, operations) => {
		const b = session();
		const original = [
			"-anchor",
			"*** Update File: literal.ts",
			"  removed",
			"added",
			"id()",
			"const $id = id;",
			"width()",
		];
		await Bun.write(sessionPath(`hunks/local/${spillFileName(0)}`), original.join("\n"));
		shapedRead(b, "a.ts", { lines: original.length, kept: [[1, 1]] });
		call(b, "edit", { input: `*** Edit File: a.ts\n${operations}` });
		await write("hunks.jsonl", b);
		const stats = await dashboard();
		expect(stats.ranking.cells.find(c => c.group === "applied")?.neededLines).toBe(5);
	});

	it("keeps collecting a shaped read's needs across tail parses", async () => {
		const file = sessionPath("tail.jsonl");
		await Bun.write(sessionPath(`tail/local/${spillFileName(0)}`), TEN_LINES.join("\n"));
		const b = session();
		shapedRead(b, "src/x.ts", { lines: 10, kept: [[1, 2]] });
		let written = b.text();
		await Bun.write(file, written);
		await syncAllSessions({ workers: 1 });

		call(b, "read", { path: "src/x.ts:3-4" });
		written = await appendSince(file, b, written);
		await syncAllSessions({ workers: 1 });

		edit(b, "src/x.ts", ["line 9", "…", "line 10"]);
		await appendSince(file, b, written);

		const stats = await dashboard();
		expect(stats.ranking.sources).toEqual({ reread: 1, edit: 1 });
		expect(stats.ranking.cells.find(c => c.group === "applied")?.neededLines).toBe(4);
	});
});

describe("Spotlight ranking quality", () => {
	it("scores a heat that puts the needed lines first at AUC 1 and one that puts them last at AUC 0", async () => {
		const b = session();
		shapedRead(b, "src/good.ts", { lines: 40, kept: [[1, 2]], heat: `99${"0".repeat(38)}` });
		call(b, "read", { path: "src/good.ts:1-2" });
		await write("good.jsonl", b);
		// The bad heat runs in a subagent, so each heat aggregates alone under the agent-type filter.
		const r = session(T0 + DAY);
		shapedRead(r, "src/bad.ts", { lines: 40, kept: [[3, 40]], heat: `00${"9".repeat(38)}` });
		call(r, "read", { path: "src/bad.ts:1-2" });
		await write("good/Bad.jsonl", r);

		const cell = (stats: SpotlightDashboardStats) => stats.ranking.cells.find(c => c.group === "applied");
		const good = cell(await dashboard("main"));
		// The hottest 10% (4 lines) hold both needed lines: 2 / (4 × 2/40) = 10; the 2 kept lines too: 2 / (2 × 2/40).
		expect(good).toMatchObject({ results: 1, neededLines: 2, auc: { value: 1 } });
		expect(good?.topLift.value).toBeCloseTo(10, 12);
		expect(good?.keptLift.value).toBeCloseTo(20, 12);
		expect(cell(await dashboard("subagent"))).toMatchObject({
			results: 1,
			neededLines: 2,
			auc: { value: 0 },
			topLift: { value: 0 },
			keptLift: { value: 0 },
		});
		const stats = await dashboard();
		expect(stats.ranking.position.find(p => p.label === "line 1")).toMatchObject({ meanHeat: 4.5, lines: 2 });
	});
});

describe("Spotlight holdout-adjusted net", () => {
	it("charges cuts only the recoveries beyond what held-out results got fetched back anyway", async () => {
		const b = session();
		// Held out (the model saw them whole): one re-read of a would-be hidden line (100 tokens), one nothing.
		shapedRead(b, "src/a.ts", HELD);
		call(b, "read", { path: "src/a.ts:20-30" }, "x".repeat(400));
		shapedRead(b, "src/b.ts", HELD);
		// Applied: one recovered (200 tokens), one not.
		shapedRead(b, "src/c.ts");
		call(b, "read", { path: "src/c.ts:20-30" }, "y".repeat(800));
		shapedRead(b, "src/d.ts");
		await write("adjusted.jsonl", b);

		const stats = await dashboard();
		const read = stats.adjusted.byTool.find(t => t.tool === "read");
		expect(read).toMatchObject({
			cuts: 2,
			recoveredTokens: 200,
			holdouts: 2,
			baselinePerCut: { value: 50 },
			excessTokens: { value: 100 },
		});
		expect([stats.gross.savedTokens, stats.adjusted.excessTokens.value, stats.adjusted.netTokens.value]).toEqual([
			4000, 100, 3900,
		]);
		const { savedUsd, recoveryUsd, spotlightUsd } = stats.compounding;
		expect(stats.adjusted.netUsd.value).toBeCloseTo(savedUsd - recoveryUsd * (100 / 200) - spotlightUsd, 12);
		expect(stats.adjusted.minHoldouts).toBe(30);
		// The request that only re-read the cut's hidden lines is the one fetch-back turn (4 s of 6 requests' 24 s).
		const time = stats.timeCost;
		expect(time).toMatchObject({ fetchBackTurns: 1, fetchBackMs: 4000, agentMs: 24_000 });
		expect(time.share).toBeCloseTo((4000 + time.shapeMs) / 24_000, 12);
	});

	it("prices each capped side's cuts at its own holdouts' rate, in the estimate, its interval and the step rows", async () => {
		// Three identical sessions: every resample sums to the same cells, so the interval is the estimate.
		for (let s = 0; s < 3; s++) {
			const b = session(T0 + s * DAY);
			// Held out: ten reads plain capped (showed 2,000 of 3,000 tokens) whose hidden lines come back (100 tokens
			// each), and ten plain showed whole that nothing fetches.
			for (let i = 0; i < 10; i++) {
				shapedRead(b, `src/capped${i}.ts`, { ...HELD, plainTokens: 2000 });
				call(b, "read", { path: `src/capped${i}.ts:20-30` }, "x".repeat(400));
				shapedRead(b, `src/whole${i}.ts`, HELD);
			}
			// Applied: one capped cut recovered (200 tokens), two uncapped, one of them recovered (100 tokens).
			shapedRead(b, "src/c.ts", { plainTokens: 2000 });
			call(b, "read", { path: "src/c.ts:20-30" }, "y".repeat(800));
			shapedRead(b, "src/d.ts");
			call(b, "read", { path: "src/d.ts:20-30" }, "z".repeat(400));
			shapedRead(b, "src/e.ts");
			await write(`binned${s}.jsonl`, b);
		}

		const stats = await dashboard();
		// 30 holdouts a side: the 3 capped cuts get 100 back anyway each, the 6 uncapped ones 0, so 900 − 300 is
		// excess. A pooled baseline (50 a cut over nine cuts) would call 450 excess.
		const excess = { value: 600, lo: 600, hi: 600 };
		expect(stats.adjusted.byTool.find(t => t.tool === "read")?.excessTokens).toEqual(excess);
		expect(stats.adjusted.excessTokens).toEqual(excess);
		// The step rows charge each cut its side's rate as well.
		expect(stats.steps.map(c => [c.tool, c.cuts, c.excessTokens])).toEqual([["read", 9, 600]]);
	});

	it("prices all of a tool's cuts at its pooled rate while a capped side with cuts has fewer holdouts than the trust threshold", async () => {
		const b = session();
		// Held out: 30 reads plain showed whole that nothing fetches, and one plain capped whose hidden lines come back
		// (310 tokens), the capped side's only holdout.
		for (let i = 0; i < 30; i++) shapedRead(b, `src/whole${i}.ts`, HELD);
		shapedRead(b, "src/a.ts", { ...HELD, plainTokens: 2000 });
		call(b, "read", { path: "src/a.ts:20-30" }, "x".repeat(1240));
		// Applied: one capped cut recovered (400 tokens), one uncapped (100 tokens).
		shapedRead(b, "src/c.ts", { plainTokens: 2000 });
		call(b, "read", { path: "src/c.ts:20-30" }, "y".repeat(1600));
		shapedRead(b, "src/d.ts");
		call(b, "read", { path: "src/d.ts:20-30" }, "z".repeat(400));
		await write("thin.jsonl", b);

		const stats = await dashboard();
		// Both cuts get the pooled 310 / 31 = 10 back anyway, not the uncapped side's own 0 beside a pooled capped rate
		// (which would call 490 excess). 500 − 20 is excess, in the step rows too.
		expect(stats.adjusted.byTool.find(t => t.tool === "read")?.excessTokens.value).toBe(480);
		expect(stats.steps.map(c => [c.tool, c.cuts, c.excessTokens])).toEqual([["read", 2, 480]]);
	});

	it("calls no excess when cuts come back like holdouts of the same capped share and one side is thin", async () => {
		// Three identical sessions: every resample sums to the same cells, so the interval is the estimate.
		for (let s = 0; s < 3; s++) {
			const b = session(T0 + s * DAY);
			// Held out: twelve reads plain showed whole that nothing fetches (36 in all, past the threshold), and four
			// plain capped whose hidden lines come back (100 tokens each; 12 in all, under it).
			for (let i = 0; i < 12; i++) shapedRead(b, `src/whole${i}.ts`, HELD);
			for (let i = 0; i < 4; i++) {
				shapedRead(b, `src/capped${i}.ts`, { ...HELD, plainTokens: 2000 });
				call(b, "read", { path: `src/capped${i}.ts:20-30` }, "x".repeat(400));
			}
			// Applied, a quarter capped like the holdouts: three uncapped cuts nothing fetches, one capped recovered
			// (100 tokens).
			for (let i = 0; i < 3; i++) shapedRead(b, `src/cut${i}.ts`);
			shapedRead(b, "src/c.ts", { plainTokens: 2000 });
			call(b, "read", { path: "src/c.ts:20-30" }, "y".repeat(400));
			await write(`share${s}.jsonl`, b);
		}

		const stats = await dashboard();
		// The pooled 1,200 / 48 = 25 a cut over twelve cuts is the 300 recovered. The uncapped side's own 0 beside the
		// pooled 25 for the three capped cuts would call 225 excess.
		const excess = { value: 0, lo: 0, hi: 0 };
		expect(stats.adjusted.byTool.find(t => t.tool === "read")?.excessTokens).toEqual(excess);
		expect(stats.adjusted.excessTokens).toEqual(excess);
	});

	it("charges the cuts no fetch-back of a result shaping left whole", async () => {
		const b = session();
		// Applied, no holdouts: the whole recovery is excess.
		shapedRead(b, "src/c.ts");
		call(b, "read", { path: "src/c.ts:20-30" }, "y".repeat(800));
		// A result pi truncated natively, which shaping did not cut, and its own dive in a request of its own, whose
		// tokens a later request carries.
		call(b, "bash", { command: "make" }, "built\n[cut: artifact://5]");
		call(b, "read", { path: "artifact://5" }, "z".repeat(4000));
		call(b, "grep", { pattern: "x" });
		await write("native.jsonl", b);

		const stats = await dashboard();
		expect(stats.clawback.events).toBe(2);
		// The dive is both carried and an extra turn, so each must be kept out of the cuts' cost.
		expect(stats.clawback.byKind.artifact).toMatchObject({ events: 1, turns: 1 });
		expect(stats.clawback.byKind.artifact.usd).toBeGreaterThan(0);
		const read = stats.economics.find(e => e.tool === "read");
		const { savedUsd, spotlightUsd } = stats.compounding;
		expect(stats.adjusted.netUsd.value).toBeCloseTo(
			savedUsd - (read?.recoveryUsd ?? 0) - (read?.turnUsd ?? 0) - spotlightUsd,
			12,
		);
	});

	it("charges the cuts the same fetch-back turns in the net, the economics and the time cost", async () => {
		const b = session();
		shapedRead(b, "src/c.ts");
		shapedRead(b, "src/d.ts");
		// A request whose two calls both recover a cut: one extra turn, split between the two cuts.
		const pure = b.request({
			cacheRead: 12_000,
			cost: 0.05,
			duration: 7000,
			calls: [
				{ name: "read", args: { path: "src/c.ts:20-30" } },
				{ name: "read", args: { path: "src/d.ts:20-30" } },
			],
		});
		for (const id of pure) b.result(id, { text: "y".repeat(400) });
		// A request that recovers a cut but also does other work: not the cuts' turn anywhere.
		const mixed = b.request({
			cacheRead: 12_000,
			cost: 0.08,
			duration: 9000,
			calls: [
				{ name: "read", args: { path: "src/c.ts:40-50" } },
				{ name: "grep", args: { pattern: "x" } },
			],
		});
		for (const id of mixed) b.result(id, { text: "z".repeat(400) });
		call(b, "grep", { pattern: "y" });
		await write("cut-turns.jsonl", b);

		const stats = await dashboard();
		const read = stats.economics.find(e => e.tool === "read");
		expect(read).toMatchObject({ cuts: 2, extraTurns: 1 });
		expect(read?.turnUsd).toBeCloseTo(0.05, 12);
		expect(stats.timeCost).toMatchObject({ fetchBackTurns: 1, fetchBackMs: 7000 });
		// No holdouts: the whole recovery, and only the pure turn, comes off the adjusted net.
		const { savedUsd, spotlightUsd } = stats.compounding;
		expect(stats.adjusted.netUsd.value).toBeCloseTo(savedUsd - (read?.recoveryUsd ?? 0) - 0.05 - spotlightUsd, 12);
	});
});

describe("Spotlight historical gated reads", () => {
	it("never counts a gated read as a cut and fetches it back as a group of its own", async () => {
		const b = session();
		// Gated (the model saw it whole): its would-be hidden lines are read again (100 tokens) in a request of its own.
		const gated = shapedRead(b, "src/g.ts", { gated: true });
		call(b, "read", { path: "src/g.ts:20-30" }, "x".repeat(400));
		// Cut: one fetched back (200 tokens recovered), one not.
		shapedRead(b, "src/c.ts");
		call(b, "read", { path: "src/c.ts:20-30" }, "y".repeat(800));
		shapedRead(b, "src/d.ts");
		// Held out: shown whole, nothing fetched.
		shapedRead(b, "src/h.ts", HELD);
		await write("gate.jsonl", b);

		const stats = await dashboard();
		expect(stats.holdouts).toBe(1);
		// Gated reads save nothing and show plain's page: not in the gross, steps, economics or the adjusted net.
		expect(stats.gross).toMatchObject({ results: 4, shaped: 2, savedTokens: 4000, outTokens: 2000 + 3000 + 3000 });
		expect(stats.steps.reduce((sum, cell) => sum + cell.cuts, 0)).toBe(2);
		expect(stats.economics.find(cell => cell.tool === "read")?.cuts).toBe(2);
		expect(stats.adjusted.byTool.find(t => t.tool === "read")).toMatchObject({
			cuts: 2,
			holdouts: 1,
			recoveredTokens: 200,
		});
		expect(stats.recent.map(row => row.toolCallId)).not.toContain(gated);
		const fetchBack = (group: string) => stats.fetchBack.find(c => c.tool === "read" && c.group === group);
		expect(fetchBack("gated")).toMatchObject({ results: 1, sessions: 1, rate: { value: 1 } });
		expect(fetchBack("applied")).toMatchObject({ results: 2, rate: { value: 0.5 } });
		expect(fetchBack("holdout")).toMatchObject({ results: 1, rate: { value: 0 } });
	});
});

describe("Spotlight step economics", () => {
	it("splits cuts by step combination and saved size, folding rare combinations into other", async () => {
		const b = session();
		const original = { url: spillUrl(0), lines: 100, kept: [[1, 5]] as [number, number][] };
		for (let i = 0; i < 10; i++) {
			shaped(
				b,
				"bash",
				{ command: `job${i} run` },
				{ inTokens: 1300, outTokens: 1000, steps: ["window"], original },
			);
		}
		call(b, "bash", { command: "job9 run | grep FAILED" }, "z".repeat(240));
		for (const [i, steps] of [["dump"], ["dump"], ["seen"]].entries()) {
			shaped(b, "bash", { command: `dump${i} list` }, { inTokens: 6000, outTokens: 500, steps, original });
		}
		await write("steps.jsonl", b);

		const stats = await dashboard();
		expect(stats.steps.map(c => [c.tool, c.steps, c.size, c.cuts, c.savedTokens, c.recoveredTokens])).toEqual([
			["bash", "window", "250–1k", 10, 3000, 60],
			["bash", "other", "≥4k", 3, 16_500, 0],
		]);
		// No held-out bash results: the whole recovery is excess.
		expect(stats.steps[0].keptShare).toBeCloseTo((3000 - 60) / 3000, 12);
		expect(stats.steps[0].fetchBackRate.value).toBeCloseTo(1 / 10, 12);
	});
});

describe("Spotlight needs backfill", () => {
	it("re-parses only experiment sessions to restore heat, plain sizes and needed lines", async () => {
		const b = session();
		shapedRead(b, "src/x.ts", { lines: 40, heat: `99${"0".repeat(38)}` });
		call(b, "read", { path: "src/x.ts:1-2" });
		await write("experiment.jsonl", b);
		const o = new SpotlightSessionBuilder(T0).header("/repo");
		o.user("hello");
		o.request({ cacheRead: 1000 });
		const other = await write("other.jsonl", o);
		await syncAllSessions({ workers: 1 });

		// A database ingested before needed lines existed.
		const db = await initDb();
		db.run("DELETE FROM spotlight_needs");
		db.run("UPDATE spotlight_results SET heat = NULL, kept = NULL");
		db.run("DELETE FROM meta WHERE key = 'spotlight_v4_needs'");
		closeDb();

		const reopened = await initDb();
		const cursors = reopened.query<{ session_file: string }, []>("SELECT session_file FROM file_offsets").all();
		// Only the experiment session lost its cursor.
		expect(cursors.map(row => row.session_file)).toEqual([other]);
		const stats = await dashboard();
		expect(stats.ranking.sources.reread).toBe(1);
		// The restored heat ranks the two needed lines first.
		expect(stats.ranking.cells.find(c => c.group === "applied")?.auc.value).toBe(1);
		expect(stats.ranking.position.find(p => p.label === "line 1")?.meanHeat).toBe(9);
	});
});

describe("Spotlight list reads' windows", () => {
	/** A shaped `a.py;b.py` read: `a.py` (10 lines) first, then `b.py` (`bLines` lines), each its own window. */
	function listRead(
		b: SpotlightSessionBuilder,
		opts: { kept: [number, number][]; bLines?: number; heat?: string; bWhole?: true },
	): string {
		const bLines = opts.bLines ?? 40;
		return shaped(
			b,
			"read",
			{ path: "a.py;b.py" },
			{
				inTokens: 3000,
				outTokens: 1000,
				costUsd: 0.001,
				original: {
					url: spillUrl(0),
					lines: 10 + bLines,
					kept: opts.kept,
					...(opts.heat ? { heat: opts.heat } : {}),
					windows: [
						{ at: 0, lines: 10, start: 1, path: "a.py" },
						{ at: 10, lines: bLines, start: 1, path: "b.py", ...(opts.bWhole ? { wholeFile: opts.bWhole } : {}) },
					],
				},
			},
		);
	}

	async function need(id: string): Promise<{ open: number; reread: string; edit: string } | null> {
		const db = await initDb();
		return db
			.query<{ open: number; reread: string; edit: string }, [string]>(
				"SELECT open, reread, edit FROM spotlight_needs WHERE tool_call_id = ?",
			)
			.get(id);
	}

	it("ranks a list's cut window as that read alone, and needs nothing of a window shown unchanged", async () => {
		const b = session();
		// `a.py` shown whole (unscored); `b.py` cut to its two hottest lines, as `src/good.ts` alone above.
		listRead(b, {
			kept: [
				[1, 10],
				[11, 12],
			],
			heat: `${"-".repeat(10)}99${"0".repeat(38)}`,
		});
		call(b, "read", { path: "b.py:1-2" });
		call(b, "read", { path: "a.py:1-6" });
		await write("list-rank.jsonl", b);

		const cell = (await dashboard()).ranking.cells.find(c => c.group === "applied");
		expect(cell).toMatchObject({ results: 1, neededLines: 2, auc: { value: 1 } });
		expect(cell?.topLift.value).toBeCloseTo(10, 12);
		expect(cell?.keptLift.value).toBeCloseTo(20, 12);
	});

	it("fetches back a list's whole-file part on a tail read of its file", async () => {
		const b = session();
		listRead(b, {
			kept: [
				[1, 10],
				[11, 20],
			],
			bWhole: true,
		});
		call(b, "read", { path: "b.py:-5" });
		await write("list-tail.jsonl", b);

		const stats = await dashboard();
		expect(stats.fetchBack.find(c => c.tool === "read" && c.group === "applied")).toMatchObject({
			results: 1,
			rate: { value: 1 },
		});
	});

	it("locates an edit's Find in its own window and records it past the windows before", async () => {
		// Both windows hold the same ten lines: only `b.py`'s own window places the Find once.
		await Bun.write(sessionPath(`list-edit/local/${spillFileName(0)}`), [...TEN_LINES, ...TEN_LINES].join("\n"));
		const b = session();
		const list = listRead(b, {
			kept: [
				[1, 2],
				[11, 12],
			],
			bLines: 10,
		});
		edit(b, "b.py", ["line 7", "line 8"]);
		await write("list-edit.jsonl", b);
		await dashboard();

		expect(JSON.parse((await need(list))?.edit ?? "null")).toEqual([[17, 18]]);
	});

	it("keeps a list's needs open until its last window stops collecting", async () => {
		const file = sessionPath("list-open.jsonl");
		const b = session();
		const list = listRead(b, {
			kept: [
				[1, 2],
				[11, 12],
			],
		});
		call(b, "read", { path: "a.py" });
		const written = b.text();
		await Bun.write(file, written);
		await syncAllSessions({ workers: 1 });
		expect((await need(list))?.open).toBe(1);

		call(b, "read", { path: "b.py" });
		await appendSince(file, b, written);
		await syncAllSessions({ workers: 1 });
		expect((await need(list))?.open).toBe(0);
	});

	it("reads an open read persisted before windows as one at the original's start", async () => {
		const file = sessionPath("list-state.jsonl");
		const b = session();
		const read = shapedRead(b, "src/x.ts", { lines: 10, kept: [[1, 2]] });
		const written = b.text();
		await Bun.write(file, written);
		await syncAllSessions({ workers: 1 });
		// The cursor as a stats build before windows wrote it: its open reads carry no `at`.
		const db = await initDb();
		const row = db
			.query<{ parser_state: string }, [string]>("SELECT parser_state FROM file_offsets WHERE session_file = ?")
			.get(file);
		const state = JSON.parse(row?.parser_state ?? "null", (key, value) => (key === "at" ? undefined : value));
		db.query("UPDATE file_offsets SET parser_state = ? WHERE session_file = ?").run(JSON.stringify(state), file);

		call(b, "read", { path: "src/x.ts:3-4" });
		await appendSince(file, b, written);
		await syncAllSessions({ workers: 1 });

		expect(JSON.parse((await need(read))?.reread ?? "null")).toEqual([[3, 4]]);
	});
});

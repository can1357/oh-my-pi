import { describe, expect, it } from "bun:test";
import {
	countTokens,
	MIN_SAVED_TOKENS,
	newShapeState,
	shapeResult,
} from "@oh-my-pi/pi-coding-agent/spotlight/shape/index";
import type {
	CallContext,
	Scorer,
	ShapedLines,
	ShapedTool,
	ShapeInput,
	ShapeOutcome,
	ShapeSink,
} from "@oh-my-pi/pi-coding-agent/spotlight/types";
import type { ShapeState } from "@oh-my-pi/pi-coding-agent/spotlight/shape/state";
import { rankPartAt, reasonShows } from "@oh-my-pi/pi-coding-agent/tools/details/spotlight";
import { TempDir } from "@oh-my-pi/pi-utils";

function context(over: Partial<CallContext> = {}): CallContext {
	return { task: "Fix the service.", said: "", intent: "", commands: [], source: "", ...over };
}

/** Scores each item with `rank(item)`; `null` makes every call fail. */
function scorer(rank: ((item: string) => number) | null): Scorer & { calls: number } {
	return {
		calls: 0,
		async score(items) {
			this.calls++;
			return rank ? items.map(rank) : null;
		},
	};
}

function sink(): ShapeSink & { saved: Map<string, string> } {
	const saved = new Map<string, string>();
	return {
		saved,
		async save(text: string, _label: ShapedTool) {
			const url = `local://${saved.size + 1}.log`;
			saved.set(url, text);
			return url;
		},
	};
}

function bash(command: string, text: string): ShapeInput {
	return { tool: "bash", command, text, cwd: "/nonexistent" };
}

/** A read of `lines` from file line `firstLine` on, as the read tool prints it (`N|line`), optionally under a `[path#hash]` header. */
function readOf(
	path: string,
	lines: string[],
	{ firstLine = 1, header = false, selected = false } = {},
): ShapeInput & { shown: string[] } {
	const shown = lines.map((l, i) => `${firstLine + i}|${l}`);
	const text = header ? `[${path}#ab12]\n${shown.join("\n")}` : shown.join("\n");
	return { tool: "read", text, read: { path, lines, shown, firstLine, selected }, cwd: "/nonexistent", shown };
}

/** Shapes `input` (in a fresh session unless `state`/`store` are given); `rank` is a scorer, a constant, a function, or `null` to fail. */
function shape(
	input: ShapeInput,
	{
		ctx,
		rank = null,
		state = newShapeState(),
		store = sink(),
	}: {
		ctx?: Partial<CallContext>;
		rank?: Scorer | number | ((item: string) => number) | null;
		state?: ShapeState;
		store?: ShapeSink;
	} = {},
): Promise<ShapeOutcome> {
	const ranker = typeof rank === "object" && rank ? rank : scorer(typeof rank === "number" ? () => rank : rank);
	return shapeResult(input, context(ctx), ranker, state, store);
}

/** `n` functions `export function handleRequestNumberK(…)` of six body lines each. */
function requestHandlers(n: number): string[] {
	const lines: string[] = [];
	for (let k = 0; k < n; k++) {
		lines.push(`export function handleRequestNumber${k}(request: Request, response: Response): void {`);
		for (let j = 0; j < 6; j++) lines.push(`  const field${j} = request.body.items[${j}].value * ${k};`);
		lines.push("}", "");
	}
	return lines;
}

/** `n` handlers of 20 body lines named after five retry helpers, so `computeRetryDelay2` is function 2. */
function retryHandlers(n: number, comment: (j: number, k: number) => string): string[] {
	const names = ["alphaHandler", "betaHandler", "computeRetryDelay", "deltaHandler", "epsilonHandler"];
	const lines: string[] = [];
	for (let k = 0; k < n; k++) {
		lines.push(`function ${names[k % 5]}${k}(a) {`);
		for (let j = 0; j < 19; j++) lines.push(`  const v${j} = a * ${j} + ${k}; // ${comment(j, k)}`);
		lines.push("  return a;", "}", "");
	}
	return lines;
}

const NEEDLE = "ERROR worker 7: NEEDLE connection reset by peer";
const WORKER_INTENT = { intent: "why did worker 7 drop the connection" };
const needleRank = (item: string) => (item.includes("NEEDLE") ? 1 : 0.01);
/** 200 lines of a worker log whose line 121 is the error; `at` overrides other lines. */
function workerLog(at: Record<number, string> = {}): string[] {
	const verbs = ["served in", "queued for", "parsed in", "routed in", "cached for"];
	return Array.from(
		{ length: 200 },
		(_, i) => at[i] ?? (i === 120 ? NEEDLE : `INFO request ${i} ${verbs[i % 5]} ${i % 17} ms by node-${i % 5}`),
	);
}

const rows = (n: number) =>
	Array.from({ length: n }, (_, i) => `row ${String(i).padStart(4, "0")} value=${"x".repeat(40)}`);

/** A session that already saw `first` as a dry run's output. */
async function sawDryRun(first: string[]): Promise<ShapeState> {
	const state = newShapeState();
	await shape(bash("bin/migrate --dry-run", first.join("\n")), { rank: 0.5, state });
	return state;
}

/** `n` lines of a migration run's output. */
function migrations(n: number): string[] {
	return Array.from({ length: n }, (_, i) => `migration ${i}: added column ledger_${i}_amount`);
}

/**
 * A valve cut's gaps and the saved copy they number lines of: bare `… [A-B]` under the footer, or a compacted view's
 * `… [N lines: read URL:A-B]`, which names the copy itself.
 */
function cutGaps(text: string): { url: string; gaps: { from: number; to: number }[] } {
	const addressed = [...text.matchAll(/^\s*… \[\d+ lines: read (\S+):(\d+)-(\d+)\]$/gm)];
	const url = /^\[cut: (\S+)\]$/m.exec(text)?.[1] ?? addressed[0]?.[1];
	if (!url) throw new Error("a cut names where its hidden lines are");
	const bare = [...text.matchAll(/^\s*… \[(\d+)-(\d+)\](?: \(\d+ commits?: [^)]*\))?$/gm)].map(m => ({
		from: Number(m[1]),
		to: Number(m[2]),
	}));
	return { url, gaps: [...bare, ...addressed.map(m => ({ from: Number(m[2]), to: Number(m[3]) }))] };
}

/** Runs `[first, last]` (1-based) of the lines a trace says the shaped text hides. */
function hiddenRuns(kept: readonly boolean[]): [number, number][] {
	const runs: [number, number][] = [];
	for (let i = 0; i < kept.length; i++) {
		if (kept[i]) continue;
		let j = i;
		while (j + 1 < kept.length && !kept[j + 1]) j++;
		runs.push([i + 1, j + 1]);
		i = j;
	}
	return runs;
}

/**
 * A changed result's line trace, checked against the lines it was shaped from as printed: every reason agrees with
 * what the text shows, every line the map names is that line verbatim, every marker stands for hidden lines only,
 * within one hidden run, and no two markers for the same line.
 */
function traceOf(out: ShapeOutcome, printed: readonly string[]): ShapedLines & { pairs: [number, number][] } {
	const trace = out.lines;
	if (!trace) throw new Error("a changed result traces its lines");
	const shaped = out.text.split("\n");
	expect(trace.kept).toHaveLength(printed.length);
	expect(trace.why).toHaveLength(printed.length);
	expect(trace.map).toHaveLength(shaped.length);
	trace.why.forEach((reason, i) => {
		if (reason !== "-") expect(reasonShows(reason)).toBe(trace.kept[i]);
	});
	const runs = hiddenRuns(trace.kept);
	const pairs: [number, number][] = [];
	trace.map.forEach((entry, k) => {
		if (typeof entry === "number") expect(shaped[k]).toBe(printed[entry - 1]);
		else if (entry) {
			const run = runs.find(([from, to]) => from <= entry[0] && entry[1] <= to);
			expect(run).toBeDefined();
			if (pairs.length) expect(entry[0]).toBeGreaterThan((pairs.at(-1) as [number, number])[1]);
			pairs.push(entry);
		}
	});
	return { ...trace, pairs };
}

/** The two audit stages are too large to open whole, and the surviving outline itself needs a window. */
function auditStages() {
	const lines: string[] = [];
	const peaks: { line: number; head: number }[] = [];
	for (let k = 0; k < 120; k++) {
		const head = lines.length;
		lines.push(`export function auditStage${k}(`, "  config: Config,", "  report: Report,", "): void {");
		const large = k === 21 || k === 31;
		for (let j = 0; j < (large ? 480 : 8); j++) {
			if (large && j === 231) {
				peaks.push({ line: lines.length, head });
				lines.push(`  report.reject("${k === 21 ? "changed digest" : "stale signature"}");`);
			} else lines.push(`  report.record(config.stages[${k}].checks[${j}]);`);
		}
		lines.push("}", "");
	}
	return { lines, peaks };
}

function auditScore(item: string): number {
	return item.includes("changed digest") ? 1 : item.includes("stale signature") ? 0.98 : 0.01;
}

describe("spotlight shaping", () => {
	it("outlines a long source read: a body the conversation names stays open, the rest fold to exact file lines", async () => {
		// Ten top-level functions of 20 body lines each, read from file line 41 on: over 12k characters.
		const lines = retryHandlers(10, (j, k) => `backoff step ${j} of handler ${k}, jittered`);
		const input = readOf("src/retry.ts", lines, { firstLine: 41, header: true, selected: true });
		const out = await shape(input, { ctx: { said: "The bug is in computeRetryDelay2, which ignores Retry-After." } });
		expect(out.steps).toEqual(["outline"]);
		expect(out.stats.fallbacks).toBe(1);
		const text = out.text.split("\n");
		// The named function (k = 2, file lines 87-109) is shown whole, prefixes kept.
		expect(text).toContain("87|function computeRetryDelay2(a) {");
		expect(text).toContain("106|  const v18 = a * 18 + 2; // backoff step 18 of handler 2, jittered");
		// Every other body folds to its exact file lines: function k's body is lines 42 + 23k … 61 + 23k.
		for (const k of [0, 1, 3, 9]) expect(text).toContain(`  … [lines ${42 + 23 * k}-${61 + 23 * k}]`);
		expect(text[0]).toBe("[src/retry.ts#ab12]");
	});

	it("keeps the body of a method the intent names, behind a multi-line signature, through an outline's cut", async () => {
		// 120 methods whose signatures span lines: the body block's own header is `): void {`, which names nothing.
		const lines = ["export class Router {"];
		for (let k = 0; k < 120; k++) {
			lines.push(`\thandleRequestNumber${k}(`, "\t\trequest: Request,", "\t\tresponse: Response,", "\t): void {");
			for (let j = 0; j < 6; j++) lines.push(`\t\tconst field${j} = request.body.items[${j}].value * ${k};`);
			lines.push("\t}", "");
		}
		lines.push("}");
		const out = await shape(readOf("src/router.ts", lines, { header: true }), {
			ctx: { intent: "how handleRequestNumber42 builds its fields" },
			rank: 0.2,
		});
		expect(out.steps).toEqual(["outline", "window"]);
		for (let j = 0; j < 6; j++) expect(out.text).toContain(`const field${j} = request.body.items[${j}].value * 42;`);
	});

	it("cuts a long outlined read in file line numbers only, recovering from the file", async () => {
		// 100 functions of 6 body lines: the outline stays over 12k characters, so the valve cuts it.
		const lines = requestHandlers(100);
		const { shown, ...input } = readOf("src/big.ts", lines);
		const store = sink();
		const out = await shape(input, { rank: item => (item.includes("Number42(") ? 1 : 0.2), store });
		expect(out.steps).toEqual(["outline", "window"]);
		expect(store.saved.size).toBe(0);
		const target = lines.findIndex(line => line.includes("Number42("));
		expect(out.text).toContain(shown.slice(target, target + 2).join("\n"));
		// Shown lines, folds and cuts together cover the file's lines 1…n exactly once, in order, with no copy to name.
		let next = 1;
		let cuts = 0;
		for (const l of out.text.split("\n")) {
			const line = /^(\d+)\|/.exec(l)?.[1];
			const range = line
				? [line, line]
				: (/^\s*… \[lines (\d+)-(\d+)\]$/.exec(l) ?? /^\s*… \[(\d+)-(\d+)\]$/.exec(l))?.slice(1);
			if (!range) throw new Error(`a line that numbers no file line: ${l}`);
			if (/^\s*… \[\d/.test(l)) cuts++;
			expect(Number(range[0])).toBe(next);
			next = Number(range[1]) + 1;
		}
		expect(next).toBe(lines.length + 1);
		expect(cuts).toBeGreaterThan(0);
	});

	it("reports each file line of a cut outline with its Spotlight score and whether the agent was shown it", async () => {
		// The outline scores the file's own lines; the window reuses those scores on its prefixed view.
		const lines = requestHandlers(100);
		const first = 301;
		const out = await shape(readOf("src/big.ts", lines, { firstLine: first, header: true }), {
			rank: item => (item.includes("Number42(") ? 1 : 0.2),
		});
		expect(out.steps).toEqual(["outline", "window"]);
		expect(out.stats.spotlightCalls).toBe(1);
		const report = out.lines;
		if (!report) throw new Error("a changed read reports its lines");
		expect(report.scores).toHaveLength(lines.length);
		const printed = new Set(out.text.split("\n").map(l => Number(/^(\d+)\|/.exec(l)?.[1])));
		lines.forEach((line, i) => {
			expect(report.kept[i]).toBe(printed.has(first + i));
			if (line.trim()) expect(report.scores[i]).toBe(line.includes("Number42(") ? 1 : 0.2);
		});
		expect(report.kept.filter(Boolean).length).toBeGreaterThan(0);
		expect(report.kept.filter(k => !k).length).toBeGreaterThan(lines.length / 2);
	});

	it("cuts a long result to the top-ranked lines and traces why each shows, how the valve ranked them, and what each shaped line stands for", async () => {
		const lines = workerLog();
		const store = sink();
		const out = await shape(bash("cat logs/worker.log", lines.join("\n")), {
			ctx: WORKER_INTENT,
			rank: needleRank,
			store,
		});
		expect(out.steps).toEqual(["window"]);
		expect(out.text.length).toBeLessThan(3_600);
		expect(out.text).toContain(NEEDLE);
		// Each gap points at its lines in the saved copy, none of which the text shows.
		const { url, gaps } = cutGaps(out.text);
		expect(gaps.length).toBeGreaterThan(0);
		const saved = store.saved.get(url)?.split("\n") ?? [];
		for (const gap of gaps) {
			const hidden = saved.slice(gap.from - 1, gap.to);
			expect(hidden).toEqual(lines.slice(gap.from - 1, gap.to));
			for (const l of hidden) expect(out.text.split("\n")).not.toContain(l);
		}

		const trace = traceOf(out, lines);
		const why = trace.why.join("");
		// The first three and last four lines are the frame; the error won on its score and brought its neighbours.
		expect(why.slice(0, 3)).toBe("sss");
		expect(why.slice(-4)).toBe("ssss");
		expect(why.slice(119, 122)).toBe("cac");
		expect(why).not.toContain("-");
		trace.kept.forEach((kept, i) => {
			if (!kept) expect(why[i]).toBe("b");
		});
		expect(why).toContain("b");
		// Every hidden run is one marker's, and every marker one run's.
		expect(trace.pairs).toEqual(hiddenRuns(trace.kept));
		const rank = trace.rank;
		if (!rank?.last) throw new Error("a cut traces its ranking and its last pick");
		expect(rank.parts).toHaveLength(1);
		const chosen = [...why].flatMap((r, i) => (r === "a" ? [rankPartAt(rank.values[0], i, rank.max)] : []));
		expect(rank.cutoff).toBeCloseTo(Math.min(...chosen), 2);
		expect(rank.budget).toBe(3_000);
		expect(rank.used).toBeLessThanOrEqual(rank.budget ?? 0);
		expect(why[rank.last.line - 1]).toBe("a");
		expect(rank.last.chars).toBeGreaterThan(lines[rank.last.line - 1].length);
	});

	it("keeps an expensive answer and its context without dropping the requested identifier", async () => {
		const lines = Array.from({ length: 160 }, (_, i) =>
			i % 2
				? "---"
				: `Observation ${i}: ${["training", "grading", "evaluation", "validation"][(i / 2) % 4]} records ${"each completed episode. ".repeat(12)}`,
		);
		for (const i of [22, 38, 54, 102, 126]) lines[i] = `Usage note: ${lines[i]}`;
		lines[10] = "Results for bench:core";
		lines[77] = "Each rollout starts from the same snapshot.";
		lines[78] = `Across all runs the mean was 9.8M tokens per task. ${"The count includes every episode. ".repeat(6)}`;
		lines[79] = "These are cumulative tokens, not peak context length.";
		const out = await shape(
			{ tool: "read", path: "https://example.com/report", text: lines.join("\n") },
			{
				ctx: { intent: "token usage for bench:core" },
				rank: item => (item === lines[78] ? 1 : item === "---" ? 0.8 : 0.1),
			},
		);
		expect(out.text).toContain(lines.slice(77, 80).join("\n"));
		expect(out.text).toContain(lines[10]);
		expect(out.outTokens).toBeLessThan(out.inTokens / 4);
	});

	it("fits a short high-ranked fact with its qualifier in the ordinary window", async () => {
		const stages = ["sync", "fetch", "parse", "write"];
		const lines = Array.from({ length: 280 }, (_, i) =>
			i % 2 ? "..." : `${stages[(i / 2) % stages.length]} job ${i}: completed batch on worker ${i % 13}`,
		);
		lines[44] = "Policy reference: deploy:config";
		lines[118] = "Source: nightly release audit (before rollout).";
		lines[119] = "Rollback threshold: 2 failed checks in the same region.";
		lines[120] = "Scope: production only; staging retries do not count.";
		const out = await shape(
			{ tool: "read", path: "https://example.com/job-log", text: lines.join("\n") },
			{
				ctx: { intent: "identify deploy:config and service health limits" },
				rank: item => (item === lines[119] ? 1 : item === "..." ? 0.8 : 0.15),
			},
		);
		expect(out.text).toContain(lines.slice(118, 121).join("\n"));
		expect(out.text).toContain(lines[44]);
		expect(out.text.length).toBeLessThan(3_000);
	});

	it("traces a hidden line that equals a shown one as hidden, under the marker that names its run", async () => {
		// Line 61 is the same text as line 120, the error's neighbour, which the cut shows right after its first gap.
		// It is longer than the other lines, so the cut's last single-line picks don't show it.
		const warn = "WARN backoff: retrying the upstream request after 250 ms with jitter enabled";
		const lines = workerLog({ 60: warn, 119: warn });
		const out = await shape(bash("cat logs/worker.log", lines.join("\n")), { ctx: WORKER_INTENT, rank: needleRank });
		expect(out.steps).toEqual(["window"]);
		const shaped = out.text.split("\n");
		// The warning is shown once, right after the marker that hides its twin.
		expect(shaped.filter(l => l === warn)).toHaveLength(1);
		const after = shaped.indexOf(warn);
		expect(shaped[after - 1]).toMatch(/^… \[\d+-119\]$/);
		const trace = traceOf(out, lines);
		// The marker names its run up to line 119: all of it hidden, line 61 too; the line after it is line 120.
		const pair = trace.map[after - 1];
		if (!Array.isArray(pair)) throw new Error("the marker stands for its run");
		expect(pair[0]).toBeLessThanOrEqual(61);
		expect(pair[1]).toBe(119);
		expect(trace.map.slice(after, after + 2)).toEqual([120, 121]);
		expect([trace.kept[60], trace.why[60], trace.kept[119], trace.why[119]]).toEqual([false, "b", true, "c"]);
		expect(trace.kept.slice(pair[0] - 1, pair[1]).every(k => !k)).toBe(true);
		expect(trace.why).not.toContain("-");
		expect(trace.pairs).toEqual(hiddenRuns(trace.kept));
	});

	it("shows a source read of at most ~3k characters whole and outlines a longer one", async () => {
		// Functions of 20 body lines each: two stay under 3k characters, twelve reach about 7k.
		const source = (count: number) => {
			const lines: string[] = [];
			for (let k = 0; k < count; k++) {
				lines.push(`function handler${k}(a) {`);
				for (let j = 0; j < 19; j++) lines.push(`  const v${j} = a * ${j} + ${k};`);
				lines.push("  return a;", "}", "");
			}
			return readOf("src/handlers.ts", lines);
		};
		const rank = scorer(() => 0.3);
		const short = source(2);
		expect(short.text.length).toBeLessThan(3_000);
		const whole = await shape(short, { rank });
		expect(whole.text).toBe(short.text);
		expect(whole.steps).toEqual(["none"]);
		// Nothing was ranked: a read shown whole costs no Spotlight request.
		expect(rank.calls).toBe(0);

		const long = source(12);
		expect(long.text.length).toBeGreaterThan(3_000);
		expect(long.text.length).toBeLessThan(12_000);
		const outlined = await shape(long, { rank });
		expect(outlined.steps).toEqual(["outline"]);
		expect(outlined.text.length).toBeLessThan(long.text.length / 2);
	});

	it("retains evidence from separate oversized bodies with their real signatures across both cuts", async () => {
		const { lines, peaks } = auditStages();
		const { shown, ...input } = readOf("src/audit.ts", lines, { firstLine: 401 });
		const out = await shape(input, { rank: auditScore });
		expect(out.steps).toEqual(["outline", "window"]);
		const trace = traceOf(out, shown);
		for (const { line, head } of peaks) {
			expect(out.text).toContain(shown.slice(head, head + 4).join("\n"));
			expect(out.text).toContain(shown.slice(line - 1, line + 2).join("\n"));
			expect(trace.kept[line - 70]).toBe(false);
		}
		// Billing counts source rows once, not a second inference over the rendered signatures and fold markers.
		expect(out.stats.spotlightItems).toBe(lines.filter(l => l.trim()).length);
	});

	it("keeps source passages with the right signatures after command output shifts their rows", async () => {
		await using temp = await TempDir.create("spotlight-outline");
		const { lines, peaks } = auditStages();
		const code = lines.join("\n");
		await Bun.write(temp.join("audit.ts"), code);
		const guide = [
			"# Archive",
			...Array.from({ length: 80 }, (_, i) => `Archived event ${i}`),
			"# Digest",
			"changed digest",
			"Review required",
			"Mark the run",
			"Record the result",
		].join("\n");
		await Bun.write(temp.join("guide.md"), guide);
		const text = `audit started\n${guide}\n${code}\nEXIT: audit failed`;
		const out = await shape(
			{ ...bash("echo start; cat guide.md; cat audit.ts; echo done", text), cwd: temp.path() },
			{ rank: auditScore },
		);
		expect(out.steps).toEqual(["outline", "docs", "window"]);
		for (const { line, head } of peaks) {
			expect(out.text).toContain(lines.slice(head, head + 4).join("\n"));
			expect(out.text).toContain(lines.slice(line - 1, line + 2).join("\n"));
		}
		expect(out.text).toContain("EXIT: audit failed");
	});

	it("traces an outline: signatures stay, a named body opens, a hot body opens on rank, the rest fold", async () => {
		// Twelve functions of 20 body lines each, read from file line 41 on: function k's body is window lines
		// 2 + 23k … 21 + 23k. The keep budget (15% of 276 lines) fits the named body and one ranked body.
		const lines = retryHandlers(12, j => `backoff step ${j}, jittered`);
		const { shown, ...input } = readOf("src/retry.ts", lines, { firstLine: 41, header: true, selected: true });
		const out = await shape(input, {
			ctx: { said: "The bug is in computeRetryDelay2, which ignores Retry-After." },
			rank: item => (item.includes("epsilonHandler4") ? 1 : 0.1),
		});
		expect(out.steps).toEqual(["outline"]);
		const trace = traceOf(out, shown);
		const body = (k: number) => trace.why.slice(1 + 23 * k, 21 + 23 * k).join("");
		expect(trace.why[23 * 2]).toBe("s");
		expect(body(2)).toBe("n".repeat(20));
		expect(body(4)).toBe("a".repeat(20));
		for (const k of [0, 1, 3, 5, 11]) {
			expect(body(k)).toBe("f".repeat(20));
			expect(trace.map).toContainEqual([2 + 23 * k, 21 + 23 * k]);
		}
		expect(trace.why[21]).toBe("s");
		expect(trace.why).not.toContain("-");
		// The header stands for no line of the window.
		expect(trace.map[0]).toBeNull();
		expect(trace.pairs).toEqual(hiddenRuns(trace.kept));

		const rank = trace.rank;
		if (!rank) throw new Error("an outline that opens bodies on rank traces its ranking");
		expect(rank.parts).toHaveLength(1);
		expect(rank.cutoff).toBe(1);
		expect(rankPartAt(rank.values[0], 23 * 4 + 5, rank.max)).toBeCloseTo(1, 2);
		expect(rankPartAt(rank.values[0], 5, rank.max)).toBeCloseTo(0.1, 2);
		expect(rank.last?.line).toBe(23 * 4 + 2);
	});

	it("shows the run around the hottest line of a best body too long for the keep budget, folding the rest", async () => {
		// A class body of eight flat declaration paragraphs (window lines 13-91, 1-based) is the window's best block
		// but outgrows the keep budget (15% of 238 lines); paragraph 2 (lines 33-41) holds the hottest line.
		const lines = Array.from({ length: 10 }, (_, i) => `// header ${i}`);
		lines.push("class Engine {", "public:");
		for (let p = 0; p < 8; p++) {
			for (let j = 0; j < 8; j++)
				lines.push(`\t/// member ${p} doc ${j}: what the engine guarantees to its callers here`);
			lines.push(`\tvirtual void member${p}() = 0;`, "");
		}
		lines.push("};", "");
		for (let k = 0; k < 12; k++) {
			lines.push(`void cold${k}() {`);
			for (let j = 0; j < 9; j++)
				lines.push(`  int v${j} = ${k}; // scratch value ${j} of the cold path, never read back`);
			lines.push("}", "");
		}
		const { shown, ...input } = readOf("src/engine.h", lines, { header: true });
		const out = await shape(input, { rank: item => (item.includes("member 2 doc 4") ? 1 : 0.1) });
		expect(out.steps).toEqual(["outline"]);
		const trace = traceOf(out, shown);
		expect(trace.why.slice(32, 41).join("")).toBe("a".repeat(9));
		expect(trace.map).toContainEqual([13, 32]);
		expect(trace.map).toContainEqual([42, 91]);
		expect(trace.rank?.last?.line).toBe(33);
	});

	it("falls back to head + tail when Spotlight does not answer, and still cuts to the budget", async () => {
		const lines = rows(650);
		const out = await shape(bash("ls -la /data/rows", lines.join("\n")));
		expect(out.steps).toContain("window");
		expect(out.stats).toMatchObject({
			spotlightCalls: 1,
			spotlightItems: lines.length,
			spotlightFailures: 1,
			fallbacks: 1,
		});
		const shown = out.text.split("\n");
		// One contiguous middle run hidden; the head and the tail stay.
		const gaps = shown.filter(l => /^… \[\d+-\d+\]$/.test(l));
		expect(gaps).toHaveLength(1);
		const [, a, b] = /^… \[(\d+)-(\d+)\]$/.exec(gaps[0]) ?? [];
		expect(shown).toContain(lines[0]);
		expect(shown).toContain(lines.at(-1) ?? "");
		expect(shown).toContain(lines[Number(a) - 2]);
		expect(shown).toContain(lines[Number(b)]);
		expect(out.text.length).toBeLessThan(3_600);
	});

	it("leaves the session's shaping state as it was when a cut's saved copy cannot be written", async () => {
		const state = newShapeState();
		const lines = rows(150);
		const input = bash("./dump.sh", lines.join("\n"));
		const failing: ShapeSink = {
			async save() {
				throw new Error("session released");
			},
		};
		await expect(shape(input, { state, store: failing })).rejects.toThrow("session released");

		// Had the failed cut recorded what it hid, the same output would now read as a re-ask and come back whole.
		const out = await shape(input, { state });

		expect(out.steps).toContain("window");
		expect(out.stats.reasks).toBeUndefined();
	});

	it("drops a reshape that saves fewer than MIN_SAVED_TOKENS: a short run of lines seen before stays whole", async () => {
		const state = newShapeState();
		const first = migrations(5);
		await shape(bash("bin/migrate --dry-run", first.join("\n")), { state });
		const input = bash("bin/migrate", ["Applying migrations to staging", ...first, "Done: 5 applied"].join("\n"));
		const collapsed = ["Applying migrations to staging", "↺ :2-6", "Done: 5 applied", "[cut: local://1.log]"].join(
			"\n",
		);
		// The collapse would save tokens, just not enough.
		expect(countTokens(collapsed)).toBeLessThan(countTokens(input.text));
		expect(countTokens(input.text) - countTokens(collapsed)).toBeLessThan(MIN_SAVED_TOKENS);

		const store = sink();
		const out = await shape(input, { state, store });

		expect(out.text).toBe(input.text);
		expect(out.steps).toEqual(["none"]);
		expect(out.stats.reverted).toBe(1);
		expect(out.outTokens).toBe(out.inTokens);
		expect(out.lines).toBeUndefined();
		// Nothing names a saved copy in the text the agent gets, so none is written.
		expect(store.saved.size).toBe(0);
	});

	it("shapes a read with no file window (a fetched page) as text, but leaves page-backs and skills whole", async () => {
		const page = [
			"URL: https://example.com/changelog",
			"Content-Type: text/html",
			"",
			...Array.from(
				{ length: 150 },
				(_, i) => `- Fixed release ${i}: session restore dropped the provider token ${i * 7}`,
			),
		].join("\n");
		const read = (path: string): ShapeInput => ({ tool: "read", path, text: page, cwd: "/nonexistent" });
		const store = sink();
		const out = await shape(read("https://example.com/changelog"), { rank: 0.3, store });
		expect(out.steps).toContain("window");
		expect(out.text.length).toBeLessThan(page.length / 2);
		expect([...store.saved.values()]).toContain(page);

		for (const [path, stat] of [
			["local://3.log", "pageBacks"],
			["skill://deploy", "wholeReads"],
		] as const) {
			const kept = await shape(read(path), { rank: 0.3 });
			expect(kept.text).toBe(page);
			expect(kept.stats[stat]).toBe(1);
		}
	});

	it("collapses a run of lines the agent has already seen into one marker", async () => {
		const first = migrations(14);
		const state = await sawDryRun(first);
		const again = ["Applying migrations to staging", ...first, "Done: 14 applied, 0 failed"];
		const store = sink();
		const out = await shape(bash("bin/migrate", again.join("\n")), { rank: 0.5, state, store });
		expect(out.steps).toEqual(["seen"]);
		expect(out.text).toBe(
			["Applying migrations to staging", "↺ :2-15", "Done: 14 applied, 0 failed", "[cut: local://1.log]"].join("\n"),
		);
		// The fourteen lines are hidden as seen before, under the marker; nothing decided on the two around them.
		const trace = traceOf(out, again);
		expect(trace.why.join("")).toBe(`-${"r".repeat(14)}-`);
		expect(trace.map).toEqual([1, [2, 15], 16, null]);
		expect(store.saved.get("local://1.log")).toBe(again.join("\n"));
		expect(trace.rank).toBeUndefined();
	});

	it.each(["bash", "board"])("merges adjacent seen runs across syntax but not changed text in %s", async tool => {
		const first = migrations(36);
		const state = await sawDryRun([...first.slice(0, 28), "took 41ms", ...first.slice(28)]);
		// Dropping migration 6 breaks a witnessed pair; `},` and `if (root) {` are new, isolated syntax.
		const again = [
			"Applying migrations to staging",
			...first.slice(0, 6),
			...first.slice(7, 14),
			"},",
			...first.slice(14, 21),
			"if (root) {",
			...first.slice(21, 28),
			"took 52ms",
			...first.slice(28),
			"Done: 35 applied, 0 failed",
		];
		const out = await shape({ tool, command: "bin/migrate", text: again.join("\n") }, { state });

		expect(out.text.split("\n")).toEqual([
			again[0],
			"↺ :2-30",
			"took 52ms",
			"↺ :32-39",
			again[39],
			"[cut: local://1.log]",
		]);
		expect(traceOf(out, again).map).toEqual([1, [2, 30], 31, [32, 39], 40, null]);
	});

	it("attaches a hidden commit's hash and subject after the seen range", async () => {
		const commit = ["commit 0123456789abcdef0123456789abcdef01234567", "    fix(auth): refresh the token"];
		const first = [...commit, ...migrations(20)];
		const state = await sawDryRun(first);
		const lines = [...first, "End of history"];
		const out = await shape(bash("git log --stat", lines.join("\n")), { state });

		expect(out.text.split("\n")).toEqual([
			'↺ :1-22 (1 commit: 0123456 "fix(auth): refresh the token")',
			"End of history",
			"[cut: local://1.log]",
		]);
		expect(traceOf(out, lines).map).toEqual([[1, 22], 23, null]);
	});

	it("keeps the last line of output that repeats an earlier run but stops short of it", async () => {
		const first = migrations(30);
		const state = await sawDryRun(first);
		const store = sink();

		const out = await shape(bash("bin/migrate", first.slice(0, 25).join("\n")), { rank: 0.5, state, store });

		const lines = out.text.split("\n");
		expect(lines[0]).toBe("↺ :1-24");
		expect(lines[1]).toBe(first[24]);
		expect(store.saved.get("local://1.log")?.split("\n").slice(0, 24)).toEqual(first.slice(0, 24));
	});

	it("keeps a witnessed run that doesn't pay for its marker even beside a run that pays for the cut", async () => {
		const cheap = ["stage 1: done", "stage 2: done", "stage 3: done", "stage 4: done"];
		const paid = migrations(20);
		const state = await sawDryRun([...cheap, "Running the old migration plan", ...paid]);
		const lines = [...cheap, "Running the new migration plan", ...paid, "Done"];
		const out = await shape(bash("bin/migrate", lines.join("\n")), { state });

		expect(out.text.split("\n")).toEqual([...lines.slice(0, 5), "↺ :6-25", "Done", "[cut: local://1.log]"]);
	});

	it("shows a sed retry of a file-addressed collapse whole exactly once", async () => {
		const lines = migrations(20);
		const state = await sawDryRun(lines);
		const store = sink();
		const file = readOf("staging.log", lines, { firstLine: 201, header: true });

		const cut = await shape(file, { state, store });
		expect(cut.text).toBe("[staging.log#ab12]\n↺ :201-220");
		expect(store.saved.size).toBe(0);
		const trace = traceOf(cut, file.shown);
		expect(trace.map).toEqual([null, [1, 20]]);
		expect(trace.why.join("")).toBe("r".repeat(20));

		// No N| prefixes in sed; the file read collapsed 20 lines but sed requests only the first 15.
		const sed = bash("sed -n '201,215p' staging.log", lines.slice(0, 15).join("\n"));
		expect((await shape(sed, { state })).text).toBe(sed.text);
		expect((await shape(sed, { state })).text.split("\n")).toEqual(["↺ :1-14", lines[14], "[cut: local://1.log]"]);
	});

	it("does not bypass on a would-be collapse that was held out", async () => {
		const lines = migrations(20);
		const state = await sawDryRun(lines);
		const input = bash("bin/migrate", [...lines, "Done"].join("\n"));

		const held = await shapeResult(input, context(), scorer(null), state, sink(), undefined, true);
		expect(held.steps).toEqual(["seen"]);
		expect((await shape(input, { state })).text).toContain("↺ :1-20");
	});

	it("still collapses when a retry repeats only a minority of its candidate lines", async () => {
		const lines = migrations(30);
		const state = await sawDryRun(lines);
		const run = (n: number) => shape(bash("bin/migrate", [...lines.slice(0, n), "Done"].join("\n")), { state });

		expect((await run(14)).text).toContain("↺ :1-14");
		expect((await run(30)).text).toContain("↺ :1-30");
	});

	it("does not treat many copies of one collapsed line as a distinct-line retry", async () => {
		const lines = Array<string>(15).fill(
			"WARN rolling deployment: still waiting for the worker to release its lease",
		);
		const state = await sawDryRun(lines);
		const input = bash("./status", [...lines, "Done"].join("\n"));
		for (let i = 0; i < 2; i++) expect((await shape(input, { state })).text).toContain("↺ :1-15");
	});

	it("cuts output repeating one line shape to the lines that differ and its ends, naming the shape it hid", async () => {
		const lines = Array.from({ length: 2000 }, (_, i) =>
			i === 1233 ? "ERROR: db connection refused at step 1234 (ECONNREFUSED)" : `info: step ${i + 1} ok`,
		);

		const out = await shape(bash("./steps.sh", lines.join("\n")), {
			ctx: { intent: "why was the db connection refused" },
			rank: 0.5,
		});

		expect(out.text).toContain(lines[1233]);
		expect(out.text).toContain(lines[1999]);
		expect(out.text).toMatch(
			/^\[uniform: hidden lines: 1,9\d\d match "info: step N ok" \(N: any number\); 1 line differs \(line 1234\), shown\]$/m,
		);
		expect(out.text.length).toBeLessThan(1_000);
	});

	it("keeps a line an intent names by a compound of short parts, such as a gen:rpc script", async () => {
		// Six runners, so the script lines are no few repeated shapes and only the intent can keep gen:rpc.
		const runners = ["bun", "node", "tsc --build", "oxlint", "bunx vitest", "deno run"];
		const scripts = Array.from(
			{ length: 120 },
			(_, i) => `    "task-${i}": "${runners[i % 6]} scripts/task-${i}.ts",`,
		);
		// In the middle, away from the head and tail every cut keeps.
		const text = [
			"{",
			'  "scripts": {',
			...scripts.slice(0, 60),
			'    "gen:rpc": "bun scripts/gen-rpc/index.ts",',
			...scripts.slice(60),
			"  }",
			"}",
		].join("\n");

		const out = await shape(bash("cat scripts.txt", text), { ctx: { intent: "the gen:rpc script" }, rank: 0.2 });

		expect(out.text).toContain('"gen:rpc": "bun scripts/gen-rpc/index.ts"');
	});

	it("cuts per-case tables to the hot rows, each under its title and column names, within the window", async () => {
		// Every table repeats the same long column names, which hold every word the intent names.
		const columns =
			"| framework | fps | CPU / frame (ms) | CPU (% of a core) | X server CPU / frame (ms) | interval p50 (ms) | p95 (ms) | p99 (ms) | max (ms) | GPU busy (%) | > 1.5× p50 (%) | > 25 ms (%) | peak PSS (MiB) | launch → first frame (ms) | processes | threads | valid / runs | noisy |";
		const rule = `| --- |${" ---: |".repeat(17)}`;
		const cases = ["list", "list-idiomatic", "text", "grid", "anim"];
		const tables = cases.map((name, c) => ({
			name,
			rows: ["StencilKit", "Electron", "GPUI", "Rune"].map((framework, k) => {
				const cells = Array.from({ length: 17 }, (_, v) => {
					const x = ((c * 131 + k * 17 + v * 7) % 900) + 10;
					return `${x}.${v % 10} [${x - 1}–${x + 1}]`;
				});
				return `| ${framework} | ${cells.join(" | ")} |`;
			}),
		}));
		const text = [
			"# ui-bench 2026-12-19 on xeon.internal (unthrottled)",
			"",
			"Median [p25–p75] over the valid measured runs; warmups excluded.",
			"",
			...tables.flatMap(t => [`## ${t.name}`, "", columns, rule, ...t.rows, ""]),
		].join("\n");
		const hot = tables[3].rows[3];

		const out = await shape(bash("cat results.md", text), {
			ctx: {
				intent: "Pull the results and read the per-case tables (fps, CPU/frame, memory, launch, noisy/valid flags)",
			},
			rank: item => (item === hot ? 1 : item === columns ? 0.9 : item.startsWith("| ") ? 0.5 : 0.1),
		});

		const shown = out.text.split("\n");
		expect(shown).toContain(hot);
		let titled = 0;
		for (const t of tables) {
			const rows = t.rows.map(row => shown.indexOf(row)).filter(at => at >= 0);
			if (!rows.length) continue;
			titled++;
			for (const at of rows) {
				const title = shown.lastIndexOf(`## ${t.name}`, at);
				expect(title).toBeGreaterThanOrEqual(0);
				const above = shown.slice(title + 1, at);
				expect(above.filter(line => line.startsWith("## "))).toEqual([]);
				expect(above).toContain(columns);
				expect(above).toContain(rule);
			}
		}
		// Column names never show on their own, and what they cost stays inside the window.
		expect(shown.filter(line => line === columns)).toHaveLength(titled);
		expect(out.text.length).toBeLessThan(3_200);
	});

	it("counts the lines that differ in uniform output by their own shapes", async () => {
		const lines = Array.from({ length: 1500 }, (_, k) => {
			const i = k + 1;
			if (i % 97 === 0) return `WARN cache ${i} evicted early`;
			if (i % 311 === 0) return `ERROR shard ${i % 7} unreachable`;
			return `INFO req ${i} ok in ${i % 40}ms`;
		});

		const out = await shape(bash("./serve.sh", lines.join("\n")), { rank: 0.2 });

		expect(out.text).toContain(
			'19 lines differ (15 like "WARN cache N evicted early", 4 like "ERROR shard N unreachable"), all shown]',
		);
	});

	it("shows a sub-agent's report and an edit's result whole up to 12k characters, and cuts them past it", async () => {
		const report = (n: number) =>
			Array.from(
				{ length: n },
				(_, i) => `- Step ${i + 1}: the marker at line ${i * 7} named its read, and the follow-up returned it.`,
			).join("\n");
		const run = (input: ShapeInput) => shape(input, { rank: 0.2 });
		const agentRun = 'PI_X=1 bun src/cli.ts -p "$(cat probe.md)"';

		for (const input of [
			{ tool: "wait", command: "wait", text: report(80), cwd: "/nonexistent" },
			{ tool: "edit", command: "edit", text: report(80), cwd: "/nonexistent" },
			bash(agentRun, report(80)),
		]) {
			expect((await run(input)).text).toBe(input.text);
		}
		expect((await run(bash("./report.sh", report(80)))).text).not.toBe(report(80));
		expect((await run(bash(agentRun, report(200)))).text).not.toBe(report(200));
	});

	it("shows an eval cell that read the session archive whole up to 12k characters, and cuts it past it", async () => {
		const transcript = (n: number) =>
			Array.from(
				{ length: n },
				(_, i) => `[${i + 1}] assistant: the retry at line ${i * 7} drops Retry-After; the follow-up kept it.`,
			).join("\n");
		const cell = (text: string, archive: boolean): ShapeInput => ({
			tool: "eval",
			command: 'print(await archive.transcript("01a2", budget=30000))',
			text,
			cwd: "/nonexistent",
			archive,
		});
		const run = (input: ShapeInput) => shape(input, { rank: 0.2 });

		// Past the size an eval cell's output is cut at (~7.8k), under the ~12k a report stays whole up to.
		expect(transcript(110).length).toBeGreaterThan(7_800);
		expect(transcript(110).length).toBeLessThan(12_000);
		expect((await run(cell(transcript(110), true))).text).toBe(transcript(110));
		expect((await run(cell(transcript(110), false))).steps).toContain("window");
		expect((await run(cell(transcript(200), true))).steps).toContain("window");
	});

	it("shows a pull request or issue thread whole up to 12k characters, but cuts a listing and a longer thread", async () => {
		const thread = (n: number) =>
			Array.from(
				{ length: n },
				(_, i) =>
					`- Review comment ${i + 1}: the retry at line ${i * 7} drops Retry-After; keep the header's delay.`,
			).join("\n");
		const run = (path: string, text: string) =>
			shape({ tool: "read", path, text, cwd: "/nonexistent" }, { rank: 0.2 });

		expect(thread(80).length).toBeGreaterThan(3_900);
		for (const path of ["pr://7", "issue://owner/repo/7?comments=1"]) {
			expect((await run(path, thread(80))).text).toBe(thread(80));
		}
		// A listing of pull requests and one file of a PR's diff are not threads.
		for (const path of ["pr://owner/repo", "pr://7/diff/2"]) {
			expect((await run(path, thread(80))).steps).toContain("window");
		}
		expect(thread(200).length).toBeGreaterThan(12_000);
		expect((await run("pr://7", thread(200))).steps).toContain("window");
	});

	it("keeps a diff whole up to 12k characters and cuts it past it, while a search that size is cut", async () => {
		const matches = (n: number) =>
			Array.from(
				{ length: n },
				(_, i) =>
					`src/temporal/${["instant", "duration", "zoned"][i % 3]}.c:${100 + i * 37}:    tz = ti_tz_find_id(ctx, name_${i});`,
			).join("\n");
		const diff = (n: number) =>
			[
				"diff --git a/quickjs.c b/quickjs.c",
				"--- a/quickjs.c",
				"+++ b/quickjs.c",
				...Array.from({ length: n }, (_, i) =>
					i % 10 === 0
						? `@@ -${i * 9},7 +${i * 9},8 @@ static int two_way_${i}(void)`
						: `${["+", "-", " "][i % 3]}    shift[${i}] = needle_len - ${i};`,
				),
			].join("\n");
		const run = (command: string, text: string) => shape(bash(command, text), { rank: 0.2 });

		expect(matches(160).length).toBeGreaterThan(9_000);
		expect((await run('rg -n "ti_tz_find_id\\(" temporal', matches(160))).text).not.toBe(matches(160));

		expect(diff(260).length).toBeGreaterThan(8_000);
		expect((await run("git diff master -- quickjs.c", diff(260))).text).toBe(diff(260));
		expect((await run("git diff master -- quickjs.c", diff(500))).text).not.toBe(diff(500));
	});

	it("traces capped output even when a NumPy scalar in the omitted text was shortened", async () => {
		const lines = rows(6).map(row => `${row}${"1.2, ".repeat(100)}np.float64(3.4)`);
		const out = await shape(bash("python simulation.py", lines.join("\n")));
		expect(out.text).not.toContain("np.float64");
		expect(out.lines?.map.slice(0, lines.length)).toEqual([1, 2, 3, 4, 5, 6]);
	});

	it("keeps a cut diff's selected changes under their own file, including both paths of a rename", async () => {
		const changes = rows(90);
		const lines = ["cache", "queue", "worker"].flatMap(name => {
			const old = name === "queue" ? "jobs" : name;
			return [
				`diff --git a/${old}.ts b/${name}.ts`,
				...(old === name ? [] : ["similarity index 80%", "rename from jobs.ts", "rename to queue.ts"]),
				"index 1234567..abcdef0 100644",
				`--- a/${old}.ts`,
				`+++ b/${name}.ts`,
				"@@ -1 +1,91 @@",
				"", // Blank context with diff.suppressBlankEmpty.
				...changes.map(row => `+${name} ${row}`),
			];
		});
		const hot = `+queue ${changes[45]}`;
		const out = await shape(bash("git diff", lines.join("\n")), { rank: item => (item === hot ? 1 : 0.1) });
		const trace = traceOf(out, lines);
		expect(trace.pairs).toEqual(hiddenRuns(trace.kept));
		expect(out.text.length).toBeLessThan(3_200);
		expect(out.text).toContain(hot);
		expect(out.text).toContain("rename from jobs.ts\nrename to queue.ts");
		expect(out.text).toContain("--- a/jobs.ts\n+++ b/queue.ts");
		let file = "";
		for (const line of out.text.split("\n")) {
			if (line.startsWith("diff --git ")) file = line;
			const row = /^\+(\w+) row /.exec(line);
			if (row) expect(file).toEndWith(` b/${row[1]}.ts`);
		}
	});

	it("keeps shortened bash lines under the label printed above their section", async () => {
		const lines = ["cache", "queue", "worker"].flatMap(name => [
			`--- config/${name}.yaml`,
			"", // `npm run` starts its output with one.
			"== limits",
			...Array.from({ length: 90 }, (_, i) => `${name}: ${"x".repeat(i + 1)}`),
		]);
		const hot = lines[140];
		const out = await shape(bash("./print-config", lines.join("\n")), {
			rank: item => (item === hot ? 1 : item.startsWith("---") ? 0 : 0.1),
		});
		expect(out.text.length).toBeLessThan(3_200);
		expect(out.text).toContain(hot);
		let section = "";
		for (const line of out.text.split("\n")) {
			if (line.startsWith("--- ")) section = line;
			const row = /^(\w+): /.exec(line);
			if (row) expect(section).toBe(`--- config/${row[1]}.yaml`);
		}
	});

	it("leaves room for the line the call asks for when long section labels fill the window's frame", async () => {
		const wide = (name: string) => name.padEnd(399, "x");
		const words = (name: string) => Array.from({ length: 40 }, (_, i) => `${name} ${"x".repeat(i + 60)}`);
		const last = wide("done ");
		const lines = [
			...[1, 2, 3].map(i => wide(`start ${i} `)),
			wide("== config "),
			...words("config"),
			"retryBackoff: 30",
			...words("config"),
			wide("== tests "),
			...words("tests"),
			...[1, 2, 3].map(i => wide(`test ${i} `)),
			last,
		];
		const ctx = context({ intent: "Find retryBackoff" });
		const out = await shape(bash("./report", lines.join("\n")), { ctx, rank: 0.1 });
		expect(out.lines?.rank?.used).toBeLessThanOrEqual(out.lines?.rank?.budget ?? 0);
		expect(out.text.split(wide("== config "))[1]).toContain("\nretryBackoff: 30\n");
		expect(out.text.split(wide("== tests "))[1]).toContain(last);
	});

	it("does not take the file names or deleted comments of a plain unified diff for labels", async () => {
		const lines = ["a", "b", "c"].flatMap(name => [
			`diff -ru old/${name}.md new/${name}.md`,
			`--- old/${name}.md`,
			`+++ new/${name}.md`,
			"@@ -1,30 +1,60 @@",
			...Array.from({ length: 30 }, (_, i) => `--- ${name} ${"x".repeat(i + 20)}`),
			...Array.from({ length: 60 }, (_, i) => `+${name} ${"x".repeat(i + 40)}`),
		]);
		const hot = `+b ${"x".repeat(80)}`;
		const out = await shape(bash("diff -ru old new", lines.join("\n")), {
			rank: item => (item === hot ? 1 : item.startsWith("+b") ? 0.1 : 0),
		});
		expect(out.text).toContain(hot);
		expect(out.text).not.toMatch(/^--- (?:old\/)?b/m);
	});

	it("does not show a git log's last commit under the label of the section before the log", async () => {
		const words = (name: string) => Array.from({ length: 90 }, (_, i) => `${name} ${"x".repeat(i + 1)}`);
		const commits = Array.from({ length: 8 }, (_, i) => [
			`commit ${String(i).repeat(40)}`,
			"Author: Ada <ada@example.com>",
			"",
			`    fix: change ${i}`,
			"",
		]).flat();
		const lines = ["== status", ...words("status"), "== log", ...commits, "== tests", ...words("tests")];
		const out = await shape(bash("./report", lines.join("\n")), {
			rank: item => (/^(?:status|tests) x{40,60}$/.test(item) ? 1 : 0),
		});
		expect(out.text).toContain(`tests ${"x".repeat(50)}`);
		const [status] = out.text.split(/^== (?:log|tests)$/m);
		expect(status).toContain(`status ${"x".repeat(50)}`);
		expect(status).not.toContain("commit ");
	});

	it("keeps labels above the passages of several printed source files", async () => {
		await using temp = await TempDir.create("spotlight-labels");
		const names = ["cache", "queue", "worker"];
		const parts: string[] = [];
		for (const name of names) {
			const steps = Array.from({ length: 60 }, (_, f) => {
				const body = Array.from({ length: 12 }, (_, i) => `\tconst ${name}_${f}_${i} = input * ${i};`);
				return [`export function ${name}_${f}(input: number): number {`, ...body, "\treturn input;", "}"].join(
					"\n",
				);
			});
			await Bun.write(temp.join(`${name}.ts`), steps.join("\n"));
			parts.push(`== ${name}`, ...steps);
		}
		const command = names.map(name => `echo "== ${name}"; cat ${name}.ts`).join("; ");
		const out = await shape(
			{ ...bash(command, parts.join("\n")), cwd: temp.path() },
			{ rank: item => (/_[159]_7 /.test(item) ? 1 : item.startsWith("==") ? 0 : 0.2) },
		);
		expect(out.steps).toEqual(["outline", "window"]);
		let section = "";
		for (const line of out.text.split("\n")) {
			if (line.startsWith("== ")) section = line;
			const row = /\b(cache|queue|worker)_\d/.exec(line);
			if (row) expect(section).toBe(`== ${row[1]}`);
		}
		expect(out.text).toContain("queue_5_7");
	});

	it("shows an already-seen section label again over a new line in that section", async () => {
		const state = newShapeState();
		const print = (last: string) =>
			["cache", "queue"].flatMap(name => [`## ${name}`, ...rows(12).map(row => `${name} ${row}`)]).join("\n") + last;
		await shape(bash("./status", print("")), { state });
		const out = await shape(bash("./status", print("\nqueue is now draining")), { state });
		expect(out.text).toContain("↺");
		expect(out.text.split("## queue\n")[1]).toContain("queue is now draining");
	});

	it.each([
		{ next: "a log", under: [""], title: [] },
		{ next: "another document", under: [], title: ["# Log"] },
		{ next: "a shallower section", under: [], title: ["## Log"] },
	])("does not head $next with the last section of the document printed before it", async ({ under, title }) => {
		const guide = ["Setup", "Usage", "Limits"].flatMap(name => [
			`### ${name} ${"of the service ".repeat(8)}`,
			...under,
			...Array.from({ length: 60 }, (_, i) => "x".repeat(i + 100)),
		]);
		const log = Array.from({ length: 80 }, (_, i) => `log ${"x".repeat(i + 1)}`);
		const hot = log[30];
		const out = await shape(bash("cat guide.md log.md", [...guide, ...title, ...log].join("\n")), {
			rank: item => (item === hot ? 1 : item.startsWith("log") ? 0.1 : 0),
		});
		expect(out.text).toContain(hot);
		expect(out.text).not.toContain("## Limits");
	});

	it("keeps ordinary index rows after a mode change out of the Git header", async () => {
		const lines = [
			"diff --git a/run b/run",
			"old mode 100644",
			"new mode 100755",
			...rows(300).map(row => `index ${row}`),
		];
		const out = await shape(bash("git diff; cat report", lines.join("\n")), { rank: 0.1 });
		expect(out.text).toContain("new mode 100755");
		expect(out.text).toContain(lines.at(-1)!);
	});

	it("shows a selected rename with both paths even in a patch without hunks", async () => {
		const lines = rows(150).flatMap((_, i) => [
			`diff --git a/old${i} b/new${i}`,
			"similarity index 100%",
			`rename from old${i}`,
			`rename to new${i}`,
		]);
		const out = await shape(bash("git diff", lines.join("\n")), {
			rank: line => (line === "rename to new75" ? 1 : 0.1),
		});
		expect(out.text).toContain(
			"diff --git a/old75 b/new75\nsimilarity index 100%\nrename from old75\nrename to new75",
		);
	});

	it("keeps a selected binary patch payload under its own file header", async () => {
		const lines = rows(100).flatMap((_, i) => [
			`diff --git a/${i}.dat b/${i}.dat`,
			"index 1111111..2222222 100644",
			"GIT binary patch",
			"literal 6",
			"Fkcm1(_>BMn",
			"",
			"delta 5",
			`Fkcm1(_${String(i).padStart(4, "0")}`,
			"",
		]);
		const hot = "Fkcm1(_0050";
		const out = await shape(bash("git diff --binary", lines.join("\n")), { rank: item => (item === hot ? 1 : 0.1) });
		expect(out.text).toContain(hot);
		const file = out.text.split(hot)[0].split("diff --git ").at(-1);
		expect(file).toStartWith("a/50.dat b/50.dat\n");
		expect(file).toContain("GIT binary patch");
	});

	it("reserves the following command's output before fitting complete rename headers", async () => {
		const patch = (path: string) => [
			`diff --git a/${path}old b/${path}new`,
			"similarity index 80%",
			`rename from ${path}old`,
			`rename to ${path}new`,
			`--- a/${path}old`,
			`+++ b/${path}new`,
			"@@ -0,0 +1,300 @@",
			...rows(300).map(row => `+${row.slice(0, 48)}`),
		];
		const first = patch("nested/".repeat(60));
		for (const [path, status] of [
			["second/".repeat(60), " M unrelated.ts"],
			["second/".repeat(30) + "x/", "STATUS: clean"],
		]) {
			const lines = [...first, ...patch(path), status];
			const out = await shape(bash("git diff; git status --short", lines.join("\n")), { rank: 0.1 });
			expect(out.text).toContain(status);
			expect(out.text).toMatch(/^rename from nested\/.*\/old$/m);
			expect(out.text).toMatch(/^rename to nested\/.*\/new$/m);
			expect(out.lines?.map.slice(0, 6)).toEqual([1, 2, 3, 4, 5, 6]);
			const rank = out.lines?.rank;
			if (!rank) throw new Error("expected a windowed diff");
			expect(rank.used).toBeLessThanOrEqual(rank.budget ?? 0);
		}
	});

	it("shows the directory that changed when a long rename keeps the same basename", async () => {
		const path = (dir: string) => `packages/${"shared/".repeat(40)}${dir}/${"implementation/".repeat(28)}queue.ts`;
		const from = path("old-module");
		const to = path("new-module");
		const lines = [
			`diff --git a/${from} b/${to}`,
			"similarity index 99%",
			`rename from ${from}`,
			`rename to ${to}`,
			`--- a/${from}`,
			`+++ b/${to}`,
			"@@ -1,300 +1,300 @@",
			...rows(299).map(row => ` ${row}`),
			"-return base;",
			"+return delay;",
		];
		const out = await shape(bash("git diff -M", lines.join("\n")));
		expect(out.text).toContain("+return delay;");
		expect(out.text).toMatch(/^rename from .*old-module.*\/queue\.ts$/m);
		expect(out.text).toMatch(/^rename to .*new-module.*\/queue\.ts$/m);
		expect(out.lines?.map.slice(2, 4)).toEqual([3, 4]);
	});

	it("keeps a previously seen file header above a new change while collapsing the repeated hunk", async () => {
		const header = ["diff --git a/queue.ts b/queue.ts", "--- a/queue.ts", "+++ b/queue.ts"];
		const first = [...header, "@@ -1,0 +2,40 @@", ...rows(40).map(row => `+${row}`)];
		const state = await sawDryRun(first);
		const change = "+  return Math.min(base, remaining);";
		const lines = [...first, "@@ -71 +111 @@", "-  return base;", change];
		const out = await shape(bash("git diff", lines.join("\n")), { state });

		expect(out.text).toContain(header.join("\n"));
		expect(out.text).toContain(change);
		expect(traceOf(out, lines).pairs).toEqual([[header.length + 1, first.length]]);
	});

	it("shows the signature above a C function's lone opening brace when a cut keeps the brace", async () => {
		const lines: string[] = [];
		for (let k = 0; k < 120; k++) {
			lines.push(`static int tz_rule_${k}(int a, int b)`, "{");
			for (let j = 0; j < 19; j++) lines.push(`    int v${j} = a * ${j} + ${k};`);
			lines.push("    return a;", "}", "");
		}
		const out = await shape(readOf("temporal/timezone.c", lines, { header: true }), { rank: 0.2 });

		expect(out.steps).toContain("window");
		const text = out.text.split("\n").map(l => l.replace(/^\d+\|/, ""));
		const braces = text.flatMap((l, i) => (l === "{" ? [i] : []));
		expect(braces.length).toBeGreaterThan(2);
		for (const i of braces) expect(text[i - 1]).toMatch(/^static int tz_rule_\d+\(int a, int b\)$/);
	});

	it("leads a changed command output with its exit status, and leaves an unchanged one as it is", async () => {
		const lines = Array.from({ length: 2000 }, (_, i) => `info: step ${i + 1} ok`);

		const cut = await shape({ ...bash("./steps.sh", lines.join("\n")), exitCode: 3 }, { rank: 0.5 });
		const short = await shape({ ...bash("./steps.sh", "done"), exitCode: 3 }, { rank: 0.5 });

		expect(cut.text.split("\n")[0]).toBe("[exit code 3]");
		expect(short.text).toBe("done");
	});

	it("shows the commit header of a git log line the cut keeps", async () => {
		const commits = Array.from({ length: 15 }, (_, c) => [
			`commit ${String(c).padStart(2, "0")}${"a".repeat(38)}`,
			`Author: dev${c} <dev${c}@example.com>`,
			`Date:   Mon Nov ${c + 1} 10:00:00 2026 +0100`,
			"",
			`    change ${c}`,
			"",
			...Array.from({ length: 12 }, (_, f) => ` src/area${c}/file${f}.ts | ${f + 3} ++--`),
			` 12 files changed, ${c * 7} insertions(+), ${c} deletions(-)`,
			"",
		]);
		const text = commits.flat().join("\n");

		const out = await shape(bash("git log --stat -n 15", text), {
			ctx: { intent: "which commit changed src/area7/file4.ts" },
			rank: item => (item.includes("area7/file4.ts") ? 1 : 0.01),
		});

		const shown = out.text.split("\n");
		expect(shown).toContain(" src/area7/file4.ts | 7 ++--");
		expect(shown).toContain(commits[7][0]);
		expect(shown).toContain(commits[7][1]);
		expect(shown).toContain(commits[7][4]);
		expect(shown).toContain(commits[7][18]);
		// A gap hiding whole commits says how many and which.
		expect(out.text).toMatch(/^… \[\d+-\d+\] \(\d+ commits: \d\da{5}(?:, \d\da{5})*(?:, …)?\)$/m);
	});

	it("shows a merge's commit header above its combined diff when another commit has an ordinary one", async () => {
		const files = (kind: string, at: string, sign: string, names: string[]) =>
			names.flatMap(name => [
				`diff ${kind} ${name}.ts`,
				`--- a/${name}.ts`,
				`+++ b/${name}.ts`,
				`${at} -1,0 +1,100 ${at}`,
				...Array.from({ length: 100 }, (_, i) => `${sign}${name} ${"x".repeat(i + 20)}`),
			]);
		const merge = [`commit ${"a".repeat(40)}`, "Merge: 1111111 2222222", "", "    merge side"];
		const fix = [`commit ${"b".repeat(40)}`, "", "    fix: three", ""];
		const lines = [...fix, ...files("--git a/three.ts", "@@", "+", ["b/three"]), "", ...merge, ""];
		lines.push(...files("--cc", "@@@", "++", ["one", "two"]));
		const hot = `++two ${"x".repeat(50)}`;
		const out = await shape(bash("git log -p --cc", lines.join("\n")), {
			rank: item => (item === hot ? 1 : item.startsWith("+b/three") ? 0.1 : 0),
		});
		const [above, below] = out.text.split(hot);
		expect(below).toBeDefined();
		expect(above).toContain(merge.join("\n"));
	});

	it("collapses seen lines even when the intent names them, pointing at the run's own artifact when it numbers the same lines", async () => {
		// Seen lines the call's intent names are in the agent's context already.
		const first = migrations(30);
		const state = await sawDryRun(first);
		const again = ["Applying migrations to staging", ...first, "Done: 30 applied, 0 failed"];
		const store = sink();
		const out = await shape(
			{ ...bash("bin/migrate", again.join("\n")), artifact: "local://42.log" },
			{ ctx: { intent: "which migration added ledger_5_amount" }, rank: 0.5, state, store },
		);
		expect(out.text.split("\n")).toEqual([
			"Applying migrations to staging",
			"↺ :2-31",
			"Done: 30 applied, 0 failed",
			"[cut: local://42.log]",
		]);
		expect(store.saved.size).toBe(0);
	});

	it("numbers the short rows a cut hid as a gap, never as shown before, when nothing was shown yet", async () => {
		const items = Array.from({ length: 400 }, (_, i) => ({
			id: i,
			name: `item${i}`,
			flag: i === 317 ? "on_hold" : "ok",
		}));

		const out = await shape(bash("./orders.sh", JSON.stringify({ items })), {
			ctx: { intent: "which order is on hold" },
			rank: item => (item.includes("on_hold") ? 1 : 0.05),
		});

		expect(out.text).toContain("317|item317|on_hold");
		expect(out.text).not.toContain("↺ :");
		expect(cutGaps(out.text).gaps.length).toBeGreaterThan(0);
	});

	it("leaves a whole-file source read and an ASCII picture whole, but cuts a picked range and command output of the same size", async () => {
		const code = Array.from(
			{ length: 120 },
			(_, i) => `    total_${i} = compute_partial(rows[${i}], weights, offset=${i})  # step ${i}`,
		);
		const read = readOf("pkg/agg.py", code);
		const rank = scorer(() => 0.3);
		const whole = await shape(read, { rank });
		expect(whole.text).toBe(read.text);
		expect(whole.steps).toEqual(["none"]);
		// A range the agent picked is whole only up to ~3k characters: past it, the call's intent picks the lines.
		const picked = await shape(readOf("pkg/agg.py", code, { selected: true }), { rank });
		expect(picked.steps).toContain("window");
		expect(picked.text.length).toBeLessThan(read.text.length / 2);
		// A kernel source is code too: cut by rank, half of such reads were read back at once.
		const kernel: ShapeInput = {
			...read,
			read: { path: "csrc/attention.cu", lines: code, shown: read.shown, firstLine: 1, selected: false },
		};
		expect((await shape(kernel, { rank })).text).toBe(read.text);

		const grid = Array.from({ length: 60 }, (_, r) =>
			Array.from({ length: 80 }, (_, c) => ((r * 7 + c * 3) % 11 < 4 ? "#" : ".")).join(""),
		).join("\n");
		const picture = await shape(bash("./render --ascii", grid), { rank });
		expect(picture.text).toBe(grid);

		const listing = await shape(bash("ls -R pkg", code.join("\n")), { rank });
		expect(listing.steps).toContain("window");
		expect(listing.text.length).toBeLessThan(code.join("\n").length / 2);
	});

	it("shows a narrow retry of a window gap without collapsing seen lines and consumes only what was displayed", async () => {
		const known = migrations(20);
		const state = await sawDryRun(known);
		const lines = workerLog().map(line => `${line}; audit recipient: staging/service-operations`);
		const cut = await shape(bash("cat logs/worker.log", lines.join("\n")), { state });
		const [gap] = cutGaps(cut.text).gaps.sort((a, b) => b.to - b.from - (a.to - a.from));
		const a = lines.slice(gap.from - 1, gap.from + 19);
		const b = lines.slice(gap.from + 19, gap.from + 39);
		expect(gap.to - gap.from + 1).toBeGreaterThanOrEqual(40);
		const ask = (hidden: string[]) => bash("show-worker-history", [...known, ...hidden].join("\n"));

		// The tool gathered both halves but its plain preview displayed only the first.
		const plain = ask(a).text;
		const full = ask([...a, ...b]);
		expect(full.text.length).toBeGreaterThan(3_900);
		const retry = await shapeResult(full, context(), scorer(null), state, sink(), undefined, false, {
			text: plain,
			tokens: countTokens(plain),
		});
		expect(retry.text).toBe(full.text);
		expect(retry.stats.reasks).toBe(1);
		expect((await shape(ask(a), { state })).text).toContain("↺ :");
		// A non-overlapping call rules out bypass of the immediately previous seen-collapse.
		await shape(bash("date", "Monday"), { state });
		expect((await shape(ask(b), { state })).text).toBe(ask(b).text);
	});

	it("recovers a folded body despite already seen text and consumes only the displayed part of its span", async () => {
		const lines = retryHandlers(10, (j, k) => `backoff step ${j} of handler ${k}, jittered`);
		// These exact body lines were already shown by a different tool before the file was outlined.
		const state = await sawDryRun(lines.slice(1, 21));
		const file = "src/retry.ts";
		const cut = await shape(readOf(file, lines), { state });
		expect(cut.text).toContain("… [lines 2-21]");
		const part = (from: number, to: number) => readOf(file, lines.slice(from - 1, to), { firstLine: from });
		const first = part(2, 11);
		const second = part(12, 21);
		const retry = await shapeResult(part(2, 21), context(), scorer(null), state, sink(), undefined, false, {
			text: first.text,
			tokens: countTokens(first.text),
		});

		expect(retry.steps).toEqual(["none"]);
		expect((await shape(first, { state })).text).toBe("  ↺ :2-11");
		expect((await shape(second, { state })).text).toBe(second.text);
	});

	it("cuts a test run to its failures and summary, gaps pointing into the saved log", async () => {
		const log = [
			"============================= test session starts ==============================",
			...Array.from({ length: 80 }, (_, i) => `tests/test_api.py::test_case_${i} PASSED`),
			"=================================== FAILURES ===================================",
			"_____________________________ test_retry_after _______________________________",
			"    def test_retry_after():",
			">       assert delay(429, {'Retry-After': '3'}) == 3",
			"E       AssertionError: assert 1 == 3",
			"tests/test_api.py:42: AssertionError",
			"=========================== short test summary info ============================",
			"FAILED tests/test_api.py::test_retry_after - AssertionError: assert 1 == 3",
			"========================= 1 failed, 80 passed in 2.31s =========================",
		].join("\n");
		const store = sink();
		const out = await shape(bash("pytest -q tests", log), { rank: 0.5, store });
		expect(out.steps).toEqual(["tests"]);
		expect(out.text).toContain("E       AssertionError: assert 1 == 3");
		expect(out.text).toContain("FAILED tests/test_api.py::test_retry_after - AssertionError: assert 1 == 3");
		expect(out.text).toContain("========================= 1 failed, 80 passed in 2.31s =========================");
		const gap = /… \[(\d+) lines: read (local:\/\/\d+\.log):(\d+)-(\d+)\]/.exec(out.text);
		expect(gap).not.toBeNull();
		const [, count, url, a, b] = gap ?? [];
		const hidden = (store.saved.get(url) ?? "").split("\n").slice(Number(a) - 1, Number(b));
		expect(hidden).toHaveLength(Number(count));
		expect(hidden.every(l => l.endsWith(" PASSED"))).toBe(true);
	});

	it("keeps tsc errors and Bun's counts when a compound run buries them in passing output", async () => {
		const progress = Array.from({ length: 25 }, (_, i) => `(pass) checks package ${i}`);
		const log = [
			...progress,
			"src/api.ts(4,3): error TS2304: Cannot find name 'fetchUser'.",
			...progress,
			" 47 pass",
			" 1 skip",
			" 2 fail",
			"Ran 50 tests across 7 files.",
			...progress,
			"[exit code 0]",
		].join("\n");
		const { text } = await shape(bash("bunx tsc --noEmit; bun test; bun test packages/extra", log));
		expect(text).toContain("src/api.ts(4,3): error TS2304");
		expect(text).toContain(" 47 pass\n 1 skip\n 2 fail\nRan 50 tests");
	});

	it("compacts a JSON dump to a table and cuts it, hidden rows readable from the saved view", async () => {
		const records = Array.from({ length: 400 }, (_, i) => ({
			id: i,
			sku: `SKU-${i}`,
			status: i === 377 ? "on_hold" : "released",
			qty: i * 3,
		}));
		const store = sink();
		const out = await shape(bash("python3 dump_orders.py", JSON.stringify(records, null, 2)), {
			ctx: { intent: "which orders are on hold" },
			rank: item => (item.includes("on_hold") ? 1 : 0.05),
			store,
		});
		expect(out.steps).toEqual(["dump", "window"]);
		expect(out.text).toContain("(400 rows) id|sku|status|qty");
		expect(out.text).toContain("377|SKU-377|on_hold|1131");
		const { url, gaps } = cutGaps(out.text);
		const saved = (store.saved.get(url) ?? "").split("\n");
		const header = saved.indexOf("(400 rows) id|sku|status|qty");
		expect(saved.slice(header + 1, header + 401)).toEqual(records.map(r => `${r.id}|${r.sku}|${r.status}|${r.qty}`));
		expect(gaps.length).toBeGreaterThan(0);
		// Rows begin with ids: every gap names its read, so none reads as a number in the data.
		expect(out.text).not.toMatch(/^\s*… \[\d+-\d+\]$/m);
		// The table's header sits outside the run of rows: it is not one of the lines that differ.
		expect(out.text).toMatch(/1 line differs \(line \d+\), shown\]/);
		const shown = out.text.split("\n");
		for (const gap of gaps) for (const row of saved.slice(gap.from - 1, gap.to)) expect(shown).not.toContain(row);
	});

	it("keeps exact number literals (64-bit integers, float spellings) in compacted JSON views", async () => {
		const raw = `[\n${Array.from(
			{ length: 60 },
			(_, i) => `  {\n    "id": 9007199254740993,\n    "weight": 1.0,\n    "name": "item-${i + 1}"\n  }`,
		).join(",\n")}\n]`;
		const pyDump = Array.from(
			{ length: 60 },
			(_, i) => `{'id': 9007199254740993, 'weight': 1.0, 'name': 'item-${i + 1}'}`,
		).join("\n");
		for (const input of [
			readOf("example.json", raw.split("\n"), { header: true }),
			bash("cat example.json", raw),
			bash("python3 dump.py", pyDump),
		]) {
			const out = await shape(input);
			expect(out.steps).toEqual(["dump"]);
			expect(out.text).toContain("(60 rows) id|weight|name");
			expect(out.text).toContain("9007199254740993|1.0|item-1");
			expect(out.text).toContain("9007199254740993|1.0|item-60");
			expect(out.text).not.toContain("9007199254740992");
		}
	});

	it("keeps an empty cell in its column when a fixed-width table becomes delimited rows", async () => {
		// 42 rows of four 2-character cells at offsets 0, 24, 48, 72; row 02 leaves its second cell blank.
		const row = (cells: string[]) => cells.map((c, k) => (k < cells.length - 1 ? c.padEnd(24) : c)).join("");
		const table = Array.from({ length: 42 }, (_, i) => {
			const id = String(i + 1).padStart(2, "0");
			return row([id, i === 1 ? "" : "aa", "bb", "cc"]);
		});
		const out = await shape(bash("./report.sh", table.join("\n")));
		expect(out.steps).toEqual(["dump"]);
		const shown = out.text.split("\n");
		expect(shown).toContain("01|aa|bb|cc");
		expect(shown).toContain("02||bb|cc");
		expect(shown).toContain("42|aa|bb|cc");
	});

	it("keeps a leading empty cell when every row's first field is blank", async () => {
		// 42 rows of four 24-character fields whose first cell is blank on every row.
		const row = " ".repeat(24) + "aa".padEnd(24) + "bb".padEnd(24) + "cc";
		const table = Array.from({ length: 42 }, () => row);
		const out = await shape(bash("./report.sh", table.join("\n")));
		expect(out.steps).toEqual(["dump"]);
		const shown = out.text.split("\n");
		expect(shown).toContain("|aa|bb|cc");
		expect(shown).not.toContain("aa|bb|cc");
	});

	it("does not shift cells when one row overflows its fixed-width column", async () => {
		// 41 aligned rows plus one name longer than its 26-column field, which pushes the rest of that row right.
		const aligned = "file0.txt".padEnd(26) + "aa".padEnd(12) + "bb".padEnd(12) + "cc";
		const overflow = "a_much_longer_name_than_width.txt  aa          bb          cc";
		const table = [...Array.from({ length: 41 }, () => aligned), overflow];
		const out = await shape(bash("./report.sh", table.join("\n")));
		expect(out.steps).toEqual(["dump"]);
		const shown = out.text.split("\n");
		expect(shown).toContain("file0.txt|aa|bb|cc");
		expect(shown).toContain("a_much_longer_name_than_width.txt|aa|bb|cc");
		expect(shown.filter(line => line.endsWith("aa|bb|cc|"))).toEqual([]);
	});

	it("does not split a fixed-width column at padding its header and values do not share", async () => {
		// COUNT is left-aligned in its 24-column field while the values are right-aligned, so the blank runs above
		// and below the digits are intra-column padding, not column boundaries.
		const pad = (text: string, width: number) => text + " ".repeat(Math.max(0, width - text.length));
		const header = pad("ID", 24) + pad("NAME", 24) + pad("COUNT", 24) + "STATE";
		const rows = Array.from({ length: 42 }, (_, i) => {
			const id = String(i + 1).padStart(2, "0");
			return pad(id, 24) + pad("aa", 24) + String(i % 10).padStart(22) + "  ok";
		});
		const out = await shape(bash("./report.sh", [header, ...rows].join("\n")));
		expect(out.steps).toEqual(["dump"]);
		const shown = out.text.split("\n");
		expect(shown).toContain("ID|NAME|COUNT|STATE");
		expect(shown).toContain("01|aa|0|ok");
		expect(shown).not.toContain("ID|NAME|COUNT||STATE");
		expect(shown).not.toContain("01|aa||0|ok");
	});

	it("does not read a row's empty first cell as a value in the first column", async () => {
		// 41 rows start with a 46-character value that overflows its 22-column field, so the shared edges sit past the
		// empty-first row's columns; that row must keep its empty first cell rather than shift its values left.
		const long = "x".repeat(46);
		const row = (cells: string[]) => cells.map(c => c.padEnd(22)).join("  ");
		const table = Array.from({ length: 42 }, (_, i) =>
			row(i === 1 ? ["", "aa", "bb", "cc"] : [long, "aa", "bb", "cc"]),
		);
		const out = await shape(bash("./report.sh", table.join("\n")));
		expect(out.steps).toEqual(["dump"]);
		const shown = out.text.split("\n");
		expect(shown).toContain("|aa|bb|cc");
		expect(shown).not.toContain("aa|bb|cc|");
	});

	it("shows a :raw read exactly up to ~12k chars, and a wider multi-line one as its verbatim head with the range that reads on", async () => {
		const lines = Array.from({ length: 120 }, (_, i) => `const entry_${i} = "${"x".repeat(450)}"; // row ${i}`);
		const state = newShapeState();
		// 20 rows of ~480 chars: past the ~3k a picked range stays whole up to, still exact under `:raw`.
		const rows = lines.slice(40, 60);
		const exact = await shape(
			{
				tool: "read",
				path: "src/wide.ts:41-60:raw",
				raw: true,
				text: rows.join("\n"),
				read: { path: "src/wide.ts", lines: rows, shown: rows, firstLine: 41, selected: true },
				cwd: "/nonexistent",
			},
			{ state, rank: 0.1 },
		);
		expect(exact.text).toBe(rows.join("\n"));
		expect(exact.steps).toEqual(["none"]);

		const head = await shape(
			{
				tool: "read",
				path: "src/wide.ts:raw",
				raw: true,
				text: lines.join("\n"),
				read: { path: "src/wide.ts", lines, shown: lines, firstLine: 1, selected: false },
				cwd: "/nonexistent",
			},
			{ state, rank: 0.1 },
		);
		// 24 rows fit in 12k chars (4,789 for rows 0-9, 481 each after); the next 24 fit again.
		expect(head.steps).toEqual(["raw-truncated"]);
		expect(head.text).toBe(
			`${lines.slice(0, 24).join("\n")}\n[:raw truncated at 12000 chars: lines 1-24 of 1-120 shown verbatim. Read on with src/wide.ts:25-48:raw.]`,
		);
	});

	it("keeps skills and instruction docs whole on first load and collapses them as seen when reloaded", async () => {
		const doc = Array.from(
			{ length: 120 },
			(_, i) => `- Rule ${i + 1}: validate header token_${i} before writing cache entry ${i * 7}.`,
		).join("\n");
		for (const target of ["skill://native-app-design", "AGENTS.md"]) {
			const state = newShapeState();
			const input: ShapeInput = { tool: "read", path: target, text: doc, cwd: "/nonexistent" };
			const first = await shape(input, { state, rank: 0.2 });
			expect(first.text).toBe(doc);
			expect(first.steps).toEqual(["none"]);
			expect(first.stats.wholeReads).toBe(1);

			const second = await shape(input, { state, rank: 0.2 });
			expect(second.steps).toContain("seen");
			expect(second.text).toContain("↺ :");
			expect(second.outTokens).toBeLessThan(first.outTokens / 4);
		}
	});

	it("folds long ordinary Markdown reads past ~6k chars via docs while keeping shorter ones whole", async () => {
		const section = (title: string, n: number) => [
			`# ${title}`,
			...Array.from(
				{ length: n },
				(_, i) => `Detail line ${i} for ${title}: check shard ${i % 5} latency and backoff.`,
			),
		];
		const longDoc = [...section("Overview", 45), ...section("Retry Policy", 45), ...section("Appendix", 45)];
		const input = readOf("docs/design.md", longDoc, { header: true });
		expect(input.text.length).toBeGreaterThan(6_000);
		const out = await shape(input, {
			ctx: { intent: "Retry Policy" },
			rank: item => (item.includes("Retry Policy") ? 1 : 0.05),
		});
		expect(out.steps).toContain("docs");
		expect(out.text).toContain("# Overview");
		expect(out.text).toContain("# Retry Policy");
		expect(out.text).toContain("# Appendix");
		expect(out.text.length).toBeLessThan(input.text.length / 2);
	});

	it("uses the tighter ~2.6k search valve for grep and bash rg/find without cutting diffs", async () => {
		const hits = Array.from(
			{ length: 42 },
			(_, i) => `src/engine/pass_${i % 6}.ts:${100 + i * 11}:    const match_${i} = resolveTarget(ctx, token_${i});`,
		).join("\n");
		expect(hits.length).toBeGreaterThan(2_600);
		expect(hits.length).toBeLessThan(3_900);

		const grepOut = await shape({ tool: "grep", path: "src", text: hits, cwd: "/nonexistent" }, { rank: 0.1 });
		expect(grepOut.steps).toContain("window");
		expect(grepOut.text.length).toBeLessThan(hits.length);

		const rgOut = await shape(bash('rg -n "resolveTarget" src', hits), { rank: 0.1 });
		expect(rgOut.steps).toContain("window");
		expect(rgOut.text.length).toBeLessThan(hits.length);

		// A regular non-search bash output of the same ~3.2k size still waits for 3.9k.
		const plainBash = await shape(bash("./status.sh", hits), { rank: 0.1 });
		expect(plainBash.steps).toEqual(["none"]);
		expect(plainBash.text).toBe(hits);
	});

	it("keeps a clean outlined ranged source read up to ~9k chars intact without double-cutting with window", async () => {
		// 24 functions of 12 body lines each (~288 lines): outlined skeleton + opened body is ~4.5k chars (>3k, <9k).
		const lines: string[] = [];
		for (let k = 0; k < 24; k++) {
			lines.push(`export function processBatchItem${k}(ctx: Context, record: RecordRow): Result {`);
			for (let j = 0; j < 11; j++) {
				lines.push(`  const step_${j} = ctx.computeOffset(record.id, ${k}, ${j}); // compute stage ${j}`);
			}
			lines.push("  return ctx.finish();", "}", "");
		}
		const input = readOf("src/batch.ts", lines, { firstLine: 101, header: true, selected: true });
		const out = await shape(input, {
			ctx: { said: "Inspect processBatchItem5 for offset skew." },
			rank: item => (item.includes("processBatchItem5") ? 1 : 0.1),
		});
		expect(out.steps).toEqual(["outline"]);
		expect(out.text).toContain("export function processBatchItem0");
		expect(out.text).toContain("export function processBatchItem23");
	});
});

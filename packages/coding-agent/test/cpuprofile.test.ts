import { describe, expect, it } from "bun:test";
import { cpuProfileToFolded, parseCpuProfile, renderCpuProfile } from "@oh-my-pi/pi-coding-agent/utils/cpuprofile";
import { testProfileReads } from "./helpers/Ucodingagen27";

function frame(functionName: string, url?: string, lineNumber?: number) {
	return { functionName, url, lineNumber };
}

/**
 * Minimal but structurally faithful V8 CPU profile: 100 samples at 1 ms,
 * with direct recursion (layout → layout), a GC meta-frame, and 15 ms idle.
 */
const FIXTURE_PROFILE = {
	nodes: [
		{ id: 1, callFrame: frame("(root)"), hitCount: 0, children: [2, 8, 9] },
		{ id: 2, callFrame: frame("main", "file:///work/app/src/index.ts", 9), hitCount: 2, children: [3, 5] },
		{ id: 3, callFrame: frame("render", "file:///work/app/src/render.ts", 1), hitCount: 5, children: [4] },
		{ id: 4, callFrame: frame("layout", "file:///work/app/src/render.ts", 5), hitCount: 30, children: [6] },
		{ id: 5, callFrame: frame("parse", "file:///work/app/src/parse.ts", 3), hitCount: 25, children: [] },
		{ id: 6, callFrame: frame("layout", "file:///work/app/src/render.ts", 5), hitCount: 20, children: [] },
		{ id: 8, callFrame: frame("(garbage collector)"), hitCount: 3, children: [] },
		{ id: 9, callFrame: frame("(idle)"), hitCount: 15, children: [] },
	],
	startTime: 1_000,
	endTime: 101_000,
	samples: (
		[
			[2, 2],
			[3, 5],
			[4, 30],
			[6, 20],
			[5, 25],
			[8, 3],
			[9, 15],
		] as Array<[number, number]>
	).flatMap(([id, n]) => Array<number>(n).fill(id)),
	timeDeltas: Array<number>(100).fill(1_000),
};

const FIXTURE = JSON.stringify(FIXTURE_PROFILE);

describe("parseCpuProfile", () => {
	it("accepts both bare profiles and the CDP Profiler.stop wrapper", () => {
		expect(parseCpuProfile(FIXTURE)?.nodes).toHaveLength(8);
		expect(parseCpuProfile(JSON.stringify({ profile: FIXTURE_PROFILE }))?.samples).toHaveLength(100);
	});

	it("rejects text that is not a structurally valid profile", () => {
		expect(parseCpuProfile("not json")).toBeNull();
		expect(parseCpuProfile(JSON.stringify({ nodes: [], startTime: 0, endTime: 1 }))).toBeNull();
		expect(parseCpuProfile(JSON.stringify({ nodes: [{ id: 1 }], startTime: 0, endTime: 1 }))).toBeNull();
		expect(parseCpuProfile(JSON.stringify({ hello: "world" }))).toBeNull();
	});
});

describe("renderCpuProfile", () => {
	const rendered = renderCpuProfile(FIXTURE);
	if (rendered === null) throw new Error("fixture must render");

	it("reports wall clock, sample count, and on-CPU total with idle excluded", () => {
		expect(rendered).toContain("V8 CPU profile: 0.10 s wall clock, 100 samples (avg interval 1000 µs)");
		// 85 of 100 sampled ms are on CPU; 15 ms (idle) are excluded.
		expect(rendered).toContain("On-CPU total: 0.09 s (85.0% of wall clock)");
	});

	it("flattens direct recursion and shortens file URLs in hot paths", () => {
		expect(rendered).toContain("layout (…/app/src/render.ts:6) [recursive ×2]");
		expect(rendered).not.toContain("file://");
	});

	it("promotes past the synthetic (root) frame and prices subtrees in ms", () => {
		const hotPaths = rendered.slice(rendered.indexOf("## Hot paths"), rendered.indexOf("## Top functions"));
		expect(hotPaths).not.toContain("(root)");
		expect(hotPaths).toContain("    82.0  96.5%  main (…/app/src/index.ts:10)");
		expect(hotPaths).toContain("(garbage collector)");
		expect(hotPaths).not.toContain("(idle)");
	});

	it("ranks top functions by self time, merging recursive frames", () => {
		const section = rendered.slice(rendered.indexOf("## Top functions"));
		// layout aggregates both recursion levels: 30 + 20 ms.
		const order = ["layout", "parse", "render"].map(sym => section.indexOf(`  ${sym} (`));
		expect(Math.min(...order)).toBeGreaterThan(0);
		expect(order).toEqual([...order].sort((a, b) => a - b));
		expect(section).toContain("    50.0  58.8%  layout (…/app/src/render.ts:6)");
		expect(section).not.toContain("(idle)");
	});

	it("falls back to hitCount-based self time when sample streams are absent", () => {
		const { samples: _samples, timeDeltas: _timeDeltas, ...bare } = FIXTURE_PROFILE;
		const fromHits = renderCpuProfile(JSON.stringify(bare));
		if (fromHits === null) throw new Error("hitCount fixture must render");
		expect(fromHits).toContain("On-CPU total: 0.09 s (85.0% of wall clock)");
		expect(fromHits).toContain("    50.0  58.8%  layout (…/app/src/render.ts:6)");
		expect(fromHits).not.toContain("samples (avg interval");
	});
});

// Regression: JSC names RegExp frames by their source, and the secrets redaction pattern embeds secret values.
describe("RegExp frames", () => {
	const secret = "sk_live_0123456789abcdef";
	const profile = JSON.stringify({
		nodes: [
			{ id: 1, callFrame: frame("(root)"), children: [2] },
			{ id: 2, callFrame: frame("redact", "file:///work/app/src/secrets.ts", 4), children: [3] },
			{ id: 3, callFrame: frame(`/${secret}|ghp_[A-Za-z0-9]+/g`, ""), children: [] },
		],
		startTime: 0,
		endTime: 10_000,
		samples: Array<number>(10).fill(3),
		timeDeltas: Array<number>(10).fill(1_000),
	});

	it("render as (regexp) under their caller, never by source", () => {
		const rendered = renderCpuProfile(profile)!;
		expect(rendered).toContain("(regexp)");
		expect(rendered).not.toContain(secret);
		expect(cpuProfileToFolded(profile)).toBe("redact (…/app/src/secrets.ts:5);(regexp) 10000\n");
	});
});

describe("cpuProfileToFolded", () => {
	it("emits one root-to-leaf stack per sampled node, in self µs, without (root) or idle", () => {
		const main = "main (…/app/src/index.ts:10)";
		const render = "render (…/app/src/render.ts:2)";
		const layout = "layout (…/app/src/render.ts:6)";
		expect(cpuProfileToFolded(FIXTURE)?.trimEnd().split("\n").sort()).toEqual(
			[
				`${main} 2000`,
				`${main};${render} 5000`,
				`${main};${render};${layout} 30000`,
				`${main};${render};${layout};${layout} 20000`,
				`${main};parse (…/app/src/parse.ts:4) 25000`,
				"(garbage collector) 3000",
			].sort(),
		);
		expect(cpuProfileToFolded("not json")).toBeNull();
	});
});

testProfileReads({
	name: "app.cpuprofile",
	input: JSON.stringify(FIXTURE_PROFILE, null, "\t"),
	summary: "V8 CPU profile",
	symbol: "layout (…/app/src/render.ts:6) [recursive ×2]",
	rawMarker: '"timeDeltas"',
	edit: { row: 2, before: '\t"nodes": [', replacement: '\t"nodes" : [', tail: /^\d+:\}$/m },
});

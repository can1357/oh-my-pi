import { afterAll, afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { Judge, JudgmentRequest, JudgmentResult, NoulAnswer, Questions } from "@oh-my-pi/pi-ai";
import { tokenUsage } from "@oh-my-pi/pi-ai";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls/router";
import { InternalUrlFilesystem } from "@oh-my-pi/pi-coding-agent/internal-urls/url-filesystem";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	type SpotlightClient,
	SpotlightError,
	type SpotlightRequest,
} from "@oh-my-pi/pi-coding-agent/spotlight/client";
import { standaloneFindSpotlight, startSpotlightExperiment } from "@oh-my-pi/pi-coding-agent/spotlight/session";
import { SPOTLIGHT_ENTRY } from "@oh-my-pi/pi-coding-agent/spotlight/types";
import { FindTool } from "@oh-my-pi/pi-coding-agent/tools/jfind";
import { type CascadeOptions, type CascadeSpotlight, runCascade } from "@oh-my-pi/pi-coding-agent/tools/jfind/cascade";
import { keywordsFromQuery } from "@oh-my-pi/pi-coding-agent/tools/jfind/keywords";
import { grepIndex } from "@oh-my-pi/pi-coding-agent/tools/jfind/lexical";
import {
	mergeHeat,
	type Passage,
	selectWindows,
	sketch,
	windows,
} from "@oh-my-pi/pi-coding-agent/tools/jfind/passages";
import { ReadTextError, readText } from "@oh-my-pi/pi-coding-agent/tools/jfind/text";
import * as jfindTree from "@oh-my-pi/pi-coding-agent/tools/jfind/tree";
import { resolveSearchResultPath } from "@oh-my-pi/pi-coding-agent/tools/path-utils";
import { cfgFindTimeoutMs } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";
import { Semaphore } from "@oh-my-pi/pi-coding-agent/task/parallel";
import * as natives from "@oh-my-pi/pi-natives";
import { formatDuration, removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { rejectionOf } from "../helpers/rejection";

/** Read-tier URL filesystem rooted at `cwd`, as the `find` tool builds one per call. */
function urlFs(cwd: string): InternalUrlFilesystem {
	return new InternalUrlFilesystem({ context: { cwd }, tier: "read" });
}

const tempDirs: string[] = [];
afterAll(async () => {
	await Promise.all(tempDirs.map(dir => removeWithRetries(dir)));
});

/** A temp directory holding `files` (relative path → content). */
async function tree(files: Record<string, string | Uint8Array>): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "jfind-"));
	tempDirs.push(dir);
	for (const name in files) await Bun.write(path.join(dir, name), files[name]!);
	return dir;
}

describe("jfind keywords", () => {
	it("keeps quoted phrases whole, drops stopwords and numbers, and stems inflections", () => {
		expect(keywordsFromQuery('where is the "rate limit" for spawned workers after 3 retries?')).toEqual([
			"rate limit",
			"spawn",
			"worker",
			"retri",
		]);
	});
});

describe("jfind passages", () => {
	it("bounds windows by tagged bytes and never drops the final line", () => {
		const text = Array.from({ length: 12 }, (_, i) => `line${i} needle`).join("\n");
		const passages = windows(text, 64, ["needle"], [1]);
		expect(passages.length).toBeGreaterThan(1);
		for (const passage of passages) {
			expect(Buffer.byteLength(passage.text)).toBeLessThanOrEqual(64);
			expect(passage.text).toStartWith(`L${passage.start}| `);
			expect(passage.score).toBeGreaterThan(0);
		}
		expect(passages[0]!.start).toBe(1);
		expect(passages.at(-1)!.end).toBe(12);
	});

	it("selects the strongest windows in file order, spreading through the file when nothing matched", () => {
		const unscored: Passage[] = Array.from({ length: 10 }, (_, i) => ({
			start: i + 1,
			end: i + 1,
			text: "",
			score: 0,
		}));
		expect(selectWindows(unscored, 4).map(p => p.start)).toEqual([1, 4, 7, 10]);
		const scored: Passage[] = [1, 2, 3, 4].map(start => ({ start, end: start, text: "", score: start % 2 }));
		expect(selectWindows(scored, 2).map(p => p.start)).toEqual([1, 3]);
	});

	it("sketches keep original line coordinates and deep evidence", () => {
		const passage: Passage = {
			start: 400,
			end: 403,
			text: "L400| unrelated\nL401| // λλ\nL402| target_impl();\nL403| target helper\n",
			score: 0,
		};
		const text = sketch(passage, ["target"], [4], 100);
		expect(text).toContain("402: target_impl();");
		expect(text).toContain("403: target helper");
		expect(Buffer.byteLength(text)).toBeLessThanOrEqual(100);
		expect(text).not.toContain("L402|");
	});

	it("sketches clip multibyte text without exceeding the byte budget", () => {
		const passage: Passage = { start: 9, end: 10, text: `L9| ${"λ".repeat(300)}\nL10| needle_impl();\n`, score: 0 };
		for (let budget = 24; budget < 650; budget++) {
			const text = sketch(passage, ["needle"], [5], budget);
			expect(Buffer.byteLength(text)).toBeLessThanOrEqual(budget);
			expect(text).not.toContain("\uFFFD");
		}
	});

	it("merges touching positive ranges without bridging unjudged gaps", () => {
		const merged = mergeHeat(
			[
				{ start: 10, end: 20, p: 0.6, snippet: "a" },
				{ start: 21, end: 30, p: 0.9, snippet: "b" },
				{ start: 40, end: 50, p: 0.1, snippet: "cold" },
				{ start: 60, end: 70, p: 0.5, snippet: "c" },
			],
			0.2,
		);
		expect(merged).toEqual([
			{ start: 10, end: 30, p: 0.9, snippet: "a" },
			{ start: 60, end: 70, p: 0.5, snippet: "c" },
		]);
	});
});

describe("jfind tree", () => {
	it("stops collecting an oversized tree and reports partial coverage", async () => {
		await using dir = await TempDir.create("jfind-scan-cap-");
		for (let i = 0; i < 128; i++) {
			await Bun.write(dir.join(`file-${String(i).padStart(3, "0")}.ts`), "export const needle = true;\n");
		}
		let hitLimit = false;
		const entries = await jfindTree.listFiles(
			{ path: dir.path(), type: "directory" },
			{
				includeHidden: false,
				filesystem: urlFs(dir.path()).shellFilesystem(),
				maxScanEntries: 32,
				maxScanBytes: 1024 * 1024,
				onScanLimit: () => {
					hitLimit = true;
				},
			},
		);
		expect(hitLimit).toBe(true);
		expect(entries.length).toBeGreaterThan(0);
		expect(entries.length).toBeLessThanOrEqual(32);
	});

	it("cancels an active bounded listing through the real native filesystem bridge", async () => {
		await using dir = await TempDir.create("jfind-native-cancel-");
		const entered = Promise.withResolvers<void>();
		const released = Promise.withResolvers<void>();
		const controller = new AbortController();
		const started = performance.now();
		try {
			const listing = jfindTree.listFiles(
				{ path: "skill://bounded-scan", type: "directory" },
				{
					includeHidden: false,
					filesystem: {
						nativeLocalPaths: true,
						handler: async () => {
							entered.resolve();
							await released.promise;
							return { local: dir.path() };
						},
					},
					maxScanEntries: 32,
					maxScanBytes: 1024,
					timeoutMs: 2_000,
					signal: controller.signal,
				},
			);
			const outcome = listing.catch(error => error);
			await entered.promise;
			controller.abort();
			expect(await outcome).toMatchObject({ name: "AbortError" });
			expect(performance.now() - started).toBeLessThan(2_000);
		} finally {
			released.resolve();
		}
	});

	it("does not spend the scan budget on files jfind never searches", async () => {
		await using dir = await TempDir.create("jfind-scan-ineligible-");
		// Ineligible weight: far more entries than the cap and more bytes than the byte cap.
		for (let i = 0; i < 64; i++) await Bun.write(dir.join(`asset-${i}.png`), "x");
		await Bun.write(dir.join("model.safetensors"), "x".repeat(2 * 1024 * 1024));
		await Bun.write(dir.join("keep.ts"), "export const needle = true;\n");
		let hitLimit = false;
		const entries = await jfindTree.listFiles(
			{ path: dir.path(), type: "directory" },
			{
				includeHidden: false,
				filesystem: urlFs(dir.path()).shellFilesystem(),
				maxScanEntries: 8,
				maxScanBytes: 1024 * 1024,
				onScanLimit: () => {
					hitLimit = true;
				},
			},
		);
		expect(hitLimit).toBe(false);
		expect(entries.map(entry => entry.rel)).toEqual(["keep.ts"]);
		const index = await grepIndex(dir.path(), ["needle"], {
			includeHidden: false,
			filesystem: urlFs(dir.path()).shellFilesystem(),
			maxScanFiles: 2,
			maxScanBytes: 1024 * 1024,
			exclude: jfindTree.INELIGIBLE_DIR_GLOBS,
			excludeFiles: jfindTree.INELIGIBLE_FILE_GLOBS,
		});
		expect(index.partial).toBeUndefined();
		expect([...index.perFileKw.keys()]).toEqual(["keep.ts"]);
	});

	it("keeps directories matching binary extensions searchable", async () => {
		await using dir = await TempDir.create("jfind-dir-ext-");
		await Bun.write(dir.join("fixtures/archive.zip"), "needle\n");
		await Bun.write(dir.join("fixtures/unpacked.zip/main.ts"), "export const needle = true;\n");
		const filesystem = urlFs(dir.path()).shellFilesystem();
		const entries = await jfindTree.listFiles(
			{ path: dir.path(), type: "directory" },
			{
				includeHidden: false,
				filesystem,
				maxScanEntries: 16,
				maxScanBytes: 1024 * 1024,
			},
		);
		expect(entries.map(entry => entry.rel)).toEqual(["fixtures/unpacked.zip/main.ts"]);
		const index = await grepIndex(dir.path(), ["needle"], {
			includeHidden: false,
			filesystem,
			maxScanFiles: 16,
			maxScanBytes: 1024 * 1024,
			exclude: jfindTree.INELIGIBLE_DIR_GLOBS,
			excludeFiles: jfindTree.INELIGIBLE_FILE_GLOBS,
		});
		expect([...index.perFileKw.keys()]).toEqual(["fixtures/unpacked.zip/main.ts"]);
	});

	it("never lists credential material but keeps committed env templates", () => {
		for (const [rel, size, hidden, eligible] of [
			[".env", 10, true, false],
			["deploy/.env.production", 10, true, false],
			[".env.example", 10, true, true],
			["certs/server.PEM", 10, true, false],
			["node_modules/x/index.js", 10, true, false],
			[".github/ci.yml", 10, false, false],
			[".github/ci.yml", 10, true, true],
			["src/empty.ts", 0, true, false],
		] as const) {
			expect(jfindTree.eligibleFile(rel, size, hidden)).toBe(eligible);
		}
	});

	it("renders the judge-facing tree with the question tag before each name", () => {
		const entries = [
			{ path: "/r/src/a/b/one.rs", rel: "src/a/b/one.rs", size: 2048 },
			{ path: "/r/README.md", rel: "README.md", size: 12 },
			{ path: "/r/src/two.rs", rel: "src/two.rs", size: 3 * 1024 * 1024 },
		];
		expect(jfindTree.renderTree(entries, i => `e${String(i).padStart(3, "0")}`)).toBe(
			[
				"# e001 README.md (12 B)",
				"",
				"# src/",
				"## e002 two.rs (3.0 MB)",
				"",
				"## a/b/",
				"### e000 one.rs (2.0 KB)",
				"",
			].join("\n"),
		);
	});
});

describe("jfind readText and lexical index", () => {
	it("rejects binaries and trims a truncated read to the last full line", async () => {
		const dir = await tree({
			"bin.dat": new Uint8Array([0x41, 0x00, 0x42]),
			"text.txt": "first line\nsecond line\nthird",
		});
		const filesystem = urlFs(dir);
		await expect(readText(filesystem, path.join(dir, "bin.dat"), 100)).rejects.toBeInstanceOf(ReadTextError);
		expect(await readText(filesystem, path.join(dir, "text.txt"), 16)).toEqual({
			text: "first line\n",
			bytes: 11,
			truncated: true,
		});
		expect((await readText(filesystem, path.join(dir, "text.txt"), 100)).truncated).toBe(false);
	});

	it("counts keyword occurrences case-insensitively over every streamed matching line", async () => {
		// Far more matching lines than one streamed batch carries.
		const dir = await tree({
			"dense.txt": "ΣΊΣΥΦΟΣ Service_Tier service_tier\n".repeat(3_000),
			"other.txt": "SERVICE_TIER\nunrelated\n",
		});
		const index = await grepIndex(dir, ["Σίσυφος", "service_tier"], {
			includeHidden: false,
			filesystem: urlFs(dir).shellFilesystem(),
		});
		expect(index.filesScanned).toBe(2);
		expect(Object.fromEntries(index.perFileKw)).toEqual({ "dense.txt": [3_000, 6_000], "other.txt": [0, 1] });
	});
});

/** Judge that answers every noul from `answer(request, key)` and records concurrency. */
class FakeJudge implements Judge {
	readonly label = "fake";
	inFlight = 0;
	peak = 0;
	requests: JudgmentRequest[] = [];
	constructor(readonly answer: (request: JudgmentRequest, key: string) => number | Error) {}

	async judge<Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> {
		this.requests.push(request);
		this.inFlight++;
		this.peak = Math.max(this.peak, this.inFlight);
		try {
			// Yield once so sibling workers of the dispatcher overlap this call.
			await Promise.resolve();
			const answers: Record<string, NoulAnswer> = {};
			for (const key in request.questions) {
				const value = this.answer(request, key);
				if (value instanceof Error) throw value;
				answers[key] = { type: "noul", noul: value };
			}
			return {
				api: "typesafe",
				provider: "fake",
				model: "fake",
				answers: answers as JudgmentResult<Q>["answers"],
				usage: tokenUsage(100, 0, 0.001),
			};
		} finally {
			this.inFlight--;
		}
	}
}

function stateOf(request: JudgmentRequest): Record<string, unknown> {
	return request.state as Record<string, unknown>;
}

/** Which cascade wave a request belongs to: filename ranking, sketch routing, or passage verification. */
function waveOf(request: JudgmentRequest): "tree" | "files" | "file" {
	const state = stateOf(request);
	return "tree" in state ? "tree" : "files" in state ? "files" : "file";
}

const countWave = (judge: FakeJudge, wave: "tree" | "files" | "file") =>
	judge.requests.filter(request => waveOf(request) === wave).length;

function cascade(dir: string, options: Partial<CascadeOptions> & Pick<CascadeOptions, "judge">) {
	return runCascade({
		root: { path: dir, type: "directory" },
		filesystem: urlFs(dir),
		query: "token parsing",
		extraKeywords: [],
		includeHidden: false,
		...options,
	});
}

const RETRY_FILES = {
	"src/retry.ts": Array.from({ length: 600 }, (_, i) =>
		i === 250 ? "function retryBudget() { return attempts * 2; } // retry" : `const noise${i} = ${i};`,
	).join("\n"),
	"src/other.ts": "export const unrelated = 1;\n",
};

/** Routes `retry.ts` by name and the `retryBudget` sketch onward; `verify` scores verification passages. */
function retryRouting(verify: (passage: string) => number) {
	return (request: JudgmentRequest, key: string) => {
		const state = stateOf(request);
		if ("tree" in state) return String(state.tree).includes(`${key} retry.ts`) ? 0.9 : 0.1;
		if ("files" in state) {
			return (state.passages as Record<string, [string, string]>)[key]![1].includes("retryBudget") ? 0.8 : 0.2;
		}
		return verify((state.passages as Record<string, string>)[key]!);
	};
}

const retryQuery = { query: "how is the retry budget computed?", extraKeywords: ["attempts"] };

function findTool(cwd: string, settings: Record<string, unknown> = {}, modelRegistry?: ModelRegistry): FindTool {
	return new FindTool({
		cwd,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated({ "find.enabled": "on", ...settings }),
		modelRegistry: modelRegistry ?? (new ModelRegistry(createInMemoryAuthStorage()) as never),
	});
}

async function spotlightFindSettings(cwd: string, find?: boolean): Promise<Settings> {
	const agentDir = path.join(cwd, ".agent");
	const findLine = find === undefined ? "" : `      find: ${find}\n`;
	await Bun.write(path.join(agentDir, "config.yml"), `spotlight:\n   experiment:\n      enabled: true\n${findLine}`);
	return Settings.loadReadOnly({ cwd, agentDir, overrides: { "find.enabled": "on" } });
}

const firstText = (result: { content: Array<{ type: string; text?: string }> }) =>
	result.content[0]?.type === "text" ? (result.content[0].text ?? "") : "";

describe("jfind cascade", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("degrades to partial coverage when the native listing or grep hits a scan cap", async () => {
		await using dir = await TempDir.create("jfind-partial-");
		await Bun.write(dir.join("alpha.ts"), "export const needle = 1;\n");
		const globSpy = vi.spyOn(natives, "glob").mockResolvedValue({
			matches: [{ path: "alpha.ts", fileType: natives.FileType.File, size: 25 }],
			totalMatches: 1,
			scanLimitReached: true,
		});
		const grepSpy = vi.spyOn(natives, "grep").mockImplementation(async options => {
			options.onMatches?.([{ path: "alpha.ts", lineNumber: 1, line: "export const needle = 1;" }]);
			return {
				matches: [],
				totalMatches: 1,
				filesWithMatches: 1,
				filesSearched: 1,
				scanLimitReached: true,
			};
		});
		try {
			const result = await runCascade({
				root: { path: dir.path(), type: "directory" },
				filesystem: urlFs(dir.path()),
				query: "needle",
				extraKeywords: [],
				judge: new FakeJudge(() => 0.9),
				includeHidden: false,
			});
			expect(result.stats.listed).toBe(1);
			expect(result.stats.failures.some(msg => msg.startsWith("lexical scan:"))).toBe(true);
		} finally {
			globSpy.mockRestore();
			grepSpy.mockRestore();
		}
	});

	it("runs listing and grep in parallel and aborts the sibling on fatal error", async () => {
		const failure = new Error("listing failed");
		const grepStarted = Promise.withResolvers<void>();
		let grepAborted = false;
		const grepSpy = vi.spyOn(natives, "grep").mockImplementation(options => {
			grepStarted.resolve();
			const scan = Promise.withResolvers<never>();
			const signal = options.signal instanceof AbortSignal ? options.signal : undefined;
			if (signal?.aborted) {
				grepAborted = true;
				scan.reject(signal.reason);
			} else if (signal) {
				signal.addEventListener(
					"abort",
					() => {
						grepAborted = true;
						scan.reject(signal.reason);
					},
					{ once: true },
				);
			}
			return scan.promise;
		});
		const globSpy = vi.spyOn(natives, "glob").mockImplementation(async () => {
			await grepStarted.promise;
			throw failure;
		});
		try {
			await expect(
				runCascade({
					root: { path: "/unused", type: "directory" },
					filesystem: urlFs("/unused"),
					query: "find the target",
					extraKeywords: [],
					judge: new FakeJudge(() => 0.5),
					includeHidden: false,
				}),
			).rejects.toBe(failure);
			expect(grepAborted).toBe(true);
		} finally {
			globSpy.mockRestore();
			grepSpy.mockRestore();
		}
	});

	it("propagates parent cancellation to both parallel native scans", async () => {
		const parent = new AbortController();
		const reason = new Error("parent cancelled");
		const globStarted = Promise.withResolvers<void>();
		const grepStarted = Promise.withResolvers<void>();
		const waitForAbort = (started: PromiseWithResolvers<void>, rawSignal: unknown) => {
			started.resolve();
			const scan = Promise.withResolvers<never>();
			const signal = rawSignal instanceof AbortSignal ? rawSignal : undefined;
			if (signal?.aborted) scan.reject(signal.reason);
			else signal?.addEventListener("abort", () => scan.reject(signal.reason), { once: true });
			return scan.promise;
		};
		const globSpy = vi
			.spyOn(natives, "glob")
			.mockImplementation(options => waitForAbort(globStarted, options.signal));
		const grepSpy = vi
			.spyOn(natives, "grep")
			.mockImplementation(options => waitForAbort(grepStarted, options.signal));
		try {
			const search = runCascade({
				root: { path: "/unused", type: "directory" },
				filesystem: urlFs("/unused"),
				query: "find the target",
				extraKeywords: [],
				judge: new FakeJudge(() => 0.5),
				includeHidden: false,
				signal: parent.signal,
			});
			await Promise.all([globStarted.promise, grepStarted.promise]);
			parent.abort(reason);
			expect(await search.catch(error => error)).toBe(reason);
		} finally {
			globSpy.mockRestore();
			grepSpy.mockRestore();
		}
	});

	it("verifies only sketched passages, reports merged ranges, and runs waves in parallel", async () => {
		// 72 files, so two 64-question filename batches (> 128 would be truncated).
		const files: Record<string, string> = { ...RETRY_FILES };
		for (let i = 0; i < 70; i++) files[`pkg/filler${i}.ts`] = `export const filler${i} = ${i};\n`;
		const dir = await tree(files);
		const judge = new FakeJudge(retryRouting(passage => (passage.includes("retryBudget") ? 0.95 : 0.3)));
		const result = await cascade(dir, { ...retryQuery, judge });

		expect(result.keywords).toEqual(["retry", "budget", "comput", "attempts"]);
		expect(result.hits.map(hit => hit.rel)).toEqual(["src/retry.ts"]);
		const hit = result.hits[0]!;
		expect(hit.nameScore).toBe(0.9);
		expect(hit.contentScore).toBe(0.95);
		expect(hit.ranges).toHaveLength(1);
		expect(hit.ranges[0]!.start).toBeLessThanOrEqual(251);
		expect(hit.ranges[0]!.end).toBeGreaterThanOrEqual(251);
		expect(hit.ranges[0]!.snippet).toBe("const noise0 = 0;");

		// Wave 1 judged every listed file by name; wave 3 verified only the routed sketch.
		expect(countWave(judge, "tree")).toBe(2);
		const verify = judge.requests.filter(request => waveOf(request) === "file");
		expect(verify).toHaveLength(1);
		expect(Object.keys(verify[0]!.questions)).toEqual(["p00"]);
		expect(result.stats).toMatchObject({ judged: 72, failed: 0, failures: [] });
		expect(result.coverage).toBe("complete");
		expect(judge.peak).toBeGreaterThan(1);
	});

	it("verifies with verifyJudge and routes filenames and sketches with judge", async () => {
		const dir = await tree(RETRY_FILES);
		const judge = new FakeJudge(retryRouting(() => 0.3));
		const verifyJudge = new FakeJudge(retryRouting(passage => (passage.includes("retryBudget") ? 0.95 : 0.05)));
		const result = await cascade(dir, { ...retryQuery, judge, verifyJudge });

		expect(result.hits.map(hit => hit.rel)).toEqual(["src/retry.ts"]);
		expect(result.hits[0]!.contentScore).toBe(0.95);
		expect(countWave(judge, "tree")).toBeGreaterThan(0);
		expect(countWave(judge, "files")).toBeGreaterThan(0);
		expect(countWave(judge, "file")).toBe(0);
		expect(verifyJudge.requests.length).toBeGreaterThan(0);
		expect(countWave(verifyJudge, "file")).toBe(verifyJudge.requests.length);
		expect(result.stats.requests).toBe(judge.requests.length + verifyJudge.requests.length);
		expect(result.stats.inputTokens).toBe(100 * result.stats.requests);
		expect(result.coverage).toBe("complete");
	});

	it("a failing verifyJudge degrades coverage without retrying verification on judge", async () => {
		const dir = await tree(RETRY_FILES);
		const judge = new FakeJudge(retryRouting(() => 0.3));
		const verifyJudge = new FakeJudge(() => new Error("verifier down"));
		const result = await cascade(dir, { ...retryQuery, judge, verifyJudge });

		expect(result.hits).toEqual([]);
		expect(verifyJudge.requests.length).toBeGreaterThan(0);
		expect(result.stats.failed).toBe(verifyJudge.requests.length);
		expect(result.coverage).toBe("partial");
		expect(result.stats.failures).toContain("verification: verifier down");
		expect(countWave(judge, "file")).toBe(0);
	});

	it("routes sketches onward when their judgment fails, counting unusable answers apart from failed requests", async () => {
		const dir = await tree({ "a.ts": "export function parseToken() { return 1; }\n" });
		const failing = await cascade(dir, {
			judge: new FakeJudge(request => (waveOf(request) === "files" ? new Error("sketch backend down") : 0.7)),
		});
		expect(failing.hits.map(hit => hit.rel)).toEqual(["a.ts"]);
		expect(failing.stats.failed).toBe(1);
		expect(failing.coverage).toBe("partial");
		expect(failing.stats.failures).toEqual(["sketches: sketch backend down"]);

		const garbled = await cascade(dir, {
			judge: new FakeJudge(request => {
				const wave = waveOf(request);
				return wave === "tree" ? Number.NaN : wave === "files" ? new Error("sketch backend down") : 0.7;
			}),
		});
		// One filename request answered with garbage, one sketch request threw, one verification succeeded.
		expect(garbled.stats).toMatchObject({ requests: 3, failed: 1, unanswered: 1, judged: 0, filesVerified: 1 });
		expect(garbled.coverage).toBe("partial");
		expect(garbled.hits.map(hit => hit.rel)).toEqual(["a.ts"]);
	});

	it("reports unavailable with fair literal fallback rows, not an empty result, when every judge request fails", async () => {
		const dense = Array.from({ length: 50 }, (_, i) => `export const refreshToken${i} = ${i};`).join("\n");
		const source = "\t  return\trefreshToken(); \t";
		const single = await tree({ "auth.ts": `${source}\n` });
		const crowded = await tree({
			"dense.ts": `${dense}\n`,
			"sparse.ts": "export function refreshToken() { return 1; }\n",
		});
		vi.spyOn(ChainJudge.prototype, "judge").mockRejectedValue(new Error("402 billing account rejected"));
		const search = (dir: string) =>
			findTool(dir, {}, {} as never).execute("x", { query: "token refresh", grep_keywords: ["refreshToken"] });

		const result = await search(single);
		expect(result.isError).toBe(true);
		expect(result.details?.coverage).toBe("unavailable");
		expect(result.details?.stats.failed).toBe(result.details?.stats.requests);
		const text = firstText(result);
		expect(text).toStartWith('find unavailable for "token refresh"');
		expect(text).not.toContain("no hits");
		expect(result.details?.lexicalFallback).toEqual([{ rel: "auth.ts", line: 1, snippet: source }]);
		expect(text).toContain("unranked literal keyword matches (not semantically judged):");
		expect(text).toContain(`auth.ts:1  ${source}`);

		// 51 matching lines across two files fill the 20-row cap, and both files contribute.
		const fallback = (await search(crowded)).details?.lexicalFallback ?? [];
		expect(fallback).toHaveLength(20);
		expect(new Set(fallback.map(match => match.rel))).toEqual(new Set(["dense.ts", "sparse.ts"]));
	});

	it("keeps an empty result complete when the judge answered and nothing matched", async () => {
		const dir = await tree({ "a.ts": "export const unrelated = 1;\n" });
		const result = await cascade(dir, { judge: new FakeJudge(() => 0.05) });
		expect(result.hits).toEqual([]);
		expect(result.coverage).toBe("complete");
	});

	/** Cascades over `body` as one explicitly named file; verification hits passages naming the owner. */
	async function namedFile(body: string, spotlight?: CascadeSpotlight) {
		const dir = await tree({ "authority.md": body });
		const judge = new FakeJudge((request, key) =>
			waveOf(request) === "file" &&
			(stateOf(request).passages as Record<string, string>)[key]!.includes("Production Planning team")
				? 0.9
				: 0.1,
		);
		const search = runCascade({
			root: { path: path.join(dir, "authority.md"), type: "file", size: Buffer.byteLength(body) },
			filesystem: urlFs(dir),
			query: "who is in charge of the quarterly rollout?",
			extraKeywords: [],
			judge,
			spotlight,
			includeHidden: false,
		});
		return { judge, search };
	}

	it("verifies every passage of an explicitly named file, so one deep in it is found without sketches", async () => {
		// 30 one-line windows; the answer sits in the last, far past a directory file's window share.
		const body = Array.from({ length: 30 }, (_, i) =>
			i === 29 ? "The Production Planning team signs off on the release." : `section ${i}: ${"x".repeat(4090)}`,
		).join("\n");
		const { spotlight, requests } = fakeSpotlight(() => []);
		const { judge, search } = await namedFile(body, spotlight);
		const result = await search;
		expect(requests).toHaveLength(0);
		expect(result.hits).toHaveLength(1);
		expect(result.hits[0]!.contentScore).toBe(0.9);
		expect(judge.requests.every(request => waveOf(request) === "file")).toBe(true);
	});

	it.each([
		{
			name: "too many passages",
			body: Array.from({ length: 60 }, (_, i) => `section ${i}: ${"x".repeat(4090)}`).join("\n"),
			error: "60 passages exceed the 40-passage budget",
		},
		{
			name: "a line past the passage limit",
			body: `short\n${"y".repeat(9000)}\n`,
			error: "a line exceeds the 8.0KB passage limit",
		},
		{ name: "past the read limit", body: "line of text\n".repeat(30_000), error: "read limit" },
	])("refuses an explicitly named file with $name instead of reporting a partial miss", async ({ body, error }) => {
		const { judge, search } = await namedFile(body);
		await expect(search).rejects.toThrow(error);
		expect(judge.requests).toHaveLength(0);
	});

	it("keeps only files whose best verified passage reaches the caller's threshold", async () => {
		const dir = await tree({
			"src/parse.ts": 'export function parseToken(text: string) { return text.split("."); }\n',
			"src/use.ts": 'import { parseToken } from "./parse";\nexport const parts = parseToken("a.b");\n',
		});
		// Every name and sketch routes onward. Verification scores the definition 0.9 and the caller 0.3.
		const judge = new FakeJudge((request, key) => {
			if (waveOf(request) !== "file") return 0.9;
			const passage = (stateOf(request).passages as Record<string, string>)[key]!;
			return passage.includes("export function parseToken") ? 0.9 : 0.3;
		});
		const search = (threshold?: number) =>
			cascade(dir, { query: "where is the token parser defined?", extraKeywords: ["parseToken"], judge, threshold });

		const permissive = await search();
		expect(permissive.threshold).toBe(0.2);
		expect(permissive.hits.map(hit => hit.rel)).toEqual(["src/parse.ts", "src/use.ts"]);
		const strict = await search(0.5);
		expect(strict.threshold).toBe(0.5);
		expect(strict.hits.map(hit => hit.rel)).toEqual(["src/parse.ts"]);
	});

	it("rejects find.hitThreshold and find.timeoutMs values that are text or out of bounds", () => {
		for (const value of ["0.5", 0]) {
			expect(() => Settings.isolated({ "find.hitThreshold": value })).toThrow("Invalid find.hitThreshold");
		}
		for (const value of ["60000", 0, 600_001]) {
			expect(() => Settings.isolated({ "find.timeoutMs": value })).toThrow("Invalid find.timeoutMs");
		}
	});

	it("resolves URL scopes in place and rejects unknown docs, range selectors, http URLs, and lists", async () => {
		const filesystem = urlFs(process.cwd());
		const resolve = (scope: string) => jfindTree.resolveSearchRoot(filesystem, scope, process.cwd());
		expect(await resolve("omp://")).toEqual({ path: "omp://", type: "directory" });
		expect(await resolve("omp://tools/read.md")).toMatchObject({ path: "omp://tools/read.md", type: "file" });
		for (const [scope, error] of [
			["omp://nope.md", "Path not found: omp://nope.md"],
			["omp://tools/read.md:1-10", "line-range selectors are not supported"],
			["https://github.com/a/b", "not http(s) URLs: https://github.com/a/b"],
			["src;test", "find takes one path, not a `;` list: src;test"],
		] as const) {
			await expect(resolve(scope)).rejects.toThrow(error);
		}
	});

	it("searches a single omp doc, or the whole omp root, in place and reports hits as doc URLs", async () => {
		const filesystem = urlFs(process.cwd());
		const query = { query: "read the contents of a file by path", extraKeywords: ["read"] };

		const single = await jfindTree.resolveSearchRoot(filesystem, "omp://tools/read.md", process.cwd());
		const one = await runCascade({
			root: single,
			filesystem,
			...query,
			judge: new FakeJudge(() => 0.9),
			includeHidden: false,
		});
		expect(one.stats.listed).toBe(1);
		expect(one.hits.map(hit => resolveSearchResultPath(single.path, hit.rel))).toEqual(["omp://tools/read.md"]);

		const docs = new Set(((await InternalUrlRouter.instance().complete("omp", "")) ?? []).map(entry => entry.value));
		const root = await jfindTree.resolveSearchRoot(filesystem, "omp://", process.cwd());
		const judge = new FakeJudge((request, key) => {
			const state = stateOf(request);
			if ("tree" in state) return String(state.tree).includes(`${key} read.md`) ? 0.9 : 0.1;
			if ("files" in state) {
				const [fileKey] = (state.passages as Record<string, [string, string]>)[key]!;
				return (state.files as Record<string, string>)[fileKey] === "tools/read.md" ? 0.9 : 0.1;
			}
			return state.file === "tools/read.md" ? 0.95 : 0.1;
		});
		const all = await runCascade({ root, filesystem, ...query, judge, includeHidden: false });
		expect(all.stats.listed).toBe(docs.size);
		expect(all.hits.map(hit => resolveSearchResultPath(root.path, hit.rel))).toEqual(["omp://tools/read.md"]);
	});

	it("rejects a missing scope path or a line selector before spending any judgment", async () => {
		const tool = findTool(await tree({ "a.ts": "export const a = 1;\n" }), {}, undefined);
		await expect(tool.execute("x", { query: "anything", grep_keywords: [], path: "nope" })).rejects.toThrow(
			"Path not found: nope",
		);
		await expect(
			tool.execute("x", { query: "anything", grep_keywords: [], path: "omp://tools/read.md:1-10" }),
		).rejects.toThrow("line-range selectors are not supported");
	});

	it("stops promptly when aborted mid-wave", async () => {
		const dir = await tree({ "a.ts": "export const a = 1;\n" });
		const controller = new AbortController();
		const judge = new FakeJudge(() => {
			controller.abort();
			return 0.5;
		});
		await expect(cascade(dir, { query: "anything at all", judge, signal: controller.signal })).rejects.toThrow(
			"Operation aborted",
		);
	});

	/** `find`'s wall-clock budget (`find.timeoutMs`) as a controller the test fires. */
	function stubDeadline(budgetMs = cfgFindTimeoutMs.default): AbortController {
		const deadline = new AbortController();
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => (ms === budgetMs ? deadline.signal : realTimeout(ms)));
		return deadline;
	}

	const macrotask = () => {
		const tick = Promise.withResolvers<void>();
		setImmediate(tick.resolve);
		return tick.promise;
	};

	function stubPhaseTimeout() {
		let phase: AbortController;
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			phase = new AbortController();
			return phase.signal;
		});
		return () => phase.abort();
	}

	it("keeps streamed keyword counts when a stalled scan reaches its share of the deadline", async () => {
		const dir = await fillerTree();
		const expire = stubPhaseTimeout();
		const finish = Promise.withResolvers<void>();
		vi.spyOn(natives, "grep").mockImplementation(async options => {
			options.onMatches!([{ path: fillerName(29), lineNumber: 1, line: "token" }]);
			await Promise.resolve();
			expire();
			options.onMatches!([{ path: fillerName(28), lineNumber: 1, line: "token token" }]);
			// Ignore cancellation until verification has finished, then deliver one last batch.
			await finish.promise;
			options.onMatches!([{ path: fillerName(27), lineNumber: 1, line: "token" }]);
			throw new Error("scan cancelled");
		});
		const result = await cascade(dir, {
			judge: new FakeJudge(request => (stateOf(request).file === fillerName(29) ? 1 : 0.5)),
			deadline: new AbortController().signal,
			deadlineAt: performance.now() + 20_000,
		});
		finish.resolve();
		await macrotask();
		expect(result.coverage).toBe("partial");
		expect(result.ranking.read[0]).toBe(fillerName(29));
		expect(result.hits[0]?.rel).toBe(fillerName(29));
		expect(result.stats.failed).toBe(0);
	});

	it.each(["tree", "files"])("reserves verification time when %s ranking stalls", async wave => {
		const dir = await tree({ "token.ts": "export const token = 1;\n" });
		const expire = stubPhaseTimeout();
		const deadline = new AbortController();
		const answers = new FakeJudge(request => {
			if (waveOf(request) !== wave) return 0.9;
			// A judge that ignores cancellation must not veto a later verification.
			expire();
			return 0;
		});
		const result = await cascade(dir, {
			judge: answers,
			deadline: deadline.signal,
			deadlineAt: performance.now() + 20_000,
		});
		expect(result.hits.map(hit => hit.rel)).toEqual(["token.ts"]);
		expect(result.coverage).toBe("partial");
		expect(result.stats).toMatchObject({ failed: 0, expired: 1 });
		expect(result.timeout).toBeUndefined();
	});

	it("skips sketch routing when no filename batch answers in time, leaving verification the rest", async () => {
		const dir = await tree({ "token.ts": "export const token = 1;\n", "parse.ts": "export const tokenParse = 2;\n" });
		const expire = stubPhaseTimeout();
		const answers = new FakeJudge(request => {
			if (waveOf(request) === "tree") expire();
			return 0.9;
		});
		const result = await cascade(dir, {
			judge: answers,
			deadline: new AbortController().signal,
			deadlineAt: performance.now() + 20_000,
		});
		expect(countWave(answers, "files")).toBe(0);
		expect(result.hits.map(hit => hit.rel).sort()).toEqual(["parse.ts", "token.ts"]);
		expect(result.stats.failures).toContain("sketches: skipped: the judge answered no filename batch in time");
	});

	it("shares judge request slots across concurrent searches", async () => {
		const dir = await fillerTree();
		const judge = new FakeJudge(() => 0.9);
		const slots = new Semaphore(3);
		const results = await Promise.all([cascade(dir, { judge, slots }), cascade(dir, { judge, slots })]);
		expect(judge.peak).toBe(3);
		for (const result of results) expect(result.coverage).toBe("complete");
	});

	/** Only the named file can finish before the deadline, and only if it gets a worker immediately. */
	function verifyBeforeDeadline(dir: string, judge: Judge, fastFile: string) {
		const deadline = new AbortController();
		const verifyJudge = new FakeJudge(() => 1);
		const verify = verifyJudge.judge.bind(verifyJudge);
		vi.spyOn(verifyJudge, "judge").mockImplementation(async request => {
			if (stateOf(request).file === fastFile) return verify(request);
			await macrotask();
			deadline.abort();
			throw new Error("interrupted");
		});
		return cascade(dir, { judge, verifyJudge, deadline: deadline.signal });
	}

	it("verifies a strong match before weaker batches from the top file occupy all 16 workers", async () => {
		// Eight batches from large.ts would put the ninth other file in slot 17.
		const padding = "x".repeat(4096);
		const files: Record<string, string> = { "large.ts": `${padding}\n`.repeat(23) + `best${padding}` };
		for (let i = 0; i < 9; i++) files[fillerName(i)] = "strong";
		const judge = new FakeJudge((request, key) => {
			if (waveOf(request) === "tree") return 0.5;
			const [, text] = (stateOf(request).passages as Record<string, [string, string]>)[key]!;
			if (text.includes("best")) return 0.99;
			return text.includes("strong") ? 0.9 : 0.45;
		});
		const result = await verifyBeforeDeadline(await tree(files), judge, fillerName(8));
		expect(result.hits.map(hit => hit.rel)).toEqual([fillerName(8)]);
		expect(result.timeout).toEqual({ verified: 1, passages: 33 });
	});

	it("verifies strong sketches before an unanswered batch can exhaust the deadline or passage cap", async () => {
		// 60 windows. The first 46 lose their sketch request, including the first 15 files.
		const files: Record<string, string> = {};
		for (let i = 0; i < 20; i++) files[fillerName(i)] = `${"x".repeat(4095)}\n`.repeat(3);
		const dir = await tree(files);
		const judge = new FakeJudge((request, key) => {
			if (waveOf(request) === "tree") return 0.5;
			const state = stateOf(request);
			const names = state.files as Record<string, string>;
			if (names.f0) return new Error("sketch batch lost");
			const [id] = (state.passages as Record<string, [string, string]>)[key]!;
			return names[id] === fillerName(19) ? 0.95 : 0.6;
		});
		const result = await verifyBeforeDeadline(dir, judge, fillerName(19));
		expect(result.hits.map(hit => hit.rel)).toEqual([fillerName(19)]);
		expect(result.timeout).toEqual({ verified: 3, passages: 40 });
	});

	it("returns the hits verified before find's deadline, marked partial", async () => {
		const dir = await tree({
			"a.ts": "export function refreshToken() { return 1; }\n",
			"b.ts": "export function renewToken() { return 2; }\n",
			"c.ts": "export function rotateToken() { return 3; }\n",
		});
		const deadline = stubDeadline();
		const answers = new FakeJudge(() => 0.9);
		const aVerified = Promise.withResolvers<void>();
		const late = Promise.withResolvers<void>();
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
			const file = stateOf(request).file;
			if (file === "b.ts") {
				// The deadline fires once a.ts's verification has settled, while b.ts's is in flight.
				await aVerified.promise;
				await macrotask();
				deadline.abort();
				throw new Error("request aborted");
			}
			// c.ts's judge ignores the abort and answers only after the call returned.
			if (file === "c.ts") await late.promise;
			const result = await answers.judge(request);
			if (file === "a.ts") aVerified.resolve();
			return result;
		});
		const result = await findTool(dir).execute("x", { query: "token refresh", grep_keywords: [] });
		expect(result.details?.hits.map(hit => hit.rel)).toEqual(["a.ts"]);
		expect(result.details?.coverage).toBe("partial");
		expect(result.details?.timeout).toEqual({ verified: 1, passages: 3 });
		const text = firstText(result);
		expect(text).toContain("1 of 3 passages verified");
		expect(text).toContain("Narrow `path`");
		const stats = structuredClone(result.details?.stats);
		late.resolve();
		await macrotask();
		expect(result.details?.stats).toEqual(stats);
	});

	it("names the interrupted phase and returns literal matches when find's deadline fires before anything is verified", async () => {
		const dir = await tree({ "a.ts": "export function refreshToken() { return 1; }\n" });
		const deadline = stubDeadline(90_000);
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async () => {
			deadline.abort();
			throw new Error("request aborted");
		});
		const result = await findTool(dir, { "find.timeoutMs": 90_000 }).execute("x", {
			query: "token refresh",
			grep_keywords: [],
		});
		expect(result.details?.timeout).toEqual({ verified: 0, passages: 0 });
		expect(result.details?.lexicalFallback).toEqual([
			{ rel: "a.ts", line: 1, snippet: "export function refreshToken() { return 1; }" },
		]);
		const text = firstText(result);
		expect(text).toContain(
			`timed out after ${formatDuration(90_000)} at "filename ranking 0/1", before any passage was verified`,
		);
		expect(text).toContain("unranked literal keyword matches (not semantically judged):");
	});

	it("reports a judge too slow for every wave as a timeout, not as failed requests", async () => {
		const dir = await tree({ "a.ts": "export function refreshToken() { return 1; }\n" });
		const deadline = new AbortController();
		const waves: AbortController[] = [];
		const realTimeout = AbortSignal.timeout.bind(AbortSignal);
		vi.spyOn(AbortSignal, "timeout").mockImplementation(ms => {
			if (ms === 90_000) return deadline.signal;
			const wave = new AbortController();
			waves.push(wave);
			return ms > 1_000 ? wave.signal : realTimeout(ms);
		});
		// The judge never answers: filename ranking's time share runs out (so sketch routing is skipped),
		// then find's deadline fires during verification.
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(async request => {
			if (waveOf(request) === "file") deadline.abort();
			else waves.at(-1)!.abort();
			throw new Error("request aborted");
		});
		const result = await findTool(dir, { "find.timeoutMs": 90_000 }).execute("x", {
			query: "token refresh",
			grep_keywords: [],
		});
		expect(result.details?.coverage).toBe("partial");
		expect(result.details?.stats).toMatchObject({ requests: 1, failed: 0, expired: 1 });
		expect(result.details?.timeout).toEqual({ verified: 0, passages: 1 });
		const text = firstText(result);
		expect(text).toContain("before any passage was verified (the judge answered no request in time)");
		expect(text).not.toContain("judge requests failed");
		expect(text).toContain("unranked literal keyword matches (not semantically judged):");
	});

	it("rejects a caller abort during verification even when the deadline fired too", async () => {
		const dir = await tree({ "a.ts": "export function refreshToken() { return 1; }\n" });
		const caller = new AbortController();
		const deadline = new AbortController();
		const judge = new FakeJudge(request => {
			if (waveOf(request) !== "file") return 0.9;
			caller.abort();
			deadline.abort();
			return new Error("request aborted");
		});
		const error = await rejectionOf(
			cascade(dir, { query: "token refresh", judge, signal: caller.signal, deadline: deadline.signal }),
		);
		expect(error).toBeInstanceOf(ToolAbortError);
	});

	const fillerName = (i: number) => `filler${String(i).padStart(3, "0")}.ts`;

	/** Lexically tied files; lexical rank breaks ties in path order. */
	async function fillerTree(count = 30): Promise<string> {
		const files: Record<string, string> = {};
		for (let i = 0; i < count; i++) files[fillerName(i)] = `export const filler${i} = ${i};\n`;
		return tree(files);
	}

	/** Spotlight stand-in answering from `answer`, recording its requests. */
	function fakeSpotlight(answer: (request: SpotlightRequest) => number[] | Error) {
		const requests: SpotlightRequest[] = [];
		const client: Pick<SpotlightClient, "rank"> = {
			async rank(request) {
				requests.push(request);
				const scores = answer(request);
				if (scores instanceof Error) throw scores;
				return { scores: { files: scores }, inputTokens: 900, costUsd: 0.000027, ms: 300, requestId: null };
			},
		};
		const spotlight: CascadeSpotlight = { client, thinking: "low" };
		return { spotlight, requests };
	}

	const fillerNumber = (rel: string) => Number(/filler(\d+)\.ts/.exec(rel)![1]);

	it("reports a non-exhaustive miss even when all filenames were scored", async () => {
		const dir = await fillerTree();
		const judge = new FakeJudge(request => (waveOf(request) === "tree" ? 0.8 : 0.05));
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(request => judge.judge(request));
		const text = firstText(await findTool(dir).execute("no-hit", { query: "token parsing", grep_keywords: [] }));
		expect(text).toContain("passages were verified in 0 of 30 eligible files");
		expect(text).toContain("scored 30 filenames · read 20 files");
	});

	it.each([
		{ find: undefined, ranker: "spotlight", requests: 1 },
		{ find: false, ranker: "judge", requests: 0 },
	])("uses and journals the $ranker filename ranker with the experiment on", async ({ find, ranker, requests }) => {
		const cwd = await tree({ "token.ts": "export const token = 1;\n" });
		const settings = await spotlightFindSettings(cwd, find);
		const manager = SessionManager.inMemory(cwd);
		const experiment = startSpotlightExperiment(settings, manager)!;
		const auth = createInMemoryAuthStorage();
		const rank = vi.spyOn(experiment.client, "rank").mockResolvedValue({
			scores: { files: [0.9] },
			inputTokens: 100,
			costUsd: 0,
			ms: 1,
			requestId: null,
		});
		const judge = new FakeJudge(() => 0.9);
		vi.spyOn(ChainJudge.prototype, "judge").mockImplementation(request => judge.judge(request));
		try {
			await new FindTool({
				cwd,
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				settings,
				modelRegistry: new ModelRegistry(auth),
				spotlight: experiment,
			}).execute("search", { query: "parse a token", grep_keywords: [] });

			expect(manager.getEntries()).toContainEqual(
				expect.objectContaining({
					type: "custom",
					customType: SPOTLIGHT_ENTRY.find,
					data: expect.objectContaining({ toolCallId: "search", ranker }),
				}),
			);
			expect(rank).toHaveBeenCalledTimes(requests);
		} finally {
			experiment.client.close();
			auth.close();
			await manager.close();
		}
	});

	it("omits the Spotlight ranker from omp find when only Spotlight filename ranking is disabled", async () => {
		const spotlight = standaloneFindSpotlight(await spotlightFindSettings(await tree({}), false));
		spotlight?.client.close();
		expect(spotlight).toBeUndefined();
	});

	it("reads the files Spotlight scores highest after the two lexical picks, without judge name batches", async () => {
		const dir = await fillerTree(180);
		const { spotlight, requests } = fakeSpotlight(request => request.items.map(rel => fillerNumber(rel) / 180));
		const judge = new FakeJudge(request =>
			waveOf(request) === "file" && stateOf(request).file !== fillerName(179) ? 0.1 : 0.9,
		);
		const result = await cascade(dir, { judge, spotlight });

		expect(requests).toHaveLength(1);
		expect(countWave(judge, "tree")).toBe(0);
		const expected = [fillerName(0), fillerName(1)];
		for (let i = 179; expected.length < 20; i--) expected.push(fillerName(i));
		expect(result.hits.map(hit => hit.rel)).toEqual([fillerName(179)]);
		expect(result.ranking.read).toEqual(expected);
		expect(result.ranking).toMatchObject({
			ranker: "spotlight",
			candidates: 180,
			judgeRequestsSaved: 2,
			spotlight: { ms: 300, inputTokens: 900, costUsd: 0.000027 },
		});
		expect(result.ranking.spotlight?.error).toBeUndefined();
		expect(result.stats.judged).toBe(180);
		expect(result.stats.failures).toEqual([]);
	});

	it("fits an oversized listing in one path-ordered request, keeping the strongest lexical names", async () => {
		const dir = await tree({ "sample.ts": "irrelevant source\n" });
		const file = path.join(dir, "sample.ts");
		const prefix = `${"界".repeat(75)}/`.repeat(3);
		const names = Array.from({ length: 5000 }, (_, i) => `${prefix}${String(i).padStart(4, "0")}.ts`);
		names.push("高/token-parsing.ts"); // last in path order, first by lexical score
		vi.spyOn(jfindTree, "listFiles").mockResolvedValue(names.map(rel => ({ rel, path: file, size: 18 })));
		const { spotlight, requests } = fakeSpotlight(request => request.items.map(() => 0));
		const result = await cascade(dir, { judge: new FakeJudge(() => 0.1), spotlight });

		expect(requests).toHaveLength(1);
		const items = requests[0]!.items;
		// UTF-8 bytes aren't tokens: this listing still fits far more than a megabyte of multibyte names.
		expect(Buffer.byteLength(items.join("\n"))).toBeGreaterThan(1_048_576);
		expect(items.length).toBeLessThan(names.length);
		expect(items).toEqual([...names.slice(0, items.length - 1), names.at(-1)!]);
		expect(result.ranking.read[0]).toBe(names.at(-1)!);
		expect(result.stats).toMatchObject({ listed: names.length, judged: items.length });
		expect(result.ranking).toMatchObject({ candidates: items.length, judgeRequestsSaved: 2 });
	});

	it("times out Spotlight before the find deadline so the judge can still return hits", async () => {
		const dir = await tree({ "match.ts": "export const match = 1;\n" });
		const expire = stubPhaseTimeout();
		const { spotlight } = fakeSpotlight(() => {
			expire();
			return new Error("ranking cancelled");
		});
		const result = await cascade(dir, {
			judge: new FakeJudge(() => 0.9),
			spotlight,
			deadline: new AbortController().signal,
			deadlineAt: performance.now() + 20_000,
		});
		expect(result.ranking.spotlight?.error).toContain("no answer within");
		expect(result.ranking.ranker).toBe("judge");
		expect(result.coverage).toBe("complete");
		expect(result.hits.map(hit => hit.rel)).toEqual(["match.ts"]);
	});

	it("falls back to the judge's filename ranking when Spotlight fails, and reports the failure", async () => {
		const dir = await fillerTree(180);
		const { spotlight } = fakeSpotlight(
			() => new SpotlightError("spotlight HTTP 503: unavailable", 503, "unavailable"),
		);
		// The judge should find 127, not 179: only its top 128 lexical candidates are sent.
		const judge = new FakeJudge((request, key) => {
			if (waveOf(request) !== "tree") return 0.1;
			const name = new RegExp(`${key} (filler\\d+\\.ts)`).exec(String(stateOf(request).tree))![1]!;
			return fillerNumber(name) / 180;
		});
		const result = await cascade(dir, { judge, spotlight });

		const batches = judge.requests.filter(request => waveOf(request) === "tree");
		expect(batches.map(batch => Object.keys(batch.questions).length)).toEqual([64, 64]);
		expect(result.ranking.read).toEqual([
			fillerName(0),
			fillerName(1),
			...Array.from({ length: 18 }, (_, i) => fillerName(127 - i)),
		]);
		expect(result.ranking).toMatchObject({ ranker: "judge", candidates: 128, judgeRequestsSaved: 0 });
		expect(result.stats.judged).toBe(128);
		expect(result.ranking.spotlight?.error).toBe("spotlight HTTP 503: unavailable");
		expect(result.stats.failures).toEqual(["filenames: spotlight HTTP 503: unavailable"]);
		// The judge took over, so the search itself is complete.
		expect(result.coverage).toBe("complete");
	});
});

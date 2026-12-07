import { describe, expect, test } from "bun:test";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { CommitInferenceCache, computeCommitCacheKey } from "../src/commit/conventional/cache";
import { type ConventionalGenerationConfig, conventionalGenerationConfig } from "../src/commit/conventional/config";
import {
	ConventionalFileDiff,
	classifyDiffWhitespace,
	parsePromptDiff,
	reconstructPromptDiff,
	scrubDiffForPrompt,
} from "../src/commit/conventional/diff";
import { generateConventionalCommit } from "../src/commit/conventional/generate";
import type {
	CommitInference,
	CommitInferenceRequest,
	CommitInferenceResponse,
} from "../src/commit/conventional/inference";
import { conventionalCommit } from "../src/commit/conventional/commit-types";
import { buildFileBatches } from "../src/commit/conventional/map-reduce";
import {
	fallbackSummary,
	parseConventionalAnalysisMarkdown,
	parseSummaryMarkdown,
} from "../src/commit/conventional/markdown";
import {
	normalizeCommitUnicode,
	normalizeSummaryVerb,
	postProcessCommitMessage,
} from "../src/commit/conventional/normalization";
import {
	extractComponentsFromPath,
	extractPathFromRename,
	extractScopeCandidates,
} from "../src/commit/conventional/scope";
import { repairSummaryTense, validateSummaryQuality } from "../src/commit/conventional/validation";

const DEFAULT_CONFIG = conventionalGenerationConfig({
	mapReduceEnabled: true,
	mapReduceThreshold: 5_000,
	mapBatchTokenBudget: 16_000,
	cacheEnabled: true,
	cacheTtlDays: 14,
	changelogMaxDiffChars: 120_000,
});

const SIMPLE_DIFF = `diff --git a/src/parser.ts b/src/parser.ts
index 123..456 100644
--- a/src/parser.ts
+++ b/src/parser.ts
@@ -1,2 +1,2 @@
-return oldValue;
+return newValue;`;

class QueueInference implements CommitInference {
	readonly operations: string[] = [];
	readonly #responses: string[];

	constructor(responses: readonly string[]) {
		this.#responses = [...responses];
	}

	async complete<T>(request: CommitInferenceRequest, parse: (response: CommitInferenceResponse) => T): Promise<T> {
		this.operations.push(request.operation);
		const text = this.#responses.shift();
		if (text === undefined) throw new Error(`No response queued for ${request.operation}`);
		return parse({ text, stopReason: "stop" });
	}
}

const whitespaceDiff = `diff --git a/a.ts b/a.ts
--- a/a.ts
+++ b/a.ts
@@ -1 +1 @@
-const x = 1;
+const  x = 1;`;

describe("llm-git scope parity", () => {
	test("preserves compact rename suffixes and extracts meaningful components", () => {
		expect(extractPathFromRename("lib/{old => new}/file.rs")).toBe("lib/new/file.rs");
		expect(extractPathFromRename("old/file.rs => new/file.rs")).toBe("new/file.rs");
		expect(extractComponentsFromPath("internal/config/parser/json.go")).toEqual(["config", "config/parser"]);
		expect(extractComponentsFromPath("lib/.git/config")).toEqual(["config"]);
	});

	test("uses the same dominant and cross-cutting scope thresholds", () => {
		const dominant = extractScopeCandidates("90\t10\tpackages/core/a.ts\n5\t5\tpackages/tui/b.ts\n", DEFAULT_CONFIG);
		expect(dominant).toEqual({
			scopeCandidates: "core (91%, moderate confidence)",
			isWide: false,
		});
		const wide = extractScopeCandidates(
			"10\t0\tpackages/core/a.ts\n10\t0\tpackages/tui/b.ts\n10\t0\tpackages/api/c.ts\n",
			DEFAULT_CONFIG,
		);
		expect(wide).toEqual({ scopeCandidates: "(none - multi-component change)", isWide: true });
	});
});

describe("llm-git diff parity", () => {
	test("round-trips multi-hunk diffs and preserves status counts", () => {
		const diff = `diff --git a/src/lib.rs b/src/lib.rs
index 111..222 100644
--- a/src/lib.rs
+++ b/src/lib.rs
@@ -1,2 +1,2 @@
-old one
+new one
---old marker
+++new marker
 context
@@ -20,2 +20,2 @@
-old two
+new two
 context`;
		const files = parsePromptDiff(diff);
		expect(reconstructPromptDiff(files)).toBe(diff);
		expect(files[0]).toMatchObject({ filename: "src/lib.rs", additions: 2, deletions: 2, status: "modified" });
	});

	test("classifies whitespace-only files before inference", () => {
		expect(classifyDiffWhitespace(whitespaceDiff)).toEqual({
			whitespaceOnlyFiles: ["a.ts"],
			hasSubstantive: false,
			allWhitespace: true,
		});
	});

	test("collapses blob lines and respects UTF-8 file caps", () => {
		const scrubbed = scrubDiffForPrompt(
			`diff --git a/blob.ts b/blob.ts\n@@ -1 +1 @@\n-${"a".repeat(700)}\n+${"b".repeat(700)}`,
		);
		expect(scrubbed).toContain("[..omitted 557B..]");
		expect(Buffer.byteLength(scrubbed)).toBeLessThan(1_000);
	});

	test("batches files with both token and byte ceilings", () => {
		const files = [
			new ConventionalFileDiff("a.rs", "", "a".repeat(16)),
			new ConventionalFileDiff("b.rs", "", "b".repeat(16)),
			new ConventionalFileDiff("c.rs", "", "c".repeat(16)),
		];
		expect(buildFileBatches(files, 10)).toEqual([[0, 1], [2]]);
	});
});

describe("llm-git markdown and validation parity", () => {
	test("parses canonical, lenient, and aliased analysis headings", () => {
		const canonical = parseConventionalAnalysisMarkdown(
			"# feat(api): added authentication endpoint\n\n- Added POST /auth/login endpoint\n\nFixes: #123",
		);
		expect(canonical).toMatchObject({
			type: "feat",
			scope: "api",
			summary: "added authentication endpoint",
			issueRefs: ["#123"],
		});
		expect(canonical.details.map(detail => detail.text)).toEqual(["Added POST /auth/login endpoint."]);
		expect(parseConventionalAnalysisMarkdown("# ui: improved navigation").type).toBe("ux");
		expect(parseConventionalAnalysisMarkdown("# wibble: tweaked knobs").type).toBe("chore");
		expect(
			parseConventionalAnalysisMarkdown(
				'Result: {"type":"fix","scope":null,"summary":"corrected parser","details":[],"issue_refs":[]}',
			).summary,
		).toBe("corrected parser");
	});

	test("parses every supported summary wrapper", () => {
		for (const text of [
			"<summary>Added JWT auth</summary>",
			'"Added JWT auth"',
			"Title: Added JWT auth",
			"```md\n<summary>\nAdded JWT auth\n</summary>\n```",
		]) {
			expect(parseSummaryMarkdown(text)).toBe("Added JWT auth");
		}
	});

	test("repairs present tense and rejects non-verbs", () => {
		expect(repairSummaryTense("replace dependencies with local implementations")).toBe(
			"replaced dependencies with local implementations",
		);
		expect(normalizeSummaryVerb("refactor parser state", "refactor")).toBe("restructured parser state");
		expect(validateSummaryQuality("hundred files", "feat").ok).toBeFalse();
		expect(fallbackSummary(" src/api.ts | 3 ++-", [], "", { commitType: "fix" })).toBe("Updated src/api.ts");
	});
});

describe("llm-git generation routing", () => {
	const analysisOnly = { mapReduceEnabled: false };
	async function generate(
		responses: readonly string[],
		lines: number,
		overrides: Partial<ConventionalGenerationConfig> = {},
		options: Partial<Parameters<typeof generateConventionalCommit>[0]> = {},
	) {
		const inference = new QueueInference(responses);
		const result = await generateConventionalCommit({
			diff: SIMPLE_DIFF,
			stat: " src/parser.ts | 2 +-",
			numstat: `${lines}\t0\tsrc/parser.ts\n`,
			config: { ...DEFAULT_CONFIG, ...overrides },
			inference,
			...options,
		});
		return { ...result, operations: inference.operations };
	}

	test.each([
		{
			name: "at the 200-line threshold",
			lines: 200,
			config: {},
			operations: ["fast"],
			responses: ["# fix(parser): corrected null dereference\n\n- Guarded empty parser input."],
			commit: {
				type: "fix",
				scope: "parser",
				summary: "corrected null dereference",
				body: ["Guarded empty parser input."],
			},
		},
		{
			name: "above the fast threshold with a valid analysis summary",
			lines: 201,
			config: analysisOnly,
			operations: ["analysis"],
			responses: ["# feat(parser): added parser recovery\n\n- Added recovery after malformed input."],
			commit: { summary: "added parser recovery" },
		},
		{
			name: "with a summary that requires tense repair",
			lines: 201,
			config: analysisOnly,
			operations: ["analysis", "summary"],
			responses: [
				"# fix(parser): correct null dereference\n\n- Corrected parser handling.",
				"<summary>correct null dereference</summary>",
			],
			commit: { summary: "corrected null dereference" },
		},
		{
			name: "with a diff above the map/reduce budget",
			lines: 2,
			config: { autoFastThresholdLines: 0, mapReduceThreshold: 1 },
			operations: ["map-reduce/map", "map-reduce/reduce"],
			responses: [
				"# src/parser.ts\n- corrected parser branching",
				"# fix(parser): corrected parser branching\n\n- Corrected parser branching.",
			],
			commit: { summary: "corrected parser branching" },
		},
	])("uses the expected inference route $name", async ({ responses, lines, config, operations, commit }) => {
		const result = await generate(responses, lines, config);
		expect<readonly string[]>(result.operations).toEqual(operations);
		expect(result.validationError).toBeNull();
		expect(result.commit).toMatchObject(commit);
	});

	test("short-circuits whitespace-only changes without inference", async () => {
		const result = await generate([], 2, {}, { diff: whitespaceDiff, stat: " a.ts | 2 +-", numstat: "1\t1\ta.ts\n" });
		expect(result.operations).toEqual([]);
		expect(result.commit).toMatchObject({ type: "style", scope: null, summary: "reformatted a.ts" });
	});

	test("drops scopes naming the whole project", async () => {
		const result = await generate(
			["# fix(project): corrected parser crash\n\n- Corrected parser crash."],
			201,
			analysisOnly,
			{ context: { projectNames: ["project"] } },
		);
		expect(result.commit.scope).toBeNull();
		expect(result.validationError).toBeNull();
	});
});

describe("commit inference cache", () => {
	test("keys all request material and round-trips parsed response text", async () => {
		const material = {
			operation: "analysis",
			model: "anthropic/claude",
			apiMode: "anthropic-messages",
			toolName: "create_conventional_analysis",
			systemPrompt: "system",
			userPrompt: "user",
		};
		expect(computeCommitCacheKey({ ...material, userPrompt: "different" })).not.toBe(computeCommitCacheKey(material));

		using tempDir = TempDir.createSync("@omp-commit-cache-");
		const cache = await CommitInferenceCache.open(path.join(tempDir.path(), "cache.db"), 0);
		if (!cache) throw new Error("cache failed to open");
		expect(cache.get("k")).toBeNull();
		cache.put({
			key: "k",
			model: "model",
			operation: "analysis",
			request: "request",
			response: { text: "# fix: corrected bug", stopReason: "stop", costUsd: 0.01 },
		});
		expect(cache.get("k")).toEqual({ text: "# fix: corrected bug", stopReason: "stop", costUsd: 0.01 });
		cache.close();
	});
});

describe("commit unicode normalization", () => {
	// NFKD is only the vehicle for compatibility folding; letters have to come
	// back composed, or the byte guard in postProcessCommitMessage measures a
	// decomposition the author never wrote.
	test("recomposes precomposed letters instead of leaving combining marks", () => {
		for (const written of [
			"sửa lỗi hiển thị",
			"Đặt lại mật khẩu người dùng",
			"한국어 표시 수정",
			"correção de codificação",
		]) {
			expect(normalizeCommitUnicode(written)).toBe(written);
		}
	});

	test("still folds compatibility forms down to ASCII", () => {
		for (const [input, expected] of [
			["½ done", "1/2 done"],
			["x² + y²", "x^2 + y^2"],
			["H₂O", "H_2O"],
			["ﬁle", "file"],
			["①②③", "123"],
			["ｆｕｌｌ", "full"],
			["a ≠ b", "a != b"],
			["“quoted”", '"quoted"'],
			["a → b", "a -> b"],
			["α λ", "alpha lambda"],
		] as const) {
			expect(normalizeCommitUnicode(input)).toBe(expected);
		}
	});

	// The guard counts UTF-8 bytes, so a decomposed summary is measured at a
	// length its author never wrote: Vietnamese inflates ~1.23x, Hangul ~2.4x.
	test("accepts non-ASCII summaries that fit the byte limit as written", () => {
		const vietnamese = "sửa lỗi bộ đệm không được giải phóng khi người dùng đóng phiên làm việc giữa chừng";
		expect(Buffer.byteLength(vietnamese)).toBeLessThanOrEqual(DEFAULT_CONFIG.summaryHardLimit);

		const processed = postProcessCommitMessage(
			conventionalCommit({ type: "fix", summary: vietnamese }),
			DEFAULT_CONFIG,
		);
		expect(processed.summary).toBe(vietnamese);
	});

	test("keeps body details and footers composed", () => {
		const detail = "Đặt lại mật khẩu người dùng";
		const footer = "Refs: vấn-đề-123";
		const processed = postProcessCommitMessage(
			conventionalCommit({ type: "fix", summary: "corrected a bug", body: [detail], footers: [footer] }),
			DEFAULT_CONFIG,
		);
		expect(processed.body).toEqual([`${detail}.`]);
		expect(processed.footers).toEqual([footer]);
	});
});

import { describe, expect, test } from "bun:test";
import type { SecurityFinding } from "../../src/security";
import { compareSecurityLineage, compareSecurityProducers } from "../../src/security";
import { importedScanBundle as bundle } from "../helpers/tcodingagen37";

/** A finding `id` at `path:startLine`, fingerprinted `fp-<id>` unless `fingerprint` says otherwise. */
function finding(
	id: string,
	ruleId: string,
	path: string,
	startLine: number,
	cwe: string[] = [],
	fingerprint = `fp-${id}`,
) {
	return {
		id,
		scanId: "placeholder",
		fingerprint,
		ruleId,
		title: id,
		summary: id,
		severity: { level: "high" },
		confidence: { level: "high" },
		taxonomy: { category: "test", cwe },
		occurrences: [{ id: `occ-${id}`, locations: [{ path, startLine }], evidenceIds: [] }],
		evidence: [],
		validation: { status: "unvalidated", evidenceIds: [] },
		disposition: { status: "open" },
		provenance: { producer: { kind: "omp-native", name: "fixture" }, createdAt: "2026-07-29T00:00:00.000Z" },
	} satisfies SecurityFinding;
}

describe("security comparison", () => {
	test("matches exact fingerprints before rule/location fallbacks", () => {
		const reference = bundle(
			"secscan_reference",
			[
				finding("ref-exact", "rule.exact", "src/a.ts", 5, [], "fp-exact"),
				finding("ref-fallback", "rule.fallback", "src/b.ts", 9),
			],
			{ producer: { kind: "codex-security-bundle", name: "Codex Security" }, metrics: { runtimeMs: 12_000 } },
		);
		const candidate = bundle(
			"secscan_candidate",
			[
				finding("cand-exact", "rule.exact", "src/a.ts", 5, [], "fp-exact"),
				finding("cand-fallback", "rule.fallback", "src/b.ts", 9),
				finding("cand-only", "rule.only", "src/c.ts", 3),
			],
			{
				metrics: {
					runtimeMs: 8_000,
					tokenUsage: { input: 100, output: 50, reasoning: 25, cacheRead: 10, cacheWrite: 0, total: 185 },
				},
			},
		);
		const report = compareSecurityProducers(reference, candidate);
		expect(report.matches.map(match => match.basis)).toEqual(["fingerprint", "rule_location"]);
		expect(report.referenceOnlyFindingIds).toEqual([]);
		expect(report.candidateOnlyFindingIds).toEqual(["cand-only"]);
		expect(report.recallAgainstReference).toBe(1);
		expect(report.precisionAgainstReference).toBeCloseTo(2 / 3);
		expect(report.reference).toMatchObject({
			producer: { kind: "codex-security-bundle" },
			findingCount: 2,
			metrics: { runtimeMs: 12_000 },
		});
		expect(report.candidate.metrics?.tokenUsage?.total).toBe(185);
		expect(report.candidateOnlyFindings).toEqual([
			expect.objectContaining({
				findingId: "cand-only",
				ruleId: "rule.only",
				title: "cand-only",
				primaryLocation: { path: "src/c.ts", startLine: 3 },
			}),
		]);
	});

	test("matches producer-neutral taxonomy and nearby source locations only when unambiguous", () => {
		const unambiguous = compareSecurityProducers(
			bundle("secscan_reference", [finding("ref-cmd", "official.command", "src/command.ts", 3, ["CWE-78"])]),
			bundle("secscan_candidate", [finding("cand-cmd", "native.shell", "./src/command.ts", 5, ["cwe-78"])]),
		);
		expect(unambiguous.matches).toEqual([
			{ referenceFindingId: "ref-cmd", candidateFindingId: "cand-cmd", basis: "taxonomy_location" },
		]);
		const ambiguous = compareSecurityProducers(
			bundle("secscan_reference", [
				finding("ref-one", "official.one", "src/shared.ts", 10, ["CWE-89"]),
				finding("ref-two", "official.two", "src/shared.ts", 12, ["CWE-89"]),
			]),
			bundle("secscan_candidate", [finding("cand", "native.sql", "src/shared.ts", 11, ["CWE-89"])]),
		);
		expect(ambiguous.matches).toEqual([]);
		expect(ambiguous.referenceOnlyFindingIds).toEqual(["ref-one", "ref-two"]);
		expect(ambiguous.candidateOnlyFindingIds).toEqual(["cand"]);
	});

	test("lineage classifies unchanged, resolved, and introduced findings, but only against a completed after-scan", () => {
		const before = bundle("secscan_before", [
			finding("before-shared", "rule.shared", "src/a.ts", 1, [], "fp-shared"),
			finding("before-resolved", "rule.resolved", "src/b.ts", 1),
		]);
		const after = bundle("secscan_after", [
			finding("after-shared", "rule.shared", "src/a.ts", 1, [], "fp-shared"),
			finding("after-new", "rule.new", "src/c.ts", 1),
		]);
		expect(compareSecurityLineage(before, after)).toMatchObject({ unchanged: 1, resolved: 1, introduced: 1 });
		expect(() => compareSecurityLineage(before, bundle("secscan_after", [], { status: "cancelled" }))).toThrow(
			"requires a completed after-scan; secscan_after is cancelled",
		);
	});
});

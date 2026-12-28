import { describe, expect, test } from "bun:test";
import type { SecurityFinding, SecurityFindingFingerprintInput } from "../../src/security/contracts";
import {
	createSecurityFindingFingerprint,
	createSecurityFindingId,
	createSecurityOccurrenceId,
	createSecurityScanId,
	parseSecurityFinding,
	parseSecurityScanBundle,
} from "../../src/security/contracts";
import { importedScanBundle } from "../helpers/tcodingagen37";

const LOCATION = { path: "src/archive.ts", startLine: 10, endLine: 12, role: "sink" } as const;

function fixtureFinding(): SecurityFinding {
	const fingerprint = createSecurityFindingFingerprint({
		ruleId: "path-traversal.archive-extraction",
		category: "path-traversal",
		anchor: "archive-write",
		locations: [LOCATION],
	});
	return {
		id: createSecurityFindingId(fingerprint),
		scanId: "secscan_fixture",
		fingerprint,
		ruleId: "path-traversal.archive-extraction",
		anchor: "archive-write",
		title: "Archive path escapes output root",
		summary: "An entry path reaches a write without containment validation.",
		severity: { level: "high", score: 8.1, scoringSystem: "CVSS:3.1" },
		confidence: { level: "high", rationale: "Direct source trace" },
		taxonomy: { category: "path-traversal", cwe: ["CWE-22"] },
		occurrences: [
			{ id: createSecurityOccurrenceId(fingerprint, [LOCATION]), locations: [LOCATION], evidenceIds: [] },
		],
		evidence: [],
		remediation: "Reject paths outside the extraction root.",
		validation: { status: "unvalidated", evidenceIds: [] },
		disposition: { status: "open" },
		provenance: {
			producer: { kind: "omp-native", name: "omp-security", version: "test" },
			createdAt: "2026-07-29T00:00:00.000Z",
		},
	};
}

describe("security contracts", () => {
	test("stable finding fingerprints ignore rule/category case, path separators, and every location ordering", () => {
		const fingerprint = (ruleId: string, category: string, locations: SecurityFindingFingerprintInput["locations"]) =>
			createSecurityFindingFingerprint({ ruleId, category, locations });
		const first = fingerprint("SSRF", "Network", [
			{ path: "src\\b.ts", startLine: 9 },
			{ path: "./src/a.ts", startLine: 2 },
		]);
		const second = fingerprint("ssrf", "network", [
			{ path: "src/a.ts", startLine: 2 },
			{ path: "src/b.ts", startLine: 9 },
		]);
		expect(first).toBe(second);
		expect(createSecurityFindingId(first)).toBe(createSecurityFindingId(second));
		const locations = [
			{ path: "src/entry.ts", startLine: 4, endLine: 8, startColumn: 2, endColumn: 4, role: "source" },
			{ path: "src/entry.ts", startLine: 4, endLine: 8, startColumn: 2, endColumn: 4, role: "sink" },
			{ path: "src/entry.ts", startLine: 4, endLine: 9, startColumn: 1, endColumn: 3, role: "propagation" },
			{ path: "src/entry.ts", startLine: 4, endLine: 10, startColumn: 1, endColumn: 3, role: "source" },
		] as const;
		const baseline = fingerprint("fixture.rule", "fixture", locations);
		for (const ordered of [locations.toReversed(), [locations[2], locations[0], locations[3], locations[1]]]) {
			expect(fingerprint("fixture.rule", "fixture", ordered)).toBe(baseline);
		}
	});

	test("scan IDs remain OMP-owned", () => {
		expect(createSecurityScanId(() => "018f0000-0000-7000-8000-000000000001")).toBe(
			"secscan_018f0000000070008000000000000001",
		);
	});

	test("finding validation accepts canonical objects and rejects missing occurrences", () => {
		const finding = fixtureFinding();
		expect(parseSecurityFinding(finding).id).toStartWith("secf_");
		expect(() => parseSecurityFinding({ ...finding, occurrences: [] })).toThrow();
	});

	test("bundle validation enforces scan/finding lineage", () => {
		const finding = fixtureFinding();
		const bundle = importedScanBundle(finding.scanId, [finding], {
			projectKey: "fixture-project",
			completedAt: "2026-07-29T00:01:00.000Z",
			producer: { kind: "sarif-import", name: "FixtureScanner", version: "1.2.3" },
			provenance: finding.provenance,
		});
		expect(parseSecurityScanBundle(bundle).findings).toHaveLength(1);
		expect(() => parseSecurityScanBundle({ ...bundle, findings: [{ ...finding, scanId: "other" }] })).toThrow();
		expect(() => parseSecurityScanBundle({ ...bundle, findings: [finding, finding] })).toThrow(
			"duplicate finding ids",
		);
		expect(() =>
			parseSecurityScanBundle({ ...bundle, scan: { ...bundle.scan, findingIds: [finding.id, finding.id] } }),
		).toThrow("duplicate finding references");
		expect(() => parseSecurityScanBundle({ ...bundle, scan: { ...bundle.scan, findingIds: [] } })).toThrow(
			"omits finding",
		);
		const missingEvidence = {
			...finding,
			occurrences: [{ ...finding.occurrences[0], evidenceIds: ["sece_missing"] }],
		};
		expect(() => parseSecurityScanBundle({ ...bundle, findings: [missingEvidence] })).toThrow("missing evidence");
	});
});

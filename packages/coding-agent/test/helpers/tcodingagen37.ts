import type { SecurityFinding, SecurityScanBundle } from "../../src/security/contracts";

/** A completed imported scan of `/fixture` holding `findings` (their `scanId` is set to `id`). */
export function importedScanBundle(
	id: string,
	findings: SecurityFinding[],
	scan: Partial<SecurityScanBundle["scan"]> = {},
): SecurityScanBundle {
	for (const item of findings) item.scanId = id;
	const producer = { kind: "omp-native", name: "fixture" } as const;
	return {
		scan: {
			documentType: "omp-security.scan",
			schemaVersion: "1.0",
			id,
			projectKey: "fixture",
			status: "completed",
			createdAt: "2026-07-29T00:00:00.000Z",
			target: {
				kind: "imported",
				repositoryRoot: "/fixture",
				displayName: "fixture",
				includePaths: [],
				excludePaths: [],
				treeDigest: "fixture",
			},
			producer,
			provenance: { producer, createdAt: "2026-07-29T00:00:00.000Z" },
			findingIds: findings.map(item => item.id),
			coverage: {
				mode: "imported",
				completeness: "unknown",
				inventoryStrategy: "imported",
				includePaths: [],
				excludePaths: [],
				surfaces: [],
				explicitExclusions: [],
				deferred: [],
			},
			...scan,
		},
		findings,
	};
}

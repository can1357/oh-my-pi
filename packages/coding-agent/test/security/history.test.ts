import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { exportSecurityBundleToSarif, importSarif, importSarifFile, SecurityStore } from "../../src/security";

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "security", "generic-results.sarif");
let temporaryRoot = "";
let repositoryRoot = "";
let store: SecurityStore;

beforeEach(async () => {
	temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-security-history-"));
	repositoryRoot = path.join(temporaryRoot, "repo");
	await fs.mkdir(repositoryRoot);
	store = await SecurityStore.open(repositoryRoot, { stateRoot: path.join(temporaryRoot, "state") });
});

afterEach(async () => {
	await fs.rm(temporaryRoot, { recursive: true, force: true });
});

const importFixture = (scanId: string, createdAt = "2026-07-29T00:00:00.000Z") =>
	importSarifFile(FIXTURE, { repositoryRoot, createScanId: () => scanId, createdAt });
type SarifRuns = Array<{ results: Array<{ properties?: Record<string, unknown> }> }>;

describe("security history and dispositions", () => {
	test("lists newest scans first and compares stable finding lineage", async () => {
		const before = await importFixture("secscan_historybefore");
		const after = await importFixture("secscan_historyafter", "2026-07-29T00:05:00.000Z");
		await store.putBundle(before);
		await store.putBundle(after);
		expect((await store.listScans()).map(scan => scan.id)).toEqual(["secscan_historyafter", "secscan_historybefore"]);
		expect(await store.compare(before.scan.id, after.scan.id)).toMatchObject({
			unchanged: 2,
			introduced: 0,
			resolved: 0,
		});
	});

	test("persists an explicit disposition and rationale without changing finding identity", async () => {
		const bundle = await importFixture("secscan_disposition");
		await store.putBundle(bundle);
		const original = bundle.findings[0];
		if (!original) throw new Error("fixture must contain a finding");
		const disposition = {
			status: "false_positive",
			rationale: "The fixture proves the value is constrained before the sink.",
			updatedAt: "2026-07-29T00:10:00.000Z",
			actor: "test-operator",
		} as const;
		const updated = await store.updateDisposition(bundle.scan.id, original.id, disposition);
		expect(updated).toMatchObject({ id: original.id, fingerprint: original.fingerprint });
		expect(updated.disposition).toEqual(disposition);
		expect((await store.getFinding(bundle.scan.id, original.id))?.disposition).toEqual(updated.disposition);
		const persisted = (await store.getBundle(bundle.scan.id))?.sarif?.runs as SarifRuns;
		expect(persisted[0]?.results[0]?.properties?.disposition).toBe("false_positive");
	});

	test("SARIF disposition round-trips without changing its finding identity", async () => {
		const bundle = await importSarif(
			{
				version: "2.1.0",
				runs: [
					{
						tool: { driver: { name: "Fixture scanner" } },
						results: [
							{
								ruleId: "fixture.rule",
								message: { text: "fixture finding" },
								properties: { disposition: "false_positive" },
							},
						],
					},
				],
			},
			{ repositoryRoot, createScanId: () => "secscan_sarifdisposition" },
		);
		const finding = bundle.findings[0];
		if (!finding) throw new Error("expected imported finding");
		expect(finding.disposition.status).toBe("false_positive");
		const exported = exportSecurityBundleToSarif(bundle).runs as SarifRuns;
		expect(exported[0]?.results[0]?.properties?.disposition).toBe("false_positive");
		expect(finding.id).toBe(bundle.scan.findingIds[0]);
	});

	test("SARIF base URI escapes repository path characters", async () => {
		const specialRoot = path.join(temporaryRoot, "repo with #hash");
		await fs.mkdir(specialRoot);
		const bundle = await importSarif({ version: "2.1.0", runs: [] }, { repositoryRoot: specialRoot });
		const exported = exportSecurityBundleToSarif(bundle);
		const run = (exported.runs as Array<{ originalUriBaseIds: Record<string, { uri: string }> }>)[0];
		expect(run?.originalUriBaseIds["%SRCROOT%"]?.uri).toBe(
			pathToFileURL(`${await fs.realpath(specialRoot)}${path.sep}`).href,
		);
	});
});

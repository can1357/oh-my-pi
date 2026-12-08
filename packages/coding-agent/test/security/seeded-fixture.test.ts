import { describe, expect, test } from "bun:test";
import * as path from "node:path";

interface SeedManifest {
	schemaVersion: number;
	nonProduction: boolean;
	seeds: Array<{ path: string; expectedDisposition: string }>;
}

const ROOT = path.join(import.meta.dir, "..", "fixtures", "security", "seeded-repository");

describe("security seeded validation repository", () => {
	test("manifest points only at present non-production fixture files", async () => {
		const manifest = (await Bun.file(path.join(ROOT, "manifest.json")).json()) as SeedManifest;
		expect(manifest.schemaVersion).toBe(1);
		expect(manifest.nonProduction).toBeTrue();
		for (const seed of manifest.seeds) {
			expect(["finding", "no-finding"]).toContain(seed.expectedDisposition);
			expect(await Bun.file(path.join(ROOT, seed.path)).exists()).toBeTrue();
		}
	});
});

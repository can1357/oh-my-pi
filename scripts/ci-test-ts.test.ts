import { beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $ } from "bun";
import { collectTestsUnder } from "./test-discovery";

const repoRoot = path.join(import.meta.dir, "..");

let plans: string[];
beforeAll(async () => {
	plans = await Promise.all(
		["all", "local-ts"].map(async mode => {
			const result = await $`bun scripts/ci-test-ts.ts ${mode} --dry-run`
				.cwd(repoRoot)
				.env({ ...Bun.env, OMP_TEST_SHARD: "" })
				.quiet()
				.nothrow();
			if (result.exitCode !== 0) throw new Error(`ci-test-ts --dry-run failed: ${result.stderr.toString()}`);
			return result.text();
		}),
	);
}, 180_000);

describe("ci-test-ts plan coverage", () => {
	it("runs a suite for every workspace package that has test files unless explicitly excluded", async () => {
		const packages = (await fs.readdir(path.join(repoRoot, "packages"), { withFileTypes: true }))
			.filter(entry => entry.isDirectory())
			.map(entry => `packages/${entry.name}`);
		for (const plan of plans) {
			const labels = new Set([...plan.matchAll(/^==> (.+)$/gm)].map(match => match[1]));
			const excluded = new Set([...plan.matchAll(/^Excluded: (\S+) — .+$/gm)].map(match => match[1]));
			const missing: string[] = [];
			for (const pkg of packages.sort()) {
				if ((await collectTestsUnder(path.join(repoRoot, pkg), repoRoot)).length === 0) continue;
				if (pkg === "packages/coding-agent") continue; // Per-file coverage is checked below.
				if (!labels.has(pkg) && !excluded.has(pkg)) missing.push(pkg);
			}
			expect(missing).toEqual([]);
			expect([...excluded].filter(pkg => labels.has(pkg))).toEqual([]);
		}
	});

	it("lists every coding-agent and script test file in the actual commands", async () => {
		const codingAgentDir = path.join(repoRoot, "packages/coding-agent");
		const files = [
			...(await collectTestsUnder(codingAgentDir, codingAgentDir)),
			...(await collectTestsUnder(path.join(repoRoot, "scripts"), repoRoot)),
		];
		for (const plan of plans) {
			const args = new Set(
				plan
					.split("\n")
					.filter(line => line.startsWith("$ "))
					.flatMap(line => line.split(" ")),
			);
			expect(files.filter(file => !args.has(file))).toEqual([]);
			// These were previously omitted because their extensions are not .ts.
			expect(args.has("test/extensibility/legacy-pi-grep-tool.test.js")).toBe(true);
			expect(args.has("test/composer-chip-paste-paint.test.tsx")).toBe(true);
		}
	});
});

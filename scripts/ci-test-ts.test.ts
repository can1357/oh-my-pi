import { beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";

const repoRoot = path.join(import.meta.dir, "..");

/** Every `*.test.ts` below `dir`, as repo-relative POSIX paths, skipping installed and built trees. */
async function collectTests(dir: string): Promise<string[]> {
	const found: string[] = [];
	const pending = [path.join(repoRoot, dir)];
	for (let current = pending.pop(); current; current = pending.pop()) {
		const entries = await fs.readdir(current, { withFileTypes: true }).catch(() => []);
		for (const entry of entries) {
			if (entry.name === "node_modules" || entry.name === "dist") continue;
			const full = path.join(current, entry.name);
			if (entry.isDirectory()) pending.push(full);
			else if (entry.isFile() && entry.name.endsWith(".test.ts"))
				found.push(path.relative(repoRoot, full).split(path.sep).join("/"));
		}
	}
	return found;
}

/**
 * The commands a full local TypeScript run would execute, as printed by `--dry-run`. The plan is the
 * only artifact that says which suites a run covers: a suite it omits is green because nothing ran it.
 */
let plan: string;
beforeAll(async () => {
	const child = Bun.spawn(["bun", "scripts/ci-test-ts.ts", "local-ts", "--dry-run"], {
		cwd: repoRoot,
		stdout: "pipe",
		stderr: "pipe",
	});
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	]);
	if (exitCode !== 0) throw new Error(`ci-test-ts --dry-run failed: ${stderr}`);
	plan = stdout;
}, 180_000);

describe("ci-test-ts plan coverage", () => {
	it("runs a suite for every workspace package that has test files", async () => {
		const packages = (await fs.readdir(path.join(repoRoot, "packages"), { withFileTypes: true }))
			.filter(entry => entry.isDirectory())
			.map(entry => entry.name);
		const missing: string[] = [];
		for (const name of packages.sort()) {
			if ((await collectTests(`packages/${name}`)).length === 0) continue;
			if (!plan.includes(`==> packages/${name}`)) missing.push(name);
		}
		// A regression leaves the package out of every command: its suites pass locally and gate nothing.
		expect(missing).toEqual([]);
	});

	it("runs tests that live outside a package's test directory", async () => {
		// A coding-agent chunk runs with the package as its cwd, so its argv names package-relative paths.
		const codingAgentArgs = (await collectTests("packages/coding-agent/src")).map(file =>
			file.slice("packages/coding-agent/".length),
		);
		const missing = [
			...codingAgentArgs.filter(file => !plan.includes(file)),
			...(await collectTests("scripts")).filter(file => !plan.includes(file)),
		];
		// A regression collects only `packages/*/test`, so a suite next to its source, and the runner's own
		// tests under scripts/, never run in CI or in `bun run test`.
		expect(missing).toEqual([]);
	});
});

import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import type { BunPlugin } from "bun";
import { resolveBundledChangelogPath } from "../../src/utils/changelog";

const repoRoot = path.resolve(import.meta.dir, "..", "..", "..", "..");
const fixture = (name: string) => path.resolve(import.meta.dir, "..", "fixtures", name);
const bundleProbePath = fixture("changelog-bundle-fallback-probe.ts");
const utilsStubPath = fixture("changelog-utils-stub.ts");

/** Runs a probe and returns the JSON it prints. */
async function runProbe(command: string[], cwd?: string): Promise<unknown> {
	const proc = Bun.spawn(command, { cwd, stderr: "pipe", stdout: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(exitCode, stderr).toBe(0);
	return JSON.parse(stdout);
}

/**
 * Swaps `@oh-my-pi/pi-utils` and the changelog module's `../config` import for a dependency-free
 * stub: both pull in the native addon loader, which cannot start outside the repo. The subject
 * is emitted-asset resolution, not native loading.
 */
const changelogUtilsStubPlugin: BunPlugin = {
	name: "changelog-utils-stub",
	setup(build) {
		build.onResolve({ filter: /^@oh-my-pi\/pi-utils$/ }, () => ({ path: utilsStubPath }));
		build.onResolve({ filter: /^@oh-my-pi\/pi-utils\/marked$/ }, () => ({ path: utilsStubPath }));
		build.onResolve({ filter: /^\.\.\/config$/ }, args =>
			args.importer.replaceAll("\\", "/").endsWith("/utils/changelog.ts") ? { path: utilsStubPath } : undefined,
		);
	},
};

describe("bundled changelog asset path resolution", () => {
	const moduleUrl = new URL("file:///opt/omp/dist/cli.js");

	test.each([
		["Windows drive-letter", String.raw`C:\omp\dist\CHANGELOG.md`],
		["Windows UNC", String.raw`\\server\share\omp\CHANGELOG.md`],
		["POSIX", "/opt/omp/dist/CHANGELOG.md"],
	])("preserves an absolute %s path", (_kind, nativePath) => {
		expect(resolveBundledChangelogPath(nativePath, moduleUrl)).toBe(nativePath);
	});

	test("resolves a relative emitted asset against the module", () => {
		expect(resolveBundledChangelogPath("./CHANGELOG-hash.md", moduleUrl)).toEqual(
			new URL("./CHANGELOG-hash.md", moduleUrl),
		);
	});
});

describe("changelog static import resources", () => {
	const dirs: TempDir[] = [];
	afterEach(async () => {
		for (const dir of dirs.splice(0)) await dir.remove();
	});

	test("does not retain the multi-megabyte changelog text before parsing", async () => {
		const result = await runProbe([process.execPath, fixture("changelog-static-import-heap-probe.ts")]);
		expect(result).toEqual({ retainedChangelogStrings: 0 });
	}, 30_000);

	test.each([
		["a bundle run outside its directory", false],
		["a compiled binary", true],
	])(
		"reads the emitted changelog asset from %s",
		async (_name, compile) => {
			const dir = TempDir.createSync("omp-changelog-bundle-");
			dirs.push(dir);
			const cwd = dir.join("cwd");
			await fs.mkdir(cwd);
			const missingPackageChangelog = dir.join("missing-package", "CHANGELOG.md");
			const expected = await runProbe([process.execPath, bundleProbePath, missingPackageChangelog]);
			const binaryPath = dir.join(process.platform === "win32" ? "changelog-probe.exe" : "changelog-probe");
			const bundleDir = dir.join("bundle");

			const build = await Bun.build({
				entrypoints: [bundleProbePath],
				external: ["omp-legacy-pi-modules"],
				plugins: [changelogUtilsStubPlugin],
				...(compile
					? {
							root: repoRoot,
							compile: {
								outfile: binaryPath,
								autoloadBunfig: false,
								autoloadDotenv: false,
								autoloadTsconfig: false,
								autoloadPackageJson: false,
							},
						}
					: { outdir: bundleDir, target: "bun" as const }),
			});
			expect(build.success, build.logs.map(log => log.message).join("\n")).toBe(true);

			let command = [binaryPath];
			if (!compile) {
				const outputs = await fs.readdir(bundleDir);
				expect(outputs.some(output => output.endsWith(".md"))).toBe(true);
				command = [
					process.execPath,
					path.join(
						bundleDir,
						outputs.find(output => output.endsWith(".js"))!,
					),
				];
			}
			expect(await runProbe([...command, missingPackageChangelog], cwd)).toEqual(expected);
		},
		30_000,
	);
});

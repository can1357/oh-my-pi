/**
 * Real package-manager seam for `omp.rename` migrations: the empirical assumptions
 * migrateRenamedInstall stands on, against actual package managers in temp prefixes.
 * - npm refuses to overwrite another package's bin (EEXIST) and `--force` takes it over; then
 *   `npm uninstall -g <old>` deletes the shared bin, so the repair reinstall is the NORMAL npm path.
 * - bun clobbers the bin without force, and `bun remove -g <old>` re-links it to the survivor.
 * Each scenario runs install-new/remove-old/verify and asserts the launcher runs the NEW version.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { $which, TempDir } from "@oh-my-pi/pi-utils";
import { $ } from "bun";
import {
	type InstalledVersionVerification,
	migrateRenamedInstall,
	type ReleaseInfo,
	type RenameMigrationSteps,
} from "../../src/cli/update-cli";
import { initTheme } from "../../src/ui/theme/service";

const OLD_PKG = "omp-rename-fixture-old";
const NEW_PKG = "omp-rename-fixture-new";
const OLD_VERSION = "1.0.0";
const NEW_VERSION = "2.0.0";
let fixtureDir: TempDir;
let oldDir: string;
let newDir: string;

// printVerifiedVersion renders theme glyphs, so initialize the theme like the update command does;
// one process-wide log spy lets the scenarios run concurrently.
beforeAll(async () => {
	vi.spyOn(console, "log").mockImplementation(() => {});
	initTheme();
	fixtureDir = await TempDir.create("@omp-rename-itest-");
	({ oldDir, newDir } = await makeFixtures(fixtureDir.path()));
});

afterAll(async () => {
	vi.restoreAllMocks();
	await fixtureDir.remove();
});

/** Two shared, read-only packages that expose the same `omp` bin. */
async function makeFixtures(root: string): Promise<{ oldDir: string; newDir: string }> {
	const mkpkg = async (name: string, version: string): Promise<string> => {
		const dir = path.join(root, name);
		await Bun.write(path.join(dir, "package.json"), JSON.stringify({ name, version, bin: { omp: "cli.js" } }));
		const cli = path.join(dir, "cli.js");
		await Bun.write(cli, `#!/usr/bin/env bun\nconsole.log("omp/${version}");\n`);
		await fs.chmod(cli, 0o755);
		return dir;
	};
	return { oldDir: await mkpkg(OLD_PKG, OLD_VERSION), newDir: await mkpkg(NEW_PKG, NEW_VERSION) };
}

/**
 * Runs the installed launcher and parses its version, mirroring verifyBinaryAtPath. Its
 * `#!/usr/bin/env bun` resolves to this test's bun, placed first on PATH.
 */
async function verifyLauncher(binDir: string, expectedVersion: string): Promise<InstalledVersionVerification> {
	const launcher = path.join(binDir, "omp");
	const env = { ...process.env, PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH ?? ""}` };
	const result = await $`${launcher}`.env(env).quiet().nothrow();
	if (result.exitCode !== 0) return { ok: false, path: launcher };
	const actual = result.text().match(/\/(\d+\.\d+\.\d+)/)?.[1];
	return { ok: actual === expectedVersion, actual, path: launcher };
}

const RELEASE: ReleaseInfo = {
	tag: `v${NEW_VERSION}`,
	version: NEW_VERSION,
	packages: { pkg: NEW_PKG, natives: "@oh-my-pi/pi-natives" },
	registry: "https://registry.npmjs.org/",
};

/** An npm that runs (a version manager's shim can exist yet fail, e.g. mise without trusted config). */
const npmRuns =
	!!$which("npm") && Bun.spawnSync(["npm", "--version"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0;

/** Runs the migration with `install`/`removeOld` commands; returns each verification's `{ ok, actual }`. */
async function migrate(binDir: string, install: () => Promise<number>, removeOld: () => Promise<number>) {
	const verifications: InstalledVersionVerification[] = [];
	const steps: RenameMigrationSteps = {
		install,
		removeOld,
		async verify() {
			const result = await verifyLauncher(binDir, NEW_VERSION);
			verifications.push(result);
			return result;
		},
	};
	await migrateRenamedInstall(RELEASE, steps);
	return verifications.map(result => ({ ok: result.ok, actual: result.actual }));
}

describe.skipIf(process.platform === "win32" || !npmRuns)("rename migration over real npm", () => {
	it.concurrent("takes bin ownership with --force, survives the uninstall deleting the bin, and lands on the new version", async () => {
		const root = fixtureDir.path();
		const prefix = path.join(root, "npm-prefix");
		const binDir = path.join(prefix, "bin");
		const env = {
			...process.env,
			npm_config_cache: path.join(root, "npm-cache"),
			npm_config_update_notifier: "false",
			npm_config_fund: "false",
			npm_config_audit: "false",
			// mise's npm wrapper reshims after each global (un)install (~30 s on a loaded machine); useless for a private prefix.
			MISE_SKIP_RESHIM: "1",
		};

		const seed = await $`npm install -g --prefix ${prefix} ${oldDir}`.env(env).quiet().nothrow();
		expect(seed.exitCode).toBe(0);

		// The precondition for --force: a plain install of the new package fails instead of clobbering.
		const plain = await $`npm install -g --prefix ${prefix} ${newDir}`.env(env).quiet().nothrow();
		expect(plain.exitCode).not.toBe(0);
		expect(await verifyLauncher(binDir, OLD_VERSION)).toMatchObject({ ok: true, actual: OLD_VERSION });

		const verifications = await migrate(
			binDir,
			async () => (await $`npm install -g --force --prefix ${prefix} ${newDir}`.env(env).quiet().nothrow()).exitCode,
			async () => (await $`npm uninstall -g --prefix ${prefix} ${OLD_PKG}`.env(env).quiet().nothrow()).exitCode,
		);

		expect(verifications).toEqual([
			{ ok: false, actual: undefined },
			{ ok: true, actual: NEW_VERSION },
		]);
		const globalPackages = await fs.readdir(path.join(prefix, "lib", "node_modules"));
		expect(globalPackages).toContain(NEW_PKG);
		expect(globalPackages).not.toContain(OLD_PKG);
	}, 120_000);
});

describe.skipIf(process.platform === "win32")("rename migration over real bun", () => {
	it.concurrent("clobbers the old bin on install, survives removing the old package, and lands on the new version", async () => {
		const root = fixtureDir.path();
		const binDir = path.join(root, "bun-bin");
		await fs.mkdir(binDir, { recursive: true });
		const env = {
			...process.env,
			BUN_INSTALL_GLOBAL_DIR: path.join(root, "bun-global"),
			BUN_INSTALL_BIN: binDir,
		};

		const seed = await $`${process.execPath} add -g file:${oldDir}`.env(env).quiet().nothrow();
		expect(seed.exitCode).toBe(0);
		expect(await verifyLauncher(binDir, OLD_VERSION)).toMatchObject({ ok: true, actual: OLD_VERSION });

		const verifications = await migrate(
			binDir,
			async () => (await $`${process.execPath} add -g file:${newDir}`.env(env).quiet().nothrow()).exitCode,
			async () => (await $`${process.execPath} remove -g ${OLD_PKG}`.env(env).quiet().nothrow()).exitCode,
		);

		expect(verifications).toEqual([{ ok: true, actual: NEW_VERSION }]);
		const globalManifest = await Bun.file(path.join(root, "bun-global", "package.json")).json();
		expect(Object.keys(globalManifest.dependencies ?? {})).toEqual([NEW_PKG]);
	}, 120_000);
});

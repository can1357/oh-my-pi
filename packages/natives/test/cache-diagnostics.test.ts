import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import packageJson from "../package.json" with { type: "json" };

const sourceDir = path.resolve(import.meta.dir, "../native");

// Import a fresh loader in each subprocess so notice latches, require caches,
// environment overrides, and the simulated Windows platform stay isolated.
describe("native cache diagnostics", () => {
	let root: string;
	let cache: string;

	beforeEach(async () => {
		root = await fs.mkdtemp(path.join(os.tmpdir(), "natives-cache-diagnostics-"));
		cache = path.join(root, "cache");
	});

	afterEach(async () => {
		await fs.rm(root, { recursive: true, force: true });
	});

	async function loader(installed = false) {
		const packageDir = installed ? path.join(root, "node_modules/@oh-my-pi/pi-natives") : path.join(root, "package");
		const nativeDir = path.join(packageDir, "native");
		await fs.mkdir(nativeDir, { recursive: true });
		for (const name of ["loader-state.js", "version-sentinel.js", "embedded-addon.js"]) {
			await fs.copyFile(path.join(sourceDir, name), path.join(nativeDir, name));
		}
		await Bun.write(path.join(packageDir, "package.json"), JSON.stringify(packageJson));
		return nativeDir;
	}

	function load(
		nativeDir: string,
		{ platform = process.platform, candidate }: { platform?: string; candidate?: string } = {},
	) {
		const script = `
			import { createRequire } from "node:module";
			import { loadNative, nativeAddonStatus } from ${JSON.stringify(path.join(nativeDir, "loader-state.js"))};
			Object.defineProperty(process, "platform", { value: ${JSON.stringify(platform)} });
			${
				candidate
					? `
				createRequire(import.meta.url).cache[${JSON.stringify(candidate)}] = { exports: {
					countTokens() {}, executeShell() {}, visibleWidth() {},
					DesktopSession: class { capture() {} execute() {} close() {} },
				} };
			`
					: ""
			}
			loadNative();
			console.log(JSON.stringify(nativeAddonStatus()));
		`;
		return Bun.spawnSync([process.execPath, "--eval", script], {
			env: {
				...process.env,
				PI_COMPILED: "",
				PI_NATIVES_DIR: cache,
				PI_NATIVE_VARIANT: "baseline",
				PI_DEBUG_STARTUP: "",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
	}

	it("names version-matched and embedded cache fallback for a workspace failure", async () => {
		const child = load(await loader());
		expect(child.exitCode).not.toBe(0);
		const message = child.stderr.toString();
		expect(message).toContain(`Prebuilt addons for this release: ${path.join(cache, packageJson.version)}`);
		expect(message).toContain("including embedded-* subdirectories");
		expect(message).toContain("PI_NATIVES_DIR");
	});

	it("does not advertise workspace cache fallback for an installed failure", async () => {
		const child = load(await loader(true), { platform: "linux" });
		expect(child.exitCode).not.toBe(0);
		const message = child.stderr.toString();
		expect(message).toContain("try reinstalling");
		expect(message).not.toContain("Prebuilt addons for this release");
		expect(message).not.toContain("embedded-*");
		expect(message).not.toContain("PI_NATIVES_DIR");
	});

	it("retains Windows installed staging guidance without embedded fallback", async () => {
		const child = load(await loader(true), { platform: "win32" });
		expect(child.exitCode).not.toBe(0);
		const message = child.stderr.toString();
		expect(message).toContain("staged");
		expect(message).toContain(path.join(cache, packageJson.version));
		expect(message).toContain("PI_NATIVES_DIR");
		expect(message).not.toContain("embedded-*");
	});

	it.each(["", "embedded-123abc"])(
		"accepts a pre-sentinel cache addon without a rebuild notice (%s)",
		async subdir => {
			const nativeDir = await loader();
			const filename = `pi_natives.${process.platform}-${process.arch}${process.arch === "x64" ? "-baseline" : ""}.node`;
			const candidate = path.join(cache, packageJson.version, subdir, filename);
			await fs.mkdir(path.dirname(candidate), { recursive: true });
			await Bun.write(candidate, "pre-sentinel fixture");
			const child = load(nativeDir, { candidate });
			expect(child.exitCode, child.stderr.toString()).toBe(0);
			expect(JSON.parse(child.stdout.toString())).toMatchObject({ path: candidate, version: null, stale: true });
			expect(child.stderr.toString()).not.toContain("bun run build:native");
		},
	);

	it("keeps the rebuild notice for a pre-sentinel local development addon", async () => {
		const nativeDir = await loader();
		const filename = `pi_natives.${process.platform}-${process.arch}${process.arch === "x64" ? "-baseline" : ""}.node`;
		const candidate = path.join(nativeDir, filename);
		await Bun.write(candidate, "pre-sentinel fixture");
		const child = load(nativeDir, { candidate });
		expect(child.exitCode, child.stderr.toString()).toBe(0);
		expect(JSON.parse(child.stdout.toString())).toMatchObject({ path: candidate, version: null, stale: true });
		expect(child.stderr.toString()).toContain(candidate);
		expect(child.stderr.toString()).toContain("bun run build:native");
	});
});

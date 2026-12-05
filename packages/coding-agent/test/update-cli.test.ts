import { afterEach, beforeEach, describe, expect, it, type Mock, spyOn, vi } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { BuildAnswer, BuildPatch, Fetch } from "@oh-my-pi/pi-coding-agent/cli/build-service";
import * as pluginCli from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import * as updateCli from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import Update from "@oh-my-pi/pi-coding-agent/commands/update";
import { $which, removeWithRetries } from "@oh-my-pi/pi-utils";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";
import type { Subprocess } from "bun";
import * as evalSpawnOptions from "../src/eval/py/spawn-options";

const miseBinary = Bun.env.MISE_BIN ?? $which("mise");
const npmBinary = $which("npm");
/** npm before 11.10.0 ignores `min-release-age`; probed from a neutral dir since workspaces abort the query. */
const npmSupportsReleaseAge = (() => {
	if (!npmBinary) return false;
	const probe = Bun.spawnSync([npmBinary, "config", "get", "min-release-age"], { cwd: os.tmpdir(), stderr: "ignore" });
	return probe.exitCode === 0 && probe.stdout.toString().trim() !== "undefined";
})();

/** Loopback server answering JSON from `route(pathname)`, 404 when it returns undefined. */
function serveJson(route: (pathname: string) => unknown) {
	return Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			const body = route(new URL(request.url).pathname);
			return body === undefined ? new Response("not found", { status: 404 }) : Response.json(body);
		},
	});
}

/** HOME inside `root`, plus bogus proxies so a corporate proxy cannot intercept the loopback server. */
function sandboxEnv(root: string): Record<string, string> {
	const proxy = "http://127.0.0.1:9";
	const home = path.join(root, "home");
	return { HOME: home, HTTP_PROXY: proxy, HTTPS_PROXY: proxy, ALL_PROXY: proxy, NO_PROXY: "127.0.0.1,localhost" };
}

async function spawnText(argv: string[], env: Record<string, string | undefined>, cwd: string) {
	const proc = Bun.spawn(argv, { env, cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr, exitCode] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	return { out: stdout + stderr, exitCode };
}

const tempDirs: string[] = [];
let logSpy: Mock<typeof console.log>;

beforeEach(() => {
	logSpy = spyOn(console, "log").mockImplementation(() => {});
});

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});

async function makeTempDir(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-update-test-")));
	tempDirs.push(dir);
	return dir;
}

/** Run `fn` with `process.platform` reporting `platform` until its promise settles. */
async function withPlatform<T>(platform: NodeJS.Platform, fn: () => T | Promise<T>): Promise<T> {
	const descriptor = Object.getOwnPropertyDescriptor(process, "platform");
	if (!descriptor) throw new Error("process.platform descriptor missing");
	Object.defineProperty(process, "platform", { ...descriptor, value: platform });
	try {
		return await fn();
	} finally {
		Object.defineProperty(process, "platform", descriptor);
	}
}

/** A checked build service answer offering `content` as `version`, without a patch unless overridden. */
function buildAnswer(version: string, content: string | Uint8Array, overrides: Partial<BuildAnswer> = {}): BuildAnswer {
	return {
		version,
		file: { name: "omp-linux-x64", size: Buffer.byteLength(content), sha256: Bun.SHA256.hash(content, "hex") },
		download: "https://r2.test/omp-linux-x64",
		...overrides,
	};
}

/** Fetch stand-in serving `body` at the build's whole-file download URL and nothing else. */
function serveDownload(build: BuildAnswer, body: string | Uint8Array | ReadableStream<Uint8Array>): Fetch {
	return async input => {
		if (String(input) === build.download) return new Response(body);
		throw new Error(`Unexpected request: ${String(input)}`);
	};
}

function releaseInfo(version: string, packages: updateCli.ReleaseInfo["packages"]): updateCli.ReleaseInfo {
	return { tag: `v${version}`, version, packages, registry: "https://registry.npmjs.org/" };
}

/** A shell script standing in for a release binary that reports `version`. */
const exeFor = (version: string) => `#!/bin/sh\necho omp/${version}\n`;

/** Update temp, backup, and patch files left behind in `dir`. */
async function residue(dir: string): Promise<string[]> {
	return (await fs.readdir(dir)).filter(name => /\.(new|bak|patch)$/.test(name));
}

/** npm's global layout: `<prefix>/bin` + `<prefix>/lib/node_modules` on POSIX; both rooted at `<prefix>` on Windows. */
function npmGlobalLayout(prefix: string): { binDir: string; nodeModulesDir: string } {
	return process.platform === "win32"
		? { binDir: prefix, nodeModulesDir: path.join(prefix, "node_modules") }
		: { binDir: path.join(prefix, "bin"), nodeModulesDir: path.join(prefix, "lib", "node_modules") };
}

/** Symlinks `alias` to `target`, creating the alias's parent; `relative` stores the target relative to it. */
async function linkAlias(alias: string, target: string, relative = false): Promise<void> {
	await fs.mkdir(path.dirname(alias), { recursive: true });
	await fs.symlink(relative ? path.relative(path.dirname(alias), target) : target, alias);
}

describe("update command plugin dispatch", () => {
	it("routes -l to plugin upgrade and other flags to the app updater", async () => {
		const config: CliConfig = { bin: "omp", version: "0.0.0-test", commands: new Map() };
		const pluginSpy = spyOn(pluginCli, "runPluginCommand").mockResolvedValue(undefined);
		const updateSpy = spyOn(updateCli, "runUpdateCommand").mockResolvedValue({ kind: "current" });

		await new Update(["-l"], config).run();
		expect(pluginSpy).toHaveBeenCalledWith({ action: "upgrade", args: [], flags: {} });
		expect(updateSpy).not.toHaveBeenCalled();

		pluginSpy.mockClear();
		await new Update(["--check", "--force"], config).run();
		expect(updateSpy).toHaveBeenCalledWith({ force: true, check: true, channel: undefined });
		expect(pluginSpy).not.toHaveBeenCalled();
	});
});

describe("parseReportedVersion", () => {
	// Regression: dropping `-canary.1` made a correct canary look like a stale launcher needing repair.
	it.each([
		["omp/18.0.6-canary.1", "18.0.6-canary.1"],
		["omp/18.0.5", "18.0.5"],
		["not a version", undefined],
		["node/18.0.5", undefined],
		["codex/18.0.5", undefined],
	])("parses %p as %p", (output, expected) => {
		expect(updateCli.parseReportedVersion(output)).toBe(expected);
	});
});

describe("update-cli install target detection", () => {
	const localBin = "/home/u/.local/bin";
	const bunBin = "/Users/test/.bun/bin";
	const winBunBin = "C:/Users/test/.bun/bin";
	const miseDir = "/Users/test/.local/share/mise";
	const miseBin = `${miseDir}/installs/github-can1357-oh-my-pi/latest/bin`;

	it.each<[string, string, string | undefined, updateCli.UpdateMethodResolutionOptions, NodeJS.Platform?]>([
		["nix", "/nix/store/0123456789-omp-17.2.15/bin/omp", "/nix/store/9876543210-bun-1.3.14/bin", {}],
		["bun", `${bunBin}/omp`, bunBin, {}],
		["npm", "/Users/test/.npm-global/bin/omp", undefined, { npmBinDir: "/Users/test/.npm-global/bin" }],
		["npm", "C:\\Users\\test\\AppData\\Roaming\\npm\\omp.cmd", undefined, {}],
		// Regression: a plain file in a bin dir overlapping the installer's is the standalone binary
		// (directory containment alone sent it to `npm install -g`, which failed with EEXIST).
		["binary", `${localBin}/omp`, undefined, { npmBinDir: localBin, ompIsRegularFile: true }, "linux"],
		["binary", `${localBin}/omp`, localBin, { ompIsRegularFile: true }, "linux"],
		["npm", `${localBin}/omp`, undefined, { npmBinDir: localBin, ompIsRegularFile: false }],
		// Windows bun launchers are regular-file .exe shims marked by bun's `.bunx` sidecar. Without it the .exe
		// is a standalone binary that took over; `bun install -g` would hit EBUSY on it and pin the old version.
		["bun", `${winBunBin}/omp.exe`, winBunBin, { ompIsRegularFile: true, bunShimMarker: true }, "win32"],
		["binary", `${winBunBin}/omp.exe`, winBunBin, { ompIsRegularFile: true }, "win32"],
		["binary", "/Users/test/.local/bin/omp", bunBin, {}],
		["binary", "/Users/test/.local/bin/omp", undefined, {}],
		["mise", `${miseBin}/omp`, undefined, { miseBinDirs: [miseBin] }],
		["mise", `${miseDir}/shims/omp`, undefined, { miseDataDir: miseDir }],
	])("resolves %s for %s (bun bin %s, %j, %s)", async (expected, ompPath, bunBinDir, options, platform) => {
		const method = await withPlatform(platform ?? process.platform, () =>
			updateCli.resolveUpdateMethodForTest(ompPath, bunBinDir, options),
		);
		expect<string>(method).toBe(expected);
	});

	it("uses Homebrew update when prioritized omp resolves into the Homebrew formula", async () => {
		const dir = await makeTempDir();
		const prefix = path.join(dir, "opt", "omp");
		await Bun.write(path.join(prefix, "bin", "omp"), "binary");
		await linkAlias(path.join(dir, "bin", "omp"), path.join(prefix, "bin", "omp"));

		const method = updateCli.resolveUpdateMethodForTest(path.join(dir, "bin", "omp"), bunBin, {
			homebrewPrefix: prefix,
		});
		expect(method).toBe("brew");
	});

	// `bun pm bin -g` and `$which` can name one directory through different strings
	// (e.g. Scoop's ~/.bun junction); containment must compare real paths.
	it("classifies omp as bun-managed when either it or the bun bin dir is reached through a symlink", async () => {
		const dir = await makeTempDir();
		const realBinDir = path.join(dir, "real", "bin");
		const linkedBinDir = path.join(dir, "link-bin");
		await Bun.write(path.join(realBinDir, "omp"), "#!/bin/sh\n");
		await fs.symlink(realBinDir, linkedBinDir, "dir");

		expect(updateCli.resolveUpdateMethodForTest(path.join(linkedBinDir, "omp"), realBinDir)).toBe("bun");
		expect(updateCli.resolveUpdateMethodForTest(path.join(realBinDir, "omp"), linkedBinDir)).toBe("bun");
	});

	const npmLayout = npmGlobalLayout(".npm-global");

	// A foreign alias keeps pointing at the standalone binary it names. #8732: on a binary-only release an admin's
	// shared-install launcher must also resolve to the real binary (writing beside it hits EACCES, replacing it
	// shadows the shared copy). Only a package-manager launcher is replaced in place, keeping the PATH entry live.
	it.each([
		["a foreign npm-bin alias", path.join(npmLayout.binDir, "omp"), ".local/bin/omp", true, false],
		["a Bun-bin alias into ~/.bun/custom", ".bun/bin/omp", ".bun/custom/omp", true, true],
		["a foreign launcher on a binary-only release", "usr/local/bin/omp", "opt/omp/bin/omp", false, false],
		[
			"a package-manager launcher on a binary-only release",
			path.join(npmLayout.binDir, "omp"),
			path.join(npmLayout.nodeModulesDir, "@oh-my-pi", "pi-coding-agent", "omp"),
			false,
			false,
		],
	])("targets the binary update behind %s", async (name, alias, target, allowPackageManagers, relative) => {
		const dir = await makeTempDir();
		const [aliasPath, targetPath] = [path.join(dir, alias), path.join(dir, target)];
		await Bun.write(targetPath, "binary");
		await linkAlias(aliasPath, targetPath, relative);

		const resolved = updateCli.resolveUpdateTargetFromPath(aliasPath, path.join(dir, ".bun", "bin"), {
			allowPackageManagers,
			npmBinDir: path.join(dir, npmLayout.binDir),
		});

		const inPlace = name.startsWith("a package-manager");
		const expected = {
			path: inPlace ? aliasPath : targetPath,
			replacesSymlink: inPlace,
			validateExistingTarget: !inPlace,
		};
		expect(resolved).toEqual({ method: "binary", ...expected });
		expect(await fs.realpath(aliasPath)).toBe(targetPath);
	});

	it.each<["npm" | "bun", string, string]>([
		["npm", npmLayout.binDir, npmLayout.nodeModulesDir],
		["bun", "bun-bin", path.join("bun-global", "node_modules")],
	])(
		"keeps a %s-linked checkout under its manager instead of overwriting the script",
		async (manager, bin, modules) => {
			const dir = await makeTempDir();
			const [binDir, nodeModulesDir] = [path.join(dir, bin), path.join(dir, modules)];
			const packagePath = path.join(nodeModulesDir, "@oh-my-pi", "pi-coding-agent");
			const checkoutCli = path.join(dir, "checkout", "dist", "cli.js");
			const aliasPath = path.join(binDir, "omp");
			await Bun.write(checkoutCli, "linked checkout");
			await fs.mkdir(path.dirname(packagePath), { recursive: true });
			await fs.symlink(path.join(dir, "checkout"), packagePath, "junction");
			await linkAlias(aliasPath, path.join(packagePath, "dist", "cli.js"), true);

			const resolved = updateCli.resolveUpdateTargetFromPath(aliasPath, manager === "bun" ? binDir : undefined, {
				allowPackageManagers: true,
				...(manager === "npm" ? { npmBinDir: binDir } : { bunGlobalDir: path.dirname(nodeModulesDir) }),
			});

			expect(await fs.realpath(aliasPath)).toBe(checkoutCli);
			expect(resolved).toEqual({ method: manager, path: aliasPath });
			expect(await Bun.file(checkoutCli).text()).toBe("linked checkout");
		},
	);

	it.skipIf(process.platform === "win32").each([
		[
			"a shared shebang dispatcher",
			(target: string) => Bun.write(target, "#!/bin/sh\necho dispatcher\n"),
			(target: string) => `Refusing to replace ${target}`,
		],
		[
			"a native executable that does not report an OMP version",
			(target: string) => fs.copyFile(process.execPath, target),
			() => "does not report an OMP version when run directly",
		],
	])("refuses to overwrite %s behind a foreign symlink", async (_, setup, error) => {
		const dir = await makeTempDir();
		const foreignPath = path.join(dir, "foreign");
		await setup(foreignPath);
		const original = await Bun.file(foreignPath).bytes();
		await fs.chmod(foreignPath, 0o755);
		await fs.symlink("foreign", path.join(dir, "omp"));
		const fetchImpl = vi.fn(async () => new Response());
		const resolved = updateCli.resolveUpdateTargetFromPath(path.join(dir, "omp"), undefined, {
			allowPackageManagers: true,
		});
		if (resolved.method !== "binary") throw new Error("Expected binary update target");

		const update = updateCli.updateViaBinaryAt(resolved.path, buildAnswer("18.1.13", "new binary"), {
			fetchImpl,
			validateExistingTarget: resolved.validateExistingTarget,
		});
		await expect(update).rejects.toThrow(error(foreignPath));
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(await Bun.file(foreignPath).bytes()).toEqual(original);
	});
});

describe("update-cli package manager commands", () => {
	it("targets the Homebrew tap formula and the mise GitHub backend with release-age overrides", () => {
		expect(updateCli.buildHomebrewUpdateArgs(false).join(" ")).toBe("upgrade can1357/tap/omp");
		expect(updateCli.buildHomebrewUpdateArgs(true).join(" ")).toBe("reinstall can1357/tap/omp");
		expect(updateCli.buildMiseUpgradeArgs().join(" ")).toBe("upgrade github:can1357/oh-my-pi --bump --before 0s");
		expect(updateCli.buildMiseUpgradeArgs(false).join(" ")).toBe("upgrade github:can1357/oh-my-pi --bump");
		expect(updateCli.buildMiseForceInstallArgs("15.10.5").join(" ")).toBe(
			"install --force github:can1357/oh-my-pi@15.10.5",
		);
		const miseEnv = updateCli.buildMiseUpdateEnv({ PATH: "/bin", MISE_MINIMUM_RELEASE_AGE: "24h" });
		expect(miseEnv).toEqual({ PATH: "/bin", MISE_MINIMUM_RELEASE_AGE: "0s" });
	});

	const registry = "--registry=https://registry.npmjs.org/";
	it("builds pinned bun and npm install argv", () => {
		const renamed = { pkg: "@new/omp", natives: "@new/natives" };
		const official = { pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" };
		// Bun pins the official registry and skips its manifest cache, since a lagging mirror or stale snapshot would
		// reject the version omp just read from registry.npmjs.org (#1686), and pins the natives core and platform
		// leaf to the release, since a stale leaf aborts the next launch in validateLoadedBindings (#1824).
		expect(updateCli.buildBunInstallArgs("15.7.6", "linux-x64").join(" ")).toBe(
			`install -g --no-cache --minimum-release-age=0 ${registry} @oh-my-pi/pi-coding-agent@15.7.6 @oh-my-pi/pi-natives@15.7.6 @oh-my-pi/pi-natives-linux-x64@15.7.6`,
		);
		// An unsupported tag gets no leaf, so an EBADPLATFORM swap cannot mask a `no matching version` error.
		expect(updateCli.buildBunInstallArgs("15.9.0", "linux-arm").join(" ")).toBe(
			`install -g --no-cache --minimum-release-age=0 ${registry} @oh-my-pi/pi-coding-agent@15.9.0 @oh-my-pi/pi-natives@15.9.0`,
		);
		const legacyBun = updateCli.buildBunInstallArgs("16.3.15", "linux-x64", official, {
			supportsReleaseAgeOverride: false,
		});
		expect(legacyBun.join(" ")).toBe(
			`install -g --no-cache ${registry} @oh-my-pi/pi-coding-agent@16.3.15 @oh-my-pi/pi-natives@16.3.15 @oh-my-pi/pi-natives-linux-x64@16.3.15`,
		);
		expect(updateCli.buildBunInstallArgs("17.0.0", "linux-x64", renamed).join(" ")).toBe(
			`install -g --no-cache --minimum-release-age=0 ${registry} @new/omp@17.0.0 @new/natives@17.0.0 @new/natives-linux-x64@17.0.0`,
		);
		expect(updateCli.buildNpmInstallArgs("16.3.15", "win32-x64").join(" ")).toBe(
			`install -g ${registry} @oh-my-pi/pi-coding-agent@16.3.15 @oh-my-pi/pi-natives@16.3.15 @oh-my-pi/pi-natives-win32-x64@16.3.15`,
		);
		// Only rename migrations force npm, so the old package's bin can be clobbered.
		expect(updateCli.buildNpmInstallArgs("17.0.0", "linux-x64", renamed, { force: true }).join(" ")).toBe(
			`install -g --force ${registry} @new/omp@17.0.0 @new/natives@17.0.0 @new/natives-linux-x64@17.0.0`,
		);
		for (const tag of ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"]) {
			expect(updateCli.buildBunInstallArgs("15.9.0", tag)).toContain(`@oh-my-pi/pi-natives-${tag}@15.9.0`);
		}
	});

	const bunGlobalModules = path.join("home", ".bun", "install", "global", "node_modules");
	it.each([
		[{ globalBinDir: path.join("home", ".bun", "bin") }, bunGlobalModules],
		[{ cacheDir: path.join("home", ".bun", "install", "cache") }, bunGlobalModules],
		[
			{ globalDir: path.join("r", "global"), globalBinDir: path.join("r", "bin") },
			path.join("r", "global", "node_modules"),
		],
	])("derives bun's global node_modules from %j", (locations, expected) => {
		expect(updateCli.resolveBunGlobalNodeModulesDirFromLocations(locations)).toBe(expected);
	});

	it("overrides ambient npm release-age settings with the same key, never with before", () => {
		// npm 11.10-11.14 aborts with a TypeError when before and min-release-age meet across config sources.
		const npmEnv = updateCli.buildNpmUpdateEnv({ PATH: "/bin", npm_config_min_release_age: "365" });
		expect(npmEnv).toEqual({ PATH: "/bin", npm_config_min_release_age: "0" });
		// npm predating the feature must not even see the unknown env key.
		expect(updateCli.buildNpmUpdateEnv({ PATH: "/bin" }, false)).toEqual({ PATH: "/bin" });
	});

	it.skipIf(!miseBinary)("overrides per-tool release age during actual mise upgrade resolution", async () => {
		const root = await makeTempDir();
		const latest = {
			tag_name: "v2.0.0",
			draft: false,
			prerelease: false,
			created_at: "2026-09-09T00:00:00Z",
			assets: [],
		};
		const releases = [latest, { ...latest, tag_name: "v1.0.0", created_at: "2020-01-01T00:00:00Z" }];
		using server = serveJson(pathname =>
			pathname.endsWith("/releases/latest") ? latest : pathname.endsWith("/releases") ? releases : undefined,
		);
		await Bun.write(
			path.join(root, "mise.toml"),
			`[tools]\n"github:can1357/oh-my-pi" = { version = "1", minimum_release_age = "999y", api_url = "${server.url}" }\n`,
		);
		const env = { ...process.env, ...sandboxEnv(root) };
		for (const dir of ["CACHE", "CONFIG", "DATA", "STATE"])
			env[`MISE_${dir}_DIR`] = path.join(root, dir.toLowerCase());
		const run = (args: string[]) => spawnText([miseBinary!, "-C", root, ...args, "--dry-run"], env, root);
		const wouldInstall = "Would install github:can1357/oh-my-pi@2.0.0";
		const blocked = await run(["upgrade", "github:can1357/oh-my-pi", "--bump"]);
		expect(blocked.exitCode).toBe(0);
		expect(blocked.out).not.toContain(wouldInstall);
		expect((await run(updateCli.buildMiseUpgradeArgs())).out).toContain(wouldInstall);
	});

	it.skipIf(!npmBinary || !npmSupportsReleaseAge)(
		"overrides an npmrc min-release-age during actual npm resolution",
		async () => {
			const root = await makeTempDir();
			const [old, now] = ["2020-01-01T00:00:00.000Z", new Date().toISOString()];
			const version = (v: string) => ({
				name: "omp-age-gate-probe",
				version: v,
				dist: { tarball: "http://127.0.0.1/x.tgz" },
			});
			using server = serveJson(pathname =>
				pathname.endsWith("/omp-age-gate-probe")
					? {
							name: "omp-age-gate-probe",
							"dist-tags": { latest: "2.0.0" },
							versions: { "1.0.0": version("1.0.0"), "2.0.0": version("2.0.0") },
							time: { created: old, modified: now, "1.0.0": old, "2.0.0": now },
						}
					: undefined,
			);
			// The gate lives in an npmrc FILE (the reported bug); the env overlay beats it via cross-source precedence.
			const home = path.join(root, "home");
			const prefix = path.join(root, "prefix");
			await fs.mkdir(npmGlobalLayout(prefix).nodeModulesDir, { recursive: true });
			await Bun.write(path.join(home, ".npmrc"), "min-release-age=365\n");
			const env: Record<string, string | undefined> = {
				PATH: process.env.PATH ?? "",
				...sandboxEnv(root),
				USERPROFILE: home,
				npm_config_prefix: prefix,
				npm_config_cache: path.join(root, "cache"),
				npm_config_audit: "false",
				npm_config_fund: "false",
				npm_config_update_notifier: "false",
			};
			const argv = [
				npmBinary!,
				"install",
				"-g",
				"--dry-run",
				`--registry=${server.url}`,
				"omp-age-gate-probe@2.0.0",
			];
			const gated = await spawnText(argv, env, root);
			expect(gated.exitCode).not.toBe(0);
			expect(gated.out).toMatch(/notarget|No matching version/i);
			const allowed = await spawnText(argv, { ...env, ...updateCli.buildNpmUpdateEnv({}) }, root);
			expect(allowed.exitCode).toBe(0);
			expect(allowed.out).toMatch(/add(ed)?\s+\S*omp-age-gate-probe\b[^\n]*2\.0\.0/);
		},
	);
});

describe("update-cli installer and probe console handling", () => {
	function memorySink(): { stream: Writable; text: () => string } {
		const chunks: string[] = [];
		const stream = new Writable({
			write(chunk: Buffer | string, _encoding, callback) {
				chunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
				callback();
			},
		});
		return { stream, text: () => chunks.join("") };
	}

	// Interactive `omp update` and POSIX runs keep stdio inheritance (preserving TTY progress bars and Ctrl+C
	// on Windows per PR #18874, and piped stdin on POSIX). Headless Windows runs drop stdin and pipe stdout/stderr
	// with `windowsHide: true` so libuv passes `CREATE_NO_WINDOW` instead of only `SW_HIDE`, preventing a blank
	// Windows Terminal window from popping up while forwarding output to the log.
	it.each<[NodeJS.Platform, boolean, updateCli.InstallerSpawnOptions, number]>([
		["win32", true, { stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: false }, 0],
		["win32", false, { stdin: "ignore", stdout: "pipe", stderr: "pipe", windowsHide: true }, 7],
		["linux", true, { stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: false }, 0],
		["linux", false, { stdin: "inherit", stdout: "inherit", stderr: "inherit", windowsHide: false }, 3],
	])(
		"spawns runInstaller on %s with inheritableConsole=%p using %j",
		async (platform, hasConsole, expected, exitCode) => {
			spyOn(evalSpawnOptions, "hostHasInheritableConsole").mockReturnValue(hasConsole);
			const stdoutSink = memorySink();
			const stderrSink = memorySink();

			const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
				const stdout = expected.stdout === "pipe" ? new Response("installer stdout\n").body : undefined;
				const stderr = expected.stderr === "pipe" ? new Response("installer stderr\n").body : undefined;
				return { pid: 1, stdout, stderr, exited: Promise.resolve(exitCode) } as Subprocess;
			}) as typeof Bun.spawn);

			const customEnv = { PATH: process.env.PATH, OMP_INSTALL_TEST: "1" };
			const actualExit = await withPlatform(platform, () =>
				updateCli.runInstaller([process.execPath, "install", "-g"], customEnv, {
					stdout: stdoutSink.stream,
					stderr: stderrSink.stream,
				}),
			);

			expect(actualExit).toBe(exitCode);
			expect(spawnSpy).toHaveBeenCalledTimes(1);
			expect(spawnSpy).toHaveBeenCalledWith({
				cmd: [process.execPath, "install", "-g"],
				env: customEnv,
				...expected,
			});
			if (expected.stdout === "pipe") {
				expect(stdoutSink.text()).toBe("installer stdout\n");
				expect(stderrSink.text()).toBe("installer stderr\n");
			} else {
				expect(stdoutSink.text()).toBe("");
				expect(stderrSink.text()).toBe("");
			}
		},
	);

	it("honors backpressure and waits for pending writes to flush without closing parent stdio", async () => {
		spyOn(evalSpawnOptions, "hostHasInheritableConsole").mockReturnValue(false);
		const chunks = ["aaaa1111", "bbbb2222", "cc"];
		let pulled = 0;
		const stdoutStream = new ReadableStream<Uint8Array>({
			pull(controller) {
				const next = chunks[pulled++];
				if (next !== undefined) controller.enqueue(new TextEncoder().encode(next));
				else controller.close();
			},
		});
		const stderrStream = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(new TextEncoder().encode("err-tail\n"));
				controller.close();
			},
		});
		spyOn(Bun, "spawn").mockImplementation((() => {
			return { pid: 1, stdout: stdoutStream, stderr: stderrStream, exited: Promise.resolve(0) } as Subprocess;
		}) as typeof Bun.spawn);

		const written: string[] = [];
		const pendingWrites: Array<() => void> = [];
		let writeArrived = Promise.withResolvers<void>();
		let maxInFlight = 0;
		let inFlight = 0;
		const slowStdout = new Writable({
			highWaterMark: 4,
			write(chunk: Buffer | string, _encoding, callback) {
				written.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
				inFlight++;
				maxInFlight = Math.max(maxInFlight, inFlight);
				pendingWrites.push(() => {
					inFlight--;
					callback();
				});
				const current = writeArrived;
				writeArrived = Promise.withResolvers<void>();
				current.resolve();
			},
		});
		const errChunks: string[] = [];
		const slowStderr = new Writable({
			highWaterMark: 4,
			write(chunk: Buffer | string, _encoding, callback) {
				errChunks.push(typeof chunk === "string" ? chunk : chunk.toString("utf8"));
				queueMicrotask(callback);
			},
		});

		const waitForWriteCount = async (count: number): Promise<void> => {
			while (written.length < count) await writeArrived.promise;
		};

		let resolved = false;
		const run = withPlatform("win32", () =>
			updateCli.runInstaller([process.execPath, "install", "-g"], process.env, {
				stdout: slowStdout,
				stderr: slowStderr,
			}),
		).then(code => {
			resolved = true;
			return code;
		});

		// Chunk 1 ("aaaa1111", >= highWaterMark 4) applies backpressure; chunk 2 must wait for drain.
		await waitForWriteCount(1);
		await Bun.sleep(10);
		expect(written).toEqual(["aaaa1111"]);
		expect(pendingWrites).toHaveLength(1);
		expect(resolved).toBe(false);

		// Releasing chunk 1 lets chunk 2 arrive and pause on backpressure again.
		pendingWrites.shift()!();
		await waitForWriteCount(2);
		await Bun.sleep(10);
		expect(written).toEqual(["aaaa1111", "bbbb2222"]);
		expect(pendingWrites).toHaveLength(1);
		expect(resolved).toBe(false);

		// Releasing chunk 2 lets the final small chunk (< highWaterMark) write; runInstaller must wait for its flush.
		pendingWrites.shift()!();
		await waitForWriteCount(3);
		await Bun.sleep(10);
		expect(written).toEqual(["aaaa1111", "bbbb2222", "cc"]);
		expect(pendingWrites).toHaveLength(1);
		expect(resolved).toBe(false);

		pendingWrites.shift()!();
		expect(await run).toBe(0);
		expect(maxInFlight).toBe(1);
		expect(errChunks.join("")).toBe("err-tail\n");
		expect(slowStdout.writableEnded).toBe(false);
		expect(slowStderr.writableEnded).toBe(false);
	});

	it("runs quiet post-update commands through ptree with windowsHide and piped stdio", async () => {
		// Regression: Bun Shell (`$`) does not pass CREATE_NO_WINDOW on Windows, so quiet helper probes and
		// post-update hooks inside the detached auto-update worker still allocated a Windows console host.
		const spawnSpy = spyOn(Bun, "spawn").mockImplementation((() => {
			return {
				pid: 1,
				exitCode: 0,
				signalCode: null,
				killed: false,
				stdout: new Response("").body,
				stderr: new Response("").body,
				exited: Promise.resolve(0),
			} as Subprocess;
		}) as typeof Bun.spawn);

		await updateCli.syncRelayAfterVerifiedUpdate(process.execPath);

		expect(spawnSpy).toHaveBeenCalledTimes(1);
		expect(spawnSpy).toHaveBeenCalledWith(
			[process.execPath, "browser-relay", "sync"],
			expect.objectContaining({
				stdin: "ignore",
				stdout: "pipe",
				stderr: "pipe",
				windowsHide: true,
			}),
		);
	});

	it.skipIf(process.platform !== "win32")(
		"allocates no Win32 console window across runInstaller, quiet .cmd shims, and runAsBun in a detached worker",
		async () => {
			const dir = await makeTempDir();
			const logPath = path.join(dir, "auto-update.log");
			const probeScript = path.join(dir, "probe-console.ts");
			const quietShim = path.join(dir, "quiet-shim.cmd");
			const quietOutPath = path.join(dir, "quiet-hwnd.txt");
			const runAsBunOutPath = path.join(dir, "run-as-bun-hwnd.txt");
			const workerScript = path.join(dir, "headless-worker.ts");
			const updateCliUrl = pathToFileURL(path.resolve(import.meta.dir, "../src/cli/update-cli.ts")).href;
			const runtimeInstallUrl = pathToFileURL(
				path.resolve(import.meta.dir, "../../utils/src/runtime-install.ts"),
			).href;

			await Bun.write(
				probeScript,
				[
					'import * as fs from "node:fs";',
					'import { dlopen, FFIType } from "bun:ffi";',
					'const lib = dlopen("kernel32.dll", { GetConsoleWindow: { args: [], returns: FFIType.ptr } });',
					"const hwnd = lib.symbols.GetConsoleWindow();",
					"lib.close();",
					'const line = process.argv[2] + "=" + String(hwnd);',
					'if (process.argv[3]) fs.writeFileSync(process.argv[3], line + "\\n");',
					"console.log(line);",
					'console.error(process.argv[2] + "_STDERR_OK");',
				].join("\n"),
			);
			await Bun.write(
				quietShim,
				`@echo off\r\n"${process.execPath}" "${probeScript}" QUIET_CMD_HWND "${quietOutPath}"\r\n`,
			);
			await Bun.write(
				workerScript,
				[
					`import { runInstaller, syncRelayAfterVerifiedUpdate } from ${JSON.stringify(updateCliUrl)};`,
					`import { runAsBun } from ${JSON.stringify(runtimeInstallUrl)};`,
					`const installerCode = await runInstaller([process.execPath, ${JSON.stringify(probeScript)}, "INSTALLER_HWND"]);`,
					`await syncRelayAfterVerifiedUpdate(${JSON.stringify(quietShim)});`,
					`const bunResult = await runAsBun([${JSON.stringify(probeScript)}, "RUN_AS_BUN_HWND", ${JSON.stringify(runAsBunOutPath)}]);`,
					"process.exit(installerCode !== 0 ? installerCode : bunResult.exitCode);",
				].join("\n"),
			);

			const fd = nodeFs.openSync(logPath, "w");
			let worker: Subprocess;
			try {
				worker = Bun.spawn({
					cmd: [process.execPath, workerScript],
					detached: true,
					stdin: "ignore",
					stdout: fd,
					stderr: fd,
					windowsHide: true,
				});
			} finally {
				nodeFs.closeSync(fd);
			}

			expect(await worker.exited).toBe(0);
			const log = await Bun.file(logPath).text();
			expect(log).toContain("INSTALLER_HWND=null");
			expect(log).toContain("INSTALLER_HWND_STDERR_OK");
			expect(await Bun.file(quietOutPath).text()).toContain("QUIET_CMD_HWND=null");
			expect(await Bun.file(runAsBunOutPath).text()).toContain("RUN_AS_BUN_HWND=null");
		},
	);
});

describe("update-cli npm rename contract", () => {
	it.each([
		[
			{ omp: { rename: { package: "@new/omp", natives: "@new/natives" } } },
			{ pkg: "@new/omp", natives: "@new/natives" },
		],
		[{ omp: { rename: { package: "@new/omp" } } }, { pkg: "@new/omp", natives: undefined }],
		[{ omp: { rename: { package: "" } } }, undefined],
		[{ omp: { rename: "@new/omp" } }, undefined],
		[{ omp: {} }, undefined],
		[undefined, undefined],
	])("resolves the omp.rename pointer in %j", (manifest, expected) => {
		expect(updateCli.resolveReleaseRename(manifest)).toEqual(expected);
	});

	const oldPackages = ["@oh-my-pi/pi-coding-agent", "@oh-my-pi/pi-natives"];
	it.each([
		["@new/natives", "darwin-arm64", [...oldPackages, "@oh-my-pi/pi-natives-darwin-arm64"]],
		["@new/natives", "linux-arm", oldPackages],
		// Agent-only rename: cleanup must not strip the addon the new install pinned.
		["@oh-my-pi/pi-natives", "darwin-arm64", oldPackages.slice(0, 1)],
		["@oh-my-pi/pi-natives", "linux-arm", oldPackages.slice(0, 1)],
	])("cleans up old packages when natives move to %s on %s", (natives, tag, expected) => {
		expect(updateCli.buildRenameCleanupPackages({ pkg: "@new/omp", natives }, tag)).toEqual(expected);
	});
});

describe("migrateRenamedInstall transaction", () => {
	const release = releaseInfo("999.1.0", { pkg: "@new/omp", natives: "@new/natives" });
	const restored = "install removeOld verify install verify";

	/** Steps returning scripted exit codes / verification results in order, recording each call. */
	function scriptedSteps(install: number[], verify: boolean[], removeOld = 0) {
		const calls: string[] = [];
		const steps: updateCli.RenameMigrationSteps = {
			async install() {
				calls.push("install");
				return install.shift() ?? 0;
			},
			async removeOld() {
				calls.push("removeOld");
				return removeOld;
			},
			async verify() {
				calls.push("verify");
				return verify.shift() ? { ok: true, actual: "999.1.0", path: "/bin/omp" } : { ok: false, path: "/bin/omp" };
			},
		};
		return { steps, calls };
	}

	it.each([
		["installs the new package, then removes the old one and verifies", [0], [true], "install removeOld verify"],
		["reinstalls to restore the bin link when removal breaks verification", [0, 0], [false, true], restored],
	])("%s", async (_, install, verify, calls) => {
		const scripted = scriptedSteps(install, verify);
		await updateCli.migrateRenamedInstall(release, scripted.steps);
		expect(scripted.calls.join(" ")).toBe(calls);
	});

	it.each<[NodeJS.Platform, number[], boolean[], RegExp, string]>([
		// A failed new install leaves the old one untouched.
		["linux", [1], [], /left untouched/, "install"],
		["linux", [0, 0], [false, false], /curl -fsSL https:\/\/omp\.sh\/install/, restored],
		// Windows gets the PowerShell hint and never a `| sh` pipe.
		["win32", [0, 0], [false, false], /^(?!.*\| sh).*irm https:\/\/omp\.sh\/install\.ps1/s, restored],
	])("on %s, install %j / verify %j aborts with %s", async (platform, install, verify, hint, calls) => {
		const scripted = scriptedSteps(install, verify);
		await withPlatform(platform, () =>
			expect(updateCli.migrateRenamedInstall(release, scripted.steps)).rejects.toThrow(hint),
		);
		expect(scripted.calls.join(" ")).toBe(calls);
	});

	it("treats old-package removal failure as a warning when the new install verifies", async () => {
		const { steps, calls } = scriptedSteps([0], [true], 1);

		await updateCli.migrateRenamedInstall(release, steps);
		expect(calls).toEqual(["install", "removeOld", "verify"]);
		expect(logSpy.mock.calls.some(([line]) => String(line).includes("could not remove the old"))).toBe(true);
	});
});

describe("update-cli manager update recovery", () => {
	const release = releaseInfo("18.0.1", { pkg: "@oh-my-pi/pi-coding-agent", natives: "@oh-my-pi/pi-natives" });
	const launcherPath = "C:/Users/test/AppData/Roaming/npm/omp.cmd";
	const repair = `repair:${launcherPath}`;
	const failed = new Error("npm install failed with exit code 1");
	const reports = (actual?: string) => ({ ok: false, path: launcherPath, actual });
	type InstallResult = updateCli.InstalledVersionVerification | Error | undefined;

	/** Manager steps whose install yields `install` (thrown when an Error), recording each call. */
	function managerUpdate(install: InstallResult, verify = reports(), repairError?: Error) {
		const calls: string[] = [];
		const steps: updateCli.ManagerUpdateSteps = {
			manager: "npm",
			async install() {
				calls.push("install");
				if (install instanceof Error) throw install;
				return install;
			},
			async verify() {
				calls.push("verify");
				return verify;
			},
			async repair(target) {
				calls.push(`repair:${target}`);
				if (repairError) throw repairError;
			},
		};
		return { calls, run: updateCli.updateViaManager(release, launcherPath, steps) };
	}

	it.each<[string, InstallResult, string]>([
		// npm can leave no `omp` at all when a locked file breaks its own rollback.
		["takes the launcher over when the failed install left nothing on PATH", failed, `install verify ${repair}`],
		// bun aborts mid-install on a locked file, leaving a launcher that cannot run.
		["takes the launcher over when it can no longer report a version", reports(), `install ${repair}`],
		["takes the launcher over when the previous version remains", reports("17.4.2"), `install ${repair}`],
		["leaves a concurrently installed newer launcher untouched", reports("18.0.2"), "install"],
		["keeps a verified manager install untouched", { ok: true, path: launcherPath, actual: "18.0.1" }, "install"],
		["defers to a rename migration that already verified and reported", undefined, "install"],
	])("%s", async (_, install, calls) => {
		const update = managerUpdate(install);
		await update.run;
		expect(update.calls.join(" ")).toBe(calls);
	});

	it("surfaces the install failure without a takeover when the previous launcher still runs", async () => {
		const update = managerUpdate(failed, reports("17.4.2"));
		await expect(update.run).rejects.toThrow("exit code 1");
		expect(update.calls).toEqual(["install", "verify"]);
	});

	it("reports the failed repair with the install failure as its cause", async () => {
		await expect(managerUpdate(failed, reports(), new Error("no binary asset")).run).rejects.toThrow(
			"update did not produce a working launcher and binary repair failed: Error: no binary asset",
		);
	});
});

describe("update-cli bun cache pruning", () => {
	/** `<name>/<version>` cached as a `<name>/<version>@@@1` marker plus its materialized package. */
	function cacheEntry(dir: string, entry: string) {
		const slash = entry.lastIndexOf("/");
		const [name, token] = [entry.slice(0, slash), `${entry.slice(slash + 1)}@@@1`];
		const files = [path.join(dir, name, token), path.join(dir, `${name}@${token}`, "package.json")];
		return { name, version: token.split("@@")[0], files };
	}

	const utils = "@oh-my-pi/pi-utils";
	const [older, newer] = ["1.0.99999999999999999999", "1.0.100000000000000000000"];
	it.each<[string, string[], string[] | undefined, [number, number], string[]]>([
		[
			"keeps only the newest cached version of filtered packages",
			["react/18.3.1", "react/19.2.6", `${utils}/15.7.6`, `${utils}/15.8.0`, "chalk/4.1.2", "chalk/5.6.2"],
			["react", utils],
			[2, 4],
			["react/18.3.1", `${utils}/15.7.6`],
		],
		["keeps registry-qualified markers with their package", ["pkg/1.0.0@@registry.npmjs.org"], ["pkg"], [1, 0], []],
		["prefers stable over prerelease", ["pkg/1.0.0-beta.1", "pkg/1.0.0"], undefined, [1, 2], ["pkg/1.0.0-beta.1"]],
		["compares huge numeric segments exactly", [`pkg/${older}`, `pkg/${newer}`], ["pkg"], [1, 2], [`pkg/${older}`]],
	])("%s", async (_, entries, filter, [scannedPackages, removedEntries], removed) => {
		const dir = await makeTempDir();
		for (const entry of entries) {
			const { name, version, files } = cacheEntry(dir, entry);
			await Bun.write(files[0], "");
			await Bun.write(files[1], JSON.stringify({ name, version }));
		}

		const result = await updateCli.pruneBunInstallCache(dir, filter && new Set(filter));
		expect(result).toEqual({ scannedPackages, removedEntries });

		for (const entry of entries) {
			const kept = !removed.includes(entry);
			const exists = await Promise.all(cacheEntry(dir, entry).files.map(p => Bun.file(p).exists()));
			expect({ entry, exists }).toEqual({ entry, exists: [kept, kept] });
		}
	});
});

describe("update-cli binary download and patches", () => {
	const installed = "installed omp 18.8.8";
	const next = "omp 18.8.9, rebuilt from the patch";
	const patchBytes = "HDIFFSF20 patch from 18.8.8 to 18.8.9";
	const patchUrl = "https://r2.test/patches/18.8.8-18.8.9";

	function patchedBuild(patch: Partial<BuildPatch> = {}): BuildAnswer {
		return buildAnswer("18.8.9", next, {
			patch: {
				fromSha256: Bun.SHA256.hash(installed, "hex"),
				fromVersion: "18.8.8",
				size: Buffer.byteLength(patchBytes),
				sha256: Bun.SHA256.hash(patchBytes, "hex"),
				url: patchUrl,
				...patch,
			},
		});
	}

	/** Install `build` over a file holding `installed`, recording every URL fetched. */
	async function install(build: BuildAnswer, applyPatch: updateCli.BinaryPatchApplier, patchBody = patchBytes) {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "omp");
		await Bun.write(targetPath, installed);
		const requested: string[] = [];
		const fetchImpl: Fetch = async input => {
			requested.push(String(input));
			if (String(input) === patchUrl) return new Response(patchBody);
			return serveDownload(build, next)(input);
		};
		await updateCli.updateViaBinaryAt(targetPath, build, {
			fetchImpl,
			applyPatch,
			verifyInstalledVersion: async version => ({ ok: true, actual: version, path: targetPath }),
		});
		return { dir, targetPath, requested };
	}

	/** Stands in for HDiffPatch: writes `output` when handed the installed base and the downloaded patch. */
	function applier(output = next): Mock<updateCli.BinaryPatchApplier> {
		return vi.fn(async (oldPath: string, patchPath: string, outPath: string) => {
			expect(await Bun.file(oldPath).text()).toBe(installed);
			expect(await Bun.file(patchPath).text()).toBe(patchBytes);
			await Bun.write(outPath, output);
			return Buffer.byteLength(output);
		});
	}

	it("rejects an altered whole-file download and leaves the installed binary in place", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "omp-linux-x64");
		const [current, altered] = [exeFor("17.0.8"), exeFor("17.1.2")];
		await Bun.write(targetPath, current);
		await fs.chmod(targetPath, 0o755);
		const build = buildAnswer("17.1.2", "x".repeat(Buffer.byteLength(altered)));

		const update = updateCli.updateViaBinaryAt(targetPath, build, { fetchImpl: serveDownload(build, altered) });
		await expect(update).rejects.toThrow("digest mismatch");
		expect(await Bun.file(targetPath).text()).toBe(current);
		if (process.platform !== "win32") expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o755);
		expect(await residue(dir)).toEqual([]);
	});

	it("builds the new binary from the patch when the installed file is its base", async () => {
		const applyPatch = applier();

		const { dir, targetPath, requested } = await install(patchedBuild(), applyPatch);

		expect(await Bun.file(targetPath).text()).toBe(next);
		expect(requested).toEqual([patchUrl]);
		expect(applyPatch).toHaveBeenCalledTimes(1);
		if (process.platform !== "win32") expect((await fs.stat(targetPath)).mode & 0o777).toBe(0o755);
		expect(await residue(dir)).toEqual([]);
	});

	const otherBase = { fromSha256: Bun.SHA256.hash("another", "hex") };
	const corruptPatch = "x".repeat(Buffer.byteLength(patchBytes));
	const rejecting = () => Promise.reject(new Error("patch made for other old data"));
	it.each<[string, Partial<BuildPatch>, string | undefined, updateCli.BinaryPatchApplier]>([
		["the installed file is not the patch's base", otherBase, undefined, applier()],
		["the downloaded patch does not match its digest", {}, corruptPatch, applier()],
		["the patch cannot be applied", {}, undefined, rejecting],
		["the patched file does not match the build", {}, undefined, applier("corrupted patch output")],
	])("downloads the whole file when %s", async (_, patch, patchBody, applyPatch) => {
		const build = patchedBuild(patch);

		const { dir, targetPath, requested } = await install(build, applyPatch, patchBody);

		expect(await Bun.file(targetPath).text()).toBe(next);
		expect(requested.at(-1)).toBe(build.download);
		expect(await residue(dir)).toEqual([]);
	});
});

describe("update-cli binary replacement", () => {
	/** Stages `new binary` as the temp beside `targetPath` (written with `old` unless undefined) and swaps it in. */
	async function swap(targetPath: string, old: string | undefined, ok: boolean, attempt = "") {
		const [tempPath, backupPath] = [`${targetPath}${attempt}.new`, `${targetPath}${attempt}.bak`];
		if (old !== undefined) await Bun.write(targetPath, old);
		await Bun.write(tempPath, "new binary");
		const verification = ok ? { ok, actual: "15.1.8", path: targetPath } : { ok, path: targetPath };
		const result = updateCli.replaceBinaryForUpdate({
			targetPath,
			tempPath,
			backupPath,
			expectedVersion: "15.1.8",
			verifyInstalledVersion: async () => verification,
		});
		return { tempPath, backupPath, result };
	}

	it.each<[string, string | undefined, boolean, RegExp, string]>([
		["restores the previous binary when verification fails", "old", false, /restored previous omp binary/, "old"],
		["keeps the replacement once it reports the expected version", "old", true, /^true$/, "new binary"],
		// Repairing a launcher a failed manager reinstall deleted must land, not abort on ENOENT.
		["installs at a vacated launcher path", undefined, true, /^true$/, "new binary"],
	])("%s", async (_, old, ok, outcome, finalContent) => {
		const targetPath = path.join(await makeTempDir(), "omp");
		const { tempPath, backupPath, result } = await swap(targetPath, old, ok);

		expect(await result.then(r => String(r.ok), String)).toMatch(outcome);
		expect(await Bun.file(targetPath).text()).toBe(finalContent);
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).exists()).toBe(false);
	});

	it("treats an EPERM on backup cleanup as a successful, completed update (#845)", async () => {
		// On Windows the moved-aside binary is the running image; the next run's sweep reclaims it.
		const realUnlink = nodeFs.promises.unlink.bind(nodeFs.promises);
		spyOn(nodeFs.promises, "unlink").mockImplementation(async (p: nodeFs.PathLike) => {
			if (String(p).endsWith(".4242.bak")) throw Object.assign(new Error(`EPERM: unlink '${p}'`), { code: "EPERM" });
			return realUnlink(p);
		});
		const targetPath = path.join(await makeTempDir(), "omp.exe");

		const { tempPath, backupPath, result } = await swap(targetPath, "old", true, ".1700000000000.4242");

		expect((await result).ok).toBe(true);
		expect(await Bun.file(targetPath).text()).toBe("new binary");
		expect(await Bun.file(tempPath).exists()).toBe(false);
		expect(await Bun.file(backupPath).text()).toBe("old");
	});

	it("sweeps backups and orphaned temps while sparing in-progress temps and unrelated files", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "omp.exe");
		const stale = new Date(Date.now() - 60 * 60 * 1000);
		// Backups go regardless of age; temps and patches only once older than the download window.
		const reclaimed = [".bak", ".1700000000000.4242.bak", ".1800000000000.99.bak"];
		const staleReclaimed = [".new", ".1700000000000.4242.new", ".1700000000000.4242.0.patch"];
		// Fresh unique temps belong to a concurrent download; bare `.patch` and non-numeric middles are never ours.
		const kept = ["", ".9999999999999.7.new", ".9999999999999.7.0.patch", ".config.bak", ".config.new"];
		const staleKept = [".patch"];
		for (const suffix of [...reclaimed, ...staleReclaimed, ...kept, ...staleKept]) {
			await Bun.write(`${targetPath}${suffix}`, suffix);
		}
		for (const suffix of [...staleReclaimed, ...staleKept]) await fs.utimes(`${targetPath}${suffix}`, stale, stale);
		await Bun.write(path.join(dir, "notes.bak"), "keep me");

		await updateCli.sweepStaleUpdateArtifacts(targetPath);

		const expected = [...kept, ...staleKept].map(suffix => `omp.exe${suffix}`).concat("notes.bak");
		expect((await fs.readdir(dir)).sort()).toEqual(expected.sort());
	});

	// macOS TCC image-path requirement: a `.bak` another process still runs must survive cleanup and sweeps
	// until its image exits. `process.execPath` is a real Mach-O whose copy can be held live (copies of Apple
	// trust-cache binaries are SIGKILLed when run from a new path).
	it.skipIf(process.platform !== "darwin")("retains a backup a live process runs until it exits", async () => {
		const targetPath = path.join(await makeTempDir(), "omp");
		await fs.copyFile(process.execPath, targetPath);
		const live = Bun.spawn([targetPath, "-e", "await Bun.sleep(30000)"], { stdout: "ignore", stderr: "ignore" });
		try {
			// Real-time polling on kernel state (lsof visibility, vnode release) no test clock controls;
			// the image must be visible or the retention checks pass for the wrong reason.
			let liveImageVisible = false;
			for (let i = 0; i < 20 && !liveImageVisible; i++) {
				const seen = Bun.spawnSync(["/usr/sbin/lsof", "-t", "--", targetPath]);
				liveImageVisible = seen.exitCode === 0 && seen.stdout.toString().includes(String(live.pid));
				if (!liveImageVisible) await Bun.sleep(100);
			}
			expect(liveImageVisible).toBe(true);

			const { tempPath, backupPath, result } = await swap(targetPath, undefined, true, ".1700000000000.4242");
			expect((await result).ok).toBe(true);
			expect(await Bun.file(targetPath).text()).toBe("new binary");
			expect(await Bun.file(tempPath).exists()).toBe(false);
			expect(await Bun.file(backupPath).exists()).toBe(true);
			await updateCli.sweepStaleUpdateArtifacts(targetPath);
			expect(await Bun.file(backupPath).exists()).toBe(true);

			live.kill();
			await live.exited;
			for (let i = 0; i < 20 && (await Bun.file(backupPath).exists()); i++) {
				await updateCli.sweepStaleUpdateArtifacts(targetPath);
				await Bun.sleep(100);
			}
			expect(await Bun.file(backupPath).exists()).toBe(false);
		} finally {
			live.kill();
			await live.exited;
		}
	});
});

describe("update-cli binary-only release gating", () => {
	it.each([
		[{ omp: { dist: "binary" } }, "binary"],
		[{ omp: { dist: "npm" } }, "npm"],
		[{ omp: { dist: "cargo" } }, "binary"],
		[{ version: "1.2.3" }, undefined],
		[{ omp: {} }, undefined],
		[undefined, undefined],
	])("resolves dist of %j as %p", (manifest, expected) => {
		expect<string | undefined>(updateCli.resolveReleaseDist(manifest)).toBe(expected);
	});

	it.each<[{ version: string; dist?: "binary" | "npm" }, string, boolean]>([
		[{ version: "1.2.3", dist: "binary" }, "1.2.2", true],
		[{ version: "2.0.0", dist: "npm" }, "1.9.0", false],
		[{ version: "2.0.0" }, "1.9.0", true],
		[{ version: "2.0.0-rc.1" }, "1.9.0", true],
		[{ version: "1.10.0" }, "1.9.0", false],
		[{ version: "1.0.0" }, "2.0.0", false],
	])("forces binary for %j over %s: %p", (release, current, expected) => {
		expect(updateCli.shouldForceBinaryUpdate(release, current)).toBe(expected);
	});
});

describe("update-cli script-shim takeover", () => {
	const version = "18.0.0";
	const shims: Record<string, string> = {
		omp: "#!/bin/sh\nnode omp.js\n",
		"omp.cmd": "@node omp.js %*\n",
		"omp.ps1": "node omp.js @args\n",
	};

	/**
	 * Windows cannot launch the `#!/bin/sh` fake as `omp.exe`, so there the verifier reads the echoed
	 * version; POSIX runs it for real, by explicit path ($which cached the shim path before it moved).
	 */
	const verifyBinary =
		process.platform === "win32"
			? async (binaryPath: string, expectedVersion: string): Promise<updateCli.InstalledVersionVerification> => {
					const script = await Bun.file(binaryPath).text();
					const actual = updateCli.parseReportedVersion(script.match(/^echo (.+)$/m)?.[1] ?? "");
					return { ok: actual === expectedVersion, actual, path: binaryPath };
				}
			: undefined;

	/** Writes the npm shims (optionally with `omp.ps1` locked), then takes them over with a binary reporting `reports`. */
	async function takeOver(reports: string, lockPs1: boolean) {
		const dir = await makeTempDir();
		for (const name in shims) await Bun.write(path.join(dir, name), shims[name]);
		if (lockPs1) {
			const realRename = nodeFs.promises.rename;
			spyOn(nodeFs.promises, "rename").mockImplementation(async (from, to) => {
				if (path.basename(String(from)) === "omp.ps1")
					throw Object.assign(new Error("EPERM: locked"), { code: "EPERM" });
				return await realRename(from, to);
			});
		}
		const exe = exeFor(reports);
		const build = buildAnswer(version, exe);
		const result = updateCli.updateViaShimTakeover(path.join(dir, "omp.cmd"), build, {
			fetchImpl: serveDownload(build, exe),
			verifyBinary,
		});
		return { dir, exe, result };
	}

	// PowerShell resolves .ps1 before .exe, so an immovable omp.ps1 must be rewritten to exec the new binary.
	it.each([
		[false, []],
		[true, ["omp.ps1"]],
	])("installs omp.exe beside the shims and retires them (ps1 locked: %p)", async (lockPs1, remaining) => {
		const { dir, exe, result } = await takeOver(version, lockPs1);
		await result;

		expect(await Bun.file(path.join(dir, "omp.exe")).text()).toBe(exe);
		for (const name in shims) expect(await Bun.file(path.join(dir, name)).exists()).toBe(remaining.includes(name));
		expect(await residue(dir)).toEqual([]);
		for (const forwarder of remaining) {
			expect(await Bun.file(path.join(dir, forwarder)).text()).toContain('& "$PSScriptRoot\\omp.exe" @args');
		}
	});

	it.each([false, true])("restores the original shims on a wrong version (ps1 locked: %p)", async lockPs1 => {
		const { dir, result } = await takeOver("17.2.12", lockPs1);

		await expect(result).rejects.toThrow(
			/still reports 17\.2\.12 \(expected 18\.0\.0\); restored previous omp launcher/,
		);
		expect(await Bun.file(path.join(dir, "omp.exe")).exists()).toBe(false);
		for (const name in shims) expect(await Bun.file(path.join(dir, name)).text()).toBe(shims[name]);
		expect(await residue(dir)).toEqual([]);
	});

	it("drops bun's launcher metadata when the standalone binary takes the .exe over", async () => {
		// A leftover `omp.bunx` would keep routing updates through `bun install -g`, which cannot overwrite the `.exe`.
		const dir = await makeTempDir();
		const [targetPath, marker] = [path.join(dir, "omp.exe"), path.join(dir, "omp.bunx")];
		await Bun.write(targetPath, "bun shim");
		await Bun.write(marker, "bun launcher metadata");
		const build = buildAnswer(version, exeFor(version));

		await updateCli.updateViaBinaryAt(targetPath, build, {
			fetchImpl: serveDownload(build, exeFor(version)),
			verifyInstalledVersion: async () => ({ ok: true, actual: version, path: targetPath }),
		});

		expect(await Bun.file(targetPath).text()).toBe(exeFor(version));
		expect(await Bun.file(marker).exists()).toBe(false);
	});

	it.skipIf(process.platform === "win32")("reports the physical binary path verified after an update", async () => {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "omp");
		await Bun.write(targetPath, "old binary");
		const build = buildAnswer(version, exeFor(version));

		await updateCli.updateViaBinaryAt(targetPath, build, { fetchImpl: serveDownload(build, exeFor(version)) });

		const messages = logSpy.mock.calls.map(([message]) => String(message));
		expect(messages.some(message => message.includes(targetPath) && message.includes(version))).toBe(true);
	});

	// A Windows shim takeover retires the launcher PATH first resolved (`omp.cmd`) for one later on PATH
	// (`omp.exe`); verification must follow it, not a cached path.
	it.skipIf(process.platform === "win32")("verifyInstalledVersion re-resolves PATH after a move", async () => {
		const [first, second] = [await makeTempDir(), await makeTempDir()];
		await Bun.write(path.join(first, "omp"), exeFor("1.0.0"));
		await Bun.write(path.join(second, "omp"), exeFor("2.0.0"));
		await Promise.all([fs.chmod(path.join(first, "omp"), 0o755), fs.chmod(path.join(second, "omp"), 0o755)]);
		const originalPath = process.env.PATH;
		process.env.PATH = [first, second, originalPath].join(path.delimiter);
		try {
			expect((await updateCli.verifyInstalledVersion("2.0.0")).actual).toBe("1.0.0");
			await fs.rm(path.join(first, "omp"));
			const verified = await updateCli.verifyInstalledVersion("2.0.0");
			expect(verified).toEqual({ ok: true, actual: "2.0.0", path: path.join(second, "omp") });
		} finally {
			process.env.PATH = originalPath;
		}
	});
});

describe("update-cli concurrent binary updates", () => {
	const version = "999.0.0";
	const payload = Buffer.alloc(2048, 0x41);
	const build = buildAnswer(version, payload);
	const fastFetch = serveDownload(build, payload);
	const verify = async () => ({ ok: true, actual: version });
	const update = (targetPath: string, fetchImpl: Fetch, verifyInstalledVersion: typeof verify) =>
		updateCli.updateViaBinaryAt(targetPath, build, { fetchImpl, verifyInstalledVersion });

	async function prepare(): Promise<{ dir: string; targetPath: string }> {
		const dir = await makeTempDir();
		const targetPath = path.join(dir, "omp");
		await Bun.write(targetPath, "old binary");
		return { dir, targetPath };
	}

	// With a fixed `<binary>.new` temp, run B's pre-download unlink deleted slow run A's temp,
	// so A's chmod failed with ENOENT despite a valid digest.
	it("lets an overlapping slow run install after a fast run completes (#8434)", async () => {
		const { dir, targetPath } = await prepare();
		const [aWroteFirstChunk, letAFinish] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const slowBody = new ReadableStream<Uint8Array>({
			async start(controller) {
				controller.enqueue(payload.subarray(0, 1024));
				aWroteFirstChunk.resolve();
				await letAFinish.promise;
				controller.enqueue(payload.subarray(1024));
				controller.close();
			},
		});

		const runA = update(targetPath, serveDownload(build, slowBody), verify);
		await aWroteFirstChunk.promise;
		await update(targetPath, fastFetch, verify);
		letAFinish.resolve();
		await runA;

		expect(await Bun.file(targetPath).bytes()).toEqual(new Uint8Array(payload));
		expect(await residue(dir)).toEqual([]);
	});

	// The per-target lock serializes swap + sweep, so a concurrent run's sweep
	// cannot reclaim the live backup before a failed verification rolls it back.
	it("rolls back its backup when verification fails while another update runs", async () => {
		const { dir, targetPath } = await prepare();
		const [enteredVerify, releaseVerify] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const failingVerify = async () => {
			enteredVerify.resolve();
			await releaseVerify.promise;
			return { ok: false, actual: "0.0.0", path: targetPath };
		};

		const runA = update(targetPath, fastFetch, failingVerify);
		await enteredVerify.promise;
		const runB = update(targetPath, fastFetch, verify);
		releaseVerify.resolve();
		await expect(runA).rejects.toThrow(/still reports 0\.0\.0 \(expected 999\.0\.0\)/);
		await runB;

		expect(await Bun.file(targetPath).bytes()).toEqual(new Uint8Array(payload));
		expect(await residue(dir)).toEqual([]);
	});
});

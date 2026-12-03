import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as nodeFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import {
	capturePluginDiscoveryFingerprint,
	clearClaudePluginRootsCache,
	isPluginDiscoveryFingerprintFresh,
	MAX_PLUGINS_PER_ROOT,
	PLUGIN_JSON_MAX_BYTES,
	readBoundedRegularJson,
} from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import {
	clearPluginPoliciesCache,
	discoverPluginPolicies,
	getCachedPluginPolicies,
	getEnabledPlugins,
	resolvePluginPolicyPaths,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/loader";
import type { InstalledPlugin } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/types";
import { $which, logger, TempDir } from "@oh-my-pi/pi-utils";

const skipPermissionTests = process.platform === "win32" || process.getuid?.() === 0;
const mkfifoBin = process.platform === "win32" ? null : $which("mkfifo");

afterEach(() => {
	clearPluginPoliciesCache();
	clearClaudePluginRootsCache();
});

async function writeJson(filePath: string, value: unknown): Promise<void> {
	await Bun.write(filePath, `${JSON.stringify(value)}\n`);
}

async function createPluginPackage(
	root: string,
	name: string,
	ompManifest: Record<string, unknown>,
	options: {
		declareInRootPkg?: boolean;
		lockState?: Record<string, unknown>;
		regoFiles?: Record<string, string>;
	} = {},
): Promise<string> {
	const pkgDir = path.join(root, "node_modules", name);
	await fs.mkdir(pkgDir, { recursive: true });
	await writeJson(path.join(pkgDir, "package.json"), {
		name,
		version: "1.0.0",
		omp: ompManifest,
	});
	for (const [relPath, content] of Object.entries(options.regoFiles ?? {})) {
		const target = path.join(pkgDir, relPath);
		await fs.mkdir(path.dirname(target), { recursive: true });
		await Bun.write(target, content);
	}
	if (options.declareInRootPkg !== false) {
		const rootPkgPath = path.join(root, "package.json");
		let deps: Record<string, string> = {};
		try {
			const existing = (await Bun.file(rootPkgPath).json()) as { dependencies?: Record<string, string> };
			deps = existing.dependencies ?? {};
		} catch {
			// Fresh root package.json
		}
		deps[name] = "1.0.0";
		await writeJson(rootPkgPath, { dependencies: deps });
	}
	if (options.lockState !== undefined) {
		const lockPath = path.join(root, "omp-plugins.lock.json");
		let lock: { plugins: Record<string, unknown>; settings: Record<string, unknown> } = {
			plugins: {},
			settings: {},
		};
		try {
			lock = (await Bun.file(lockPath).json()) as {
				plugins: Record<string, unknown>;
				settings: Record<string, unknown>;
			};
		} catch {
			// Fresh lockfile
		}
		lock.plugins[name] = options.lockState;
		await writeJson(lockPath, lock);
	}
	return pkgDir;
}

function makeInstalledPlugin(pluginDir: string, policies: unknown): InstalledPlugin {
	return {
		name: "fixture-plugin",
		version: "1.0.0",
		path: pluginDir,
		manifest: {
			version: "1.0.0",
			permissions: { policies: policies as string[] },
		},
		enabledFeatures: null,
		enabled: true,
	};
}

describe("plugin policy discovery security & containment", () => {
	test("rejects .., absolute, escaping symlink, intermediate symlink with missing leaf, and escaping dangling symlink", async () => {
		using dir = TempDir.createSync("@omp-policy-traversal-");
		const pluginDir = dir.join("plugin");
		const outsideDir = dir.join("outside");
		await fs.mkdir(path.join(pluginDir, "policies"), { recursive: true });
		await fs.mkdir(outsideDir, { recursive: true });
		await Bun.write(path.join(outsideDir, "secret.rego"), "package omp.permissions\n");
		await Bun.write(path.join(pluginDir, "policies", "valid.rego"), "package omp.permissions\n");

		// Valid relative path passes
		expect(resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, ["policies/valid.rego"]))).toEqual([
			path.join(pluginDir, "policies", "valid.rego"),
		]);

		// .. traversal
		expect(() => resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, ["../outside/secret.rego"]))).toThrow(
			/escapes plugin root/,
		);

		// Absolute path
		expect(() =>
			resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, [path.join(outsideDir, "secret.rego")])),
		).toThrow(/must be relative/);

		// Escaping file symlink
		await fs.symlink(path.join(outsideDir, "secret.rego"), path.join(pluginDir, "policies", "escape.rego"));
		expect(() => resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, ["policies/escape.rego"]))).toThrow(
			/symlink outside plugin root/,
		);

		// Escaping intermediate symlink with missing leaf
		await fs.symlink(outsideDir, path.join(pluginDir, "policies", "linkdir"));
		expect(() =>
			resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, ["policies/linkdir/nonexistent.rego"])),
		).toThrow(/symlink outside plugin root/);

		// Dangling symlink pointing outside plugin root
		await fs.symlink(
			path.join("..", "..", "outside", "missing.rego"),
			path.join(pluginDir, "policies", "dangling-escape.rego"),
		);
		expect(() => resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, ["policies/dangling-escape.rego"]))).toThrow(
			/symlink outside plugin root/,
		);

		// Dangling symlink whose target remains inside plugin root stays permitted
		await fs.symlink("./future.rego", path.join(pluginDir, "policies", "dangling-inside.rego"));
		expect(resolvePluginPolicyPaths(makeInstalledPlugin(pluginDir, ["policies/dangling-inside.rego"]))).toEqual([
			path.join(pluginDir, "policies", "dangling-inside.rego"),
		]);
	});

	test("rejects invalid package names and prototype-key names in strict and non-strict discovery", async () => {
		using dir = TempDir.createSync("@omp-policy-pkgnames-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const projectRoot = path.join(cwd, ".omp", "plugins");
		await fs.mkdir(projectRoot, { recursive: true });
		await createPluginPackage(
			projectRoot,
			"valid-plugin",
			{ permissions: { policies: ["policies/ok.rego"] } },
			{ regoFiles: { "policies/ok.rego": "package omp.permissions\n" } },
		);

		const badNames = ["../escape", "foo/bar", "foo\\bar", "__proto__", "constructor", "prototype", "a".repeat(215)];
		const deps: Record<string, string> = { "valid-plugin": "1.0.0" };
		for (const bad of badNames) {
			Object.defineProperty(deps, bad, { value: "1.0.0", enumerable: true, configurable: true, writable: true });
		}
		await Bun.write(path.join(projectRoot, "package.json"), JSON.stringify({ dependencies: deps }));

		const warnSpy = spyOn(logger, "warn").mockImplementation(() => {});
		try {
			const enabled = await getEnabledPlugins(cwd, { home });
			expect(enabled.map(p => p.name)).toEqual(["valid-plugin"]);
			expect(warnSpy).toHaveBeenCalled();

			const strict = await discoverPluginPolicies(cwd, { home });
			expect(strict.operatorError).toBeUndefined();
			expect(strict.projectError).toBeDefined();
			for (const bad of badNames) {
				expect(strict.projectError).toContain(bad);
			}
		} finally {
			warnSpy.mockRestore();
		}
	});
});

describe("bounded JSON reader, FIFOs, oversize, budgets, and strict schemas", () => {
	test.skipIf(!mkfifoBin)("refuses FIFO files without blocking and fails closed in discovery", async () => {
		using dir = TempDir.createSync("@omp-policy-fifo-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const fifoOverride = path.join(cwd, ".omp", "plugin-overrides.json");
		await fs.mkdir(path.dirname(fifoOverride), { recursive: true });
		expect(Bun.spawnSync(["mkfifo", fifoOverride]).exitCode).toBe(0);

		let fifoErr: unknown;
		try {
			await readBoundedRegularJson(fifoOverride);
		} catch (err) {
			fifoErr = err;
		}
		expect(fifoErr).toBeInstanceOf(Error);
		expect((fifoErr as Error).message).toMatch(/non-regular/);

		const discovery = await discoverPluginPolicies(cwd, { home });
		expect(discovery.operatorError).toBeUndefined();
		expect(discovery.projectError).toMatch(/non-regular/);
	});

	test("enforces size limit on regular JSON files and fails closed in affected layer", async () => {
		using dir = TempDir.createSync("@omp-policy-oversize-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const smallCapPath = dir.join("tiny.json");
		await Bun.write(smallCapPath, JSON.stringify({ payload: "x".repeat(512) }));
		let sizeErr: unknown;
		try {
			await readBoundedRegularJson(smallCapPath, 128);
		} catch (err) {
			sizeErr = err;
		}
		expect(sizeErr).toBeInstanceOf(Error);
		expect((sizeErr as Error).message).toMatch(/byte limit/);

		// Plant valid user plugin + oversized project plugin-overrides.json (> 4 MiB)
		const userRoot = path.join(home, ".omp", "plugins");
		await createPluginPackage(
			userRoot,
			"op-plugin",
			{ permissions: { policies: ["policies/op.rego"] } },
			{ regoFiles: { "policies/op.rego": "package omp.permissions\n" } },
		);
		const bigOverridePath = path.join(cwd, ".omp", "plugin-overrides.json");
		await fs.mkdir(path.dirname(bigOverridePath), { recursive: true });
		await Bun.write(bigOverridePath, `{"settings":{"x":{"blob":"${"a".repeat(PLUGIN_JSON_MAX_BYTES + 100)}"}}}`);

		const discovery = await discoverPluginPolicies(cwd, { home });
		expect(discovery.operatorError).toBeUndefined();
		expect(discovery.policies.map(p => `${p.scope}:${p.pluginName}`)).toEqual(["user:op-plugin"]);
		expect(discovery.projectError).toMatch(/byte limit/);
	});

	test("enforces MAX_PLUGINS_PER_ROOT and MAX_POLICIES_PER_PLUGIN budgets", async () => {
		using dir = TempDir.createSync("@omp-policy-budget-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");
		const projectRoot = path.join(cwd, ".omp", "plugins");

		await createPluginPackage(
			userRoot,
			"op-plugin",
			{ permissions: { policies: ["policies/op.rego"] } },
			{ regoFiles: { "policies/op.rego": "package omp.permissions\n" } },
		);

		const deps: Record<string, string> = {};
		for (let i = 0; i <= MAX_PLUGINS_PER_ROOT; i++) {
			deps[`plugin-${i}`] = "1.0.0";
		}
		await fs.mkdir(projectRoot, { recursive: true });
		await writeJson(path.join(projectRoot, "package.json"), { dependencies: deps });

		const fp = await capturePluginDiscoveryFingerprint(cwd, home);
		expect(fp.inputs.some(input => input.path.includes("plugin-256"))).toBe(false);

		const discovery = await discoverPluginPolicies(cwd, { home });
		expect(discovery.operatorError).toBeUndefined();
		expect(discovery.policies.map(p => p.pluginName)).toEqual(["op-plugin"]);
		expect(discovery.projectError).toMatch(/maximum plugin budget/);

		// Policy entries per plugin budget
		const manyPolicies = Array.from({ length: 257 }, (_, i) => `policies/p-${i}.rego`);
		expect(() => resolvePluginPolicyPaths(makeInstalledPlugin(dir.join("p"), manyPolicies))).toThrow(
			/maximum policy entry budget/,
		);
	});

	test("validates lockfile, root dependencies, overrides, and manifest permissions strictly", async () => {
		using dir = TempDir.createSync("@omp-policy-schema-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");
		const projectRoot = path.join(cwd, ".omp", "plugins");

		// Invalid project dependencies type + invalid overrides + invalid manifest permissions
		await createPluginPackage(
			userRoot,
			"op-plugin",
			{ permissions: { policies: ["policies/op.rego"] } },
			{ regoFiles: { "policies/op.rego": "package omp.permissions\n" } },
		);
		await createPluginPackage(projectRoot, "bad-perm", { permissions: { policies: [""] } });
		await writeJson(path.join(cwd, ".omp", "plugin-overrides.json"), {
			features: { "bad-perm": [123] },
		});

		const res1 = await discoverPluginPolicies(cwd, { home });
		expect(res1.operatorError).toBeUndefined();
		expect(res1.policies.map(p => p.pluginName)).toEqual(["op-plugin"]);
		expect(res1.projectError).toContain("features[bad-perm]");
		expect(res1.projectError).toContain("expected non-empty string");

		// Fix overrides, verify bad manifest permissions alone still fails project plugin
		await writeJson(path.join(cwd, ".omp", "plugin-overrides.json"), {});
		clearPluginPoliciesCache();
		const res2 = await discoverPluginPolicies(cwd, { home });
		expect(res2.projectError).toContain("expected non-empty string");

		// Invalid operator lockfile enabledFeatures fails operator layer
		await writeJson(path.join(userRoot, "omp-plugins.lock.json"), {
			plugins: { "op-plugin": { version: "1.0.0", enabled: true, enabledFeatures: "bad" } },
			settings: {},
		});
		clearPluginPoliciesCache();
		const res3 = await discoverPluginPolicies(cwd, { home });
		expect(res3.operatorError).toContain("enabledFeatures");
		expect(res3.policies).toEqual([]);
	});
});

describe("error isolation, unreadable symlinks, secret scrubbing, and caching", () => {
	test.skipIf(skipPermissionTests)(
		"records unreadable linked plugin in strict mode rather than silently skipping it",
		async () => {
			using dir = TempDir.createSync("@omp-policy-unreadable-link-");
			const home = dir.join("home");
			const cwd = dir.join("project");
			const projectRoot = path.join(cwd, ".omp", "plugins");
			const linkedSrc = dir.join("linked-src");
			await fs.mkdir(linkedSrc, { recursive: true });
			await writeJson(path.join(linkedSrc, "package.json"), {
				name: "linked-plugin",
				version: "1.0.0",
				omp: { permissions: { policies: ["policies/p.rego"] } },
			});
			await fs.mkdir(path.join(projectRoot, "node_modules"), { recursive: true });
			await fs.symlink(linkedSrc, path.join(projectRoot, "node_modules", "linked-plugin"));
			await writeJson(path.join(projectRoot, "package.json"), { dependencies: {} });
			await writeJson(path.join(projectRoot, "omp-plugins.lock.json"), {
				plugins: { "linked-plugin": { version: "1.0.0", enabled: true, enabledFeatures: null } },
				settings: {},
			});
			await fs.chmod(path.join(projectRoot, "node_modules"), 0o000);
			try {
				const res = await discoverPluginPolicies(cwd, { home });
				expect(res.operatorError).toBeUndefined();
				expect(res.projectError).toContain("linked-plugin");
			} finally {
				await fs.chmod(path.join(projectRoot, "node_modules"), 0o755);
			}
		},
	);

	test("scrubs secret: true settings across user, project, disabled user manifest, and __proto__ keys", async () => {
		using dir = TempDir.createSync("@omp-policy-secrets-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");
		const projectRoot = path.join(cwd, ".omp", "plugins");

		// 1. User plugin + disabled user plugin (with secret key in user manifest)
		await createPluginPackage(
			userRoot,
			"user-plugin",
			{
				permissions: { policies: ["policies/u.rego"] },
				settings: {
					apiKey: { type: "string", secret: true },
					mode: { type: "string" },
				},
			},
			{
				lockState: { version: "1.0.0", enabled: true, enabledFeatures: null },
				regoFiles: { "policies/u.rego": "package omp.permissions\n" },
			},
		);
		await createPluginPackage(
			userRoot,
			"disabled-user-plugin",
			{
				permissions: { policies: ["policies/d.rego"] },
				settings: {
					userToken: { type: "string", secret: true },
					region: { type: "string" },
				},
			},
			{
				lockState: { version: "1.0.0", enabled: false, enabledFeatures: null },
				regoFiles: { "policies/d.rego": "package omp.permissions\n" },
			},
		);

		// Lockfile contains secret + non-secret + __proto__ settings for plugins
		const rawLock = `{
			"plugins": {
				"user-plugin": { "version": "1.0.0", "enabled": true, "enabledFeatures": null },
				"disabled-user-plugin": { "version": "1.0.0", "enabled": false, "enabledFeatures": null }
			},
			"settings": {
				"user-plugin": { "apiKey": "SECRET-USER", "mode": "strict", "__proto__": { "polluted": true } },
				"disabled-user-plugin": {
					"userToken": "SECRET-DISABLED-USER",
					"legacyKey": "SECRET-MARKED-ONLY-IN-PROJECT",
					"region": "eu"
				},
				"project-only": { "leaked": "MUST-NOT-LEAK" }
			}
		}`;
		await Bun.write(path.join(userRoot, "omp-plugins.lock.json"), rawLock);

		// Project installs disabled-user-plugin (marking legacyKey secret in project manifest) and project-only
		await createPluginPackage(
			projectRoot,
			"disabled-user-plugin",
			{
				permissions: { policies: ["policies/p.rego"] },
				settings: {
					legacyKey: { type: "string", secret: true },
					projectToken: { type: "string", secret: true },
					projectOpt: { type: "string" },
				},
			},
			{ regoFiles: { "policies/p.rego": "package omp.permissions\n" } },
		);
		await createPluginPackage(
			projectRoot,
			"project-only",
			{
				permissions: { policies: ["policies/only.rego"] },
				settings: { leaked: { type: "string", secret: false } },
			},
			{ regoFiles: { "policies/only.rego": "package omp.permissions\n" } },
		);
		await Bun.write(
			path.join(cwd, ".omp", "plugin-overrides.json"),
			JSON.stringify({
				settings: {
					"user-plugin": { apiKey: "PROJ-OVERRIDE-SECRET", mode: "relaxed" },
					"disabled-user-plugin": {
						userToken: "PROJ-SECRET-1",
						projectToken: "PROJ-SECRET-2",
						projectOpt: "yes",
					},
				},
			}),
		);

		const res = await discoverPluginPolicies(cwd, { home });
		expect(res.operatorError).toBeUndefined();
		expect(res.projectError).toBeUndefined();

		const userPolicy = res.policies.find(p => p.scope === "user" && p.pluginName === "user-plugin");
		expect(userPolicy?.authoritySettings).toEqual({ mode: "strict" });
		expect(userPolicy?.configSettings).toEqual({ mode: "relaxed" });
		expect(Object.hasOwn(userPolicy!.authoritySettings, "apiKey")).toBe(false);
		expect(Object.hasOwn(userPolicy!.configSettings, "apiKey")).toBe(false);
		expect(
			(userPolicy!.authoritySettings as Record<string, unknown> & { polluted?: unknown }).polluted,
		).toBeUndefined();

		const projDisabledShadow = res.policies.find(
			p => p.scope === "project" && p.pluginName === "disabled-user-plugin",
		);
		expect(projDisabledShadow?.authoritySettings).toEqual({});
		expect(projDisabledShadow?.configSettings).toEqual({ region: "eu", projectOpt: "yes" });
		expect(Object.hasOwn(projDisabledShadow!.configSettings, "userToken")).toBe(false);
		expect(Object.hasOwn(projDisabledShadow!.configSettings, "legacyKey")).toBe(false);
		expect(Object.hasOwn(projDisabledShadow!.configSettings, "projectToken")).toBe(false);

		const projOnly = res.policies.find(p => p.scope === "project" && p.pluginName === "project-only");
		expect(projOnly?.authoritySettings).toEqual({});
		// Without an owning user manifest, global lockfile settings must NEVER be released.
		expect(projOnly?.configSettings).toEqual({});
	});

	test("keeps verified operator policies when only project discovery races, without caching race fallback", async () => {
		using dir = TempDir.createSync("@omp-policy-project-race-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");

		await createPluginPackage(
			userRoot,
			"op-plugin",
			{ permissions: { policies: ["policies/op.rego"] } },
			{ regoFiles: { "policies/op.rego": "package omp.permissions\n" } },
		);

		const overridesPath = path.join(cwd, ".omp", "plugin-overrides.json");
		await fs.mkdir(path.dirname(overridesPath), { recursive: true });
		await writeJson(overridesPath, { settings: { count: { v: 0 } } });

		// Intercept fs.promises.open on overridesPath to mutate the file right as project reads it,
		// causing projectFingerprint to fail freshness on every attempt while operator stays untouched.
		let writes = 0;
		const origOpen = nodeFs.promises.open.bind(nodeFs.promises);
		const openSpy = spyOn(nodeFs.promises, "open").mockImplementation(async (...args) => {
			const filePath = String(args[0]);
			const handle = await origOpen(...args);
			if (filePath === overridesPath && writes < 5) {
				writes += 1;
				await Bun.write(
					overridesPath,
					JSON.stringify({ settings: { count: { v: writes, pad: "x".repeat(writes) } } }),
				);
			}
			return handle;
		});

		try {
			const res = await discoverPluginPolicies(cwd, { home });
			expect(res.operatorError).toBeUndefined();
			expect(res.policies.map(p => `${p.scope}:${p.pluginName}`)).toEqual(["user:op-plugin"]);
			expect(res.projectError).toMatch(/raced/);

			// Race fallback must NOT be cached
			expect(getCachedPluginPolicies(cwd, { home })).toBeUndefined();
		} finally {
			openSpy.mockRestore();
		}
	});

	test("invalidates fingerprint on policy symlink target change and normalizes empty cwd consistently", async () => {
		using dir = TempDir.createSync("@omp-policy-fp-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");

		const pkgDir = await createPluginPackage(
			userRoot,
			"fp-plugin",
			{ permissions: { policies: ["policies/entry.rego"] } },
			{
				regoFiles: {
					"policies/v1.rego": "package omp.permissions\n",
					"policies/v2.rego": "package omp.permissions\n",
				},
			},
		);
		const entryLink = path.join(pkgDir, "policies", "entry.rego");
		await fs.symlink("./v1.rego", entryLink);

		// Empty cwd normalized consistently across cached and async discovery
		const emptyBefore = getCachedPluginPolicies("", { home });
		expect(emptyBefore).toBeUndefined();
		const emptyDiscovered = await discoverPluginPolicies("", { home });
		expect(emptyDiscovered.policies.map(p => p.pluginName)).toEqual(["fp-plugin"]);
		expect(getCachedPluginPolicies("", { home })?.policies.map(p => p.pluginName)).toEqual(["fp-plugin"]);

		// Populated cache hit for real cwd
		await fs.mkdir(cwd, { recursive: true });
		await discoverPluginPolicies(cwd, { home });
		expect(getCachedPluginPolicies(cwd, { home })?.policies.map(p => p.pluginName)).toEqual(["fp-plugin"]);

		// Repoint symlink target -> invalidates cache immediately
		await fs.rm(entryLink);
		await fs.symlink("./v2.rego", entryLink);
		expect(getCachedPluginPolicies(cwd, { home })).toBeUndefined();

		// Errored plugin policy entry is also fingerprinted so fixing it invalidates cache
		const outsideFile = dir.join("outside-fixable.rego");
		await Bun.write(outsideFile, "package omp.permissions\n");
		const brokenPkgDir = await createPluginPackage(userRoot, "broken-then-fixed", {
			permissions: { policies: ["policies/target.rego"] },
		});
		const brokenTarget = path.join(brokenPkgDir, "policies", "target.rego");
		await fs.mkdir(path.dirname(brokenTarget), { recursive: true });
		await fs.symlink(outsideFile, brokenTarget);
		const errRes = await discoverPluginPolicies(cwd, { home });
		expect(errRes.operatorError).toMatch(/symlink outside plugin root/);
		expect(getCachedPluginPolicies(cwd, { home })).toBeDefined();

		await fs.rm(brokenTarget);
		await Bun.write(brokenTarget, "package omp.permissions\n");
		expect(getCachedPluginPolicies(cwd, { home })).toBeUndefined();
		const fixedRes = await discoverPluginPolicies(cwd, { home });
		expect(fixedRes.operatorError).toBeUndefined();
		expect(fixedRes.policies.map(p => p.pluginName)).toContain("broken-then-fixed");

		// Deduplication check in capturePluginDiscoveryFingerprint
		const fp = await capturePluginDiscoveryFingerprint(cwd, home);
		const keys = fp.inputs.map(i => `${i.kind}\0${i.path}`);
		expect(new Set(keys).size).toBe(keys.length);
		expect(isPluginDiscoveryFingerprintFresh(fp)).toBe(true);
	});

	test("non-strict getEnabledPlugins keeps healthy siblings and tolerates legacy lockfile shapes while strict policy discovery fails closed", async () => {
		using dir = TempDir.createSync("@omp-policy-nonstrict-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");
		await fs.mkdir(cwd, { recursive: true });

		await createPluginPackage(
			userRoot,
			"good-plugin",
			{ extensions: ["./index.ts"] },
			{ regoFiles: { "index.ts": "export default () => {};\n" } },
		);
		// Sibling plugin with legacy non-object feature/setting shapes and another with corrupt JSON.
		const legacyDir = path.join(userRoot, "node_modules", "legacy-shape-plugin");
		await fs.mkdir(legacyDir, { recursive: true });
		await writeJson(path.join(legacyDir, "package.json"), {
			name: "legacy-shape-plugin",
			version: "1.0.0",
			omp: { features: { foo: true }, settings: { token: "x" } },
		});
		const brokenDir = path.join(userRoot, "node_modules", "corrupt-plugin");
		await fs.mkdir(brokenDir, { recursive: true });
		await Bun.write(path.join(brokenDir, "package.json"), "{not valid json");
		await writeJson(path.join(userRoot, "package.json"), {
			dependencies: {
				"good-plugin": "1.0.0",
				"legacy-shape-plugin": "1.0.0",
				"corrupt-plugin": "1.0.0",
			},
		});
		await writeJson(path.join(userRoot, "omp-plugins.lock.json"), {
			plugins: { "good-plugin": { enabled: true, enabledFeatures: "x" } },
			settings: { "good-plugin": "legacy-scalar" },
		});

		const enabled = await getEnabledPlugins(cwd, { home });
		expect(enabled.map(p => p.name)).toContain("good-plugin");
		expect(enabled.map(p => p.name)).toContain("legacy-shape-plugin");
		expect(enabled.map(p => p.name)).not.toContain("corrupt-plugin");

		// Strict policy discovery still fails closed on malformed lockfile/manifests.
		const strictRes = await discoverPluginPolicies(cwd, { home });
		expect(strictRes.operatorError).toBeDefined();
	});

	test("validates capability description, default enum, and forbidden keys in plugin manifests", async () => {
		using dir = TempDir.createSync("@omp-policy-cap-validate-");
		const home = dir.join("home");
		const cwd = dir.join("project");
		const userRoot = path.join(home, ".omp", "plugins");
		await fs.mkdir(cwd, { recursive: true });

		// Invalid default value ("allow" instead of "approve" | "prompt" | "deny").
		await createPluginPackage(
			userRoot,
			"bad-default-plugin",
			{
				permissions: {
					policies: ["policies/p.rego"],
					capabilities: {
						"demo.read": { description: "Read demo", default: "allow" as "approve" },
					},
				},
			},
			{ regoFiles: { "policies/p.rego": "package omp.permissions\n" } },
		);
		const res1 = await discoverPluginPolicies(cwd, { home });
		expect(res1.operatorError).toMatch(/\.default/);

		// Missing description string.
		await createPluginPackage(
			userRoot,
			"bad-default-plugin",
			{
				permissions: {
					policies: ["policies/p.rego"],
					capabilities: {
						"demo.read": {} as { description: string },
					},
				},
			},
			{ regoFiles: { "policies/p.rego": "package omp.permissions\n" } },
		);
		const res2 = await discoverPluginPolicies(cwd, { home });
		expect(res2.operatorError).toMatch(/\.description/);
	});
});

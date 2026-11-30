import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { MarketplacePluginEntry } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { resolvePluginSource, validatePluginSource } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const FIXTURE_DIR = path.resolve(import.meta.dir, "fixtures/valid-marketplace");
const HELLO_DIR = path.resolve(FIXTURE_DIR, "plugins/hello-plugin");

function makeEntry(source: MarketplacePluginEntry["source"]): MarketplacePluginEntry {
	return { name: "hello-plugin", source };
}

describe("resolvePluginSource / validatePluginSource", () => {
	let tmpDir: string;
	let root: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-src-res-test-"));
		root = path.join(tmpDir, "marketplace");
	});

	afterEach(() => {
		removeSyncWithRetries(tmpDir);
	});

	const resolveInFixture = (source: string, pluginRoot?: string) =>
		resolvePluginSource(makeEntry(source), {
			marketplaceClonePath: FIXTURE_DIR,
			catalogMetadata: pluginRoot ? { pluginRoot } : undefined,
			tmpDir,
		});

	const validateUnderPluginsRoot = (source: string, marketplaceClonePath = root) =>
		validatePluginSource(makeEntry(source), { marketplaceClonePath, catalogMetadata: { pluginRoot: "plugins" } });

	it("resolves relative sources to the plugin directory without cloning", async () => {
		const resolved = await resolveInFixture("./plugins/hello-plugin");
		expect(resolved.dir).toBe(HELLO_DIR);
		expect(resolved.tempCloneRoot).toBeUndefined();
		await expect(
			validatePluginSource(makeEntry("./plugins/hello-plugin"), { marketplaceClonePath: FIXTURE_DIR }),
		).resolves.toBe(HELLO_DIR);
	});

	it("resolves bare names under pluginRoot and ./ sources from the marketplace root", async () => {
		expect((await resolveInFixture("hello-plugin", "./plugins")).dir).toBe(HELLO_DIR);
		expect((await resolveInFixture("./plugins/hello-plugin", "./plugins")).dir).toBe(HELLO_DIR);
		expect((await resolveInFixture("./hello-plugin", "plugins")).dir).toBe(HELLO_DIR);
	});

	it.each([
		["../../escape", undefined],
		["./../../escape", /outside marketplace root/],
		["./plugins/nonexistent-plugin", /does not exist/],
	])("rejects %p", async (source, error) => {
		await expect(resolveInFixture(source)).rejects.toThrow(error);
	});

	it("requires marketplaceClonePath for relative sources", async () => {
		await expect(resolvePluginSource(makeEntry("./plugins/hello-plugin"), { tmpDir })).rejects.toThrow(
			/marketplaceClonePath/,
		);
	});

	it("validates npm and git-subdir sources without cloning", async () => {
		const gitSubdir = (subPath: string) =>
			validatePluginSource(makeEntry({ source: "git-subdir", url: "owner/repo", path: subPath }), {});
		await expect(validatePluginSource(makeEntry({ source: "npm", package: "hello-plugin" }), {})).rejects.toThrow(
			/npm plugin sources are not yet supported/,
		);
		await expect(gitSubdir("../../escape")).rejects.toThrow(/escapes the cloned repository/);
		await expect(gitSubdir("packages/../plugins/foo")).resolves.toBeUndefined();
	});

	it("prefers a ./ source that exists from the marketplace root over the same path under pluginRoot", async () => {
		fs.mkdirSync(path.join(root, "tools"), { recursive: true });
		fs.mkdirSync(path.join(root, "plugins", "tools"), { recursive: true });
		expect(await validateUnderPluginsRoot("./tools")).toBe(path.join(root, "tools"));
	});

	it("falls back to pluginRoot when a file shadows the ./ path's first segment", async () => {
		fs.mkdirSync(path.join(root, "plugins", "team", "plugin"), { recursive: true });
		fs.writeFileSync(path.join(root, "team"), "");
		expect(await validateUnderPluginsRoot("./team/plugin")).toBe(path.join(root, "plugins", "team", "plugin"));
	});

	it("does not fall back to pluginRoot when the primary probe fails with a filesystem error", async () => {
		fs.mkdirSync(path.join(root, "plugins", "loop"), { recursive: true });
		fs.symlinkSync("loop", path.join(root, "loop"), "dir");
		await expect(validateUnderPluginsRoot("./loop")).rejects.toMatchObject({ code: "ELOOP" });
	});

	it("falls back to pluginRoot when the marketplace is reached through a symlink", async () => {
		const real = path.join(tmpDir, "real");
		fs.mkdirSync(path.join(real, "plugins", "foo"), { recursive: true });
		const link = path.join(tmpDir, "link");
		fs.symlinkSync(real, link, "dir");
		expect(await validateUnderPluginsRoot("./foo", link)).toBe(path.join(link, "plugins", "foo"));
	});
});

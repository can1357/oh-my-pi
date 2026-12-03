import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	classifySource,
	fetchMarketplace,
	parseMarketplaceCatalog,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const FIXTURE_DIR = path.join(import.meta.dir, "fixtures", "valid-marketplace");

const parse = (catalog: object) => parseMarketplaceCatalog(JSON.stringify(catalog), "/f.json");

describe("classifySource", () => {
	it.each([
		["./my-marketplace", "local"],
		["/abs/path", "local"],
		["~/my-marketplace", "local"],
		// path.isAbsolute is false on POSIX; the Windows-absolute fallback must catch it.
		["C:\\Users\\me\\marketplace", "local"],
		["https://example.com/marketplace.json", "url"],
		["https://github.com/owner/repo.git", "git"],
		["git@github.com:owner/repo.git", "git"],
		["ssh://git@github.com/owner/repo", "git"],
		["owner/repo", "github"],
	] as const)("%p → %p", (source, expected) => {
		expect(classifySource(source)).toBe(expected);
	});

	it("classifies POSIX absolute path as local", () => {
		expect(classifySource("/abs/path")).toBe("local");
	});

	it("classifies '~/' prefix as local", () => {
		expect(classifySource("~/my-marketplace")).toBe("local");
	});

	it("classifies '~user/' prefix as local", () => {
		// Reachable: fetchMarketplace resolves it via expandTildeSlash's
		// sibling-home rule. A bare '~name' (no slash) still throws below.
		expect(classifySource("~bob/my-marketplace")).toBe("local");
	});

	it("classifies Windows absolute path as local", () => {
		// C:\Users\me\marketplace — path.isAbsolute returns false on POSIX,
		// so the WIN_ABS_RE fallback must handle this.
		expect(classifySource("C:\\Users\\me\\marketplace")).toBe("local");
	});

	// ── url ───────────────────────────────────────────────────────────

	it("classifies https .json URL as url", () => {
		expect(classifySource("https://example.com/marketplace.json")).toBe("url");
	});

	// ── git ───────────────────────────────────────────────────────────

	it("classifies https non-.json URL as git", () => {
		expect(classifySource("https://github.com/owner/repo.git")).toBe("git");
	});

	it("classifies git@ SCP-style URL as git", () => {
		expect(classifySource("git@github.com:owner/repo.git")).toBe("git");
	});

	it("classifies ssh:// URL as git", () => {
		expect(classifySource("ssh://git@github.com/owner/repo")).toBe("git");
	});

	// ── github ────────────────────────────────────────────────────────

	it("classifies owner/repo shorthand as github", () => {
		expect(classifySource("owner/repo")).toBe("github");
	});

	// ── errors ────────────────────────────────────────────────────────
	it("throws on bare name with suggestion", () => {
		expect(() => classifySource("just-a-name")).toThrow(
			"Unrecognized source format. Did you mean './just-a-name' (local) or 'owner/repo' (GitHub)?",
		);
	});
});

describe("parseMarketplaceCatalog", () => {
	it("parses uppercase names (#10827), object sources, and preserves extra fields", () => {
		const catalog = parse({
			name: "HexRaysSA",
			owner: { name: "Test Author" },
			plugins: [{ name: "p1", source: { source: "github", repo: "owner/repo" } }],
			myCustomField: "preserved",
		});
		expect(catalog.name).toBe("HexRaysSA");
		expect(catalog.owner.name).toBe("Test Author");
		expect(catalog.plugins.map(plugin => plugin.name)).toEqual(["p1"]);
		expect((catalog as unknown as Record<string, unknown>).myCustomField).toBe("preserved");
		expect(parse({ name: "valid-name", owner: { name: "x" }, plugins: [] }).plugins).toHaveLength(0);
	});

	it("skips plugin names that differ only by case to prevent cache collisions", () => {
		const catalog = parse({
			name: "m",
			owner: { name: "x" },
			plugins: [
				{ name: "IDA-MCP", source: "./plugins/ida-mcp" },
				{ name: "ida-mcp", source: "./plugins/ida-mcp-lowercase" },
			],
		});
		expect(catalog.plugins.map(plugin => plugin.name)).toEqual(["IDA-MCP"]);
	});

	it("keeps bare-name sources only when metadata.pluginRoot is set", () => {
		const plugins = [
			{ name: "bare", source: "formatter" },
			{ name: "nested", source: "team-a/formatter" },
		];
		const withRoot = parse({ name: "m", owner: { name: "x" }, metadata: { pluginRoot: "./plugins" }, plugins });
		expect(withRoot.plugins.map(plugin => plugin.name)).toEqual(["bare"]);
		expect(parse({ name: "m", owner: { name: "x" }, plugins }).plugins).toHaveLength(0);
	});

	it.each([
		[{ owner: { name: "x" }, plugins: [] }, /"name"/],
		[{ name: "Invalid Name", owner: { name: "x" }, plugins: [] }, /"name"/],
		[{ name: "valid-name", owner: { name: "x" } }, /"plugins"/],
		[{ name: "valid-name", plugins: [] }, /"owner"/],
	])("rejects %j", (catalog, error) => {
		expect(() => parse(catalog)).toThrow(error);
	});

	it("throws on invalid JSON", () => {
		expect(() => parseMarketplaceCatalog("{not json", "/f.json")).toThrow(
			"Failed to parse marketplace catalog at /f.json",
		);
	});
});

describe("fetchMarketplace", () => {
	let tmpDir: string;

	beforeEach(() => {
		tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-fetcher-test-"));
	});

	afterEach(() => {
		mock.restore();
		removeSyncWithRetries(tmpDir);
	});

	function writeCatalog(root: string, dir: ".omp-plugin" | ".claude-plugin", catalog: object): void {
		fs.mkdirSync(path.join(root, dir), { recursive: true });
		fs.writeFileSync(path.join(root, dir, "marketplace.json"), JSON.stringify(catalog));
	}

	function mockClone(impl: (targetDir: string) => void): void {
		spyOn(vcs, "clone").mockImplementation(async (_url, targetDir) => impl(targetDir));
	}

	const catalogNamed = (name: string) => ({ name, owner: { name: "Test" }, plugins: [] });

	it("resolves catalog from a local directory without a clonePath", async () => {
		const result = await fetchMarketplace(FIXTURE_DIR, tmpDir);
		expect(result.catalog.name).toBe("test-marketplace");
		expect(result.catalog.plugins.map(plugin => plugin.name)).toEqual(["hello-plugin"]);
		expect(result.clonePath).toBeUndefined();
	});

	it("names both candidate catalog paths when neither exists", async () => {
		await expect(fetchMarketplace(path.join(tmpDir, "nonexistent"), tmpDir)).rejects.toThrow(
			/Marketplace catalog not found.*\.omp-plugin[\\/]marketplace\.json.*\.claude-plugin[\\/]marketplace\.json/,
		);
	});

	it("loads .omp-plugin/marketplace.json alone and prefers it over .claude-plugin", async () => {
		const ompOnly = path.join(tmpDir, "omp-only");
		writeCatalog(ompOnly, ".omp-plugin", catalogNamed("omp-only"));
		expect((await fetchMarketplace(ompOnly, tmpDir)).catalog.name).toBe("omp-only");

		const both = path.join(tmpDir, "both");
		writeCatalog(both, ".omp-plugin", catalogNamed("from-omp-plugin"));
		writeCatalog(both, ".claude-plugin", catalogNamed("from-claude-plugin"));
		expect((await fetchMarketplace(both, tmpDir)).catalog.name).toBe("from-omp-plugin");
	});

	it("hides temp clone paths in cloned catalog validation errors", async () => {
		mockClone(dir => writeCatalog(dir, ".claude-plugin", { name: "broken", plugins: [] }));
		await expect(fetchMarketplace("kubeshark/kubeshark", tmpDir)).rejects.toThrow(
			'Cloned repository https://github.com/kubeshark/kubeshark.git: Missing or invalid field "owner" in catalog: .claude-plugin/marketplace.json (source: kubeshark/kubeshark)',
		);
	});

	it("removes a partial checkout when cloning fails", async () => {
		mockClone(dir => {
			fs.writeFileSync(path.join(dir, "partial"), "unfinished");
			throw new Error("clone failed");
		});
		await expect(fetchMarketplace("owner/repo", tmpDir)).rejects.toThrow("clone failed");
		expect(fs.readdirSync(tmpDir)).toEqual([]);
	});

	it("keeps simultaneous clone checkouts isolated", async () => {
		mockClone(dir => writeCatalog(dir, ".omp-plugin", catalogNamed("test-marketplace")));
		const results = await Promise.all([
			fetchMarketplace("owner/repo", tmpDir),
			fetchMarketplace("owner/repo", tmpDir),
		]);
		expect(results[0].clonePath).not.toBe(results[1].clonePath);
		for (const { clonePath } of results) {
			expect(fs.existsSync(path.join(clonePath!, ".omp-plugin", "marketplace.json"))).toBe(true);
		}
	});
});

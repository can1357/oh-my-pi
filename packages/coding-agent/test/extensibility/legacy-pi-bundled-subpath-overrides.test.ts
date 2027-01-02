import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as url from "node:url";
import { __buildLegacyPiPackageRootOverrides } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { TempDir } from "@oh-my-pi/pi-utils";
import { __renderLegacyPiVirtualModule, collectBundledPiEntries } from "../../scripts/legacy-pi-virtual-module";
import type { BundledPiEntry } from "../../scripts/legacy-pi-virtual-module";

const bundledEntries = await collectBundledPiEntries();
const bundledModuleKeys = new Set(bundledEntries.map(entry => entry.key));
const compiledOverrides = __buildLegacyPiPackageRootOverrides(true, bundledModuleKeys);

/** Renders a registry over `source`, imports it, and returns its `observed` export. */
async function runRegistryProbe(entries: BundledPiEntry[], source: string, dir = path.join(import.meta.dir, "../..")) {
	// Bare package imports in the generated registry need the workspace links (package dir by default).
	const registryPath = path.join(dir, `.probe-legacy-pi-${Bun.randomUUIDv7()}.ts`);
	await Bun.write(registryPath, `${__renderLegacyPiVirtualModule(entries)}\n${source}\n`);
	try {
		// Runtime-selected registry filename: static imports cannot exercise its generated module.
		return (await import(url.pathToFileURL(registryPath).href)).observed;
	} finally {
		await fs.rm(registryPath, { force: true });
	}
}

function entriesFor(...keys: string[]): BundledPiEntry[] {
	return keys.map(key => {
		const entry = bundledEntries.find(candidate => candidate.key === key);
		if (!entry) throw new Error(`${key} is missing from the bundled registry`);
		return entry;
	});
}

const loader = (key: string) => `await BUNDLED_PI_MODULE_LOADERS[${JSON.stringify(key)}]()`;

// Issue #3442: compiled-mode override maps covered only package roots, so subpaths such as
// `@earendil-works/pi-ai/oauth` fell through to bunfs. Every exported module key now routes to
// the `omp-legacy-pi-bundled:` virtual namespace.
describe("legacy pi compat compiled-mode subpath overrides (issue #3442)", () => {
	it("does not evaluate unrelated host modules while loading the registry", async () => {
		using tempDir = TempDir.createSync("omp-legacy-pi-loaders-");
		const modules = ["alpha", "beta"].map(key => {
			const file = tempDir.join(`${key}.ts`);
			return { key, file, entry: { key, importSpecifier: url.pathToFileURL(file).href } };
		});
		for (const { key, file } of modules) await Bun.write(file, `Reflect.set(globalThis, "__${key}Loads", 1);\n`);
		const counts =
			'export const observed = []; const snap = () => observed.push(["alpha", "beta"].map(k => Reflect.get(globalThis, "__" + k + "Loads") ?? 0));';
		const clear = () => modules.forEach(({ key }) => Reflect.deleteProperty(globalThis, `__${key}Loads`));
		clear();
		try {
			const observed = await runRegistryProbe(
				modules.map(module => module.entry),
				`${counts}\nsnap();\n${loader("alpha")};\nsnap();\n${loader("beta")};\nsnap();`,
				tempDir.path(),
			);
			expect(observed).toEqual([
				[0, 0],
				[1, 0],
				[1, 1],
			]);
		} finally {
			clear();
		}
	});

	it.each([
		{
			name: "distinct flat and nested media exports with the same words",
			keys: ["@oh-my-pi/pi-coding-agent/tools/media-image", "@oh-my-pi/pi-coding-agent/tools/media/image"],
			source: `const backend = ${loader("@oh-my-pi/pi-coding-agent/tools/media-image")};
const actions = ${loader("@oh-my-pi/pi-coding-agent/tools/media/image")};
export const observed = [typeof backend.generateImageMedia, typeof actions.runMediaImageAction];`,
			expected: ["function", "function"],
		},
		{
			// External image-link extensions.
			name: "utility root-wildcard subpaths",
			keys: ["@oh-my-pi/pi-utils/lru", "@oh-my-pi/pi-utils/marked"],
			source: `const { Lexer } = ${loader("@oh-my-pi/pi-utils/marked")};
const { LRUCache } = ${loader("@oh-my-pi/pi-utils/lru")};
const cache = new LRUCache({ max: 1 });
cache.set("image", "photo.png");
export const observed = [cache.get("image"), Lexer.lex("[photo.png](file:///tmp/photo.png)")[0].tokens.map(t => [t.type, t.text, t.href])];`,
			expected: ["photo.png", [["link", "photo.png", "file:///tmp/photo.png"]]],
		},
		{
			name: "exported .js utility aliases sharing host modules",
			keys: [
				"@oh-my-pi/pi-utils/lru",
				"@oh-my-pi/pi-utils/lru.js",
				"@oh-my-pi/pi-utils/marked",
				"@oh-my-pi/pi-utils/marked.js",
			],
			source: `export const observed = [
	(${loader("@oh-my-pi/pi-utils/marked.js")}).Lexer === (${loader("@oh-my-pi/pi-utils/marked")}).Lexer,
	(${loader("@oh-my-pi/pi-utils/lru.js")}).LRUCache === (${loader("@oh-my-pi/pi-utils/lru")}).LRUCache,
];`,
			expected: [true, true],
		},
		{
			// The legacy shim imports the shared Pi arg translation rather than copying it.
			name: "the shim's shared Pi translation",
			keys: ["@oh-my-pi/pi-ai/providers/cursor-pi-args"],
			source: `const mod = ${loader("@oh-my-pi/pi-ai/providers/cursor-pi-args")};
export const observed = [mod.piEscapeRegexLiteral("a.b*c"), mod.piJoinPath("src", "*.ts")];`,
			expected: ["a\\.b\\*c", path.join("src", "*.ts")],
		},
		{
			name: "catalog root and provider-model exports",
			keys: ["@oh-my-pi/pi-catalog", "@oh-my-pi/pi-catalog/provider-models"],
			source: `const catalog = ${loader("@oh-my-pi/pi-catalog")};
const providers = ${loader("@oh-my-pi/pi-catalog/provider-models")};
const result = await catalog.createModelManager(providers.anthropicModelManagerOptions()).refresh("offline");
export const observed = result.models.some(model => model.id === "claude-fable-5");`,
			expected: true,
		},
		{
			name: "catalog build exports",
			keys: ["@oh-my-pi/pi-catalog/build"],
			source: `export const observed = (${loader("@oh-my-pi/pi-catalog/build")}).buildModel({
	id: "custom-model", name: "OpenAI: Sample (latest)", api: "openai-completions", provider: "custom",
	baseUrl: "https://api.example.com/v1", reasoning: false, input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128000, maxTokens: 8192,
}).name;`,
			expected: "Sample",
		},
		{
			// Extension nodes must share the host pi-tui's reactive runtime, theme and painter registries.
			name: "pi-tui's root, JSX runtime and nested modules",
			keys: [
				"@oh-my-pi/pi-tui",
				"@oh-my-pi/pi-tui/jsx-runtime",
				"@oh-my-pi/pi-tui/theme/runtime",
				"@oh-my-pi/pi-tui/term/painters/md",
			],
			source: `const ui = ${loader("@oh-my-pi/pi-tui")};
const runtime = ${loader("@oh-my-pi/pi-tui/jsx-runtime")};
export const observed = [ui.isUiNode(runtime.jsx("text", { text: "x" })), typeof (${loader("@oh-my-pi/pi-tui/theme/runtime")}).currentTheme];`,
			expected: [true, "function"],
		},
	])("loads $name through the bundled registry", async ({ keys, source, expected }) => {
		expect(await runRegistryProbe(entriesFor(...keys), source)).toEqual(expected);
	});

	it.each([
		"@oh-my-pi/pi-ai/oauth",
		// Wildcard exports expand to concrete on-disk targets (#3442 follow-up).
		"@oh-my-pi/pi-ai/oauth/anthropic",
		"@oh-my-pi/pi-ai/oauth/openai-codex",
		"@oh-my-pi/pi-coding-agent/web/search/providers/xai",
		"@oh-my-pi/pi-coding-agent/web/search/providers/tinyfish",
		"@oh-my-pi/pi-coding-agent/web/search/providers/firecrawl",
		"@oh-my-pi/pi-coding-agent/web/search/providers/duckduckgo",
		"@oh-my-pi/pi-coding-agent/registry/agent-registry",
		// RPC/SDK hosts call `renderGuidedGoalInterview` from extensions (#16073, #22268).
		"@oh-my-pi/pi-coding-agent/goals",
		"@oh-my-pi/pi-coding-agent/goals/guided-interview",
		// `*` matches across `/`; a real extension (`quota-hud.ts`) broke on this nested key.
		"@oh-my-pi/pi-coding-agent/slash-commands/helpers/active-oauth-account",
	])("bundles %s behind its virtual specifier", key => {
		expect(bundledModuleKeys.has(key)).toBe(true);
		expect(compiledOverrides[key]).toBe(`omp-legacy-pi-bundled:${key}`);
	});

	it.each([
		// coding-agent's root catch-all wildcards would pull the binary entry's whole graph.
		"@oh-my-pi/pi-coding-agent/cli",
		"@oh-my-pi/pi-coding-agent/main",
		"@oh-my-pi/pi-coding-agent/cli.js",
		"@oh-my-pi/pi-coding-agent/main.js",
		// Worker entries throw without `parentPort` on the main thread (#3508).
		"@oh-my-pi/pi-coding-agent/eval/js/worker-entry",
	])("keeps %s out of the bundle", key => {
		expect(bundledModuleKeys.has(key)).toBe(false);
	});

	it("maps every bundled key except shimmed roots and typebox to its virtual specifier", () => {
		// pi-ai/pi-coding-agent roots use the legacy shims; typebox is served via TYPEBOX_SHIM_PATH.
		const shimmed = new Set(["@oh-my-pi/pi-ai", "@oh-my-pi/pi-coding-agent", "typebox"]);
		const missing = [...bundledModuleKeys].filter(
			key => !shimmed.has(key) && compiledOverrides[key] !== `omp-legacy-pi-bundled:${key}`,
		);
		expect(missing).toEqual([]);
		expect(compiledOverrides).not.toHaveProperty("typebox");
	});

	it("does not register subpath overrides in dev/install mode", () => {
		const overrides = __buildLegacyPiPackageRootOverrides(false);
		expect(overrides).not.toHaveProperty("@oh-my-pi/pi-ai/oauth");
		expect(overrides).not.toHaveProperty("@oh-my-pi/pi-coding-agent/tools");
	});

	it("registers the explicit cli-commands export in the bundled registry (issue #22254)", async () => {
		// The explicit `./cli-commands` export is what puts the module in the registry;
		// `coding-agent`'s skipped root `./*` never served it, so an extension importing
		// `@oh-my-pi/pi-coding-agent/cli-commands` from a compiled binary found no loader.
		const key = "@oh-my-pi/pi-coding-agent/cli-commands";
		const entry = bundledEntries.find(candidate => candidate.key === key);
		if (!entry) throw new Error("Cli-commands import is missing from the bundled registry");

		const observed = await runRegistryProbe(
			[entry],
			`const { isSubcommand } = await BUNDLED_PI_MODULE_LOADERS[${JSON.stringify(key)}]();\nexport const observed = [isSubcommand("login"), isSubcommand("nope")];`,
		);
		expect(observed).toEqual([true, false]);
		const overrides = __buildLegacyPiPackageRootOverrides(true, bundledModuleKeys);
		expect(overrides[key]).toBe(`omp-legacy-pi-bundled:${key}`);
	});

	it("loads autolearn settings through the bundled registry in compiled mode (issue #16454)", async () => {
		// coding-agent's root `./*` catch-all stays out of the registry, so a subpath
		// only that catch-all serves has no loader and an extension importing it fails.
		const key = "@oh-my-pi/pi-coding-agent/autolearn/settings";
		const entry = bundledEntries.find(candidate => candidate.key === key);
		if (!entry) throw new Error("Autolearn settings import is missing from the bundled registry");

		const observed = await runRegistryProbe(
			[entry],
			`const { cfgAutolearnEnabled } = await BUNDLED_PI_MODULE_LOADERS[${JSON.stringify(key)}]();
export const observed = cfgAutolearnEnabled.id;`,
		);
		expect(observed).toBe("autolearn.enabled");
		const overrides = __buildLegacyPiPackageRootOverrides(true, bundledModuleKeys);
		expect(overrides[key]).toBe(`omp-legacy-pi-bundled:${key}`);
	});
});

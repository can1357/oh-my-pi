import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as url from "node:url";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { networkFailureMessage } from "@oh-my-pi/pi-ai/error";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import {
	calculateCost,
	getBundledModel,
	getBundledModels,
	getBundledProviders,
	modelsAreEqual,
} from "@oh-my-pi/pi-catalog/models";
import { isRetryableAssistantError } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-pi-ai-shim";
import { Type as TypeBoxShimType } from "@oh-my-pi/pi-coding-agent/extensibility/legacy-typebox";
import {
	__resetLegacyPiResolutionCache,
	installLegacyPiSpecifierShim,
} from "@oh-my-pi/pi-coding-agent/extensibility/plugins/legacy-pi-compat";
import { ptree } from "@oh-my-pi/pi-utils";
import { assistant } from "../helpers/t-coding-agen-1";
import { loadLegacy, src, useFixtureDirs } from "../helpers/tcodingagen27";

// pi-ai 15.1.0 dropped the runtime `Type` root export; legacy extensions still import it, so
// bare pi-ai root imports are redirected through `legacy-pi-ai-shim.ts`.
installLegacyPiSpecifierShim();

// Unique API name: registrations are keyed by name, so the shared `mock` API would clobber other suites.
const COMPLETE_API = "legacy-pi-ai-type-remap-complete";
const COMPLETE_API_SOURCE_ID = "legacy-pi-ai-type-remap.test";
const writeDir = useFixtureDirs("omp-pi-ai-type-remap-");
type Schema = { safeParse: (input: unknown) => { success: boolean }; toJSON?: () => { description?: string } };

async function loadSource<T = Record<string, unknown>>(...lines: string[]): Promise<T> {
	return loadLegacy<T>(await writeDir({ "index.ts": src(...lines) }));
}

/** Makes `Bun.resolveSync` throw for `specifier` (optionally only from importers matching `from`). */
function failResolve(specifier: string, from?: (importer: string) => boolean): void {
	const realResolveSync = Bun.resolveSync.bind(Bun);
	vi.spyOn(Bun, "resolveSync").mockImplementation((spec: string, importer: string) => {
		if (spec === specifier && (from?.(importer) ?? true))
			throw new Error(`${specifier} unavailable from ${importer}`);
		return realResolveSync(spec, importer);
	});
}

afterEach(() => {
	vi.restoreAllMocks();
	unregisterCustomApis(COMPLETE_API_SOURCE_ID);
});

describe("legacy-pi @(scope)/pi-ai root `Type` remap (issue #1437)", () => {
	it("loads streamSimple from a legacy extension before the host shim is cached", async () => {
		const dir = await writeDir({ "index.ts": 'export { streamSimple } from "@earendil-works/pi-ai";' });
		const compatPath = import.meta.resolve("../../src/extensibility/plugins/legacy-pi-compat.ts");
		// The parent already imported the shim, so it cannot reproduce a cold load.
		const result = await ptree.exec(
			[
				process.execPath,
				"-e",
				`import { installLegacyPiSpecifierShim, loadLegacyPiModule } from ${JSON.stringify(compatPath)};
installLegacyPiSpecifierShim();
const { streamSimple } = await loadLegacyPiModule(${JSON.stringify(path.join(dir, "index.ts"))});
// Do not preload the host entry before exercising the extension's first import.
const canonical = await import("@oh-my-pi/pi-ai/index.js");
if (typeof streamSimple !== "function" || streamSimple !== canonical.streamSimple) {
	throw new Error("Legacy extension did not receive the host streamSimple");
}`,
			],
			{ cwd: path.join(import.meta.dir, "../.."), timeout: 15_000, allowNonZero: true },
		);
		expect(result.exitCode, result.stderr).toBe(0);
	});

	it('redirects `import { Type } from "@earendil-works/pi-ai"` to the TypeBox shim', async () => {
		const loaded = await loadSource<{ probe: unknown; schema: Schema }>(
			'import { Type } from "@earendil-works/pi-ai";',
			"export const probe = Type;",
			"export const schema = Type.Object({ name: Type.String() }, { additionalProperties: false });",
		);
		expect(loaded.probe).toBe(TypeBoxShimType);
		expect(loaded.schema.safeParse({ name: "ok" }).success).toBe(true);
		expect(loaded.schema.safeParse({}).success).toBe(false);
		expect(loaded.schema.safeParse({ name: "ok", extra: 1 }).success).toBe(false);
	});

	it("redirects canonical-scope `Type` imports and leaves subpaths on the real package", async () => {
		// `arkToWireSchema` is only exported from the subpath, proving it resolves past the shim.
		const loaded = await loadSource(
			'import { Type } from "@oh-my-pi/pi-ai";',
			'import { arkToWireSchema } from "@oh-my-pi/pi-ai/utils/schema";',
			"export const probe = Type;",
			"export const fn = arkToWireSchema;",
		);
		expect(loaded.probe).toBe(TypeBoxShimType);
		expect(typeof loaded.fn).toBe("function");
	});

	it("re-exports the legacy model catalog, thinking, retry, and schema helpers from the root", async () => {
		// isRetryableAssistantError: #6847 (pi-cliproxyapi-provider); getSupportedThinkingLevels: #10800 (feynman).
		const loaded = await loadSource<Record<string, unknown> & { schema: Schema }>(
			'import { calculateCost, clampThinkingLevel, getBundledModel, getBundledModels, getBundledProviders, getModel, getModels, getSupportedThinkingLevels, isRetryableAssistantError, modelsAreEqual, StringEnum } from "@earendil-works/pi-ai";',
			"export const helpers = { calculateCost, getBundledModel, getBundledModels, getBundledProviders, getModel, getModels, modelsAreEqual };",
			"const thinking = { reasoning: true, thinking: { efforts: ['low', 'high', 'max'] } };",
			"export const clamped = [clampThinkingLevel(thinking, 'high'), clampThinkingLevel({ reasoning: false }, 'high')];",
			"export const levels = [getSupportedThinkingLevels(thinking), getSupportedThinkingLevels({ reasoning: false })];",
			'const err = errorMessage => ({ role: "assistant", stopReason: "error", errorMessage });',
			'export const retryable = [err("upstream connect error"), err("insufficient_quota"), { role: "assistant", stopReason: "stop" }].map(isRetryableAssistantError);',
			'export const schema = StringEnum(["red", "green"] as const, { description: "primary colors" });',
		);
		expect(loaded.helpers).toEqual({
			calculateCost,
			getBundledModel,
			getBundledModels,
			getBundledProviders,
			getModel: getBundledModel,
			getModels: getBundledModels,
			modelsAreEqual,
		});
		expect(loaded.clamped).toEqual(["high", "off"]);
		expect(loaded.levels).toEqual([["off", "low", "high", "max"], ["off"]]);
		expect(loaded.retryable).toEqual([true, false, false]);
		expect(loaded.schema.safeParse("red").success).toBe(true);
		expect(loaded.schema.safeParse("blue").success).toBe(false);
		expect(loaded.schema.toJSON?.()?.description).toBe("primary colors");
	});
});

describe("legacy pi package root remaps (issue #1474)", () => {
	it("loads @earendil-works/pi-coding-agent root imports when host package resolution is unavailable", async () => {
		failResolve("@oh-my-pi/pi-coding-agent", from => from.endsWith(path.join("src", "extensibility", "plugins")));
		const loaded = await loadSource(
			'import { VERSION } from "@earendil-works/pi-coding-agent";',
			"export const loadedVersion = VERSION;",
		);
		expect(loaded.loadedVersion).toMatch(/^\d+\.\d+\.\d+/);
	});

	it("preserves legacy defineTool, frontmatter, and coding-tool root imports", async () => {
		const dir = await writeDir({
			"sample.txt": "legacy read body",
			"index.ts": src(
				'import { dirname } from "node:path";',
				'import { fileURLToPath } from "node:url";',
				'import { createCodingTools, defineTool, parseFrontmatter, stripFrontmatter, Type } from "@earendil-works/pi-coding-agent";',
				"const definition = {",
				'\tname: "legacy_define_tool",',
				'\tlabel: "Legacy Define Tool",',
				'\tdescription: "legacy helper probe",',
				"\tparameters: Type.Object({}),",
				'\texecute: async () => ({ content: [{ type: "text", text: "ok" }] }),',
				"};",
				"const codingTools = createCodingTools(dirname(fileURLToPath(import.meta.url)));",
				"export const sameReference = defineTool(definition) === definition;",
				"export const codingToolNames = codingTools.map(tool => tool.name);",
				"export const readResult = await codingTools.find(tool => tool.name === 'read')?.execute('legacy-read', { path: 'sample.txt' });",
				"const content = ['---', 'name: demo', '---', '# Body'].join('\\n');",
				"export const parsed = parseFrontmatter(content);",
				"export const stripped = stripFrontmatter(content);",
			),
		});
		const loaded = await loadLegacy<{
			sameReference: boolean;
			codingToolNames: string[];
			readResult: { content: Array<{ text?: string }> };
			parsed: { frontmatter: { name?: string }; body: string };
			stripped: string;
		}>(dir);
		expect(loaded.sameReference).toBe(true);
		expect(loaded.codingToolNames).toEqual(["read", "bash", "edit", "write"]);
		expect(loaded.readResult.content[0]?.text).toContain("legacy read body");
		expect(loaded.parsed.frontmatter.name).toBe("demo");
		expect(loaded.parsed.body).toBe("# Body");
		expect(loaded.stripped).toBe("# Body");
	});

	it("falls back to legacy-scoped subpath peers for direct plugin imports", async () => {
		__resetLegacyPiResolutionCache();
		failResolve("@oh-my-pi/pi-ai/oauth");
		const dir = await writeDir({
			"node_modules/@mariozechner/pi-ai/package.json": JSON.stringify({
				type: "module",
				exports: { "./oauth": "./oauth.js" },
			}),
			"node_modules/@mariozechner/pi-ai/oauth.js": 'export const marker = "legacy-oauth";',
			"index.ts": 'import { marker } from "@mariozechner/pi-ai/oauth";\nexport const loadedMarker = marker;',
		});
		const loaded = await import(`${url.pathToFileURL(path.join(dir, "index.ts")).href}?nonce=${Date.now()}`);
		expect(loaded.loadedMarker).toBe("legacy-oauth");
	});

	// Regression: node_modules installs keep bundled packages under `node_modules/@oh-my-pi/pi-*`,
	// so the non-compiled branch must delegate to `Bun.resolveSync` with the canonical specifier.
	it("routes @earendil-works/pi-utils through canonical Bun.resolveSync in non-compiled mode", async () => {
		__resetLegacyPiResolutionCache();
		const realResolveSync = Bun.resolveSync.bind(Bun);
		let canonicalLookupSeen = false;
		vi.spyOn(Bun, "resolveSync").mockImplementation((specifier: string, from: string) => {
			if (specifier === "@oh-my-pi/pi-utils") canonicalLookupSeen = true;
			return realResolveSync(specifier, from);
		});
		const loaded = await loadSource(
			'import { isCompiledBinary } from "@earendil-works/pi-utils";',
			"export const probe = isCompiledBinary;",
		);
		expect(typeof loaded.probe).toBe("function");
		expect(canonicalLookupSeen).toBe(true);
	});
});

it("runs the legacy pi-ai compat `complete` export with SoL-Pi's reducer call shape", async () => {
	const loaded = await loadSource<{
		schema: Schema;
		completeCompat: (
			model: Model<Api>,
			context: { systemPrompt?: string; messages: Context["messages"] },
			options?: SimpleStreamOptions & { timeoutMs?: number },
		) => Promise<AssistantMessage>;
	}>(
		'import { StringEnum, complete, type Model } from "@earendil-works/pi-ai/compat";',
		'export const schema = StringEnum(["red", "green"] as const);',
		"export const completeCompat = complete;",
		"export type LegacyModel = Model;",
	);
	const calls: Array<SimpleStreamOptions | undefined> = [];
	registerCustomApi(
		COMPLETE_API,
		(model, _context, options) => {
			calls.push(options);
			const stream = new AssistantMessageEventStream();
			queueMicrotask(() => {
				const message = assistant("reduced output", { api: model.api, provider: model.provider, model: model.id });
				stream.push({ type: "start", partial: message });
				stream.push({ type: "done", reason: "stop", message });
			});
			return stream;
		},
		COMPLETE_API_SOURCE_ID,
	);
	const model = buildModel({
		id: "reducer",
		name: "Reducer",
		api: COMPLETE_API,
		provider: "legacy-pi-ai-type-remap",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 4096,
		maxTokens: 1024,
	});
	const forwarded = { apiKey: "test-key", cacheRetention: "none", maxTokens: 321, sessionId: "sol-pi-run" } as const;
	const response = await loaded.completeCompat(
		model,
		{
			systemPrompt: "Reduce",
			messages: [{ role: "user", content: [{ type: "text", text: "payload" }], timestamp: 0 }],
		},
		{ ...forwarded, signal: AbortSignal.timeout(1000), timeoutMs: 1000 },
	);

	expect(loaded.schema.safeParse("red").success).toBe(true);
	expect(loaded.schema.safeParse("blue").success).toBe(false);
	expect(response.content).toEqual([{ type: "text", text: "reduced output" }]);
	expect(calls).toHaveLength(1);
	expect(calls[0]).toMatchObject(forwarded);
});

// Each row is a distinct transport failure family that legacy extensions must keep restarting.
it.each([
	[
		"offline",
		new TypeError("fetch failed", {
			cause: Object.assign(new Error("connect ENETUNREACH 1.2.3.4:443"), { code: "ENETUNREACH" }),
		}),
	],
	["unreachable", Object.assign(new Error("Was there a typo in the url or port?"), { code: "FailedToOpenSocket" })],
	[
		"refused",
		new TypeError("fetch failed", {
			cause: new AggregateError([
				Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:8080"), { code: "ECONNREFUSED" }),
			]),
		}),
	],
	[
		"tls",
		Object.assign(new Error("unable to verify the first certificate"), { code: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" }),
	],
])("legacy isRetryableAssistantError restarts a turn that failed with the %s sentence", (kind, cause) => {
	const message = networkFailureMessage(cause, "https://api.anthropic.com/v1/messages");
	if (message === undefined) throw new Error(`Expected a ${kind} network-failure sentence`);
	expect(isRetryableAssistantError(assistant([], { stopReason: "error", errorMessage: message }))).toBe(true);
});

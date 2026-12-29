import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as http2 from "node:http2";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { buildModel } from "../src/build";
import { collapseBuiltVariants, getVariantAliasSources, resolveVariantSelector } from "../src/compat/collapse";
// Import from source, not the package specifier: the workspace `node_modules`
// copy resolves to the primary checkout, not this worktree.
import { fetchCursorUsableModels } from "../src/discovery/cursor";
import {
	type AvailableModelsResponse_ModelDetails,
	AvailableModelsRequestSchema,
	AvailableModelsResponse_ModelDetailsSchema,
	AvailableModelsResponse_ModelVariantConfigSchema,
	AvailableModelsResponse_TooltipDataSchema,
	AvailableModelsResponseSchema,
	GetDefaultModelForCliResponseSchema,
	GetUsableModelsResponseSchema,
	type ModelDetails,
	ModelDetailsSchema,
	ModelParameterDefinition_BooleanParameterDefinition_BooleanParameterValueSchema,
	ModelParameterDefinition_BooleanParameterDefinitionSchema,
	ModelParameterDefinition_EnumParameterDefinition_EnumParameterValueSchema,
	ModelParameterDefinition_EnumParameterDefinitionSchema,
	ModelParameterDefinition_ModelParameterTypeSchema,
	ModelParameterDefinitionSchema,
	ModelParameterValueSchema,
	ModelVendorId,
} from "../src/discovery/cursor-proto";
import { create, fromBinary, toBinary } from "../src/discovery/protobuf";
import { Effort } from "../src/effort";
import { resolveProviderModels } from "../src/model-manager";
import { calculateUncachedInputCost, getModelPricingStatus } from "../src/models";
import { cursorModelManagerOptions } from "../src/provider-models/special";
import type { ModelSpec } from "../src/types";
import { card, modelSpec } from "./helpers/tcatalog2";

const USABLE = "/agent.v1.AgentService/GetUsableModels";
const AVAILABLE = "/aiserver.v1.AiService/AvailableModels";
const DEFAULT = "/agent.v1.AgentService/GetDefaultModelForCli";
const ZERO_COST = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };

type CursorSpec = ModelSpec<"cursor-agent">;
type UsableRow = string | Partial<ModelDetails>;

const usableBody = (rows: UsableRow[]) =>
	toBinary(
		GetUsableModelsResponseSchema,
		create(GetUsableModelsResponseSchema, {
			models: rows.map(row => create(ModelDetailsSchema, typeof row === "string" ? { modelId: row } : row)),
		}),
	);

const availableBody = (models: AvailableModelsResponse_ModelDetails[]) =>
	toBinary(AvailableModelsResponseSchema, create(AvailableModelsResponseSchema, { models }));

const defaultBody = (modelId: string) =>
	toBinary(
		GetDefaultModelForCliResponseSchema,
		create(GetDefaultModelForCliResponseSchema, { model: create(ModelDetailsSchema, { modelId }) }),
	);

/** An agent-capable AvailableModels entry. */
const lane = (fields: Partial<AvailableModelsResponse_ModelDetails>) =>
	create(AvailableModelsResponse_ModelDetailsSchema, { supportsAgent: true, ...fields });

const booleanParameter = (id: string, tooltip?: string) =>
	create(ModelParameterDefinitionSchema, {
		id,
		name: id,
		markdownTooltip: tooltip,
		parameterType: create(ModelParameterDefinition_ModelParameterTypeSchema, {
			booleanParameter: create(ModelParameterDefinition_BooleanParameterDefinitionSchema, {
				values: ["false", "true"].map(value =>
					create(ModelParameterDefinition_BooleanParameterDefinition_BooleanParameterValueSchema, {
						value,
						increasesModelCost: value === "true" && tooltip !== undefined,
					}),
				),
			}),
		}),
	});

const enumParameter = (id: string, values: string[], blocked: string[] = []) =>
	create(ModelParameterDefinitionSchema, {
		id,
		name: id,
		parameterType: create(ModelParameterDefinition_ModelParameterTypeSchema, {
			enumParameter: create(ModelParameterDefinition_EnumParameterDefinitionSchema, {
				values: values.map(value =>
					create(ModelParameterDefinition_EnumParameterDefinition_EnumParameterValueSchema, {
						value,
						blockedByAdminAllowlist: blocked.includes(value),
					}),
				),
			}),
		}),
	});

const richVariant = (
	legacySlug: string,
	parameters: Record<string, string>,
	flags: { isDefaultNonMaxConfig?: boolean; isMaxMode?: boolean } = {},
) =>
	create(AvailableModelsResponse_ModelVariantConfigSchema, {
		legacySlug,
		...flags,
		parameterValues: Object.entries(parameters).map(([id, value]) =>
			create(ModelParameterValueSchema, { id, value }),
		),
	});

const stops: (() => void)[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
	for (const stop of stops.splice(0)) stop();
	await Promise.all(tempDirs.splice(0).map(dir => fs.rm(dir, { recursive: true, force: true })));
});

type Route = Uint8Array | number;

/** HTTP/1 Cursor stub: each RPC path answers its body (200) or bare status; reads `routes` per request so tests can swap them. */
function serveRpc(routes: Record<string, Route>) {
	const requests: { path: string; headers: Headers; body: Uint8Array }[] = [];
	const server = Bun.serve({
		port: 0,
		async fetch(request) {
			const pathname = new URL(request.url).pathname;
			requests.push({ path: pathname, headers: request.headers, body: new Uint8Array(await request.arrayBuffer()) });
			const route = routes[pathname] ?? 404;
			return typeof route === "number" ? new Response(null, { status: route }) : new Response(Buffer.from(route));
		},
	});
	stops.push(() => server.stop(true));
	return { baseUrl: server.url.toString(), requests };
}

const discover = (routes: Record<string, Route>) =>
	fetchCursorUsableModels({ apiKey: "account-token", baseUrl: serveRpc(routes).baseUrl, timeoutMs: 1_000 });

/** Discovers only the legacy GetUsableModels roster. */
const discoverUsable = (rows: UsableRow[]) => discover({ [USABLE]: usableBody(rows) });

/** Discovers only `AvailableModels` (no usable filter), indexed by lane id. */
async function discoverAvailable(models: AvailableModelsResponse_ModelDetails[]): Promise<Map<string, CursorSpec>> {
	const specs = await discover({ [AVAILABLE]: availableBody(models) });
	return new Map((specs ?? []).map(spec => [spec.id, spec]));
}

async function createTempCachePath(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-cursor-cache-"));
	tempDirs.push(dir);
	return path.join(dir, "models.db");
}

function requireTcpPort(address: string | net.AddressInfo | null): number {
	if (!address || typeof address === "string") throw new Error("test server did not bind to a TCP address");
	return address.port;
}

describe("cursor discovery over the HTTP/2 Connect fallback (issue #4726)", () => {
	let server: http2.Http2Server;
	let byId: Map<string, CursorSpec>;

	beforeAll(async () => {
		const payload = Buffer.from(
			usableBody([
				// Reference-less ids from families whose native catalogs are multimodal.
				"claude-opus-4-8-99999999",
				"gpt-5.5-codex-20991231",
				"gemini-4-pro-exp",
				// Cursor-only families verified to accept direct image attachments.
				"kimi-k3-high",
				"kimi-k3-low",
				"kimi-k3-max",
				"k3",
				"cursor/k3",
				"CURSOR/K3",
				"cursor-grok-4.5",
				"cursor-grok-4.5-fast",
				"cursor-grok-4.6",
				"cursor-grok-4.6-fast",
				"composer-2.5",
				"composer-2.5-fast",
				// Similar but unverified ids must not inherit image routing.
				"K3",
				"composer-3",
				"composer-2.50",
				"cursor-grok-5",
				"grok-code-fast-2",
				"k3-256k",
				"cursor/k3-256k",
				"K3-256K",
				// Versioned Cursor Grok siblings: the id marks them reasoning.
				"cursor-grok-4.5-high",
				"cursor-grok-4.6-xhigh",
			]),
		);
		// h2c only: the HTTP/1 attempt fails at the transport level and discovery retries over HTTP/2.
		server = http2.createServer();
		server.on("stream", (stream: http2.ServerHttp2Stream, headers: http2.IncomingHttpHeaders) => {
			stream.on("data", () => {});
			stream.on("end", () => {
				if (headers[":path"] !== USABLE) {
					stream.respond({ ":status": 404 });
					stream.end();
					return;
				}
				stream.respond({ ":status": 200, "content-type": "application/proto" });
				stream.end(payload);
			});
		});
		const listening = Promise.withResolvers<void>();
		server.listen(0, "127.0.0.1", () => listening.resolve());
		await listening.promise;
		const models = await fetchCursorUsableModels({
			apiKey: "test-key",
			baseUrl: `http://127.0.0.1:${requireTcpPort(server.address())}`,
		});
		byId = new Map((models ?? []).map(model => [model.id, model]));
	});

	afterAll(() => {
		server?.close();
	});

	it("routes image input only to multimodal families and verified Cursor-only variants", () => {
		const input = (id: string) => buildModel(byId.get(id)!).input;
		for (const id of [
			"claude-opus-4-8-99999999",
			"gpt-5.5-codex-20991231",
			"gemini-4-pro-exp",
			"cursor-grok-4.5",
			"cursor-grok-4.5-fast",
			"cursor-grok-4.6",
			"cursor-grok-4.6-fast",
			"composer-2.5",
			"composer-2.5-fast",
		]) {
			expect(input(id), id).toEqual(["text", "image"]);
		}
		for (const id of ["composer-3", "composer-2.50", "cursor-grok-5", "grok-code-fast-2"]) {
			expect(input(id), id).toEqual(["text"]);
		}
	});

	it("preserves verified K3 aliases without inflating unverified K3 selector capabilities", () => {
		for (const id of ["kimi-k3-high", "kimi-k3-low", "kimi-k3-max", "k3", "cursor/k3", "CURSOR/K3"]) {
			expect(buildModel(byId.get(id)!), id).toMatchObject({ input: ["text", "image"], contextWindow: 1_000_000 });
		}
		for (const id of ["K3", "k3-256k", "cursor/k3-256k", "K3-256K"]) {
			expect(buildModel(byId.get(id)!), id).toMatchObject({ input: ["text"], contextWindow: 200_000 });
		}
	});

	it("marks Kimi K3 effort variants and versioned Cursor Grok ids as reasoning (issue #8803)", () => {
		for (const id of [
			"kimi-k3-high",
			"kimi-k3-low",
			"kimi-k3-max",
			"cursor-grok-4.5-high",
			"cursor-grok-4.6-xhigh",
		]) {
			expect(byId.get(id)?.reasoning, id).toBe(true);
		}
		// grok-code-* coding models lack the version digit and stay non-reasoning.
		expect(byId.get("grok-code-fast-2")?.reasoning).toBe(false);
	});

	it("preserves fallback defaults for reference-less models", () => {
		expect(byId.get("claude-opus-4-8-99999999")).toMatchObject({
			provider: "cursor",
			api: "cursor-agent",
			contextWindow: 200_000,
			maxTokens: 64_000,
			cost: ZERO_COST,
		});
	});
});

describe("fetchCursorUsableModels", () => {
	it("joins rich model metadata, account defaults, routes, and ZDR eligibility", async () => {
		const variant = (
			slug: string,
			effort: string,
			isMaxMode: boolean,
			{
				isDefaultNonMaxConfig = false,
				thinking,
				context = "300k",
			}: { isDefaultNonMaxConfig?: boolean; thinking?: boolean; context?: string } = {},
		) =>
			richVariant(
				slug,
				{ thinking_effort: effort, ...(thinking === undefined ? {} : { thinking: String(thinking) }), context },
				{ isMaxMode, isDefaultNonMaxConfig },
			);
		const opusSlugs = ["claude-4.6-opus-low", "claude-4.6-opus-high", "claude-4.6-opus-max", "claude-4.6-opus-xhigh"];
		const models = await discover({
			[USABLE]: usableBody([...opusSlugs, "fable-retention", "legacy-only"]),
			[AVAILABLE]: availableBody([
				lane({
					name: "claude-4.6-opus",
					defaultOn: true,
					supportsThinking: true,
					// Cursor's IDE tooltip markup, as AvailableModels serves it.
					tooltipData: create(AvailableModelsResponse_TooltipDataSchema, {
						markdownContent:
							'**Claude Opus 4.6**<br />Anthropic\'s earlier flagship model, great for difficult tasks.<br /><br />200k context window<br /><br /><span style="color:var(--vscode-editorWarning-foreground);">Special data retention</span>',
					}),
					supportsImages: true,
					supportsSandboxing: true,
					contextTokenLimit: 200_000,
					contextTokenLimitForMaxMode: 1_000_000,
					price: 2.5,
					requiresDataRetention: false,
					legacySlugs: opusSlugs,
					parameterDefinitions: [
						enumParameter("thinking_effort", ["low", "high", "medium", "max", "xhigh"], ["xhigh"]),
					],
					variants: [
						variant("claude-4.6-opus-low", "low", false, { isDefaultNonMaxConfig: true, thinking: false }),
						variant("claude-4.6-opus-high", "high", false, { thinking: true }),
						variant("claude-4.6-opus-max", "max", true),
						variant("claude-4.6-opus-high", "max", true),
						variant("claude-4.6-opus-xhigh", "xhigh", false),
						variant("claude-4.6-opus-high", "high", true, { thinking: true, context: "1m" }),
					],
				}),
				lane({ name: "fable", requiresDataRetention: true, legacySlugs: ["fable-retention"] }),
			]),
			[DEFAULT]: defaultBody("claude-4.6-opus-low"),
		});

		expect(models?.map(model => model.id)).toEqual([
			"claude-4.6-opus",
			"claude-4.6-opus-1m",
			"claude-4.6-opus-max-mode",
			"legacy-only",
		]);
		const byId = new Map((models ?? []).map(model => [model.id, model]));
		const opus = byId.get("claude-4.6-opus");
		expect(opus).toMatchObject({
			requestModelId: "claude-4.6-opus-low",
			reasoning: true,
			input: ["text", "image"],
			supportsTools: true,
			contextWindow: 300_000,
			cursorPrice: 2.5,
			cursorRequiresDataRetention: false,
			cursorSupportsSandboxing: true,
			// The prose sentence only: no HTML, bold title, or context line.
			description: "Anthropic's earlier flagship model, great for difficult tasks.",
			cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
		});
		expect(opus?.thinking).toEqual({
			mode: "effort",
			efforts: [Effort.High],
			effortRouting: { off: "claude-4.6-opus-low", high: "claude-4.6-opus-high" },
		});
		const route = (effort: string, thinking: string) => ({
			modelId: "claude-4.6-opus",
			parameters: [
				{ id: "thinking_effort", value: effort },
				{ id: "thinking", value: thinking },
				{ id: "context", value: "300k" },
			],
			maxMode: false,
		});
		expect(opus?.cursorModelRoutes).toEqual({
			"claude-4.6-opus-low": route("low", "false"),
			"claude-4.6-opus-high": route("high", "true"),
		});
		expect(byId.get("claude-4.6-opus-1m")).toMatchObject({
			contextWindow: 1_000_000,
			thinking: { efforts: ["high"], requiresEffort: true, effortRouting: { high: "claude-4.6-opus-high" } },
		});
		expect(byId.get("claude-4.6-opus-max-mode")).toMatchObject({
			contextWindow: 300_000,
			reasoning: true,
			thinking: { efforts: ["max"], requiresEffort: true, effortRouting: { max: "claude-4.6-opus-max" } },
		});

		const rebuilt = collapseBuiltVariants((models ?? []).map(model => buildModel(model))).find(
			model => model.id === "claude-4.6-opus",
		);
		expect(rebuilt).toMatchObject({ cursorPrice: 2.5, input: ["text", "image"], supportsTools: true });
		expect(rebuilt?.cursorModelRoutes).toEqual(opus?.cursorModelRoutes);
		expect(rebuilt?.thinking?.effortRouting).toEqual(opus?.thinking?.effortRouting);
	});

	it("lists AvailableModels models GetUsableModels omits, except hidden and Cmd-K-only ones", async () => {
		const models = await discover({
			[USABLE]: usableBody(["composer-2.5"]),
			[AVAILABLE]: availableBody([
				lane({
					name: "glm-5p3-flash",
					clientDisplayName: "GLM 5.3 Flash",
					legacySlugs: ["glm-5p3-flash", "glm-5p3-flash-low", "glm-5p3-flash-high", "glm-5p3-flash-max"],
					variants: [
						richVariant("glm-5p3-flash-low", { reasoning: "low" }),
						richVariant("glm-5p3-flash-high", { reasoning: "high" }, { isDefaultNonMaxConfig: true }),
						richVariant("glm-5p3-flash-max", { reasoning: "max" }),
					],
				}),
				lane({ name: "hidden-preview", legacySlugs: ["hidden-preview"], isHidden: true }),
				lane({ name: "cmdk-fast", legacySlugs: ["cmdk-fast"], onlySupportsCmdK: true }),
			]),
		});
		expect(models?.map(model => model.id).sort()).toEqual(["composer-2.5", "glm-5p3-flash"]);
		const glm = models?.find(model => model.id === "glm-5p3-flash");
		expect(glm?.requestModelId).toBe("glm-5p3-flash-high");
		const effortRoute = (effort: string) => ({
			modelId: "glm-5p3-flash",
			parameters: [{ id: "reasoning", value: effort }],
		});
		expect(glm?.cursorModelRoutes).toEqual({
			"glm-5p3-flash-low": effortRoute("low"),
			"glm-5p3-flash-high": effortRoute("high"),
			"glm-5p3-flash-max": effortRoute("max"),
		});
		expect(glm?.thinking?.effortRouting).toEqual({
			low: "glm-5p3-flash-low",
			high: "glm-5p3-flash-high",
			max: "glm-5p3-flash-max",
		});
	});

	it("decodes Cursor's length-delimited vendor metadata", () => {
		const encoded = Uint8Array.from(Buffer.from("0a0766697874757265d202020801", "hex"));
		const details = fromBinary(AvailableModelsResponse_ModelDetailsSchema, encoded);
		expect(details.name).toBe("fixture");
		expect(details.vendor?.id).toBe(ModelVendorId.ANTHROPIC);
	});

	it("uses Cursor's HTTP/1 unary RPC shape for rich discovery", async () => {
		const { baseUrl, requests } = serveRpc({
			[USABLE]: usableBody(["default"]),
			[AVAILABLE]: availableBody([lane({ name: "default", supportsImages: true, contextTokenLimit: 123_456 })]),
			[DEFAULT]: defaultBody("default"),
		});
		const models = await fetchCursorUsableModels({ apiKey: "account-token", baseUrl, timeoutMs: 1_000 });
		expect(requests.map(request => request.path).sort()).toEqual([DEFAULT, USABLE, AVAILABLE].sort());
		for (const { headers } of requests) {
			expect(headers.get("connect-protocol-version")).toBe("1");
			expect(headers.get("x-cursor-client-type")).toBe("cli");
			expect(headers.get("x-request-id")).toBeTruthy();
		}
		const availableRequest = requests.find(request => request.path === AVAILABLE)!;
		expect(fromBinary(AvailableModelsRequestSchema, availableRequest.body)).toMatchObject({
			useModelParameters: true,
			doNotUseMarkdown: true,
		});
		expect(models).toEqual([
			expect.objectContaining({ id: "default", contextWindow: 123_456, input: ["text", "image"], cost: ZERO_COST }),
		]);
	});

	it("resolves context windows from labels, native 1M families, max mode, references, and KDL floors", async () => {
		const models = await discoverUsable([
			// 1M display-name labels across families, including a bundled 200k reference id.
			{ modelId: "claude-opus-5-high", displayName: "Opus 5 1M" },
			{ modelId: "gpt-5.5-high", displayName: "GPT-5.5 1M High" },
			{ modelId: "gpt-5.6-sol-medium", displayName: "GPT-5.6 Sol 1M" },
			{ modelId: "claude-4.5-sonnet", displayName: "Sonnet 4.5 1M" },
			// Natively 1M families served unlabeled.
			{ modelId: "kimi-k3-max", displayName: "Kimi K3" },
			{ modelId: "moonshotai/kimi-k3", displayName: "Kimi K3" },
			{ modelId: "k3", displayName: "K3" },
			{ modelId: "kimi/k3", displayName: "K3" },
			{ modelId: "glm-5.2-max", displayName: "GLM 5.2 Max" },
			{ modelId: "glm-5.10-high", displayName: "GLM 5.10 High" },
			{ modelId: "glm-6-max", displayName: "GLM 6 Max" },
			// Below the GLM 5.2 floor or outside the coding variants.
			{ modelId: "glm-5.1-high", displayName: "GLM 5.1 High" },
			{ modelId: "glm-5.2-flash", displayName: "GLM 5.2 Flash" },
			{ modelId: "k3-256k", displayName: "K3-256k" },
			// Max mode lifts Claude to 1M but not families without a 1M tier.
			{ modelId: "claude-opus-4-8-high-fast", displayName: "Opus 4.8 Fast", maxMode: true },
			{ modelId: "cursor-composer-max", displayName: "Cursor Composer Max", maxMode: true },
			{ modelId: "claude-opus-9-high", displayName: "Opus 9" },
			// Bundled references supply 256k Grok, 262k Kimi, 272k GPT-5.6; unbundled previews keep the
			// 200k fallback until `providers/cursor.kdl` context-window-floor applies at build time.
			"cursor-grok-4.6",
			"default",
			"kimi-k2.7-code",
			"gpt-5.6-sol-fast",
			"claude-opus-5-preview",
		]);
		const byId = new Map((models ?? []).map(model => [model.id, model]));
		const windows = (ids: string[], read: (spec: CursorSpec) => number | null) =>
			Object.fromEntries(ids.map(id => [id, read(byId.get(id)!)]));
		const at = (window: number, ...ids: string[]) => Object.fromEntries(ids.map(id => [id, window]));
		const discovered = {
			...at(1_000_000, "claude-opus-5-high", "gpt-5.5-high", "gpt-5.6-sol-medium", "claude-4.5-sonnet"),
			...at(1_000_000, "kimi-k3-max", "glm-5.2-max", "glm-5.10-high", "glm-6-max"),
			...at(1_000_000, "claude-opus-4-8-high-fast"),
			...at(200_000, "glm-5.1-high", "glm-5.2-flash", "k3-256k", "cursor-composer-max", "claude-opus-9-high"),
			...at(200_000, "claude-opus-5-preview"),
			...at(256_000, "cursor-grok-4.6", "default"),
			...at(262_000, "kimi-k2.7-code"),
			...at(272_000, "gpt-5.6-sol-fast"),
		};
		expect(windows(Object.keys(discovered), spec => spec.contextWindow)).toEqual(discovered);
		// The bare-`k3` spellings and Claude previews are rule-owned floors reached once the spec is built.
		const built = {
			...at(1_000_000, "k3", "kimi/k3", "moonshotai/kimi-k3", "glm-5.2-max"),
			...at(300_000, "claude-opus-5-preview"),
			...at(272_000, "gpt-5.6-sol-fast"),
		};
		expect(windows(Object.keys(built), spec => buildModel(spec).contextWindow)).toEqual(built);
		expect(byId.get("cursor-composer-max")).toMatchObject({
			name: "Cursor Composer Max",
			api: "cursor-agent",
			provider: "cursor",
			cursorMaxMode: true,
		});
		expect(byId.get("claude-opus-9-high")?.cursorMaxMode).toBe(false);
	});

	it("ignores Cursor cache rows written before 1M context windows were persisted", async () => {
		const cacheDbPath = await createTempCachePath();
		const staleSpec = modelSpec("claude-opus-4-8-high-fast", "cursor-agent", "cursor", {
			contextWindow: 200_000,
			cursorMaxMode: true,
		});
		await resolveProviderModels(
			{
				providerId: "cursor",
				cacheProviderId: "cursor:max-mode-v2",
				cacheDbPath,
				staticModels: [],
				fetchDynamicModels: async () => [staleSpec],
				now: () => 1,
			},
			"online",
		);
		const { baseUrl } = serveRpc({
			[USABLE]: usableBody([{ modelId: staleSpec.id, displayName: staleSpec.name, maxMode: true }]),
		});
		const result = await resolveProviderModels(
			{
				...cursorModelManagerOptions({ apiKey: "test-token", baseUrl }),
				cacheDbPath,
				staticModels: [],
				now: () => 2,
			},
			"online-if-uncached",
		);
		expect(result.models).toEqual([
			expect.objectContaining({ id: staleSpec.id, cursorMaxMode: true, contextWindow: 1_000_000 }),
		]);
	});
});

describe("cursor rich discovery review regressions", () => {
	it("returns null when both model-list RPCs fail even though the default RPC succeeds", async () => {
		expect(await discover({ [USABLE]: 503, [AVAILABLE]: 503, [DEFAULT]: defaultBody("default") })).toBeNull();
		// An empty 200 body is a decoded (empty) GetUsableModels message; a 404 AvailableModels is an
		// endpoint without the RPC, so the legacy roster stands.
		expect(
			await discover({ [USABLE]: new Uint8Array(), [AVAILABLE]: 404, [DEFAULT]: defaultBody("default") }),
		).toEqual([]);
	});

	it("bounds an unresponsive endpoint by one timeout instead of retrying over HTTP/2", async () => {
		const sockets = new Set<net.Socket>();
		const hanging = net.createServer(socket => sockets.add(socket));
		const listening = Promise.withResolvers<void>();
		hanging.listen(0, "127.0.0.1", () => listening.resolve());
		await listening.promise;
		const timeoutMs = 400;
		try {
			const started = performance.now();
			const models = await fetchCursorUsableModels({
				apiKey: "t",
				baseUrl: `http://127.0.0.1:${requireTcpPort(hanging.address())}`,
				timeoutMs,
			});
			expect(models).toBeNull();
			expect(performance.now() - started).toBeLessThan(timeoutMs * 1.5);
		} finally {
			for (const socket of sockets) socket.destroy();
			hanging.close();
		}
	});

	it("prices rich lanes from the KDL rate card by member slug and lane id, leaving uncovered lanes unpriced", async () => {
		const fastLane = (name: string, base: string, { tooltip = "2x more expensive", fastFirst = false } = {}) => {
			const variants = [richVariant(base, { fast: "false" }), richVariant(`${base}-fast`, { fast: "true" })];
			return lane({
				name,
				parameterDefinitions: [booleanParameter("fast", tooltip)],
				variants: fastFirst ? variants.reverse() : variants,
			});
		};
		// The card outranks bundled references, so every price here is the card's.
		const specs = await discoverAvailable([
			// The bare id is Standard even though Cursor lists the Fast variant first.
			fastLane("composer-2.5", "composer-2.5", { fastFirst: true }),
			// Own-slug `cost-patch` rows are final, fast ones included: not the base card times the declared 2x.
			fastLane("claude-opus-4-8", "claude-opus-4-8-high"),
			fastLane("grok-4.5", "cursor-grok-4.5-high"),
			// A `cost-fallback` row is the base card: the declared multiplier applies.
			fastLane("gpt-5.2", "gpt-5.2-high"),
			// No member slug is on the card, but the `gpt-5.4-fast` lane id carries a reviewed `cost-patch`
			// that `buildModel` applies by lane id; discovery must price it the same, not base times 3.
			fastLane("gpt-5.4", "gpt-5.4-high", { tooltip: "3x more expensive" }),
			// A lane priced from a sibling slug's card keeps that card's dated schedule, scaled by the multiplier.
			fastLane("gemini-4-argon", "gemini-4-argon"),
			lane({ name: "kimi-k2.5" }),
		]);
		const costs = Object.fromEntries(
			[...specs.values()].map(spec => {
				// Discovery and `buildModel` resolve the same card, so building a lane never moves its price.
				expect(buildModel(spec).cost).toEqual(spec.cost);
				return [spec.id, spec.cost];
			}),
		);
		expect(specs.get("composer-2.5")?.cursorModelParameters).toEqual([{ id: "fast", value: "false" }]);
		expect(costs).toMatchObject({
			"composer-2.5": card(0.5, 2.5, 0.2),
			"composer-2.5-fast": card(3, 15, 0.5),
			"claude-opus-4-8-fast": card(10, 50, 1, 12.5),
			"cursor-grok-4.5": card(2, 6, 0.5),
			"cursor-grok-4.5-fast": card(4, 18, 1),
			"gpt-5.2": card(1.75, 14, 0.175),
			"gpt-5.2-fast": card(3.5, 28, 0.35),
			"gpt-5.4": card(2.5, 15, 0.25),
			"gpt-5.4-fast": card(5, 30, 0.5),
			// Not on the card: left unpriced rather than borrowing another provider's card.
			"kimi-k2.5": ZERO_COST,
		});
		// Cursor rows default to unknown pricing; a reviewed rate card makes the row fixed-priced.
		expect(getModelPricingStatus(buildModel(specs.get("composer-2.5")!))).toBe("fixed");
		expect(getModelPricingStatus(buildModel(specs.get("kimi-k2.5")!))).toBe("unknown");
		const argonSwitch = Date.parse("2026-12-01T08:00:00Z");
		for (const [id, multiplier] of [
			["gemini-4-argon", 1],
			["gemini-4-argon-fast", 2],
		] as const) {
			const cost = specs.get(id)!.cost;
			expect(calculateUncachedInputCost(cost, 1_000_000, argonSwitch - 1)).toBeCloseTo(2 * multiplier, 10);
			expect(calculateUncachedInputCost(cost, 1_000_000, argonSwitch)).toBeCloseTo(4 * multiplier, 10);
		}
	});

	it.each(["2x more expensive", "2× more expensive"])("reads the declared multiplier from %p", async tooltip => {
		const specs = await discoverAvailable([
			lane({
				name: "claude-opus-5-5",
				parameterDefinitions: [booleanParameter("fast", tooltip)],
				variants: [
					richVariant("claude-opus-5-5-high", { fast: "false" }),
					richVariant("claude-opus-5-5-high-fast", { fast: "true" }),
				],
			}),
		]);
		expect(specs.get("claude-opus-5-5-fast")?.cost.input).toBe(8);
	});

	it("names enum lanes after the flagged default variant regardless of variant order", async () => {
		const long = richVariant("claude-opus-4-8-high", { context: "1m" });
		const standard = richVariant("claude-opus-4-8-high", { context: "300k" }, { isDefaultNonMaxConfig: true });
		for (const variants of [
			[long, standard],
			[standard, long],
		]) {
			const specs = await discoverAvailable([
				lane({
					name: "claude-opus-4-8",
					parameterDefinitions: [enumParameter("context", ["300k", "1m"])],
					variants,
				}),
			]);
			expect([...specs.keys()].sort()).toEqual(["claude-opus-4-8", "claude-opus-4-8-1m"]);
			expect(specs.get("claude-opus-4-8")?.cursorModelParameters).toEqual([{ id: "context", value: "300k" }]);
			expect(specs.get("claude-opus-4-8-1m")?.cursorModelParameters).toEqual([{ id: "context", value: "1m" }]);
		}
	});

	it("routes every supported effort of a thinking on/off toggle to the thinking variant", async () => {
		const specs = await discoverAvailable([
			lane({
				name: "claude-sonnet-4-5",
				supportsThinking: true,
				parameterDefinitions: [booleanParameter("thinking")],
				variants: [
					richVariant("claude-4.5-sonnet", { thinking: "false" }),
					richVariant("claude-4.5-sonnet-thinking", { thinking: "true" }, { isDefaultNonMaxConfig: true }),
				],
			}),
		]);
		const model = buildModel(specs.get("claude-sonnet-4-5")!);
		expect(model.reasoning).toBe(true);
		expect(model.thinking?.effortRouting?.off).toBe("claude-4.5-sonnet");
		expect(model.thinking?.efforts.length).toBeGreaterThan(0);
		for (const effort of model.thinking?.efforts ?? []) {
			expect(model.thinking?.effortRouting?.[effort]).toBe("claude-4.5-sonnet-thinking");
		}
	});

	it("keeps Cursor Grok logical ids stable whether or not AvailableModels answers (#14164)", async () => {
		const efforts = ["low", "medium", "high", "xhigh"];
		const slugs = efforts.flatMap(effort => [`cursor-grok-4.6-${effort}`, `cursor-grok-4.6-${effort}-fast`]);
		// AvailableModels names the model `grok-4.6`; only its slugs carry `cursor-`.
		const available = availableBody([
			lane({
				name: "grok-4.6",
				clientDisplayName: "Grok 4.6",
				legacySlugs: slugs,
				parameterDefinitions: [booleanParameter("fast", "2x more expensive")],
				variants: efforts.flatMap(effort => [
					richVariant(
						`cursor-grok-4.6-${effort}`,
						{ reasoning: effort, fast: "false" },
						{ isDefaultNonMaxConfig: effort === "medium" },
					),
					richVariant(`cursor-grok-4.6-${effort}-fast`, { reasoning: effort, fast: "true" }),
				]),
			}),
		]);
		for (const availableRoute of [available, 404]) {
			const { baseUrl } = serveRpc({ [USABLE]: usableBody(slugs), [AVAILABLE]: availableRoute });
			const result = await resolveProviderModels(
				{
					...cursorModelManagerOptions({ apiKey: "t", baseUrl }),
					cacheDbPath: await createTempCachePath(),
					staticModels: [],
				},
				"online",
			);
			expect(result.models.map(model => model.id).sort()).toEqual(["cursor-grok-4.6", "cursor-grok-4.6-fast"]);
		}
	});

	it("keeps cached rich lanes when AvailableModels fails transiently but GetUsableModels answers", async () => {
		const routes: Record<string, Route> = {
			[USABLE]: usableBody(["claude-opus-4-8-high"]),
			[AVAILABLE]: availableBody([
				lane({
					name: "claude-opus-4-8",
					parameterDefinitions: [enumParameter("context", ["300k", "1m"])],
					variants: [
						richVariant("claude-opus-4-8-high", { context: "300k" }, { isDefaultNonMaxConfig: true }),
						richVariant("claude-opus-4-8-high", { context: "1m" }),
					],
				}),
			]),
		};
		const cacheDbPath = await createTempCachePath();
		// One endpoint for every pass: the cache namespace is keyed on the base URL.
		const { baseUrl } = serveRpc(routes);
		const resolveIds = async (strategy: "online" | "offline", now: number) => {
			const result = await resolveProviderModels(
				{ ...cursorModelManagerOptions({ apiKey: "t", baseUrl }), cacheDbPath, staticModels: [], now: () => now },
				strategy,
			);
			return result.models.map(model => model.id).sort();
		};
		const rich = ["claude-opus-4-8", "claude-opus-4-8-1m"];
		expect(await resolveIds("online", 1)).toEqual(rich);
		// A failing AvailableModels must not replace the cached catalog with the legacy roster (no `-1m`
		// lane), neither in this cycle nor in the row the next startup reads offline.
		routes[AVAILABLE] = 503;
		expect(await resolveIds("online", 2)).toEqual(rich);
		expect(await resolveIds("offline", 3)).toEqual(rich);
	});

	it("migrates selectors and overrides keyed by the retired unprefixed rich Grok lane ids (#14164)", () => {
		for (const retired of ["grok-4.5", "grok-4.5-fast", "grok-4.6", "grok-4.6-fast"]) {
			const stable = `cursor-${retired}`;
			expect(resolveVariantSelector("cursor", retired)).toBe(stable);
			// models.yml `modelOverrides` re-key through the reverse index.
			expect(getVariantAliasSources("cursor", stable)).toContain(retired);
		}
		// Grok 4.7 lanes were always unprefixed; they must not be re-keyed.
		expect(resolveVariantSelector("cursor", "grok-4.7")).toBeUndefined();
		expect(getVariantAliasSources("cursor", "cursor-grok-4.7")).not.toContain("grok-4.7");
	});
});

import { afterEach, describe, expect, test, vi } from "bun:test";
import { getEnvApiKey } from "@oh-my-pi/pi-ai/env-api-key";
import { getProviderDefinition } from "@oh-my-pi/pi-ai/registry";
import { getOAuthProviders } from "@oh-my-pi/pi-ai/registry/oauth";
import { streamSimple } from "@oh-my-pi/pi-ai/stream";
import type { Context } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { clampThinkingLevelForModel, getSupportedEfforts } from "@oh-my-pi/pi-catalog/model-thinking";
import { calculateCost, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { toModelSpec } from "@oh-my-pi/pi-catalog/provider-models/bundled-references";
import { DEFAULT_MODEL_PER_PROVIDER, PROVIDER_DESCRIPTORS } from "@oh-my-pi/pi-catalog/provider-models/descriptors";
import { commandCodeModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl, Model, Usage } from "@oh-my-pi/pi-catalog/types";
import { withTempDir } from "./helpers/ucatalog2";

const originalPrimaryKey = Bun.env.COMMAND_CODE_API_KEY;
const originalLegacyKey = Bun.env.COMMANDCODE_API_KEY;

afterEach(() => {
	if (originalPrimaryKey === undefined) delete Bun.env.COMMAND_CODE_API_KEY;
	else Bun.env.COMMAND_CODE_API_KEY = originalPrimaryKey;
	if (originalLegacyKey === undefined) delete Bun.env.COMMANDCODE_API_KEY;
	else Bun.env.COMMANDCODE_API_KEY = originalLegacyKey;
	vi.restoreAllMocks();
});

// Snapshot of GET /provider/v1/models ids on 2026-09-29. A newly served id
// without a cost-patch rule fails the pricing test instead of silently billing
// at zero.
const servedIds = [
	"MiniMaxAI/MiniMax-M2.5",
	"MiniMaxAI/MiniMax-M2.7",
	"MiniMaxAI/MiniMax-M3",
	"Qwen/Qwen3.6-Max-Preview",
	"Qwen/Qwen3.6-Plus",
	"Qwen/Qwen3.7-Flash",
	"Qwen/Qwen3.7-Max",
	"Qwen/Qwen3.7-Plus",
	"Qwen/Qwen3.8-27B",
	"Qwen/Qwen3.8-Flash",
	"Qwen/Qwen3.8-Max",
	"Qwen/Qwen3.8-Max-0902",
	"Qwen/Qwen3.8-Omni-Flash",
	"claude-fable-5",
	"claude-fable-5-1",
	"claude-haiku-4-5-20251001",
	"claude-opus-4-7",
	"claude-opus-4-8",
	"claude-opus-5",
	"claude-opus-5-5",
	"claude-sonnet-4-6",
	"claude-sonnet-5",
	"claude-sonnet-5-5",
	"deepseek/deepseek-v4-flash",
	"deepseek/deepseek-v4-flash-fast",
	"deepseek/deepseek-v4-flash-vision-exp",
	"deepseek/deepseek-v4-pro",
	"deepseek/deepseek-v4.1-flash",
	"deepseek/deepseek-v4.1-flash-fast",
	"google/gemini-3.1-flash-lite",
	"google/gemini-3.5-flash",
	"google/gemini-3.5-flash-lite",
	"google/gemini-3.6-flash",
	"google/gemini-3.7-flash",
	"google/gemini-3.8-flash",
	"gpt-5.3-codex",
	"gpt-5.4",
	"gpt-5.4-mini",
	"gpt-5.5",
	"gpt-5.6-luna",
	"gpt-5.6-sol",
	"gpt-5.6-terra",
	"gpt-6-astra",
	"gpt-6-luna",
	"gpt-6-sol",
	"inclusionai/ling-3.0-flash-sante:free",
	"meituan/LongCat-2.0",
	"meta/muse-spark-1.1",
	"meta/muse-spark-1.2",
	"meta/muse-spark-1.2-contributor",
	"meta/muse-spark-1.3",
	"meta/muse-spark-1.3-contributor",
	"moonshotai/Kimi-K2.5",
	"moonshotai/Kimi-K2.6",
	"moonshotai/Kimi-K2.7-Code",
	"moonshotai/Kimi-K2.7-Code-Highspeed",
	"moonshotai/Kimi-K3",
	"nvidia/nemotron-3-ultra-550b-a55b",
	"poolside/laguna-s-2.1-free",
	"sakana/fugu-ultra",
	"stealth/pixel-canary",
	"stealth/space-bunny-alpha",
	"stepfun/Step-3.5-Flash",
	"stepfun/Step-3.7-Flash",
	"stepfun/Step-5-Preview",
	"tencent/hy3-paid",
	"tencent/hy4-preview",
	"thinkingmachines/inkling",
	"thinkingmachines/inkling-small",
	"xai/grok-4.5",
	"xai/grok-4.6",
	"xai/grok-4.7",
	"xiaomi/mimo-v2.5",
	"xiaomi/mimo-v2.5-pro",
	"xiaomi/mimo-v2.6-flash",
	"xiaomi/mimo-v2.6-pro",
	"xiaomi/mimo-v2.6-pro-ultraspeed",
	"z-ai/glm-5.3-flash",
	"z-ai/glm-5.3-flashx",
	"zai-org/GLM-5",
	"zai-org/GLM-5.1",
	"zai-org/GLM-5.2",
	"zai-org/GLM-5.2-Fast",
	"zai-org/GLM-5.3",
];

const textOnlyIds = new Set([
	"MiniMaxAI/MiniMax-M2.5",
	"MiniMaxAI/MiniMax-M2.7",
	"Qwen/Qwen3.6-Max-Preview",
	"Qwen/Qwen3.7-Max",
	"deepseek/deepseek-v4-flash",
	"deepseek/deepseek-v4-flash-fast",
	"deepseek/deepseek-v4-pro",
	"inclusionai/ling-3.0-flash-sante:free",
	"meituan/LongCat-2.0",
	"nvidia/nemotron-3-ultra-550b-a55b",
	"poolside/laguna-s-2.1-free",
	"stepfun/Step-3.5-Flash",
	"tencent/hy3-paid",
	"tencent/hy4-preview",
	"xiaomi/mimo-v2.5-pro",
	"zai-org/GLM-5",
	"zai-org/GLM-5.1",
	"zai-org/GLM-5.2",
	"zai-org/GLM-5.2-Fast",
	"zai-org/GLM-5.3",
]);

type ServedRow = { id: string; [key: string]: unknown };

/** Runs Command Code discovery over the given `/models` rows; returns every built model (judge included) and the requests made. */
async function discoverAll(
	rows: ReadonlyArray<string | ServedRow>,
	config: { apiKey?: string; baseUrl?: string } = { apiKey: "user_test" },
) {
	const requests: { url: string; headers: Headers }[] = [];
	const fetch: FetchImpl = async (input, init) => {
		expect(init?.method).toBe("GET");
		requests.push({ url: String(input), headers: new Headers(init?.headers) });
		return Response.json({
			data: rows.map(row => (typeof row === "string" ? { id: row, name: row, context_length: 1_000_000 } : row)),
		});
	};
	const specs = await commandCodeModelManagerOptions({ ...config, fetch }).fetchDynamicModels?.();
	return { models: (specs ?? []).map(spec => buildModel(spec)), requests };
}

async function discoverModels(rows: ReadonlyArray<string | ServedRow>) {
	return (await discoverAll(rows)).models.filter(model => model.kind !== "judge");
}

/** Exercise the same bundled merge as the model listing, with an isolated cache. */
async function resolveRoster(data: ServedRow[], offline = false) {
	return withTempDir(async dir => {
		const options = {
			...commandCodeModelManagerOptions({ fetch: async () => Response.json({ data }) }),
			cacheDbPath: `${dir}/models.db`,
		};
		const live = await resolveProviderModels(options, "online");
		return offline ? (await resolveProviderModels(options, "offline")).models : live.models;
	});
}

const byId = (models: Model[], id: string) => models.find(model => model.id === id);
const context = { messages: [{ role: "user" as const, content: "Reply OK", timestamp: 0 }] };
const imageContext: Context = {
	messages: [{ role: "user", content: [{ type: "image", mimeType: "image/png", data: "AAEC" }], timestamp: 0 }],
};
const imageUrl = "data:image/png;base64,AAEC";

/** Records each JSON request body and fails the request, so a stream sends exactly one payload. */
function captureBodies(requestContext: Context = context) {
	const bodies: { url: string; body: Record<string, unknown> }[] = [];
	const fetch: FetchImpl = async (input, init) => {
		bodies.push({ url: String(input), body: JSON.parse(String(init?.body)) });
		return new Response("stop", { status: 400 });
	};
	const send = (model: Model, options: { reasoning?: Effort; disableReasoning?: boolean }) =>
		streamSimple(model, requestContext, { apiKey: "user_test", fetch, maxHttpAttempts: 1, ...options }).result();
	return { bodies, send, last: () => bodies.at(-1)!.body };
}

describe("Command Code provider support", () => {
	test("discovers mixed-protocol models with Command Code deployment policy", async () => {
		const { models, requests } = await discoverAll([
			{ id: "claude-sonnet-4-6", context_length: 1_000_000 },
			{ id: "gpt-5.6-sol", context_length: 1_050_000 },
			{ id: "deepseek/deepseek-v4-flash", context_length: 1_000_000 },
		]);
		expect(requests.map(request => request.url)).toEqual(["https://api.commandcode.ai/provider/v1/models"]);
		// The key is forwarded so entitled rows resolve like inference; the public catalog ignores unknown credentials.
		expect(requests[0].headers.get("authorization")).toBe("Bearer user_test");
		expect(byId(models, "claude-sonnet-4-6")).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://api.commandcode.ai/provider",
			reasoning: true,
			// KDL grants image input from the command-code@1.67.0 registry; the row carries no modality metadata.
			input: ["text", "image"],
			contextWindow: 1_000_000,
			maxTokens: 65_536,
			thinking: { mode: "anthropic-adaptive", efforts: ["low", "medium", "high", "xhigh", "max"] },
		});
		expect(byId(models, "gpt-5.6-sol")).toMatchObject({
			api: "openai-responses",
			baseUrl: "https://api.commandcode.ai/provider/v1",
			reasoning: true,
			contextWindow: 1_050_000,
			maxTokens: 65_536,
			thinking: { mode: "effort", efforts: ["low", "medium", "high", "xhigh", "max"] },
			compat: { supportsDeveloperRole: false, supportsReasoningEffort: true },
		});
		expect(byId(models, "deepseek/deepseek-v4-flash")).toMatchObject({
			api: "openai-responses",
			compat: { reasoningDisableMode: "none-effort", supportsNamedToolChoice: false },
		});

		const anonymous = await discoverAll(["gpt-5.6-sol"], {});
		expect(anonymous.models.filter(model => model.kind !== "judge")).toHaveLength(1);
		expect(anonymous.requests[0].headers.has("authorization")).toBe(false);
	});

	test("an ambiguous advertised id does not discard live updates or new models", async () => {
		const ambiguous = "amazon/openai.gpt-6.1-sol";
		const models = await resolveRoster([
			{ id: "gpt-5.6-sol", supported_reasoning_levels: ["medium"] },
			{ id: ambiguous, supported_reasoning_levels: ["low", "high"] },
			{ id: "vendor/new", attachment: true },
		]);
		expect(byId(models, "gpt-5.6-sol")?.thinking?.efforts).toEqual([Effort.Medium]);
		expect(byId(models, ambiguous)).toBeUndefined();
		expect(byId(models, "vendor/new")?.input).toEqual(["text", "image"]);
	});

	test("uses advertised effort tiers, defaults and off switches on new Command Code routes", async () => {
		const models = await resolveRoster([
			{
				id: "vendor/flat",
				metadata: {
					supported_reasoning_levels: [{ effort: "high" }, "none", "low"],
					default_reasoning_level: "high",
				},
				modalities: { input: ["text", "image"] },
			},
			{
				id: "vendor/object",
				reasoning: { supported_efforts: ["medium", "max"], default_effort: "max", mandatory: true },
				attachment: true,
			},
		]);
		expect(byId(models, "vendor/flat")).toMatchObject({
			provider: "commandcode",
			reasoning: true,
			thinking: { mode: "effort", efforts: ["low", "high"], defaultLevel: "high" },
			compat: { supportsReasoningEffort: true, reasoningDisableMode: "none-effort" },
			input: ["text", "image"],
		});
		expect(byId(models, "vendor/object")).toMatchObject({
			thinking: { mode: "effort", efforts: ["medium", "max"], defaultLevel: "max", requiresEffort: true },
			input: ["text", "image"],
		});
		const { send, last } = captureBodies();
		await send(byId(models, "vendor/flat")!, { disableReasoning: true });
		expect(last().reasoning_effort).toBe("none");
	});

	test("only offers advertised audio on the route that sends the recording", async () => {
		const modalities = { input: ["text", "image", "audio"] };
		const models = await resolveRoster([
			{ id: "vendor/chat", modalities },
			{ id: "claude-sonnet-4-6", modalities },
			{ id: "gpt-5.6-sol", modalities },
		]);
		const audio = { type: "audio" as const, mimeType: "audio/wav", data: "UklGRg==" };
		const { send, last } = captureBodies({
			messages: [{ role: "user", content: [audio], timestamp: 0 }],
		});
		for (const id of ["vendor/chat", "claude-sonnet-4-6"]) {
			const model = byId(models, id)!;
			expect(model.input).toEqual(["text", "image"]);
			await send(model, {});
			expect(JSON.stringify(last().messages)).not.toContain(audio.data);
		}
		const responses = byId(models, "gpt-5.6-sol")!;
		expect(responses.input).toEqual(["text", "image", "audio"]);
		await send(responses, {});
		expect(last().input).toContainEqual({
			role: "user",
			content: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${audio.data}` }],
		});
	});

	test("boolean reasoning keeps only effort choices the chat route can send", async () => {
		const models = await resolveRoster([
			{ id: "vendor/yes", reasoning: true },
			{ id: "MiniMaxAI/MiniMax-M2.7", reasoning: true },
			{ id: "Qwen/Qwen3.8-Max", reasoning: true },
			{ id: "Qwen/Qwen4-Max", reasoning: true },
			{ id: "vendor/silent" },
		]);
		for (const id of ["vendor/yes", "MiniMaxAI/MiniMax-M2.7", "Qwen/Qwen3.8-Max"]) {
			const model = byId(models, id)!;
			expect(model.reasoning, id).toBe(true);
			expect(getSupportedEfforts(model), id).toEqual([]);
		}
		expect(byId(models, "vendor/silent")).toMatchObject({ reasoning: false, input: ["text"] });
		const toggle = byId(models, "Qwen/Qwen3.8-Max")!;
		expect(clampThinkingLevelForModel(toggle, Effort.High)).toBeUndefined();
		expect(clampThinkingLevelForModel(toggle, Effort.Persistent, "request")).toBeUndefined();
		expect(clampThinkingLevelForModel(byId(models, "vendor/yes"), Effort.High, "request")).toBeUndefined();
		const binary = captureBodies();
		await binary.send(toggle, { reasoning: Effort.High });
		expect(binary.last().enable_thinking).toBe(true);
		expect(binary.last().reasoning_effort).toBeUndefined();
		await binary.send(toggle, { disableReasoning: true });
		expect(binary.last().enable_thinking).toBe(false);
		const reviewed = byId(models, "Qwen/Qwen4-Max")!;
		const efforts = getSupportedEfforts(reviewed);
		expect(efforts).toEqual([Effort.Low, Effort.High, Effort.XHigh]);
		const { send, last } = captureBodies();
		for (const reasoning of efforts) {
			await send(reviewed, { reasoning });
			expect(last().reasoning_effort).toBe(reasoning);
		}
	});

	test.each([false, true])("mandatory reasoning survives without selectable depths (offline: %s)", async offline => {
		const uncontrolled = "claude-haiku-4-5-20251001";
		const rows = [
			{ id: "Qwen/Qwen3.8-Max", reasoning: { mandatory: true } },
			{ id: "Qwen/Qwen3.7-Flash", metadata: { reasoning: true, reasoning_required: true } },
			{ id: uncontrolled, reasoning: { mandatory: true } },
		];
		const models = await resolveRoster(rows, offline);
		const { send, last } = captureBodies();
		for (const { id } of rows) {
			const model = byId(models, id)!;
			expect(model.reasoning, id).toBe(true);
			expect(getSupportedEfforts(model), id).toEqual([]);
			for (const options of [{}, { disableReasoning: true }]) {
				await send(model, options);
				expect(last().enable_thinking, id).toBe(id === uncontrolled ? undefined : true);
				expect(last().reasoning_effort, id).toBeUndefined();
				expect(last().thinking, id).toBeUndefined();
				expect(last(), id).not.toHaveProperty("output_config.effort");
			}
		}
	});

	test("a flat mandatory flag prevents disabling a binary reasoning switch", async () => {
		const id = "Qwen/Qwen3.8-Max";
		const models = await resolveRoster([{ id, reasoning: true, reasoning_required: true }]);
		const { send, last } = captureBodies();
		await send(byId(models, id)!, { disableReasoning: true });
		expect(last().enable_thinking).toBe(true);
		expect(last().reasoning_effort).toBeUndefined();
	});

	test.each([false, true])("Messages leaves unverified thinking to the endpoint (offline: %s)", async offline => {
		const id = "claude-haiku-4-5-20251001";
		const model = byId(await resolveRoster([{ id, reasoning: true }], offline), id)!;
		expect(model.reasoning).toBe(true);
		expect(getSupportedEfforts(model)).toEqual([]);
		const { send, last } = captureBodies();
		for (const options of [{}, { reasoning: Effort.High }] as const) {
			await send(model, options);
			expect(last().thinking).toBeUndefined();
			expect(last()).not.toHaveProperty("output_config.effort");
		}
	});

	test("boolean-only Messages retains reviewed adaptive effort controls", async () => {
		const id = "claude-sonnet-4-6";
		const model = byId(await resolveRoster([{ id, reasoning: true }]), id)!;
		expect(getSupportedEfforts(model)).toEqual([Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max]);
		const { send, last } = captureBodies();
		await send(model, { reasoning: Effort.High });
		expect(last().thinking).toMatchObject({ type: "adaptive" });
		expect(last().output_config).toMatchObject({ effort: "high" });
	});

	test.each([false, true])("advertised tiers and images survive inherited rules (offline: %s)", async offline => {
		const kimi = "moonshotai/Kimi-K3";
		const deepseek = "deepseek/deepseek-v4-flash-fast";
		const models = await resolveRoster(
			[
				{ id: kimi, supported_reasoning_levels: ["low", "medium"], default_reasoning_level: "medium" },
				{ id: deepseek, modalities: { input: ["text", "image"] } },
			],
			offline,
		);
		const model = byId(models, kimi)!;
		expect(model.thinking).toMatchObject({ efforts: ["low", "medium"], defaultLevel: "medium" });
		const { send, last } = captureBodies();
		await send(model, { reasoning: Effort.Medium });
		expect(last().reasoning).toMatchObject({ effort: "medium" });

		const vision = byId(models, deepseek)!;
		expect(vision.input).toEqual(["text", "image"]);
		const image = captureBodies(imageContext);
		await image.send(vision, {});
		expect(image.last().messages).toContainEqual({
			role: "user",
			content: [{ type: "image_url", image_url: { url: imageUrl } }],
		});
	});

	test.each([false, true])("only explicit overrides suppress advertised Grok effort (offline: %s)", async offline => {
		const id = "xai/grok-build-0.1";
		const models = await resolveRoster([{ id, supported_reasoning_levels: ["low", "high"] }], offline);
		const model = byId(models, id)!;
		const { send, bodies } = captureBodies();
		await send(model, { reasoning: Effort.Low });
		await send(model, { reasoning: Effort.High });

		const configured = toModelSpec(model);
		configured.compat = { ...configured.compat, omitReasoningEffort: true };
		await send(buildModel(configured), { reasoning: Effort.High });
		expect(bodies.map(({ body }) => body.reasoning_effort)).toEqual(["low", "high", undefined]);
	});

	test("Messages accepts an advertised alias for an unlisted effort", async () => {
		const id = "claude-sonnet-4-6";
		const models = await resolveRoster([
			{ id, supported_reasoning_levels: ["low", "medium"], reasoning_effort_map: { high: "medium" } },
		]);
		const model = byId(models, id)!;
		const { send, last } = captureBodies();
		await send(model, { reasoning: Effort.High });
		expect(last().thinking).toMatchObject({ type: "adaptive" });
		expect(last().output_config).toMatchObject({ effort: "medium" });
		expect(() => send(model, { reasoning: Effort.Max })).toThrow(/not supported/);
	});

	test("advertised aliases apply once and only to listed destinations on chat, Responses and Messages", async () => {
		const ids = ["vendor/chat", "moonshotai/Kimi-K3", "claude-sonnet-4-6"];
		const models = await resolveRoster(
			ids.map(id => ({
				id,
				supported_reasoning_levels: ["low", "medium"],
				reasoning_effort_map: { high: "medium", medium: "low", low: "max" },
			})),
		);
		for (const id of ids) {
			const model = byId(models, id)!;
			const { send, last } = captureBodies();
			// A picker must stay on the ladder, but a request must reach the advertised destination.
			expect(clampThinkingLevelForModel(model, Effort.High)).toBe(Effort.Medium);
			for (const [reasoning, effort] of [
				[clampThinkingLevelForModel(model, Effort.High, "request"), "medium"],
				[Effort.High, "medium"],
				[Effort.Medium, "low"],
				[Effort.Low, "low"],
			] as const) {
				await send(model, { reasoning });
				if (model.api === "openai-responses") expect(last().reasoning).toMatchObject({ effort });
				else if (model.api === "anthropic-messages") expect(last().output_config).toMatchObject({ effort });
				else expect(last().reasoning_effort).toBe(effort);
			}
		}
	});

	test("silent routes retain their wire mappings, image guard and omitted judge", async () => {
		const kimi = "moonshotai/Kimi-K3";
		const deepseek = "deepseek/deepseek-v4-flash-fast";
		const models = await resolveRoster([{ id: kimi }, { id: deepseek }]);
		expect(byId(models, "typesafe/jev")).toMatchObject({ kind: "judge", api: "typesafe", input: ["text"] });
		const { send, last } = captureBodies();
		await send(byId(models, kimi)!, { reasoning: Effort.Medium });
		expect(last().reasoning).toMatchObject({ effort: "high" });
		const text = byId(models, deepseek)!;
		expect(text.input).toEqual(["text"]);
		const image = captureBodies(imageContext);
		await image.send(text, {});
		expect(JSON.stringify(image.last().messages)).not.toContain(imageUrl);
	});

	test.each([
		[{}, "low"],
		[{ supported_reasoning_levels: ["none", "low", "high"] }, "none"],
		[{ reasoning: { supported_efforts: ["none", "low", "high"], mandatory: true } }, "low"],
	])("Gemini off respects the route declaration before the inherited lock: %j", async (fields, expected) => {
		const id = "google/gemini-3.5-flash";
		const models = await resolveRoster([{ id, ...fields }]);
		const { send, last } = captureBodies();
		await send(byId(models, id)!, { disableReasoning: true });
		expect(last().reasoning).toMatchObject({ effort: expected });
	});

	test.each([
		[{}, false],
		[{ attachment: true }, true],
	])("merges only advertised input into the bundled judge: %j", async (fields, image) => {
		const id = "typesafe/jev";
		const models = await resolveRoster([{ id, ...fields, context_length: 32_000 }]);
		const judge = byId(models, id)!;
		expect(judge).toMatchObject({
			api: "typesafe",
			kind: "judge",
			cost: { input: 0.042, output: 0 },
			reasoning: false,
		});
		expect(judge.input).toEqual(image ? ["text", "image"] : ["text"]);
	});

	test.each([
		[{}, true, true],
		[{ metadata: { reasoning: false }, supported_reasoning_levels: ["high"] }, false, true],
		[{ attachment: false }, true, false],
		[{ metadata: { reasoning: false }, attachment: false }, false, false],
	])("overrides only advertised capabilities after the bundled merge: %j", async (fields, reasoning, image) => {
		const id = "gpt-5.6-sol";
		const models = await resolveRoster([{ id, ...fields }]);
		const model = byId(models, id)!;
		expect(model).toMatchObject({ reasoning, maxTokens: 65_536 });
		expect(model.input).toEqual(image ? ["text", "image"] : ["text"]);
		const { send, last } = captureBodies(imageContext);
		await send(model, { reasoning: Effort.High });
		expect(JSON.stringify(last().input).includes(imageUrl)).toBe(image);
		if (reasoning) {
			expect(model.thinking).toMatchObject({ efforts: ["low", "medium", "high", "xhigh", "max"] });
			expect(last().reasoning).toMatchObject({ effort: "high" });
		} else {
			expect(model.thinking).toBeUndefined();
			expect(last().reasoning).toBeUndefined();
		}
	});

	test("a changed catalog keeps cached judge input but uses current runner metadata", async () => {
		const id = "typesafe/jev";
		const seed = byId(getBundledModels("commandcode"), id)!;
		await withTempDir(async dir => {
			const options = {
				...commandCodeModelManagerOptions({
					fetch: async () => Response.json({ data: [{ id, attachment: true }] }),
				}),
				cacheDbPath: `${dir}/models.db`,
			};
			await resolveProviderModels(options, "online");
			const updated = { ...seed, cost: { ...seed.cost, input: 0.05 } };
			const offline = await resolveProviderModels({ ...options, staticModels: [updated] }, "offline");
			expect(byId(offline.models, id)).toMatchObject({
				kind: "judge",
				api: "typesafe",
				input: ["text", "image"],
				cost: { input: 0.05 },
			});
			const moved = { ...updated, baseUrl: "https://other.example/provider" };
			const rerouted = await resolveProviderModels({ ...options, staticModels: [moved] }, "offline");
			expect(byId(rerouted.models, id)).toMatchObject({ baseUrl: moved.baseUrl, input: ["text"] });
		});
	});

	test("seeds exactly one typesafe/jev judge row beside the served roster", async () => {
		const { models } = await discoverAll(["deepseek/deepseek-v4-flash"]);
		expect(byId(models, "typesafe/jev")).toMatchObject({
			api: "typesafe",
			baseUrl: "https://api.commandcode.ai/provider",
			kind: "judge",
			cost: { input: 0.042, output: 0 },
		});
		expect(models.filter(model => model.kind !== "judge").map(model => model.id)).toEqual([
			"deepseek/deepseek-v4-flash",
		]);

		const proxied = await discoverAll(
			["deepseek/deepseek-v4-flash", { id: "typesafe/jev", context_length: 32_000 }],
			{
				apiKey: "user_test",
				baseUrl: "https://proxy.example/provider/v1",
			},
		);
		const jevRows = proxied.models.filter(model => model.id === "typesafe/jev");
		expect(jevRows).toHaveLength(1);
		expect(jevRows[0]).toMatchObject({ api: "typesafe", kind: "judge", baseUrl: "https://proxy.example/provider" });
	});

	test("returns null from a failed discovery instead of the jev seed alone", async () => {
		const options = commandCodeModelManagerOptions({
			apiKey: "user_test",
			fetch: async () => new Response("unavailable", { status: 503 }),
		});
		expect(await options.fetchDynamicModels?.()).toBeNull();
	});

	test("resolves DeepSeek V4.1 Flash's rule-owned surface over neutral discovery metadata", async () => {
		// The Provider API ships no capability metadata for this id: ladder, image input, and the
		// reasoning-content contract all arrive through `buildModel`.
		const [model] = await discoverModels(["deepseek/deepseek-v4.1-flash"]);
		expect(model).toMatchObject({
			api: "openai-responses",
			reasoning: true,
			input: ["text", "image"],
			thinking: { mode: "effort", efforts: ["low", "high", "max"] },
			compat: {
				supportsReasoningEffort: true,
				stripImageInput: false,
				disableReasoningOnToolChoice: true,
				requiresReasoningContentForToolCalls: true,
				requiresReasoningContentForAllAssistantTurns: true,
				allowsSyntheticReasoningContentForToolCalls: false,
			},
		});
	});

	test("thinking off sends a real Responses off switch, never a chat-completions `none`", async () => {
		// Chat completions only accepts low|medium|high|xhigh|max; Responses accepts `reasoning.effort: "none"`.
		// hy4-flash lists only /chat/completions in supported_endpoints (#21374).
		const models = await discoverModels([
			"deepseek/deepseek-v4.1-flash",
			"deepseek/deepseek-v4-flash-fast",
			"tencent/hy4-flash",
		]);
		expect(Object.fromEntries(models.map(model => [model.id, model.api]))).toEqual({
			"deepseek/deepseek-v4.1-flash": "openai-responses",
			"deepseek/deepseek-v4-flash-fast": "openai-completions",
			"tencent/hy4-flash": "openai-completions",
		});
		const { bodies, send } = captureBodies();
		for (const model of models) await send(model, { disableReasoning: true });
		const responsesBodies = bodies.filter(entry => entry.url.endsWith("/provider/v1/responses"));
		expect(responsesBodies).toHaveLength(1);
		for (const { body } of responsesBodies) expect(body.reasoning).toEqual({ effort: "none" });
		const chatBodies = bodies.filter(entry => entry.url.endsWith("/provider/v1/chat/completions"));
		expect(chatBodies).toHaveLength(2);
		for (const { body } of chatBodies) expect(body.reasoning_effort).not.toBe("none");
	});

	test.each([
		["discovery", "gpt-6.1-sol"],
		["bundled", "gpt-6.1-terra"],
	])("%s %s uses lowest effort for off and preserves explicit effort", async (source, id) => {
		const models = source === "discovery" ? await discoverModels([id]) : getBundledModels("commandcode");
		const { bodies, send, last } = captureBodies();
		await send(byId(models, id)!, { reasoning: Effort.High });
		expect(last().reasoning).toMatchObject({ effort: "high" });
		await send(byId(models, id)!, { disableReasoning: true });
		expect(bodies.map(entry => entry.url)).toEqual(Array(2).fill("https://api.commandcode.ai/provider/v1/responses"));
		expect(last().reasoning).toEqual({ effort: "low" });
	});

	test("sends advertised Qwen chat levels without assuming template kwargs", async () => {
		const id = "Qwen/Qwen3.7-Max";
		const model = byId(await resolveRoster([{ id, supported_reasoning_levels: ["low", "high"] }]), id)!;
		const { send, last } = captureBodies();
		for (const reasoning of [Effort.Low, Effort.High]) {
			await send(model, { reasoning });
			expect(last()).toMatchObject({ enable_thinking: true, reasoning_effort: reasoning });
			expect(last().chat_template_kwargs).toBeUndefined();
		}
		await send(model, { disableReasoning: true });
		expect(last().enable_thinking).toBe(false);
		expect(last().reasoning_effort).toBeUndefined();
	});

	test("advertised none changes Qwen's off request without losing its thinking-on fields", async () => {
		const id = "Qwen/Qwen4-Max";
		const models = await resolveRoster([{ id, supported_reasoning_levels: ["none", "low", "high"] }]);
		const model = byId(models, id)!;
		const { send, last } = captureBodies();
		await send(model, { reasoning: Effort.High });
		expect(last()).toMatchObject({
			enable_thinking: true,
			reasoning_effort: "high",
			chat_template_kwargs: { reasoning_effort: "high" },
		});
		await send(model, { disableReasoning: true });
		expect(last().reasoning_effort).toBe("none");
		expect(last().enable_thinking).toBeUndefined();
		expect(last()).not.toHaveProperty("chat_template_kwargs.reasoning_effort");
	});

	test("sends each advertised Command Code Qwen effort and preserves off", async () => {
		for (const model of await discoverModels(["Qwen/Qwen3.8-Max-Prime", "Qwen/Qwen4-Max"])) {
			const efforts = model.thinking?.efforts ?? [];
			expect(efforts.length, model.id).toBeGreaterThan(0);
			const { bodies, send, last } = captureBodies();
			for (const effort of efforts) {
				await send(model, { reasoning: effort });
				expect(last(), model.id).toMatchObject({
					enable_thinking: true,
					reasoning_effort: effort,
					chat_template_kwargs: { reasoning_effort: effort },
				});
			}
			await send(model, { disableReasoning: true });
			const off = last();
			expect(off.enable_thinking, model.id).toBe(false);
			expect(off.reasoning_effort, model.id).toBeUndefined();
			expect(
				(off.chat_template_kwargs as Record<string, unknown> | undefined)?.reasoning_effort,
				model.id,
			).toBeUndefined();
			expect(bodies).toHaveLength(efforts.length + 1);
		}
	});

	test("routes effort-ladder ids to Responses with the right off switch", async () => {
		// supported_endpoints on 2026-10-01: these ladder ids lack /responses. Qwen3.8 stays on chat
		// because `enable_thinking: false` already disables it there; glm-5.3-flash went chat-only by 2026-10-14.
		const chatLadderIds = new Set([
			"deepseek/deepseek-v4-flash-fast",
			"google/gemini-3.7-flash",
			"Qwen/Qwen3.8-27B",
			"Qwen/Qwen3.8-Flash",
			"Qwen/Qwen3.8-Max",
			"Qwen/Qwen3.8-Max-0902",
			"Qwen/Qwen3.8-Omni-Flash",
			"stealth/space-bunny-alpha",
			"tencent/hy4-preview",
			"z-ai/glm-5.3-flash",
		]);
		// First-party OpenAI accepts `none` only on GPT-5.6; other GPT ids keep the lowest effort.
		const lowestEffortGptIds = new Set([
			"gpt-5.3-codex",
			"gpt-5.4",
			"gpt-5.4-mini",
			"gpt-5.5",
			"gpt-6-astra",
			"gpt-6-luna",
			"gpt-6-sol",
		]);
		for (const model of await discoverModels(servedIds)) {
			if (model.api === "anthropic-messages" || !model.thinking?.efforts?.length) continue;
			const onResponses = !chatLadderIds.has(model.id);
			const disableMode =
				model.compat && "reasoningDisableMode" in model.compat ? model.compat.reasoningDisableMode : undefined;
			expect({ id: model.id, api: model.api, none: disableMode === "none-effort" }).toEqual({
				id: model.id,
				api: onResponses ? "openai-responses" : "openai-completions",
				// `none-effort` on chat completions would 400; on Responses it is the off switch.
				none: onResponses && !lowestEffortGptIds.has(model.id),
			});
			if (lowestEffortGptIds.has(model.id)) expect(disableMode).toBe("lowest-effort");
			if (model.id.startsWith("Qwen/")) expect(disableMode).toBe("qwen-enable-thinking-false");
		}
	});

	test("preserves disjoint cache usage and timing through the chat-completions and Messages transports", async () => {
		const models = await discoverModels(["xiaomi/mimo-v2.5", "claude-sonnet-4-6"]);
		let clock = 0;
		vi.spyOn(performance, "now").mockImplementation(() => ++clock);
		const sse = (...events: string[]) =>
			new Response([...events, ""].join("\n\n"), { headers: { "content-type": "text/event-stream" } });
		const fetch: FetchImpl = vi.fn(async input => {
			const url = String(input);
			if (url.endsWith("/chat/completions")) {
				return sse(
					'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{"role":"assistant","content":"ok"},"finish_reason":null}]}',
					'data: {"id":"c","object":"chat.completion.chunk","created":1,"model":"m","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12,"prompt_tokens_details":{"cached_tokens":3,"cache_write_tokens":2}}}',
					"data: [DONE]",
				);
			}
			if (url.endsWith("/messages")) {
				return sse(
					'event: message_start\ndata: {"type":"message_start","message":{"id":"msg","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":5,"output_tokens":0,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}}',
					'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
					'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}',
					'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}',
					'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn","stop_sequence":null},"usage":{"output_tokens":2}}',
					'event: message_stop\ndata: {"type":"message_stop"}',
				);
			}
			return new Response("unexpected route", { status: 404 });
		});
		for (const model of models) {
			const result = await streamSimple(model, context, { apiKey: "user_test", fetch }).result();
			expect(result.usage, model.id).toMatchObject({
				input: 5,
				output: 2,
				cacheRead: 3,
				cacheWrite: 2,
				totalTokens: 12,
			});
			expect(result.duration).toBeGreaterThan(0);
			expect(result.ttft).toBeGreaterThan(0);
			expect(result.ttft).toBeLessThanOrEqual(result.duration ?? 0);
		}
		expect(fetch).toHaveBeenCalledTimes(2);
	});

	test("registers discovery, defaults, and both API key environment names", () => {
		expect(PROVIDER_DESCRIPTORS.find(item => item.providerId === "commandcode")).toMatchObject({
			defaultModel: "claude-sonnet-5",
			allowUnauthenticated: true,
			dynamicModelsAuthoritative: true,
			catalogDiscovery: { label: "Command Code", allowUnauthenticated: true },
			skipCrossProviderReferenceFills: true,
		});
		expect(DEFAULT_MODEL_PER_PROVIDER.commandcode).toBe("claude-sonnet-5");
		// Fresh installs resolve the default synchronously from the bundle.
		expect(byId(getBundledModels("commandcode"), DEFAULT_MODEL_PER_PROVIDER.commandcode)).toBeDefined();

		delete Bun.env.COMMAND_CODE_API_KEY;
		Bun.env.COMMANDCODE_API_KEY = "legacy-key";
		expect(getEnvApiKey("commandcode")).toBe("legacy-key");
		Bun.env.COMMAND_CODE_API_KEY = "primary-key";
		expect(getEnvApiKey("commandcode")).toBe("primary-key");
	});

	test("validates a pasted Provider API key against the whoami endpoint", async () => {
		expect(getOAuthProviders().find(item => item.id === "commandcode")?.name).toBe("Command Code");
		const login = getProviderDefinition("commandcode")?.login;
		const probed: string[] = [];
		const onAuth = vi.fn();
		const key = await login?.({
			onAuth,
			onPrompt: async () => "  user_test  ",
			fetch: async (input, init) => {
				probed.push(`${new Headers(init?.headers).get("authorization")} ${String(input)}`);
				return Response.json({ success: true, user: { id: "user_1" }, org: null });
			},
		});
		expect(key).toBe("user_test");
		expect(onAuth).toHaveBeenCalledWith({
			url: "https://commandcode.ai/studio",
			instructions: "Create or copy a Provider API key from Command Code Studio",
		});
		expect(probed).toEqual(["Bearer user_test https://api.commandcode.ai/alpha/whoami"]);
	});

	test.each([
		["commandcode", 401, { success: false, error: { code: "UNAUTHORIZED" } }, { status: 401, code: "UNAUTHORIZED" }],
		// Unavailable routes and 403 are trusted: the key is kept.
		["commandcode", 404, "unavailable", undefined],
		["commandcode", 503, "unavailable", undefined],
		["commandcode", 403, { success: false, error: { code: "FORBIDDEN" } }, undefined],
		// An optional probe that does not trust 403 still rejects it.
		["nvidia", 403, { error: { message: "forbidden" } }, { status: 403 }],
	])("%s login answers a %d probe", async (provider, status, body, rejection) => {
		const login = getProviderDefinition(provider)?.login;
		const attempt = login?.({
			onAuth: vi.fn(),
			onPrompt: async () => " user_test ",
			fetch: async () =>
				typeof body === "string" ? new Response(body, { status }) : Response.json(body, { status }),
		});
		if (rejection) await expect(attempt).rejects.toMatchObject(rejection);
		else await expect(attempt).resolves.toBe("user_test");
	});

	test("prices every served catalog id; only documented-free models stay zero", async () => {
		const freeIds = new Set([
			"inclusionai/ling-3.0-flash-sante:free",
			"poolside/laguna-s-2.1-free",
			"stealth/pixel-canary",
			"stealth/space-bunny-alpha",
		]);
		// Ids served after the snapshot, priced from command-code@1.88.5 and the c8a96b62 client catalog.
		const laterIds = [
			"claude-fable-5-2",
			"claude-haiku-5-5",
			"deepseek/deepseek-v4.1-flash-ultrafast",
			"google/gemini-4-argon",
			"google/gemini-4-carbon",
			"gpt-6.1-sol",
			"gpt-6.1-terra",
			"inclusionai/ling-3.1-flash",
			"inclusionai/ling-3.1-flash-1019",
			"meta/muse-ember",
			"meta/muse-spark-open",
			"meta/muse-wonder-1.0",
			"minimax/minimax-m3.1-flash",
			"mistral/mistral-large-4",
			"moonshotai/Kimi-K3.1-Pro",
			"nvidia/nemotron-3.5-super-vl",
			"ornith/ornith-1.5-122b",
			"Qwen/Qwen3.8-Max-Prime",
			"Qwen/Qwen4-Max",
			"tencent/hy4-flash",
		];
		const models = await discoverModels([...servedIds, ...laterIds]);
		expect(models).toHaveLength(servedIds.length + laterIds.length);
		for (const model of models) {
			if (freeIds.has(model.id)) {
				expect(model.cost, model.id).toMatchObject({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
			} else {
				expect(model.cost.input, model.id).toBeGreaterThan(0);
				expect(model.cost.output, model.id).toBeGreaterThan(0);
			}
		}
		const longContext = (
			inputThreshold: number,
			input: number,
			output: number,
			cacheRead: number,
			cacheWrite: number,
		) => ({
			longContext: { inputThreshold, input, output, cacheRead, cacheWrite },
		});
		expect(Object.fromEntries(models.map(model => [model.id, model.cost]))).toMatchObject({
			// Qwen 3.7 Flash has two upstream tiers (>32K at 0.10/0.40, >256K at 0.20/0.80); the single slot
			// encodes the highest tier from the first crossing so spend above 256K never under-reports.
			"Qwen/Qwen3.7-Flash": {
				input: 0.03,
				output: 0.13,
				cacheRead: 0.006,
				cacheWrite: 0.038,
				...longContext(32_000, 0.2, 0.8, 0.04, 0.25),
			},
			// Grok's whole-request 2x tier above 200K, as absolute rates (the xai class multiplier never matches here).
			"xai/grok-4.7": { input: 2, output: 6, cacheRead: 0.5, cacheWrite: 0, ...longContext(200_000, 4, 12, 1, 0) },
			// Two-tier `contextTiers` cards land in the long-context slot at the first tier's maxContext.
			"claude-haiku-5-5": {
				input: 0.1,
				output: 0.5,
				cacheRead: 0.01,
				cacheWrite: 0.125,
				...longContext(100_000, 0.5, 2.5, 0.05, 0.625),
			},
			"gpt-6.1-sol": {
				input: 2,
				output: 10,
				cacheRead: 0.1,
				cacheWrite: 2.5,
				...longContext(272_000, 4, 15, 0.2, 5),
			},
			// Sonnet 5.5 reads cache at half Sonnet 5's rate (command-code@1.88.5).
			"claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 },
			"claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
		});
	});

	test("bills published premium bands above the threshold without shrinking deployment windows", async () => {
		const cards = [
			{
				id: "gpt-5.6-sol",
				window: 1_050_000,
				threshold: 272_000,
				base: [5, 30, 0.5, 6.25],
				premium: [10, 45, 1, 12.5],
			},
			{
				id: "Qwen/Qwen3.6-Plus",
				window: 200_000,
				threshold: 256_000,
				base: [0.5, 3, 0.1, 0],
				premium: [2, 6, 0.2, 0],
			},
		];
		const models = await discoverModels(cards.map(card => ({ id: card.id, context_length: card.window })));
		for (const card of cards) {
			const model = byId(models, card.id)!;
			expect(model.contextWindow, card.id).toBe(card.window);
			if (card.id.startsWith("gpt-")) expect(model.longContextWindowUncapped, card.id).toBe(true);
			for (const promptTokens of [card.threshold - 1, card.threshold, card.threshold + 1]) {
				const usage: Usage = {
					input: promptTokens - 3_000,
					output: 7,
					cacheRead: 2_000,
					cacheWrite: 1_000,
					totalTokens: promptTokens + 7,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				};
				const [input, output, cacheRead, cacheWrite] = promptTokens > card.threshold ? card.premium : card.base;
				calculateCost(model, usage);
				expect(usage.cost.input, card.id).toBeCloseTo((usage.input * input) / 1e6, 10);
				expect(usage.cost.output, card.id).toBeCloseTo((usage.output * output) / 1e6, 10);
				expect(usage.cost.cacheRead, card.id).toBeCloseTo((usage.cacheRead * cacheRead) / 1e6, 10);
				expect(usage.cost.cacheWrite, card.id).toBeCloseTo((usage.cacheWrite * cacheWrite) / 1e6, 10);
			}
		}
	});

	test("keeps Command Code context budgets below inherited model-lineage maxima", async () => {
		const models = await discoverModels([
			{ id: "gpt-5.4", context_length: 400_000 },
			{ id: "gpt-5.3-codex", context_length: 400_000 },
		]);
		expect(Object.fromEntries(models.map(model => [model.id, [model.contextWindow, model.maxTokens]]))).toEqual({
			"gpt-5.4": [400_000, 65_536],
			"gpt-5.3-codex": [272_000, 65_536],
		});
	});

	test("follows the command-code effort registry, image inputs, and routes for documented ids", async () => {
		const [Low, Medium, High, XHigh, Max] = [Effort.Low, Effort.Medium, Effort.High, Effort.XHigh, Effort.Max];
		const registry: Record<string, Effort[]> = {
			// command-code@1.67.0
			"claude-opus-5-5": [Low, Medium, High, XHigh, Max],
			"deepseek/deepseek-v4-pro": [High, Max],
			"z-ai/glm-5.3-flashx": [Low, High, Max],
			"MiniMaxAI/MiniMax-M3": [Low, Medium, High],
			"xai/grok-4.7": [Low, Medium, High, XHigh],
			"stealth/pixel-canary": [Low, Medium, XHigh],
			"sakana/fugu-ultra": [High, XHigh],
			"meta/muse-spark-1.2": [Low, Medium, High, XHigh],
		};
		// Provider client catalog c8a96b62: neutral discovery must recover these efforts, image inputs, and routes.
		const documented: Record<string, Effort[] | undefined> = {
			"claude-fable-5-2": [Low, Medium, High, XHigh, Max],
			"minimax/minimax-m3.1-flash": [Low, Medium, High, XHigh, Max],
			"moonshotai/Kimi-K3.1-Pro": [Low, High, Max],
			"inclusionai/ling-3.1-flash": [Low, Medium, High],
			"mistral/mistral-large-4": [Low, Medium, High],
			"stealth/glyph-cluster:free": [Low, Medium, High, XHigh],
			"Qwen/Qwen3.8-Max-Prime": [Low, Medium, XHigh],
			"Qwen/Qwen4-Max": [Low, High, XHigh],
			"thinkingmachines/inkling-2-small:free": [Low, Medium, High, Max],
			"google/gemini-4-carbon": [Low, Medium, High],
			"tencent/hy4-flash": [High],
			"ornith/ornith-1.5-122b": undefined,
		};
		const textOnly = new Set(["inclusionai/ling-3.1-flash", "stealth/glyph-cluster:free"]);
		const chatOnly = new Set([
			"inclusionai/ling-3.1-flash",
			"minimax/minimax-m3.1-flash",
			"ornith/ornith-1.5-122b",
			"thinkingmachines/inkling-2-small:free",
			"Qwen/Qwen3.8-Max-Prime",
			"Qwen/Qwen4-Max",
			"tencent/hy4-flash",
		]);
		const models = await discoverModels([...Object.keys(registry), ...Object.keys(documented)]);
		for (const id in registry) expect(byId(models, id)?.thinking?.efforts, id).toEqual(registry[id]);
		for (const id in documented) {
			const model = byId(models, id);
			expect(model?.thinking?.efforts, id).toEqual(documented[id]);
			expect(model?.input, id).toEqual(textOnly.has(id) ? ["text"] : ["text", "image"]);
			const api = id.startsWith("claude-")
				? "anthropic-messages"
				: chatOnly.has(id)
					? "openai-completions"
					: "openai-responses";
			expect(model?.api, id).toBe(api);
		}
	});

	test("keeps Responses-routed GPT rows off hosted image generation, the image model, and named tool choice", async () => {
		const models = await discoverModels(["gpt-6-luna", "gpt-5.4-mini", "gpt-5.3-codex", "gpt-oss-120b"]);
		for (const model of models.filter(model => model.id !== "gpt-oss-120b")) {
			expect(model.api).toBe("openai-responses");
			expect(model.hostedImage).not.toBe(true);
			expect(model.imageModel).toBeUndefined();
			expect(model.compat).toMatchObject({ supportsNamedToolChoice: false });
			expect(model.webSearch).toBe("openai");
		}
		// A bundled GPT row that still carries the hosted image surface loses it on rebuild.
		const rebuilt = buildModel({ ...byId(models, "gpt-6-luna")!, hostedImage: true, imageModel: "gpt-image-2" });
		expect(rebuilt.hostedImage).toBeUndefined();
		expect(rebuilt.imageModel).toBeUndefined();
		// Other gpt-prefixed ids stay on chat completions without the Responses opt-outs.
		const oss = byId(models, "gpt-oss-120b");
		expect(oss).toMatchObject({ api: "openai-completions", baseUrl: "https://api.commandcode.ai/provider/v1" });
		expect(oss?.compat).not.toMatchObject({ supportsNamedToolChoice: false });
	});

	test("advertises image input exactly outside the text-only set", async () => {
		// Gemini 4 Argon postdates the snapshot; command-code@1.88.5 lists it with image input.
		const models = await discoverModels([...servedIds, "google/gemini-4-argon"]);
		expect(models).toHaveLength(servedIds.length + 1);
		expect(models.filter(model => textOnlyIds.has(model.id))).toHaveLength(textOnlyIds.size);
		for (const model of models)
			expect(model.input, model.id).toEqual(textOnlyIds.has(model.id) ? ["text"] : ["text", "image"]);
	});

	test("applies the command-code@1.67.0 per-model output caps", async () => {
		const models = await discoverModels([
			"inclusionai/ling-3.0-flash-sante:free",
			"z-ai/glm-5.3-flashx",
			"stealth/space-bunny-alpha",
		]);
		expect(Object.fromEntries(models.map(model => [model.id, model.maxTokens]))).toEqual({
			"inclusionai/ling-3.0-flash-sante:free": 32_768,
			"z-ai/glm-5.3-flashx": 131_072,
			"stealth/space-bunny-alpha": 524_288,
		});
	});

	test("omits effort controls for ids outside the verified effort registry", async () => {
		// Discovery stays neutral and the KDL cascade grants no ladder without an exact rule; the OpenAI path
		// omits `reasoning_effort`, and the Anthropic route gets no fallback ladder.
		const models = await discoverModels([
			"moonshotai/Kimi-K2.7-Code",
			"moonshotai/Kimi-K2.5",
			"Qwen/Qwen3.7-Max",
			"xai/grok-build-0.1",
			"claude-haiku-4-5-20251001",
		]);
		expect(models).toHaveLength(5);
		for (const model of models) {
			expect(model.reasoning).toBe(false);
			expect(model.thinking).toBeUndefined();
		}
		for (const model of models.filter(model => model.api === "openai-completions")) {
			expect(model.compat).toMatchObject({ supportsReasoningEffort: false, omitReasoningEffort: true });
		}
		expect(byId(models, "claude-haiku-4-5-20251001")?.api).toBe("anthropic-messages");
	});

	test("keeps unknown context limits instead of copying another host", async () => {
		const models = await discoverModels([
			{ id: "mystery-model", name: "Mystery Model" },
			{ id: "broken-model", name: "Broken Model", context_length: -5 },
		]);
		expect(models).toHaveLength(2);
		for (const model of models) {
			expect(model.contextWindow).toBeNull();
			expect(model.input).toEqual(["text"]);
		}
	});
});

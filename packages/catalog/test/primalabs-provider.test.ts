import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effort } from "@oh-my-pi/pi-catalog/effort";
import { resolveProviderModels } from "@oh-my-pi/pi-catalog/model-manager";
import { primalabsModelManagerOptions } from "@oh-my-pi/pi-catalog/provider-models/openai-compat";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";

const BASE_URL = "https://api.primalabs.ai/v1";
const CHAT = "/v1/chat/completions";

type RosterRow = Record<string, unknown> & { id: string };
type Call = { url: string; authorization: string | null };

/** A row shaped like the live `/v1/models` entries. */
function row(id: string, fields: Record<string, unknown> = {}): RosterRow {
	return {
		id,
		object: "model",
		owned_by: "primalabs-ai",
		context_length: 1048576,
		max_output_tokens: 1048576,
		input_modalities: ["text", "image"],
		supported_endpoints: [CHAT, "/v1/messages", "/v1/responses"],
		supports_function_calling: true,
		supports_reasoning: true,
		reasoning_effort_accepted: { [CHAT]: ["none", "minimal", "low", "medium", "high", "xhigh", "max"] },
		...fields,
	};
}

function rosterFetch(rows: RosterRow[], calls?: Call[]): FetchImpl {
	return async (input, init) => {
		calls?.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization") });
		return new Response(JSON.stringify({ object: "list", data: rows }), {
			status: 200,
			headers: { "Content-Type": "application/json" },
		});
	};
}

let tempDir: string | undefined;

async function discover(rows: RosterRow[], calls?: Call[]) {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-primalabs-"));
	const { models } = await resolveProviderModels(
		{
			...primalabsModelManagerOptions({ apiKey: "pl-key", fetch: rosterFetch(rows, calls) }),
			cacheDbPath: path.join(tempDir, "models.db"),
		},
		"online",
	);
	return models;
}

afterEach(async () => {
	if (tempDir) await fs.rm(tempDir, { recursive: true, force: true });
	tempDir = undefined;
});

describe("PrimaLabs provider", () => {
	test("without a key nothing is fetched and the bundled lineup is served", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-primalabs-"));
		const calls: Call[] = [];
		const { models } = await resolveProviderModels(
			{
				...primalabsModelManagerOptions({ fetch: rosterFetch([row("primalabs-ai/Unused")], calls) }),
				cacheDbPath: path.join(tempDir, "models.db"),
			},
			"online",
		);
		expect(calls).toEqual([]);
		expect(models.map(model => model.id)).toContain("primalabs-ai/Kimi-K3.1-Pro");
	});

	test("discovery sends the bearer key and drops rows not served on Chat Completions", async () => {
		const calls: Call[] = [];
		const models = await discover(
			[
				row("primalabs-ai/Kimi-K3.1-Pro"),
				row("primalabs-ai/Messages-Only", { supported_endpoints: ["/v1/messages"] }),
			],
			calls,
		);
		expect(calls).toEqual([{ url: `${BASE_URL}/models`, authorization: "Bearer pl-key" }]);
		expect(models.map(model => model.id)).toEqual(["primalabs-ai/Kimi-K3.1-Pro"]);
	});

	test("a new model takes its published effort ladder, modalities, and tool support", async () => {
		const models = await discover([
			row("primalabs-ai/New-Model", {
				input_modalities: ["text"],
				max_output_tokens: 65536,
				supports_function_calling: false,
				reasoning_effort_accepted: { [CHAT]: ["low", "high"] },
			}),
			row("primalabs-ai/New-Toggle", {
				reasoning_effort_accepted: { [CHAT]: ["none", "low", "high"] },
			}),
			row("primalabs-ai/New-Plain", { supports_reasoning: false }),
		]);
		const fresh = models.find(model => model.id === "primalabs-ai/New-Model");
		expect(fresh?.thinking?.efforts).toEqual([Effort.Low, Effort.High]);
		// Without `none` in the accepted values, thinking cannot be switched off.
		expect(fresh?.thinking?.requiresEffort).toBe(true);
		expect(fresh?.input).toEqual(["text"]);
		expect(fresh?.maxTokens).toBe(65536);
		expect(fresh?.supportsTools).toBe(false);
		expect(fresh?.compat?.reasoningDisableMode).toBe("lowest-effort");
		const toggle = models.find(model => model.id === "primalabs-ai/New-Toggle");
		expect(toggle?.thinking?.requiresEffort).toBe(false);
		const plain = models.find(model => model.id === "primalabs-ai/New-Plain");
		expect(plain?.reasoning).toBe(false);
		expect(plain?.thinking).toBeUndefined();
	});

	test("a seeded model takes its row's effort list and the output ceiling bounds a full-window budget", async () => {
		const models = await discover([
			row("primalabs-ai/Kimi-K3.1-Pro", { reasoning_effort_accepted: { [CHAT]: ["none", "low", "high", "max"] } }),
		]);
		const kimi = models.find(model => model.id === "primalabs-ai/Kimi-K3.1-Pro");
		expect(kimi?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(kimi?.thinking?.defaultLevel).toBe(Effort.Max);
		expect(kimi?.thinking?.requiresEffort).toBe(false);
		expect(kimi?.contextWindow).toBe(1048576);
		expect(kimi?.maxTokens).toBe(131072);
		expect(kimi?.compat?.reasoningDisableMode).toBe("none-effort");
	});

	test("a seeded row that narrows its list drops the unlisted tiers and the `none` off-switch", async () => {
		const models = await discover([
			row("primalabs-ai/Kimi-K3.1-Pro", { reasoning_effort_accepted: { [CHAT]: ["low"] } }),
		]);
		const kimi = models.find(model => model.id === "primalabs-ai/Kimi-K3.1-Pro");
		expect(kimi?.thinking?.efforts).toEqual([Effort.Low]);
		expect(kimi?.thinking?.defaultLevel).toBe(Effort.Low);
		expect(kimi?.thinking?.requiresEffort).toBe(true);
		expect(kimi?.compat?.reasoningDisableMode).toBe("lowest-effort");
	});

	test("a seeded row without an effort list keeps its reviewed ladder", async () => {
		const models = await discover([row("primalabs-ai/Kimi-K3.1-Pro", { reasoning_effort_accepted: undefined })]);
		const kimi = models.find(model => model.id === "primalabs-ai/Kimi-K3.1-Pro");
		expect(kimi?.thinking?.efforts).toEqual([Effort.Low, Effort.High, Effort.Max]);
		expect(kimi?.compat?.reasoningDisableMode).toBe("none-effort");
	});

	test("a roster discovered with one key is never served for another", async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-primalabs-"));
		const cacheDbPath = path.join(tempDir, "shared.db");
		const first = await resolveProviderModels(
			{
				...primalabsModelManagerOptions({ apiKey: "key-a", fetch: rosterFetch([row("primalabs-ai/Model-A")]) }),
				cacheDbPath,
			},
			"online",
		);
		expect(first.models.map(model => model.id)).toEqual(["primalabs-ai/Model-A"]);
		const calls: Call[] = [];
		const second = await resolveProviderModels(
			{
				...primalabsModelManagerOptions({
					apiKey: "key-b",
					fetch: rosterFetch([row("primalabs-ai/Model-B")], calls),
				}),
				cacheDbPath,
			},
			"online-if-uncached",
		);
		expect(calls).toHaveLength(1);
		expect(second.models.map(model => model.id)).toEqual(["primalabs-ai/Model-B"]);
	});
});

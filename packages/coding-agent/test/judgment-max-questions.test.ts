import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { NoulQuestion } from "@oh-my-pi/pi-ai";
import { ModelRegistry, type ProviderConfigInput } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { ChainJudge } from "@oh-my-pi/pi-coding-agent/judgment";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";
import { asGlobalFetch } from "./helpers/fetch-mock";

const BASE_URL = "https://judge.example.test";
const URL = `${BASE_URL}/v1/systemone`;
const QUESTION_IDS = ["q1", "q2", "q3", "q4", "q5"];
const QUESTIONS = Object.fromEntries(
	QUESTION_IDS.map(id => [id, { type: "noul", instructions: `Is ${id} true?` } satisfies NoulQuestion]),
);

const modelSpec = (id: string, maxQuestions?: number): NonNullable<ProviderConfigInput["models"]>[number] => ({
	id,
	name: id,
	api: "typesafe",
	kind: "judge",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
	...(maxQuestions === undefined ? {} : { maxQuestions }),
});

describe("ChainJudge honors a model's maxQuestions through a real ModelRegistry", () => {
	let tempDir: string;
	let modelsJsonPath: string;
	let authStorage: AuthStorage;
	let sizes: number[];

	beforeEach(async () => {
		tempDir = path.join(os.tmpdir(), `pi-test-judge-max-questions-${Snowflake.next()}`);
		fs.mkdirSync(tempDir, { recursive: true });
		modelsJsonPath = path.join(tempDir, "models.json");
		authStorage = await AuthStorage.create(":memory:");
		sizes = [];
		vi.spyOn(globalThis, "fetch").mockImplementation(
			asGlobalFetch(async (url, init) => {
				expect(String(url)).toBe(URL);
				const ids = Object.keys(JSON.parse(String(init?.body)).questions as Record<string, unknown>);
				sizes.push(ids.length);
				const answers = Object.fromEntries(ids.map(id => [id, { type: "noul", noul: 0.5 }]));
				return Response.json({ model: "judge", answers, usage: { input_tokens: 1, output_tokens: 1 } });
			}),
		);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		authStorage.close();
		if (fs.existsSync(tempDir)) removeSyncWithRetries(tempDir);
	});

	const judgeFor = (registry: ModelRegistry, ref: string) =>
		new ChainJudge({ settings: Settings.isolated({ modelRoles: { judge: ref } }), registry, purpose: "test" });
	const askFive = async (registry: ModelRegistry, ref: string) => {
		const result = await judgeFor(registry, ref).judge({ state: "five facts", questions: QUESTIONS });
		return Object.keys(result.answers).sort();
	};

	it("splits five questions under a registerProvider cap of 2 and merges every answer", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.registerProvider(
			"my-gateway",
			{ baseUrl: BASE_URL, apiKey: "RUNTIME_KEY", models: [modelSpec("capped-judge", 2)] },
			"ext://runtime",
		);
		expect(registry.find("my-gateway", "capped-judge")?.maxQuestions).toBe(2);
		expect(await askFive(registry, "my-gateway/capped-judge")).toEqual(QUESTION_IDS);
		expect(sizes.toSorted()).toEqual([1, 2, 2]);
	});

	it("applies a cap carried by modelOverrides in models.yml", async () => {
		fs.writeFileSync(
			modelsJsonPath,
			JSON.stringify({
				providers: {
					"my-gateway": {
						baseUrl: BASE_URL,
						apiKey: "K",
						models: [modelSpec("override-judge")],
						modelOverrides: { "override-judge": { maxQuestions: 2 } },
					},
				},
			}),
		);
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		expect(registry.find("my-gateway", "override-judge")?.maxQuestions).toBe(2);
		expect(await askFive(registry, "my-gateway/override-judge")).toEqual(QUESTION_IDS);
		expect(sizes.toSorted()).toEqual([1, 2, 2]);
	});

	it("sends one request when no cap is declared or catalogued", async () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		registry.registerProvider(
			"my-gateway",
			{ baseUrl: BASE_URL, apiKey: "RUNTIME_KEY", models: [modelSpec("vendor-internal-7")] },
			"ext://runtime",
		);
		expect(await askFive(registry, "my-gateway/vendor-internal-7")).toEqual(QUESTION_IDS);
		expect(sizes).toEqual([5]);
	});

	it("rejects an invalid cap at registration instead of disabling the catalog cap", () => {
		const registry = new ModelRegistry(authStorage, modelsJsonPath);
		for (const bad of [0, -1, 1.5]) {
			expect(() =>
				registry.registerProvider(
					"my-gateway",
					{ baseUrl: BASE_URL, apiKey: "RUNTIME_KEY", models: [modelSpec("openjev-4b", bad)] },
					"ext://runtime",
				),
			).toThrow(/invalid maxQuestions/);
		}
		expect(registry.find("my-gateway", "openjev-4b")).toBeUndefined();
	});
});

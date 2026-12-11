import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	concludeEndpointProbe,
	detectEndpointType,
	type EndpointObservation,
	type EndpointObservations,
	endpointProbePlan,
	endpointRootUrl,
	readEndpointTypeDetection,
	writeEndpointTypeDetection,
} from "@oh-my-pi/pi-catalog/compat/endpoint-detection";
import { TempDir } from "@oh-my-pi/pi-utils";
import { compileEndpointTypes } from "../scripts/compat-compiler/compile-providers";

const BASE = "http://127.0.0.1:8000/v1";
const plan = endpointProbePlan(BASE)!;

type Headers = Record<string, string>;

const json = (value: unknown, headers: Headers = {}, status = 200): EndpointObservation => ({
	status,
	headers: { "content-type": "application/json", ...headers },
	body: JSON.stringify(value),
});
const text = (body: string, headers: Headers = {}, status = 200): EndpointObservation => ({ status, headers, body });
const listing = (...data: object[]) => ({ object: "list", data });

interface Server {
	/** Headers the server sets on every response. */
	headers?: Headers;
	models?: EndpointObservation;
	root?: Record<string, EndpointObservation | undefined>;
}

/** Every planned root GET answers 404 (with the server's headers) unless the fixture overrides it. */
function serve({ headers = {}, models, root = {} }: Server): EndpointObservations {
	const responses: Record<string, EndpointObservation | undefined> = {};
	for (const { path } of plan.root) {
		responses[path] = path in root ? root[path] : text('{"detail":"Not Found"}', headers, 404);
	}
	return { models, root: responses };
}

const uvicorn = { server: "uvicorn" };
const vllmCard = {
	id: "Qwen/Qwen3-8B",
	object: "model",
	created: 1764720000,
	owned_by: "vllm",
	root: "Qwen/Qwen3-8B",
	parent: null,
	max_model_len: 40960,
	permission: [{ id: "modelperm-1", object: "model_permission", allow_sampling: true, organization: "*" }],
};

const cases: { name: string; server: Server; type: string | undefined }[] = [
	{
		name: "vLLM card owner",
		server: {
			headers: uvicorn,
			models: json(listing(vllmCard), uvicorn),
			root: { "/version": json({ version: "0.11.2" }) },
		},
		type: "vllm",
	},
	{
		name: "Sonar resolves to its vLLM alias",
		server: {
			headers: uvicorn,
			models: json(listing({ ...vllmCard, owned_by: "aphrodite" }), uvicorn),
			root: {
				"/version": json({ version: "0.10.0" }),
				"/.well-known/serviceinfo": json({ version: 0.1, software: { name: "Aphrodite Engine" } }),
			},
		},
		type: "vllm",
	},
	{
		name: "SGLang card owner",
		server: {
			headers: uvicorn,
			models: json(
				listing({
					id: "qwen",
					object: "model",
					created: 1,
					owned_by: "sglang",
					root: "qwen",
					parent: null,
					max_model_len: 32768,
				}),
			),
		},
		type: "sglang",
	},
	{
		name: "TensorRT-LLM four-field card",
		server: {
			headers: uvicorn,
			models: json(listing({ id: "llama", object: "model", created: 1, owned_by: "tensorrt_llm" })),
			root: { "/version": json({ version: "1.2.0" }) },
		},
		type: "tensorrt-llm",
	},
	{
		name: "Dynamo liveness body",
		server: {
			models: json(listing({ id: "qwen", object: "model", created: 1, owned_by: "nvidia" })),
			root: { "/live": json({ message: "Service is live", status: "live" }) },
		},
		type: "dynamo",
	},
	{
		name: "Dynamo card with context window",
		server: {
			models: json(listing({ id: "qwen", object: "model", created: 1, owned_by: "nvidia", context_window: 131072 })),
			root: { "/live": undefined },
		},
		type: "dynamo",
	},
	{
		name: "LMDeploy card owner",
		server: {
			headers: uvicorn,
			models: json(
				listing({
					id: "internlm",
					object: "model",
					created: 1,
					owned_by: "lmdeploy",
					root: "internlm",
					permission: [],
				}),
			),
		},
		type: "lmdeploy",
	},
	{
		name: "mlx-lm owner-less cards behind BaseHTTP",
		server: {
			headers: { server: "BaseHTTP/0.6 Python/3.12.4" },
			models: json(listing({ id: "mlx-community/Qwen3-4B-4bit", object: "model", created: 1 }), {
				server: "BaseHTTP/0.6 Python/3.12.4",
			}),
		},
		type: "mlx-lm",
	},
	{
		name: "mistral.rs local owner with system info",
		server: {
			models: json(listing({ id: "default", object: "model", created: 1, owned_by: "local" })),
			root: { "/v1/system/info": json({ version: "0.6.0", devices: [] }) },
		},
		type: "mistral.rs",
	},
	{
		name: "TabbyAPI service info without credentials",
		server: {
			headers: uvicorn,
			models: json({ detail: "Invalid API key" }, uvicorn, 401),
			root: {
				"/.well-known/serviceinfo": json({
					version: 0.1,
					software: { name: "TabbyAPI" },
					api: { openai: { relative_url: "/v1" } },
				}),
			},
		},
		type: "tabbyapi",
	},
	{
		name: "KoboldCpp server header despite its Ollama and llama.cpp impersonations",
		server: {
			headers: { server: "KoboldCppServer Python/3.11.9" },
			models: json(
				listing({
					id: "koboldcpp/Qwen3-8B",
					object: "model",
					created: 1,
					owned_by: "koboldcpp",
					status: { value: "loaded" },
					permission: [],
					root: "koboldcpp",
				}),
				{ server: "KoboldCppServer Python/3.11.9" },
			),
			root: { "/": text("<!DOCTYPE html><html>KoboldAI Lite</html>", { server: "KoboldCppServer Python/3.11.9" }) },
		},
		type: "koboldcpp",
	},
	{
		name: "KoboldCpp card owner behind a header-rewriting proxy",
		server: {
			headers: { server: "nginx" },
			models: json(listing({ id: "m", object: "model", created: 1, owned_by: "koboldcpp", root: "koboldcpp" })),
			root: { "/": text("<!DOCTYPE html>", { server: "nginx" }) },
		},
		type: "koboldcpp",
	},
	{
		name: "LocalAI id-and-object cards with version",
		server: {
			models: json(listing({ id: "gemma-3", object: "model" }, { id: "whisper", object: "model" })),
			root: { "/version": json({ version: "4.12.1 (a1b2c3d4)" }) },
		},
		type: "localai",
	},
	{
		name: "Xinference cluster auth probe",
		server: {
			headers: uvicorn,
			models: json({ detail: "Unauthorized" }, uvicorn, 401),
			root: { "/v1/cluster/auth": json({ auth: true }) },
		},
		type: "xinference",
	},
	{
		name: "Xinference card owner",
		server: {
			models: json(listing({ id: "qwen3", object: "model", created: 0, owned_by: "xinference", model_type: "LLM" })),
			root: { "/v1/cluster/auth": text("Not Found", {}, 404) },
		},
		type: "xinference",
	},
	{
		name: "llama.cpp server header",
		server: {
			headers: { server: "llama.cpp" },
			models: json(
				{
					models: [{ name: "qwen", model: "qwen" }],
					object: "list",
					data: [{ id: "qwen", object: "model", created: 1, owned_by: "llamacpp", meta: { n_ctx_train: 40960 } }],
				},
				{ server: "llama.cpp" },
			),
		},
		type: "llama.cpp",
	},
	{
		name: "llama.cpp card owner behind a proxy",
		server: { models: json(listing({ id: "qwen", object: "model", created: 1, owned_by: "llamacpp", aliases: [] })) },
		type: "llama.cpp",
	},
	{
		name: "LM Studio created-less cards",
		server: {
			models: json(listing({ id: "google/gemma-4-12b-qat", object: "model", owned_by: "organization_owner" })),
		},
		type: "lm-studio",
	},
	{
		name: "Ollama root banner",
		server: {
			models: json(listing({ id: "llama3.2:latest", object: "model", created: 1, owned_by: "library" })),
			root: { "/": text("Ollama is running", { "content-type": "text/plain; charset=utf-8" }) },
		},
		type: "ollama",
	},
	{
		name: "LiteLLM headers over upstream-owned cards",
		server: {
			headers: { "x-litellm-version": "1.80.0" },
			models: json(listing({ id: "qwen", object: "model", created: 1, owned_by: "vllm" }), {
				"x-litellm-version": "1.80.0",
			}),
		},
		type: "litellm",
	},
	{
		name: "OpenRouter-schema listing",
		server: {
			models: json({
				data: [
					{
						id: "openai/gpt-5.5",
						canonical_slug: "openai/gpt-5.5",
						name: "GPT-5.5",
						created: 1,
						context_length: 400000,
						pricing: { prompt: "0.000001", completion: "0.00001" },
						architecture: { input_modalities: ["text"], output_modalities: ["text"], tokenizer: "GPT" },
						top_provider: { context_length: 400000, max_completion_tokens: 128000, is_moderated: true },
					},
				],
				total_count: 1,
			}),
		},
		type: "openrouter",
	},
	{
		name: "Dynamo liveness outranks a fronted engine's card",
		server: {
			models: json(listing(vllmCard)),
			root: { "/live": json({ message: "Service is live", status: "live" }) },
		},
		type: "dynamo",
	},
	{
		name: "two server identities are ambiguous",
		server: {
			headers: { server: "llama.cpp" },
			models: json(listing({ id: "m", object: "model", created: 1, owned_by: "llamacpp" }), { server: "llama.cpp" }),
			root: { "/": text("Ollama is running", { server: "llama.cpp" }) },
		},
		type: undefined,
	},
	{
		name: "a listing mixing card owners fingerprints nothing",
		server: { models: json(listing(vllmCard, { ...vllmCard, id: "other", owned_by: "sglang" })) },
		type: undefined,
	},
	{
		name: "mistral.rs owner alone is too generic",
		server: { models: json(listing({ id: "default", object: "model", created: 1, owned_by: "local" })) },
		type: undefined,
	},
	{
		name: "mlx-lm card shape without its header",
		server: {
			headers: { server: "uvicorn" },
			models: json(listing({ id: "m", object: "model", created: 1 }), uvicorn),
		},
		type: undefined,
	},
	{
		name: "LocalAI card shape without its version route",
		server: { models: json(listing({ id: "m", object: "model" })) },
		type: undefined,
	},
	{
		name: "an empty listing fingerprints nothing",
		server: { models: json(listing()), root: { "/version": json({ version: "1.0.0" }) } },
		type: undefined,
	},
];

describe("detectEndpointType", () => {
	it.each(cases)("$name", ({ server, type }) => {
		expect(detectEndpointType(serve(server))?.type).toBe(type);
	});

	it("names the matching rule as evidence", () => {
		const observations = serve({ root: { "/live": json({ message: "Service is live", status: "live" }) } });
		expect(detectEndpointType(observations)).toEqual({
			type: "dynamo",
			evidence: 'get="/live" json-key="message" json-equals="Service is live"',
		});
	});
});

describe("endpoint probe plan", () => {
	it("derives the server root from the base URL", () => {
		expect(endpointRootUrl("http://127.0.0.1:8000/v1/")).toBe("http://127.0.0.1:8000");
		expect(endpointRootUrl("https://openrouter.ai/api/v1?x=1#frag")).toBe("https://openrouter.ai/api");
		expect(endpointRootUrl("http://host/proxy/vllm")).toBe("http://host/proxy/vllm");
		expect(endpointRootUrl("not a url")).toBeUndefined();
	});

	it("lists the models GET and each rule route under the root", () => {
		const probes = endpointProbePlan("http://host:1234/v1/")!;
		expect(probes.models).toBe("http://host:1234/v1/models");
		expect(probes.root).toContainEqual({ path: "/", url: "http://host:1234/" });
		expect(probes.root).toContainEqual({ path: "/live", url: "http://host:1234/live" });
		expect(probes.root).toContainEqual({ path: "/v1/system/info", url: "http://host:1234/v1/system/info" });
	});

	it("concludes undetected rounds only when every GET got a response", () => {
		const complete = serve({ models: json(listing()) });
		expect(concludeEndpointProbe(plan, complete, 5)).toEqual({ checkedAt: 5 });
		expect(concludeEndpointProbe(plan, { ...complete, models: undefined }, 5)).toBeUndefined();
		expect(
			concludeEndpointProbe(plan, serve({ models: json(listing()), root: { "/live": undefined } }), 5),
		).toBeUndefined();
		const detected = serve({ models: json(listing(vllmCard)), root: { "/live": undefined } });
		expect(concludeEndpointProbe(plan, detected, 5)).toEqual({
			checkedAt: 5,
			type: "vllm",
			evidence: 'owned-by="vllm"',
		});
	});
});

describe("persisted endpoint-type detection", () => {
	let temp: TempDir;
	let dbPath: string;
	beforeEach(async () => {
		temp = await TempDir.create("@pi-endpoint-detection-");
		dbPath = temp.join("models.db");
	});
	afterEach(async () => {
		await temp.remove();
	});

	const HOUR_MS = 60 * 60 * 1000;

	it("round-trips per provider endpoint without credentials or query in the key", () => {
		const detection = { checkedAt: Date.now(), type: "vllm", evidence: 'owned-by="vllm"' };
		writeEndpointTypeDetection("local-vllm", "http://user:secret@gpu-box:8000/v1/?token=x", detection, dbPath);
		expect(readEndpointTypeDetection("local-vllm", "http://gpu-box:8000/v1", dbPath)).toEqual(detection);
		expect(readEndpointTypeDetection("other", "http://gpu-box:8000/v1", dbPath)).toBeUndefined();
		expect(readEndpointTypeDetection("local-vllm", "http://gpu-box:9000/v1", dbPath)).toBeUndefined();
	});

	it("expires detected types after a week and undetected rounds after a day", () => {
		const now = Date.now();
		const read = (checkedAt: number, type?: string) => {
			writeEndpointTypeDetection("p", BASE, type === undefined ? { checkedAt } : { checkedAt, type }, dbPath);
			return readEndpointTypeDetection("p", BASE, dbPath);
		};
		expect(read(now - 6 * 24 * HOUR_MS, "ollama")?.type).toBe("ollama");
		expect(read(now - 8 * 24 * HOUR_MS, "ollama")).toBeUndefined();
		expect(read(now - HOUR_MS)).toEqual({ checkedAt: now - HOUR_MS });
		expect(read(now - 25 * HOUR_MS)).toBeUndefined();
	});
});

describe("detect rule compilation", () => {
	const compile = (body: string, root = "") =>
		compileEndpointTypes([
			{ file: "providers/test.kdl", text: `provider "test" {\n${root}\tendpoint-type "engine" {\n${body}\n\t}\n}` },
		]);

	it("compiles a rule's properties", () => {
		expect(compile('\t\tdetect entry-has="b a" get="/info" json-key="x.y"').endpointTypeDetection).toEqual({
			test: [{ entryHas: ["a", "b"], get: "/info", jsonKey: "x.y" }],
		});
	});

	it.each([
		["an unknown property", 'detect owned_by="vllm"'],
		["an empty value", 'detect owned-by=""'],
		["no signal", "detect"],
		["a positional argument", 'detect "vllm"'],
		["a body check without get", 'detect json-key="version"'],
		["json-equals without json-key", 'detect get="/v" json-equals="x"'],
		["a relative get path", 'detect get="live"'],
		["a non-string value", "detect owned-by=1"],
	])("rejects %s", (_label, detect) => {
		expect(() => compile(`\t\t${detect}`)).toThrow(/test\.kdl:\d+/);
	});

	it("rejects a detect outside endpoint-type", () => {
		expect(() => compile("", '\tdetect owned-by="vllm"\n')).toThrow("detect must sit under endpoint-type");
	});

	it("rejects one rule detecting two types", () => {
		const provider = (id: string) =>
			`provider "${id}" {\n\tendpoint-type "engine" {\n\t\tdetect owned-by="x"\n\t}\n}`;
		expect(() =>
			compileEndpointTypes([
				{ file: "providers/a.kdl", text: provider("a") },
				{ file: "providers/b.kdl", text: provider("b") },
			]),
		).toThrow("detect rule already detects `a`");
	});
});

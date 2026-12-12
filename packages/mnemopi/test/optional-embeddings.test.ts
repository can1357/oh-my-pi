import { environment, LOCAL_EMBEDDING_ENV, owned } from "./helpers/Umnemopi1";
import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import {
	available,
	embed,
	embedQuery,
	getEmbeddingApiCallCountForTests,
	type LocalEmbeddingModel,
	type LocalModelInitializer,
	resetEmbeddingProviderForTests,
	setEmbeddingProviderForTests,
	setLocalModelInitializerForTests,
	type StandardEmbeddingModel,
} from "@oh-my-pi/pi-mnemopi/core/embeddings";
import { Mnemopi } from "@oh-my-pi/pi-mnemopi/core/memory";
import { withMnemopiRuntimeOptions } from "@oh-my-pi/pi-mnemopi/core/runtime-options";
import { getFastembedCacheDir } from "@oh-my-pi/pi-utils";
import packageJson from "../package.json" with { type: "json" };

beforeEach(resetEmbeddingProviderForTests);
afterEach(resetEmbeddingProviderForTests);

/** Wrap a synchronous matrix function as the `AsyncIterable<number[][]>` a provider now returns. */
function streamRows(
	rows: (texts: readonly string[]) => number[][],
): (texts: readonly string[]) => AsyncGenerator<number[][]> {
	return async function* (texts) {
		yield rows(texts);
	};
}

// Fastembed model ids `fastembedModelName` resolves the test model names to. Typed as
// `StandardEmbeddingModel` here (same inlined-string cast `fastembedModelName` uses)
// instead of value-importing fastembed's `EmbeddingModel` enum, whose module eagerly
// loads the onnxruntime-node native addon.
const FAST_BGE_SMALL_EN_V15 = "fast-bge-small-en-v1.5" as StandardEmbeddingModel;
const FAST_MULTILINGUAL_E5_LARGE = "fast-multilingual-e5-large" as StandardEmbeddingModel;
const embedMultilingual = (text: string) =>
	withMnemopiRuntimeOptions({ embeddings: { model: "intfloat/multilingual-e5-large" } }, () => embed([text]));

/**
 * Local-model initializer that records each requested model in `inits` and returns an
 * encoder whose rows identify it: `[1, 0]` for the small English model, `[0, 1, len]`
 * for any other model. `shouldFail` runs after the init is recorded, so it can fail a
 * specific attempt (e.g. the first load of one model) while later retries succeed.
 */
function modelTaggedInitializer(
	inits: StandardEmbeddingModel[],
	shouldFail?: (model: StandardEmbeddingModel) => boolean,
): LocalModelInitializer {
	return async options => {
		inits.push(options.model);
		if (shouldFail?.(options.model)) {
			throw new Error(`${options.model} init failure`);
		}
		return {
			embed: streamRows(texts =>
				texts.map(text => (options.model === FAST_BGE_SMALL_EN_V15 ? [1, 0] : [0, 1, text.length])),
			),
		};
	};
}

describe("optional embeddings", () => {
	it("falls back cleanly when embeddings are disabled", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: "1" });
		setEmbeddingProviderForTests({ embed: streamRows(() => [[1, 2, 3]]), available: () => true });

		expect(await available()).toBe(false);
		expect(await embedQuery("hello")).toBeNull();
		expect(await embed(["hello"])).toBeNull();
	});

	it("uses a fake provider and caches single-query embeddings", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: undefined });
		let calls = 0;
		setEmbeddingProviderForTests({
			embed: streamRows(texts => {
				calls += 1;
				return texts.map(text => [text.length, text.charCodeAt(0) || 0]);
			}),
			available: () => true,
		});

		expect(await available()).toBe(true);
		expect(await embedQuery("cache me")).toEqual(new Float32Array([8, 99]));
		expect(await embedQuery("cache me")).toEqual(new Float32Array([8, 99]));
		expect(calls).toBe(1);
	});

	it("returns null instead of throwing when the provider fails", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: undefined });
		setEmbeddingProviderForTests({
			embed() {
				throw new Error("provider unavailable");
			},
		});

		expect(await embed(["hello"])).toBeNull();
		expect(await embedQuery("hello")).toBeNull();
	});

	it("calls an OpenAI-compatible custom embeddings endpoint without requiring an API key", async () => {
		let requests = 0;
		const server = Bun.serve({
			port: 0,
			fetch: async request => {
				requests += 1;
				expect(request.headers.get("content-type")).toBe("application/json");
				expect(request.headers.get("user-agent")).toBe(`omp/${packageJson.version}`);
				expect(request.headers.get("http-referer")).toBe("https://omp.sh/");
				expect(request.headers.get("x-openrouter-title")).toBe("omp");
				expect(request.headers.get("x-openrouter-categories")).toBe("cli-agent");
				expect(request.headers.get("x-title")).toBeNull();
				expect(request.headers.get("authorization")).toBeNull();
				expect(new URL(request.url).pathname).toBe("/embeddings");
				const payload = (await request.json()) as { model: string; input: string[] };
				expect(payload.model).toBe("openai/text-embedding-3-small");
				return Response.json({
					data: payload.input.map((text, index) => ({ embedding: [text.length, index + 1] })),
				});
			},
		});

		try {
			using _settings = environment({
				MNEMOPI_NO_EMBEDDINGS: undefined,
				MNEMOPI_EMBEDDING_MODEL: "openai/text-embedding-3-small",
				MNEMOPI_EMBEDDING_API_URL: server.url.toString().replace(/\/+$/, ""),
				MNEMOPI_EMBEDDING_API_KEY: undefined,
				OPENROUTER_API_KEY: undefined,
				OPENAI_API_KEY: undefined,
			});
			expect(await available()).toBe(true);
			expect(await embed(["hi", "world"])).toEqual([new Float32Array([2, 1]), new Float32Array([5, 2])]);
			expect(getEmbeddingApiCallCountForTests()).toBe(1);
			expect(requests).toBe(1);
		} finally {
			server.stop(true);
		}
	});
	it("flattens async batches into one matrix", async () => {
		using _settings = environment({ MNEMOPI_NO_EMBEDDINGS: undefined });
		setEmbeddingProviderForTests({
			// fastembed-shaped: an async generator yielding batches of rows.
			embed: async function* (texts) {
				for (let i = 0; i < texts.length; i += 2) {
					yield texts.slice(i, i + 2).map(text => [text.length, text.charCodeAt(0) || 0]);
				}
			},
			available: () => true,
		});
		expect(await embed(["hi", "world", "test"])).toEqual([
			new Float32Array([2, 104]),
			new Float32Array([5, 119]),
			new Float32Array([4, 116]),
		]);
	});

	it("lets constructor-scoped noEmbeddings override enabled providers", async () => {
		setEmbeddingProviderForTests({
			embed: streamRows(texts => texts.map(() => [1, 2, 3])),
			available: () => true,
		});
		using memory = owned(new Mnemopi({ noEmbeddings: true }));

		const result = await withMnemopiRuntimeOptions(memory.runtimeOptions, () => embed(["hello"]));
		expect(result).toBeNull();
	});

	it("finishes large local embedding batches without exceeding a worker request cap", async () => {
		using _settings = environment({
			...LOCAL_EMBEDDING_ENV,
			MNEMOPI_EMBEDDING_MODEL: "intfloat/multilingual-e5-large",
			MNEMOPI_EMBEDDING_BATCH_SIZE: undefined,
		});
		const sizes: number[] = [];
		setLocalModelInitializerForTests(async () => ({
			async *embed(texts) {
				sizes.push(texts.length);
				if (texts.length > 8) throw new Error("mnemopi embed worker request timed out");
				yield texts.map(text => [Number(text), 1]);
			},
		}));
		const texts = Array.from({ length: 128 }, (_, i) => String(i));
		const matrix = await embed(texts);
		expect(matrix?.map(row => row?.[0])).toEqual(texts.map(Number));
		expect(sizes).toEqual(Array(16).fill(8));

		sizes.length = 0;
		const override = await withMnemopiRuntimeOptions(
			{ embeddings: { model: "intfloat/multilingual-e5-large", batchSize: 3 } },
			() => embed(texts.slice(0, 8)),
		);
		expect(override?.map(row => row?.[0])).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
		expect(sizes).toEqual([3, 3, 2]);
	});

	it("retries local model initialization after a transient failure", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		let initCalls = 0;
		const observedCacheDirs: Array<string | undefined> = [];
		setLocalModelInitializerForTests(async options => {
			initCalls += 1;
			observedCacheDirs.push(options.cacheDir);
			if (initCalls === 1) throw new Error("transient init failure");
			return {
				embed: streamRows(texts => texts.map(text => [text.length, text.charCodeAt(0) || 0])),
			};
		});

		expect(await embed(["first"])).toBeNull();
		expect(await embed(["second"])).toEqual([new Float32Array([6, 115])]);
		expect(initCalls).toBe(2);
		expect(observedCacheDirs).toEqual([getFastembedCacheDir(), getFastembedCacheDir()]);
		expect(observedCacheDirs.some(cacheDir => cacheDir?.includes(".hermes") ?? false)).toBe(false);
	});

	it("returns null to every caller sharing a failed local model initialization, then retries", async () => {
		await withEnv(LOCAL_EMBEDDING_ENV, async () => {
			let initCalls = 0;
			const initStarted = Promise.withResolvers<void>();
			const unavailable = Promise.withResolvers<LocalEmbeddingModel>();
			setLocalModelInitializerForTests(() => {
				initCalls += 1;
				if (initCalls > 1) {
					return Promise.resolve({
						embed: streamRows(texts => texts.map(text => [text.length, text.charCodeAt(0) || 0])),
					});
				}
				initStarted.resolve();
				return unavailable.promise;
			});

			// The waiter must join the first caller's in-flight init, so it is started after that init begins.
			const first = embed(["first"]);
			await initStarted.promise;
			const waiter = embed(["waiter"]);
			unavailable.reject(new Error("mnemopi embedding server unavailable"));

			expect(await Promise.all([first, waiter])).toEqual([null, null]);
			expect(await embed(["second"])).toEqual([new Float32Array([6, 115])]);
			expect(initCalls).toBe(2);
		});
	});

	it("loads a separate local encoder per configured model", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const inits: StandardEmbeddingModel[] = [];
		setLocalModelInitializerForTests(modelTaggedInitializer(inits));

		// Same query text, two runtime scopes with different local models: each
		// scope must embed through its own encoder, not the first-loaded one.
		expect(await embed(["shared text"])).toEqual([new Float32Array([1, 0])]);
		expect(await embedMultilingual("shared text")).toEqual([new Float32Array([0, 1, 11])]);
		// Switching back reuses the first encoder instead of re-initializing it.
		expect(await embed(["again"])).toEqual([new Float32Array([1, 0])]);
		expect([...inits].sort()).toEqual([FAST_BGE_SMALL_EN_V15, FAST_MULTILINGUAL_E5_LARGE]);
	});

	it("evicts only the failed model's local encoder entry", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const inits: StandardEmbeddingModel[] = [];
		setLocalModelInitializerForTests(
			modelTaggedInitializer(inits, model => model === FAST_MULTILINGUAL_E5_LARGE && inits.length === 2),
		);

		expect(await embed(["alpha"])).toEqual([new Float32Array([1, 0])]);
		// The failed multilingual init must not poison or reuse the healthy
		// English encoder: embed returns null, and the next scoped call retries.
		expect(await embedMultilingual("beta")).toBeNull();
		expect(await embedMultilingual("beta")).toEqual([new Float32Array([0, 1, 4])]);
		expect(await embed(["gamma"])).toEqual([new Float32Array([1, 0])]);
		expect([...inits].sort()).toEqual([
			FAST_BGE_SMALL_EN_V15,
			FAST_MULTILINGUAL_E5_LARGE,
			FAST_MULTILINGUAL_E5_LARGE,
		]);
	});

	it("shares one initialization between concurrent calls for the same model", async () => {
		using _settings = environment(LOCAL_EMBEDDING_ENV);
		const inits: StandardEmbeddingModel[] = [];
		setLocalModelInitializerForTests(modelTaggedInitializer(inits));

		const [first, second] = await Promise.all([embedMultilingual("three"), embedMultilingual("four")]);
		expect(first).toEqual([new Float32Array([0, 1, 5])]);
		expect(second).toEqual([new Float32Array([0, 1, 4])]);
		expect(inits).toEqual([FAST_MULTILINGUAL_E5_LARGE]);
	});

	it("scopes cached query vectors to the provider", async () => {
		const text = "shared query text";
		for (const vector of [
			[1, 0],
			[0, 1],
		]) {
			using db = new Database(":memory:");
			using memory = owned(
				new Mnemopi({ db, embeddings: { provider: streamRows(texts => texts.map(() => vector)) } }),
			);
			const id = memory.remember(text, { source: "test" });
			await memory.flushExtractions();
			const [found] = await memory.recall(text, 1);
			expect(found).toMatchObject({ id, dense_score: 1 });
		}
	});
});

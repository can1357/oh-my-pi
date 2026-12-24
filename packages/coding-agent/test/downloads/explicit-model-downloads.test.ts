/**
 * Local models are fetched only on an explicit request: using a feature whose
 * model is not on disk sends nothing to the network, starts no worker, falls
 * back, and names the download command once per process.
 */
import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getTinyModelsCacheDir, removeWithRetries, setAgentDir } from "@oh-my-pi/pi-utils";
import * as daemonClientModule from "../../src/daemon/client";
import { allowModelDownloads } from "../../src/downloads/consent";
import {
	LocalModelMissingError,
	onMissingLocalModel,
	resetMissingLocalModelsForTests,
} from "../../src/downloads/missing-model";
import { MnemopiEmbedClient } from "../../src/mnemopi/embed-client";
import { closeTextPrediction, requestTextPrediction } from "../../src/predict/client";
import { ensureSmolLmWeights, getSmolLmModelDir, reportSmolLmMissing } from "../../src/predict/smollm-weights";
import { type ConfigurableTransformers, configureTransformers } from "../../src/subprocess/worker-runtime";
import { getTinyLocalModelSpec } from "../../src/tiny/models";
import { TinyTitleClient } from "../../src/tiny/title-client";
import { ensureTtsCheckpoint } from "../../src/tts/checkpoint";
import { TTS_LOCAL_MODELS } from "../../src/tts/models";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const TINY = "lfm2.5-230m";

let state: SettingsTestState | undefined;
let dir = "";
let hints: string[] = [];
let unsubscribe = () => {};
let requests: string[] = [];
let workerStarts = 0;

beforeEach(async () => {
	state = beginSettingsTest();
	dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-explicit-models-"));
	setAgentDir(dir);
	resetMissingLocalModelsForTests();
	hints = [];
	unsubscribe = onMissingLocalModel(message => hints.push(message));
	requests = [];
	const refuse = async (input: string | URL | Request): Promise<Response> => {
		requests.push(input instanceof Request ? input.url : String(input));
		return new Response("", { status: 404 });
	};
	spyOn(globalThis, "fetch").mockImplementation(Object.assign(refuse, { preconnect: () => {} }));
	workerStarts = 0;
	spyOn(daemonClientModule, "daemonClient").mockImplementation(() => {
		workerStarts++;
		return Promise.reject(new Error("no daemon in this test"));
	});
});

afterEach(async () => {
	unsubscribe();
	vi.restoreAllMocks();
	restoreSettingsTestState(state);
	await removeWithRetries(dir);
});

describe("a local model that is not on disk", () => {
	it.each([
		{
			kind: "tiny model",
			command: `omp tiny-models download ${TINY}`,
			use: async () => new TinyTitleClient().generate(TINY, "Fix the login page"),
		},
		{
			kind: "embedding model",
			command: "omp tiny-models download bge-base-en-v1.5",
			use: async () => new MnemopiEmbedClient().initialize("fast-bge-base-en-v1.5", undefined),
		},
		{
			kind: "word completion model",
			command: "omp tiny-models download smollm",
			use: async () => {
				await reportSmolLmMissing();
				return null;
			},
		},
	])("leaves the $kind alone and names its command once", async ({ command, use }) => {
		expect(await use()).toBeNull();
		expect(await use()).toBeNull();
		expect(requests).toEqual([]);
		expect(workerStarts).toBe(0);
		expect(hints).toEqual([expect.stringContaining(`\`${command}\``)]);
	});

	it("refuses to load a speech model until its download is requested", async () => {
		await expect(ensureTtsCheckpoint(TTS_LOCAL_MODELS[0])).rejects.toBeInstanceOf(LocalModelMissingError);
		expect(requests).toEqual([]);
		await expect(allowModelDownloads(() => ensureTtsCheckpoint(TTS_LOCAL_MODELS[0]))).rejects.toThrow();
		expect(requests.length).toBeGreaterThan(0);
	});

	it("reaches the network for an explicit download, partial files included", async () => {
		await Bun.write(path.join(getSmolLmModelDir(), "tokenizer.json"), "partial");
		await reportSmolLmMissing();
		expect(hints).toHaveLength(1);
		expect(requests).toEqual([]);
		await expect(ensureSmolLmWeights()).rejects.toThrow();
		expect(requests.length).toBeGreaterThan(0);
	});
});

it("keeps word completion alive when the model cache cannot be read", async () => {
	// A directory where the ready marker belongs: reading it fails with something other than ENOENT.
	await fs.mkdir(path.join(getSmolLmModelDir(), ".omp-ready"), { recursive: true });
	const unhandled = vi.fn();
	process.on("unhandledRejection", unhandled);
	try {
		await requestTextPrediction("smollm", "", "hel").catch(() => undefined);
		const { promise, resolve } = Promise.withResolvers<void>();
		setImmediate(resolve);
		await promise;
		expect(unhandled).not.toHaveBeenCalled();
	} finally {
		process.off("unhandledRejection", unhandled);
		closeTextPrediction();
	}
});

it("counts a tiny model as downloaded only with all of its files", async () => {
	const spec = getTinyLocalModelSpec(TINY)!;
	const repo = path.join(getTinyModelsCacheDir(), spec.repo);
	const client = new TinyTitleClient();
	const weights = "onnx/model_q4.onnx_data";
	const files = {
		"config.json": JSON.stringify({ "transformers.js_config": { use_external_data_format: true } }),
		"tokenizer.json": "{}",
		"tokenizer_config.json": "{}",
		"onnx/model_q4.onnx": "x",
		[`${weights}.part`]: "x",
	};
	for (const [file, content] of Object.entries(files)) await Bun.write(path.join(repo, file), content);
	expect(await client.isDownloaded(TINY)).toBe(false);
	await fs.rename(path.join(repo, `${weights}.part`), path.join(repo, weights));
	expect(await client.isDownloaded(TINY)).toBe(true);
});

it("lets transformers.js read only the cache unless a download was requested", async () => {
	// Transformers.js rejects every load, cached ones too, with both sources off.
	const { env } = configureTransformers<ConfigurableTransformers>({
		env: {},
		LogLevel: { ERROR: 0 },
	});
	const sources = () => ({ local: env.allowLocalModels, remote: env.allowRemoteModels });
	expect(sources()).toEqual({ local: true, remote: false });
	expect(env.localModelPath).toBe(env.cacheDir);
	const download = allowModelDownloads(async () => {
		await Promise.resolve();
		return sources();
	});
	expect(sources()).toEqual({ local: true, remote: false });
	expect(await download).toEqual({ local: false, remote: true });
});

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
import type { InferParams } from "../../src/daemon/modules/infer";
import type { DaemonClient, DaemonTunnel, OpenResult, UnitRef } from "../../src/daemon/protocol";
import { allowModelDownloads } from "../../src/downloads/consent";
import {
	LocalModelMissingError,
	onMissingLocalModel,
	resetMissingLocalModelsForTests,
} from "../../src/downloads/missing-model";
import { installPinnedHubFiles, pinnedHubFilesReady } from "../../src/downloads/pinned-hub-files";
import * as venv from "../../src/eval/py/venv";
import { MnemopiEmbedClient } from "../../src/mnemopi/embed-client";
import { closeTextPrediction, requestTextPrediction } from "../../src/predict/client";
import { ensureSmolLmWeights, getSmolLmModelDir, reportSmolLmMissing } from "../../src/predict/smollm-weights";
import { type ConfigurableTransformers, configureTransformers } from "../../src/subprocess/worker-runtime";
import * as device from "../../src/tiny/device";
import { ensureTinyMlxRuntime } from "../../src/tiny/mlx-runtime";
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

it("notices when an installed file has gone, and a download fetches only that one", async () => {
	const root = path.join(dir, "pinned");
	const file = (target: string) => ({
		repo: "test/model",
		revision: "main",
		source: target,
		target,
		size: 2,
		sha256: new Bun.CryptoHasher("sha256").update("{}").digest("hex"),
	});
	const files = [file("config.json"), file("weights.bin")];
	const serve = async (input: string | URL | Request): Promise<Response> => {
		requests.push(path.basename(input instanceof Request ? input.url : String(input)));
		return new Response("{}");
	};
	spyOn(globalThis, "fetch").mockImplementation(Object.assign(serve, { preconnect: () => {} }));
	await allowModelDownloads(() => installPinnedHubFiles(root, files));
	expect(await pinnedHubFilesReady(root, files)).toBe(true);
	await fs.rm(path.join(root, "weights.bin"));
	expect(await pinnedHubFilesReady(root, files)).toBe(false);
	requests = [];
	await allowModelDownloads(() => installPinnedHubFiles(root, files));
	expect(requests).toEqual(["weights.bin"]);
	expect(await pinnedHubFilesReady(root, files)).toBe(true);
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
		"generation_config.json": "{}",
		"tokenizer.json": "{}",
		"tokenizer_config.json": "{}",
		"onnx/model_q4.onnx": "x",
		[`${weights}.part`]: "x",
	};
	for (const [file, content] of Object.entries(files)) await Bun.write(path.join(repo, file), content);
	expect(await client.isDownloaded(TINY)).toBe(false);
	await fs.rename(path.join(repo, `${weights}.part`), path.join(repo, weights));
	expect(await client.isDownloaded(TINY)).toBe(true);
	// transformers.js loads without this one, but then generation misses the model's stop tokens.
	await fs.rm(path.join(repo, "generation_config.json"));
	expect(await client.isDownloaded(TINY)).toBe(false);
});

it("runs the ONNX files a download fell back to when the MLX runtime could not be installed", async () => {
	process.env.PI_TINY_DEVICE = "mlx";
	spyOn(device, "tinyMlxSupported").mockReturnValue(true);
	const bootstrap = spyOn(venv, "ensureManagedVenv").mockRejectedValue(new Error("mlx-lm needs `uv` or Python"));
	const repo = path.join(getTinyModelsCacheDir(), getTinyLocalModelSpec(TINY)!.repo);
	for (const file of [
		"config.json",
		"generation_config.json",
		"tokenizer.json",
		"tokenizer_config.json",
		"onnx/model_q4.onnx",
	]) {
		await Bun.write(path.join(repo, file), "{}");
	}
	const client = new TinyTitleClient();
	// ONNX files from an earlier CPU setup do not stand in for the MLX ones.
	expect(await client.isDownloaded(TINY)).toBe(false);

	// What the download command's own process leaves behind besides the files.
	await expect(ensureTinyMlxRuntime()).rejects.toThrow("mlx-lm needs");
	bootstrap.mockClear();
	expect(await client.isDownloaded(TINY)).toBe(true);

	const workers: string[] = [];
	let reply: (chunk: Uint8Array) => void = () => {};
	const tunnel: Partial<DaemonTunnel> = {
		start: onData => {
			reply = onData;
		},
		send: data => {
			const { id, type } = JSON.parse(String(data)) as { id: string; type: string };
			const answer =
				type === "load" ? { type: "loaded" } : { type: "text", text: "<title>Fix the login page</title>" };
			reply(new TextEncoder().encode(`${JSON.stringify({ ...answer, id })}\n`));
			return true;
		},
		unref: () => {},
		close: () => {},
	};
	const daemon: Partial<DaemonClient> = {
		open: async request => {
			workers.push((request.params as InferParams).label);
			return { unit: { id: "unit" }, lease: "lease" } as OpenResult;
		},
		attach: async () => tunnel as DaemonTunnel,
		release: async () => {},
		onReconnect: () => () => {},
	};
	spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon as DaemonClient);
	expect(await client.generate(TINY, "Fix the login page")).toBe("Fix the login page");
	expect(workers).toEqual([`tiny onnx ${TINY}`]);
	expect(bootstrap).not.toHaveBeenCalled();
	expect(hints).toEqual([]);
	await client.terminate();

	// Another download tries MLX again; once its runtime installs, the model needs its MLX files.
	bootstrap.mockResolvedValue("python");
	expect(await client.downloadModel(TINY)).toEqual({ ok: true });
	expect(workers.at(-1)).toBe(`tiny mlx ${TINY}`);
	expect(await client.isDownloaded(TINY)).toBe(false);
	await client.terminate();
});

it("downloads a tiny model into the profile that asked while another profile's worker is running", async () => {
	process.env.PI_TINY_DEVICE = "cpu";
	const repo = getTinyLocalModelSpec(TINY)!.repo;
	const install = async (agentDir: string): Promise<void> => {
		for (const file of [
			"config.json",
			"generation_config.json",
			"tokenizer.json",
			"tokenizer_config.json",
			"onnx/model_q4.onnx",
		]) {
			await Bun.write(path.join(agentDir, "cache", "tiny-models", repo, file), "{}");
		}
	};
	// Like the daemon: a unit keeps the environment of the client that started it, and one key is one unit.
	const units = new Map<string, string>();
	const attach = async (unit: UnitRef): Promise<DaemonTunnel> => {
		const agentDir = units.get(String(unit))!;
		let reply: (chunk: Uint8Array) => void = () => {};
		const tunnel: Partial<DaemonTunnel> = {
			start: onData => {
				reply = onData;
			},
			send: data => {
				const { id } = JSON.parse(String(data)) as { id: string };
				void install(agentDir).then(() =>
					reply(new TextEncoder().encode(`${JSON.stringify({ type: "loaded", id })}\n`)),
				);
				return true;
			},
			unref: () => {},
			close: () => {},
		};
		return tunnel as DaemonTunnel;
	};
	const daemon: Partial<DaemonClient> = {
		open: async ({ key, params }) => {
			if (!units.has(key)) units.set(key, (params as InferParams).env.PI_CODING_AGENT_DIR!);
			return { unit: { id: key }, lease: "lease" } as OpenResult;
		},
		attach,
		release: async () => {},
		onReconnect: () => () => {},
	};
	spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon as DaemonClient);

	for (const profile of ["a", "b"]) {
		setAgentDir(path.join(dir, profile));
		const client = new TinyTitleClient();
		expect(await client.isDownloaded(TINY)).toBe(false);
		expect(await client.downloadModel(TINY)).toEqual({ ok: true });
		expect(await client.isDownloaded(TINY)).toBe(true);
		await client.terminate();
	}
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

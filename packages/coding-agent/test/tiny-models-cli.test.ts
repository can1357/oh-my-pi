import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { resolveModels, runTinyModelsCommand } from "@oh-my-pi/pi-coding-agent/cli/tiny-models-cli";
import TinyModels from "@oh-my-pi/pi-coding-agent/commands/tiny-models";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { getTinyLocalModelSpec, TINY_LOCAL_MODELS } from "@oh-my-pi/pi-coding-agent/tiny/models";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";
import { getTinyModelsCacheDir, removeWithRetries, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";
import * as daemonClientModule from "../src/daemon/client";
import type { InferParams } from "../src/daemon/modules/infer";
import type { DaemonClient, DaemonTunnel, OpenResult } from "../src/daemon/protocol";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

afterEach(() => {
	vi.restoreAllMocks();
});

it("filters ONNX-blocked models from bulk downloads, not MLX or explicit requests", () => {
	const blocked = TINY_LOCAL_MODELS.filter(spec => "onnxUnsupportedReason" in spec && spec.onnxUnsupportedReason);
	const [first] = blocked;
	if (!first) throw new Error("expected a model blocked by ONNX");
	const all = TINY_LOCAL_MODELS.map(spec => spec.key);
	const blockedKeys = new Set(blocked.map(spec => spec.key));
	expect(resolveModels("all", false)).toEqual(all.filter(key => !blockedKeys.has(key)));
	expect(resolveModels("all", true)).toEqual(all);
	expect(resolveModels(first.key, false)).toEqual([first.key]);
});

describe("with a precision chosen only in config.yml", () => {
	const model = "lfm2.5-230m";
	let state: SettingsTestState | undefined;
	let dir = "";
	let output = "";

	beforeEach(async () => {
		state = beginSettingsTest();
		delete process.env.PI_TINY_DEVICE;
		delete process.env.PI_TINY_DTYPE;
		dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-tiny-models-cli-"));
		setProjectDir(dir);
		setAgentDir(path.join(dir, "agent"));
		await Bun.write(path.join(dir, "agent", "config.yml"), "providers:\n  tinyModelDtype: fp16\n");
		output = "";
		spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			output += typeof chunk === "string" ? chunk : new TextDecoder().decode(chunk);
			return true;
		});
	});

	afterEach(async () => {
		// `Settings.init` opened agent.db under `dir`; Windows cannot delete it while open.
		AgentStorage.close();
		restoreSettingsTestState(state);
		await removeWithRetries(dir);
	});

	const run = (...argv: string[]) =>
		new TinyModels([...argv, "--json"], { bin: "omp", version: "test", commands: new Map() }).run();

	it("downloads that precision", async () => {
		const precisions: (string | undefined)[] = [];
		let reply: (chunk: Uint8Array) => void = () => {};
		const tunnel: Partial<DaemonTunnel> = {
			start: onData => {
				reply = onData;
			},
			send: data => {
				const { id } = JSON.parse(String(data)) as { id: string };
				reply(new TextEncoder().encode(`${JSON.stringify({ type: "loaded", id })}\n`));
				return true;
			},
			unref: () => {},
			close: () => {},
		};
		const daemon: Partial<DaemonClient> = {
			open: async request => {
				precisions.push((request.params as InferParams).env.PI_TINY_DTYPE);
				return { unit: { id: "unit" }, lease: "lease" } as OpenResult;
			},
			attach: async () => tunnel as DaemonTunnel,
			release: async () => {},
			onReconnect: () => () => {},
		};
		spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon as DaemonClient);

		await run("download", model);

		expect(JSON.parse(output)).toEqual({ results: [{ model, ok: true }] });
		expect(precisions).toEqual(["fp16"]);
	});

	it("lists a model as downloaded only when that precision is on disk", async () => {
		const repo = path.join(getTinyModelsCacheDir(), getTinyLocalModelSpec(model)!.repo);
		for (const file of [
			"config.json",
			"generation_config.json",
			"tokenizer.json",
			"tokenizer_config.json",
			"onnx/model_q4.onnx",
		]) {
			await Bun.write(path.join(repo, file), "{}");
		}
		const ready = async () => {
			output = "";
			await run("list");
			const { models } = JSON.parse(output) as { models: { key: string; ready: boolean }[] };
			return models.find(entry => entry.key === model)?.ready;
		};
		expect(await ready()).toBe(false);
		await Bun.write(path.join(repo, "onnx/model_fp16.onnx"), "{}");
		expect(await ready()).toBe(true);
	});
});

const failure = "Error: runtime install failed\n    at worker";
const cudaDiagnostic = [
	"Error: Failed to load ONNX Runtime CUDA execution provider",
	"ONNX Runtime CUDA diagnostics:",
	"  PI_TINY_DEVICE=cuda requested CUDAExecutionProvider",
	"  side runtime: /home/user/.omp/cache/tiny-title-runtime/transformers-test/node_modules",
	"  cause: libcudnn.so.9: cannot open shared object file",
].join("\n");

it.each([
	["JSON", true, failure],
	["text", false, failure],
	["CUDA diagnostics", false, cudaDiagnostic],
] as const)("surfaces worker errors in %s", async (_format, json, error) => {
	const model = "lfm2.5-350m";
	const isTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
	Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: false });
	let output = "";
	const decoder = new TextDecoder();
	spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
		output += typeof chunk === "string" ? chunk : decoder.decode(chunk);
		return true;
	});
	spyOn(tinyTitleClient, "downloadModel").mockResolvedValue({ ok: false, error });
	try {
		await expect(runTinyModelsCommand({ action: "download", model, flags: { json } })).rejects.toThrow(
			"One or more local models failed to download",
		);
	} finally {
		if (isTTY) Object.defineProperty(process.stdout, "isTTY", isTTY);
		else Reflect.deleteProperty(process.stdout, "isTTY");
	}

	if (json) expect(JSON.parse(output)).toEqual({ results: [{ model, ok: false, error }] });
	else if (error === failure) expect(output).toContain("Failed to download LFM2.5 350M: runtime install failed.");
	else {
		for (const text of [
			"Failed to download LFM2.5 350M:",
			"PI_TINY_DEVICE=cuda",
			"libcudnn.so.9",
			"tiny-title-runtime",
		]) {
			expect(output).toContain(text);
		}
	}
});

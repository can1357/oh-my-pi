import { afterEach, expect, it, spyOn, vi } from "bun:test";
import { resolveModels, runTinyModelsCommand } from "@oh-my-pi/pi-coding-agent/cli/tiny-models-cli";
import { TINY_LOCAL_MODELS } from "@oh-my-pi/pi-coding-agent/tiny/models";
import { tinyTitleClient } from "@oh-my-pi/pi-coding-agent/tiny/title-client";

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
			"One or more tiny title models failed to download",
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

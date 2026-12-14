import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import { TRUNCATE_LENGTHS } from "@oh-my-pi/pi-coding-agent/utils/render-utils";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as evalIndex from "@oh-my-pi/pi-coding-agent/eval";
import * as pyKernel from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { resolveEvalBackends } from "@oh-my-pi/pi-coding-agent/tools/eval-backends";
import { ToolAbortError } from "@oh-my-pi/pi-coding-agent/tools/tool-errors";

import { cfgEvalJs, cfgEvalPy, cfgEvalV8 } from "@oh-my-pi/pi-coding-agent/eval/settings";
import { cfgToolsMaxTimeout } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { evalResult, toolSession } from "../helpers/ucodingagen7";

let originalPiPy: string | undefined;
let originalPiJs: string | undefined;
let originalPiV8: string | undefined;

function restoreEnv(name: "PI_PY" | "PI_JS" | "PI_V8", value: string | undefined): void {
	if (value === undefined) {
		delete Bun.env[name];
		return;
	}
	Bun.env[name] = value;
}
function makeSession(settings = Settings.isolated()): ToolSession {
	return toolSession("/tmp/eval-test", { settings });
}

const mockResult = evalResult("ok");

describe("EvalTool language dispatch", () => {
	beforeEach(() => {
		originalPiPy = Bun.env.PI_PY;
		originalPiJs = Bun.env.PI_JS;
		originalPiV8 = Bun.env.PI_V8;
		delete Bun.env.PI_PY;
		delete Bun.env.PI_JS;
		delete Bun.env.PI_V8;
	});

	afterEach(() => {
		restoreEnv("PI_PY", originalPiPy);
		restoreEnv("PI_JS", originalPiJs);
		restoreEnv("PI_V8", originalPiV8);
		vi.restoreAllMocks();
	});

	it("dispatches each cell only to its selected backend, even within one session", async () => {
		vi.spyOn(pyKernel, "checkPythonKernelAvailability").mockResolvedValue({ ok: true });
		vi.spyOn(evalIndex.pythonBackend, "checkAvailability").mockResolvedValue({ ok: true });
		const js = vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue(mockResult);
		const py = vi.spyOn(evalIndex.pythonBackend, "execute").mockResolvedValue(mockResult);
		const tool = new EvalTool(makeSession());
		await tool.execute("dispatch-js", { language: "js", code: "x = 1" });
		expect(js).toHaveBeenCalledTimes(1);
		expect(py).not.toHaveBeenCalled();
		await tool.execute("dispatch-py", { language: "py", code: "x = 1" });
		expect(js).toHaveBeenCalledTimes(1);
		expect(py).toHaveBeenCalledTimes(1);
	});

	it("bounds backend probing by the effective global eval timeout and surfaces the probe reason", async () => {
		const settings = Settings.isolated();
		cfgToolsMaxTimeout.set(settings, 1);
		const reason = "No working Python interpreter found. Tried: /shims/python (exit code 1)";
		const probeSpy = vi.spyOn(evalIndex.pythonBackend, "checkAvailability").mockResolvedValue({ ok: false, reason });

		const tool = new EvalTool(makeSession(settings));
		const execution = tool.execute("call-py-probe-timeout", { language: "py", code: "never runs" });
		await expect(execution).rejects.toThrow(/Python backend is unavailable/);
		await expect(execution).rejects.toThrow(reason);

		expect(probeSpy.mock.calls[0]?.[1]).toMatchObject({ timeoutMs: 1_000 });
	});

	it("shortens home paths and bounds a failed Python probe list in the eval error", async () => {
		const home = os.homedir();
		const reason = `No working Python interpreter found. Tried: ${path.join(home, ".local", "share", "mise", "shims", "python")} (exit code 1);\t${Array.from({ length: 40 }, (_, index) => `/opt/broken-${index}/python (exit code 1)`).join("; ")}`;
		vi.spyOn(evalIndex.pythonBackend, "checkAvailability").mockResolvedValue({ ok: false, reason });

		let message = "";
		try {
			await new EvalTool(makeSession()).execute("call-py-probe-failure", { language: "py", code: "never runs" });
		} catch (err) {
			if (err instanceof Error) message = err.message;
		}

		expect(message).toContain("~/.local/share/mise/shims/python (exit code 1)");
		expect(message).not.toContain(home);
		expect(message).not.toContain("\t");
		const lines = message.split("\n");
		expect(lines).toHaveLength(2);
		expect(Bun.stringWidth(lines[1])).toBeLessThanOrEqual(TRUNCATE_LENGTHS.RECAP);
	});

	it("preserves caller cancellation during py availability probing", async () => {
		const settings = Settings.isolated();
		const controller = new AbortController();
		vi.spyOn(evalIndex.pythonBackend, "checkAvailability").mockImplementation(async () => {
			controller.abort();
			return { ok: false };
		});

		const tool = new EvalTool(makeSession(settings));
		await expect(
			tool.execute("call-py-abort", { language: "py", code: "never runs" }, controller.signal),
		).rejects.toBeInstanceOf(ToolAbortError);
	});

	it.each(["py", "js"] as const)("rejects %s cells when that backend is disabled", async language => {
		const settings = Settings.isolated({ [`eval.${language}`]: false });
		const tool = new EvalTool(makeSession(settings));
		await expect(tool.execute("disabled", { language, code: "x = 1" })).rejects.toThrow(`eval.${language} = false`);
	});

	it("uses settings for eval backends whose env flag is unset", () => {
		Bun.env.PI_PY = "1";
		const settings = Settings.isolated();
		cfgEvalPy.set(settings, false);
		cfgEvalJs.set(settings, false);

		expect(resolveEvalBackends(makeSession(settings))).toEqual({
			python: true,
			js: false,
			v8: false,
		});
	});

	it("lets PI_JS disable js execution even when eval.js is enabled", async () => {
		Bun.env.PI_JS = "0";
		const settings = Settings.isolated();
		cfgEvalJs.set(settings, true);
		const tool = new EvalTool(makeSession(settings));

		await expect(
			tool.execute("call-js-env-disabled", {
				language: "js",
				code: "const x = 1;",
			}),
		).rejects.toThrow(/PI_JS=0/);
	});

	it("rejects v8 cells when eval.v8 is disabled or PI_V8=0", async () => {
		const settings = Settings.isolated();
		cfgEvalV8.set(settings, false);
		const tool = new EvalTool(makeSession(settings));
		await expect(tool.execute("call-v8-disabled", { language: "v8", code: "1 + 1" })).rejects.toThrow(
			/eval\.v8 = false/,
		);
		cfgEvalV8.set(settings, true);
		Bun.env.PI_V8 = "0";
		await expect(tool.execute("call-v8-env-disabled", { language: "v8", code: "1 + 1" })).rejects.toThrow(/PI_V8=0/);
	});

	it("numbers resized image dimension notes using attached image indices", async () => {
		const png1x1 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
		vi.spyOn(evalIndex.jsBackend, "execute").mockResolvedValue({
			...mockResult,
			displayOutputs: [
				{ type: "image", data: png1x1, mimeType: "image/png", detail: "original" },
				{ type: "image", data: png1x1, mimeType: "image/png" },
			],
		});
		const result = await new EvalTool(makeSession()).execute("call-image-notes", {
			language: "js",
			code: "print('imgs')",
		});
		const text = result.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
		expect(text).toContain("image 2:");
		expect(text).not.toContain("image 1:");
	});
});

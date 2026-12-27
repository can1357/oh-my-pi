import { afterEach, beforeEach, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { logger, removeWithRetries, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { aiStage } from "../src/cli/git-tui/ai-stage";
import { runPredictCompare } from "../src/cli/predict-cli";
import Say from "../src/commands/say";
import * as daemonClientModule from "../src/daemon/client";
import { encodeFrame, FrameDecoder } from "../src/daemon/modules/speech-frames";
import type { DaemonClient, DaemonTunnel, OpenResult } from "../src/daemon/protocol";
import {
	holdMissingLocalModels,
	missingLocalModelMessage,
	printMissingLocalModels,
	reportMissingLocalModel,
	resetMissingLocalModelsForTests,
} from "../src/downloads/missing-model";
import { tinyModelClient } from "../src/tiny/title-client";
import { missingTtsModel } from "../src/tts/checkpoint";
import { TTS_LOCAL_MODELS } from "../src/tts/models";
import { Shell } from "../src/ui/shell/shell";
import { isolatedCliEnv } from "./helpers/Ucodingagen29";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

const cliEntry = path.join(import.meta.dir, "../src/cli.ts");
const COMMAND = "omp tiny-models download lfm2-1.2b";
const LOCAL_JUDGE = "modelRoles:\n  judge: local/lfm2-1.2b\nretry:\n  fallbackChains:\n    judge: []\n";

let state: SettingsTestState | undefined;
let dir = "";

beforeEach(async () => {
	state = beginSettingsTest();
	dir = await fs.realpath(TempDir.createSync("omp-cli-model-hint-").path());
	resetMissingLocalModelsForTests();
});

afterEach(async () => {
	vi.restoreAllMocks();
	resetMissingLocalModelsForTests();
	restoreSettingsTestState(state);
	await removeWithRetries(dir);
});

it.each([{ flags: [] }, { flags: ["--json"] }])(
	"names the download command on stderr when `omp find $flags` lacks its local judge",
	async ({ flags }) => {
		const home = path.join(dir, "home");
		await Bun.write(path.join(home, ".omp/agent/config.yml"), LOCAL_JUDGE);
		await Bun.write(path.join(dir, "work/login.ts"), "export const loginPage = 1;\n");
		const proc = Bun.spawn([process.execPath, cliEntry, "find", "login page", ".", "--no-spotlight", ...flags], {
			cwd: path.join(dir, "work"),
			env: isolatedCliEnv(home),
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [exitCode, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);
		expect(exitCode, stderr).toBe(1);
		expect(stderr.split(COMMAND)).toHaveLength(2);
		expect(stdout).not.toContain(COMMAND);
		if (flags.length > 0) expect(JSON.parse(stdout)).toMatchObject({ coverage: "unavailable" });
	},
	60_000,
);

it("prints the download command once when `omp say` lacks its voice model", async () => {
	setAgentDir(path.join(dir, "agent"));
	const model = TTS_LOCAL_MODELS[0];
	// The speech worker's answer to a stream for a model that is not on disk.
	let reply: (chunk: Uint8Array) => void = () => {};
	const requests = new FrameDecoder();
	const tunnel: Partial<DaemonTunnel> = {
		start: onData => {
			reply = onData;
		},
		send: data => {
			requests.push(data as Uint8Array, ({ header }) => {
				if (header.type !== "stream-start") return;
				const error = missingLocalModelMessage(missingTtsModel(model));
				reply(encodeFrame({ type: "error", id: header.id, error, missing: true }));
			});
			return true;
		},
		unref: () => {},
		close: () => {},
	};
	const daemon: Partial<DaemonClient> = {
		welcome: { caps: { speech: 2 } } as unknown as DaemonClient["welcome"],
		open: async () => ({ unit: { id: "unit" }, lease: "lease" }) as OpenResult,
		attach: async () => tunnel as DaemonTunnel,
		release: async () => {},
		onReconnect: () => () => {},
	};
	spyOn(daemonClientModule, "daemonClient").mockResolvedValue(daemon as DaemonClient);
	const exit = spyOn(process, "exit").mockImplementation((() => {}) as typeof process.exit);
	let stderr = "";
	spyOn(process.stderr, "write").mockImplementation(chunk => {
		stderr += String(chunk);
		return true;
	});
	const stop = printMissingLocalModels();
	try {
		await new Say(["hello", "--model", model.key], { bin: "omp", version: "0", commands: new Map() }).run();
	} finally {
		stop();
	}
	expect(stderr.split("`omp setup speech`")).toHaveLength(2);
	expect(exit).toHaveBeenCalledWith(1);
});

/** AI staging of one untracked file with `config` as the user's settings. */
async function stageWith(config: string): Promise<unknown> {
	setAgentDir(path.join(dir, "agent"));
	await Bun.write(path.join(dir, "agent/config.yml"), config);
	const cwd = path.join(dir, "repo");
	await Bun.write(path.join(cwd, "login.ts"), "export const loginPage = 1;\n");
	expect(Bun.spawnSync(["git", "init", "-q", cwd]).exitCode).toBe(0);
	return aiStage({ cwd, instruction: "the login page", files: [{ path: "login.ts", kind: "untracked" }] });
}

it("fails AI staging with the download command when its local judge is missing", async () => {
	await expect(stageWith(LOCAL_JUDGE)).rejects.toThrow(COMMAND);
}, 60_000);

it("names no download command in AI staging for a local judge the ONNX backend cannot run", async () => {
	process.env.PI_TINY_DEVICE = "cpu";
	// What the client returns once the worker refused the model.
	spyOn(tinyModelClient, "complete").mockResolvedValue(null);
	const error = await stageWith(LOCAL_JUDGE.replace("lfm2-1.2b", "qwen3-1.7b")).then(
		() => undefined,
		(reason: unknown) => String(reason),
	);
	expect(error).toContain("qwen3-1.7b");
	expect(error).not.toContain("omp tiny-models download");
}, 60_000);

it("shows the download command on the `omp predict` page while it is open", async () => {
	setAgentDir(path.join(dir, "agent"));
	spyOn(daemonClientModule, "daemonClient").mockRejectedValue(new Error("no daemon in this test"));
	const opened = Promise.withResolvers<Shell>();
	const reported = Promise.withResolvers<void>();
	spyOn(logger, "warn").mockImplementation(message => {
		if (message === "Selected local model is not downloaded") reported.resolve();
	});
	const term = memoryTerminal({ columns: 160, rows: 40 });
	const start = Shell.prototype.start;
	spyOn(Shell.prototype, "start").mockImplementation(async function (this: Shell, options) {
		await start.call(this, { ...options, native: false, driver: term.options });
		opened.resolve(this);
	});
	const running = runPredictCompare();
	const shell = await opened.promise;
	await shell.nextFrame();
	term.feed("say hel");
	await reported.promise;
	await shell.nextFrame();
	const whileOpen = Bun.stripANSI(term.output.join(""));
	term.feed("\x03");
	await running;
	expect(whileOpen).toContain("omp tiny-models download smollm");
}, 20_000);

it("keeps hints off the screen while a terminal app owns it", () => {
	const written: string[] = [];
	spyOn(process.stderr, "write").mockImplementation(chunk => {
		written.push(String(chunk));
		return true;
	});
	const stop = printMissingLocalModels();
	const release = holdMissingLocalModels();
	reportMissingLocalModel({ id: "test", label: "Model", command: COMMAND });
	expect(written).toEqual([]);
	release();
	stop();
	expect(written).toEqual([expect.stringContaining(COMMAND)]);
});

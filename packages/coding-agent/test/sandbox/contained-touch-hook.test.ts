import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disposeAllVmContexts,
	executeInVmContext,
	setJsEvalWorkerFactoriesForTests,
} from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import { disposeAllKernelSessions, executePython } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { checkPythonKernelAvailability } from "@oh-my-pi/pi-coding-agent/eval/py/kernel";
import { touchHookDir } from "@oh-my-pi/pi-coding-agent/eval/touch-hook/stage";
import { runEvalWrite } from "@oh-my-pi/pi-coding-agent/eval/write-bridge";
import { SandboxRuntime } from "@oh-my-pi/pi-coding-agent/sandbox/runtime";
import {
	cfgSandboxEnabled,
	cfgSandboxNetworkMode,
	cfgSandboxReadScope,
	cfgSandboxScope,
} from "@oh-my-pi/pi-coding-agent/sandbox/settings";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { FileChange } from "@oh-my-pi/pi-coding-agent/tools/file-changes";
import { sandboxSupport } from "@oh-my-pi/pi-natives";
import { setAgentDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import {
	beginContainedSandboxTest,
	CONTAINED_SOURCE_RUNS,
	type ContainedSandboxTest,
	containedToolSession,
	endContainedSandboxTest,
	failure,
	git,
} from "../helpers/sandbox-test-state";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

const pythonAvailable = (await checkPythonKernelAvailability(os.tmpdir(), undefined, { forceProbe: true })).ok;

const SRC = path.resolve(import.meta.dir, "../../src");
/** What the `__omp_worker_js_eval_stdio` CLI selector runs, as a standalone entry. */
const ENTRY = `
import { interceptUnhandledRejections } from ${JSON.stringify(Bun.resolveSync("@oh-my-pi/pi-utils/postmortem", import.meta.dir))};
import { startJsEvalProcess } from ${JSON.stringify(path.join(SRC, "eval/js/process-entry.ts"))};
import { runStdioSubprocessWorker } from ${JSON.stringify(path.join(SRC, "eval/js/stdio-transport.ts"))};
await runStdioSubprocessWorker(transport => startJsEvalProcess(transport, interceptUnhandledRejections));
`;

describe.skipIf(!sandboxSupport().supported || !CONTAINED_SOURCE_RUNS)("contained JS eval with a touch log", () => {
	let state: SettingsTestState | undefined;
	let workspace: TempDir;
	let agentDir: string;
	let restore: (() => void) | undefined;

	beforeEach(async () => {
		state = beginSettingsTest();
		workspace = await TempDir.create("@omp-contained-touch-hook-");
		// The agent dir lives in $HOME like a real one: outside the workspace and the temp dir.
		agentDir = fs.mkdtempSync(path.join(os.homedir(), ".omp-contained-touch-hook-agent-"));
		setAgentDir(agentDir);
		setProjectDir(workspace.path());
		const settings = await Settings.init({ inMemory: true, cwd: workspace.path(), agentDir });
		SandboxRuntime.resetForTest();
		cfgSandboxEnabled.set(settings, true);
		cfgSandboxNetworkMode.set(settings, "deny");
		const entry = path.join(workspace.path(), "entry.ts");
		await Bun.write(entry, ENTRY);
		restore = setJsEvalWorkerFactoriesForTests({ containedArgv: [process.execPath, entry] });
	});

	afterEach(async () => {
		restore?.();
		await disposeAllVmContexts();
		await (await SandboxRuntime.for(workspace.path())).dispose();
		SandboxRuntime.resetForTest();
		restoreSettingsTestState(state);
		fs.rmSync(agentDir, { recursive: true, force: true });
		await workspace.remove();
	});

	async function runCell(scope: "all" | "workspace"): Promise<string> {
		cfgSandboxReadScope.set(Settings.instance, scope);
		const hook = await touchHookDir();
		let output = "";
		await executeInVmContext({
			sessionKey: `touch-hook:${scope}`,
			sessionId: `touch-hook:${scope}`,
			cwd: workspace.path(),
			session: {
				cwd: workspace.path(),
				hasUI: false,
				getSessionFile: () => null,
				getSessionSpawns: () => null,
				settings: Settings.isolated(),
			} as never,
			code: "console.log('ran')",
			filename: "touch-hook.js",
			timeoutMs: 60_000,
			touchLog: { sock: "/nonexistent.sock", id: "touch-hook", hook },
			runState: { onText: chunk => (output += chunk) },
		});
		return output;
	}

	it("loads the staged touch hook under readScope all", async () => {
		expect(await runCell("all")).toBe("ran\n");
	}, 120_000);

	it("loads the staged touch hook under readScope workspace", async () => {
		expect(await runCell("workspace")).toBe("ran\n");
	}, 120_000);

	it("loads the touch hook staged in the tmpdir fallback of an agent dir with whitespace", async () => {
		const spaced = path.join(agentDir, "with space");
		fs.mkdirSync(spaced);
		setAgentDir(spaced);
		expect(await touchHookDir()).toContain(`${path.sep}omp-touch-hook-`);
		expect(await runCell("workspace")).toBe("ran\n");
	}, 120_000);
});

describe.skipIf(!sandboxSupport().supported || !CONTAINED_SOURCE_RUNS)("contained eval cells' file changes", () => {
	let test: ContainedSandboxTest;
	let restore: (() => void) | undefined;
	let recorded: (FileChange & { tool: string })[];
	let session: ToolSession;

	beforeEach(async () => {
		test = await beginContainedSandboxTest("contained-eval-changes");
		cfgSandboxScope.set(test.settings, ["eval"]);
		// The daemon's touch socket lies outside every readable root: only the files host can track.
		cfgSandboxReadScope.set(test.settings, "workspace");
		git(test.workspace, "init", "-q");
		const entry = path.join(test.workspace, "entry.ts");
		await Bun.write(entry, ENTRY);
		restore = setJsEvalWorkerFactoriesForTests({ containedArgv: [process.execPath, entry] });
		recorded = [];
		session = {
			...containedToolSession(test),
			getSessionSpawns: () => null,
			recordFileChange: (change: FileChange & { tool: string }) => recorded.push(change),
		} as unknown as ToolSession;
	});

	afterEach(async () => {
		restore?.();
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
		await endContainedSandboxTest(test);
	});

	it("records what a contained JS cell wrote", async () => {
		const result = await executeJs('require("node:fs").writeFileSync("js.txt", "j\\n");', {
			cwd: test.workspace,
			session,
			sessionId: test.sessionKey,
			timeoutMs: 60_000,
		});
		expect(result.exitCode).toBe(0);
		expect(recorded).toContainEqual(
			expect.objectContaining({ path: path.join(test.workspace, "js.txt"), before: null, after: "j\n" }),
		);
	}, 120_000);

	it.skipIf(!pythonAvailable)(
		"records what a contained Python cell wrote",
		async () => {
			const result = await executePython("open('py.txt', 'w').write('p\\n')", {
				cwd: test.workspace,
				toolSession: session,
				sessionId: test.sessionKey,
				timeoutMs: 60_000,
			});
			expect(result.exitCode).toBe(0);
			expect(recorded).toContainEqual(
				expect.objectContaining({ path: path.join(test.workspace, "py.txt"), before: null, after: "p\n" }),
			);
		},
		120_000,
	);

	it("writes through write() in the container: refuses a denied path, records an allowed one", async () => {
		// Readable but not writable: the container refuses the write (rather than not seeing the path).
		cfgSandboxReadScope.set(test.settings, "all");
		const denied = path.join(test.outside, "escaped.txt");
		expect(await failure(runEvalWrite({ path: denied, content: "x\n" }, { session }))).toBeInstanceOf(Error);
		expect(fs.existsSync(denied)).toBe(false);
		const allowed = path.join(test.workspace, "written.txt");
		expect(await runEvalWrite({ path: allowed, content: "w\n" }, { session })).toBe(allowed);
		expect(fs.readFileSync(allowed, "utf8")).toBe("w\n");
		expect(recorded).toEqual([{ tool: "eval", path: allowed, before: null, after: "w\n" }]);
	}, 60_000);
});

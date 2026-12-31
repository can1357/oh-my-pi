import { afterAll, afterEach, beforeAll, beforeEach, expect, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { openDaemonTouch } from "@oh-my-pi/pi-coding-agent/daemon/touch-client";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { JsRuntime, type RuntimeHooks } from "@oh-my-pi/pi-coding-agent/eval/js/shared/runtime";
import { disposeAllKernelSessions } from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import type { EvalDisplayOutput } from "@oh-my-pi/pi-coding-agent/eval/types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createRoot, resolveChildren, type UiNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { stripEscapes } from "@oh-my-pi/pi-tui/text/ansi";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import { $which, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./settings-test-state";
import { trackedFilesPrefix } from "./tracked-files";

/** Real Python kernels only under PI_PYTHON_INTEGRATION=1, like the other real-kernel suites. */
export const PYTHON_INTEGRATION = Bun.env.PI_PYTHON_INTEGRATION === "1";

/** Runtime hooks recording every text chunk and display output. */
export function collectHooks(callTool: RuntimeHooks["callTool"] = async () => undefined): {
	hooks: RuntimeHooks;
	texts: string[];
	displays: EvalDisplayOutput[];
} {
	const texts: string[] = [];
	const displays: EvalDisplayOutput[] = [];
	const hooks: RuntimeHooks = {
		onText: chunk => void texts.push(chunk),
		onDisplay: output => void displays.push(output),
		callTool,
	};
	return { hooks, texts, displays };
}

/** One JsRuntime shared by the enclosing describe, disposed after it. */
export function sharedJsRuntime(sessionId: string): () => JsRuntime {
	let runtime: JsRuntime | undefined;
	beforeAll(() => {
		runtime = new JsRuntime({ initialCwd: process.cwd(), sessionId });
	});
	afterAll(() => runtime?.dispose());
	return () => runtime!;
}

/**
 * Per-test sandbox for real `EvalTool` runs: isolated settings, a temp agent dir, and teardown of every
 * JS worker, Python kernel and tool bridge. `session()` builds a top-level session rooted in the temp dir.
 */
export function evalToolSandbox(
	prefix: string,
	options?: { trackFileChanges?: boolean },
): {
	dir: () => string;
	session: (settings?: Record<string, unknown>, extra?: Partial<ToolSession>) => ToolSession;
} {
	let temp: TempDir | undefined;
	let settingsState: SettingsTestState;
	if (options?.trackFileChanges) {
		// A cell's file I/O reaches its log only over the daemon's touch channel, which the test runner opens
		// only to a daemon of its own. Start it before any cell so a missing channel fails here.
		let daemon: IsolatedDaemon | undefined;
		beforeAll(async () => {
			daemon = await IsolatedDaemon.create();
			const route = await openDaemonTouch("eval-sandbox-warmup");
			expect(route).toBeDefined();
			route?.close();
		}, 30_000);
		// dispose() waits up to 10 s for the daemon to exit; without --timeout, Bun gives a hook only 5 s.
		afterAll(async () => {
			await daemon?.dispose();
		}, 15_000);
	}
	beforeEach(() => {
		settingsState = beginSettingsTest();
		temp = TempDir.createSync(options?.trackFileChanges ? trackedFilesPrefix(`${prefix}-`) : `${prefix}-`);
		setAgentDir(temp.join("agent"));
	});
	afterEach(async () => {
		vi.restoreAllMocks();
		await disposeAllVmContexts();
		await disposeAllKernelSessions();
		await disposePyToolBridge();
		restoreSettingsTestState(settingsState);
		// The tools opened `<agentDir>/agent.db`; Windows cannot delete an open database.
		AgentStorage.close();
		temp?.removeSync();
	});
	const dir = () => temp!.path();
	return {
		dir,
		session(settings = {}, extra = {}) {
			const id = `${prefix}-${crypto.randomUUID()}`;
			return {
				cwd: dir(),
				hasUI: false,
				skills: [],
				settings: Settings.isolated({
					"eval.autoProvision": false,
					"python.interpreter": Bun.env.PYTHON ?? $which("python3") ?? $which("python") ?? "",
					...settings,
				}),
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getArtifactsDir: () => null,
				getSessionId: () => id,
				getEvalSessionId: () => id,
				...extra,
			};
		},
	};
}

/**
 * Mounts `view` (a thunk returning JSX) in a reactive root under the dark theme — ASCII symbols when asked —
 * and runs `check` with a painter of its rows (escapes stripped); the root is disposed afterwards.
 */
export function withPainted<T>(
	view: () => unknown,
	check: (paint: (width: number) => string[], node: UiNode) => T,
	options: { ascii?: boolean } = {},
): T {
	return createRoot(dispose => {
		try {
			const [node] = resolveChildren(view())();
			if (!node) throw new Error("view rendered no node");
			const env = staticEnvironment(loadThemeSync("dark", options.ascii ? { symbolPreset: "ascii" } : undefined));
			return check(width => paintNode(env, node, width).rows.map(stripEscapes), node);
		} finally {
			dispose();
		}
	});
}

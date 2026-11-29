import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	disposeAllVmContexts,
	executeInVmContext,
	type JsEvalWorkerFactories,
	type JsEvalWorkerHandle,
	setJsEvalWorkerFactoriesForTests,
} from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import type { WorkerOutbound } from "@oh-my-pi/pi-coding-agent/eval/js/worker-protocol";

setDefaultTimeout(2_000);

const EXECUTION_MARKER = `OMP_EVAL_HOST_EXECUTION_${crypto.randomUUID().replaceAll("-", "_")}`;

function initFailingHandle(
	mode: JsEvalWorkerHandle["mode"],
	errorMessage: string,
	state: { runMessages: number; terminations: number },
): JsEvalWorkerHandle {
	const listeners = new Set<(message: WorkerOutbound) => void>();
	return {
		mode,
		send(message) {
			if (message.type === "run") state.runMessages++;
			if (message.type !== "init") return;
			queueMicrotask(() => {
				for (const listener of listeners) listener({ type: "init-failed", error: { message: errorMessage } });
			});
		},
		onMessage(handler) {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
		onError: () => () => {},
		close: async () => true,
		async terminate() {
			state.terminations++;
			listeners.clear();
		},
	};
}

/** Runs a cell that would block the host and set a marker; returns the startup error it must raise instead. */
async function startupError(sessionKey: string): Promise<string> {
	const code = `const end = Date.now() + 250;\nwhile (Date.now() < end) {}\nprocess.env[${JSON.stringify(EXECUTION_MARKER)}] = "executed";`;
	const error = await executeInVmContext({
		sessionKey,
		sessionId: sessionKey,
		ownerId: `owner:${sessionKey}`,
		cwd: process.cwd(),
		session: {
			cwd: process.cwd(),
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => null,
			settings: Settings.isolated(),
		},
		code,
		filename: `[${sessionKey}].js`,
		timeoutMs: 20,
		// A real deadline is intentional: fake time cannot demonstrate that a
		// synchronous same-realm fallback blocks the host timer from firing.
		runState: { signal: AbortSignal.timeout(20) },
	}).then(
		() => new Error("JS eval unexpectedly executed the cell"),
		(err: unknown) => err,
	);
	expect(process.env[EXECUTION_MARKER]).toBeUndefined();
	return error instanceof Error ? error.message : String(error);
}

describe("JS eval isolated startup failures", () => {
	let restoreFactories: (() => void) | undefined;
	const useFactories = (factories: JsEvalWorkerFactories) => {
		restoreFactories = setJsEvalWorkerFactoriesForTests(factories);
	};

	afterEach(async () => {
		restoreFactories?.();
		restoreFactories = undefined;
		delete process.env[EXECUTION_MARKER];
		await disposeAllVmContexts();
	});

	it("surfaces dual spawn failure without running synchronous cell code on the host", async () => {
		let attempt = 0;
		useFactories({
			spawnProcess() {
				throw new Error("subprocess spawn failed");
			},
			spawnWorker() {
				throw new Error(`worker spawn failed on attempt ${++attempt}`);
			},
		});
		expect(await startupError("dual-spawn")).toContain("worker spawn failed on attempt 1");
		// A distinct second failure for the same key proves the rejected startup
		// and its owner registration were removed instead of being reused.
		expect(await startupError("dual-spawn")).toContain("worker spawn failed on attempt 2");
	});

	it("terminates both init failures and clears startup ownership without executing the cell", async () => {
		let attempt = 0;
		const state = { runMessages: 0, terminations: 0 };
		useFactories({
			spawnProcess: () => initFailingHandle("process", `subprocess init failed on attempt ${++attempt}`, state),
			spawnWorker: () => initFailingHandle("worker", `worker init failed on attempt ${attempt}`, state),
		});
		expect(await startupError("dual-init")).toContain("worker init failed on attempt 1");
		expect(state).toEqual({ runMessages: 0, terminations: 2 });
		expect(await startupError("dual-init")).toContain("worker init failed on attempt 2");
		expect(state).toEqual({ runMessages: 0, terminations: 4 });
	});
});

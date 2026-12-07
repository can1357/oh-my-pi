import { afterAll, beforeAll, setDefaultTimeout } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeAllVmContexts } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { executeJs } from "@oh-my-pi/pi-coding-agent/eval/js/executor";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Registers a temp-dir sandbox for worker-backed JS cells and returns a runner
 * that executes each cell in its own VM session over a minimal ToolSession.
 */
export function useJsCellSandbox(prefix: string) {
	// JS eval cold-starts a Bun worker; under --isolate + high CI concurrency that startup
	// can exceed Bun's 5s default per-test timeout. Give headroom above the worker-init
	// floor (context-manager WORKER_INIT_TIMEOUT_MS).
	setDefaultTimeout(20_000);
	let tempDir: TempDir;
	let sessionFile: string;
	let cells = 0;
	beforeAll(() => {
		tempDir = TempDir.createSync(`@${prefix}-`);
		sessionFile = path.join(tempDir.path(), "session.jsonl");
	});
	afterAll(async () => {
		await disposeAllVmContexts();
		tempDir.removeSync();
	});
	return (code: string, extra?: Partial<ToolSession>, signal?: AbortSignal) =>
		executeJs(code, {
			sessionId: `${prefix}-${++cells}:${tempDir.path()}`,
			session: {
				cwd: tempDir.path(),
				hasUI: false,
				getSessionFile: () => sessionFile,
				getSessionSpawns: () => null,
				settings: Settings.isolated(),
				...extra,
			},
			sessionFile,
			signal,
		});
}

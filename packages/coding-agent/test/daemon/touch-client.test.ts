import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { __saveDirsForTests, setAgentDir } from "@oh-my-pi/pi-utils/dirs";
import { daemonDir } from "../../src/daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_TCP_ENV } from "../../src/daemon/protocol";
import { daemonLockHeld } from "../fixtures/daemon-harness";
import { evalToolSandbox } from "../helpers/codingagen-11";
import { withEnv } from "../helpers/Ucodingagen4";

const sandbox = evalToolSandbox("touch-client");

/**
 * Runs `use` as the test runner with no isolated daemon, the default daemon dir moved under the
 * sandbox so that a daemon a regression starts is never the user's.
 */
async function withoutIsolatedDaemon(use: (session: ToolSession) => Promise<void>): Promise<void> {
	const state = path.join(sandbox.dir(), "state");
	await fs.mkdir(path.join(state, "omp"), { recursive: true });
	const restoreDirs = __saveDirsForTests();
	try {
		// Bun keeps a caller's NODE_ENV, so the file name alone does not mark this process a test runner.
		await withEnv(
			{ PI_TEST_RUNTIME: "1", [DAEMON_DIR_ENV]: undefined, [DAEMON_TCP_ENV]: undefined, XDG_STATE_HOME: state },
			async () => {
				setAgentDir(path.join(sandbox.dir(), "agent"));
				expect(daemonDir().startsWith(state)).toBe(true);
				await use(sandbox.session({ "bashInterceptor.enabled": false }, { getClientBridge: () => undefined }));
			},
		);
	} finally {
		restoreDirs();
	}
}

// A daemon the test runner reached would be the user's, started outside the test's process tree.
describe("touch channel under the test runner", () => {
	it("runs a tracked bash command without starting a daemon", async () => {
		await withoutIsolatedDaemon(async session => {
			const result = await new BashTool(session).execute("touch-bash", { command: "echo two > a.txt" });
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(path.join(session.cwd, "a.txt")).text()).toBe("two\n");
			expect(daemonLockHeld()).toBe(false);
		});
	}, 30_000);

	it("runs a tracked eval cell without starting a daemon", async () => {
		await withoutIsolatedDaemon(async session => {
			const result = await new EvalTool(session).execute("touch-eval", {
				language: "js",
				code: 'require("node:fs").writeFileSync("a.txt", "two\\n");',
				timeout: 30,
			});
			expect(result.isError).not.toBe(true);
			expect(await Bun.file(path.join(session.cwd, "a.txt")).text()).toBe("two\n");
			expect(daemonLockHeld()).toBe(false);
		});
	}, 30_000);
});

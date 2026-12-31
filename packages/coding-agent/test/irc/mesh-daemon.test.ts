import { describe, expect, it, vi } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import * as daemonClientModule from "../../src/daemon/client";
import { agentMesh, bindAgentMesh } from "../../src/irc/mesh";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import { daemonLockHeld, IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";
import { withEnv } from "../helpers/Ucodingagen4";

describe("agent mesh", () => {
	// The daemon a test would reach is the user's: it is started outside the test's process tree and
	// outlives the test file.
	it("never starts a daemon under the test runner", async () => {
		using dir = TempDir.createSync("omp-mesh-daemon-");
		const daemon = await IsolatedDaemon.create();
		const dial = vi.spyOn(daemonClientModule, "daemonClient");
		try {
			await withEnv({ PI_TEST_RUNTIME: "1" }, async () => {
				const session = {
					sessionManager: SessionManager.inMemory(dir.path()),
					registerSessionChangeCallback: () => () => {},
				} as unknown as AgentSession;
				const unbind = bindAgentMesh(dir.path(), Settings.isolated({ "task.crossInstance": true }), session);
				try {
					// The join resolves the project and asks for the daemon in one continuation.
					await waitFor(() => agentMesh()?.project, "the mesh's first join");
					expect(dial).not.toHaveBeenCalled();
					expect(daemonLockHeld()).toBe(false);
				} finally {
					unbind();
				}
			});
		} finally {
			dial.mockRestore();
			await daemon.dispose();
		}
	}, 30_000);
});

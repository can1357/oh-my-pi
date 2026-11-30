import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { postmortem } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createModeHarness, type ModeHarness } from "./helpers/tcodingagen19";

// Regression coverage for #12238: when the session store keeps failing, dispose() rejects.
// shutdown() used to swallow the error and never exit, so every Ctrl+C repeated the failure.
// The escape hatch is a second Ctrl+C that exits without writing the session log, reachable
// with a SINGLE press after the error (not the double-tap gate).
//
// The failure comes from the REAL persistence path: a file-backed session materializes its
// file, then its directory is replaced by a regular file so every real write fails, the
// manager latches the failure, and the real dispose()/close() rethrows it into shutdown().
describe("InteractiveMode shutdown when the session store keeps failing (#12238)", () => {
	const BLOCKER = "not a directory\n";
	let h: ModeHarness;
	let mode: InteractiveMode;
	let sessionDir: string;
	let quitSpy: Mock<typeof postmortem.quit>;
	let quitCalled: PromiseWithResolvers<void>;
	let exitSpy: Mock<typeof postmortem.exitProcess>;
	let disposeSpy: Mock<ModeHarness["session"]["dispose"]>;
	let showErrorSpy: Mock<InteractiveMode["showError"]>;

	beforeEach(async () => {
		h = await createModeHarness({ sessionManager: dir => SessionManager.create(dir, path.join(dir, "sessions")) });
		mode = h.mode;
		const manager = h.session.sessionManager;
		manager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		manager.appendMessage(createAssistantMessage("yo"));
		await manager.ensureOnDisk();
		sessionDir = path.dirname(manager.getSessionFile()!);
		await fs.rm(sessionDir, { recursive: true, force: true });
		await Bun.write(sessionDir, BLOCKER);
		// A real full-body rewrite now fails; the manager latches it and close() inside dispose() rethrows.
		await manager.rewriteEntries().catch(() => undefined);

		quitCalled = Promise.withResolvers<void>();
		quitSpy = vi.spyOn(postmortem, "quit").mockImplementation(async () => {
			quitCalled.resolve();
		});
		exitSpy = vi.spyOn(postmortem, "exitProcess").mockImplementation(() => undefined as never);
		disposeSpy = vi.spyOn(h.session, "dispose");
		showErrorSpy = vi.spyOn(mode, "showError").mockImplementation(() => {});
	});

	afterEach(() => {
		// The failed close skips the mode's teardown (the process quits); release it here.
		mode.stop();
		h.term.dispose();
		vi.restoreAllMocks();
		h.authStorage.close();
		h.tempDir.removeSync();
		resetSettingsForTest();
	});

	/** The escape hatch quit once, never re-ran the doomed teardown, and left the failed store as it was. */
	const expectEscaped = async () => {
		expect(quitSpy).toHaveBeenCalledTimes(1);
		expect(exitSpy).not.toHaveBeenCalled();
		expect(disposeSpy).toHaveBeenCalledTimes(1);
		expect(await Bun.file(sessionDir).text()).toBe(BLOCKER);
	};

	it("surfaces the store failure on the first attempt and exits without writing on the second", async () => {
		await mode.shutdown();

		const disposeError = await (disposeSpy.mock.results[0]!.value as Promise<void>).then(
			() => undefined,
			(error: unknown) => error,
		);
		expect(disposeError).toBeInstanceOf(Error);
		const message = showErrorSpy.mock.calls.map(call => String(call[0])).join("\n");
		expect(message).toContain("Could not close session");
		expect(message).toContain((disposeError as Error).message);
		expect(quitSpy).not.toHaveBeenCalled();
		// The latch is cleared so a second Ctrl+C can re-enter shutdown().
		expect(mode.isShuttingDown).toBe(false);
		expect(mode.teardownFailed).toBe(true);

		await mode.shutdown();
		await expectEscaped();
	});

	it.each([
		["shutdown", (m: InteractiveMode) => m.shutdown()],
		["restart", (m: InteractiveMode) => m.restart()],
	] as const)("a failed %s arms a single-Ctrl+C escape hatch", async (_name, fail) => {
		await fail(mode);
		quitSpy.mockClear();

		// One press long after the original gesture: the 500ms double-tap gate would normally just clear the editor.
		mode.lastSigintTime = 0;
		mode.handleCtrlC();
		await quitCalled.promise;
		await expectEscaped();
	});

	it("bypasses a guarded process.exit after cleanup", async () => {
		await mode.shutdown();
		quitSpy.mockRejectedValueOnce(new Error("process.exit is guarded"));

		await mode.shutdown();

		expect(quitSpy).toHaveBeenCalledTimes(1);
		expect(exitSpy).toHaveBeenCalledTimes(1);
		expect(disposeSpy).toHaveBeenCalledTimes(1);
	});
});

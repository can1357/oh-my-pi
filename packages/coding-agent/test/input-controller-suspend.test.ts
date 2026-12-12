import { afterEach, describe, expect, it, type Mock, vi } from "bun:test";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { InputController } from "@oh-my-pi/pi-coding-agent/modes/controllers/input-controller";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

type OnceSpy = Mock<(event: string, listener: () => void) => NodeJS.Process>;

const originalPlatform = process.platform;
let sigcontListener: (() => void) | undefined;

/** What runs in the session when Ctrl+Z is pressed; idle by default. */
interface Work {
	streaming?: boolean;
	subagents?: number;
	jobs?: Pick<AsyncJobSnapshotItem, "id" | "type" | "agentId">[];
}

/**
 * A controller on `platform` whose `suspend` records terminal hand-offs ("stop", then "start"),
 * after one Ctrl+Z; `press` sends another.
 */
function setup(platform: NodeJS.Platform, kill: () => true, work: Work = {}) {
	Object.defineProperty(process, "platform", { value: platform, configurable: true, writable: true });
	const agents = Array.from({ length: work.subagents ?? 0 }, (_, i) => ({
		id: `Sub${i}`,
		kind: "sub",
		status: "running",
	}));
	vi.spyOn(AgentRegistry.global(), "list").mockReturnValue(agents as unknown as AgentRef[]);
	const killSpy = vi.spyOn(process, "kill").mockImplementation(kill);
	const once = vi.spyOn(process, "once") as unknown as OnceSpy;
	const setIntervalSpy = vi.spyOn(globalThis, "setInterval");
	const clearIntervalSpy = vi.spyOn(globalThis, "clearInterval");
	const terminal: string[] = [];
	const ctx = {
		suspend: vi.fn(async (run: () => Promise<unknown>) => {
			terminal.push("stop");
			try {
				return await run();
			} finally {
				terminal.push("start");
			}
		}),
		showStatus: vi.fn(),
		showError: vi.fn(),
		keybindings: KeybindingsManager.inMemory(),
		session: {
			isStreaming: work.streaming ?? false,
			getAsyncJobSnapshot: () => ({ running: work.jobs ?? [], recent: [] }),
		},
	};
	const controller = new InputController(ctx as unknown as InteractiveModeContext);
	const press = () => controller.handleCtrlZ();
	press();
	const sigcont = () => (sigcontListener = once.mock.calls.find(([sig]) => sig === "SIGCONT")?.[1]);
	return { ctx, terminal, killSpy, once, setIntervalSpy, clearIntervalSpy, sigcont, press };
}

/** Let the suspend promise chain settle. */
async function settle(): Promise<void> {
	for (let i = 0; i < 10; i++) await Promise.resolve();
}

afterEach(() => {
	Object.defineProperty(process, "platform", { value: originalPlatform, configurable: true, writable: true });
	if (sigcontListener) process.removeListener("SIGCONT", sigcontListener);
	sigcontListener = undefined;
	vi.restoreAllMocks();
});

describe("InputController.handleCtrlZ", () => {
	it("no-ops on Windows so the unsupported SIGSTOP signal can't crash the process (#2036)", () => {
		const t = setup("win32", () => {
			throw new Error("process.kill must not be called on win32");
		});
		expect(t.killSpy).not.toHaveBeenCalled();
		expect(t.once).not.toHaveBeenCalledWith("SIGCONT", expect.anything());
		expect(t.ctx.suspend).not.toHaveBeenCalled();
		expect(t.ctx.showStatus.mock.calls).toEqual([[expect.stringMatching(/not supported/i)]]);
		expect(t.ctx.showError).not.toHaveBeenCalled();
	});

	it("SIGSTOPs the foreground process group with the terminal handed back, resuming on SIGCONT (#3461)", async () => {
		const t = setup("linux", () => true);
		// The resume hook is registered before the signal so a same-tick SIGCONT can't race past it.
		expect(t.terminal).toEqual(["stop"]);
		expect(t.once.mock.invocationCallOrder[0]).toBeLessThan(t.killSpy.mock.invocationCallOrder[0] ?? 0);
		expect(t.killSpy.mock.calls).toEqual([[0, "SIGSTOP"]]);
		await settle();
		expect(t.terminal).toEqual(["stop"]);
		expect(t.ctx.showError).not.toHaveBeenCalled();

		// SIGCONT takes the terminal back and releases the referenced keepalive handle.
		expect(t.setIntervalSpy).toHaveBeenCalledTimes(1);
		expect(t.clearIntervalSpy).not.toHaveBeenCalled();
		t.sigcont()?.();
		await settle();
		expect(t.terminal).toEqual(["stop", "start"]);
		expect(t.clearIntervalSpy).toHaveBeenCalledWith(t.setIntervalSpy.mock.results[0]?.value);
	});

	it("takes the terminal back and drops the SIGCONT listener when process.kill rejects the signal", async () => {
		const removeSpy = vi.spyOn(process, "removeListener");
		// The failure must not bubble up to the key dispatch that invoked us.
		const t = setup("linux", () => {
			throw new Error("Unknown signal: SIGSTOP");
		});
		await settle();

		// The exact listener registered for SIGCONT is removed; a leaked one would fire on the next continue.
		const listener = t.sigcont();
		expect(listener).toBeDefined();
		expect(removeSpy).toHaveBeenCalledWith("SIGCONT", listener);
		expect(t.clearIntervalSpy).toHaveBeenCalledWith(t.setIntervalSpy.mock.results[0]?.value);
		expect(t.terminal).toEqual(["stop", "start"]);
		expect(t.ctx.showError.mock.calls).toEqual([[expect.stringMatching(/Failed to suspend/)]]);
		expect(t.ctx.showStatus).not.toHaveBeenCalled();
	});

	it("holds the first press while work runs, naming it, and suspends on a second press", async () => {
		const t = setup("linux", () => true, {
			streaming: true,
			subagents: 2,
			// The job that runs a subagent counts as that subagent, not as a background job.
			jobs: [
				{ id: "bash-1", type: "bash" },
				{ id: "task-1", type: "task", agentId: "Sub0" },
			],
		});
		expect(t.ctx.suspend).not.toHaveBeenCalled();
		expect(t.killSpy).not.toHaveBeenCalled();
		expect(t.ctx.showStatus.mock.calls).toEqual([
			[
				expect.stringMatching(
					/^Still running: a turn, 2 subagents, 1 background job · press .+ again to suspend anyway$/,
				),
			],
		]);

		t.press();
		expect(t.ctx.suspend).toHaveBeenCalledTimes(1);
		expect(t.killSpy.mock.calls).toEqual([[0, "SIGSTOP"]]);
		t.sigcont()?.();
		await settle();
		expect(t.terminal).toEqual(["stop", "start"]);
		expect(t.ctx.showStatus).toHaveBeenCalledTimes(1);
	});

	it("asks again when the second press comes after the confirm window", () => {
		const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
		const t = setup("linux", () => true, { jobs: [{ id: "bash-1", type: "bash" }] });
		now.mockReturnValue(1_000_000 + 3_000);
		t.press();
		expect(t.ctx.suspend).not.toHaveBeenCalled();
		expect(t.ctx.showStatus.mock.calls).toEqual([
			[expect.stringMatching(/^Still running: 1 background job · /)],
			[expect.stringMatching(/^Still running: 1 background job · /)],
		]);
	});

	it("holds the first press for a task job queued before its subagent runs", () => {
		// No running subagent stands for this job yet, so it counts as a background job, as in the status line.
		const t = setup("linux", () => true, { jobs: [{ id: "task-1", type: "task", agentId: "Sub0" }] });
		expect(t.ctx.suspend).not.toHaveBeenCalled();
		expect(t.killSpy).not.toHaveBeenCalled();
		expect(t.ctx.showStatus.mock.calls).toEqual([[expect.stringMatching(/^Still running: 1 background job · /)]]);
	});
});

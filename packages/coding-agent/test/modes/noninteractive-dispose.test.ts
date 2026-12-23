import * as path from "node:path";
import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { Settings } from "../../src/config/settings";
import { runPrintMode } from "../../src/modes/print-mode";
import type { AgentSession } from "../../src/session/agent-session";
import { SessionManager } from "../../src/session/session-manager";
import * as telemetryExport from "../../src/telemetry-export";

function session(message: AssistantMessage, overrides: Partial<AgentSession>) {
	return {
		subscribe: () => {},
		settings: Settings.isolated(),
		sessionManager: SessionManager.inMemory(),
		getLastAssistantMessage: () => message,
		disableStopTimeTodoReminders: () => {},
		restorePrePlanServiceTiers: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		prompt: async () => {},
		...overrides,
	} as unknown as AgentSession;
}

const terminalMessage: Omit<AssistantMessage, "stopReason"> = {
	role: "assistant",
	api: "openai-responses",
	provider: "openai",
	model: "gpt-test",
	content: [],
	timestamp: 1,
	usage: {} as AssistantMessage["usage"],
};

afterEach(() => {
	vi.restoreAllMocks();
});

describe("print mode shutdown (#11498)", () => {
	it("disposes on the assistant-error path before returning exit code 1", async () => {
		const order: string[] = [];
		const failed = session(
			{ ...terminalMessage, stopReason: "error", errorMessage: "boom" },
			{
				waitForAdvisorCatchup: async () => {
					order.push("catchup");
					return true;
				},
				dispose: async () => {
					order.push("dispose");
				},
			},
		);
		spyOn(telemetryExport, "flushTelemetryExport").mockImplementation(async () => {
			order.push("flush");
		});
		const stderrLines: string[] = [];
		spyOn(process.stderr, "write").mockImplementation(chunk => {
			order.push("stderr");
			stderrLines.push(String(chunk));
			return true;
		});
		expect(await runPrintMode(failed, { mode: "text", messages: ["continue"] })).toBe(1);

		// "Working..." (the text-mode admission indicator) precedes the
		// terminal error line; dispose still lands before the error stderr.
		expect(order).toEqual(["stderr", "catchup", "flush", "dispose", "stderr"]);
		expect(stderrLines.join("")).toContain("boom");
	});

	// Windows cannot deliver a catchable SIGTERM via process.kill: libuv terminates the process outright.
	it.skipIf(process.platform === "win32")("disposes an active print session before SIGTERM exits", async () => {
		using tempDir = TempDir.createSync("omp-print-signal-");
		const marker = tempDir.join("disposed");
		const fixture = path.join(import.meta.dir, "..", "fixtures", "print-mode-signal.js");
		const child = Bun.spawn([process.execPath, fixture, marker], {
			stdout: "pipe",
			stderr: "pipe",
		});
		const exitCode = await child.exited;
		const stderr = await new Response(child.stderr).text();
		const markerFile = Bun.file(marker);

		if (!(await markerFile.exists())) {
			throw new Error(`Print session was not disposed before signal exit ${exitCode}: ${stderr}`);
		}
		expect(await markerFile.text()).toBe("sigterm");
	});

	it("defers to signal shutdown instead of reporting an ordinary failure when a signal aborts the turn", async () => {
		let signalCallback: ((reason: postmortem.Reason) => void | Promise<void>) | undefined;
		let disposeReason: postmortem.Reason | "dispose" | undefined;
		const aborted = session(
			{ ...terminalMessage, stopReason: "aborted", errorMessage: "Request aborted" },
			{
				prompt: async () => {
					await signalCallback!(postmortem.Reason.SIGTERM);
					return true;
				},
				dispose: async options => {
					disposeReason ??= options?.reason ?? "dispose";
				},
			},
		);
		spyOn(postmortem, "register").mockImplementation((_id, callback) => {
			signalCallback = callback;
			return () => {};
		});
		spyOn(process.stderr, "write").mockReturnValue(true);
		expect(await runPrintMode(aborted, { mode: "text", initialMessage: "go" })).toBe(0);

		expect(disposeReason).toBe(postmortem.Reason.SIGTERM);
	});
});

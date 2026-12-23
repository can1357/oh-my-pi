/** Print-mode exit status: silent aborts stay off stderr and exit 0; real final errors print and return 1. */
import { afterEach, beforeEach, describe, expect, it, type Mock, vi } from "bun:test";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import * as AIError from "@oh-my-pi/pi-ai/error";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import {
	type AgentSession,
	type AgentSessionDisposeOptions,
	SHUTDOWN_CONSOLIDATE_BUDGET_MS,
} from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SILENT_ABORT_MARKER } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as telemetryExport from "../src/telemetry-export";
import { createAssistantMessage } from "./helpers/agent-session-setup";

const message = (overrides: Partial<AssistantMessage>): AssistantMessage => ({
	...createAssistantMessage(""),
	content: [],
	...overrides,
});

/**
 * Minimal AgentSession for the text output path. With `settledAs`, the last assistant message is
 * `messages[0]` until the session goes idle, then `settledAs` (a recovery that finished after the run).
 */
function mockSession(messages: AssistantMessage[], settledAs?: AssistantMessage) {
	const disposed: Array<AgentSessionDisposeOptions | undefined> = [];
	let settled = false;
	const session = {
		state: { messages },
		getLastAssistantMessage: () => (settled && settledAs ? settledAs : messages.at(-1)),
		settings: Settings.isolated(),
		sessionManager: {
			getHeader: () => undefined,
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
		},
		extensionRunner: undefined,
		subscribe: () => () => {},
		prompt: async () => {},
		disableStopTimeTodoReminders: () => {},
		restorePrePlanServiceTiers: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		setTextOutput: () => {},
		waitForAdvisorCatchup: async () => true,
		waitForIdle: async () => {
			await Promise.resolve();
			settled = true;
		},
		dispose: async (options?: AgentSessionDisposeOptions) => {
			disposed.push(options);
		},
	} as unknown as AgentSession;
	return { session, disposed };
}

describe("Print-mode exit status", () => {
	let exitSpy: Mock<typeof process.exit>;
	let stderr: string[];
	let stdout: string[];

	beforeEach(() => {
		vi.spyOn(telemetryExport, "flushTelemetryExport").mockResolvedValue();
		stderr = [];
		stdout = [];
		vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
			stderr.push(String(chunk));
			return true;
		});
		exitSpy = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
		vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
			if (typeof args[0] === "string") stdout.push(args[0]);
			const last = args.at(-1);
			if (typeof last === "function") last();
			return true;
		});
	});

	afterEach(() => {
		vi.restoreAllMocks();
	});

	it.each([
		["marker text", { errorMessage: SILENT_ABORT_MARKER }],
		["error bit", { errorId: AIError.create(AIError.Flag.SilentAbort) }],
	] as const)("a silent abort classified by %s writes nothing to stderr and returns 0", async (_label, fields) => {
		const { session } = mockSession([message({ stopReason: "aborted", ...fields })]);
		expect(await runPrintMode(session, { mode: "text" })).toBe(0);
		expect(stderr.join("")).toBe("");
		expect(exitSpy).not.toHaveBeenCalled();
	});

	it("writes a real error to stderr, returns 1 without exiting, and bounds final consolidation", async () => {
		const { session, disposed } = mockSession([
			message({ stopReason: "error", errorMessage: "Rate limit exceeded" }),
		]);
		expect(await runPrintMode(session, { mode: "text", messages: ["hello"] })).toBe(1);
		expect(stderr.join("")).toContain("Rate limit exceeded");
		expect(exitSpy).not.toHaveBeenCalled();
		expect(disposed[0]?.mnemopiConsolidateTimeoutMs).toBe(SHUTDOWN_CONSOLIDATE_BUDGET_MS);
	});

	it("returns 1 for the terminal error a length-stop recovery leaves behind", async () => {
		const failure = message({ stopReason: "error", errorMessage: "Length-stop recovery gave up" });
		const { session } = mockSession([message({ stopReason: "length" })], failure);
		expect(await runPrintMode(session, { mode: "text", messages: ["hello"] })).toBe(1);
		expect(stderr.join("")).toContain("Length-stop recovery gave up");
	});

	it("keeps a recovered mid-run API error from failing the one-shot exit", async () => {
		const retryError = message({ stopReason: "error", errorMessage: "Temporary API failure" });
		const { session } = mockSession([retryError], createAssistantMessage("Recovered"));
		expect(await runPrintMode(session, { mode: "text", messages: ["hello"] })).toBe(0);
		expect(stdout.join("")).toBe("Recovered\n");
		expect(stderr.join("")).not.toContain("Temporary API failure");
	});

	it("prints thinking blocks only when printThoughts is enabled", async () => {
		const reply = message({
			content: [
				{ type: "thinking", thinking: "inspect hidden branch" },
				{ type: "text", text: "final answer" },
			],
		});
		await runPrintMode(mockSession([reply]).session, { mode: "text", messages: ["hello"] });
		expect(stdout.join("")).toBe("final answer\n");

		stdout = [];
		await runPrintMode(mockSession([reply]).session, { mode: "text", printThoughts: true, messages: ["hello"] });
		expect(stdout.join("")).toBe("inspect hidden branch\nfinal answer\n");
	});
});

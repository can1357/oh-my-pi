import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import * as pythonExecutor from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import * as bashExecutor from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { useSessionHarness } from "./helpers/agent-session-8";

const baseResult = {
	exitCode: 0,
	cancelled: false,
	truncated: false,
	totalLines: 1,
	totalBytes: 2,
	outputLines: 1,
	outputBytes: 2,
};
const pythonResult = { ...baseResult, displayOutputs: [], stdinRequested: false };

/** Extension runner whose user_bash/user_python hooks resolve the given values. */
function hookRunner(bash: unknown, python: unknown) {
	return {
		hasHandlers: vi.fn((eventType: string) => eventType === "user_bash" || eventType === "user_python"),
		emitUserBash: vi.fn().mockResolvedValue(bash),
		emitUserPython: vi.fn().mockResolvedValue(python),
	};
}

describe("AgentSession user shortcut hooks", () => {
	const harness = useSessionHarness();
	afterEach(() => pythonExecutor.disposeAllKernelSessions());

	function createSession(runner?: unknown) {
		return harness.create({ config: { extensionRunner: runner as ExtensionRunner } }).session;
	}

	it("lets user_bash/user_python hooks replace execution, recording their result", async () => {
		const runner = hookRunner(
			{ result: { ...baseResult, output: "hooked bash" } },
			{ result: { ...pythonResult, output: "hooked python" } },
		);
		const executeBash = vi.spyOn(bashExecutor, "executeBash");
		const executePython = vi.spyOn(pythonExecutor, "executePython");
		const session = createSession(runner);

		expect(await session.executeBash("echo hello", undefined, { excludeFromContext: true })).toEqual({
			...baseResult,
			output: "hooked bash",
		});
		expect(session.messages.at(-1)).toMatchObject({
			role: "bashExecution",
			output: "hooked bash",
			excludeFromContext: true,
		});
		expect(await session.executePython("print('hi')", undefined, { excludeFromContext: true })).toEqual({
			...pythonResult,
			output: "hooked python",
		});
		expect(session.messages.at(-1)).toMatchObject({
			role: "pythonExecution",
			output: "hooked python",
			excludeFromContext: true,
		});

		const cwd = expect.any(String);
		expect(runner.emitUserBash).toHaveBeenCalledWith({
			type: "user_bash",
			command: "echo hello",
			excludeFromContext: true,
			cwd,
		});
		expect(runner.emitUserPython).toHaveBeenCalledWith({
			type: "user_python",
			code: "print('hi')",
			excludeFromContext: true,
			cwd,
		});
		expect(executeBash).not.toHaveBeenCalled();
		expect(executePython).not.toHaveBeenCalled();
	});

	it("falls back to normal execution when a hook returns no replacement", async () => {
		const executeBash = vi
			.spyOn(bashExecutor, "executeBash")
			.mockResolvedValue({ ...baseResult, output: "bash fallback" });
		const executePython = vi
			.spyOn(pythonExecutor, "executePython")
			.mockResolvedValue({ ...pythonResult, output: "python fallback" });
		const session = createSession(hookRunner({}, undefined));

		expect((await session.executeBash("pwd", undefined, { excludeFromContext: true })).output).toBe("bash fallback");
		expect((await session.executePython("1+1", undefined, { excludeFromContext: false })).output).toBe(
			"python fallback",
		);
		expect(executeBash).toHaveBeenCalledTimes(1);
		expect(executePython).toHaveBeenCalledTimes(1);
		expect(session.messages.slice(-2)).toMatchObject([
			{ role: "bashExecution", excludeFromContext: true },
			{ role: "pythonExecution", excludeFromContext: false },
		]);
	});

	it("records a user run even when its onRecorded callback throws", async () => {
		const session = createSession(
			hookRunner({ result: { ...baseResult, output: "sh" } }, { result: { ...pythonResult, output: "py" } }),
		);
		const onRecorded = vi.fn((_message: unknown) => {
			throw new Error("presenter redraw failed");
		});

		await session.executeBash("true", undefined, { onRecorded });
		await session.executePython("1", undefined, { onRecorded });

		const recorded = session.messages.filter(
			message => message.role === "bashExecution" || message.role === "pythonExecution",
		);
		expect(recorded.map(message => message.output)).toEqual(["sh", "py"]);
		expect(onRecorded.mock.calls.map(([message]) => message)).toEqual(recorded);

		// Mid-turn, the run is queued for the next safe boundary instead.
		Object.defineProperty(session, "isStreaming", { configurable: true, get: () => true });
		await session.executeBash("true", undefined, { onRecorded });
		await session.executePython("1", undefined, { onRecorded });
		expect(onRecorded).toHaveBeenCalledTimes(4);
		expect(session.hasPendingBashMessages).toBe(true);
		expect(session.hasPendingPythonMessages).toBe(true);
	});

	it("shares Python state between eval and user shortcut execution", async () => {
		const session = createSession();
		await pythonExecutor.executePython("shared_value = 123", {
			cwd: harness.cwd,
			sessionId: `python:${session.getEvalSessionId()}`,
			kernelMode: "session",
		});

		const result = await session.executePython("print(shared_value)");

		expect(result.exitCode).toBe(0);
		expect(result.output.trim()).toBe("123");
	});

	it("saves a full output artifact when user shortcut output exceeds a lowered session limit", async () => {
		using tempDir = TempDir.createSync("python-shortcut-artifacts-");
		const sessionManager = SessionManager.create(harness.cwd, path.join(tempDir.path(), "sessions"));
		const { session } = harness.create({
			settings: { "tools.artifactSpillThreshold": 10 },
			sessionManager,
		});
		const rowCount = 450;
		const fullOutput = `${Array.from({ length: rowCount }, (_, i) => `row ${i}: ${"a".repeat(60)}`).join("\n")}\n`;

		const result = await session.executePython(`for i in range(${rowCount}): print(f"row {i}: " + "a" * 60)`);

		expect(result.exitCode).toBe(0);
		expect(result.truncated).toBe(true);
		expect(result.outputBytes).toBeLessThan(result.totalBytes);
		expect(result.artifactId).toBeDefined();
		const artifactPath = await sessionManager.getArtifactPath(result.artifactId!);
		expect(artifactPath).not.toBeNull();
		expect(await Bun.file(artifactPath!).text()).toBe(fullOutput);
		const recorded = session.messages.at(-1);
		expect(recorded).toMatchObject({ role: "pythonExecution", truncated: true });
		if (recorded?.role !== "pythonExecution") throw new Error("Expected recorded pythonExecution message");
		expect(recorded.meta?.truncation?.artifactId).toBe(result.artifactId);
	});
});

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import * as path from "node:path";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	describeLoopCondition,
	evaluateLoopCondition,
	type LoopConditionVerdict,
} from "@oh-my-pi/pi-coding-agent/modes/loop-condition";
import { TempDir } from "@oh-my-pi/pi-utils";

describe("evaluateLoopCondition", () => {
	let tempDir: TempDir;

	beforeAll(async () => {
		resetSettingsForTest();
		tempDir = TempDir.createSync("pi-loop-condition-");
		await Settings.init({ inMemory: true, cwd: tempDir.path() });
	});

	afterAll(() => {
		tempDir.removeSync();
		resetSettingsForTest();
	});

	function run(
		command: string,
		until: boolean,
		options?: { timeoutMs?: number; signal?: AbortSignal; sessionId?: string },
	): Promise<LoopConditionVerdict> {
		return evaluateLoopCondition(
			{ command, until },
			{
				cwd: tempDir.path(),
				timeoutMs: options?.timeoutMs ?? 30_000,
				signal: options?.signal,
				sessionId: options?.sessionId ?? "test-session",
			},
		);
	}

	it.each([
		["echo false", false, "continue"],
		["false", false, "halt"],
		["false", true, "continue"],
		["true", true, "halt"],
	] as const)("uses %s exit status, not stdout (until: %s)", async (command, until, kind) => {
		expect((await run(command, until)).kind).toBe(kind);
	});

	it.each([false, true])("reports a missing executable as broken (until: %s)", async until => {
		expect(await run("definitely-not-a-real-binary-xyz", until)).toMatchObject({
			kind: "error",
			message: expect.stringContaining("127"),
		});
	});

	it("reports a syntax error as broken", async () => {
		expect((await run("if [ ; then", false)).kind).toBe("error");
	});

	// Deliberate real delay: the deadline is enforced by the native shell around
	// a real child process, so fake timers cannot drive it. Kept short.
	it("stops the loop when the condition outruns its deadline", async () => {
		const verdict = await run("sleep 30", false, { timeoutMs: 200 });
		expect(verdict.kind).toBe("error");
		if (verdict.kind !== "error") throw new Error("expected an error verdict");
		expect(verdict.message).toContain("timed out");
	});

	// Abort an already-started shell, not just an already-aborted signal.
	it("reports a user abort distinctly from a failure", async () => {
		const controller = new AbortController();
		const started = Bun.file(path.join(tempDir.path(), "condition-started"));
		const pending = run("touch condition-started; sleep 30", false, { signal: controller.signal });
		while (!(await started.exists())) await Bun.sleep(5);
		controller.abort();
		expect(await pending).toEqual({ kind: "aborted" });
	});

	it("scopes the persistent condition shell per owning session", async () => {
		expect(await run("export LOOP_READY=1", false, { sessionId: "session-a" })).toEqual({ kind: "continue" });
		expect(await run('test -n "$LOOP_READY"', false, { sessionId: "session-a" })).toEqual({ kind: "continue" });
		expect(await run('test -z "$LOOP_READY"', false, { sessionId: "session-b" })).toEqual({ kind: "continue" });
	});
});

describe("describeLoopCondition", () => {
	it("names the polarity so the enable message is unambiguous", () => {
		expect(describeLoopCondition({ command: "bun test", until: true })).toBe("until `bun test` succeeds");
		expect(describeLoopCondition({ command: "bun test", until: false })).toBe("while `bun test` succeeds");
	});
});

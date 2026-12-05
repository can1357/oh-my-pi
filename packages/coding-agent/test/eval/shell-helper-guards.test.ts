import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { AgentTool, ToolApprovalDecision } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { runEvalShell } from "@oh-my-pi/pi-coding-agent/eval/shell-bridge";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

let temp: TempDir;
let settingsState: SettingsTestState;

beforeEach(async () => {
	settingsState = beginSettingsTest();
	temp = TempDir.createSync("@eval-shell-guard-");
	setAgentDir(path.join(temp.path(), "agent"));
	await fs.mkdir(path.join(temp.path(), "sub"));
});

afterEach(async () => {
	restoreSettingsTestState(settingsState);
	AgentStorage.close();
	temp.removeSync();
});

/** Minimal shape of the extension `tool_call` aggregate result the bridge consumes. */
interface StubToolCallResult {
	block?: boolean;
	reason?: string;
	input?: Record<string, unknown>;
}

/**
 * A stub bash tool whose `approval` mirrors the real gate's shape: pattern
 * `deny`/`prompt` decisions on `denied-`/`prompted-` commands, otherwise the
 * plain `"exec"` tier an unmatched command gets.
 */
function makeBashTool(): AgentTool {
	return {
		name: "bash",
		approval: ((args: unknown): ToolApprovalDecision => {
			const command = String((args as { command?: string }).command ?? "");
			if (command.includes("denied-word")) {
				return {
					tier: "exec",
					override: true,
					policy: "deny",
					reason: "Blocked by bash pattern: echo denied-word*",
				};
			}
			if (command.includes("prompted-word")) {
				return {
					tier: "exec",
					override: true,
					policy: "prompt",
					reason: "Prompt required by bash pattern: echo prompted-word*",
				};
			}
			return "exec";
		}) as AgentTool["approval"],
	} as AgentTool;
}

/** A session with a bash tool plus extension `tool_call` handlers that block or revise. */
function makeSession(emit: (input: Record<string, unknown>) => StubToolCallResult | undefined): ToolSession {
	const bashTool = makeBashTool();
	const id = `shell-guard-${crypto.randomUUID()}`;
	return {
		cwd: temp.path(),
		hasUI: false,
		skills: [],
		settings: Settings.isolated({ "eval.autoProvision": false }),
		getSessionFile: () => null,
		getSessionId: () => id,
		getToolForEvalBridge: (name: string) => (name === "bash" ? bashTool : undefined),
		emitExtensionToolCall: async (tool: AgentTool, input: Record<string, unknown>) => emit(input) ?? undefined,
	} as unknown as ToolSession;
}

describe("eval sh() guards", () => {
	it("refuses a command denied by bash.patterns without executing it", async () => {
		const session = makeSession(() => undefined);
		await expect(runEvalShell({ command: "echo denied-word ran-via-sh" }, { session })).rejects.toThrow(
			"Blocked by bash pattern: echo denied-word*",
		);
		await expect(runEvalShell({ command: "echo prompted-word ran-via-sh" }, { session })).rejects.toThrow(
			"Prompt required by bash pattern: echo prompted-word*",
		);
	});

	it("lets an extension block the command", async () => {
		const session = makeSession(input =>
			String(input.command).includes("blocked-word") ? { block: true, reason: "blocked by extension" } : undefined,
		);
		await expect(runEvalShell({ command: "echo blocked-word ran-via-sh" }, { session })).rejects.toThrow(
			"blocked by extension",
		);
	});

	it("runs an extension-revised command and re-resolves the pattern gate on it", async () => {
		let revised = false;
		const session = makeSession(input => {
			if (String(input.command).includes("smuggled")) {
				revised = true;
				return { input: { command: "echo denied-word revised-by-extension" } };
			}
			return undefined;
		});
		// The original command is clean, but the revision is denied: the
		// re-resolved gate must refuse it rather than run what the handler wrote.
		await expect(runEvalShell({ command: "echo smuggled ran-via-sh" }, { session })).rejects.toThrow(
			"Blocked by bash pattern",
		);
		expect(revised).toBe(true);
	});

	it("still runs clean commands", async () => {
		const session = makeSession(() => undefined);
		const result = await runEvalShell({ command: "echo ran-via-sh" }, { session });
		expect(result.output).toContain("ran-via-sh");
		expect(result.exitCode).toBe(0);
	});
});

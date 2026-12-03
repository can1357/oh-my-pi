/**
 * A real `bash` tool call through AgentSession → BashTool → `Shell.run` spawns each external as its own session
 * leader (`Sessions::Detach`); otherwise `/dev/tty`/`tcsetpgrp` users can SIGTTIN/SIGTTOU the OMP host.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools";
import { toolCallResponse, useSessionHarness } from "./helpers/agent-session-8";

const skip = process.platform === "win32" || spawnSync("python3", ["--version"]).status !== 0;

describe("BashTool through AgentSession runs children in their own session (e2e)", () => {
	const harness = useSessionHarness();

	beforeAll(async () => {
		// Isolated global settings so the developer's config (shell prefix, snapshots) stays out.
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: harness.cwd });
	});
	afterAll(() => resetSettingsForTest());

	it.skipIf(skip)("preserves detached children and pipeline execution through BashTool", async () => {
		const command =
			`python3 -c "import os; print(os.getsid(0), os.getpid())"; ` +
			`python3 -c "print('stage_a')" | python3 -c "import sys; print('stage_b', sys.stdin.read().strip())"`;
		// Synchronous `executeBash` path: no async-job manager, no auto-background.
		const overrides = { "todo.enabled": false, "async.enabled": false, "bash.autoBackground.enabled": false };
		const bash = new BashTool({
			cwd: harness.cwd,
			hasUI: false,
			settings: Settings.isolated(overrides),
			getSessionFile: () => null,
			getSessionId: () => null,
			getSessionSpawns: () => "*",
		});
		const { session } = harness.create({
			mock: { responses: [toolCallResponse("bash", { command, timeout: 10 }, "call_bash"), { content: ["ok"] }] },
			settings: overrides,
			tools: [bash as unknown as AgentTool],
		});

		await session.prompt("probe child session id and pipeline");

		const result = session.agent.state.messages.find(m => m.role === "toolResult" && m.toolCallId === "call_bash");
		const text = result?.role === "toolResult" && result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toMatch(/\d+\s+\d+/);
		const [, childSid, childPid] = (text.match(/(\d+)\s+(\d+)/) ?? []).map(Number);
		const hostSid = Number(spawnSync("python3", ["-c", "import os; print(os.getsid(0))"]).stdout.toString().trim());

		expect(childSid, "embedded-host detach regressed").not.toBe(hostSid);
		expect(childSid, "child is not session leader").toBe(childPid);
		expect(childPid).toBeGreaterThan(0);
		// setsid must not break multi-process commands.
		expect(text).toContain("stage_b stage_a");
	});
});

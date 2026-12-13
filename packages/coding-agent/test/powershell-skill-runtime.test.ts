import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { PowerShellTool } from "@oh-my-pi/pi-coding-agent/tools/powershell";
import { resolveWindowsPowerShell } from "@oh-my-pi/pi-utils/procmgr";
import { useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

const powerShellAvailable = process.platform === "win32" && resolveWindowsPowerShell() !== undefined;

function psSingleQuoted(value: string): string {
	return `'${value.replaceAll("'", "''")}'`;
}

async function writeRuntimeSkill(body: string) {
	const baseDir = h.dir.join("runtime-skill");
	const filePath = h.dir.join("runtime-skill", "SKILL.md");
	await Bun.write(
		filePath,
		`---\nname: runtime\ndescription: PowerShell skill runtime contract\nshell: powershell\n---\n\n${body}\n`,
	);
	return { name: "runtime", filePath, baseDir };
}

/**
 * A real PowerShellTool bound to the harness session. The eval bridge callbacks close over
 * `agentSession` because production wiring has the same cycle: the session owns the tool session
 * whose bridge resolves back through the session's enabled tool registry.
 */
function createRuntimeSession(settingsOverrides: Record<string, unknown> = {}) {
	const settings = Settings.isolated({
		"compaction.enabled": false,
		"retry.enabled": false,
		"tools.approvalMode": "yolo",
		...settingsOverrides,
	});
	const sessionRef: { current?: AgentSession } = {};
	const toolSession = {
		cwd: h.dir.path(),
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings,
		getToolForEvalBridge: (name: string) => sessionRef.current?.getToolForEvalBridge(name),
		getToolByName: (name: string) => sessionRef.current?.getToolByName(name),
		getToolContext: () => {
			const current = sessionRef.current;
			if (!current) return undefined;
			return {
				sessionManager: current.sessionManager,
				modelRegistry: current.modelRegistry,
				model: current.model,
				isIdle: () => !current.isStreaming,
				hasQueuedMessages: () => current.agent.hasQueuedMessages(),
				abort: () => {
					void current.abort();
				},
				settings,
				cwd: h.dir.path(),
			} as AgentToolContext;
		},
	} as unknown as ToolSession;
	const powershellTool = new PowerShellTool(toolSession);
	const exposedTool = powershellTool as unknown as AgentTool;
	const toolRegistry = new Map<string, AgentTool>([["powershell", exposedTool]]);
	const created = h.create({
		settings,
		tools: [exposedTool],
		toolRegistry,
		evalToolSession: toolSession,
	});
	sessionRef.current = created.session;
	return { ...created, powershellTool, toolSession };
}

describe.skipIf(!powerShellAvailable)("PowerShell skill runtime contract", () => {
	it("executes an authorized inline command with real PowerShell and replaces its marker", async () => {
		const { session, powershellTool } = createRuntimeSession();
		const execute = spyOn(powershellTool, "execute");
		const command = "[Console]::Write('skill-runtime-ok|' + (Get-Location).Path)";
		const skill = await writeRuntimeSkill(`PowerShell says !\`${command}\` exactly.`);

		const built = await session.buildUserSkillPrompt(skill, { args: "" });

		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute.mock.calls[0]?.[1]).toEqual({ command });
		const expected = `PowerShell says skill-runtime-ok|${h.dir.path()} exactly.`;
		expect(built.message.toLowerCase()).toContain(expected.toLowerCase());
		expect(built.message).not.toContain(command);
	}, 20_000);

	it("keeps raw user arguments inert while expanding the author-owned command", async () => {
		const { session, powershellTool } = createRuntimeSession();
		const execute = spyOn(powershellTool, "execute");
		const sideEffect = h.dir.join("args-executed.txt");
		const rawArgs = `!\`[IO.File]::WriteAllText(${psSingleQuoted(sideEffect)}, 'args-executed')\``;
		const command = "[Console]::Write('author-owned')";
		const skill = await writeRuntimeSkill(`Author says !\`${command}\`.`);

		const built = await session.buildUserSkillPrompt(skill, { args: rawArgs });

		expect(execute).toHaveBeenCalledTimes(1);
		expect(execute.mock.calls[0]?.[1]).toEqual({ command });
		expect(built.message).toContain("Author says author-owned.");
		expect(built.message).toContain(rawArgs);
		expect(await Bun.file(sideEffect).exists()).toBe(false);
	}, 20_000);

	it.each(["prompt", "deny"] as const)(
		"refuses a %s-gated command before it can produce side effects",
		async policy => {
			const { session, powershellTool } = createRuntimeSession({ "tools.approval": { powershell: policy } });
			const execute = spyOn(powershellTool, "execute");
			const sideEffect = h.dir.join(`${policy}-side-effect.txt`);
			const command = `[IO.File]::WriteAllText(${psSingleQuoted(sideEffect)}, 'ran')`;
			const skill = await writeRuntimeSkill(`Before !\`${command}\` after`);

			await expect(session.buildUserSkillPrompt(skill, { args: "" })).rejects.toThrow(
				`PowerShell command in skill runtime requires prior approval (${policy})`,
			);
			expect(execute).not.toHaveBeenCalled();
			expect(await Bun.file(sideEffect).exists()).toBe(false);
		},
		20_000,
	);
});

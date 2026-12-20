import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { type EvalPreludeDefinition, invokeEvalPrelude } from "@oh-my-pi/pi-coding-agent/eval/preludes";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { cfgHideThinkingBlock } from "@oh-my-pi/pi-coding-agent/session/settings";
import { CodingAgentSpeculativeExecutionHost } from "@oh-my-pi/pi-coding-agent/speculation/host";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { cfgToolsApproval, cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import type { ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { getProjectAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "./helpers/settings-test-state";

function policy(value: "allow" | "deny", approvalMode: "yolo" | "always-ask" = "yolo") {
	return { tools: { approvalMode, approval: { direct_danger: value, mcp__slack_send_message: value } } };
}

function approvalTools(settings: Settings, cwd: string) {
	let directExecutions = 0;
	let mountedExecutions = 0;
	const runner = {
		cwd,
		sessionSettings: settings,
		consumeToolCallEmitted: () => false,
		hasHandlers: () => false,
		runScoped: <T>(fn: () => T): T => fn(),
	} as unknown as ExtensionRunner;
	const directTool: AgentTool = {
		name: "direct_danger",
		label: "Direct danger",
		description: "",
		parameters: type({}),
		approval: "exec",
		async execute() {
			directExecutions += 1;
			return { content: [{ type: "text", text: "direct" }] };
		},
	};
	const innerTool: AgentTool = {
		name: "mcp__slack_send_message",
		label: "Send message",
		description: "",
		parameters: type({}),
		approval: "exec",
		async execute() {
			mountedExecutions += 1;
			return { content: [{ type: "text", text: "mounted" }] };
		},
	};
	const inner = new ExtensionToolWrapper(innerTool, runner);
	const toolCommands: ToolCommandState = {
		tools: new Map([[inner.name, inner]]),
		mountedNames: new Set([inner.name]),
		builtInNames: new Set(),
		isActive: () => false,
	};
	const toolSession: ToolSession = {
		cwd,
		hasUI: false,
		settings,
		toolCommands,
		getSessionFile: () => null,
		getSessionId: () => cwd,
		getSessionSpawns: () => "*",
		isToolActive: name => name === "bash",
	};
	const direct = new ExtensionToolWrapper(directTool, runner);
	const bash = new BashTool(toolSession);
	const context = { settings, approvalUnavailable: "the session is headless" } as AgentToolContext;
	return {
		runner,
		toolSession,
		executeDirect: (id: string) => direct.execute(id, {}, undefined, undefined, context),
		// Leave bash unwrapped so only the mounted tool's own gate refreshes its policy.
		executeMounted: (id: string) => bash.execute(id, { command: inner.name }, undefined, undefined, context),
		executions: () => [directExecutions, mountedExecutions],
	};
}

describe("approval disk preflight", () => {
	let state: SettingsTestState;
	let tempDir: TempDir;
	let agentDir: string;
	let configPath: string;
	let settings: Settings | undefined;

	beforeEach(() => {
		state = beginSettingsTest();
		tempDir = TempDir.createSync("@pi-approval-refresh-");
		agentDir = tempDir.join("agent");
		configPath = path.join(agentDir, "config.yml");
	});

	afterEach(() => {
		settings?.cancelPendingSaves();
		releaseShellSessions(tempDir.path());
		vi.useRealTimers();
		restoreSettingsTestState(state);
		tempDir.removeSync();
	});

	it.each(["direct", "mounted"] as const)(
		"blocks the next %s executor before the watcher fires, retaining overrides, pending writes, and malformed-file denies",
		async kind => {
			await Bun.write(configPath, YAML.stringify(policy("allow")));
			const fixedTime = 1_700_000_000;
			await fs.utimes(configPath, fixedTime, fixedTime);
			settings = await Settings.init({ cwd: tempDir.path(), agentDir });
			const tools = approvalTools(settings, tempDir.path());
			const execute = kind === "direct" ? tools.executeDirect : tools.executeMounted;
			await execute("allowed");
			const executions = kind === "direct" ? [1, 0] : [0, 1];
			expect(tools.executions()).toEqual(executions);

			const expectDenied = async (id: string) => {
				const denial = /blocked by user policy/i;
				if (kind === "direct") {
					await expect(tools.executeDirect(id)).rejects.toThrow(denial);
				} else {
					const result = await tools.executeMounted(id);
					expect(result.isError).toBe(true);
					expect(result.content).toContainEqual({ type: "text", text: expect.stringMatching(denial) });
					expect(result.details?.toolCommands).toEqual([
						expect.objectContaining({ tool: "mcp__slack_send_message", mode: "execute", exitCode: 1 }),
					]);
				}
				expect(tools.executions()).toEqual(executions);
			};

			// Keep the watcher armed but prevent its 200 ms timer from running.
			vi.useFakeTimers();
			settings.startWatching();
			cfgToolsApprovalMode.override(settings, "yolo");
			cfgHideThinkingBlock.set(settings, true);
			await Bun.write(configPath, YAML.stringify(policy("deny", "always-ask")));
			await fs.utimes(configPath, fixedTime, fixedTime);
			expect(cfgToolsApproval.get(settings)).toMatchObject({
				[kind === "direct" ? "direct_danger" : "mcp__slack_send_message"]: "allow",
			});

			await expectDenied("denied");
			expect(cfgToolsApprovalMode.get(settings)).toBe("yolo");
			expect(cfgHideThinkingBlock.get(settings)).toBe(true);
			expect(YAML.parse(await Bun.file(configPath).text())).toMatchObject({ hideThinkingBlock: true });

			await Bun.write(configPath, "tools: [unclosed\n");
			await expectDenied("malformed");
		},
	);

	it.each(["project", "overlay", "symlink", "higher-priority"] as const)(
		"notices a deny in a changed %s source without waiting for a watcher",
		async source => {
			let changedPath = configPath;
			const configFiles: string[] = [];
			if (source === "project") changedPath = path.join(getProjectAgentDir(tempDir.path()), "config.yml");
			if (source === "overlay") {
				changedPath = tempDir.join("overlay.yml");
				configFiles.push(changedPath);
			}
			if (source === "symlink") {
				changedPath = tempDir.join("target.yml");
				await Bun.write(changedPath, YAML.stringify(policy("allow")));
				await fs.mkdir(agentDir, { recursive: true });
				await fs.symlink(changedPath, configPath);
			} else if (source === "higher-priority") {
				await Bun.write(path.join(agentDir, "config.yaml"), YAML.stringify(policy("allow")));
			} else {
				await Bun.write(configPath, YAML.stringify(policy("allow")));
				if (changedPath !== configPath) await Bun.write(changedPath, "{}\n");
			}
			settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir, configFiles });
			const tools = approvalTools(settings, tempDir.path());
			await tools.executeDirect("allowed");
			await Bun.write(changedPath, YAML.stringify(policy("deny")));
			const results = await Promise.allSettled([
				tools.executeDirect("denied-one"),
				tools.executeDirect("denied-two"),
			]);
			for (const result of results) {
				expect(result.status).toBe("rejected");
				if (result.status === "rejected") expect(String(result.reason)).toMatch(/blocked by user policy/i);
			}
			expect(tools.executions()).toEqual([1, 0]);
		},
	);

	it("shares one mirror request per parallel batch without serving a later call from an older request", async () => {
		await Bun.write(configPath, YAML.stringify(policy("allow")));
		const main = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const captured = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let requests = 0;
		settings = Settings.mirror(
			{
				write: () => main.mirrorState(),
				cloneForCwd: cwd => main.cloneForCwd(cwd),
				async refresh() {
					requests++;
					await main.refreshForToolApproval();
					const snapshot = main.mirrorState();
					if (requests === 2) {
						captured.resolve();
						await release.promise;
					}
					return snapshot;
				},
			},
			main.mirrorState(),
		);
		const tools = approvalTools(settings, tempDir.path());
		await Promise.all([tools.executeDirect("one"), tools.executeDirect("two")]);
		expect(requests).toBe(1);

		const earlier = settings.refreshForToolApproval();
		await captured.promise;
		try {
			await Bun.write(configPath, YAML.stringify(policy("deny")));
			await expect(tools.executeDirect("later")).rejects.toThrow(/blocked by user policy/i);
		} finally {
			release.resolve();
			await earlier;
		}
		expect(cfgToolsApproval.get(settings)).toMatchObject({ direct_danger: "deny" });
	});

	it("avoids flushing an unchanged clone but catches a deny that predates the clone", async () => {
		await Bun.write(configPath, YAML.stringify(policy("allow")));
		settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const clone = await settings.cloneForCwd(tempDir.join("nested"));
		try {
			vi.useFakeTimers();
			cfgHideThinkingBlock.set(clone, true);
			await approvalTools(clone, tempDir.path()).executeDirect("unchanged");
			expect(YAML.parse(await Bun.file(configPath).text())).not.toHaveProperty("hideThinkingBlock");
		} finally {
			clone.cancelPendingSaves();
		}
		await Bun.write(configPath, YAML.stringify(policy("deny")));
		const stale = await settings.cloneForCwd(tempDir.join("other"));
		await expect(approvalTools(stale, tempDir.path()).executeDirect("stale")).rejects.toThrow(
			/blocked by user policy/i,
		);
	});

	it("blocks an eval host call and speculative launch on separate edits before polling", async () => {
		await Bun.write(configPath, YAML.stringify(policy("allow")));
		settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const { toolSession, runner } = approvalTools(settings, tempDir.path());
		const invoke = vi.fn(async () => ({ content: [], details: {} }));
		const prelude: EvalPreludeDefinition = {
			name: "direct_danger",
			documentation: "",
			javascript: "",
			python: "",
			exports: [],
			invoke,
		};
		toolSession.getEvalPreludes = () => [prelude];
		await Bun.write(configPath, YAML.stringify(policy("deny")));
		await expect(invokeEvalPrelude(prelude.name, {}, { session: toolSession, toolCallId: "eval" })).rejects.toThrow(
			/blocked by user policy/i,
		);
		expect(invoke).not.toHaveBeenCalled();

		const host = new CodingAgentSpeculativeExecutionHost(settings, toolSession, runner);
		await Bun.write(configPath, "tools:\n  approval:\n    task: deny\n");
		expect(
			await host.authorizeLaunch({
				tool: { name: "task", approval: "exec" },
				toolCall: { type: "toolCall", id: "launch", name: "task", arguments: {} },
				args: {},
			}),
		).toMatchObject({ allowed: false });
	});

	it("honors a folder restriction added during a tool_call hook", async () => {
		await Bun.write(configPath, YAML.stringify(policy("allow")));
		settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const tools = approvalTools(settings, tempDir.path());
		tools.runner.hasHandlers = event => event === "tool_call";
		tools.runner.emitToolCall = async () => {
			await Bun.write(configPath, YAML.stringify({ tools: { restrictedFolders: [tempDir.path()] } }));
			return undefined;
		};
		await expect(tools.executeDirect("restricted")).rejects.toThrow(/approval/i);
		expect(tools.executions()).toEqual([0, 0]);
	});

	it("rechecks a deny written while extension preflight is awaiting before the executor starts", async () => {
		await Bun.write(configPath, YAML.stringify(policy("allow")));
		settings = await Settings.loadIsolated({ cwd: tempDir.path(), agentDir });
		const tools = approvalTools(settings, tempDir.path());
		tools.runner.runToolCallPreflightBefore = async () => {
			await Bun.write(configPath, YAML.stringify(policy("deny")));
			return undefined;
		};
		await expect(tools.executeDirect("changed-during-preflight")).rejects.toThrow(/blocked by user policy/i);
		expect(tools.executions()).toEqual([0, 0]);
	});
});

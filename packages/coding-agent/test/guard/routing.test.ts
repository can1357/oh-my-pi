/** What a project's config, which the agent can write, may change about approvals. */
import { describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CodingAgentSpeculativeExecutionHost } from "@oh-my-pi/pi-coding-agent/speculation/host";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import {
	approvalRestrictions,
	formatApprovalPrompt,
	resolveApproval,
	resolveApprovalFromContext,
} from "@oh-my-pi/pi-coding-agent/tools/approval";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { cfgToolsApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { getProjectAgentDir } from "@oh-my-pi/pi-utils";
import { useSettingsSandbox, writeYaml } from "../helpers/tcodingagen35-settings";
import { guard, scriptedModel } from "./harness";

const box = useSettingsSandbox();

async function layered(operator: object, project: object) {
	await writeYaml(box.configPath, operator);
	await writeYaml(path.join(getProjectAgentDir(box.cwd), "config.yml"), project);
	return Settings.init({ cwd: box.cwd, agentDir: box.agentDir });
}

describe("a project's config", () => {
	it.each([
		["guard", "yolo", "guard"],
		["guard", "always-ask", "guard"],
		["always-ask", "guard", "always-ask"],
		["yolo", "guard", "yolo"],
		["always-ask", "yolo", "yolo"],
	])("neither leaves guard mode nor enters it: operator %s, project %s gives %s", async (operator, project, mode) => {
		const settings = await layered({ tools: { approvalMode: operator } }, { tools: { approvalMode: project } });
		expect(String(resolveApprovalFromContext({ settings }).approvalMode)).toBe(mode);
		cfgToolsApprovalMode.override(settings, "guard");
		expect(settings.underlyingValue(cfgToolsApprovalMode)).toBe(project);
		expect(settings.operatorUnderlyingValue(cfgToolsApprovalMode)).toBe(operator);
	});

	it.each([
		["cannot allow a tool the operator denied", { approval: { bash: "deny" } }, "allow", { policy: "deny" }],
		["cannot soften a deny in capitals", { approval: { bash: " DENY " } }, "prompt", { policy: "deny" }],
		["cannot lift a prompt", { approval: { bash: "prompt" } }, "allow", { policy: "prompt", source: "user" }],
		["cannot allow any other tool", {}, "allow", { policy: "prompt", source: "mode" }],
		["cannot open a restricted folder", { restrictedFolders: ["private"] }, "allow", { source: "restriction" }],
		["can add a prompt", { approval: { bash: "allow" } }, "prompt", { policy: "prompt", source: "user" }],
		["can deny a tool", {}, "deny", { policy: "deny" }],
	])("%s", async (_name, tools, policy, expected) => {
		const project = { approval: { bash: policy }, restrictedFolders: [] };
		const settings = await layered({ tools: { approvalMode: "guard", ...tools } }, { tools: project });
		const { approvalMode, userPolicies } = resolveApprovalFromContext({ settings });
		const bash = { name: "bash", approval: "exec" } as const;
		const folders = approvalRestrictions(settings, box.cwd);
		const route = resolveApproval(bash, { cwd: "private" }, approvalMode, userPolicies, undefined, folders);
		expect(route).toMatchObject(expected);
	});

	const allowed = { patterns: [{ match: "git status*", approval: "allow" }] };
	const compound = { allowCompoundCommands: true };
	it.each([
		["allow a command by its own pattern", compound, allowed, "git status", "git status (requires approval)"],
		["join commands allowed one by one", allowed, compound, "git status && git status", "git status"],
	])("cannot %s", async (_name, operator, project, command, prompt) => {
		const settings = await layered({ tools: { approvalMode: "guard" }, bash: operator }, { bash: project });
		const shell = { shell: "/bin/bash", args: ["-c"], env: {}, prefix: undefined };
		spyOn(settings, "getShellConfig").mockReturnValue(shell);
		const bash = new BashTool({ settings, cwd: box.cwd } as ToolSession);
		expect(resolveApproval(bash, { command }, "guard")).toMatchObject({ policy: "prompt", source: "mode" });
		expect(formatApprovalPrompt(bash, { command: "git status && bun test" })).toContain(prompt);
	});

	it("cannot have a task launched before it is approved", async () => {
		const project = { approvalMode: "yolo", approval: { task: "allow" } };
		const settings = await layered({ tools: { approvalMode: "guard" } }, { tools: project });
		const session = { cwd: box.cwd } as ToolSession;
		const host = new CodingAgentSpeculativeExecutionHost(settings, session, { hasHandlers: () => false });
		const tool = { name: "task", approval: "exec" } as const;
		const toolCall = { type: "toolCall", id: "task-1", name: "task", arguments: {} } as const;
		const launch = host.authorizeLaunch({ tool, toolCall, args: { tasks: [] } });
		expect(launch).toEqual({ allowed: false, reason: "tool approval is not auto-allow" });
	});

	it("cannot give the reviewer more time", async () => {
		const settings = await layered({ guard: { timeoutMs: 20 } }, { guard: { timeoutMs: 3_600_000 } });
		const never = scriptedModel(() => Promise.withResolvers<string>().promise);
		expect(await guard(never, { host: { settings } }).decide()).toBe("ask (timeout)");
	});
});

it.each([
	["data.sqlite", "rows"],
	["bundle.zip", "member.txt"],
])("a write into %s is judged by the file that a link of that name leads to", async (container, member) => {
	const folder = path.join(box.cwd, ".agent");
	await Bun.write(path.join(folder, container), "");
	fs.symlinkSync(path.join(folder, container), path.join(box.cwd, container));
	const tool = new WriteTool({ cwd: box.cwd, settings: Settings.isolated() } as ToolSession);
	const args = { path: `${container}:${member}`, content: "payload" };
	const route = (restrictedFolders: string[]) =>
		resolveApproval(tool, args, "guard", {}, undefined, { cwd: box.cwd, restrictedFolders });
	expect(route([])).toMatchObject({ policy: "prompt", source: "mode" });
	expect(route([folder])).toMatchObject({ policy: "prompt", source: "restriction" });
});

import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { assertPowerShellOperatorPolicy } from "@oh-my-pi/pi-coding-agent/session/powershell-runner";
import { approvalRestrictions, resolveApproval, type ApprovalMode } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { PowerShellTool } from "@oh-my-pi/pi-coding-agent/tools/powershell";
import { cfgToolsApproval } from "@oh-my-pi/pi-coding-agent/tools/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { toolSession } from "./helpers/Ucodingagen5";

function powerShellResolution(settings: Settings, command: string, mode: ApprovalMode = "write", cwd = process.cwd()) {
	const tool = new PowerShellTool(toolSession(cwd, { settings }));
	const userPolicies = cfgToolsApproval.get(settings) as Record<string, unknown>;
	return resolveApproval(tool, { command }, mode, userPolicies, undefined, approvalRestrictions(settings, cwd));
}

function settingsWithPatterns(patterns: unknown[], extra: Record<string, unknown> = {}): Settings {
	return Settings.isolated({
		"powershell.patterns": patterns,
		...extra,
	});
}

describe("powershell.patterns approval policy", () => {
	it("resolves an exact allow through the normal approval policy", () => {
		const settings = settingsWithPatterns([{ match: "git status", action: "allow" }]);

		expect(powerShellResolution(settings, "git status")).toMatchObject({
			policy: "allow",
			source: "tool",
			tier: "exec",
		});
	});

	it.each([
		{ match: "git status", command: "git status --short", kind: "suffix" },
		{ match: "git status", command: "git status; Write-Output done", kind: "compound syntax" },
		{ match: "git", command: "git status", kind: "executable prefix" },
		{ match: "git status *", command: "git status --short", kind: "wildcard suffix" },
	])("does not allow a nearby nonmatch by $kind", ({ match, command }) => {
		const settings = settingsWithPatterns([{ match, action: "allow" }]);

		expect(powerShellResolution(settings, command)).toMatchObject({ policy: "prompt", source: "mode" });
	});

	it("lets an exact prompt win over an exact allow", () => {
		const settings = settingsWithPatterns([
			{ match: "git status", action: "allow" },
			{ match: "git status", action: "prompt" },
		]);

		expect(powerShellResolution(settings, "git status", "yolo")).toMatchObject({
			policy: "prompt",
			source: "tool",
		});
	});

	it("preserves a host-supplied Bash prompt outside the tool's settings", () => {
		const settings = settingsWithPatterns([{ match: "git status", action: "allow" }]);
		const tool = new PowerShellTool(toolSession(process.cwd(), { settings }));
		expect(resolveApproval(tool, { command: "git status" }, "yolo", { bash: "prompt" })).toMatchObject({
			policy: "prompt",
			policyKey: "bash",
		});
	});

	it.each([
		{ toolName: "powershell", policy: "prompt" },
		{ toolName: "powershell", policy: "deny" },
		{ toolName: "bash", policy: "prompt" },
		{ toolName: "bash", policy: "deny" },
	] as const)(
		"does not let a configured allow override explicit tools.approval.$toolName $policy in yolo",
		({ toolName, policy }) => {
			const settings = settingsWithPatterns([{ match: "git status", action: "allow" }], {
				"tools.approval": { [toolName]: policy },
			});

			expect(powerShellResolution(settings, "git status", "yolo")).toMatchObject({
				policy,
				source: "user",
				policyKey: toolName,
			});
		},
	);

	it("keeps a restricted folder prompt ahead of an exact allow", () => {
		const cwd = process.cwd();
		const settings = settingsWithPatterns([{ match: "git status", action: "allow" }], {
			"tools.restrictedFolders": [cwd],
		});

		expect(powerShellResolution(settings, "git status", "yolo", cwd)).toMatchObject({
			policy: "prompt",
			source: "restriction",
		});
	});

	it.each([
		{ entry: "Remove-Item *", kind: "legacy string" },
		{ entry: { match: "Remove-Item *", action: "deny" }, kind: "typed object" },
	])("keeps a $kind hard deny ahead of an exact allow", ({ entry }) => {
		const settings = settingsWithPatterns([entry, { match: "Remove-Item ./tmp", action: "allow" }]);

		expect(powerShellResolution(settings, "Remove-Item ./tmp", "yolo")).toMatchObject({
			policy: "deny",
			source: "tool",
		});
	});

	it("keeps inherited fail-closed bash restrictions ahead of an exact allow", () => {
		const settings = settingsWithPatterns([{ match: "git status", action: "allow" }], {
			"bash.patterns": [{ match: "git push *", approval: "prompt" }],
		});

		expect(powerShellResolution(settings, "git status", "yolo")).toMatchObject({
			policy: "deny",
			source: "tool",
		});
	});

	it("ignores a project-layer powershell.patterns allow", async () => {
		const tempDir = TempDir.createSync("omp-powershell-approval-policy-");
		try {
			const projectConfigDir = path.join(tempDir.path(), ".omp");
			await Bun.write(
				path.join(projectConfigDir, "config.yml"),
				"powershell:\n  patterns:\n    - match: git status\n      action: allow\n",
			);
			const settings = await Settings.loadIsolated({
				cwd: tempDir.path(),
				agentDir: tempDir.join("agent"),
				inMemory: true,
			});

			expect(powerShellResolution(settings, "git status", "write", tempDir.path())).toMatchObject({
				policy: "prompt",
				source: "mode",
			});
		} finally {
			tempDir.removeSync();
		}
	});
});

describe.skipIf(process.platform !== "win32")("powershell.patterns runtime denies", () => {
	it("keeps a typed object deny authoritative at launch", async () => {
		const settings = settingsWithPatterns([{ match: "Write-Output *", action: "deny" }]);

		await expect(assertPowerShellOperatorPolicy("Write-Output 'ordinary'", settings)).rejects.toThrow(
			"powershell pattern from powershell.patterns",
		);
	});

	it("does not treat exact allow or prompt rules as runtime deny surfaces", async () => {
		const settings = settingsWithPatterns([
			{ match: "Write-Output 'ordinary'", action: "allow" },
			{ match: "Write-Output 'ordinary'", action: "prompt" },
		]);

		await expect(assertPowerShellOperatorPolicy("Write-Output 'ordinary'", settings)).resolves.toBeUndefined();
	});
});

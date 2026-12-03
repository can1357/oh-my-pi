import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentTool, ToolTier } from "@oh-my-pi/pi-agent-core";
import { Settings } from "../../src/config/settings";
import {
	type ApprovalMode,
	approvalCacheKeyForPath,
	approvalGrantKey,
	buildToolPermissionRequest,
} from "../../src/permissions";
import { PermissionService } from "../../src/permissions/service";
import type { PermissionRequest } from "../../src/permissions/types";
import { approvalRestrictions, type ResolvedApproval, resolveApproval } from "../../src/tools/approval";
import { clearApprovalGrants, getApprovalGrants } from "../../src/tools/approval-cache";
const tempDirs: string[] = [];

function makeTempDir(prefix = "omp-perm-parity-"): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

afterEach(() => {
	while (tempDirs.length > 0) {
		fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
	}
});

function makeSettings(agentDir: string, overrides: Record<string, unknown> = {}): Settings {
	const s = Settings.isolated(overrides);
	s.getAgentDir = () => agentDir;
	return s;
}

function bashReq(command: string, availableTools = ["bash", "read", "grep", "edit"]): PermissionRequest {
	return {
		session_id: "s-parity",
		channel: "interactive",
		subject: {
			kind: "bash",
			name: "bash",
			tier: "exec",
			command,
			shell: "/bin/bash",
		},
		args: { command },
		targets: [],
		restriction_paths: [],
		available_tools: availableTools,
		provider_safety_checks: [],
		has_ui: true,
		auto_approve: false,
		acp_bypass: false,
	};
}

describe("PermissionService bash & tool interceptor parity", () => {
	it("intercepts bash commands via bashInterceptor rules when suggested tool is available", async () => {
		const root = makeTempDir();
		const settings = makeSettings(root, {
			bashInterceptor: {
				enabled: true,
				patterns: [
					{
						pattern: "^grep\\b",
						tool: "grep",
						message: "Use the grep tool instead of bash grep.",
					},
				],
			},
		});
		const service = new PermissionService();
		const decision = await service.evaluate(bashReq("grep -rn foo src/", ["bash", "grep"]), {
			settings,
			cwd: root,
			agentDir: root,
		});
		expect(decision.action).toBe("deny");
		expect(decision.suggested_tool).toBe("grep");
		expect(decision.directions).toContain("grep tool");
	});

	it("evaluates CRITICAL_BASH_PATTERNS outside yolo and skips them in yolo", async () => {
		const root = makeTempDir();
		const writeSettings = makeSettings(root, { tools: { approvalMode: "write" } });
		const yoloSettings = makeSettings(root, { tools: { approvalMode: "yolo" } });
		const service = new PermissionService();

		const inWrite = await service.evaluate(bashReq("rm -rf /etc"), {
			settings: writeSettings,
			cwd: root,
			agentDir: root,
		});
		expect(inWrite.action).toBe("prompt");
		expect(inWrite.rule_id).toBe("builtin.bash_critical");
		expect(inWrite.prompt?.cacheable).toBe(false);

		const inYolo = await service.evaluate(bashReq("rm -rf /etc"), {
			settings: yoloSettings,
			cwd: root,
			agentDir: root,
		});
		expect(inYolo.action).toBe("approve");
	});

	it("evaluates bash.patterns allow with env stripping, compound &&, and deny on buried segments", async () => {
		const root = makeTempDir();
		const settings = makeSettings(root, {
			tools: { approvalMode: "always-ask" },
			bash: {
				allowCompoundCommands: true,
				allowedEnvVars: ["RUST_LOG"],
				patterns: [
					{ match: "cargo test*", approval: "allow" },
					{ match: "rm -rf*", approval: "deny" },
				],
			},
		});
		const service = new PermissionService();

		expect(
			(await service.evaluate(bashReq("RUST_LOG=info cargo test -p foo"), { settings, cwd: root, agentDir: root }))
				.action,
		).toBe("approve");
		expect(
			(
				await service.evaluate(bashReq("cargo test -p a && cargo test -p b"), {
					settings,
					cwd: root,
					agentDir: root,
				})
			).action,
		).toBe("approve");
		expect(
			(await service.evaluate(bashReq("cargo test && rm -rf /tmp/x"), { settings, cwd: root, agentDir: root }))
				.action,
		).toBe("deny");
	});

	it("evaluates toolInterceptor pattern and judge-backed rules", async () => {
		const root = makeTempDir();
		const settings = makeSettings(root, {
			tools: { approvalMode: "yolo" },
			toolInterceptor: {
				enabled: true,
				rules: [
					{
						tools: "eval",
						suggestedTool: "edit",
						pattern: "Bun\\.write",
						message: "Use edit instead of eval Bun.write",
					},
				],
			},
		});
		const service = new PermissionService();
		const decision = await service.evaluate(
			{
				session_id: "s-parity",
				channel: "interactive",
				subject: { kind: "tool", name: "eval", tier: "exec" },
				args: { code: 'await Bun.write("a.txt", "b")' },
				targets: [],
				restriction_paths: [],
				available_tools: ["eval", "edit"],
				provider_safety_checks: [],
				has_ui: true,
				auto_approve: false,
				acp_bypass: false,
			},
			{ settings, cwd: root, agentDir: root },
		);
		expect(decision.action).toBe("deny");
		expect(decision.suggested_tool).toBe("edit");
	});
});

describe("Differential parity: PermissionService vs legacy resolveApproval", () => {
	function makePathTool(name: string, tier: ToolTier): AgentTool {
		return {
			name,
			label: name,
			description: name,
			parameters: {} as AgentTool["parameters"],
			approval: tier,
			approvalCacheTargets: args => {
				const p = (args as { path?: string }).path;
				return p ? [approvalCacheKeyForPath(p)] : [];
			},
			execute: async () => ({ content: [{ type: "text", text: "ok" }] }),
		};
	}

	function legacyAction(resolved: ResolvedApproval): "approve" | "prompt" | "deny" {
		if (resolved.policy === "deny") return "deny";
		return resolved.policy === "prompt" ? "prompt" : "approve";
	}

	it("matches resolveApproval across modes, tiers, overrides, restricted folders, and cached grants", async () => {
		const root = makeTempDir();
		const secretDir = path.join(root, "secrets");
		const workDir = path.join(root, "work");
		fs.mkdirSync(secretDir, { recursive: true });
		fs.mkdirSync(workDir, { recursive: true });
		const normalFile = path.join(workDir, "note.txt");
		const secretFile = path.join(secretDir, "key.pem");
		fs.writeFileSync(normalFile, "ok");
		fs.writeFileSync(secretFile, "secret");

		const modes: ApprovalMode[] = ["always-ask", "always-ask-cached", "write", "yolo"];
		const tools = [makePathTool("read", "read"), makePathTool("write", "write"), makePathTool("exec_tool", "exec")];
		const service = new PermissionService();

		for (const mode of modes) {
			const settings = makeSettings(root, {
				tools: {
					approvalMode: mode,
					approval: { exec_tool: "deny" },
					restrictedFolders: [secretDir],
				},
			});
			const restrictions = approvalRestrictions(settings, root);
			const grants = getApprovalGrants(root, `s-diff-${mode}`);

			for (const tool of tools) {
				for (const targetFile of [normalFile, secretFile]) {
					const args = { path: targetFile };
					const legacy = resolveApproval(tool, args, mode, { exec_tool: "deny" }, grants, restrictions);
					const req = buildToolPermissionRequest({
						sessionId: `s-diff-${mode}`,
						tool,
						args,
						cwd: root,
						hasUI: true,
					});
					const rego = await service.evaluate(req, { settings, cwd: root, agentDir: root });
					expect(rego.action, `mode=${mode} tool=${tool.name} file=${path.basename(targetFile)}`).toBe(
						legacyAction(legacy),
					);
				}
			}
		}

		// Verify cached grant parity in always-ask-cached for both normal and restricted paths
		const cachedSettings = makeSettings(root, {
			tools: { approvalMode: "always-ask-cached", restrictedFolders: [secretDir] },
		});
		const writeTool = makePathTool("write", "write");
		const sessionId = "s-diff-cached";
		const grants = getApprovalGrants(root, sessionId);
		grants.record(approvalGrantKey("write", approvalCacheKeyForPath(normalFile)), "write", "session");
		grants.record(approvalGrantKey("write", approvalCacheKeyForPath(secretFile)), "write", "session");
		service.recordGrants(
			sessionId,
			[
				{
					scope: "session",
					key: approvalGrantKey("write", approvalCacheKeyForPath(normalFile)),
					fact: { kind: "path_tier", tier: "write", target: approvalCacheKeyForPath(normalFile) },
				},
				{
					scope: "session",
					key: approvalGrantKey("write", approvalCacheKeyForPath(secretFile)),
					fact: { kind: "path_tier", tier: "write", target: approvalCacheKeyForPath(secretFile) },
				},
			],
			cachedSettings,
			root,
		);
		const restrictions = approvalRestrictions(cachedSettings, root);
		for (const targetFile of [normalFile, secretFile]) {
			const args = { path: targetFile };
			const legacy = resolveApproval(writeTool, args, "always-ask-cached", {}, grants, restrictions);
			const req = buildToolPermissionRequest({
				sessionId,
				tool: writeTool,
				args,
				cwd: root,
				hasUI: true,
			});
			const rego = await service.evaluate(req, { settings: cachedSettings, cwd: root, agentDir: root });
			expect(rego.action, `cached file=${path.basename(targetFile)}`).toBe(legacyAction(legacy));
		}
	});

	it("keeps anonymous ApprovalGrants session entries out of Rust GrantStore and clears them on clearAllGrants", () => {
		const root = makeTempDir();
		const anonA = getApprovalGrants(root);
		const anonB = getApprovalGrants(root);
		const key = approvalGrantKey("write", path.join(root, "file.ts"));

		anonA.record(key, "write", "session");
		expect(anonA.present([key]).has(key)).toBe(true);
		expect(anonB.present([key]).has(key)).toBe(false);

		clearApprovalGrants(root);
		expect(anonA.present([key]).has(key)).toBe(false);
	});
});

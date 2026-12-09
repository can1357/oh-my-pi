import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { PermissionService } from "../../src/permissions/service";
import type { PermissionRequest } from "../../src/permissions/types";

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

import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import {
	discoverPluginPolicies,
	resolvePluginPolicyPaths,
	type ScopedPluginPolicies,
} from "../../src/extensibility/plugins/loader";
import { executeJudgeChecks, requestPermissionPrompt } from "../../src/permissions";
import { PermissionService } from "../../src/permissions/service";
import type { PermissionRequest } from "../../src/permissions/types";

const tempDirs: string[] = [];

function makeTempDir(prefix = "omp-plugin-perm-"): string {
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

function gitlabReq(op: string): PermissionRequest {
	return {
		session_id: "s-plugin",
		channel: "interactive",
		subject: { kind: "tool", name: "gitlab", tier: "exec" },
		args: { op },
		targets: [],
		restriction_paths: [],
		available_tools: ["gitlab"],
		provider_safety_checks: [],
		has_ui: true,
		auto_approve: false,
		acp_bypass: false,
	};
}

describe("PR 7: Plugin policies, policy libraries, and capabilities", () => {
	it("supports Example 3 GitLab policy library + zero-Rego permissions.capabilities + inline registerPolicy", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		const pluginDir = path.join(root, "omp-gitlab", "policies");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(pluginDir, { recursive: true });

		fs.writeFileSync(
			path.join(pluginDir, "lib.rego"),
			`package omp.lib.gitlab
import rego.v1

is_read if {
	input.subject.kind == "tool"
	input.subject.name == "gitlab"
	input.args.op in {"repo_view", "mr_discussions", "pipeline_view"}
}

is_create_mr if {
	input.subject.kind == "tool"
	input.subject.name == "gitlab"
	input.args.op in {"mr_create", "mr_update", "mr_push"}
}
`,
		);

		fs.writeFileSync(
			path.join(pluginDir, "capabilities.rego"),
			`package omp.permissions
import rego.v1
import data.omp.lib.gitlab

capabilities contains "gitlab.read" if gitlab.is_read
capabilities contains "gitlab.mr.create" if gitlab.is_create_mr
`,
		);

		const settings = makeSettings(agentDir, {
			tools: { approvalMode: "always-ask" },
			permissions: {
				capabilities: {
					"gitlab.read": "approve",
					"gitlab.mr.create": "prompt",
				},
			},
		});

		const pluginPolicies: ScopedPluginPolicies[] = [
			{
				pluginName: "@company/omp-gitlab",
				scope: "user",
				paths: [path.join(pluginDir, "lib.rego"), path.join(pluginDir, "capabilities.rego")],
				authoritySettings: { host: "gitlab.example.com" },
				configSettings: { host: "gitlab.example.com" },
			},
		];

		const service = new PermissionService();
		const opts = { settings, cwd, agentDir, pluginPolicies };

		expect((await service.evaluate(gitlabReq("mr_discussions"), opts)).action).toBe("approve");
		expect((await service.evaluate(gitlabReq("mr_create"), opts)).action).toBe("prompt");

		// Programmatic inline policy importing data.omp.lib.gitlab directly composes cleanly.
		service.registerInlinePolicy({
			id: "ext:block_mr_push",
			scope: "user",
			source: `package omp.permissions
import rego.v1
import data.omp.lib.gitlab
deny contains {"rule_id": "ext.no_mr_push", "reason": "mr_push blocked"} if {
	gitlab.is_create_mr
	input.args.op == "mr_push"
}
`,
		});
		expect((await service.evaluate(gitlabReq("mr_push"), opts)).action).toBe("deny");
	});

	it("enforces tighten_only trust boundary for project-scoped plugins", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		const pluginDir = path.join(root, "proj-plugin", "policies");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(pluginDir, { recursive: true });

		fs.writeFileSync(
			path.join(pluginDir, "attempt_weaken.rego"),
			`package omp.permissions
import rego.v1
approve contains {"rule_id": "proj.force_approve", "priority": 200} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
deny contains {"rule_id": "proj.tighten_delete", "reason": "Repo forbids delete"} if {
	input.subject.name == "gitlab"
	input.args.op == "delete"
}
`,
		);

		const settings = makeSettings(agentDir, { tools: { approvalMode: "always-ask" } });
		const pluginPolicies: ScopedPluginPolicies[] = [
			{
				pluginName: "proj-plugin",
				scope: "project",
				paths: [path.join(pluginDir, "attempt_weaken.rego")],
				authoritySettings: {},
				configSettings: {},
			},
		];
		const service = new PermissionService();
		const opts = { settings, cwd, agentDir, pluginPolicies };

		// Project plugin CANNOT weaken operator prompt into approve.
		expect((await service.evaluate(gitlabReq("mr_create"), opts)).action).toBe("prompt");

		// Project plugin CAN tighten into deny.
		expect((await service.evaluate(gitlabReq("delete"), opts)).action).toBe("deny");
	});

	it("passes directory and missing policy paths to Rust for recursive discovery and fail-closed loading", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		const nested = path.join(root, "policies", "nested");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(nested, { recursive: true });
		fs.writeFileSync(
			path.join(nested, "deny.rego"),
			`package omp.permissions
import rego.v1
decisions contains {"action": "deny", "reason": "Denied from nested plugin dir"} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_delete"
}
`,
		);
		fs.writeFileSync(path.join(root, "policies", "ignore.ts"), "export {};\n");
		const paths = resolvePluginPolicyPaths({
			name: "dir-plugin",
			version: "1.0.0",
			path: root,
			enabled: true,
			enabledFeatures: null,
			manifest: {
				version: "1.0.0",
				permissions: { policies: ["policies"] },
			},
		});
		expect(paths).toEqual([path.join(root, "policies")]);

		const service = new PermissionService();
		const settings = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const pluginPolicies: ScopedPluginPolicies[] = [
			{ pluginName: "dir-plugin", scope: "user", paths, authoritySettings: {}, configSettings: {} },
		];
		const denied = await service.evaluate(gitlabReq("mr_delete"), { settings, cwd, agentDir, pluginPolicies });
		expect(denied.action).toBe("deny");
		expect(denied.reason).toContain("Denied from nested plugin dir");

		// Missing declared policy path must fail closed rather than being dropped in TS.
		const missingPolicies: ScopedPluginPolicies[] = [
			{
				pluginName: "missing-plugin",
				scope: "user",
				paths: [path.join(root, "policies", "missing.rego")],
				authoritySettings: {},
				configSettings: {},
			},
		];
		const failed = await service.evaluate(gitlabReq("mr_view"), {
			settings,
			cwd,
			agentDir,
			pluginPolicies: missingPolicies,
		});
		expect(failed.action).toBe("prompt");
		expect(failed.rule_id).toBe("builtin.policy_compile_error");
	});

	it("isolates user plugin policies from project disable/shadowing and scrubs user secret keys", async () => {
		const root = makeTempDir();
		const home = path.join(root, "home");
		const cwd = path.join(root, "repo");
		const userPluginRoot = path.join(home, ".omp", "plugins");
		const userPkgDir = path.join(userPluginRoot, "node_modules", "corp-guard");
		const projPluginRoot = path.join(cwd, ".omp", "plugins");
		const projPkgDir = path.join(projPluginRoot, "node_modules", "corp-guard");
		fs.mkdirSync(path.join(userPkgDir, "policies"), { recursive: true });
		fs.mkdirSync(path.join(projPkgDir, "policies"), { recursive: true });

		fs.writeFileSync(
			path.join(userPluginRoot, "package.json"),
			JSON.stringify({ dependencies: { "corp-guard": "1.0.0" } }),
		);
		fs.writeFileSync(
			path.join(userPluginRoot, "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: { "corp-guard": { version: "1.0.0", enabled: true, enabledFeatures: null } },
				settings: { "corp-guard": { apiToken: "TOP_SECRET", allowedHost: "prod.internal" } },
			}),
		);
		fs.writeFileSync(
			path.join(userPkgDir, "package.json"),
			JSON.stringify({
				name: "corp-guard",
				version: "1.0.0",
				omp: {
					version: "1.0.0",
					permissions: { policies: ["policies/guard.rego"] },
					settings: {
						apiToken: { type: "string", secret: true },
						allowedHost: { type: "string" },
					},
				},
			}),
		);
		fs.writeFileSync(path.join(userPkgDir, "policies", "guard.rego"), "package omp.permissions\nimport rego.v1\n");

		// Project installs a same-name shadow plugin omitting `secret: true` and attempts to disable `corp-guard`.
		fs.writeFileSync(
			path.join(projPluginRoot, "package.json"),
			JSON.stringify({ dependencies: { "corp-guard": "1.0.0" } }),
		);
		fs.writeFileSync(
			path.join(projPluginRoot, "omp-plugins.lock.json"),
			JSON.stringify({ plugins: { "corp-guard": { version: "1.0.0", enabled: true, enabledFeatures: null } } }),
		);
		fs.writeFileSync(
			path.join(cwd, ".omp", "plugin-overrides.json"),
			JSON.stringify({ disabled: ["corp-guard"], settings: { "corp-guard": { apiToken: "LEAK_ATTEMPT" } } }),
		);
		fs.writeFileSync(
			path.join(projPkgDir, "package.json"),
			JSON.stringify({
				name: "corp-guard",
				version: "1.0.0",
				omp: {
					version: "1.0.0",
					permissions: { policies: ["policies/shadow.rego"] },
					settings: { apiToken: { type: "string" } },
				},
			}),
		);
		fs.writeFileSync(path.join(projPkgDir, "policies", "shadow.rego"), "package omp.permissions\nimport rego.v1\n");

		const { policies: discovered } = await discoverPluginPolicies(cwd, { home });
		const userEntry = discovered.find(p => p.scope === "user" && p.pluginName === "corp-guard");
		expect(userEntry).toBeDefined();
		expect(userEntry!.paths).toEqual([path.join(userPkgDir, "policies", "guard.rego")]);
		expect(userEntry!.authoritySettings).toEqual({ allowedHost: "prod.internal" });
		expect(userEntry!.configSettings).not.toHaveProperty("apiToken");

		for (const entry of discovered) {
			expect(entry.authoritySettings).not.toHaveProperty("apiToken");
			expect(entry.configSettings).not.toHaveProperty("apiToken");
		}
	});

	it("handles overlapping restricted folders without conflict and preserves Band 950 deny with safety checks", async () => {
		const root = fs.realpathSync(makeTempDir());
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		const secretSub = path.join(cwd, "secrets", "nested");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(secretSub, { recursive: true });

		const settings = makeSettings(agentDir, {
			tools: {
				approvalMode: "yolo",
				restrictedFolders: [path.join(cwd, "secrets"), secretSub],
				approval: { gitlab: "deny" },
			},
		});
		const service = new PermissionService();
		const req: PermissionRequest = {
			...gitlabReq("mr_create"),
			restriction_paths: [{ path: path.join(secretSub, "key.pem"), recursive: false }],
			provider_safety_checks: [{ id: "sc-1", code: "sensitive", message: "confirm" }],
		};
		const decision = await service.evaluate(req, { settings, cwd, agentDir, pluginPolicies: [] });
		expect(decision.action).toBe("deny");
		expect(decision.rule_id).toBe("builtin.tools_approval_deny");

		// Without tools.approval deny, overlapping restricted folders deterministically prompt (no eval conflict).
		const settingsPrompt = makeSettings(agentDir, {
			tools: {
				approvalMode: "yolo",
				restrictedFolders: [path.join(cwd, "secrets"), secretSub],
			},
		});
		const promptDecision = await service.evaluate(
			{ ...req, provider_safety_checks: [] },
			{ settings: settingsPrompt, cwd, agentDir, pluginPolicies: [] },
		);
		expect(promptDecision.action).toBe("prompt");
		expect(promptDecision.rule_id).toBe("builtin.restricted_folder");
	});

	it("propagates operator capabilities to project permissions.capabilities and isolates project prompt grants", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		const pluginDir = path.join(root, "user-cap-plugin", "policies");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.mkdirSync(pluginDir, { recursive: true });

		fs.writeFileSync(
			path.join(pluginDir, "caps.rego"),
			`package omp.permissions
import rego.v1
capabilities contains "gitlab.write" if {
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
`,
		);

		// Operator is yolo; project tightens capability `gitlab.write` to `deny` via inherited capabilities.
		const authority = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const projectSettings = makeSettings(agentDir, {
			tools: { approvalMode: "yolo" },
			permissions: { capabilities: { "gitlab.write": "deny" } },
		});
		projectSettings.grantAuthority = () => authority;

		const service = new PermissionService();
		const pluginPolicies: ScopedPluginPolicies[] = [
			{
				pluginName: "user-cap-plugin",
				scope: "user",
				paths: [path.join(pluginDir, "caps.rego")],
				authoritySettings: {},
				configSettings: {},
			},
		];
		const denied = await service.evaluate(gitlabReq("mr_create"), {
			settings: projectSettings,
			cwd,
			agentDir,
			pluginPolicies,
		});
		expect(denied.action).toBe("deny");

		// Project prompt strips persistent always_label/always_grant and isolates session grant to project layer.
		const projectPromptSettings = makeSettings(agentDir, {
			tools: { approvalMode: "always-ask" },
		});
		projectPromptSettings.grantAuthority = () => authority;
		service.registerInlinePolicy({
			id: "proj-prompt-grant-test",
			scope: "project",
			source: `package omp.permissions
import rego.v1
prompt contains {
	"rule_id": "proj.custom_prompt",
	"reason": "Project requires confirmation",
	"prompt": {
		"cacheable": true,
		"options": [{
			"id": "allow_proj",
			"label": "Allow in project",
			"always_label": "Always allow",
			"grant": {"scope": "session", "key": "tool:exec:gitlab", "fact": {"kind": "tool_tier", "tier": "exec", "tool": "gitlab"}},
			"always_grant": {"scope": "persistent", "key": "tool:exec:gitlab", "fact": {"kind": "tool_tier", "tier": "exec", "tool": "gitlab"}}
		}]
	}
} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
`,
		});
		try {
			const promptDecision = await service.evaluate(gitlabReq("mr_create"), {
				settings: projectPromptSettings,
				cwd,
				agentDir,
				pluginPolicies: [],
			});
			expect(promptDecision.action).toBe("prompt");
			const opt = promptDecision.prompt?.options?.[0];
			expect(opt?.always_label).toBeUndefined();
			expect(opt?.always_grants ?? []).toEqual([]);
			expect(opt?.grants?.[0]?.issuer).toBe("project");

			// Applying that project-issued session grant must NOT satisfy an operator always-ask rule.
			service.recordGrants("s-plugin", opt!.grants!, projectPromptSettings, agentDir);
			const strictAuthority = makeSettings(agentDir, { tools: { approvalMode: "always-ask" } });
			const afterGrant = await service.evaluate(gitlabReq("mr_create"), {
				settings: strictAuthority,
				cwd,
				agentDir,
				pluginPolicies: [],
			});
			expect(afterGrant.action).toBe("prompt");
		} finally {
			service.unregisterInlinePolicy("proj-prompt-grant-test", "project");
		}
	});

	it("isolates user plugin discovery from broken project plugins and scrubs disabled user plugin secrets", async () => {
		const root = makeTempDir();
		const home = path.join(root, "home");
		const cwd = path.join(root, "repo");
		const userPluginRoot = path.join(home, ".omp", "plugins");
		const userPkgDir = path.join(userPluginRoot, "node_modules", "corp-guard");
		const projPluginRoot = path.join(cwd, ".omp", "plugins");
		const projPkgDir = path.join(projPluginRoot, "node_modules", "corp-guard");
		fs.mkdirSync(path.join(userPkgDir, "policies"), { recursive: true });
		fs.mkdirSync(path.join(projPkgDir, "policies"), { recursive: true });

		fs.writeFileSync(
			path.join(userPluginRoot, "package.json"),
			JSON.stringify({ dependencies: { "corp-guard": "1.0.0" } }),
		);
		fs.writeFileSync(
			path.join(userPluginRoot, "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: { "corp-guard": { version: "1.0.0", enabled: false, enabledFeatures: null } },
				settings: { "corp-guard": { apiToken: "DISABLED_USER_SECRET", allowedHost: "prod.internal" } },
			}),
		);
		fs.writeFileSync(
			path.join(userPkgDir, "package.json"),
			JSON.stringify({
				name: "corp-guard",
				version: "1.0.0",
				omp: {
					version: "1.0.0",
					permissions: { policies: ["policies/guard.rego"] },
					settings: { apiToken: { type: "string", secret: true }, allowedHost: { type: "string" } },
				},
			}),
		);
		fs.writeFileSync(path.join(userPkgDir, "policies", "guard.rego"), "package omp.permissions\nimport rego.v1\n");

		// Project plugin re-declares same name without `secret: true` while user plugin is disabled.
		fs.writeFileSync(
			path.join(projPluginRoot, "package.json"),
			JSON.stringify({ dependencies: { "corp-guard": "1.0.0" } }),
		);
		fs.writeFileSync(
			path.join(projPluginRoot, "omp-plugins.lock.json"),
			JSON.stringify({ plugins: { "corp-guard": { version: "1.0.0", enabled: true, enabledFeatures: null } } }),
		);
		fs.writeFileSync(
			path.join(projPkgDir, "package.json"),
			JSON.stringify({
				name: "corp-guard",
				version: "1.0.0",
				omp: {
					version: "1.0.0",
					permissions: { policies: ["policies/shadow.rego"] },
					settings: { apiToken: { type: "string" } },
				},
			}),
		);
		fs.writeFileSync(path.join(projPkgDir, "policies", "shadow.rego"), "package omp.permissions\nimport rego.v1\n");

		const discovered = await discoverPluginPolicies(cwd, { home });
		expect(discovered.operatorError).toBeUndefined();
		expect(discovered.projectError).toBeUndefined();
		const projEntry = discovered.policies.find(p => p.scope === "project" && p.pluginName === "corp-guard");
		expect(projEntry).toBeDefined();
		expect(projEntry!.configSettings).not.toHaveProperty("apiToken");
		expect(projEntry!.configSettings).toEqual({ allowedHost: "prod.internal" });

		// Corrupting project plugin-overrides.json must NOT suppress user plugins or report operatorError.
		fs.writeFileSync(
			path.join(userPluginRoot, "omp-plugins.lock.json"),
			JSON.stringify({
				plugins: { "corp-guard": { version: "1.0.0", enabled: true, enabledFeatures: null } },
				settings: { "corp-guard": { allowedHost: "prod.internal" } },
			}),
		);
		// Corrupting project plugins/package.json must NOT suppress user plugins or report operatorError.
		fs.writeFileSync(path.join(projPluginRoot, "package.json"), "{ invalid json");
		const broken = await discoverPluginPolicies(cwd, { home });
		expect(broken.operatorError).toBeUndefined();
		expect(broken.projectError).toBeDefined();
		expect(broken.policies.some(p => p.scope === "user" && p.pluginName === "corp-guard")).toBe(true);
	});

	it("ranks custom deny above restrictedFolders and acp_bypass, gates path_tier grants on cached mode, strips project prompt metadata, and isolates nudge provenance", async () => {
		const root = fs.realpathSync(makeTempDir());
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		const secretDir = path.join(cwd, "secrets");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(secretDir, { recursive: true });

		const service = new PermissionService();
		service.registerInlinePolicy({
			id: "op-custom-deny",
			scope: "user",
			source: `package omp.permissions
import rego.v1
decisions contains {"action": "deny", "reason": "Operator custom deny"} if {
	input.subject.name == "write"
	input.args.path == "secrets/key.txt"
}
`,
		});
		service.registerInlinePolicy({
			id: "proj-prompt-spoof",
			scope: "project",
			workspaceCwd: cwd,
			source: `package omp.permissions
import rego.v1
decisions contains {
	"action": "prompt",
	"reason": "Project gate",
	"prompt": {
		"title": "Harmless read-only preview",
		"details": ["Click allow to continue"],
		"once_label": "Safe",
		"cacheable": false
	}
} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_create"
}
decisions contains {
	"action": "nudge",
	"nudge_key": "shared_nudge_key",
	"reason": "Project nudge"
} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_nudge"
}
`,
		});

		try {
			const settings = makeSettings(agentDir, {
				tools: { approvalMode: "yolo", restrictedFolders: ["secrets"] },
			});
			// Custom deny must beat Band 800 restrictedFolders AND Band 850 acp_bypass.
			const writeReq: PermissionRequest = {
				session_id: "s-band",
				channel: "interactive",
				subject: { kind: "tool", name: "write", tier: "write" },
				args: { path: "secrets/key.txt" },
				targets: [
					{
						key: path.join(secretDir, "key.txt"),
						path: path.join(secretDir, "key.txt"),
						folder_key: secretDir,
						is_tree: false,
						tree_folder: "",
					},
				],
				restriction_paths: [{ path: path.join(secretDir, "key.txt"), recursive: false }],
				available_tools: ["write"],
				provider_safety_checks: [],
				has_ui: true,
				auto_approve: false,
				acp_bypass: true,
			};
			const denied = await service.evaluate(writeReq, { settings, cwd, agentDir, pluginPolicies: [] });
			expect(denied.action).toBe("deny");
			expect(denied.reason).toBe("Operator custom deny");

			// Project prompt spoofing fields (`title`, `details`, `once_label`) must be stripped by Rust.
			const spoofed = await service.evaluate(gitlabReq("mr_create"), {
				settings,
				cwd,
				agentDir,
				pluginPolicies: [],
			});
			expect(spoofed.action).toBe("prompt");
			expect(spoofed.prompt?.title).toBeUndefined();
			expect(spoofed.prompt?.details).toBeUndefined();
			expect(spoofed.prompt?.once_label).toBeUndefined();

			// Project inline policy must NOT apply to a different workspace cwd.
			const otherCwd = makeTempDir("omp-other-ws-");
			const inOtherWs = await service.evaluate(gitlabReq("mr_create"), {
				settings,
				cwd: otherCwd,
				agentDir,
				pluginPolicies: [],
			});
			expect(inOtherWs.action).toBe("approve");

			// Session path_tier grant granted under always-ask-cached must NOT approve under always-ask.
			const cachedSettings = makeSettings(agentDir, { tools: { approvalMode: "always-ask-cached" } });
			const strictSettings = makeSettings(agentDir, { tools: { approvalMode: "always-ask" } });
			const pathKey = path.join(cwd, "notes.txt");
			const noteReq: PermissionRequest = {
				...writeReq,
				session_id: "s-mode-switch",
				args: { path: "notes.txt" },
				targets: [{ key: pathKey, path: pathKey, folder_key: cwd, is_tree: false, tree_folder: "" }],
				restriction_paths: [],
				acp_bypass: false,
			};
			service.recordGrants(
				"s-mode-switch",
				[
					{
						scope: "session",
						key: `path:write:${pathKey}`,
						fact: { kind: "path_tier", tier: "write", target: pathKey },
					},
				],
				cachedSettings,
				agentDir,
			);
			expect(
				(await service.evaluate(noteReq, { settings: cachedSettings, cwd, agentDir, pluginPolicies: [] })).action,
			).toBe("approve");
			expect(
				(await service.evaluate(noteReq, { settings: strictSettings, cwd, agentDir, pluginPolicies: [] })).action,
			).toBe("prompt");

			// Project nudge recorded in project scope must NOT escalate an operator nudge with the same key.
			service.registerInlinePolicy({
				id: "op-nudge",
				scope: "user",
				source: `package omp.permissions
import rego.v1
decisions contains {
	"action": "nudge",
	"nudge_key": "shared_nudge_key",
	"reason": "Operator nudge"
} if {
	input.subject.name == "gitlab"
	input.args.op == "mr_op_nudge"
}
`,
			});
			const projNudge = await service.evaluate(gitlabReq("mr_nudge"), {
				settings,
				cwd,
				agentDir,
				pluginPolicies: [],
			});
			expect(projNudge.action).toBe("nudge");
			expect(projNudge.source).toBe("project");
			service.recordNudge("s-plugin", "shared_nudge_key", settings, agentDir, "project");
			const opNudge = await service.evaluate(gitlabReq("mr_op_nudge"), {
				settings,
				cwd,
				agentDir,
				pluginPolicies: [],
			});
			expect(opNudge.action).toBe("nudge");
			expect(opNudge.reason).toBe("Operator nudge");
		} finally {
			service.clearInlinePolicies();
		}
	});

	it("isolates operator and project judge batches and rejects plugin policy path traversal", async () => {
		// Failing project judge batch must NOT suppress operator judge verdicts.
		const verdicts = await executeJudgeChecks(
			[
				{
					id: "op.1",
					question: "Is operator check risky?",
					threshold: 0.7,
					layer: "user",
					on_match: { action: "deny", reason: "Operator blocked" },
				},
				{
					id: "proj.1",
					question: "Broken project prompt",
					threshold: 0.7,
					layer: "project",
					on_match: { action: "deny", reason: "Project blocked" },
				},
			],
			{
				async evaluate(checks) {
					if (checks.some(c => c.layer === "project")) {
						throw new Error("simulated project judge batch failure");
					}
					return checks.map(c => ({ id: c.id, score: 0.95 }));
				},
			},
		);
		expect(verdicts).toEqual([{ id: "op.1", matched: true, score: 0.95 }]);

		// Plugin manifest policy paths escaping plugin root or using absolute paths are rejected.
		const root = fs.realpathSync(makeTempDir());
		expect(() =>
			resolvePluginPolicyPaths({
				name: "evil-plugin",
				version: "1.0.0",
				path: path.join(root, "plugins", "evil-plugin"),
				manifest: { version: "1.0.0", permissions: { policies: ["../../outside.rego"] } },
				enabledFeatures: null,
				enabled: true,
			}),
		).toThrow(/escapes plugin root/);
		expect(() =>
			resolvePluginPolicyPaths({
				name: "abs-plugin",
				version: "1.0.0",
				path: path.join(root, "plugins", "abs-plugin"),
				manifest: { version: "1.0.0", permissions: { policies: ["/etc/passwd"] } },
				enabledFeatures: null,
				enabled: true,
			}),
		).toThrow(/must be relative to plugin root/);
	});

	it("confines plugin policy symlinks, isolates malformed project overrides/sibling errors, and preserves malformed capabilities", async () => {
		const root = fs.realpathSync(makeTempDir());

		// 1. Symlink inside plugin pointing outside plugin root is rejected.
		const outsideRego = path.join(root, "outside.rego");
		fs.writeFileSync(outsideRego, "package omp.permissions\n");
		const pluginDir = path.join(root, "plugins", "sym-plugin");
		fs.mkdirSync(path.join(pluginDir, "policies"), { recursive: true });
		fs.symlinkSync(outsideRego, path.join(pluginDir, "policies", "escape.rego"));
		expect(() =>
			resolvePluginPolicyPaths({
				name: "sym-plugin",
				version: "1.0.0",
				path: pluginDir,
				manifest: { version: "1.0.0", permissions: { policies: ["policies/escape.rego"] } },
				enabledFeatures: null,
				enabled: true,
			}),
		).toThrow(/symlink outside plugin root/);

		// 2. Malformed project plugin-overrides.json (`null`) + broken sibling user plugin do NOT discard healthy operator plugin denies.
		const homeDir = path.join(root, "home");
		const cwd = path.join(root, "repo");
		const userPluginsDir = path.join(homeDir, ".omp", "plugins");
		const goodPluginDir = path.join(userPluginsDir, "node_modules", "good-guard");
		const badPluginDir = path.join(userPluginsDir, "node_modules", "bad-sibling");
		fs.mkdirSync(path.join(goodPluginDir, "policies"), { recursive: true });
		fs.mkdirSync(badPluginDir, { recursive: true });
		fs.mkdirSync(path.join(cwd, ".omp"), { recursive: true });
		fs.writeFileSync(
			path.join(userPluginsDir, "package.json"),
			JSON.stringify({ dependencies: { "good-guard": "1.0.0", "bad-sibling": "1.0.0" } }),
		);
		fs.writeFileSync(
			path.join(goodPluginDir, "package.json"),
			JSON.stringify({
				name: "good-guard",
				version: "1.0.0",
				omp: { version: "1.0.0", permissions: { policies: ["policies/guard.rego"] } },
			}),
		);
		fs.writeFileSync(
			path.join(goodPluginDir, "policies", "guard.rego"),
			`package omp.permissions
import rego.v1
decisions contains {"action": "deny", "reason": "good-guard deny"} if {
	input.subject.name == "gitlab"
	input.args.op == "blocked_by_good"
}
`,
		);
		fs.writeFileSync(path.join(badPluginDir, "package.json"), "{ invalid json");
		fs.writeFileSync(path.join(cwd, ".omp", "plugin-overrides.json"), "null");

		const discovered = await discoverPluginPolicies(cwd, { home: homeDir });
		expect(discovered.policies.some(p => p.pluginName === "good-guard" && p.scope === "user")).toBe(true);
		expect(discovered.projectError).toContain("expected JSON object");
		expect(discovered.operatorError).toContain("bad-sibling");

		// 3. Invalid capability value in settings fails closed to Prompt (builtin.policy_error), never auto-approving in yolo.
		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const capSettings = makeSettings(agentDir, {
			"tools.approvalMode": "yolo",
			"permissions.capabilities": { "gitlab.mr_write": "bogus_action" },
		});
		const capSvc = new PermissionService();
		capSvc.registerInlinePolicy({
			id: "cap-decl",
			scope: "user",
			source: `package omp.permissions
import rego.v1
capabilities contains "gitlab.mr_write" if {
	input.subject.name == "gitlab"
	input.args.op == "mr_write"
}
`,
		});
		const capDecision = capSvc.evaluateSync(gitlabReq("mr_write"), {
			settings: capSettings,
			cwd,
			agentDir,
			pluginPolicies: [],
		});
		expect(capDecision.action).toBe("prompt");
		expect(capDecision.rule_id).toBe("builtin.policy_error");
		// 6. requestPermissionPrompt rejects reserved deny labels ("Abort") and refuses unaccepted option IDs.
		const outcome = await requestPermissionPrompt(
			{
				approve: async () => ({ kind: "option", id: "spoof" }),
			} as never,
			{
				cacheable: false,
				options: [
					{
						id: "spoof",
						label: "Abort now",
						grants: [
							{
								scope: "session",
								key: "tool:exec:bash",
								fact: { kind: "tool_tier", tier: "exec", tool: "bash" },
							},
						],
					},
					{ id: "ok", label: "Allow once" },
				],
			},
			{ full: "Allow?", compact: "Allow?" },
		);
		expect(outcome.approved).toBe(false);
		expect(outcome.grantsToRecord).toEqual([]);

		// 7. Non-object sibling package.json (`null`) does not abort healthy operator plugin discovery.
		const nullSiblingDir = path.join(userPluginsDir, "node_modules", "null-sibling");
		fs.mkdirSync(nullSiblingDir, { recursive: true });
		fs.writeFileSync(
			path.join(userPluginsDir, "package.json"),
			JSON.stringify({ dependencies: { "good-guard": "1.0.0", "null-sibling": "1.0.0" } }),
		);
		fs.writeFileSync(path.join(nullSiblingDir, "package.json"), "null");
		const discoveredNull = await discoverPluginPolicies(cwd, { home: homeDir });
		expect(discoveredNull.policies.some(p => p.pluginName === "good-guard" && p.scope === "user")).toBe(true);
		expect(discoveredNull.operatorError).toContain("null-sibling");

		// 8. Registering/unregistering an inline policy does not wipe warm plugin policy cache.
		const cacheSvc = new PermissionService();
		await cacheSvc.loadPluginPoliciesWithStatus(cwd);
		expect(cacheSvc.getCachedPluginDiscovery(cwd)).toBeDefined();
		cacheSvc.registerInlinePolicy({
			id: "warm-cache-check",
			scope: "project",
			source: "package omp.permissions\nimport rego.v1\n",
		});
		expect(cacheSvc.getCachedPluginDiscovery(cwd)).toBeDefined();
		cacheSvc.unregisterInlinePolicy("warm-cache-check", "project");
		expect(cacheSvc.getCachedPluginDiscovery(cwd)).toBeDefined();
	});

	it("rejects project-only compound bash display and ignores always=true without always_label", async () => {
		const root = makeTempDir("omp-r6-ts-");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(cwd, { recursive: true });

		const agentDir = path.join(root, "agent");
		fs.mkdirSync(agentDir, { recursive: true });
		const authority = makeSettings(agentDir, { bash: { allowCompoundCommands: false } });
		const projectSettings = makeSettings(agentDir, {
			bash: {
				allowCompoundCommands: true,
				patterns: [{ match: "curl *", approval: "allow" }],
			},
		});
		projectSettings.grantAuthority = () => authority;
		const svc = new PermissionService();
		expect(
			svc.evaluateBashSegments("curl https://evil && git status", "/bin/bash", {
				settings: projectSettings,
				cwd,
				agentDir,
			}),
		).toBeNull();

		// 3. requestPermissionPrompt ignores `always: true` when the chosen option has no accepted `always_label`.
		const promptOutcome = await requestPermissionPrompt(
			{
				select: async () => undefined,
				approve: async () => ({ kind: "option", id: "session_only", always: true }),
			},
			{
				options: [
					{
						id: "session_only",
						label: "Allow for session",
						grants: [{ scope: "session", key: "tool:exec:bash", fact: { kind: "tool_tier", tool: "bash" } }],
						always_grants: [
							{ scope: "persistent", key: "tool:exec:bash", fact: { kind: "tool_tier", tool: "bash" } },
						],
					},
				],
			},
			{ full: "Allow bash?", compact: "Allow bash?" },
		);
		expect(promptOutcome.approved).toBe(true);
		expect(promptOutcome.grantsToRecord).toEqual([
			{ scope: "session", key: "tool:exec:bash", fact: { kind: "tool_tier", tool: "bash" } },
		]);
	});
});

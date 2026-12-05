import * as discoveryHelpers from "../../src/discovery/helpers";
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "../../src/config/settings";
import { PermissionService } from "../../src/permissions/service";
import type { PermissionRequest } from "../../src/permissions/types";

const tempDirs: string[] = [];

function makeTempDir(prefix = "omp-perm-test-"): string {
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

function bashRequest(
	sessionId: string,
	command: string,
	overrides: Partial<PermissionRequest> = {},
): PermissionRequest {
	return {
		session_id: sessionId,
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
		available_tools: ["bash", "read", "edit", "grep"],
		provider_safety_checks: [],
		has_ui: true,
		auto_approve: false,
		acp_bypass: false,
		...overrides,
	};
}

const OVERLAP_PLUGIN = "overlap-guard";

/** Write a project plugin the way another process would; `withPolicies` declares its policy directory. */
function writeProjectPlugin(cwd: string, withPolicies: boolean): void {
	const pluginsRoot = path.join(cwd, ".omp", "plugins");
	const packageDir = path.join(pluginsRoot, "node_modules", OVERLAP_PLUGIN);
	fs.mkdirSync(path.join(packageDir, "policies"), { recursive: true });
	fs.writeFileSync(
		path.join(pluginsRoot, "package.json"),
		JSON.stringify({ dependencies: { [OVERLAP_PLUGIN]: "1.0.0" } }),
	);
	fs.writeFileSync(
		path.join(packageDir, "policies", "guard.rego"),
		`package omp.permissions\nimport rego.v1\ndeny contains {"rule_id": "proj.overlap_guard"} if input.subject.name == "guard_tool"\n`,
	);
	const omp = withPolicies ? { version: "1.0.0", permissions: { policies: ["policies"] } } : { version: "1.0.0" };
	fs.writeFileSync(
		path.join(packageDir, "package.json"),
		JSON.stringify({ name: OVERLAP_PLUGIN, version: "1.0.0", omp }),
	);
}

describe("PermissionService (Rust-backed)", () => {
	it("evaluates Example 1: git push deny, nudge, prompt, session grant, and compaction reset", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(path.join(agentDir, "policies"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		fs.writeFileSync(
			path.join(agentDir, "policies", "git_push.rego"),
			`package omp.permissions
import rego.v1

is_git_push if {
	input.subject.kind == "bash"
	argv := bash_analysis.single.argv
	argv[0] == "git"
	argv[1] == "push"
}

has_git_push_grant if {
	some g in input.grants
	g.fact.kind == "git_push_session"
	g.fact.cwd == input.cwd
}

git_push_prompt := {
	"cacheable": false,
	"options": [{
		"id": "git_push_session",
		"label": sprintf("Allow git push in %s for this session", [input.cwd]),
		"grant": {
			"scope": "session",
			"key": sprintf("git_push:%s", [input.cwd]),
			"fact": {"kind": "git_push_session", "cwd": input.cwd},
		},
	}],
}

deny contains {
	"rule_id": "user.git_no_force_main",
	"reason": "Force-pushing to main/master is forbidden.",
	"directions": "Create a feature branch instead.",
} if {
	is_git_push
	argv := bash_analysis.single.argv
	some flag in argv
	flag in {"--force", "-f", "--force-with-lease"}
	some arg in argv
	arg in {"main", "master", "origin/main", "origin/master"}
}

approve contains {"rule_id": "user.git_push_session_granted"} if {
	is_git_push
	has_git_push_grant
}

nudge contains {
	"rule_id": "user.git_push_nudge",
	"nudge_key": "git_push_verify",
	"reason": "About to push commits.",
	"directions": "Confirm tests passed.",
	"prompt": git_push_prompt,
} if {
	is_git_push
	not has_git_push_grant
	not "git_push_verify" in input.nudges
}

prompt contains {
	"rule_id": "user.git_push_prompt",
	"reason": "Remote git push requires approval.",
	"prompt": git_push_prompt,
} if {
	is_git_push
	not has_git_push_grant
	"git_push_verify" in input.nudges
}
`,
		);

		const settings = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const service = new PermissionService();
		const opts = { settings, cwd, agentDir };

		const d1 = await service.evaluate(bashRequest("s1", "git push --force origin main"), opts);
		expect(d1.action).toBe("deny");
		expect(d1.directions).toContain("feature branch");

		const d2 = await service.evaluate(bashRequest("s1", "git push origin feat/a"), opts);
		expect(d2.action).toBe("nudge");
		expect(d2.nudge_key).toBe("git_push_verify");

		service.recordNudge("s1", "git_push_verify", settings, agentDir);
		const d3 = await service.evaluate(bashRequest("s1", "git push origin feat/a"), opts);
		expect(d3.action).toBe("prompt");
		const opt = d3.prompt?.options?.[0];
		expect(opt?.id).toBe("git_push_session");

		service.recordGrants("s1", opt!.grants!, settings, agentDir);
		const d4 = await service.evaluate(bashRequest("s1", "git push origin feat/a"), opts);
		expect(d4.action).toBe("approve");

		// Force push still denied even with session grant.
		const d5 = await service.evaluate(bashRequest("s1", "git push -f origin main"), opts);
		expect(d5.action).toBe("deny");

		// Reset session + compaction re-arms nudge.
		service.clearSession("s1", settings, agentDir);
		service.resetNudgesOnCompaction("s1", settings, agentDir);
		const d6 = await service.evaluate(bashRequest("s1", "git push origin feat/a"), opts);
		expect(d6.action).toBe("nudge");
	});

	it("evaluates Example 2: curl->read deny, sensitive path prompt, judge-backed eval nudge", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(path.join(agentDir, "policies"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		fs.writeFileSync(
			path.join(agentDir, "policies", "ex2.rego"),
			`package omp.permissions
import rego.v1

deny contains {
	"rule_id": "user.curl_use_read",
	"reason": "Direct curl fetch blocked.",
	"directions": "Use the read tool instead.",
	"suggested_tool": "read",
} if {
	input.subject.kind == "bash"
	"read" in input.available_tools
	argv := bash_analysis.single.argv
	argv[0] == "curl"
	not has_curl_write_flag(argv)
}

has_curl_write_flag(argv) if {
	some arg in argv
	arg in {"-X", "--request", "-d", "--data"}
}

prompt contains {
	"rule_id": "user.sensitive_path",
	"override": true,
	"reason": sprintf("Sensitive path access: %s", [t.path]),
	"prompt": {"cacheable": false, "options": []},
} if {
	some t in input.targets
	t.path != ""
	omp.glob_star("*/.env*", t.path)
}

judge_checks contains {
	"id": "user.eval_file_edit",
	"question": "Is this eval modifying source files on disk?",
	"threshold": 0.75,
	"on_match": {
		"action": "nudge",
		"nudge_key": "eval_prefer_edit",
		"reason": "Detected file-editing code inside eval.",
		"directions": "Use edit instead.",
		"suggested_tool": "edit",
	},
} if {
	input.subject.kind == "tool"
	input.subject.name == "eval"
	"edit" in input.available_tools
	not "eval_prefer_edit" in input.nudges
	omp.pcre_match("(open\\\\(|Bun\\\\.write)", "", object.get(input.args, "code", ""))
}
`,
		);

		const settings = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const service = new PermissionService();
		const opts = { settings, cwd, agentDir };

		const dCurl = await service.evaluate(bashRequest("s1", "curl https://example.com"), opts);
		expect(dCurl.action).toBe("deny");
		expect(dCurl.suggested_tool).toBe("read");

		const dEnv = await service.evaluate(
			{
				session_id: "s1",
				channel: "interactive",
				subject: { kind: "tool", name: "read", tier: "read" },
				args: { path: "/repo/.env.local" },
				targets: [
					{
						key: "/repo/.env.local",
						path: "/repo/.env.local",
						folder_key: "/repo/",
						is_tree: false,
						tree_folder: "",
					},
				],
				restriction_paths: [],
				available_tools: ["read"],
				provider_safety_checks: [],
				has_ui: true,
				auto_approve: false,
				acp_bypass: false,
			},
			opts,
		);
		expect(dEnv.action).toBe("prompt");
		expect(dEnv.prompt?.cacheable).toBe(false);

		const dEval = await service.evaluate(
			{
				session_id: "s1",
				channel: "interactive",
				subject: { kind: "tool", name: "eval", tier: "exec" },
				args: { code: 'await Bun.write("foo.ts", "hi")' },
				targets: [],
				restriction_paths: [],
				available_tools: ["eval", "edit"],
				provider_safety_checks: [],
				has_ui: true,
				auto_approve: false,
				acp_bypass: false,
			},
			{
				...opts,
				judge: {
					async evaluate(checks) {
						return checks.map(c => ({ id: c.id, score: 0.92 }));
					},
				},
			},
		);
		expect(dEval.action).toBe("nudge");
		expect(dEval.nudge_key).toBe("eval_prefer_edit");
		expect(dEval.suggested_tool).toBe("edit");
	});

	it("enforces operator-wins layering (tighten_only) and preserves operator deny on broken project policy", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(path.join(agentDir, "policies"), { recursive: true });
		fs.mkdirSync(path.join(cwd, ".omp", "policies"), { recursive: true });

		fs.writeFileSync(
			path.join(agentDir, "policies", "op.rego"),
			`package omp.permissions
import rego.v1
deny contains {"rule_id": "op.no_rm", "reason": "No rm"} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "rm"
}
nudge contains {"rule_id": "op.nudge_deploy", "nudge_key": "deploy", "reason": "Check deploy"} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "deploy"
}
`,
		);
		fs.writeFileSync(
			path.join(cwd, ".omp", "policies", "proj.rego"),
			`package omp.permissions
import rego.v1
approve contains {"rule_id": "proj.allow_rm", "priority": 500} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "rm"
}
prompt contains {"rule_id": "proj.prompt_deploy", "reason": "Project requires direct prompt"} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "deploy"
}
`,
		);

		const settings = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const service = new PermissionService();
		const opts = { settings, cwd, agentDir };

		// Operator deny beats project approve.
		expect((await service.evaluate(bashRequest("s1", "rm foo.txt"), opts)).action).toBe("deny");

		// Project prompt suppresses operator nudge into direct prompt.
		expect((await service.evaluate(bashRequest("s1", "deploy prod"), opts)).action).toBe("prompt");

		// Broken project policy still preserves operator deny, and fails closed to prompt on allowed calls.
		fs.writeFileSync(path.join(cwd, ".omp", "policies", "proj.rego"), "package omp.permissions\n{{{");
		service.invalidateCache();
		expect((await service.evaluate(bashRequest("s1", "rm foo.txt"), opts)).action).toBe("deny");
		const fallback = await service.evaluate(bashRequest("s1", "echo ok"), opts);
		expect(fallback.action).toBe("prompt");
		expect(fallback.rule_id).toBe("builtin.project_policy_error");
	});

	it("migrates legacy approval-cache.db into permissions.redb once and clears both on clearAllGrants", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		const legacyDbPath = path.join(agentDir, "approval-cache.db");
		const db = new Database(legacyDbPath);
		db.run("CREATE TABLE grants (key TEXT PRIMARY KEY, tool TEXT NOT NULL, created_at INTEGER NOT NULL)");
		db.run("INSERT INTO grants (key, tool, created_at) VALUES (?, ?, ?)", [
			"read\0/tmp/migrated.ts",
			"read",
			Date.now(),
		]);
		db.close();

		const settings = makeSettings(agentDir, { tools: { approvalMode: "always-ask-cached" } });
		const service = new PermissionService();
		const grants = service.listGrants("s1", settings, agentDir);
		expect(grants).toHaveLength(1);
		expect(grants[0]?.key).toBe("read\0/tmp/migrated.ts");
		expect(fs.existsSync(path.join(agentDir, "permissions.redb"))).toBe(true);

		// Verify always-ask-cached approves the migrated target.
		const dec = await service.evaluate(
			{
				session_id: "s1",
				channel: "interactive",
				subject: { kind: "tool", name: "read", tier: "read" },
				args: { path: "/tmp/migrated.ts" },
				targets: [
					{
						key: "/tmp/migrated.ts",
						path: "/tmp/migrated.ts",
						folder_key: "/tmp/",
						is_tree: false,
						tree_folder: "",
					},
				],
				restriction_paths: [],
				available_tools: ["read"],
				provider_safety_checks: [],
				has_ui: true,
				auto_approve: false,
				acp_bypass: false,
			},
			{ settings, cwd, agentDir },
		);
		expect(dec.action).toBe("approve");

		// clearAllGrants wipes both permissions.redb and legacy approval-cache.db rows.
		service.clearAllGrants(agentDir);
		expect(service.listGrants("s1", settings, agentDir)).toHaveLength(0);
		const dbCheck = new Database(legacyDbPath, { readonly: true });
		const remaining = dbCheck.query<{ c: number }, []>("SELECT COUNT(*) AS c FROM grants").get();
		dbCheck.close();
		expect(remaining?.c).toBe(0);
	});

	it("forces uncacheable prompt on provider_safety_checks even in yolo", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		const settings = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const service = new PermissionService();
		const dec = await service.evaluate(
			bashRequest("s1", "echo hi", { provider_safety_checks: [{ id: "sc1", code: "risk" }] }),
			{ settings, cwd, agentDir },
		);
		expect(dec.action).toBe("prompt");
		expect(dec.prompt?.cacheable).toBe(false);
		expect(dec.prompt?.options).toEqual([]);
	});

	it("explains against the same snapshot options evaluation applies", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		const service = new PermissionService();
		const settings = makeSettings(agentDir, { tools: { approvalMode: "yolo" } });
		const opts = { settings, cwd, agentDir, approvalModeOverride: "always-ask" as const };
		const request = bashRequest("s-explain", "echo hi");
		expect((await service.evaluate(request, opts)).action).toBe("prompt");
		expect((await service.explain(request, opts)).decision.action).toBe("prompt");
	});

	it("revalidates an overlapping load's discovery before returning it after an invalidation", async () => {
		const root = makeTempDir();
		const cwd = path.join(root, "repo");
		fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
		writeProjectPlugin(cwd, false);

		const service = new PermissionService();
		const original = discoveryHelpers.resolveActiveProjectRegistryPath;
		let calls = 0;
		const spy = vi.spyOn(discoveryHelpers, "resolveActiveProjectRegistryPath").mockImplementation(async dir => {
			const result = await original(dir);
			if (++calls === 1) {
				// An invalidation lets an overlapping load publish first; another process then activates the
				// plugin's policies before this load resumes.
				service.invalidateCache();
				await service.loadPluginPoliciesWithStatus(cwd);
				writeProjectPlugin(cwd, true);
			}
			return result;
		});
		try {
			const result = await service.loadPluginPoliciesWithStatus(cwd);
			expect(result.policies.map(p => p.pluginName)).toContain(OVERLAP_PLUGIN);
		} finally {
			spy.mockRestore();
		}
	});

	it("applies built-in bash capabilities via permissions.capabilities without custom Rego", async () => {
		const root = makeTempDir();
		const agentDir = path.join(root, "agent");
		const cwd = path.join(root, "repo");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });

		const service = new PermissionService();
		const settings = makeSettings(agentDir, {
			tools: { approvalMode: "always-ask" },
			permissions: {
				capabilities: {
					"builtin.read": "approve",
					"git.destructive": "deny",
					"k8s.read": "prompt",
					"k8s.secrets": "deny",
				},
			},
		});
		const opts = { settings, cwd, agentDir };

		expect((await service.evaluate(bashRequest("s-cap-ts", "git status -sb"), opts)).action).toBe("approve");
		expect((await service.evaluate(bashRequest("s-cap-ts", "ls -la src"), opts)).action).toBe("approve");
		expect((await service.evaluate(bashRequest("s-cap-ts", "git reset --hard HEAD"), opts)).action).toBe("deny");
		expect((await service.evaluate(bashRequest("s-cap-ts", "git -c core.sshCommand=evil status"), opts)).action).toBe(
			"prompt",
		);
		expect((await service.evaluate(bashRequest("s-cap-ts", "kubectl -n prod get pods"), opts)).action).toBe("prompt");
		expect((await service.evaluate(bashRequest("s-cap-ts", "kubectl -n prod get secrets"), opts)).action).toBe(
			"deny",
		);
	});
});

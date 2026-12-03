import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	checkRegoPolicySchema,
	isPermissionPublicUrl,
	NativePermissionRuntime,
	normalizePermissionPath,
	validateRegoPolicy,
} from "../native/index";

describe("NativePermissionRuntime", () => {
	it("validates Rego modules and returns package path", () => {
		expect(validateRegoPolicy("ok.rego", "package omp.permissions\nimport rego.v1\n")).toBe("data.omp.permissions");
		expect(() => validateRegoPolicy("bad.rego", "package omp.permissions\n{{{")).toThrow();
		expect(JSON.parse(checkRegoPolicySchema("ok.rego", "package omp.permissions\nimport rego.v1\n"))).toEqual([]);
	});

	it("classifies public vs private URLs and normalizes paths", () => {
		expect(isPermissionPublicUrl("https://docs.rs/redb")).toBe(true);
		expect(isPermissionPublicUrl("http://127.0.0.1:8080")).toBe(false);
		expect(isPermissionPublicUrl("http://localhost:3000")).toBe(false);
		expect(isPermissionPublicUrl("http://[::1]:8080")).toBe(false);

		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-perm-path-"));
		try {
			const missing = path.join(tmp, "does-not-exist", "file.ts");
			const norm = normalizePermissionPath(missing, true);
			expect(norm.endsWith(path.join("does-not-exist", "file.ts"))).toBe(true);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("evaluates custom Rego policies, persists redb grants, and resets nudges on compaction", () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-perm-rt-"));
		const agentDir = path.join(tmp, "agent");
		const cwd = path.join(tmp, "repo");
		fs.mkdirSync(path.join(agentDir, "policies"), { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		fs.writeFileSync(
			path.join(agentDir, "policies", "push.rego"),
			`package omp.permissions
import rego.v1
nudge contains {
	"rule_id": "user.nudge_push",
	"nudge_key": "push_once",
	"reason": "Confirm before pushing",
	"directions": "Run tests first",
} if {
	input.subject.kind == "bash"
	bash_analysis.single.argv[0] == "git"
	bash_analysis.single.argv[1] == "push"
	not "push_once" in input.nudges
}
`,
		);
		try {
			const rt = new NativePermissionRuntime(agentDir);
			const snapshot = JSON.stringify({
				agent_dir: agentDir,
				cwd,
				home_dir: os.homedir(),
				operator_policy_paths: [],
				plugin_policies: [],
				inline_modules: [],
				execution_timeout_ms: 50,
				authority: { approval_mode: "always-ask" },
				config: { approval_mode: "always-ask" },
			});
			const request = JSON.stringify({
				session_id: "s1",
				channel: "interactive",
				subject: {
					kind: "bash",
					name: "bash",
					tier: "exec",
					command: "git push origin feat",
					shell: "/bin/bash",
				},
				args: { command: "git push origin feat" },
				available_tools: ["read"],
				has_ui: true,
			});

			const d1 = JSON.parse(rt.evaluate(request, snapshot));
			expect(d1.action).toBe("nudge");
			expect(d1.nudge_key).toBe("push_once");

			rt.recordNudge("s1", "push_once");
			const d2 = JSON.parse(rt.evaluate(request, snapshot));
			expect(d2.action).toBe("prompt");

			rt.resetNudgesOnCompaction("s1");
			const d3 = JSON.parse(rt.evaluate(request, snapshot));
			expect(d3.action).toBe("nudge");

			// Persist a grant into permissions.redb and verify a fresh runtime reads it.
			rt.recordGrant(
				"s1",
				JSON.stringify({
					scope: "persistent",
					key: "read\0/tmp/demo.ts",
					fact: { kind: "path_tier", tier: "read", target: "/tmp/demo.ts" },
				}),
			);
			const rt2 = new NativePermissionRuntime(agentDir);
			const grants = JSON.parse(rt2.listGrants("other-session"));
			expect(grants).toHaveLength(1);
			expect(grants[0].key).toBe("read\0/tmp/demo.ts");
			expect(rt2.hasGrants("other-session", ["read\0/tmp/demo.ts", "missing"])).toEqual(["read\0/tmp/demo.ts"]);

			rt2.clearAllGrants();
			expect(JSON.parse(rt.listGrants("s1"))).toHaveLength(0);
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("supports async evaluation and grant mutations off the JS thread", async () => {
		const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "omp-perm-async-"));
		const agentDir = path.join(tmp, "agent");
		const cwd = path.join(tmp, "repo");
		fs.mkdirSync(agentDir, { recursive: true });
		fs.mkdirSync(cwd, { recursive: true });
		try {
			const rt = new NativePermissionRuntime(agentDir);
			const snapshot = JSON.stringify({
				agent_dir: agentDir,
				cwd,
				home_dir: os.homedir(),
				operator_policy_paths: [],
				plugin_policies: [],
				inline_modules: [],
				execution_timeout_ms: 50,
				authority: { approval_mode: "yolo" },
				config: { approval_mode: "yolo" },
			});
			const request = JSON.stringify({
				session_id: "s-async",
				channel: "interactive",
				subject: { kind: "tool", name: "read", tier: "read" },
				args: { path: "README.md" },
				available_tools: ["read"],
				has_ui: true,
			});

			const decision = JSON.parse(await rt.evaluateAsync(request, snapshot));
			expect(decision.action).toBe("approve");

			await rt.recordGrantAsync(
				"s-async",
				JSON.stringify({
					scope: "persistent",
					key: "async\0key",
					fact: { kind: "path_tier", tier: "read", target: "/tmp/async" },
				}),
			);
			expect(rt.hasGrants("s-async", ["async\0key", "nope"])).toEqual(["async\0key"]);
			expect(await rt.revokeGrantAsync("s-async", "persistent", "async\0key")).toBe(true);
			expect(rt.hasGrants("s-async", ["async\0key"])).toEqual([]);
			await rt.clearAllGrantsAsync();
		} finally {
			fs.rmSync(tmp, { recursive: true, force: true });
		}
	});
});

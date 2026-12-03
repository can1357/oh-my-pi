import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { TempDir } from "@oh-my-pi/pi-utils";
import { YAML } from "bun";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	type CfgAppliedChange,
	type CfgChangeRequest,
	CfgProtocolHandler,
	setCfgApprovalHost,
} from "@oh-my-pi/pi-coding-agent/internal-urls/cfg-protocol";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { permissionService } from "@oh-my-pi/pi-coding-agent/permissions";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { cfgAdvisorEnabled, cfgAdvisorSyncBacklog } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { cfgEditFuzzyMatch } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { cfgBashPatterns } from "@oh-my-pi/pi-coding-agent/exec/settings";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { cfgSearxngEndpoint } from "@oh-my-pi/pi-coding-agent/web/settings";
import type { InternalWriteResult } from "@oh-my-pi/pi-coding-agent/internal-urls/types";

function sessionWith(settings: Settings, caller: Partial<ToolSession> = {}): ToolSession {
	return { settings, hasUI: true, settingsApproval: true, taskDepth: 0, ...caller } as unknown as ToolSession;
}

const handler = new CfgProtocolHandler();
const read = (url: string, settings: Settings) =>
	handler.resolve(parseInternalUrl(url), { session: sessionWith(settings) });
const write = (url: string, content: string, settings: Settings, caller?: Partial<ToolSession>) =>
	handler.write(parseInternalUrl(url), content, { session: sessionWith(settings, caller) });
const textOf = (result: InternalWriteResult) => (result.content[0]?.type === "text" ? result.content[0].text : "");

function captureApproval(settings: Settings, answer: "once" | "session" = "once", asked: CfgChangeRequest[] = []) {
	setCfgApprovalHost({
		approve: async request => (asked.push(request), answer),
		applied: () => {},
		persistentSettings: settings,
	});
	return asked;
}

describe("CfgProtocolHandler", () => {
	afterEach(() => {
		vi.restoreAllMocks();
		setCfgApprovalHost(null);
	});

	it("lists a namespace relative to its prefix and a setting with its source", async () => {
		const settings = Settings.isolated({ "advisor.syncBacklog": "3" });

		const namespace = await read("cfg://advisor", settings);
		expect(namespace.content).toContain('syncBacklog: "3"  # off|1|3|5|strict · default "off"');
		expect(namespace.content).not.toContain("advisor:");
		expect(namespace.details?.cfg).toMatchObject({ path: "advisor", modified: 1 });

		const leaf = await read("cfg://Advisor.SyncBacklog", settings);
		expect(leaf.content).toStartWith('advisor.syncBacklog: "3"');
		expect(leaf.content).toContain("source: session override");
	});

	it("redacts credential values", async () => {
		const settings = Settings.isolated({ "auth.broker.token": "sekrit" });
		const resource = await read("cfg://auth", settings);
		expect(resource.content).toContain("token: <redacted>");
		expect(resource.content).not.toContain("sekrit");
	});

	it("refuses writes when no host can ask the user", async () => {
		const settings = Settings.isolated();
		await expect(write("cfg://advisor/enabled", "true", settings)).rejects.toThrow("requires user approval");
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);
	});

	it("refuses subagent and headless writes without prompting the user", async () => {
		const settings = Settings.isolated();
		const asked = captureApproval(settings);

		await expect(write("cfg://advisor/enabled", "true", settings, { taskDepth: 1 })).rejects.toThrow(
			"Subagents cannot change settings",
		);
		await expect(write("cfg://advisor/enabled/save", "true", settings, { settingsApproval: false })).rejects.toThrow(
			"no interactive UI",
		);
		expect(asked).toEqual([]);
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);
	});

	it("applies a session change only after approval and leaves disk untouched", async () => {
		const settings = Settings.isolated();
		const persistent = Settings.isolated();
		const asked: CfgChangeRequest[] = [];
		const applied: CfgAppliedChange[] = [];
		let allow = false;
		setCfgApprovalHost({
			approve: async request => (asked.push(request), allow ? "once" : "deny"),
			applied: change => applied.push(change),
			persistentSettings: persistent,
		});

		const declined = await write("cfg://advisor/enabled", "true", settings);
		expect(declined.details?.cfg?.outcome).toBe("declined");
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);
		expect(applied).toEqual([]);

		allow = true;
		const result = await write("cfg://advisor/enabled", "true", settings);
		expect(result.details?.cfg?.outcome).toBe("applied");
		expect(textOf(result)).toContain("cfg://advisor/enabled/save");
		// The host must learn about the change to start components (e.g. the advisor) that read it once.
		expect(applied).toEqual([{ path: "advisor.enabled", value: true, settings, save: false }]);
		expect(cfgAdvisorEnabled.get(settings)).toBe(true);
		expect(cfgAdvisorEnabled.isConfigured(persistent)).toBe(false);
		expect(asked).toEqual([
			{ path: "advisor.enabled", previous: "false", value: "true", save: false },
			{ path: "advisor.enabled", previous: "false", value: "true", save: false },
		]);
	});

	it("stops asking for the rest of the session once the user allows it always", async () => {
		const settings = Settings.isolated();
		const asked = captureApproval(settings, "session");
		const inSession = (sessionId: string) => ({ getSessionId: () => sessionId });

		await write("cfg://advisor/enabled", "true", settings, inSession("a"));
		await write("cfg://advisor/syncBacklog", '"3"', settings, inSession("a"));
		expect(cfgAdvisorSyncBacklog.get(settings)).toBe("3");
		expect(asked.map(request => request.path)).toEqual(["advisor.enabled"]);

		// A session-change grant does not cover persisting to config.yml ...
		await write("cfg://advisor/syncBacklog/save", '"5"', settings, inSession("a"));
		// ... but the grant given on the save prompt covers later saves.
		await write("cfg://advisor/enabled/save", "false", settings, inSession("a"));
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);
		// Nor does any grant carry over to another session.
		await write("cfg://advisor/syncBacklog", '"1"', settings, inSession("b"));
		expect(asked.map(request => [request.path, request.save])).toEqual([
			["advisor.enabled", false],
			["advisor.syncBacklog", true],
			["advisor.syncBacklog", false],
		]);
	});

	it("fails an unanswered write without changing anything and asks again next time", async () => {
		const settings = Settings.isolated();
		let answer: "timeout" | "once" = "timeout";
		setCfgApprovalHost({ approve: async () => answer, applied: () => {}, persistentSettings: settings });

		await expect(write("cfg://advisor/enabled", "true", settings)).rejects.toThrow();
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);

		answer = "once";
		const retried = await write("cfg://advisor/enabled", "true", settings);
		expect(retried.details?.cfg?.outcome).toBe("applied");
	});

	it("refuses a session change an environment variable overrides without asking the user", async () => {
		const settings = Settings.isolated();
		const asked = captureApproval(Settings.isolated());
		const previous = Bun.env.PI_EDIT_FUZZY;
		Bun.env.PI_EDIT_FUZZY = "1";
		try {
			await expect(write("cfg://edit/fuzzyMatch", "false", settings)).rejects.toThrow("PI_EDIT_FUZZY");
			expect(asked).toEqual([]);
			expect(cfgEditFuzzyMatch.provenance(settings)).toBe("env");
			expect(cfgEditFuzzyMatch.get(settings)).toBe(true);
		} finally {
			if (previous === undefined) delete Bun.env.PI_EDIT_FUZZY;
			else Bun.env.PI_EDIT_FUZZY = previous;
		}
	});

	it("asks normally for writes a fallback environment variable only defaults", async () => {
		const settings = Settings.isolated();
		const asked = captureApproval(settings);
		const previous = Bun.env.SEARXNG_ENDPOINT;
		Bun.env.SEARXNG_ENDPOINT = "http://env.example";
		try {
			const session = await write("cfg://searxng/endpoint", '"http://session.example"', settings);
			expect(session.details?.cfg).toMatchObject({ outcome: "applied" });
			expect(cfgSearxngEndpoint.get(settings)).toBe("http://session.example");

			await write("cfg://searxng/endpoint/save", '"http://saved.example"', settings);
			expect(cfgSearxngEndpoint.get(settings)).toBe("http://saved.example");
			expect(asked).toHaveLength(2);
			expect(asked.map(request => request.shadowedBy)).toEqual([undefined, undefined]);
		} finally {
			if (previous === undefined) delete Bun.env.SEARXNG_ENDPOINT;
			else Bun.env.SEARXNG_ENDPOINT = previous;
		}
	});

	it("writes a record as a patch naming only the entries it changes", async () => {
		const settings = Settings.isolated();
		cfgModelRoles.set(settings, { default: "anthropic/a", smol: "anthropic/s" });
		const asked = captureApproval(settings);

		const session = await write("cfg://modelRoles", '{"plan":"anthropic/p"}', settings);
		expect(asked[0]).toMatchObject({ previous: '{"plan":null}', value: '{"plan":"anthropic/p"}' });
		expect(session.details?.cfg?.effective).toBeUndefined();
		expect(cfgModelRoles.get(settings)).toEqual({ default: "anthropic/a", smol: "anthropic/s", plan: "anthropic/p" });

		// The restore patch the result offers drops the session-only entry again.
		await write("cfg://modelRoles", '{"plan":null}', settings);
		expect(cfgModelRoles.get(settings)).toEqual({ default: "anthropic/a", smol: "anthropic/s" });

		// A session override cannot remove an entry the config supplies, so the user is not asked.
		await expect(write("cfg://modelRoles", '{"smol":null}', settings)).rejects.toThrow("cfg://modelRoles/save");
		expect(asked).toHaveLength(2);

		const saved = await write("cfg://modelRoles/save", '{"smol":null,"plan":"anthropic/c"}', settings);
		expect(saved.details?.cfg?.previous).toBe('{"smol":"anthropic/s","plan":null}');
		expect(cfgModelRoles.get(settings)).toEqual({ default: "anthropic/a", plan: "anthropic/c" });
		// The global config kept the entry the patch did not name.
		cfgModelRoles.clearOverride(settings);
		expect(cfgModelRoles.get(settings)).toEqual({ default: "anthropic/a", plan: "anthropic/c" });
	});

	it("reports a saved value a project layer still overrides", async () => {
		const settings = Settings.isolated();
		settings.setProjectModelRole("default", "anthropic/project");
		const asked = captureApproval(settings);

		const shadowed = await write("cfg://modelRoles/save", '{"default":"anthropic/global"}', settings);
		expect(asked[0]?.shadowedBy).toContain("project config");
		expect(shadowed.details?.cfg?.effective).toContain("anthropic/project");
		expect(textOf(shadowed)).toContain("project config takes precedence");

		// A key the project layer does not set applies despite the layer owning the record.
		const applied = await write("cfg://modelRoles/save", '{"smol":"anthropic/global"}', settings);
		expect(asked[1]?.shadowedBy).toBeUndefined();
		expect(applied.details?.cfg?.effective).toBeUndefined();

		// Replacing a key the global config supplies is not shadowed, though the project layer owns the record.
		await write("cfg://modelRoles/save", '{"smol":"anthropic/next"}', settings);
		expect(asked[2]?.shadowedBy).toBeUndefined();
		expect(cfgModelRoles.get(settings)).toMatchObject({ default: "anthropic/project", smol: "anthropic/next" });
	});

	it("reports a saved bash.patterns list as applied under project rules that prepend to it", async () => {
		await using dir = TempDir.createSync("omp-cfg-merged-list-");
		const agentDir = path.join(dir.path(), "agent");
		const projectDir = path.join(dir.path(), "project");
		const resetDir = path.join(dir.path(), "reset");
		await Bun.write(
			path.join(projectDir, ".omp", "config.yml"),
			YAML.stringify({ bash: { patterns: [{ match: "make *", approval: "allow" }] } }),
		);
		await Bun.write(path.join(resetDir, ".omp", "config.yml"), YAML.stringify({ bash: { patterns: [] } }));
		const asked: CfgChangeRequest[] = [];
		const approveAll = (settings: Settings) => captureApproval(settings, "once", asked);

		const settings = await Settings.loadIsolated({ cwd: projectDir, agentDir });
		approveAll(settings);
		const saved = await write("cfg://bash/patterns/save", '[{"match":"git *","approval":"allow"}]', settings);
		expect(asked[0]?.shadowedBy).toBeUndefined();
		expect(saved.details?.cfg?.effective).toBeUndefined();
		expect(textOf(saved)).not.toContain("Effective value is still");
		expect(cfgBashPatterns.get(settings)).toEqual([
			{ match: "make *", approval: "allow" },
			{ match: "git *", approval: "allow" },
		]);

		// A project `[]` resets the list, so the saved global rules do not take effect there.
		const reset = await Settings.loadIsolated({ cwd: resetDir, agentDir });
		approveAll(reset);
		const shadowed = await write("cfg://bash/patterns/save", '[{"match":"ls *","approval":"allow"}]', reset);
		expect(asked[1]?.shadowedBy).toContain("project config");
		expect(textOf(shadowed)).toContain("project config takes precedence");
		expect(cfgBashPatterns.get(reset)).toEqual([]);
	});

	it("persists /save writes to the host settings and mirrors them into a separate session instance", async () => {
		const settings = Settings.isolated();
		const persistent = Settings.isolated();
		const applied: Settings[] = [];
		setCfgApprovalHost({
			approve: async () => "once",
			applied: change => applied.push(change.settings),
			persistentSettings: persistent,
		});

		await write("cfg://advisor/syncBacklog/save", '"5"', settings);
		expect(cfgAdvisorSyncBacklog.get(persistent)).toBe("5");
		expect(cfgAdvisorSyncBacklog.provenance(persistent)).toBe("global");
		expect(cfgAdvisorSyncBacklog.get(settings)).toBe("5");
		expect(applied).toHaveLength(2);
		expect(applied[0]).toBe(persistent);
		expect(applied[1]).toBe(settings);
	});

	it("rejects namespace targets and values outside the schema before asking", async () => {
		const settings = Settings.isolated();
		const asked = captureApproval(settings);

		await expect(write("cfg://advisor", "true", settings)).rejects.toThrow("is a namespace");
		await expect(write("cfg://advisor/syncBacklog", "7", settings)).rejects.toThrow("Valid values: off, 1, 3, 5");
		await expect(write("cfg://advisr/enabled", "true", settings)).rejects.toThrow("Similar: advisor.enabled");
		expect(asked).toEqual([]);
	});

	it("routes custom session options through policyOptions sanitized, fails closed on invalid session answer, and revokes custom grant keys + anonymous nudges on host reset", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cfg-custom-"));
		const policyPath = path.join(dir, "cfg.rego");
		try {
			fs.writeFileSync(
				policyPath,
				`package omp.permissions
import rego.v1

approve contains {"rule_id": "test.custom_cfg_granted"} if {
	some g in input.grants
	g.key == "custom_non_cfg_key"
}

nudge contains {
	"rule_id": "test.cfg_nudge",
	"nudge_key": "cfg_anon_nudge",
	"reason": "Think before changing cfg",
} if {
	input.subject.kind == "cfg"
	input.subject.cfg_key == "advisor.syncBacklog"
	not "cfg_anon_nudge" in input.nudges
}

prompt contains {
	"rule_id": "test.custom_cfg_prompt",
	"reason": "Custom\\t\\u001b[31mreason\\u001b[0m",
	"prompt": {
		"once_label": "Once\\n\\t\\u001b[32mOK\\u001b[0m",
		"options": [{
			"id": "session",
			"label": "Allow custom\\n\\t\\u001b[33moption\\u001b[0m",
			"grant": {"scope": "session", "key": "custom_non_cfg_key", "fact": {"kind": "custom"}}
		}]
	}
} if {
	input.subject.kind == "cfg"
	input.subject.cfg_key == "advisor.enabled"
}
`,
			);
			const settings = Settings.isolated({ "permissions.policies": [policyPath] });
			settings.getAgentDir = () => dir;

			const asked: CfgChangeRequest[] = [];
			let nextAnswer: "session" | { kind: "option"; id: string } = "session";
			setCfgApprovalHost({
				approve: async req => {
					asked.push(req);
					return nextAnswer;
				},
				applied: () => {},
				persistentSettings: settings,
			});

			// 1. Custom `id: "session"` does NOT become built-in `sessionOpt`, so `allowSession: false`, label is preserved sanitized, and returning `"session"` fails closed!
			const denied = await write("cfg://advisor/enabled", "true", settings, { getSessionId: () => "s-custom" });
			expect(denied.details?.cfg?.outcome).toBe("declined");
			expect(cfgAdvisorEnabled.get(settings)).toBe(false);
			expect(asked[0]?.allowSession).toBe(false);
			expect(asked[0]?.policyOptions).toEqual([{ id: "session", label: "Allow custom option" }]);
			expect(asked[0]?.onceLabel).toBe("Once OK");
			expect(asked[0]?.reason).toBe("Custom   reason");

			// 2. Selecting `{ kind: "option", id: "session" }` records `custom_non_cfg_key` grant for session `s-custom`.
			nextAnswer = { kind: "option", id: "session" };
			const approved = await write("cfg://advisor/enabled", "true", settings, { getSessionId: () => "s-custom" });
			expect(approved.details?.cfg?.outcome).toBe("applied");
			expect(permissionService.listGrants("s-custom", settings, dir).some(g => g.key === "custom_non_cfg_key")).toBe(
				true,
			);

			// 3. Anonymous nudge on `__cfg_anonymous__` records nudge, and `setCfgApprovalHost(null)` clears BOTH `custom_non_cfg_key` and `__cfg_anonymous__` nudges!
			await expect(write("cfg://advisor/syncBacklog", '"1"', settings)).rejects.toThrow("[Permission nudge]");
			setCfgApprovalHost(null);
			expect(permissionService.listGrants("s-custom", settings, dir).some(g => g.key === "custom_non_cfg_key")).toBe(
				false,
			);
			setCfgApprovalHost({
				approve: async () => "once",
				applied: () => {},
				persistentSettings: settings,
			});
			// After reset, the anonymous nudge fires again rather than escalating to prompt!
			await expect(write("cfg://advisor/syncBacklog", '"1"', settings)).rejects.toThrow("[Permission nudge]");
		} finally {
			setCfgApprovalHost(null);
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});

	it("blocks policy-approved writes after caller abort or host teardown during evaluate()", async () => {
		const settings = Settings.isolated({ "advisor.enabled": false });

		// 1. Caller aborts while permissionService.evaluate() is in flight.
		const evalGate1 = Promise.withResolvers<void>();
		const evalStarted1 = Promise.withResolvers<void>();
		const spy1 = vi.spyOn(permissionService, "evaluate").mockImplementation(async () => {
			evalStarted1.resolve();
			await evalGate1.promise;
			return { action: "approve", source: "user", rule_id: "test.auto_approve" };
		});
		setCfgApprovalHost({ approve: async () => "once", applied: () => {}, persistentSettings: settings });
		const abort1 = new AbortController();
		const pending1 = handler.write(parseInternalUrl("cfg://advisor/enabled"), "true", {
			session: sessionWith(settings, { getSessionId: () => "s-abort" }),
			signal: abort1.signal,
		});
		await evalStarted1.promise;
		abort1.abort(new Error("cancelled"));
		evalGate1.resolve();
		const res1 = await pending1;
		expect(res1.details?.cfg?.outcome).toBe("declined");
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);
		spy1.mockRestore();

		// 2. Host tears down (setCfgApprovalHost(null)) while permissionService.evaluate() is in flight.
		const evalGate2 = Promise.withResolvers<void>();
		const evalStarted2 = Promise.withResolvers<void>();
		const spy2 = vi.spyOn(permissionService, "evaluate").mockImplementation(async () => {
			evalStarted2.resolve();
			await evalGate2.promise;
			return { action: "approve", source: "user", rule_id: "test.auto_approve" };
		});
		setCfgApprovalHost({ approve: async () => "once", applied: () => {}, persistentSettings: settings });
		const pending2 = write("cfg://advisor/enabled", "true", settings, { getSessionId: () => "s-teardown" });
		await evalStarted2.promise;
		setCfgApprovalHost(null);
		evalGate2.resolve();
		const res2 = await pending2;
		expect(res2.details?.cfg?.outcome).toBe("declined");
		expect(cfgAdvisorEnabled.get(settings)).toBe(false);
		spy2.mockRestore();
	});

	it("revokes only the exact grant identity in its originating runtime on host reset and preserves policy always_label/always_grants", async () => {
		const dirA = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cfg-exact-a-"));
		const dirB = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cfg-exact-b-"));
		const cwdA = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cfg-cwd-a-"));
		try {
			const policyPath = path.join(dirA, "cfg-always.rego");
			fs.writeFileSync(
				policyPath,
				`package omp.permissions
import rego.v1

approve contains {"rule_id": "test.cfg_always_grant"} if {
	input.subject.kind == "cfg"
	some g in input.grants
	g.key == "cfg_shared_key"
}

prompt contains {
	"rule_id": "test.cfg_always_prompt",
	"prompt": {
		"options": [{
			"id": "allow_opt",
			"label": "Allow for session",
			"always_label": "Always allow",
			"grant": {"scope": "session", "key": "cfg_shared_key", "fact": {"kind": "cfg"}},
			"always_grant": {"scope": "persistent", "key": "cfg_always_key", "fact": {"kind": "cfg"}}
		}]
	}
} if {
	input.subject.kind == "cfg"
	input.subject.cfg_key == "advisor.enabled"
}
`,
			);
			const settingsA = Settings.isolated({ "permissions.policies": [policyPath] });
			settingsA.getAgentDir = () => dirA;
			const settingsB = Settings.isolated({});
			settingsB.getAgentDir = () => dirB;

			// Seed an identically keyed grant in another agentDir AND a project-issued grant with the same key in dirA.
			permissionService.recordGrants(
				"s-exact",
				[{ scope: "session", key: "cfg_shared_key", fact: { kind: "other-agent" } }],
				settingsB,
				dirB,
			);
			permissionService.recordGrants(
				"s-exact",
				[
					{
						scope: "session",
						key: "cfg_shared_key",
						fact: { kind: "project-grant" },
						issuer: "project",
						workspace_cwd: cwdA,
					},
				],
				settingsA,
				dirA,
			);

			const asked: CfgChangeRequest[] = [];
			let nextAnswer: { kind: "option"; id: string; always?: boolean } = { kind: "option", id: "allow_opt" };
			setCfgApprovalHost({
				approve: async req => {
					asked.push(req);
					return nextAnswer;
				},
				applied: () => {},
				persistentSettings: settingsA,
			});

			// 1. Choosing session option records operator session grant and exposes alwaysLabel.
			await write("cfg://advisor/enabled", "true", settingsA, { getSessionId: () => "s-exact", cwd: cwdA });
			expect(asked[0]?.policyOptions).toEqual([
				{ id: "allow_opt", label: "Allow for session", alwaysLabel: "Always allow" },
			]);

			// 2. Host reset revokes ONLY dirA's operator grant; dirB's grant and dirA's project grant stay intact.
			setCfgApprovalHost(null);
			expect(permissionService.listGrants("s-exact", settingsB, dirB).some(g => g.key === "cfg_shared_key")).toBe(
				true,
			);
			expect(
				permissionService
					.listGrants("s-exact", settingsA, dirA)
					.filter(g => g.key === "cfg_shared_key")
					.map(g => g.issuer),
			).toEqual(["project"]);

			// 3. Choosing `{ kind: "option", id: "allow_opt", always: true }` records persistent always_grant that survives reset.
			nextAnswer = { kind: "option", id: "allow_opt", always: true };
			setCfgApprovalHost({
				approve: async req => {
					asked.push(req);
					return nextAnswer;
				},
				applied: () => {},
				persistentSettings: settingsA,
			});
			await write("cfg://advisor/enabled", "false", settingsA, { getSessionId: () => "s-exact", cwd: cwdA });
			setCfgApprovalHost(null);
			expect(
				permissionService
					.listGrants("s-exact", settingsA, dirA)
					.some(g => g.key === "cfg_always_key" && g.scope === "persistent"),
			).toBe(true);
		} finally {
			setCfgApprovalHost(null);
			fs.rmSync(dirA, { recursive: true, force: true });
			fs.rmSync(dirB, { recursive: true, force: true });
			fs.rmSync(cwdA, { recursive: true, force: true });
		}
	});
});

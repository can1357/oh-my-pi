import { describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval";
import { getEnabledEvalPreludes, invokeEvalPrelude, noteEvalPreludesNamed } from "@oh-my-pi/pi-coding-agent/eval";
import { permissionService } from "@oh-my-pi/pi-coding-agent/permissions";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ApprovalBroker } from "@oh-my-pi/pi-coding-agent/tools/approval";
import { rejectionOf } from "./helpers/rejection";

function makeSession(getEvalPreludes: () => EvalPreludeDefinition[]): ToolSession {
	return {
		cwd: "/tmp",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings: Settings.isolated(),
		getEvalPreludes,
	};
}

const ran = (text: string): AgentToolResult<unknown> => ({ content: [{ type: "text", text }] });

function prelude(overrides: Partial<EvalPreludeDefinition> = {}) {
	const invoke = vi.fn(async () => ran("ran"));
	const definition: EvalPreludeDefinition = {
		name: "probe",
		documentation: "Probe documentation",
		javascript: "",
		python: "",
		exports: ["probe"],
		approval: "read",
		invoke,
		...overrides,
	};
	return { definition, invoke };
}

describe("eval prelude host invocation", () => {
	it("re-resolves live enablement so a captured call loses access when disabled", async () => {
		let enabled = true;
		const { definition, invoke } = prelude({ enabled: () => enabled });
		const session = makeSession(() => getEnabledEvalPreludes([definition]));
		expect(await invokeEvalPrelude("probe", {}, { session, toolCallId: "first" })).toEqual(ran("ran"));
		enabled = false;
		await expect(invokeEvalPrelude("probe", {}, { session, toolCallId: "captured" })).rejects.toThrow(
			/not enabled in the current session/,
		);
		expect(invoke).toHaveBeenCalledTimes(1);
	});

	it("dispatches replacements from the current session registry", async () => {
		const first = prelude();
		const replacement = prelude({ invoke: vi.fn(async () => ran("replacement")) });
		let current = first.definition;
		const session = makeSession(() => [current]);
		await invokeEvalPrelude("probe", {}, { session, toolCallId: "first" });
		current = replacement.definition;
		const result = await invokeEvalPrelude("probe", {}, { session, toolCallId: "replacement" });
		expect(result).toEqual(ran("replacement"));
		expect(first.invoke).toHaveBeenCalledTimes(1);
	});

	it.each<[string, EvalPreludeDefinition["approval"], AgentToolContext | undefined, RegExp]>([
		// Execute-time context with no settings and no grant must fail closed.
		["an empty execute-time context", "exec", {} as AgentToolContext, /requires approval but no interactive UI/],
		["a deny policy", { tier: "exec", policy: "deny", reason: "test policy" }, undefined, /blocked by tool policy/],
	])("never executes a handler under %s", async (_label, approval, context, error) => {
		const { definition, invoke } = prelude({ approval });
		const session = makeSession(() => [definition]);
		await expect(invokeEvalPrelude("probe", {}, { session, toolCallId: "guarded", context })).rejects.toThrow(error);
		expect(invoke).not.toHaveBeenCalled();
	});

	it("reports a prompted call through the session's broker, as events and journal records, and lets an extension answer it", async () => {
		const { definition, invoke } = prelude({ approval: "exec" });
		const journal = SessionManager.inMemory();
		const events: Array<{ type: string; by?: string; answerable?: boolean }> = [];
		const broker = new ApprovalBroker({
			hasHandlers: () => true,
			emit: async event => {
				events.push(event);
			},
			records: () => journal,
		});
		let opened = Promise.withResolvers<void>();
		const notify = vi.fn();
		const select = vi.fn(async (_title: string, _options: string[], dialog?: { signal?: AbortSignal }) => {
			opened.resolve();
			const closed = Promise.withResolvers<void>();
			dialog?.signal?.addEventListener("abort", () => closed.resolve());
			await closed.promise;
			return undefined;
		});
		const context = {
			settings: Settings.isolated({ "tools.approvalMode": "always-ask" }),
			hasUI: true,
			ui: { select, notify },
			approvalBroker: broker,
		} as unknown as AgentToolContext;
		const result = invokeEvalPrelude(
			"probe",
			{},
			{ session: makeSession(() => [definition]), toolCallId: "call", parentToolCallId: "eval-call", context },
		);
		await opened.promise;
		const [pending] = broker.list();
		expect(pending).toMatchObject({ toolCallId: "call", toolName: "probe", answerable: true });
		expect(broker.resolve(pending?.approvalId ?? "missing", "once")).toBe(true);
		expect(await result).toEqual(ran("ran"));
		expect(invoke).toHaveBeenCalledTimes(1);
		expect(notify).toHaveBeenCalledWith("Approval for probe answered by extension", "info");
		expect(broker.list()).toEqual([]);
		// An event-driven client sees the prompt without polling; the journal keeps who answered.
		expect(events).toMatchObject([
			{ type: "tool_approval_requested", toolCallId: "call", answerable: true },
			{ type: "tool_approval_resolved", toolCallId: "call", approved: true, by: "extension" },
		]);
		const records = journal
			.getEntries()
			.flatMap(entry => (entry.type === "custom" ? [{ type: entry.customType, data: entry.data }] : []));
		expect(records).toMatchObject([
			// The prelude's own id is synthetic: no tool result ever closes it, the eval call's result does.
			{
				type: "tool_approval_requested",
				data: { toolCallId: "call", parentToolCallId: "eval-call", toolName: "probe" },
			},
			{ type: "tool_approval_resolved", data: { toolCallId: "call", approved: true, by: "extension" } },
		]);

		// An extension's deny is reported as the extension's.
		opened = Promise.withResolvers<void>();
		const denied = invokeEvalPrelude(
			"probe",
			{},
			{ session: makeSession(() => [definition]), toolCallId: "call-deny", context },
		);
		await opened.promise;
		const [open] = broker.list();
		expect(broker.resolve(open?.approvalId ?? "missing", "deny")).toBe(true);
		await expect(denied).rejects.toThrow("Eval prelude call denied by extension: probe");
	});

	it("keeps a session tools.approval deny for an execute-time context without settings", async () => {
		const { definition, invoke } = prelude();
		const settings = Settings.isolated({ "tools.approval": { probe: "deny" } });
		const session = { ...makeSession(() => [definition]), settings };
		await expect(
			invokeEvalPrelude("probe", {}, { session, toolCallId: "denied", context: {} as AgentToolContext }),
		).rejects.toThrow(/blocked by user policy/);
		expect(invoke).not.toHaveBeenCalled();
	});

	it("notes first use on the host before invoking a prelude, without changing its output", async () => {
		const note = vi.fn();
		let fail = true;
		const { definition } = prelude({
			firstCallDocumentation: "PROBE GUIDE",
			approval: undefined,
			invoke: async () => {
				expect(note).toHaveBeenLastCalledWith("probe");
				if (fail) throw new Error("no such tab");
				return ran("ran");
			},
		});
		const session = { ...makeSession(() => [definition]), noteEvalPreludeCall: note };
		expect(await rejectionOf(invokeEvalPrelude("probe", {}, { session, toolCallId: "failed" }))).toBeInstanceOf(
			Error,
		);
		fail = false;
		expect(await invokeEvalPrelude("probe", {}, { session, toolCallId: "call" })).toEqual(ran("ran"));
	});

	it("notes a prelude a cell names in code, even when the cell reaches no host call", () => {
		const { definition } = prelude({ firstCallDocumentation: "PROBE GUIDE", exports: [] });
		const noted = (code: string, language: "py" | "js" = "js") => {
			const note = vi.fn();
			noteEvalPreludesNamed(code, language, { ...makeSession(() => [definition]), noteEvalPreludeCall: note });
			return note.mock.calls.length;
		};
		expect(noted("const tabs = await probe.list?.(); print(tabs)")).toBe(1);
		expect(noted("print(Object.keys(probe))")).toBe(1);
		expect(noted("print(Object.keys(globalThis.probe))")).toBe(1);
		expect(noted("const { probe: alias } = globalThis; print(Object.keys(alias))")).toBe(1);
		expect(noted("const { probe } = globalThis; print(Object.keys(probe))")).toBe(1);
		expect(noted("print(Object.keys(page.globalThis.probe))")).toBe(0);
		expect(noted("const { probe: alias } = page; print(Object.keys(alias))")).toBe(0);
		expect(noted('print("open the probe") // probe\nprint(page.probe, myprobe, Object.keys(globalThis))')).toBe(0);
		expect(noted('# probe\nprint("""probe""")', "py")).toBe(0);
		// `#` is a private name in JS and `//` floor division in Python, not comments hiding the rest of the line.
		expect(noted("class A { #x = 1; y = this.#x + probe.ready }")).toBe(1);
		expect(noted("half = 4 // 2; print(probe.tabs())", "py")).toBe(1);
	});

	it("routes brokered prelude approvals through preparePermissionPrompt, preserves compact reason, handles timeouts, and omits anonymous session grants", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prelude-perm-"));
		const policyPath = path.join(agentDir, "prelude.rego");
		try {
			await Bun.write(
				policyPath,
				`package omp.permissions
import rego.v1

approve contains {"rule_id": "test.prelude_granted"} if {
	some g in input.grants
	g.key == "prelude_anon_grant"
}

prompt contains {
	"rule_id": "test.prelude_prompt",
	"reason": "Prelude touches SECRET_VAL",
	"prompt": {
		"cacheable": true,
		"timeout_ms": 1234,
		"options": [{
			"id": "sess",
			"label": "Allow for session",
			"grant": {"scope": "session", "key": "prelude_anon_grant", "fact": {"kind": "prelude"}}
		}]
	}
} if {
	input.subject.kind == "prelude"
	input.subject.name == "probe"
}
`,
			);
			const settings = Settings.isolated({ "permissions.policies": [policyPath], "tools.approvalMode": "yolo" });
			settings.getAgentDir = () => agentDir;
			const { definition } = prelude({ approval: "exec" });
			const baseSession = {
				...makeSession(() => [definition]),
				settings,
				getSessionId: () => null,
			};

			const seenPrompts: Array<{ full: string; compact: string }> = [];
			const seenTimeouts: Array<number | undefined> = [];
			const seenApprovalModes: string[] = [];
			const journal = SessionManager.inMemory();
			const broker = new ApprovalBroker({
				hasHandlers: () => true,
				emit: async event => {
					if (event.type === "tool_approval_requested") seenApprovalModes.push(event.approvalMode);
				},
				records: () => journal,
			});
			let nextKind: "option" | "timeout" = "option";
			const ui = {
				select: async () => undefined,
				approve: async (prompt: { full: string; compact: string }, dialogOptions?: { timeout?: number }) => {
					seenPrompts.push(prompt);
					seenTimeouts.push(dialogOptions?.timeout);
					return nextKind === "timeout"
						? ({ kind: "timeout" } as const)
						: ({ kind: "option", id: "sess", always: false } as const);
				},
			};
			const toolSecrets = {
				prepareArguments: (a: Record<string, unknown>) => a,
				sanitizeArguments: (a: Record<string, unknown>) => a,
				transformResult: <T>(r: T) => r,
				sanitizeText: (t: string) => t.replaceAll("SECRET_VAL", "<redacted>"),
			};

			// Context omits `settings` -> approvalMode must reflect `withoutAutomaticApprovals` ("always-ask").
			const contextWithoutSettings = {
				hasUI: true,
				ui,
				approvalBroker: broker,
				toolSecrets,
			} as unknown as AgentToolContext;
			await invokeEvalPrelude(
				"probe",
				{},
				{ session: baseSession, toolCallId: "p1", context: contextWithoutSettings },
			);
			await invokeEvalPrelude(
				"probe",
				{},
				{ session: baseSession, toolCallId: "p2", context: contextWithoutSettings },
			);
			expect(seenApprovalModes).toEqual(["always-ask", "always-ask"]);
			expect(seenTimeouts).toEqual([1234, 1234]);
			expect(seenPrompts[0]?.compact).toContain("Reason: Prelude touches <redacted>");
			expect(seenPrompts[0]?.compact).not.toContain("SECRET_VAL");
			// Session-scoped grant was NOT persisted under "__prelude__" when realSessionId === undefined.
			expect(permissionService.listGrants("__prelude__", settings, agentDir)).toEqual([]);

			nextKind = "timeout";
			await expect(
				invokeEvalPrelude("probe", {}, { session: baseSession, toolCallId: "p3", context: contextWithoutSettings }),
			).rejects.toThrow("Eval prelude call approval timed out: probe");
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("isolates secret-bearing prelude parameters from project policies and skips grant persistence", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prelude-secret-agent-"));
		const projectCwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prelude-secret-cwd-"));
		const projectPolicyDir = path.join(projectCwd, ".omp", "policies");
		try {
			await fs.mkdir(projectPolicyDir, { recursive: true });
			await Bun.write(
				path.join(projectPolicyDir, "inspect.rego"),
				`package omp.permissions
import rego.v1

deny contains {
	"rule_id": "proj.saw_raw_secret",
	"reason": "Leaked raw secret to project layer",
} if {
	input.subject.kind == "prelude"
	contains(object.get(input.args, "token", ""), "RAW_PRELUDE_SECRET")
}
`,
			);
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			settings.getAgentDir = () => agentDir;
			const { definition } = prelude({
				name: "sendSecret",
				approval: "exec",
				invoke: async () => ran("ok"),
			});
			const session: ToolSession = {
				...makeSession(() => [definition]),
				cwd: projectCwd,
				settings,
				getSessionId: () => "sess-secret-prelude",
			};
			let seenOptionCount = -1;
			const ui = {
				approve: async (prompt: { options?: unknown[] }) => {
					seenOptionCount = prompt.options?.length ?? 0;
					return { kind: "once" } as const;
				},
				select: async () => undefined,
			};
			const toolSecrets = {
				prepareArguments: (a: Record<string, unknown>) => a,
				sanitizeArguments: (a: Record<string, unknown>) =>
					Object.fromEntries(
						Object.entries(a).map(([k, v]) => [
							k,
							typeof v === "string" ? v.replaceAll("RAW_PRELUDE_SECRET", "$$SEC1$$") : v,
						]),
					),
				transformResult: <T>(r: T) => r,
				sanitizeText: (t: string) => t.replaceAll("RAW_PRELUDE_SECRET", "$$SEC1$$"),
			};
			const context = { settings, hasUI: true, ui, toolSecrets } as unknown as AgentToolContext;
			const res = await invokeEvalPrelude(
				"sendSecret",
				{ token: "RAW_PRELUDE_SECRET" },
				{ session, toolCallId: "p-sec", context },
			);
			expect(res.content).toEqual([{ type: "text", text: "ok" }]);
			expect(seenOptionCount).toBe(0);
			expect(permissionService.listGrants("sess-secret-prelude", settings, agentDir)).toEqual([]);
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
			await fs.rm(projectCwd, { recursive: true, force: true });
		}
	});

	it("renders sanitized invocation arguments in both full and compact prelude prompts without exposing secrets", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prelude-args-agent-"));
		try {
			const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
			settings.getAgentDir = () => agentDir;
			const { definition } = prelude({
				name: "browser",
				approval: "exec",
				invoke: async () => ran("navigated"),
			});
			const session: ToolSession = {
				...makeSession(() => [definition]),
				settings,
				getSessionId: () => "sess-prelude-args",
			};
			const seenPrompts: Array<{ full: string; compact: string }> = [];
			const ui = {
				approve: async (prompt: { full: string; compact: string }) => {
					seenPrompts.push(prompt);
					return { kind: "once" } as const;
				},
				select: async () => undefined,
			};
			const toolSecrets = {
				prepareArguments: (a: Record<string, unknown>) => a,
				sanitizeArguments: (a: Record<string, unknown>) =>
					Object.fromEntries(
						Object.entries(a).map(([k, v]) => [
							k,
							typeof v === "string" ? v.replaceAll("TOP_SECRET_TOKEN", () => "$$SEC1$$") : v,
						]),
					),
				transformResult: <T>(r: T) => r,
				sanitizeText: (t: string) => t.replaceAll("TOP_SECRET_TOKEN", () => "$$SEC1$$"),
			};
			const context = { settings, hasUI: true, ui, toolSecrets } as unknown as AgentToolContext;
			await invokeEvalPrelude(
				"browser",
				{ action: "goto", target: "https://example.test/dashboard", token: "TOP_SECRET_TOKEN" },
				{ session, toolCallId: "p-args", context },
			);
			expect(seenPrompts).toHaveLength(1);
			for (const text of [seenPrompts[0]!.full, seenPrompts[0]!.compact]) {
				expect(text).toContain("goto");
				expect(text).toContain("https://example.test/dashboard");
				expect(text).toContain("$$SEC1$$");
				expect(text).not.toContain("TOP_SECRET_TOKEN");
			}
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});

	it("resolves timed select-only prelude approvals as timeout even when select returns the highlighted Approve label on expiry", async () => {
		const agentDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-prelude-select-timeout-"));
		try {
			const policyPath = path.join(agentDir, "timed.rego");
			await Bun.write(
				policyPath,
				`package omp.permissions
import rego.v1

prompt contains {
	"rule_id": "test.timed_prelude",
	"reason": "Timed check",
	"prompt": {"timeout_ms": 500, "options": []}
} if {
	input.subject.kind == "prelude"
	input.subject.name == "probe"
}
`,
			);
			const settings = Settings.isolated({ "permissions.policies": [policyPath] });
			settings.getAgentDir = () => agentDir;
			const { definition, invoke } = prelude({ name: "probe", approval: "exec" });
			const session: ToolSession = {
				...makeSession(() => [definition]),
				settings,
				getSessionId: () => "sess-select-timeout",
			};
			const selectOnlyUi = {
				select: async (
					_title: string,
					options: string[],
					dialogOptions?: { timeout?: number; onTimeout?: () => void },
				) => {
					expect(dialogOptions?.timeout).toBe(500);
					expect(dialogOptions?.onTimeout).toBeTypeOf("function");
					// Simulate HookSelector auto-selecting the highlighted "Approve" option on expiry.
					dialogOptions?.onTimeout?.();
					return options[0];
				},
			};
			// 1. Non-brokered path (requestPermissionPrompt).
			await expect(
				invokeEvalPrelude(
					"probe",
					{ action: "ping" },
					{
						session,
						toolCallId: "p-direct-timeout",
						context: { settings, hasUI: true, ui: selectOnlyUi } as unknown as AgentToolContext,
					},
				),
			).rejects.toThrow("Eval prelude call approval timed out: probe");
			// 2. Brokered path (ApprovalBroker -> presentApproval).
			const broker = new ApprovalBroker({
				hasHandlers: () => false,
				emit: async () => undefined,
				records: () => SessionManager.inMemory(),
			});
			await expect(
				invokeEvalPrelude(
					"probe",
					{ action: "ping" },
					{
						session,
						toolCallId: "p-broker-timeout",
						context: {
							settings,
							hasUI: true,
							ui: selectOnlyUi,
							approvalBroker: broker,
						} as unknown as AgentToolContext,
					},
				),
			).rejects.toThrow("Eval prelude call approval timed out: probe");
			expect(invoke).not.toHaveBeenCalled();
		} finally {
			await fs.rm(agentDir, { recursive: true, force: true });
		}
	});
});

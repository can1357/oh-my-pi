import { describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval";
import { getEnabledEvalPreludes, invokeEvalPrelude, noteEvalPreludesNamed } from "@oh-my-pi/pi-coding-agent/eval";
import type { ToolCallGuard } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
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
		const denied = invokeEvalPrelude("probe", "use hunter2", {
			session: makeSession(() => [definition]),
			toolCallId: "call-deny",
			context: {
				...context,
				toolSecrets: {
					sanitizeArguments: ({ parameters }: Record<string, unknown>) => ({
						parameters: String(parameters).replace("hunter2", "#SECRET#"),
					}),
					sanitizeText: (text: string) => text.replace("hunter2", "#SECRET#"),
				},
			} as unknown as AgentToolContext,
		});
		await opened.promise;
		const [open] = broker.list();
		expect(open).toMatchObject({ source: "mode", input: "use #SECRET#", masked: true });
		expect(broker.resolve(open?.approvalId ?? "missing", "deny", { reason: "sends hunter2" })).toBe(true);
		await expect(denied).rejects.toThrow("Eval prelude call denied by extension: probe\nReason: sends #SECRET#");
	});

	it("has the tool guard judge a call unless the user approved it, on masked parameters", async () => {
		const { definition, invoke } = prelude({ approval: "exec" });
		let cwd = "/tmp";
		const session = {
			...makeSession(() => [definition]),
			get cwd() {
				return cwd;
			},
		};
		let extensionAnswers = true;
		const broker: ApprovalBroker = new ApprovalBroker({
			hasHandlers: () => true,
			emit: async event => {
				if (event.type === "tool_approval_requested" && extensionAnswers) broker.resolve(event.approvalId, "once");
			},
			records: () => SessionManager.inMemory(),
		});
		const check = vi.fn<ToolCallGuard["check"]>(async () => "refused by the guard");
		const run = (approvalMode: string) =>
			invokeEvalPrelude("probe", "use hunter2", {
				session,
				toolCallId: "call",
				parentToolCallId: "eval-call",
				context: {
					settings: Settings.isolated({ "tools.approvalMode": approvalMode }),
					origin: { batchId: "message", callers: ["eval-call"] },
					hasUI: true,
					ui: { select: async () => "Approve", notify: () => {} },
					approvalBroker: broker,
					toolGuard: { check },
					toolSecrets: {
						sanitizeArguments: ({ parameters }: Record<string, unknown>) => ({
							parameters: String(parameters).replace("hunter2", "#SECRET#"),
						}),
						sanitizeText: (text: string) => text,
					},
				} as unknown as AgentToolContext,
			});

		await expect(run("always-ask")).rejects.toThrow("refused by the guard");
		await expect(run("yolo")).rejects.toThrow("refused by the guard");
		expect(invoke).not.toHaveBeenCalled();
		expect(check).toHaveBeenCalledTimes(2);
		expect(check.mock.calls[0]![0]).toMatchObject({
			toolCallId: "call",
			tool: { name: "probe" },
			args: "use hunter2",
			tier: "exec",
			judgmentArgs: "use #SECRET#",
			batchId: "message",
			callers: ["eval-call"],
			ungated: true,
		});

		// The user's own answer shows the call was asked for.
		extensionAnswers = false;
		await run("always-ask");
		expect(check).toHaveBeenCalledTimes(2);
		expect(invoke).toHaveBeenCalledTimes(1);

		// What the guard allowed in one directory never runs in another.
		check.mockImplementation(async () => {
			cwd = "/elsewhere";
			return undefined;
		});
		await expect(run("yolo")).rejects.toThrow("Session or working directory changed");
		expect(invoke).toHaveBeenCalledTimes(1);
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
});

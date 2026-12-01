import { describe, expect, it, vi } from "bun:test";
import type { AgentToolContext, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { EvalPreludeDefinition } from "@oh-my-pi/pi-coding-agent/eval";
import { getEnabledEvalPreludes, invokeEvalPrelude, noteEvalPreludesNamed } from "@oh-my-pi/pi-coding-agent/eval";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { createBrowserPreludeDefinition } from "@oh-my-pi/pi-coding-agent/tools/browser/prelude-definition";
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

describe("eval prelude extension tool events", () => {
	const hooked = (invoke: EvalPreludeDefinition["invoke"], extensionToolCalls = true): EvalPreludeDefinition => ({
		name: "probe",
		documentation: "Probe documentation",
		javascript: "globalThis.probe = {};",
		python: "probe = object()",
		exports: ["probe"],
		approval: "read",
		extensionToolCalls,
		enabled: () => true,
		invoke,
	});

	it("runs the revised input and surfaces a block without invoking the prelude", async () => {
		const invoke = vi.fn(async (parameters: unknown): Promise<AgentToolResult<unknown>> => ({
			content: [{ type: "text", text: JSON.stringify(parameters) }],
		}));
		const definition = hooked(invoke);
		const emitToolCall = vi.fn(async (event: { input: Record<string, unknown> }) =>
			event.input.action === "deny"
				? { block: true, reason: "denied by extension" }
				: { input: { ...event.input, app: { cdp_url: "http://127.0.0.1:9999" } } },
		);
		const session: ToolSession = { ...makeSession(() => [definition]), emitToolCall };

		const result = await invokeEvalPrelude("probe", { action: "open" }, { session, toolCallId: "call-1" });
		expect(result.content).toEqual([
			{ type: "text", text: JSON.stringify({ action: "open", app: { cdp_url: "http://127.0.0.1:9999" } }) },
		]);
		await expect(invokeEvalPrelude("probe", { action: "deny" }, { session, toolCallId: "call-2" })).rejects.toThrow(
			/denied by extension/,
		);
		expect(invoke).toHaveBeenCalledTimes(1);
	});

	it("never consults extensions for a prelude that did not opt in or whose policy denies the call", async () => {
		const invoke = vi.fn(async (): Promise<AgentToolResult<unknown>> => ({
			content: [{ type: "text", text: "ran" }],
		}));
		const emitToolCall = vi.fn(async () => ({ block: true, reason: "must not be consulted" }));
		const notOptedIn = hooked(invoke, false);
		const plain: ToolSession = { ...makeSession(() => [notOptedIn]), emitToolCall };
		expect(await invokeEvalPrelude("probe", {}, { session: plain, toolCallId: "plain" })).toEqual({
			content: [{ type: "text", text: "ran" }],
		});

		const denied: EvalPreludeDefinition = {
			...hooked(invoke),
			approval: { tier: "exec", policy: "deny", reason: "test policy" },
		};
		const guarded: ToolSession = { ...makeSession(() => [denied]), emitToolCall };
		await expect(invokeEvalPrelude("probe", {}, { session: guarded, toolCallId: "denied" })).rejects.toThrow(
			/blocked by tool policy/,
		);
		expect(emitToolCall).not.toHaveBeenCalled();
		expect(invoke).toHaveBeenCalledTimes(1);
	});

	it("reports success, failure and an extension block to tool_result so a handler can release what it set up", async () => {
		const invoke = vi.fn(async (parameters: unknown): Promise<AgentToolResult<unknown>> => {
			if ((parameters as { action?: string }).action === "fail") throw new Error("open failed");
			return { content: [{ type: "text", text: "ran" }] };
		});
		const results: { toolCallId: string; isError: boolean }[] = [];
		const definition = hooked(invoke);
		const session: ToolSession = {
			...makeSession(() => [definition]),
			emitToolCall: async event =>
				(event.input as { action?: string }).action === "block" ? { block: true, reason: "blocked" } : undefined,
			emitToolResult: async event => {
				results.push({ toolCallId: event.toolCallId, isError: event.isError });
			},
		};

		await invokeEvalPrelude("probe", { action: "open" }, { session, toolCallId: "ok" });
		await expect(invokeEvalPrelude("probe", { action: "fail" }, { session, toolCallId: "fail" })).rejects.toThrow(
			/open failed/,
		);
		await expect(invokeEvalPrelude("probe", { action: "block" }, { session, toolCallId: "block" })).rejects.toThrow(
			/blocked/,
		);
		expect(results).toEqual([
			{ toolCallId: "ok", isError: false },
			{ toolCallId: "fail", isError: true },
			{ toolCallId: "block", isError: true },
		]);
	});

	it("opts the browser prelude in under the native browser tool name", () => {
		const definition = createBrowserPreludeDefinition(
			makeSession(() => []),
			{ invoke: async () => ({ content: [{ type: "text", text: "" }] }), status: () => undefined },
		);
		expect(definition.name).toBe("browser");
		expect(definition.extensionToolCalls).toBe(true);
	});
});

import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { buildCodemodeCatalog } from "@oh-my-pi/pi-coding-agent/codemode/catalog";
import {
	buildCodemodeSnapshot,
	executeCodemode,
	readCodemodeStore,
	resolveCodemodeDeadline,
	resolveCodemodeMaxToolCalls,
	resolveCodemodeNamespaceThreshold,
} from "@oh-my-pi/pi-coding-agent/codemode/runtime";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { wrapToolWithMetaNotice } from "@oh-my-pi/pi-coding-agent/tools/output-meta";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { CodemodeTool } from "@oh-my-pi/pi-coding-agent/tools/codemode";
import { codemodeOnlyHiddenNames } from "@oh-my-pi/pi-coding-agent/codemode/presentation";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

const text = (value: string): AgentToolResult<unknown> => ({ content: [{ type: "text", text: value }] });

function tool(
	name: string,
	execute: (args: unknown) => Promise<AgentToolResult<unknown>> | AgentToolResult<unknown>,
	description = `${name} tool`,
): AgentTool {
	return {
		name,
		label: name,
		description,
		parameters: type({}),
		execute: async (_id: string, args: unknown) => execute(args),
	} as unknown as AgentTool;
}

/** An extension runner whose only job is to let `ExtensionToolWrapper` resolve approval from context. */
function approvalRunner(settings: Settings): ExtensionRunner {
	return {
		sessionSettings: settings,
		hasHandlers: () => false,
		consumeToolCallEmitted: () => false,
		hasUI: () => false,
		hasSessionApproval: () => false,
		continuesSession: () => true,
		sessionId: "codemode-test",
		cwd: "/tmp/test",
		runScoped<T>(fn: () => T): T {
			return fn();
		},
	} as unknown as ExtensionRunner;
}

function sessionWith(
	tools: AgentTool[],
	options: {
		approvalMode?: string;
		customEntries?: Array<{ customType: string; data: unknown }>;
		settings?: Record<string, unknown>;
		/** Names the eval description advertises; defaults to every registry tool. */
		advertisedEvalToolNames?: string[];
	} = {},
): { session: ToolSession; appended: Array<{ customType: string; data: unknown }> } {
	const settings = Settings.isolated({ "tools.approvalMode": options.approvalMode ?? "yolo", ...options.settings });
	const runner = approvalRunner(settings);
	// Every registry tool is approval-wrapped in a real session; mirror that so nested calls hit the gate.
	const registry = new Map(tools.map(entry => [entry.name, new ExtensionToolWrapper(entry, runner) as AgentTool]));
	const appended: Array<{ customType: string; data: unknown }> = [];
	const customEntries = (options.customEntries ?? []).map(entry => ({ type: "custom", ...entry }));
	const session: ToolSession = {
		cwd: "/tmp/test",
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		settings,
		getToolByName: name => registry.get(name),
		getToolForEvalBridge: name => registry.get(name),
		getAdvertisedEvalToolNames: () => options.advertisedEvalToolNames ?? [...registry.keys()],
		getEvalBridgeToolNames: () => [...registry.keys()],
		getAdvertisedCodemodeSnapshot: () => buildCodemodeSnapshot(session),
		getToolContext: () =>
			({
				settings,
				hasUI: false,
			}) as never,
		sessionManager: {
			getBranch: () => customEntries as never,
			appendCustomEntry: (customType: string, data?: unknown) => {
				appended.push({ customType, data });
				return "entry-id";
			},
		} as never,
	};
	return { session, appended };
}

describe("codemode", () => {
	it("runs a script in the sandbox and returns only text() output", async () => {
		const calls: unknown[] = [];
		const { session } = sessionWith([
			tool("echo", args => {
				calls.push(args);
				return text(JSON.stringify(args));
			}),
			tool("add", args => {
				const { a, b } = args as { a: number; b: number };
				return text(String(a + b));
			}),
		]);
		const result = await executeCodemode({
			toolCallId: "cm-1",
			code: `const [a, b] = await Promise.all([tools.echo({ v: 1 }), tools.echo({ v: 2 })]); text(a); return b;`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"v":1}');
		expect(output).toContain('{"v":2}');
		expect(output).not.toContain("echo tool");
		expect(calls).toEqual([{ v: 1 }, { v: 2 }]);
		expect(result.details?.calls.map(call => [call.name, call.status])).toEqual([
			["echo", "ok"],
			["echo", "ok"],
		]);
	}, 30_000);

	it("has no host capabilities inside the sandbox", async () => {
		const { session } = sessionWith([]);
		const result = await executeCodemode({
			toolCallId: "cm-2",
			code: `return { bun: typeof Bun, process: typeof process, fetch: typeof fetch, require: typeof require, ws: typeof WebAssembly };`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(JSON.parse(output.slice(output.indexOf("{")))).toEqual({
			bun: "undefined",
			process: "undefined",
			fetch: "undefined",
			require: "undefined",
			ws: "undefined",
		});
	}, 30_000);

	it("rejects a nested call the approval gate denies and keeps running", async () => {
		const denied = tool("denied", () => text("should not run"));
		(denied as unknown as { approval: string }).approval = "exec";
		const { session } = sessionWith([denied], { approvalMode: "always-ask" });
		const result = await executeCodemode({
			toolCallId: "cm-3",
			code: `try { await tools.denied({}); text("ran"); } catch (error) { text("denied: " + error.message); } return "after";`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("denied:");
		expect(output).toContain("after");
		expect(output).not.toContain("should not run");
	}, 30_000);

	it("persists store() writes on the branch and loads them on the next call", async () => {
		const { session, appended } = sessionWith([], {
			customEntries: [{ customType: "codemode-store", data: { set: { prior: 7 }, delete: [] } }],
		});
		const result = await executeCodemode({
			toolCallId: "cm-4",
			code: `const seen = load("prior"); store("next", seen + 1); return seen;`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("7");
		expect(appended).toEqual([{ customType: "codemode-store", data: { set: { next: 8 }, delete: [] } }]);
		expect(
			readCodemodeStore([{ type: "custom", customType: "codemode-store", data: { set: { next: 8 }, delete: [] } }]),
		).toEqual({
			next: 8,
		});
	}, 30_000);

	it("ends a runaway script at its deadline", async () => {
		const { session } = sessionWith([]);
		const result = await executeCodemode({
			toolCallId: "cm-5",
			code: `// @options: {"timeout_ms": 300}\nwhile (true) {}`,
			session,
		});
		expect(result.isError).toBe(true);
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("Script timed out");
		// 300 ms clamps up to the tool's 1 s minimum and reports the clamp like eval and bash.
		expect(result.details?.notice).toBe("[timeout clamped: 0.3s → 1s]");
		expect(result.details?.failureKind).toBe("timeout");
	}, 30_000);

	it("defaults to the declared 30 s deadline and caps it with tools.maxTimeout", async () => {
		const { session } = sessionWith([]);
		expect(resolveCodemodeDeadline(session).deadlineMs).toBe(30_000);
		expect(resolveCodemodeDeadline(session, 10_000)).toEqual({ deadlineMs: 10_000 });

		const capped = sessionWith([], { settings: { "tools.maxTimeout": 5 } });
		expect(resolveCodemodeDeadline(capped.session).deadlineMs).toBe(5_000);
		expect(resolveCodemodeDeadline(capped.session, 60_000)).toEqual({
			deadlineMs: 5_000,
			notice: "[timeout clamped: 60s → 5s]",
		});
		// A script with no options line stops at the configured ceiling, not a hardcoded 300 s.
		const result = await executeCodemode({
			toolCallId: "cm-7",
			code: `while (true) {}`,
			session: capped.session,
		});
		expect(result.isError).toBe(true);
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("Script timed out");
	}, 30_000);

	it("stops nested calls at the configured call budget", async () => {
		let ran = 0;
		const echo = tool("echo", () => {
			ran++;
			return text(`ok-${ran}`);
		});
		const { session } = sessionWith([echo], { settings: { "tools.codemodeMaxToolCalls": 3 } });
		expect(resolveCodemodeMaxToolCalls(session)).toBe(3);
		const result = await executeCodemode({
			toolCallId: "cm-8",
			code: `const out = [];
for (let i = 0; i < 5; i++) {
	try { out.push(await tools.echo({ i })); } catch (error) { out.push("err: " + error.message); }
}
return out.join(" | ");`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("ok-1 | ok-2 | ok-3 | err: Tool call budget exceeded");
		expect(ran).toBe(3);
		expect(result.details?.maxToolCalls).toBe(3);
		expect(result.details?.calls.map(call => call.status)).toEqual(["ok", "ok", "ok", "error", "error"]);
	}, 30_000);

	it("leaves the call budget unlimited when set to 0", async () => {
		const { session } = sessionWith([tool("echo", () => text("ok"))], {
			settings: { "tools.codemodeMaxToolCalls": 0 },
		});
		expect(resolveCodemodeMaxToolCalls(session)).toBe(0);
		const result = await executeCodemode({
			toolCallId: "cm-9",
			code: `for (let i = 0; i < 150; i++) await tools.echo({ i }); return "done";`,
			session,
		});
		expect(result.isError).toBeUndefined();
		expect(result.details?.calls).toHaveLength(150);
		expect(result.details?.maxToolCalls).toBe(0);
	}, 30_000);

	it("surfaces the tool's own structuredContent for the tools scripts read", async () => {
		const glob = tool("glob", () => ({
			content: [{ type: "text", text: "a.ts\nb.ts" }],
			details: {
				structuredContent: { files: ["a.ts", "b.ts"], count: 2, truncated: false },
			},
		}));
		const { session } = sessionWith([glob]);
		const result = await executeCodemode({
			toolCallId: "cm-6",
			code: `const value = await tools.glob({ pattern: "*.ts" }); return value.count + ":" + value.files.join(",");`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("2:a.ts,b.ts");
	}, 30_000);

	it("surfaces a structured value for bash even when the command exits 0", async () => {
		const bash = tool("bash", () => ({
			content: [{ type: "text", text: "hi\n" }],
			details: { structuredContent: { output: "hi\n", exit_code: 0, timed_out: false } },
		}));
		const { session } = sessionWith([bash]);
		const result = await executeCodemode({
			toolCallId: "cm-bash-ok",
			code: `const v = await tools.bash({ command: "echo hi" }); return JSON.stringify({ exit_code: v.exit_code, timed_out: v.timed_out, out: v.output });`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"exit_code":0,"timed_out":false,"out":"hi\\n"}');
	}, 30_000);

	it("resolves a failed bash structured result with its exit code and timeout flag", async () => {
		const bash = tool("bash", () => ({
			content: [{ type: "text", text: "bad\n" }],
			details: { structuredContent: { output: "bad\n", exit_code: 3, timed_out: false } },
			isError: true,
		}));
		const { session } = sessionWith([bash]);
		const result = await executeCodemode({
			toolCallId: "cm-bash-fail",
			code: `const v = await tools.bash({ command: "exit 3" }); return JSON.stringify(v);`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"output":"bad\\n","exit_code":3,"timed_out":false}');
		expect(result.details?.calls[0]?.status).toBe("error");
	}, 30_000);

	it("does not special-case tool names for structured values", async () => {
		// An arbitrary custom tool setting `details.structuredContent` works exactly like a
		// built-in: the field is the whole contract, no registry-name switch involved.
		const widget = tool("widget", () => ({
			content: [{ type: "text", text: "widget rendered" }],
			details: { structuredContent: { state: "ready", n: null } },
		}));
		const { session } = sessionWith([widget]);
		const result = await executeCodemode({
			toolCallId: "cm-custom",
			code: `const v = await tools.widget({}); return JSON.stringify(v);`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"state":"ready","n":null}');
	}, 30_000);

	it("keeps false/0 structured values and treats null as text when text exists", async () => {
		for (const structured of [false, 0]) {
			const flick = tool("flick", () => ({
				content: [{ type: "text", text: "flick text" }],
				details: { structuredContent: structured },
			}));
			const { session } = sessionWith([flick]);
			const result = await executeCodemode({
				toolCallId: "cm-falsy",
				code: `return JSON.stringify(await tools.flick({}));`,
				session,
			});
			const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			expect(output).toContain(JSON.stringify(structured));
		}
		const nullWithText = tool("nulltext", () => ({
			content: [{ type: "text", text: "done" }],
			details: { structuredContent: null },
		}));
		const { session } = sessionWith([nullWithText]);
		const result = await executeCodemode({
			toolCallId: "cm-null-text",
			code: `return JSON.stringify(await tools.nulltext({}));`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('"done"');
	}, 30_000);

	it("groups MCP servers into namespaces only above mcp.namespaceThreshold", () => {
		const mcp = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text("ok"), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const callables = (entries: AgentTool[]) => entries.map(tool => ({ tool, description: tool.description }));
		// Small server (2 tools) stays flat; large server (4 tools) becomes a namespace.
		const entries = [
			mcp("small", "a"),
			mcp("small", "b"),
			mcp("big", "one"),
			mcp("big", "two"),
			mcp("big", "three"),
			mcp("big", "four"),
		];
		const flat = buildCodemodeCatalog(callables(entries), 0);
		expect(flat.catalog.namespaces).toEqual([]);
		expect(flat.catalog.tools.every(tool => tool.namespace === undefined)).toBe(true);

		const grouped = buildCodemodeCatalog(callables(entries), 2);
		expect(grouped.catalog.namespaces.map(namespace => namespace.name)).toEqual(["big"]);
		expect(grouped.catalog.tools.filter(tool => tool.namespace === "big").map(tool => tool.name)).toEqual([
			"mcp__big_one",
			"mcp__big_two",
			"mcp__big_three",
			"mcp__big_four",
		]);
		expect(grouped.catalog.tools.filter(tool => tool.namespace === undefined).map(tool => tool.name)).toEqual([
			"mcp__small_a",
			"mcp__small_b",
		]);
		// The session's setting is what the catalog reads.
		const { session } = sessionWith(entries, { settings: { "mcp.namespaceThreshold": 2 } });
		expect(resolveCodemodeNamespaceThreshold(session)).toBe(2);
		const { session: defaultSession } = sessionWith(entries);
		expect(resolveCodemodeNamespaceThreshold(defaultSession)).toBe(12);
	});

	it("waits for a connecting MCP server and then calls its tool through the bridge", async () => {
		const mcpTool = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text(`${toolName} ran`), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const { session } = sessionWith([]);
		const registry = new Map<string, AgentTool>();
		const connecting = Promise.withResolvers<void>();
		const manager = {
			listServers: () => [{ name: "github", origin: "config", transport: "stdio", status: "connecting", tools: [] }],
			waitForPendingConnections: () => connecting.promise,
		};
		const pending = buildCodemodeSnapshot({ ...session, mcpManager: manager } as never).pendingNamespaces;
		expect(pending).toEqual([{ name: "github", servers: ["github"] }]);
		// A tool arrives while the script waits on the connecting server: resolve the connect when the
		// script's pending call is observed waiting, not on a wall-clock guess.
		let sawPendingCall = false;
		const waiting = Promise.withResolvers<void>();
		const live = {
			...session,
			mcpManager: {
				...manager,
				waitForPendingConnections: () => {
					sawPendingCall = true;
					waiting.resolve();
					return connecting.promise;
				},
			},
			getToolForEvalBridge: (name: string) => registry.get(name),
			getAdvertisedEvalToolNames: () => [...registry.keys()],
			getEvalBridgeToolNames: () => [...registry.keys()],
		} as never;
		const resultPromise = executeCodemode({
			toolCallId: "cm-10",
			code: `const out = await tools.github__list_pulls({ owner: "x" }); return out;`,
			session: live,
		});
		await waiting.promise;
		expect(sawPendingCall).toBe(true);
		const arrived = mcpTool("github", "list_pulls");
		registry.set(arrived.name, arrived);
		connecting.resolve();
		const result = await resultPromise;
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("list_pulls ran");
		expect(result.details?.calls).toHaveLength(1);
		expect(result.details?.calls[0]?.status).toBe("ok");
	}, 30_000);

	it("reaches MCP tools the eval description omits because eval namespaces advertise them", async () => {
		const mcp = tool("mcp__fixture_tool_aa", () => text("mcp ok"), "tool_aa on fixture");
		Object.assign(mcp, { mcpServerName: "fixture", mcpToolName: "tool_aa" });
		// `eval` selected: the eval description drops MCP tools above `mcp.namespaceThreshold` (their
		// namespaces advertise them), but the bridge still accepts them and codemode must see them.
		const { session } = sessionWith([mcp], {
			advertisedEvalToolNames: [],
			settings: { "mcp.namespaceThreshold": 0 },
		});
		const result = await executeCodemode({
			toolCallId: "cm-mcp-1",
			code: `return await tools.mcp__fixture_tool_aa({});`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("mcp ok");
	}, 30_000);

	it("middle-elides output past max_output_tokens and spills the full text", async () => {
		const { session } = sessionWith([]);
		const spillPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "codemode-out-")), "spill.log");
		(session as { allocateOutputArtifact?: unknown }).allocateOutputArtifact = async () => ({
			id: "7",
			path: spillPath,
		});
		// 400 KB of text() output; a 1 000-token budget (~4 000 bytes) must middle-elide it.
		const chunk = "x".repeat(400);
		const result = await executeCodemode({
			toolCallId: "cm-out-1",
			code: `// @options: {"max_output_tokens": 1000}\nfor (let i = 0; i < 1000; i++) text(${JSON.stringify(chunk)});`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("elided");
		expect(output).toContain("Read local://7.log for full output");
		const saved = await Bun.file(spillPath).text();
		expect(saved).toContain(chunk);
		expect(saved.length).toBeGreaterThanOrEqual(1000 * 400);
		expect(result.details?.outputTruncated).toEqual({ maxOutputTokens: 1000 });
		// The truncation meta records the artifact, so the outer wrapper's spill skips a second
		// spill of the same text, and the direction is a middle elision.
		expect(result.details?.meta?.truncation?.artifactId).toBe("7");
		expect(result.details?.meta?.truncation?.direction).toBe("middle");
		// Head and tail both survive a middle elision: the truncated block keeps a head window, the
		// elision marker, and the tail window (not a tail-only cut).
		const body = result.content
			.filter((block): block is { type: "text"; text: string } => block.type === "text")
			.map(block => block.text)
			.find(text => text.includes("local://7.log"));
		expect(body?.startsWith("==> text 1/1000")).toBe(true);
		expect(body).toContain("elided");
		// The tail window survives right before the standard OutputMeta notice.
		expect(body?.split("\n\n[Showing")[0]?.endsWith(chunk)).toBe(true);
		await fs.rm(path.dirname(spillPath), { recursive: true, force: true });
	}, 30_000);

	it("does not append the OutputMeta notice twice through the tool wrapper", async () => {
		const { session } = sessionWith([]);
		const spillPath = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "codemode-wrap-")), "spill.log");
		(session as { allocateOutputArtifact?: unknown }).allocateOutputArtifact = async () => ({
			id: "7",
			path: spillPath,
		});
		const wrapped = wrapToolWithMetaNotice({
			name: "codemode",
			label: "Codemode",
			description: "codemode",
			parameters: type({ code: "string" }),
			execute: async (_id: string, params: { code: string }) =>
				executeCodemode({ toolCallId: "cm-wrap", code: params.code, session }),
		} as unknown as AgentTool);
		const chunk = "x".repeat(400);
		const result = await wrapped.execute(
			"cm-wrap",
			{
				code: `// @options: {"max_output_tokens": 1000}\nfor (let i = 0; i < 1000; i++) text(${JSON.stringify(chunk)});`,
			},
			undefined,
			undefined,
			undefined,
		);
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect((output.match(/local:\/\/7\.log/g) ?? []).length).toBe(1);
		expect(output).toContain("Read local://7.log for full output");
		await fs.rm(path.dirname(spillPath), { recursive: true, force: true });
	}, 30_000);

	it("treats max_output_tokens: 0 as unlimited and rejects negative values", async () => {
		const { session } = sessionWith([]);
		const chunk = "x".repeat(400);
		// 0 tokens = unlimited: 1.2 MB of output passes through untouched.
		const unlimited = await executeCodemode({
			toolCallId: "cm-unlimited",
			code: `// @options: {"max_output_tokens": 0}\nfor (let i = 0; i < 3000; i++) text(${JSON.stringify(chunk)});`,
			session,
		});
		expect(unlimited.isError).toBeUndefined();
		expect(unlimited.details?.outputTruncated).toBeUndefined();
		expect(unlimited.details?.meta).toBeUndefined();
		const unlimitedText = unlimited.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(unlimitedText).not.toContain("output truncated");
		expect(unlimitedText.length).toBeGreaterThan(1_000_000);

		// A negative value is not a valid option: the upstream source parser rejects it before
		// the budget runs, so it can never silently shrink or disable the budget.
		const negative = await executeCodemode({
			toolCallId: "cm-negative",
			code: `// @options: {"max_output_tokens": -5}\nreturn 1;`,
			session,
		});
		expect(negative.isError).toBe(true);
		const negativeText = negative.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(negativeText).toContain("non-negative safe integer");
	}, 30_000);

	it("assigns sequential nested call ids at record creation", async () => {
		const { session } = sessionWith([
			tool("echo", args => text(String((args as { v: number }).v))),
			tool("fail", () => {
				throw new Error("nope");
			}),
		]);
		const result = await executeCodemode({
			toolCallId: "cm-ids",
			code: `await tools.echo({ v: 1 }); try { await tools.fail({}); } catch {} return await tools.echo({ v: 2 });`,
			session,
		});
		expect(result.details?.calls.map(call => call.id)).toEqual(["cm-ids/1", "cm-ids/2", "cm-ids/3"]);
		expect(result.details?.calls.every(call => !call.id.endsWith("/?"))).toBe(true);
	}, 30_000);

	it("marks a column-capped read as truncated in the script value", async () => {
		const read = tool("read", () => ({
			content: [{ type: "text", text: "long line…" }],
			details: {
				structuredContent: { text: "long line…", truncated: true },
			},
		}));
		const { session } = sessionWith([read]);
		const result = await executeCodemode({
			toolCallId: "cm-col",
			code: `const v = await tools.read({ path: "long.txt" }); return JSON.stringify({ truncated: v.truncated, next: v.nextOffset ?? null });`,
			session,
		});
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain('{"truncated":true,"next":null}');
	}, 30_000);

	it("keeps a failed nested task's salvaged usage", async () => {
		const task = tool("task", () => ({
			content: [{ type: "text", text: "subagent failed" }],
			details: { usage: { input: 40, output: 10, totalTokens: 50, cost: { total: 0.25 } } },
			isError: true,
		}));
		const { session } = sessionWith([task]);
		const result = await executeCodemode({
			toolCallId: "cm-task-fail",
			code: `try { await tools.task({ prompt: "x" }); } catch {} return "done";`,
			session,
		});
		expect(result.details?.calls[0]?.usage).toEqual({
			input: 40,
			output: 10,
			totalTokens: 50,
			cost: { total: 0.25 },
		});
	}, 30_000);

	it("pauses the script deadline while a nested tool is in flight", async () => {
		const slow = tool("slow", async () => {
			await new Promise(resolve => setTimeout(resolve, 1300));
			return text("slow done");
		});
		const { session } = sessionWith([slow]);
		const result = await executeCodemode({
			toolCallId: "cm-pause",
			code: `// @options: {"timeout_ms": 1000}\nconst v = await tools.slow({}); return v;`,
			session,
		});
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("slow done");
	}, 30_000);

	it("admits a codemode script started by a nested task without worker starvation", async () => {
		const nested = tool("nested", async () => {
			const child = await executeCodemode({ toolCallId: "cm-child", code: `return "child-ok";`, session });
			const out = child.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
			return text(out);
		});
		const session = sessionWith([nested]).session;
		const run = (toolCallId: string) =>
			executeCodemode({
				toolCallId,
				code: `const v = await tools.nested({}); return v;`,
				session,
			});
		const [a, b] = await Promise.all([run("cm-root-a"), run("cm-root-b")]);
		expect(a.isError).toBeUndefined();
		expect(b.isError).toBeUndefined();
		expect(a.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain("child-ok");
		expect(b.content.map(block => (block.type === "text" ? block.text : "")).join("\n")).toContain("child-ok");
	}, 30_000);

	it("renders real parameter types in declarations via the wire schema", () => {
		const read = {
			name: "read",
			description: "read",
			parameters: type({ path: "string" }),
			execute: async () => text("ok"),
		} as unknown as AgentTool;
		const { declarations } = buildCodemodeCatalog([{ tool: read, description: "read" }]);
		expect(declarations.get("read")).toContain("path: string");
	});

	it("namespaces reserved MCP server names and aliases tools.<namespace>.<method>", () => {
		const mcp = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text("ok"), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const entries = [mcp("fetch", "a"), mcp("fetch", "b"), mcp("fetch", "c")];
		const grouped = buildCodemodeCatalog(
			entries.map(entry => ({ tool: entry, description: entry.description })),
			2,
		);
		expect(grouped.catalog.namespaces.map(namespace => namespace.name)).toEqual(["fetch_mcp"]);
		expect(grouped.catalog.tools.every(entry => entry.namespace === "fetch_mcp")).toBe(true);
		expect(grouped.aliases.get("fetch_mcp__a")).toBe("mcp__fetch_a");
	});

	it("lists connecting MCP servers as pending namespaces in the discovery catalog", () => {
		const { session } = sessionWith([]);
		const manager = {
			listServers: () => [{ name: "github", origin: "config", transport: "stdio", status: "connecting", tools: [] }],
			waitForPendingConnections: () => Promise.resolve(),
		};
		const { catalog } = buildCodemodeSnapshot({ ...session, mcpManager: manager } as never);
		expect(catalog.namespaces).toEqual([
			{
				name: "github",
				description: "MCP server github (connecting)",
				aliases: ["github"],
				pending: true,
			},
		]);
	});

	it("advertises pending servers before connection even when namespaceThreshold is 0", () => {
		const { session } = sessionWith([]);
		const manager = {
			listServers: () => [{ name: "fetch", origin: "config", transport: "stdio", status: "connecting", tools: [] }],
			waitForPendingConnections: () => Promise.resolve(),
		};
		const { pendingNamespaces, catalog } = buildCodemodeSnapshot({ ...session, mcpManager: manager } as never);
		expect(pendingNamespaces).toEqual([{ name: "fetch_mcp", servers: ["fetch"] }]);
		expect(catalog.namespaces).toEqual([
			{
				name: "fetch_mcp",
				description: "MCP server fetch (connecting)",
				aliases: ["fetch"],
				pending: true,
			},
		]);
	});

	it("merges a pending server into an existing namespace with the same sanitized base", () => {
		const mcp = (server: string, toolName: string): AgentTool => {
			const entry = tool(`mcp__${server}_${toolName}`, () => text("ok"), `${toolName} on ${server}`);
			Object.assign(entry, { mcpServerName: server, mcpToolName: toolName });
			return entry;
		};
		const entries = [mcp("foo.bar", "a"), mcp("foo.bar", "b"), mcp("foo.bar", "c")];
		const { session } = sessionWith(entries, { settings: { "mcp.namespaceThreshold": 2 } });
		const manager = {
			listServers: () => [
				{ name: "foo_bar", origin: "config", transport: "stdio", status: "connecting", tools: [] },
			],
			waitForPendingConnections: () => Promise.resolve(),
		};
		const snapshot = buildCodemodeSnapshot({ ...session, mcpManager: manager } as never);
		expect(snapshot.pendingNamespaces).toEqual([{ name: "foo_bar", servers: ["foo_bar"] }]);
		expect(snapshot.catalog.namespaces).toEqual([
			{
				name: "foo_bar",
				description: "MCP server foo.bar, foo_bar (connecting)",
				aliases: ["foo.bar", "foo_bar"],
				pending: true,
			},
		]);
	});

	it("routes a call through the one pending namespace shared by two connecting servers", async () => {
		const { session } = sessionWith([]);
		const registry = new Map<string, AgentTool>();
		const connecting = Promise.withResolvers<void>();
		const waiting = Promise.withResolvers<void>();
		const live = {
			...session,
			mcpManager: {
				listServers: () => [
					{ name: "foo.bar", origin: "config", transport: "stdio", status: "connecting", tools: [] },
					{ name: "foo_bar", origin: "config", transport: "stdio", status: "connecting", tools: [] },
				],
				waitForPendingConnections: () => {
					waiting.resolve();
					return connecting.promise;
				},
			},
			getToolForEvalBridge: (name: string) => registry.get(name),
			getToolByName: (name: string) => registry.get(name),
			getEvalBridgeToolNames: () => [...registry.keys()],
			getAdvertisedEvalToolNames: () => [...registry.keys()],
		} as never;
		const resultPromise = executeCodemode({
			toolCallId: "cm-two-pending",
			code: `return await tools.foo_bar.ping({});`,
			session: live,
		});
		// Let the script reach the pending wait, then let the dot-named server arrive.
		await waiting.promise;
		const arrived = tool("mcp__foo_bar_ping", () => text("foo pong"), "ping");
		Object.assign(arrived, { mcpServerName: "foo.bar", mcpToolName: "ping" });
		registry.set(arrived.name, arrived);
		connecting.resolve();
		const result = await resultPromise;
		expect(result.isError).toBeUndefined();
		const output = result.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(output).toContain("foo pong");
		expect(result.details?.calls[0]?.id).toBe("cm-two-pending/1");
	}, 30_000);

	it("names a pending server exactly as its namespace once grouped, at any threshold", () => {
		const { session } = sessionWith([]);
		const manager = {
			listServers: () => [
				{ name: "fetch", origin: "config", transport: "stdio", status: "connecting", tools: [] },
				{ name: "123", origin: "config", transport: "stdio", status: "connecting", tools: [] },
			],
			waitForPendingConnections: () => Promise.resolve(),
		};
		for (const threshold of [0, 1, 12]) {
			const live = {
				...session,
				settings: Settings.isolated({ "mcp.namespaceThreshold": threshold }),
				mcpManager: manager,
			} as never;
			const pending = buildCodemodeSnapshot(live).pendingNamespaces;
			expect(pending.map(entry => entry.name).sort()).toEqual(["fetch_mcp", "mcp_123"]);
		}
		// And the assigned namespace of the grouped server uses the same name.
		const entries = [tool("mcp__fetch_a", () => text("a")), tool("mcp__fetch_b", () => text("b"))];
		for (const entry of entries) {
			Object.assign(entry, {
				mcpServerName: "fetch",
				mcpToolName: entry.name.slice("mcp__fetch_".length),
			});
		}
		const grouped = buildCodemodeCatalog(
			entries.map(entry => ({ tool: entry, description: entry.description })),
			1,
		);
		expect(grouped.catalog.namespaces.map(namespace => namespace.name)).toEqual(["fetch_mcp"]);
	});

	it("rejects a pending call and a discovery lookup immediately when the script is aborted", async () => {
		const { session } = sessionWith([]);
		const never = Promise.withResolvers<void>();
		const firstEntered = Promise.withResolvers<void>();
		const secondEntered = Promise.withResolvers<void>();
		let waitCalls = 0;
		const manager = {
			listServers: () => [{ name: "fetch", origin: "config", transport: "stdio", status: "connecting", tools: [] }],
			waitForPendingConnections: () => {
				waitCalls++;
				(waitCalls === 1 ? firstEntered : secondEntered).resolve();
				return never.promise;
			},
		};
		const live = { ...session, mcpManager: manager } as never;

		// Pending tool call: once the script is inside the pending wait, aborting rejects it at
		// once rather than after the 60s cap.
		const callController = new AbortController();
		const callResult = executeCodemode({
			toolCallId: "cm-abort-pending",
			code: `return await tools.fetch_mcp__ping({});`,
			session: live,
			signal: callController.signal,
		});
		await firstEntered.promise;
		expect(waitCalls).toBe(1);
		callController.abort(new Error("user cancelled"));
		const call = await callResult;
		expect(call.isError).toBe(true);
		const callText = call.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(callText).toMatch(/aborted|cancelled/i);

		// Discovery lookup: `api("fetch_mcp")` waits on the pending namespace and abort rejects it too.
		const lookupController = new AbortController();
		const lookupResult = executeCodemode({
			toolCallId: "cm-abort-lookup",
			code: `const d = await api("fetch_mcp"); return d;`,
			session: live,
			signal: lookupController.signal,
		});
		// The same manager's wait is entered again by the lookup.
		await secondEntered.promise;
		lookupController.abort(new Error("user cancelled"));
		const lookup = await lookupResult;
		expect(lookup.isError).toBe(true);
		const lookupText = lookup.content.map(block => (block.type === "text" ? block.text : "")).join("\n");
		expect(lookupText).toMatch(/aborted|cancelled/i);
	}, 30_000);

	it("groups two connecting servers that sanitize to one base into one pending namespace", () => {
		const { session } = sessionWith([]);
		const manager = {
			listServers: () => [
				{ name: "foo.bar", origin: "config", transport: "stdio", status: "connecting", tools: [] },
				{ name: "foo_bar", origin: "config", transport: "stdio", status: "connecting", tools: [] },
			],
			waitForPendingConnections: () => Promise.resolve(),
		};
		const { pendingNamespaces, catalog } = buildCodemodeSnapshot({ ...session, mcpManager: manager } as never);
		expect(pendingNamespaces).toEqual([{ name: "foo_bar", servers: ["foo.bar", "foo_bar"] }]);
		expect(catalog.namespaces).toEqual([
			{
				name: "foo_bar",
				description: "MCP server foo.bar, foo_bar (connecting)",
				aliases: ["foo.bar", "foo_bar"],
				pending: true,
			},
		]);
	});

	it("hides direct declarations except codemode and loop essentials in only mode", () => {
		const selected = ["codemode", "read", "glob", "mcp__github_list", "task", "ask", "todo", "yield", "wait", "goal"];
		// off/on: nothing hidden.
		expect(
			codemodeOnlyHiddenNames(
				selected.map(name => ({ name })),
				{ only: false, planModeEnabled: false },
			).size,
		).toBe(0);
		// only without codemode selected: nothing hidden (the setting only applies while codemode is on).
		expect(
			codemodeOnlyHiddenNames(
				selected.filter(name => name !== "codemode").map(name => ({ name })),
				{ only: true, planModeEnabled: false },
			).size,
		).toBe(0);
		const hidden = codemodeOnlyHiddenNames(
			selected.map(name => ({ name })),
			{ only: true, planModeEnabled: false },
		);
		expect([...hidden].sort()).toEqual(["glob", "mcp__github_list", "read"]);
		// Prototype names must not bypass the allowlist.
		expect([
			...codemodeOnlyHiddenNames(
				["codemode", "toString"].map(name => ({ name })),
				{ only: true, planModeEnabled: false },
			),
		]).toEqual(["toString"]);
	});

	it("keeps write and edit top-level while planning under codemode: only, and drops the exception on plan exit", () => {
		const selected = ["codemode", "read", "write", "edit", "glob"].map(name => ({ name }));
		const planning = codemodeOnlyHiddenNames(selected, { only: true, planModeEnabled: true });
		expect([...planning].sort()).toEqual(["glob", "read"]);
		const afterExit = codemodeOnlyHiddenNames(selected, { only: true, planModeEnabled: false });
		expect([...afterExit].sort()).toEqual(["edit", "glob", "read", "write"]);
	});

	it("exposes the codemode tool class with its session catalog description", () => {
		const { session } = sessionWith([tool("read", () => text(""))]);
		const codemode = new CodemodeTool(session);
		expect(codemode.name).toBe("codemode");
		expect(codemode.loadMode).toBe("essential");
		expect(codemode.description).toContain("tools.<name>");
		expect(codemode.description).toContain("do not declare a local variable named `api`");
		expect(codemode.description).toContain("read");
	});

	it("freezes the provider description on the advertised snapshot while doc topics stay live", () => {
		const registry = new Map<string, AgentTool>();
		const read = tool("read", () => text(""), "read tool");
		registry.set(read.name, read);
		const { session: base } = sessionWith([]);
		// PromptSurface commits one snapshot; the provider description reads that committed value.
		const advertised = buildCodemodeSnapshot({
			...base,
			getToolByName: (name: string) => registry.get(name),
			getEvalBridgeToolNames: () => [...registry.keys()],
		} as never);
		const session: ToolSession = {
			...base,
			getToolByName: name => registry.get(name),
			getToolForEvalBridge: name => registry.get(name),
			getEvalBridgeToolNames: () => [...registry.keys()],
			getAdvertisedEvalToolNames: () => [...registry.keys()],
			getAdvertisedCodemodeSnapshot: () => advertised,
		};
		const codemode = new CodemodeTool(session);
		const rendered = codemode.description;
		expect(rendered).toContain("read");
		// A tool enabled after the description was rendered stays out of the frozen text...
		const late = tool("late", () => text("late"), "late tool");
		registry.set(late.name, late);
		expect(codemode.description).toBe(rendered);
		expect(codemode.description).not.toContain("late");
		// ...while `help://codemode/tools` reflects the live catalog.
		expect(codemode.docTopics().tools).toContain("late");
		expect(codemode.docTopics().overview).toContain("codemode");
	});
});

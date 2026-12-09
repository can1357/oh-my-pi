import { describe, expect, it, vi } from "bun:test";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, JudgmentResult, Questions } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { ExtensionToolWrapper } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { CodingAgentSpeculativeExecutionHost } from "@oh-my-pi/pi-coding-agent/speculation/host";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import {
	cfgToolInterceptorRules,
	DEFAULT_TOOL_INTERCEPTOR_RULES,
	type ToolInterceptorRule,
} from "@oh-my-pi/pi-coding-agent/tools/settings";
import { createAiPermissionJudge, PermissionDeniedError, permissionService } from "../../src/permissions";

async function checkToolInterception(
	toolName: string,
	args: unknown,
	options: {
		availableTools?: readonly string[];
		toolAliases?: readonly string[];
		rules?: ToolInterceptorRule[];
		judge?: Judge | (() => Judge | undefined);
		timeoutMs?: number;
		signal?: AbortSignal;
	} = {},
): Promise<{ block: boolean; message?: string; suggestedTool?: string }> {
	const settings = Settings.isolated({
		"tools.approvalMode": "yolo",
		"toolInterceptor.enabled": true,
		"toolInterceptor.rules": options.rules ?? DEFAULT_TOOL_INTERCEPTOR_RULES,
	});
	const decision = await permissionService.evaluate(
		{
			session_id: "__tool_intercept_test__",
			channel: "interactive",
			subject: {
				kind: "tool",
				name: toolName,
				tier: "exec",
				...(options.toolAliases?.length ? { aliases: [...options.toolAliases] } : {}),
			},
			args: args ?? {},
			targets: [],
			restriction_paths: [],
			available_tools: options.availableTools ? [...options.availableTools] : [],
			provider_safety_checks: [],
			has_ui: true,
			auto_approve: false,
			acp_bypass: false,
		},
		{
			settings,
			cwd: process.cwd(),
			judge: options.judge
				? createAiPermissionJudge(options.judge, toolName, args, { timeoutMs: options.timeoutMs })
				: undefined,
			signal: options.signal,
		},
	);
	if (decision.action === "deny") {
		return {
			block: true,
			message: decision.reason ?? decision.directions,
			suggestedTool: decision.suggested_tool || undefined,
		};
	}
	return { block: false };
}

function formatInterceptionDenyReason(result: { block: boolean; message?: string; suggestedTool?: string }): string {
	return new PermissionDeniedError(
		{
			action: "deny",
			rule_id: "builtin.tool_interceptor",
			reason: result.message,
			suggested_tool: result.suggestedTool,
		},
		"tool",
	).message;
}

const ALL_DEDICATED_TOOLS = ["read", "write", "edit", "grep", "glob", "bash"];

function makeMockJudge(decide: (question: string, request: JudgmentRequest) => number) {
	const spy = vi.fn(async <Q extends Questions>(request: JudgmentRequest<Q>): Promise<JudgmentResult<Q>> => {
		const answers: Record<string, unknown> = {};
		for (const [id, q] of Object.entries(request.questions)) {
			answers[id] = { type: "noul", noul: decide(q.instructions, request) };
		}
		return {
			api: "typesafe",
			provider: "typesafe",
			model: "jev-latest",
			answers: answers as JudgmentResult<Q>["answers"],
			usage: {
				input: 10,
				output: 2,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 12,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
	});
	const judge: Judge = {
		label: "mock-judge",
		judge: spy as Judge["judge"],
	};
	return { judge, spy };
}

describe("toolInterceptor target selection and pattern matching", () => {
	it("applies a rule only to the tools named in tools (including wildcards)", async () => {
		const rules: ToolInterceptorRule[] = [
			{
				tools: "eval",
				pattern: "\\bforbiddenInEval\\b",
				message: "Blocked in eval.",
			},
			{
				tools: ["mcp__*"],
				pattern: "drop_table",
				message: "Do not drop tables via MCP.",
			},
		];

		expect((await checkToolInterception("eval", { code: "forbiddenInEval()" }, { rules })).block).toBe(true);
		expect((await checkToolInterception("bash", { command: "forbiddenInEval" }, { rules })).block).toBe(false);
		expect((await checkToolInterception("mcp__db_query", { query: "drop_table users" }, { rules })).block).toBe(true);
		expect(
			(
				await checkToolInterception(
					"write",
					{ path: "xd://mcp__db_query", content: JSON.stringify({ query: "drop_table users" }) },
					{ rules, toolAliases: ["mcp__db_query"] },
				)
			).block,
		).toBe(true);
	});

	it("blocks synchronous pattern-only rules without invoking the judge", async () => {
		const { judge, spy } = makeMockJudge(() => 1.0);
		const rules: ToolInterceptorRule[] = [
			{
				tools: ["eval"],
				pattern: "\\bforbiddenSyncHelper\\s*\\(",
				message: "Do not call forbiddenSyncHelper in eval.",
			},
		];
		const result = await checkToolInterception(
			"eval",
			{ language: "js", code: "forbiddenSyncHelper()" },
			{ availableTools: ALL_DEDICATED_TOOLS, rules, judge },
		);

		expect(result.block).toBe(true);
		expect(result.message).toContain("Do not call forbiddenSyncHelper");
		expect(spy).not.toHaveBeenCalled();
	});
});

describe("judge-backed question rules with optional pattern prefilter", () => {
	it("skips calling the judge when no rule's pattern prefilter matches (including in-memory JSON.parse and fetch)", async () => {
		const { judge, spy } = makeMockJudge(() => 1.0);
		for (const params of [
			{ language: "py", code: "print(sum(x * x for x in range(100)))" },
			{
				language: "js",
				code: 'const parsed = JSON.parse("{\\"ok\\":true}"); console.log(parsed.ok);',
			},
			{
				language: "js",
				code: 'const res = await fetch("http://127.0.0.1:8080/health", { method: "POST" }); console.log(res.status);',
			},
		]) {
			const result = await checkToolInterception("eval", params, {
				availableTools: ALL_DEDICATED_TOOLS,
				rules: DEFAULT_TOOL_INTERCEPTOR_RULES,
				judge,
			});
			expect(result.block).toBe(false);
		}
		expect(spy).not.toHaveBeenCalled();
	});

	it("routes tool.<name> cells to the judge and blocks only when the score meets threshold", async () => {
		const { judge, spy } = makeMockJudge((_question, request) => {
			const text = JSON.stringify(request.state);
			return text.includes("for (const target of targets)") ? 0.05 : 0.95;
		});

		const singleWrapper = await checkToolInterception(
			"eval",
			{ language: "js", code: 'return await tool.read({ path: "package.json" });' },
			{ availableTools: ALL_DEDICATED_TOOLS, rules: DEFAULT_TOOL_INTERCEPTOR_RULES, judge },
		);
		expect(singleWrapper.block).toBe(true);
		expect(singleWrapper.message).toContain("Do not call dedicated session tools");
		const loopOrchestration = await checkToolInterception(
			"eval",
			{
				language: "js",
				code: "for (const target of targets) {\n  results.push(await tool.grep({ pattern: target.symbol, path: target.dir }));\n}",
			},
			{ availableTools: ALL_DEDICATED_TOOLS, rules: DEFAULT_TOOL_INTERCEPTOR_RULES, judge },
		);
		expect(loopOrchestration.block).toBe(false);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("prefilters file-backed JSON cells for the judge and propagates suggestedTool and message", async () => {
		const { judge, spy } = makeMockJudge((_question, request) => {
			const text = JSON.stringify(request.state);
			return text.includes("statistics.median") ? 0.1 : 0.95;
		});

		const trivialJsonCell = [
			"import json, re",
			'art = output("0")',
			"data = json.loads(art)",
			'print([s for s in data.get("data", []) if "addr" in s])',
		].join("\n");

		const blocked = await checkToolInterception(
			"eval",
			{ language: "py", code: trivialJsonCell },
			{ availableTools: ALL_DEDICATED_TOOLS, rules: DEFAULT_TOOL_INTERCEPTOR_RULES, judge },
		);
		expect(blocked.block).toBe(true);
		expect(blocked.suggestedTool).toBe("read");
		expect(blocked.message).toContain("jq query selector");
		expect(spy).toHaveBeenCalledTimes(1);

		const aggregationCell = [
			"import csv, json, statistics",
			"with open('meta.json') as f:",
			"    meta = json.load(f)",
			"with open('per_metal.csv') as f:",
			"    rps = [float(r['req_per_s']) for r in csv.DictReader(f)]",
			"print(statistics.median(rps), statistics.stdev(rps))",
		].join("\n");

		const allowed = await checkToolInterception(
			"eval",
			{ language: "py", code: aggregationCell },
			{ availableTools: ALL_DEDICATED_TOOLS, rules: DEFAULT_TOOL_INTERCEPTOR_RULES, judge },
		);
		expect(allowed.block).toBe(false);
		expect(spy).toHaveBeenCalledTimes(2);
	});

	it("batches multiple matching question rules into a single judge request", async () => {
		const { judge, spy } = makeMockJudge(question => (question.includes("JSON") ? 0.9 : 0.2));
		const code = 'with open("data.json") as f:\n    print(json.loads(f.read())["items"])';

		const result = await checkToolInterception(
			"eval",
			{ language: "py", code },
			{ availableTools: ALL_DEDICATED_TOOLS, rules: DEFAULT_TOOL_INTERCEPTOR_RULES, judge },
		);

		expect(result.block).toBe(true);
		expect(spy).toHaveBeenCalledTimes(1);
		const firstCallQuestions = Object.keys(spy.mock.calls[0]![0].questions);
		expect(firstCallQuestions.length).toBeGreaterThanOrEqual(2);
	});

	it("short-circuits synchronous pattern-only deny rules before invoking async judge rules", async () => {
		const rules: ToolInterceptorRule[] = [
			{
				tools: ["eval"],
				pattern: "\\bdangerousCall\\s*\\(",
				question: "Is this dangerousCall targeting production?",
				message: "Earlier judged rule matched.",
			},
			{
				tools: ["eval"],
				pattern: "\\bdangerousCall\\s*\\(",
				message: "Later pattern-only fallback matched.",
			},
		];

		const { judge: highJudge, spy } = makeMockJudge(() => 0.9);
		const syncWins = await checkToolInterception(
			"eval",
			{ language: "js", code: "dangerousCall('prod')" },
			{ rules, judge: highJudge },
		);
		expect(syncWins.block).toBe(true);
		expect(syncWins.message).toBe("Later pattern-only fallback matched.");
		expect(spy).not.toHaveBeenCalled();
	});

	it("does not block on a hybrid rule's pattern hit when no judge is available", async () => {
		const rules: ToolInterceptorRule[] = [
			{
				tools: ["eval"],
				pattern: "\\bdangerousCall\\s*\\(",
				question: "Is this dangerousCall targeting production?",
				message: "Judged rule matched.",
			},
		];
		const result = await checkToolInterception(
			"eval",
			{ language: "js", code: "dangerousCall('prod')" },
			{ rules, judge: () => undefined },
		);
		expect(result.block).toBe(false);
	});

	it("does not block when the suggested replacement tool is unavailable in the session", async () => {
		const { judge, spy } = makeMockJudge(() => 1.0);
		const result = await checkToolInterception(
			"eval",
			{ language: "py", code: 'open("package.json").read()' },
			{ availableTools: ["eval"], rules: DEFAULT_TOOL_INTERCEPTOR_RULES, judge },
		);

		expect(result.block).toBe(false);
		expect(spy).not.toHaveBeenCalled();
	});

	it("matches toolAliases such as customWireName or policyKey against rule tools", async () => {
		const { judge, spy } = makeMockJudge(() => 0.95);
		const result = await checkToolInterception(
			"edit",
			{ input: "*** Begin Patch\n*** End Patch" },
			{
				toolAliases: ["apply_patch"],
				rules: [
					{
						tools: ["apply_patch"],
						question: "Should this edit use a different tool?",
						message: "Intercepted via alias.",
					},
				],
				judge,
			},
		);

		expect(result.block).toBe(true);
		expect(result.message).toBe("Intercepted via alias.");
		expect(spy).toHaveBeenCalledTimes(1);
	});
});

describe("ExtensionToolWrapper pre-approval interception across tools", () => {
	it("rejects an intercepted tool call in always-ask mode without prompting the user", async () => {
		const select = vi.fn(async () => "Approve");
		const executeSpy = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "ran" }],
			details: undefined,
		}));
		const { judge, spy: judgeSpy } = makeMockJudge(() => 0.92);

		const settings = Settings.isolated({
			"tools.approvalMode": "always-ask",
			"toolInterceptor.enabled": true,
			"toolInterceptor.rules": DEFAULT_TOOL_INTERCEPTOR_RULES,
			"eval.autoBackground.enabled": false,
		});
		const session = {
			cwd: process.cwd(),
			hasUI: true,
			getSessionFile: () => null,
			settings,
		} as unknown as ToolSession;
		const evalTool = new EvalTool(session, { proxyExecutor: executeSpy });
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => true,
			getUIContext: () => ({ select }),
			hasSessionApproval: () => false,
			getJudge: () => judge,
			sessionSettings: settings,
			sessionId: "tool-interceptor-test",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(evalTool as unknown as Tool, runner);
		const ctx = {
			settings,
			toolNames: ALL_DEDICATED_TOOLS,
		} as unknown as AgentToolContext;

		await expect(
			wrapper.execute(
				"call-1",
				{ language: "py", code: 'import subprocess\nsubprocess.run(["go", "doc", "net/http"])' },
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("Do not use `eval` to run standalone shell commands; use the `bash` tool directly.");

		expect(judgeSpy).toHaveBeenCalledTimes(1);
		expect(select).not.toHaveBeenCalled();
		expect(executeSpy).not.toHaveBeenCalled();
	});

	it("intercepts arbitrary non-eval tools when configured in toolInterceptor.rules", async () => {
		const select = vi.fn(async () => "Approve");
		const executeSpy = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "deployed" }],
			details: undefined,
		}));
		const { judge } = makeMockJudge(() => 0.95);
		const rules: ToolInterceptorRule[] = [
			{
				tools: ["mcp__deploy_*"],
				question: "Does this request deploy to production without a change-request ticket?",
				message: "Include a CR ticket ID before calling mcp__deploy_service.",
			},
		];
		const settings = Settings.isolated({
			"tools.approvalMode": "always-ask",
			"toolInterceptor.enabled": true,
			"toolInterceptor.rules": rules,
		});
		const customTool: AgentTool = {
			name: "mcp__deploy_service",
			label: "Deploy",
			description: "Deploy service",
			parameters: {} as never,
			approval: "exec",
			execute: executeSpy,
		};
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => true,
			getUIContext: () => ({ select }),
			hasSessionApproval: () => false,
			getJudge: () => judge,
			sessionSettings: settings,
			sessionId: "tool-interceptor-mcp-test",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(customTool, runner);

		await expect(
			wrapper.execute("call-mcp", { environment: "production" } as never, undefined, undefined, {
				settings,
				toolNames: ["mcp__deploy_service"],
			} as unknown as AgentToolContext),
		).rejects.toThrow("Include a CR ticket ID before calling mcp__deploy_service.");

		expect(select).not.toHaveBeenCalled();
		expect(executeSpy).not.toHaveBeenCalled();
	});

	it("skips whenPolicy: 'prompt' rules when a bash call is already allowed by bash.patterns", async () => {
		const select = vi.fn(async () => "Approve");
		const executeSpy = vi.fn(async () => ({
			content: [{ type: "text" as const, text: "clean" }],
			details: undefined,
		}));
		const { judge, spy: judgeSpy } = makeMockJudge(() => 0.95);
		const rules: ToolInterceptorRule[] = [
			{
				tools: ["bash"],
				whenPolicy: "prompt",
				question: "Is this unapproved bash command doing ad-hoc file parsing that belongs in read?",
				message: "Use the read tool instead of unapproved ad-hoc bash parsing.",
			},
		];
		const settings = Settings.isolated({
			"tools.approvalMode": "write",
			"tools.approval": { bash: "prompt" },
			"toolInterceptor.enabled": true,
			"toolInterceptor.rules": rules,
		});
		const bashLikeTool: AgentTool = {
			name: "bash",
			label: "Bash",
			description: "Run bash",
			parameters: {} as never,
			approval: (args: unknown) => {
				const cmd = (args as { command?: string } | undefined)?.command ?? "";
				return cmd.startsWith("git status") ? { tier: "write", policy: "allow" } : "exec";
			},
			execute: executeSpy,
		};
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			hasUI: () => true,
			getUIContext: () => ({ select }),
			hasSessionApproval: () => false,
			getJudge: () => judge,
			sessionSettings: settings,
			sessionId: "tool-interceptor-bash-policy-test",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(bashLikeTool, runner);
		const ctx = {
			settings,
			toolNames: ALL_DEDICATED_TOOLS,
		} as unknown as AgentToolContext;

		const allowedResult = await wrapper.execute(
			"call-bash-allowed",
			{ command: "git status" } as never,
			undefined,
			undefined,
			ctx,
		);
		expect(allowedResult.content[0]).toEqual({ type: "text", text: "clean" });
		expect(judgeSpy).not.toHaveBeenCalled();
		expect(select).not.toHaveBeenCalled();

		await expect(
			wrapper.execute(
				"call-bash-prompting",
				{ command: "python3 -c 'print(1)'" } as never,
				undefined,
				undefined,
				ctx,
			),
		).rejects.toThrow("Use the read tool instead of unapproved ad-hoc bash parsing.");
		expect(judgeSpy).toHaveBeenCalledTimes(1);
		expect(select).not.toHaveBeenCalled();
	});

	it("vetoes speculative execution in CodingAgentSpeculativeExecutionHost only for tools targeted by toolInterceptor.rules", async () => {
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"toolInterceptor.enabled": true,
			"toolInterceptor.rules": [
				...DEFAULT_TOOL_INTERCEPTOR_RULES,
				{
					tools: ["task"],
					pattern: "forbiddenTask",
					message: "Task intercepted.",
				},
			],
		});
		const toolSession = {
			cwd: process.cwd(),
			getToolContext: () => ({ toolNames: [...ALL_DEDICATED_TOOLS, "eval", "task"] }) as unknown as AgentToolContext,
		} as unknown as ToolSession;
		const host = new CodingAgentSpeculativeExecutionHost(settings, toolSession, {
			hasHandlers: () => false,
		});

		const taskLaunch = host.authorizeLaunch({
			tool: { name: "task", approval: "exec" },
			toolCall: { type: "toolCall", id: "call-task", name: "task", arguments: {} },
			args: { tasks: [] },
		});
		expect(taskLaunch).toEqual({ allowed: false, reason: "active tool interceptor rule" });

		const untargetedLaunch = host.authorizeLaunch({
			tool: { name: "bash", approval: "exec" },
			toolCall: { type: "toolCall", id: "call-bash", name: "bash", arguments: {} },
			args: { command: "echo ok" },
		});
		expect(untargetedLaunch).toEqual({ allowed: true });
	});

	it("validates toolInterceptor.rules entries and rejects malformed rules or regexes", () => {
		const settings = Settings.isolated();
		expect(() =>
			cfgToolInterceptorRules.override(settings, [{ tools: ["eval"], pattern: "[unclosed", message: "Bad regex." }]),
		).toThrow(/invalid regex/);
		expect(() =>
			cfgToolInterceptorRules.override(settings, [
				{ tools: ["eval"], pattern: "foo", threshold: 1.5, message: "Bad threshold." },
			]),
		).toThrow(/threshold/);
		expect(() =>
			cfgToolInterceptorRules.override(settings, [{ tools: ["eval"], message: "Missing pattern and question." }]),
		).toThrow(/must specify 'pattern' and\/or 'question'/);
		expect(() =>
			cfgToolInterceptorRules.override(settings, [
				{
					rules: [{ tools: ["eval"], pattern: "foo", message: "Nested without path." }],
				} as unknown as ToolInterceptorRule,
			]),
		).toThrow(/must specify a non-empty 'path'/);
		expect(() =>
			cfgToolInterceptorRules.override(settings, [
				{
					pattern: "foo",
					message: "Mixed inline + nested without path.",
					rules: [{ tools: ["eval"], pattern: "bar", message: "Nested." }],
				} as unknown as ToolInterceptorRule,
			]),
		).toThrow(/must specify a non-empty 'path'/);
	});

	it("inspects non-command/code arguments for arbitrary tools and requires availableTools for suggestedTool", async () => {
		const mcpRules: ToolInterceptorRule[] = [
			{
				tools: ["mcp__deploy_*"],
				pattern: "\\bproduction\\b",
				message: "Include a CR ticket for production deploys.",
			},
		];
		const mcpResult = await checkToolInterception(
			"mcp__deploy_service",
			{ command: "deploy", environment: "production", title: "prod release" },
			{ rules: mcpRules },
		);
		expect(mcpResult.block).toBe(true);
		const titleResult = await checkToolInterception(
			"mcp__create_ticket",
			{ title: "production hotfix", summary: "ok" },
			{ rules: mcpRules.map(r => ({ ...r, tools: ["mcp__create_ticket"] })) },
		);
		expect(titleResult.block).toBe(true);

		const gatedRules: ToolInterceptorRule[] = [
			{
				tools: ["eval"],
				suggestedTool: "read",
				pattern: "\\bopen\\(",
				message: "Use read instead.",
			},
		];
		expect((await checkToolInterception("eval", { code: 'open("a")' }, { rules: gatedRules })).block).toBe(false);
		expect(
			(await checkToolInterception("eval", { code: 'open("a")' }, { availableTools: ["read"], rules: gatedRules }))
				.block,
		).toBe(true);
	});

	it("fails open on judge errors/timeouts, rethrows caller abort, and cancels preflight in ExtensionToolWrapper", async () => {
		const rules: ToolInterceptorRule[] = [
			{
				tools: ["mcp__*"],
				question: "Is this risky?",
				message: "Blocked.",
			},
		];
		const throwingJudge: Judge = {
			label: "throwing",
			judge: async () => {
				throw new Error("provider 503");
			},
		};
		const failedOpen = await checkToolInterception("mcp__op", { x: 1 }, { rules, judge: throwingJudge });
		expect(failedOpen.block).toBe(false);

		const nonCooperativeJudge: Judge = {
			label: "hung",
			judge: async () => {
				const { promise } = Promise.withResolvers<never>();
				return await promise;
			},
		};
		const timedOut = await checkToolInterception(
			"mcp__op",
			{ x: 1 },
			{ rules, judge: nonCooperativeJudge, timeoutMs: 15 },
		);
		expect(timedOut.block).toBe(false);

		const fallbackWithThrowingResolver = await checkToolInterception(
			"mcp__op",
			{ x: 1 },
			{
				rules: [...rules, { tools: ["mcp__op"], pattern: "1", message: "Pattern fallback." }],
				judge: () => {
					throw new Error("resolver failed");
				},
			},
		);
		expect(fallbackWithThrowingResolver).toEqual({
			block: true,
			message: "Pattern fallback.",
			suggestedTool: undefined,
		});
		const abortController = new AbortController();
		abortController.abort(new Error("caller cancelled"));
		await expect(
			checkToolInterception("mcp__op", { x: 1 }, { rules, judge: throwingJudge, signal: abortController.signal }),
		).rejects.toThrow();

		const cancelPreflight = vi.fn();
		const settings = Settings.isolated({
			"tools.approvalMode": "yolo",
			"toolInterceptor.enabled": true,
			"toolInterceptor.rules": [
				{
					tools: ["mcp__op"],
					suggestedTool: "read",
					pattern: "trigger",
					message: "Blocked op.",
				},
			],
		});
		const customTool: AgentTool = {
			name: "mcp__op",
			label: "Op",
			description: "Op",
			parameters: {} as never,
			approval: "exec",
			execute: vi.fn(async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} })),
		};
		const runner = {
			hasHandlers: () => false,
			consumeToolCallEmitted: () => false,
			runToolCallPreflightBefore: async () => undefined,
			cancelToolCallPreflight: cancelPreflight,
			hasUI: () => false,
			hasSessionApproval: () => false,
			getJudge: () => undefined,
			sessionSettings: settings,
			sessionId: "abort-preflight-test",
			cwd: process.cwd(),
			runScoped: <T>(fn: () => T): T => fn(),
		} as unknown as ExtensionRunner;
		const wrapper = new ExtensionToolWrapper(customTool, runner);
		const liveAbort = new AbortController();
		liveAbort.abort();
		await expect(
			wrapper.execute("call-abort", { arg: "trigger" } as never, liveAbort.signal, undefined, {
				settings,
				toolNames: ["read", "mcp__op"],
			} as unknown as AgentToolContext),
		).rejects.toThrow();
		expect(cancelPreflight).toHaveBeenCalledWith("call-abort");

		await expect(
			wrapper.execute("call-suggested", { arg: "trigger" } as never, undefined, undefined, {
				settings,
				toolNames: ["read", "mcp__op"],
			} as unknown as AgentToolContext),
		).rejects.toThrow("Blocked op. (Suggested tool: `read`)");
		expect(formatInterceptionDenyReason({ block: true, message: "Already handled.", suggestedTool: "read" })).toBe(
			"Already handled. (Suggested tool: `read`)",
		);
		expect(
			formatInterceptionDenyReason({ block: true, message: "Stop reading files here.", suggestedTool: "read" }),
		).toBe("Stop reading files here. (Suggested tool: `read`)");
		expect(
			formatInterceptionDenyReason({ block: true, message: "Use the `read` tool instead.", suggestedTool: "read" }),
		).toBe("Use the `read` tool instead.");
	});
});

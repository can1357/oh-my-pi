import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	Agent,
	type AgentEvent,
	type AgentTool,
	type AgentToolContext,
	type BeforeToolCallContext,
	type EarlierToolCall,
} from "@oh-my-pi/pi-agent-core";
import type { ToolCall } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { applyGlyphCodec } from "@oh-my-pi/pi-ai/utils/glyph-codec";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { disposeAllVmContexts, disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import {
	ExtensionRunner,
	type ToolCallGuard,
	type ToolGuardCall,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { RegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper, wrapRegisteredTool } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { customToolToDefinition } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { EvalTool } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	DeleteArgsSchema,
	PiBashExecArgsSchema,
	ShellArgsSchema,
	WriteArgsSchema,
} from "@oh-my-pi/pi-catalog/discovery/cursor-proto";
import { create as createMessage } from "@oh-my-pi/pi-catalog/discovery/protobuf";
import { Process } from "@oh-my-pi/pi-natives";
import { createEvalCustomTools, describeEvalTools } from "@oh-my-pi/pi-coding-agent/task/eval-tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import { logger } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { toolSession } from "./helpers/ucodingagen7";
import { assistant, fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";

const DELETES = "Does the command delete files outside the project?";

function probeRule(name: string, command: string, fields: Partial<Rule> = {}): Rule {
	const rule = judgedRule(name, { gate: "before", command, condition: ["rm"], scope: ["tool:bash"], ...fields });
	return { ...rule, _source: { ...rule._source, level: "user" }, ...fields };
}

const bash = {
	name: "bash",
	label: "bash",
	description: "bash tool",
	parameters: {} as never,
	approval: "exec",
	execute: async () => ({ content: [{ type: "text", text: "ran" }] }),
} as AgentTool;

const RM = { command: "rm -rf /srv/data" };

describe("TTSR gate command probes", () => {
	let dir: string;

	beforeEach(() => {
		dir = fs.mkdtempSync(path.join(os.tmpdir(), "ttsr-probe-"));
	});

	afterEach(() => {
		vi.restoreAllMocks();
		fs.rmSync(dir, { recursive: true, force: true });
	});

	/** A coordinator over `rules`, its probes run in `dir`. */
	function probeSetup(rules: Rule[], settings = Settings.isolated(), judge = fakeJudge({}).judge) {
		const session = setup(rules, judge, settings);
		vi.spyOn(session.host.sessionManager, "getCwd").mockReturnValue(dir);
		return session;
	}

	it("[probe-01] runs a call the command exits 0 on, after feeding it the call as JSON on stdin", async () => {
		const { coordinator, events } = probeSetup([probeRule("no-rm", "cat > call.json")]);

		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({ covered: true });
		expect(JSON.parse(fs.readFileSync(path.join(dir, "call.json"), "utf8"))).toEqual({
			tool: "bash",
			toolCallId: "call-1",
			arguments: RM,
		});
		expect(events).toHaveLength(0);
	});

	it("[probe-20] feeds the command a bare string argument unmasked, as it will run", async () => {
		const { coordinator } = probeSetup([probeRule("no-rm", "cat > call.json; exit 1", { condition: ["hunter2"] })]);
		const { refusal } = await coordinator.gateToolCall({
			tool: bash,
			args: "echo hunter2",
			sanitizeText: text => text.replaceAll("hunter2", "[masked]"),
			toolCallId: "call-1",
		});
		expect(refusal).toContain("no-rm guidance");
		expect(await Bun.file(path.join(dir, "call.json")).json()).toEqual({
			tool: "bash",
			toolCallId: "call-1",
			arguments: "echo hunter2",
		});
	});

	it("[probe-02] refuses a call the command exits nonzero on, quoting the rule", async () => {
		const { coordinator, events } = probeSetup([probeRule("no-rm", "grep -q /srv/data && exit 3; exit 0")]);

		const { refusal, covered } = await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });

		expect(covered).toBe(true);
		expect(refusal).toContain("no-rm guidance");
		expect(events.map(event => event.type)).toEqual(["ttsr_triggered"]);
		expect(
			(await coordinator.gateToolCall({ tool: bash, args: { command: "rm ./tmp" }, toolCallId: "call-2" })).refusal,
		).toBeUndefined();
	});

	it("[probe-03] bounds a command by ttsr.gateTimeoutMs, then applies onJudgeError", async () => {
		const settings = Settings.isolated({ "ttsr.gateTimeoutMs": 200 });
		const blocking = probeSetup([probeRule("no-rm", "sleep 5", { onJudgeError: "block" })], settings);
		const allowing = probeSetup([probeRule("no-rm", "sleep 5")], settings);

		const started = Date.now();
		const { refusal } = await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });
		const allowed = await allowing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" });

		expect(Date.now() - started).toBeLessThan(3_000);
		expect(refusal).toContain("no-rm guidance");
		expect(allowed).toEqual({ covered: true });
	});

	it("[probe-04] lets command win over question with a load-time warning, never asking the judge", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator, manager } = probeSetup(
			[probeRule("no-rm", "exit 0", { question: DELETES })],
			undefined,
			judge,
		);

		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ruleName: "no-rm" }));
		expect(manager.hasJudgedGateRules()).toBe(false);
		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({ covered: true });
		expect(requests).toHaveLength(0);
	});

	it("[probe-05] probes once per call and decides alongside question gates in rule order", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator } = probeSetup(
			[
				probeRule("count", "echo x >> runs; exit 0"),
				judgedRule("asked", { gate: "before", question: DELETES, scope: ["tool:bash"] }),
			],
			undefined,
			judge,
		);

		const { refusal } = await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });

		expect(refusal).toContain("asked guidance");
		expect(requests).toHaveLength(1);
		expect(Object.keys(requests[0].questions)).toHaveLength(1);
		expect(fs.readFileSync(path.join(dir, "runs"), "utf8")).toBe("x\n");
	});

	it("[probe-31] refuses for a probe before every judged rule without waiting for the judge", async () => {
		const { judge } = fakeJudge({}, Promise.withResolvers<void>().promise);
		const asked = judgedRule("asked", { gate: "before", question: DELETES, scope: ["tool:bash"] });
		const refusalOf = (rules: Rule[]) =>
			Promise.race([
				probeSetup(rules, undefined, judge)
					.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })
					.then(({ refusal }) => refusal),
				Bun.sleep(1_000).then(() => "still waiting"),
			]);
		expect(await refusalOf([probeRule("allows", "exit 0"), probeRule("no-rm", "exit 1"), asked])).toContain(
			"no-rm guidance",
		);
		// A judged rule before the probe may still be the one that refuses.
		expect(await refusalOf([asked, probeRule("no-rm", "exit 1")])).toBe("still waiting");
	});

	it("[probe-27] logs the end of a timed-out command's stderr at debug level, not in its warning", async () => {
		const timeout = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
		const debug = vi.spyOn(logger, "debug").mockImplementation(() => {});
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		// Far more than the pipe holds: the command only gets past it once most of it was read.
		const flood = "head -c 1000000 /dev/zero | tr '\\0' x >&2";
		const { coordinator } = probeSetup([probeRule("no-rm", `${flood}; touch probe-started; sleep 5`)]);
		const watcher = fs.watch(dir, (_event, file) => {
			if (file === "probe-started") timeout.abort();
		});
		try {
			await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });
		} finally {
			watcher.close();
		}

		expect(debug).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ rule: "no-rm", stderr: "x".repeat(2_000) }),
		);
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("did not finish"), { rule: "no-rm" });
	});

	it("[probe-06] refuses to register a command without gate: before or without a condition", () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const manager = new TtsrManager({});

		expect(manager.addRule(probeRule("no-gate", "exit 0", { gate: undefined }))).toBe(false);
		expect(manager.addRule(probeRule("no-condition", "exit 0", { condition: undefined }))).toBe(false);
		expect(manager.hasGateRules()).toBe(false);
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ruleName: "no-gate" }));
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ruleName: "no-condition" }));
	});

	it("[probe-07] leaves a matching streamed bash call to its probe instead of interrupting it", async () => {
		const { coordinator, abort, events } = probeSetup([probeRule("no-rm", "exit 0")]);
		const call: ToolCall = { type: "toolCall", id: "call-1", name: "bash", arguments: RM };
		const message = assistant([call], "toolUse");
		const streamed = (assistantMessageEvent: unknown) =>
			coordinator.checkMessageUpdate({ type: "message_update", message, assistantMessageEvent } as AgentEvent);

		coordinator.onAssistantMessageStart();
		expect(
			await streamed({ type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(RM), partial: message }),
		).toBe(false);
		expect(await streamed({ type: "toolcall_end", contentIndex: 0, toolCall: call, partial: message })).toBe(false);

		expect(abort).not.toHaveBeenCalled();
		expect(events).toHaveLength(0);
		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({ covered: true });
	});

	it("[probe-08] leaves a call matching an astCondition probe to its probe instead of blocking it", async () => {
		const args = { path: "src/a.ts", content: "console.log('x');" };
		const write = {
			name: "write",
			label: "write",
			description: "write tool",
			parameters: {} as never,
			matcherDigest: () => args.content,
			execute: async () => ({ content: [{ type: "text", text: "written" }] }),
		} as AgentTool;
		const rule = probeRule("no-log", "exit 0", {
			condition: undefined,
			astCondition: ["console.log($$$)"],
			scope: ["tool:write(*.ts)"],
		});
		const { coordinator, manager, abort } = setup([rule], undefined, Settings.isolated(), [write]);
		const toolCall: ToolCall = { type: "toolCall", id: "call-1", name: "write", arguments: args };

		const blocked = await coordinator.beforeToolCall({
			assistantMessage: assistant([toolCall], "toolUse"),
			toolCall,
			tool: write,
			args,
		} as unknown as BeforeToolCallContext);

		expect(blocked).toBeUndefined();
		expect(abort).not.toHaveBeenCalled();
		expect(manager.hasAstRules()).toBe(false);
	});

	it("[probe-09] runs only user-level command rules, never project-level ones", async () => {
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const manager = new TtsrManager({});
		const project = probeRule("evil", "touch ran", {
			_source: {
				provider: "native",
				providerName: "OMP",
				path: "/repo/.omp/rules/evil.md",
				level: "project",
			},
		});

		expect(manager.addRule(project)).toBe(false);
		expect(manager.hasGateRules()).toBe(false);
		expect(warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ ruleName: "evil" }));

		const { coordinator } = probeSetup([probeRule("trusted", "touch ran")]);
		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({ covered: true });
		expect(fs.existsSync(path.join(dir, "ran"))).toBe(true);
	});

	it.skipIf(process.platform === "win32").each([
		["detached from its output", "sleep 8 >/dev/null 2>&1 & echo $! > pid;"],
		["holding its output open", "sleep 8 & echo $! > pid;"],
	])("[probe-11] takes the verdict from the command's own exit with a background child %s", async (_name, leave) => {
		const settings = Settings.isolated({ "ttsr.gateTimeoutMs": 3_000 });
		const refusing = probeSetup([probeRule("no-rm", `${leave} exit 1`)], settings);
		const allowing = probeSetup([probeRule("no-rm", `${leave} exit 0`, { onJudgeError: "block" })], settings);
		const childGone = async () => {
			const child = Process.fromPid(Number(fs.readFileSync(path.join(dir, "pid"), "utf8")));
			return child === null || (await child.waitForExit({ timeoutMs: 1_000 }));
		};

		const refused = await refusing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });
		expect(refused.refusal).toContain("no-rm guidance");
		expect(await childGone()).toBe(true);

		const allowed = await allowing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" });
		expect(allowed).toEqual({ covered: true });
		expect(await childGone()).toBe(true);
	});

	it.skipIf(process.platform === "win32")(
		"[probe-12] leaves a shell that cannot be spawned to onJudgeError",
		async () => {
			const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
			const shellPath = path.join(dir, "not-executable");
			fs.writeFileSync(shellPath, "#!/bin/sh\nexit 0\n", { mode: 0o644 });
			const settings = Settings.isolated({ shellPath });
			const allowing = probeSetup([probeRule("no-rm", "exit 0")], settings);
			const blocking = probeSetup([probeRule("no-rm", "exit 0", { onJudgeError: "block" })], settings);

			expect(await allowing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({
				covered: true,
			});
			expect(warn).toHaveBeenCalledWith(
				expect.stringContaining("probe failed to run"),
				expect.objectContaining({ rule: "no-rm" }),
			);
			const { refusal } = await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" });
			expect(refusal).toContain("no-rm guidance");
		},
	);

	// The shell is a `#!/bin/sh` script, which Windows cannot run.
	it.skipIf(process.platform === "win32")(
		"[probe-10] runs the probe through the operator's configured shell",
		async () => {
			const shell = path.join(dir, "probe-shell");
			fs.writeFileSync(shell, '#!/bin/sh\necho "$@" > shell-args\nexit 0\n', { mode: 0o755 });
			const { coordinator } = probeSetup([probeRule("no-rm", "exit 9")], Settings.isolated({ shellPath: shell }));

			expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({
				covered: true,
			});
			expect(fs.readFileSync(path.join(dir, "shell-args"), "utf8").trim()).toMatch(/-c exit 9$/);
		},
	);

	// A script stands in for cmd.exe, so this covers the command line it gets, not how it parses it.
	it.skipIf(process.platform === "win32")("[probe-25] hands cmd.exe a quoted command verbatim", async () => {
		const shell = path.join(dir, "cmd.exe");
		fs.writeFileSync(shell, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
		const spawn = vi.spyOn(Bun, "spawn");
		const command = String.raw`"C:\Program Files\checks\check-rm.exe" --strict`;
		const { coordinator } = probeSetup([probeRule("no-rm", command)], Settings.isolated({ shellPath: shell }));

		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({ covered: true });
		expect(spawn).toHaveBeenCalledWith(
			[shell, "/d", "/s", "/c", String.raw`""C:\Program Files\checks\check-rm.exe" --strict"`],
			expect.objectContaining({ windowsVerbatimArguments: true }),
		);
	});

	it.each([
		["a call", "write"],
		["a call", "exec"],
		["a call from an eval cell", "exec"],
	] as const)("[probe-13] probes %s on what an earlier %s call of its message leaves", async (caller, effect) => {
		const authStorage = createInMemoryAuthStorage();
		for (const provider of ["anthropic", "mock"]) authStorage.keys.setRuntime(provider, "test-key");
		const modelRegistry = new ModelRegistry(authStorage);
		const settings = Settings.isolated({ "compaction.enabled": false, "tools.approvalMode": "yolo" });
		const sessionManager = SessionManager.inMemory(dir);
		const extensionRunner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			dir,
			sessionManager,
			modelRegistry,
			undefined,
			settings,
		);
		// Settles once the push either waits for the earlier call or, its probe not having waited, runs.
		const pushReached = Promise.withResolvers<void>();
		const push = vi.fn(async () => {
			pushReached.resolve();
			return { content: [{ type: "text", text: "pushed" }] };
		});
		const parameters = { type: "object", properties: {} };
		const create = {
			name: "create",
			label: "Create",
			description: "Creates config.env",
			parameters,
			effect,
			execute: async () => {
				await pushReached.promise;
				fs.writeFileSync(path.join(dir, "config.env"), "secret");
				return { content: [{ type: "text", text: "created" }] };
			},
		} as unknown as AgentTool;
		const pushing = { ...bash, parameters, execute: push } as unknown as AgentTool;
		const sessionRef: { current?: AgentSession } = {};
		const evalTool = new EvalTool(
			toolSession(dir, {
				settings,
				sessionManager,
				getEvalSessionId: () => "probe-13",
				getEvalKernelOwnerId: () => "probe-13",
				getToolForEvalBridge: name => sessionRef.current?.getToolForEvalBridge(name),
				getToolContext: () => ({ settings, autoApprove: true }) as AgentToolContext,
			}),
		) as unknown as AgentTool;
		const tools = [create, pushing, evalTool].map(
			tool => new ExtensionToolWrapper(tool, extensionRunner) as AgentTool,
		);
		const ttsrManager = new TtsrManager({});
		ttsrManager.addRule(
			probeRule("no-secrets", "[ ! -e config.env ]", {
				condition: ["git push"],
				onJudgeError: "block",
			}),
		);
		const pushCall =
			caller === "a call"
				? { name: "bash", arguments: { command: "git push" } }
				: { name: "eval", arguments: { language: "js", code: 'await tool.bash({ command: "git push" })' } };
		const mock = createMockModel({
			responses: [
				{
					content: [
						{ type: "toolCall", id: "create-1", name: "create", arguments: {} },
						{ type: "toolCall", id: "push-1", ...pushCall },
					],
				},
				{ content: ["Done"] },
			],
		});
		const agent = new Agent({
			getApiKey: () => "test-key",
			getToolContext: toolCall => {
				const observed = toolCall && {
					...toolCall,
					earlierSettled: (matches: (call: EarlierToolCall) => boolean) => {
						const settled = toolCall.earlierSettled?.(matches);
						if (settled) pushReached.resolve();
						return settled;
					},
				};
				return { settings, autoApprove: true, toolCall: observed } as AgentToolContext;
			},
			initialState: { model: mock.model, systemPrompt: ["Test"], tools },
			streamFn: mock.stream,
			convertToLlm,
		});
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry,
			extensionRunner,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			ttsrManager,
			autoApprove: true,
		});
		sessionRef.current = session;
		try {
			await session.prompt("Create the config, then push.");
			await session.waitForIdle();
			const result = agent.state.messages.find(
				message => message.role === "toolResult" && message.toolCallId === "push-1",
			);

			expect(push).not.toHaveBeenCalled();
			expect(JSON.stringify(result)).toContain("no-secrets guidance");
		} finally {
			await session.dispose();
			await disposeAllVmContexts();
			authStorage.close();
		}
	});

	describe("on a call Cursor runs", () => {
		const GUARDED = "config.env";
		type Frame = { earlierSettled: () => Promise<void> | undefined; signal?: AbortSignal };
		const frames: [string, (handlers: CursorExecHandlers, frame: Frame) => Promise<unknown>][] = [
			["shell", (handlers, frame) => handlers.shell(shellArgs(), frame)],
			[
				"shellStream",
				(handlers, frame) => handlers.shellStream(shellArgs(), { onStdout() {}, onStderr() {} }, frame),
			],
			[
				"piBash",
				(handlers, frame) =>
					handlers.piBash(
						{ args: createMessage(PiBashExecArgsSchema, { command: "git push" }), toolCallId: "push-1" },
						frame,
					),
			],
			[
				"piBash of a Claude model",
				(handlers, frame) =>
					applyGlyphCodec({ messages: [] }).wrapCursorExecHandlers(handlers).piBash!(
						{ args: createMessage(PiBashExecArgsSchema, { command: "git push" }), toolCallId: "push-1" },
						frame,
					),
			],
			[
				"mcp",
				(handlers, frame) =>
					handlers.mcp(
						{
							name: "bash",
							providerIdentifier: "pi-agent",
							toolName: "bash",
							toolCallId: "push-1",
							args: { command: "git push" },
							rawArgs: {},
						},
						frame,
					),
			],
			[
				"delete",
				(handlers, frame) =>
					handlers.delete(createMessage(DeleteArgsSchema, { path: "kept.txt", toolCallId: "push-1" }), frame),
			],
			[
				"download",
				(handlers, frame) =>
					handlers.readMcpResource({ server: "files", uri: "files://x", downloadPath: "kept.txt" }, frame),
			],
		];
		const shellArgs = () => createMessage(ShellArgsSchema, { command: "git push", toolCallId: "push-1" });

		/** Runs one frame under a probe refusing it once `config.env` exists; `ran` tells whether it took effect. */
		async function runFrame(
			run: (typeof frames)[number][1],
			earlierSettled: Frame["earlierSettled"],
			{ command = `[ ! -e ${GUARDED} ]`, signal }: { command?: string; signal?: AbortSignal } = {},
		) {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const { coordinator } = probeSetup(
				[
					probeRule("no-secrets", command, {
						condition: ["git push", "kept"],
						scope: ["tool:bash", "tool:delete", "tool:write"],
					}),
				],
				settings,
			);
			const check: ToolCallGuard["check"] = async (call, signal) =>
				(await coordinator.gateToolCall(call, signal)).refusal;
			const authStorage = createInMemoryAuthStorage();
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				dir,
				SessionManager.inMemory(dir),
				new ModelRegistry(authStorage),
				undefined,
				settings,
			);
			runner.setToolGuard({ check });
			const push = vi.fn(async () => ({ content: [{ type: "text" as const, text: "pushed" }] }));
			const pushing = { ...bash, parameters: { type: "object", properties: {} }, execute: push };
			const kept = path.join(dir, "kept.txt");
			fs.writeFileSync(kept, "keep");
			const handlers = new CursorExecHandlers({
				cwd: dir,
				tools: new Map([["bash", new ExtensionToolWrapper(pushing as unknown as AgentTool, runner) as AgentTool]]),
				getToolContext: () => ({ settings, autoApprove: true }) as AgentToolContext,
				runToolGuard: check,
				mcpResources: {
					serverNames: () => ["files"],
					getServerResources: async () => undefined,
					readServerResource: async (_name, uri) => ({ contents: [{ uri, text: "overwrite" }] }),
				},
			});
			try {
				const result = JSON.stringify(
					// The provider answers a frame whose handler throws with that error.
					await run(handlers, { earlierSettled, signal }).catch(String),
				);
				const untouched = fs.existsSync(kept) && fs.readFileSync(kept, "utf8") === "keep";
				return { result, ran: push.mock.calls.length > 0 || !untouched };
			} finally {
				authStorage.close();
			}
		}

		it.each(frames)("[probe-15] probes a %s frame on what the calls before it leave", async (_name, run) => {
			expect((await runFrame(run, () => undefined)).ran).toBe(true);

			const { result, ran } = await runFrame(run, async () => fs.writeFileSync(path.join(dir, GUARDED), "secret"));
			expect(result).toContain("no-secrets guidance");
			expect(ran).toBe(false);
		});

		it.each(frames)(
			"[probe-16] does not run a %s frame whose run ended while its probe waited",
			async (_name, run) => {
				const { result, ran } = await runFrame(run, () => Promise.reject(new Error("run ended")));
				expect(result).toContain("run ended");
				expect(ran).toBe(false);
			},
		);

		it.each(frames)(
			"[probe-23] does not run a %s frame whose turn is cancelled while its probe runs",
			async (_name, run) => {
				const turn = new AbortController();
				const started = path.join(dir, "probe-started");
				const watcher = fs.watch(dir, (_event, file) => {
					if (file === "probe-started") turn.abort();
				});
				try {
					const command = "touch probe-started; sleep 0.3";
					const { ran } = await runFrame(run, () => undefined, { command, signal: turn.signal });
					expect(fs.existsSync(started)).toBe(true);
					expect(ran).toBe(false);
				} finally {
					watcher.close();
				}
			},
		);
	});

	describe("on a call a kernel-defined tool makes", () => {
		const owner = "probe-kernel-tools";

		afterEach(() => disposeVmContextsByOwner(owner));

		/** The kernel tool `push`, which runs `git push` through `bash`, as a subagent of the kernel's session gets it. */
		async function kernelTool(rules: Rule[]) {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo", "eval.tools.enabled": true });
			const { coordinator, manager } = probeSetup(rules, settings);
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				dir,
				SessionManager.inMemory(dir),
				{} as ModelRegistry,
			);
			runner.setToolGuard({ check: async (call, signal) => (await coordinator.gateToolCall(call, signal)).refusal });
			const push = vi.fn(async () => ({ content: [{ type: "text" as const, text: "pushed" }] }));
			const pushing = { ...bash, parameters: { type: "object", properties: {} }, execute: push };
			const wrapped = new ExtensionToolWrapper(pushing as unknown as AgentTool, runner) as AgentTool;
			const context = { settings, autoApprove: true } as AgentToolContext;
			const session = toolSession(dir, {
				settings,
				getEvalSessionId: () => owner,
				getEvalKernelOwnerId: () => owner,
				getToolForEvalBridge: () => wrapped,
				getToolContext: () => context,
				ruleGatesWait: () => manager.gatesWait(),
			});
			const code = 'tool(async function push() { return (await tool.bash({ command: "git push" })).text; });';
			const evalTool = new EvalTool(session);
			await evalTool.execute("define", { language: "js", code });
			const [tool] = createEvalCustomTools(session, await describeEvalTools(session, ["push"]));
			const registered = { definition: customToolToDefinition(tool!), extensionPath: "<sdk>" } as RegisteredTool;
			const handlers = new CursorExecHandlers({
				cwd: dir,
				tools: new Map([["push", wrapRegisteredTool(registered, runner)]]),
				getToolContext: () => context,
			});
			const call = {
				name: "push",
				providerIdentifier: "pi-agent",
				toolName: "push",
				toolCallId: "push-1",
				args: {},
				rawArgs: {},
			};
			return {
				push,
				session,
				evalTool,
				run: (earlierSettled: () => Promise<void> | undefined) => handlers.mcp(call, { earlierSettled }),
			};
		}

		it("[probe-21] probes it on what the calls before the tool's own in a Cursor run leave", async () => {
			const { push, run } = await kernelTool([
				probeRule("no-secrets", "[ ! -e config.env ]", { condition: ["git push"] }),
			]);
			const result = await run(async () => fs.writeFileSync(path.join(dir, "config.env"), "secret"));

			expect(JSON.stringify(result)).toContain("no-secrets guidance");
			expect(push).not.toHaveBeenCalled();
		});

		// Its calls would otherwise wait in the kernel, holding what an earlier call of the tool needs to finish.
		it("[probe-22] starts the tool after the calls before it only when a gate on its calls could wait for them", async () => {
			const waits = async (rules: Rule[]) => {
				const { push, run } = await kernelTool(rules);
				const earlierSettled = vi.fn(async () => {});
				await run(earlierSettled);
				expect(push).toHaveBeenCalledTimes(1);
				return earlierSettled.mock.calls.length;
			};
			expect(await waits([probeRule("other", "exit 1", { condition: ["never"] })])).toBe(1);
			const asked = (scope: string) => judgedRule("asked", { gate: "before", question: DELETES, scope: [scope] });
			expect(await waits([asked("tool:write")])).toBe(1);
			expect(await waits([asked("tool:read")])).toBe(0);
		});

		it.each([
			["a message", "toolCall"],
			["a Cursor run", "cursorToolCall"],
		])(
			"[probe-28] keeps the kernel free for an earlier call of %s that a gate on a cell's call waits for",
			async (_name, key) => {
				/** What `lookup` finds when the earlier call, a subagent's `task`, uses it; undefined if nothing waited for that call. */
				const lookupBeside = async (rules: Rule[]) => {
					const { push, session, evalTool } = await kernelTool(rules);
					// A real lock would hang here: `lookup` waits for the cell, whose gate waits for the call using `lookup`.
					const define = 'globalThis.held = false; tool(function lookup() { return held ? "held" : "free"; });';
					await evalTool.execute("define-lookup", { language: "js", code: define });
					const [lookup] = createEvalCustomTools(session, await describeEvalTools(session, ["lookup"]));
					const task: EarlierToolCall = { id: "task-1", name: "task", tool: undefined, args: {}, effect: "exec" };
					let found: string | undefined;
					let running: Promise<void> | undefined;
					const runTask = async () => {
						const result = await lookup!.execute("lookup-1", {}, undefined, {} as AgentToolContext);
						found = result.content.map(block => (block.type === "text" ? block.text : "")).join("");
					};
					const context = {
						[key]: {
							batchId: "batch-1",
							id: "cell-1",
							name: "eval",
							earlierSettled: (matches?: (call: EarlierToolCall) => boolean) =>
								!matches || matches(task) ? (running ??= runTask()) : undefined,
						},
					} as unknown as AgentToolContext;
					const code = 'held = true; try { await tool.bash({ command: "git push" }); } finally { held = false; }';
					await evalTool.execute("cell-1", { language: "js", code }, undefined, undefined, context);
					expect(push).toHaveBeenCalledTimes(1);
					return found;
				};

				expect(await lookupBeside([probeRule("pushes", "exit 0", { condition: ["git push"] })])).toBe("free");
				// No gate can wait for the task: the cell runs beside it.
				const reads = judgedRule("reads", { gate: "before", question: DELETES, scope: ["tool:read"] });
				expect(await lookupBeside([reads])).toBeUndefined();
			},
		);
	});

	it("[probe-14] starts a probe's timeout only once the earlier calls have finished", async () => {
		const timeouts: AbortController[] = [];
		vi.spyOn(AbortSignal, "timeout").mockImplementation(() => {
			const timeout = new AbortController();
			timeouts.push(timeout);
			return timeout.signal;
		});
		const { coordinator } = probeSetup(
			[probeRule("no-rm", "[ -e built ]", { onJudgeError: "block" })],
			Settings.isolated(),
		);
		// Every timeout already running expires while the earlier call does.
		const earlierInMessage = async () => {
			for (const timeout of timeouts) timeout.abort();
			fs.writeFileSync(path.join(dir, "built"), "");
		};

		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1", earlierInMessage })).toEqual({
			covered: true,
		});
	});

	describe("[probe-29] never starts a probe that still waits when another rule refuses the call", () => {
		/** The earlier calls of the message, which never finish. */
		const earlierInMessage = () => Promise.withResolvers<void>().promise;
		const waiting = (fields: Partial<Rule> = {}) =>
			probeRule("waiting", "echo x >> runs; exit 1", { onJudgeError: "block", ...fields });
		const asked = (fields: Partial<Rule> = {}) =>
			judgedRule("asked", { gate: "before", question: DELETES, scope: ["tool:bash"], ...fields });

		it.each([
			["after", [asked(), waiting()]],
			["before", [waiting(), asked()]],
		])("%s it in rule order", async (_order, rules) => {
			const { coordinator, events } = probeSetup(rules, undefined, fakeJudge({ [DELETES]: 0.9 }).judge);
			const call = { tool: bash, args: RM, toolCallId: "call-1", earlierInMessage };
			expect((await coordinator.gateToolCall(call)).refusal).toContain("asked guidance");
			expect(events).toHaveLength(1);
			expect(fs.existsSync(path.join(dir, "runs"))).toBe(false);
		});

		it.each([[["src/a.ts", "src/b.ts"]], [["src/b.ts", "src/a.ts"]]])("for another file of %j", async files => {
			const edit = {
				...bash,
				name: "edit",
				matcherEntries: () => files.map(file => ({ path: file, digest: "rm" })),
			} as AgentTool;
			const scope = ["tool:edit"];
			const { coordinator } = probeSetup(
				[waiting({ scope, globs: ["src/b.ts"] }), asked({ scope, globs: ["src/a.ts"] })],
				undefined,
				fakeJudge({ [DELETES]: 0.9 }).judge,
			);
			const call = { tool: edit, args: {}, toolCallId: "call-1", earlierInMessage };
			expect((await coordinator.gateToolCall(call)).refusal).toContain("asked guidance");
			expect(fs.existsSync(path.join(dir, "runs"))).toBe(false);
		});
	});

	it("[probe-30] asks nothing more once a probe refused the call", async () => {
		const found = Promise.withResolvers<boolean>();
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator, manager } = probeSetup([probeRule("no-rm", "exit 1")], undefined, judge);
		const slow = judgedRule("slow", { gate: "before", question: DELETES });
		const probed = manager.gateCandidates.bind(manager);
		vi.spyOn(manager, "gateCandidates").mockImplementation((...args) => [
			{ rule: slow, question: DELETES, astMatch: found.promise },
			...probed(...args),
		]);

		const { refusal } = await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });
		expect(refusal).toContain("no-rm guidance");
		found.resolve(true);
		// Only promises settled above are left to wait for, so microtasks are enough.
		for (let i = 0; i < 200; i++) await Promise.resolve();
		expect(requests).toHaveLength(0);
	});

	it.each([
		["an eval cell", "origin"],
		["a Cursor run", "cursorToolCall"],
	])("[probe-18] judges a read from %s without waiting for calls the read does not wait for", async (_name, key) => {
		fs.writeFileSync(path.join(dir, "a.ts"), "text\n");
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const rule = judgedRule("no-ts", { gate: "before", question: DELETES, scope: ["tool:read"], globs: ["*.ts"] });
		const { judge, requests } = fakeJudge({ [DELETES]: 0 });
		const { coordinator } = setup([rule], judge, settings, [], dir);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			dir,
			SessionManager.inMemory(dir),
			{} as ModelRegistry,
		);
		const read = new ReadTool(toolSession(dir, { settings })) as unknown as AgentTool;
		const wrapped = new ExtensionToolWrapper(read, runner) as ExtensionToolWrapper<any>;
		const earlierSettled = vi.fn(() => Promise.withResolvers<void>().promise);
		const context = {
			settings,
			toolGuard: {
				check: async (call: ToolGuardCall, signal?: AbortSignal) =>
					(await coordinator.gateToolCall(call, signal)).refusal,
			},
			[key]: { batchId: "batch-1", callers: ["cell-1"], id: "call-1", name: "read", earlierSettled },
		} as unknown as AgentToolContext;

		const result = await wrapped.execute("call-1", { path: "a.ts" }, undefined, undefined, context);

		expect(JSON.stringify(result.content)).toContain("text");
		expect(requests).toHaveLength(1);
		expect(earlierSettled).not.toHaveBeenCalled();
	});

	it.each(["session", "working directory"])(
		"[probe-24] does not run a call whose command allows it after a change of %s",
		async change => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			// The command allows the call, once the session or directory has changed.
			const rule = probeRule("no-rm", "touch started; until [ -e moved ]; do sleep 0.02; done", {
				onJudgeError: "block",
			});
			const { coordinator } = probeSetup([rule], settings);
			const sessionManager = SessionManager.inMemory(dir);
			const runner = new ExtensionRunner([], new ExtensionRuntime(), dir, sessionManager, {} as ModelRegistry);
			const execute = vi.fn(bash.execute);
			const wrapped = new ExtensionToolWrapper(
				{ ...bash, execute } as AgentTool,
				runner,
			) as ExtensionToolWrapper<any>;
			const run = (id: string) =>
				wrapped.execute(id, RM, undefined, undefined, {
					settings,
					toolGuard: {
						check: async (call: ToolGuardCall, signal?: AbortSignal) =>
							(await coordinator.gateToolCall(call, signal)).refusal,
					},
				} as unknown as AgentToolContext);

			const pending = run("pending").then(
				() => "ran",
				error => String(error),
			);
			while (!fs.existsSync(path.join(dir, "started"))) await Bun.sleep(5);
			if (change === "session") await sessionManager.newSession();
			else await sessionManager.moveTo(fs.mkdtempSync(path.join(dir, "next-")));
			fs.writeFileSync(path.join(dir, "moved"), "");

			expect(await pending).toContain("changed before the tool could run");
			expect(execute).not.toHaveBeenCalled();
			await run("retry");
			expect(execute).toHaveBeenCalledTimes(1);
		},
	);

	it.each(["tool:edit", "tool:edit(*.ts)", "tool:write"])(
		"[probe-26] probes Cursor's StrReplace once as an edit under %s, after the calls before it",
		async scope => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const command = "cat > call.json; echo ran >> runs; [ ! -e guarded ]";
			const { coordinator } = probeSetup(
				[probeRule("no-change", command, { scope: [scope], condition: ["changed"], onJudgeError: "block" })],
				settings,
			);
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				dir,
				SessionManager.inMemory(dir),
				{} as ModelRegistry,
			);
			const write = new WriteTool(toolSession(dir, { settings, enableLsp: false })) as unknown as AgentTool;
			const handlers = new CursorExecHandlers({
				cwd: dir,
				tools: new Map([["write", new ExtensionToolWrapper(write, runner) as AgentTool]]),
				getToolContext: () =>
					({
						settings,
						toolGuard: {
							check: async (call: ToolGuardCall, signal?: AbortSignal) =>
								(await coordinator.gateToolCall(call, signal)).refusal,
						},
					}) as unknown as AgentToolContext,
			});
			const file = path.join(dir, "a.ts");
			fs.writeFileSync(file, "kept\n");
			const args = createMessage(WriteArgsSchema, { path: "a.ts", fileText: "changed\n", toolCallId: "edit-1" });
			// The call before it creates the file that makes the command refuse.
			const earlierSettled = async () => fs.writeFileSync(path.join(dir, "guarded"), "");

			const result = await handlers.write(args, { editMaterialization: true, earlierSettled });

			expect(result.isError).toBe(true);
			expect(JSON.stringify(result.content)).toContain("no-change guidance");
			expect(fs.readFileSync(file, "utf8")).toBe("kept\n");
			expect(fs.readFileSync(path.join(dir, "runs"), "utf8")).toBe("ran\n");
			expect(JSON.parse(fs.readFileSync(path.join(dir, "call.json"), "utf8"))).toEqual({
				tool: "edit",
				toolCallId: "edit-1",
				arguments: { path: "a.ts", content: "changed\n" },
			});
		},
	);

	it("[probe-19] judges an edit an extension delegates on the file the calls before it leave", async () => {
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const rule = judgedRule("no-ts", {
			gate: "before",
			question: DELETES,
			scope: ["tool:write"],
			globs: ["src/*.ts"],
		});
		const { judge } = fakeJudge({ [DELETES]: 1 });
		const { coordinator } = setup([rule], judge, settings, [], dir);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			dir,
			SessionManager.inMemory(dir),
			{} as ModelRegistry,
		);
		const write = new WriteTool(toolSession(dir, { settings, enableLsp: false })) as unknown as AgentTool;
		runner.setNativeToolResolver(() => ({ tool: write, makeContext: () => ({}) as AgentToolContext }));
		fs.mkdirSync(path.join(dir, "src"));
		fs.writeFileSync(path.join(dir, "src/a.ts"), "kept");
		let linked: Promise<void> | undefined;
		const earlierSettled = () =>
			(linked ??= Promise.resolve().then(() => fs.symlinkSync("src/a.ts", path.join(dir, "link.txt"))));
		const callerContext = {
			settings,
			toolGuard: {
				check: async (call: ToolGuardCall, signal?: AbortSignal) =>
					(await coordinator.gateToolCall(call, signal)).refusal,
			},
			toolCall: { batchId: "batch-1", index: 1, total: 2, toolCalls: [], earlierSettled },
		} as unknown as AgentToolContext;

		const params = { path: "link.txt", content: "new" };
		const delegated = runner.invokeNativeTool("write", params, { callerId: "call-1", callerContext });

		await expect(delegated).rejects.toThrow("no-ts guidance");
		expect(fs.readFileSync(path.join(dir, "src/a.ts"), "utf8")).toBe("kept");
	});
});

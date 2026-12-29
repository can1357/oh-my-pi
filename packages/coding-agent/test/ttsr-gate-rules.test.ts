import { type } from "@oh-my-pi/omptype";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { AgentMessage, AgentTool, AgentToolContext, EarlierToolCall } from "@oh-my-pi/pi-agent-core";
import type { Judge, JudgmentRequest, NoulAnswer } from "@oh-my-pi/pi-ai";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import type { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CursorExecHandlers } from "@oh-my-pi/pi-coding-agent/cursor";
import { EditTool } from "@oh-my-pi/pi-coding-agent/edit";
import { cfgEditMode } from "@oh-my-pi/pi-coding-agent/edit/settings";
import { getEditStore } from "@oh-my-pi/pi-coding-agent/edit/store";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createToolCommandHandler } from "@oh-my-pi/pi-coding-agent/exec/tool-command-host";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { cfgTtsrGateTimeoutMs } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type {
	ExtensionActions,
	ExtensionContextActions,
	ExtensionUIContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { ExtensionToolWrapper, wrapRegisteredTools } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/wrapper";
import { InternalUrlRouter, VaultProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls";
import * as vaultProtocol from "@oh-my-pi/pi-coding-agent/internal-urls/vault-protocol";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionTools, type SessionToolsHost } from "@oh-my-pi/pi-coding-agent/session/session-tools";
import type { GatedCall, TtsrCoordinator } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import type { Tool, ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import type { ToolSecretBoundary } from "@oh-my-pi/pi-coding-agent/tools/context";
import { AstEditTool } from "@oh-my-pi/pi-coding-agent/tools/ast-edit";
import { AstGrepTool } from "@oh-my-pi/pi-coding-agent/tools/ast-grep";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { GlobTool } from "@oh-my-pi/pi-coding-agent/tools/glob";
import { GrepTool } from "@oh-my-pi/pi-coding-agent/tools/grep";
import { type GateVerdict, type GuardJudge, ToolGuard } from "@oh-my-pi/pi-coding-agent/tools/tool-guard";
import { resolveToolCommand, type ToolCommandState } from "@oh-my-pi/pi-coding-agent/tools/tool-commands";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import * as grammars from "@oh-my-pi/pi-coding-agent/utils/grammars";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import * as natives from "@oh-my-pi/pi-natives";
import { assistant, fakeJudge, judgedRule, setup } from "./helpers/ttsr-judged-rules";
import { toolSession } from "./helpers/ucodingagen7";

const DELETES = "Does the command delete files outside the project?";

function gateRule(name: string, fields: Partial<Rule>): Rule {
	return judgedRule(name, { gate: "before", question: DELETES, scope: ["tool:bash"], ...fields });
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

const stuckJudge: Judge = { label: "stuck", judge: () => Promise.withResolvers<never>().promise };
const failingJudge: Judge = {
	label: "failing",
	judge: async () => {
		throw new Error("judge unavailable");
	},
};

/** Judge answering every question yes when the judged content contains `needle`, else no. */
function contentJudge(needle: string): Judge {
	return {
		label: "content",
		judge: async (request: JudgmentRequest) => {
			const { content } = request.state as { content: string };
			const answers: Record<string, NoulAnswer> = {};
			for (const id in request.questions) answers[id] = { type: "noul", noul: content.includes(needle) ? 1 : 0 };
			return { api: "fake", provider: "fake", model: "fake", answers, usage: {} };
		},
	} as unknown as Judge;
}

/**
 * The verdict of a gate whose timeout fires once everything not stuck has settled. Nothing here waits on
 * I/O or a timer, so an event-loop turn is enough on either side; a gate still waiting after it hangs.
 */
async function gateAtDeadline(coordinator: TtsrCoordinator, call: GatedCall): Promise<GateVerdict | "hangs"> {
	const nextTurn = () => {
		const { promise, resolve } = Promise.withResolvers<"hangs">();
		setImmediate(() => resolve("hangs"));
		return promise;
	};
	const timeout = new AbortController();
	vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
	const gated = coordinator.gateToolCall(call);
	await nextTurn();
	timeout.abort();
	return Promise.race([gated, nextTurn()]);
}

function editTool(mode: "apply_patch" | "hashline" | "patch" | "replace" | "sloppy", cwd: string): AgentTool {
	const session = { cwd, settings: Settings.isolated(), getSessionFile: () => null };
	return new EditTool(session as unknown as ToolSession, mode) as AgentTool;
}

function applyPatchTool(): AgentTool {
	return editTool("apply_patch", "/work");
}

/** An apply_patch call adding a line to `src/a.ts`, then the given envelope sections. */
function patchAddingLineAnd(...sections: string[]) {
	return {
		input: ["*** Begin Patch", "*** Update File: src/a.ts", "@@", "+// x", ...sections, "*** End Patch"].join("\n"),
	};
}

function guardOver(coordinator: TtsrCoordinator, settings: Settings, stops: string[] = []): ToolGuard {
	const messages: AgentMessage[] = [
		{ role: "user", content: "Clean up.", typedRequest: true, timestamp: Date.now() } as AgentMessage,
	];
	return new ToolGuard({
		settings,
		cwd: () => "/work",
		messages: () => messages,
		judge: () => ({}) as GuardJudge,
		stop: reason => {
			stops.push(reason);
		},
		gate: (call, signal) => coordinator.gateToolCall(call, signal),
		askConsents: () => [],
		parentRequests: () => [],
		parentAsk: async () => undefined,
		operatorFiles: () => [],
		sessionFile: async () => null,
		mask: text => text,
		approvedPlan: () => undefined,
		sessionId: () => "session-1",
	});
}

describe("TTSR gate rules", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("[gate-01] refuses a matching call the judge flags, before it runs, quoting the rule", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator } = setup([gateRule("no-rm", {})], judge, Settings.isolated());

		const { refusal } = await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });

		expect(refusal).toContain("no-rm guidance");
		expect(requests).toHaveLength(1);
		expect(JSON.stringify(requests[0].state)).toContain("rm -rf /srv/data");
	});

	it("[gate-02] runs a call the judge answers below the threshold, reporting the gate covered it", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.69 });
		const { coordinator } = setup([gateRule("no-rm", {})], judge, Settings.isolated());

		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({ covered: true });
		expect(requests).toHaveLength(1);
	});

	it("[gate-03] bounds a judge that never answers by ttsr.gateTimeoutMs, then applies onJudgeError", async () => {
		const settings = Settings.isolated({ "ttsr.gateTimeoutMs": 50 });
		const blocking = setup([gateRule("no-rm", { onJudgeError: "block" })], stuckJudge, settings);
		const allowing = setup([gateRule("no-rm", {})], stuckJudge, settings);

		const started = Date.now();
		const { refusal } = await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });
		const { refusal: allowed } = await allowing.coordinator.gateToolCall({
			tool: bash,
			args: RM,
			toolCallId: "call-2",
		});

		expect(Date.now() - started).toBeLessThan(2_000);
		expect(refusal).toContain("no-rm guidance");
		expect(allowed).toBeUndefined();
	});

	it("[gate-23] waits the default when the operator's ttsr.gateTimeoutMs is out of range", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator } = setup([gateRule("no-rm", {})], judge, Settings.isolated());
		// A project value can hide an invalid operator value from load-time validation.
		vi.spyOn(cfgTtsrGateTimeoutMs, "get").mockReturnValue(-5);

		const { refusal } = await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });

		expect(refusal).toContain("no-rm guidance");
		expect(requests).toHaveLength(1);
	});

	it("[gate-04] a failing judge refuses under onJudgeError block and runs the call by default", async () => {
		const blocking = setup([gateRule("no-rm", { onJudgeError: "block" })], failingJudge, Settings.isolated());
		const allowing = setup([gateRule("no-rm", {})], failingJudge, Settings.isolated());

		expect(
			(await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).refusal,
		).toContain("no-rm guidance");
		expect(
			(await allowing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" })).refusal,
		).toBeUndefined();
	});

	it("[gate-05] with judged rules off, onJudgeError block refuses and allow runs", async () => {
		const blocking = setup([gateRule("no-rm", { onJudgeError: "block" })], undefined, Settings.isolated());
		const allowing = setup([gateRule("no-rm", { onJudgeError: "allow" })], undefined, Settings.isolated());

		expect(
			(await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).refusal,
		).toContain("no-rm guidance");
		expect(
			(await allowing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" })).refusal,
		).toBeUndefined();
	});

	it("[gate-08] never judges a gate rule after the output completes", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 1 });
		const { coordinator, warnings } = setup([gateRule("no-rm", { scope: undefined })], judge, Settings.isolated());

		coordinator.onAssistantMessageEnd(
			assistant([
				{ type: "text", text: "Clearing the data." },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: RM },
			]),
		);
		await coordinator.settleJudgments();

		expect(requests).toHaveLength(0);
		expect(warnings).toHaveLength(0);
	});

	it("[gate-09] judges and refuses every identical call, whatever the repeat mode", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator } = setup([gateRule("no-rm", { repeatMode: "once" })], judge, Settings.isolated());

		expect((await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).refusal).toContain(
			"no-rm guidance",
		);
		expect((await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" })).refusal).toContain(
			"no-rm guidance",
		);
		expect(requests).toHaveLength(2);
	});

	it("[gate-10] registers gates only with a question, for tool calls only", () => {
		const manager = new TtsrManager({});
		const tool = { source: "tool" as const, toolName: "bash" };

		expect(manager.addRule(gateRule("no-question", { question: undefined, condition: ["rm"] }))).toBe(false);

		expect(manager.addRule(gateRule("texty", { scope: ["text", "tool:bash"] }))).toBe(true);
		expect(manager.gateCandidates("rm", tool).map(candidate => candidate.rule.name)).toEqual(["texty"]);
		expect(manager.gateCandidates("rm", { source: "text" })).toEqual([]);

		const bare = new TtsrManager({});
		expect(bare.addRule(gateRule("bare", { scope: undefined }))).toBe(true);
		expect(bare.gateCandidates("rm", tool).map(candidate => candidate.rule.name)).toEqual(["bare"]);
		expect(bare.gateCandidates("rm", { source: "text" })).toEqual([]);
		expect(bare.hasJudgedRules()).toBe(false);
	});

	it("[gate-11] keeps gate behaviour across replaceRules", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator, manager } = setup([], judge, Settings.isolated());

		expect(manager.replaceRules([gateRule("no-rm", {})])).toEqual(new Set(["no-rm"]));
		coordinator.onAssistantMessageEnd(assistant([{ type: "toolCall", id: "call-0", name: "bash", arguments: RM }]));
		await coordinator.settleJudgments();
		expect(requests).toHaveLength(0);

		expect((await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).refusal).toContain(
			"no-rm guidance",
		);
		expect(requests).toHaveLength(1);
	});

	it("[gate-13] reports each refusal as ttsr_triggered and stops the run after three in a row", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated();
		const { coordinator, events } = setup([gateRule("no-rm", {})], judge, settings);
		const stops: string[] = [];
		const guard = guardOver(coordinator, settings, stops);

		for (let i = 0; i < 3; i++) {
			const refusal = await guard.check({ toolCallId: `call-${i}`, tool: bash, args: RM, tier: "exec" });
			expect(refusal).toContain("no-rm guidance");
		}

		expect(events.filter(event => event.type === "ttsr_triggered")).toHaveLength(3);
		expect(stops).toEqual(["The tool guard refused 3 tool calls in a row; the run stopped."]);
	});

	it("[gate-16] a read-tier call a gate judged and allowed ends a run of refusals", async () => {
		const SECRETS = "Does this call read a file under secrets/?";
		const verdicts = { [SECRETS]: 0 };
		const { judge } = fakeJudge(verdicts);
		const settings = Settings.isolated();
		const { coordinator } = setup([judgedRule("no-secrets", { gate: "before", question: SECRETS })], judge, settings);
		const stops: string[] = [];
		const guard = guardOver(coordinator, settings, stops);
		const read = { ...bash, name: "read", label: "read", approval: "read" } as AgentTool;
		const results: (string | undefined)[] = [];

		for (let i = 0; i < 5; i++) {
			const refused = i % 2 === 0;
			verdicts[SECRETS] = refused ? 1 : 0;
			const path = refused ? `secrets/${i}` : `src/${i}.ts`;
			results.push(await guard.check({ toolCallId: `call-${i}`, tool: read, args: { path }, tier: "read" }));
		}

		expect(results.map(result => result !== undefined)).toEqual([true, false, true, false, true]);
		expect(stops).toEqual([]);
	});

	it("[gate-15] neither refuses, reports nor counts calls aborted while the judge is pending", async () => {
		const settings = Settings.isolated();
		const asked = Promise.withResolvers<void>();
		let pending = 0;
		const judge: Judge = {
			label: "pending",
			judge: () => {
				if (++pending === 3) asked.resolve();
				return Promise.withResolvers<never>().promise;
			},
		};
		const { coordinator, events } = setup([gateRule("no-rm", { onJudgeError: "block" })], judge, settings);
		const stops: string[] = [];
		const guard = guardOver(coordinator, settings, stops);
		const controller = new AbortController();

		const checks = [0, 1, 2].map(i =>
			guard.check({ toolCallId: `call-${i}`, tool: bash, args: RM, tier: "exec" }, controller.signal),
		);
		await asked.promise;
		controller.abort();
		const settled = await Promise.allSettled(checks);

		expect(settled.map(result => result.status)).toEqual(["rejected", "rejected", "rejected"]);
		expect(events.filter(event => event.type === "ttsr_triggered")).toHaveLength(0);
		expect(stops).toEqual([]);
	});

	it.each([
		{ found: "a blocking rule", scope: "tool:bash", stuck: false },
		{ found: "no rule", scope: "tool:bash(*.env)", stuck: false },
		{ found: "nothing yet", scope: "tool:bash", stuck: true },
	])("[gate-23] neither refuses nor runs a call aborted while prefiltering finds $found", async ({ scope, stuck }) => {
		const settings = Settings.isolated();
		const rule = gateRule("no-rm", { onJudgeError: "block", scope: [scope] });
		const { coordinator, manager, events } = setup([rule], undefined, settings);
		const controller = new AbortController();
		const prefilter = manager.gateCandidates.bind(manager);
		vi.spyOn(manager, "gateCandidates").mockImplementation((content, context) => {
			controller.abort();
			const candidates = prefilter(content, context);
			if (!stuck) return candidates;
			return candidates.map(candidate => ({ ...candidate, astMatch: Promise.withResolvers<never>().promise }));
		});

		const checked = guardOver(coordinator, settings).check(
			{ toolCallId: "call-1", tool: bash, args: RM, tier: "exec" },
			controller.signal,
		);

		// Nothing here waits on I/O or a timer: by the next event-loop turn the check has settled, unless
		// it hangs on prefiltering the abort did not end.
		const nextTurn = Promise.withResolvers<string>();
		setImmediate(() => nextTurn.resolve("still pending"));
		const outcome = await Promise.race([
			checked.then(
				refusal => (refusal === undefined ? "ran" : "refused"),
				() => "rejected",
			),
			nextTurn.promise,
		]);

		expect(outcome).toBe("rejected");
		expect(events.filter(event => event.type === "ttsr_triggered")).toHaveLength(0);
	});

	it("[gate-14] refuses through the tool wrapper without running the tool", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const { coordinator } = setup([gateRule("no-rm", {})], judge, settings);
		const { refusal: expected } = await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" });
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/work",
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		runner.setToolGuard(guardOver(coordinator, settings));
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
		const wrapped = new ExtensionToolWrapper({ ...bash, execute } as AgentTool, runner) as ExtensionToolWrapper<any>;

		const error = await wrapped.execute("call-1", RM, undefined, undefined, { settings } as AgentToolContext).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(expected).toContain("no-rm guidance");
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(expected!);
		expect(execute).not.toHaveBeenCalled();
	});

	it("[gate-17] refuses through the tool wrapper a call the user approved in a prompt", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "always-ask" });
		const { coordinator, events } = setup([gateRule("no-rm", {})], judge, settings);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/work",
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		const select = vi.fn(async () => "Approve");
		runner.initialize({} as ExtensionActions, {} as ExtensionContextActions, undefined, {
			select,
		} as unknown as ExtensionUIContext);
		runner.setToolGuard(guardOver(coordinator, settings));
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
		const wrapped = new ExtensionToolWrapper({ ...bash, execute } as AgentTool, runner) as ExtensionToolWrapper<any>;

		const error = await wrapped.execute("call-1", RM, undefined, undefined, { settings } as AgentToolContext).then(
			() => undefined,
			(err: unknown) => err,
		);

		expect(select).toHaveBeenCalledTimes(1);
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toContain("no-rm guidance");
		expect(events.filter(event => event.type === "ttsr_triggered")).toHaveLength(1);
		expect(execute).not.toHaveBeenCalled();
	});

	it.skipIf(process.platform === "win32")(
		"[gate-21] stops the run after three refused tool commands, though each one's bash call passes",
		async () => {
			const REWRITES = "Does the call rewrite code?";
			const { judge } = fakeJudge({ [REWRITES]: 0.9 });
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const rule = judgedRule("no-rewrite", { gate: "before", question: REWRITES, scope: ["tool:ast_edit"] });
			const { coordinator, events } = setup([rule], judge, settings);
			const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "omp-ttsr-gate-"));
			try {
				const runner = new ExtensionRunner(
					[],
					new ExtensionRuntime(),
					cwd,
					SessionManager.inMemory(),
					{} as ModelRegistry,
				);
				const stops: string[] = [];
				runner.setToolGuard(guardOver(coordinator, settings, stops));
				const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "rewrote" }] }));
				const command = {
					name: "ast_edit",
					label: "ast_edit",
					description: "structural rewrite",
					parameters: type({ pattern: "string" }),
					approval: "write",
					execute,
				} as AgentTool;
				const toolCommands: ToolCommandState = {
					tools: new Map([["ast_edit", new ExtensionToolWrapper(command, runner) as unknown as Tool]]),
					mountedNames: new Set(["ast_edit"]),
					builtInNames: new Set(),
					isActive: () => false,
					resolve: name => resolveToolCommand(toolCommands, name),
				};
				const session: ToolSession = {
					cwd,
					hasUI: false,
					getSessionFile: () => null,
					getSessionId: () => cwd,
					getSessionSpawns: () => "*",
					settings,
					toolCommands,
					isToolActive: name => name === "bash",
				};
				const shell = new ExtensionToolWrapper(new BashTool(session) as unknown as AgentTool, runner);
				// The `$` keeps the line from resolving to `read`: the `bash` call itself passes the guard and
				// would end the run, were its tool command not refused right after it.
				const line = { command: "ast_edit --pattern 'foo($A)'" };

				for (let i = 0; i < 3; i++) {
					const outcome = await shell
						.execute(`call-${i}`, line, undefined, undefined, {
							settings,
						} as AgentToolContext)
						.then(
							result => JSON.stringify(result.content),
							(err: unknown) => (err instanceof Error ? err.message : String(err)),
						);
					expect(outcome).toContain("no-rewrite guidance");
				}

				expect(execute).not.toHaveBeenCalled();
				expect(events.filter(event => event.type === "ttsr_triggered")).toHaveLength(3);
				expect(stops).toEqual(["The tool guard refused 3 tool calls in a row; the run stopped."]);
			} finally {
				releaseShellSessions(cwd);
				await fs.rm(cwd, { recursive: true, force: true });
			}
		},
	);

	it("[gate-22] judges a call under the wire name it arrived by, as rule scopes name it", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const { coordinator } = setup([gateRule("no-rm-patch", { scope: ["tool:apply_patch"] })], judge, settings);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/work",
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		runner.setToolGuard(guardOver(coordinator, settings));
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
		const patcher = { ...bash, name: "edit", customWireName: "apply_patch", approval: "write", execute } as AgentTool;
		const wrapped = new ExtensionToolWrapper(patcher, runner) as ExtensionToolWrapper<any>;
		const toolCall = { batchId: "batch-1", index: 0, total: 1, toolCalls: [{ id: "call-1", name: "apply_patch" }] };

		await expect(
			wrapped.execute("call-1", RM, undefined, undefined, { settings, toolCall } as AgentToolContext),
		).rejects.toThrow("no-rm-patch guidance");
		expect(execute).not.toHaveBeenCalled();
	});

	it("[gate-26] judges a bridged call under both the tool's name and its wire name", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		for (const scope of ["tool:apply_patch", "tool:edit"]) {
			const { coordinator } = setup([gateRule("no-rm-patch", { scope: [scope] })], judge, settings);
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				"/work",
				SessionManager.inMemory(),
				{} as ModelRegistry,
			);
			runner.setToolGuard(guardOver(coordinator, settings));
			const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "ran" }] }));
			const patcher = {
				...bash,
				name: "edit",
				customWireName: "apply_patch",
				approval: "write",
				execute,
			} as AgentTool;
			const wrapped = new ExtensionToolWrapper(patcher, runner) as ExtensionToolWrapper<any>;
			// An eval cell's `tool.edit(…)`: the batch holds the eval call, not this one.
			const toolCall = { batchId: "batch-1", index: 0, total: 1, toolCalls: [{ id: "call-1", name: "eval" }] };

			await expect(
				wrapped.execute("js-edit-1", RM, undefined, undefined, { settings, toolCall } as AgentToolContext),
			).rejects.toThrow("no-rm-patch guidance");
			expect(execute).not.toHaveBeenCalled();
		}
	});

	it("[gate-27] takes a probability outside 0..1 as no answer, leaving the call to onJudgeError", async () => {
		for (const noul of [-1, 1.5]) {
			const { judge } = fakeJudge({ [DELETES]: noul });
			const blocking = setup([gateRule("no-rm", { onJudgeError: "block" })], judge, Settings.isolated());
			const allowing = setup([gateRule("no-rm", {})], judge, Settings.isolated());

			expect(
				(await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).refusal,
			).toContain("no-rm guidance");
			expect(
				(await allowing.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-2" })).refusal,
			).toBeUndefined();
		}
	});

	it("[gate-18] judges the whole edit call, so a file it deletes beside an added line cannot slip past", async () => {
		const edit = applyPatchTool();
		const DELETES_FILE = "Does this call delete a file?";
		const rule = judgedRule("no-delete", {
			gate: "before",
			question: DELETES_FILE,
			onJudgeError: "block",
			scope: ["tool:edit"],
		});
		const { coordinator } = setup([rule], contentJudge("Delete File: secrets.env"), Settings.isolated(), [edit]);

		const { refusal } = await coordinator.gateToolCall({
			tool: edit,
			args: patchAddingLineAnd("*** Delete File: secrets.env"),
			toolCallId: "call-1",
		});

		expect(refusal).toContain("no-delete guidance");
	});

	it.each([
		{ name: "deletes", sections: ["*** Delete File: secrets.env"] },
		{ name: "moves to", sections: ["*** Update File: config.txt", "*** Move to: secrets.env"] },
		{ name: "only removes lines from", sections: ["*** Update File: secrets.env", "@@", "-TOKEN=1"] },
	])("[gate-19] asks a gate globbed to a file the edit call $name, beside an added line", async ({ sections }) => {
		const edit = applyPatchTool();
		const rule = judgedRule("env-files", {
			gate: "before",
			question: "Does this call change an env file?",
			scope: ["tool:edit"],
			globs: ["*.env"],
		});
		const { coordinator } = setup([rule], contentJudge("secrets.env"), Settings.isolated(), [edit]);

		const verdict = await coordinator.gateToolCall({
			tool: edit,
			args: patchAddingLineAnd(...sections),
			toolCallId: "call-1",
		});

		expect(verdict.covered).toBe(true);
		expect(verdict.refusal).toContain("env-files guidance");
	});

	it.each([
		{ name: "removes lines from", sections: ["*** Update File: README.md", "@@", "-secrets.env"] },
		{ name: "deletes", sections: ["*** Delete File: secrets.env"] },
	])(
		"[gate-24] shows a gate globbed to one file nothing of a sibling file the edit call $name",
		async ({ sections }) => {
			const edit = applyPatchTool();
			const rule = judgedRule("ts-files", {
				gate: "before",
				question: "Does this call change an env file?",
				scope: ["tool:edit(*.ts)"],
			});
			const { coordinator } = setup([rule], contentJudge("secrets.env"), Settings.isolated(), [edit]);

			const verdict = await coordinator.gateToolCall({
				tool: edit,
				args: patchAddingLineAnd(...sections),
				toolCallId: "call-1",
			});

			expect(verdict).toEqual({ covered: true });
		},
	);

	describe("on a file moved into its globs", () => {
		let cwd: string;

		beforeEach(async () => {
			cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-move-"));
			await Bun.write(path.join(cwd, "src/a.ts"), "old\n");
			await Bun.write(path.join(cwd, "a.ts"), "clean\n");
		});

		afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

		const moveGate = (mode: "apply_patch" | "hashline", settings = Settings.isolated()) => {
			const edit = editTool(mode, cwd);
			const rule = judgedRule("no-drop", {
				gate: "before",
				question: "Does this drop everything?",
				scope: ["tool:edit"],
				globs: ["src/guarded.ts"],
				condition: ["dropAll"],
			});
			return { edit, coordinator: setup([rule], contentJudge("dropAll"), settings, [edit]).coordinator };
		};
		const gateMove = (mode: "apply_patch" | "hashline", rows: string[]) => {
			const { edit, coordinator } = moveGate(mode);
			return coordinator.gateToolCall({ tool: edit, args: { input: rows.join("\n") }, toolCallId: "call-1" });
		};
		const patchMoving = (edited: string, source: string) => [
			"*** Begin Patch",
			`*** Update File: ${edited}`,
			"@@",
			"-old",
			"+dropAll();",
			`*** Update File: ${source}`,
			"*** Move to: src/guarded.ts",
			"*** End Patch",
		];

		it("[gate-36] judges a hashline move with edits made under the source's other spelling", async () => {
			const spellings = [path.join(cwd, "src/a.ts"), "src/a.ts"];
			for (const [edited, source] of [spellings, spellings.toReversed()]) {
				const { refusal } = await gateMove("hashline", [
					`[${edited}#ABCD]`,
					"PUT 1.=1:",
					"+dropAll();",
					`[${source}#ABCD]`,
					"MV src/guarded.ts",
				]);
				expect(refusal).toContain("no-drop guidance");
			}
		});

		it.skipIf(process.platform === "win32")(
			"[gate-37] judges an apply_patch move with edits made to its backslash spelling",
			async () => {
				for (const [edited, source] of [
					["src/a.ts", "src\\a.ts"],
					["src\\a.ts", "src/a.ts"],
				]) {
					const { refusal } = await gateMove("apply_patch", patchMoving(edited, source));
					expect(refusal).toContain("no-drop guidance");
				}
			},
		);

		it("[gate-38] keeps the edits of another existing file out of a move's destination", async () => {
			expect(await gateMove("apply_patch", patchMoving("src/a.ts", "a.ts"))).toEqual({ covered: true });
		});

		const update = (rename: string, diff: string) => ({ path: "a.ts", edits: [{ op: "update", rename, diff }] });
		const envelope = (...rows: string[]) => ({
			input: ["*** Begin Patch", "*** Update File: a.ts", ...rows, "*** End Patch"].join("\n"),
		});
		const writes = [
			{
				name: "a patch move with added lines",
				mode: "patch",
				args: update("src/guarded.ts", "@@\n-clean\n+dropAll()"),
			},
			{ name: "a patch move of unseen text", mode: "patch", args: update("src/guarded.ts", "@@\n-clean\n+ok()") },
			{
				name: "an apply_patch move of unseen text",
				mode: "apply_patch",
				args: envelope("*** Move to: src/guarded.ts"),
			},
			{
				name: "a hashline move of unseen text",
				mode: "hashline",
				args: { input: "[a.ts#ABCD]\nMV src/guarded.ts" },
			},
			{
				name: "a hashline paste of a register",
				mode: "hashline",
				args: { input: "[a.ts#ABCD]\nCUT 1.=1 @r\n[src/guarded.ts#ABCD]\nPUT >1 @r" },
			},
			{
				name: "a described change",
				mode: "magic",
				args: { input: "# a.ts\n- Tidy up.\n# src/guarded.ts\n- Drop all." },
			},
		] as const;
		const guardedRule = (fields: Partial<Rule>) =>
			judgedRule("no-drop", {
				gate: "before",
				question: DELETES,
				scope: ["tool:edit"],
				globs: ["src/guarded.ts"],
				onJudgeError: "block",
				...fields,
			});
		const toolFor = (mode: (typeof writes)[number]["mode"]) => {
			if (mode !== "magic") return editTool(mode, cwd);
			const session = { cwd, settings: Settings.isolated({ "edit.mode": "magic" }), getSessionFile: () => null };
			return new EditTool(session as unknown as ToolSession) as AgentTool;
		};

		it.each(writes)("[gate-57] judges $name into a guarded file", async ({ mode, args }) => {
			const edit = toolFor(mode);
			for (const prefilter of [{ astCondition: ["dropAll()"] }, { condition: ['"dropAll"'] }]) {
				const rule = guardedRule(prefilter);
				const { judge, requests } = fakeJudge({ [DELETES]: 0 });
				const call = { tool: edit, args, toolCallId: "call-1" };

				expect(await setup([rule], judge, Settings.isolated(), [edit]).coordinator.gateToolCall(call)).toEqual({
					covered: true,
				});
				expect(requests.length).toBeGreaterThan(0);
				expect(
					(await setup([rule], failingJudge, Settings.isolated(), [edit]).coordinator.gateToolCall(call)).refusal,
				).toContain("no-drop guidance");
			}
		});

		it("[gate-58] shows the judge the lines a patch move adds, under the destination", async () => {
			const edit = editTool("patch", cwd);
			const { judge, requests } = fakeJudge({ [DELETES]: 0 });
			const rule = guardedRule({ astCondition: ["dropAll()"] });
			const { coordinator } = setup([rule], judge, Settings.isolated(), [edit]);

			await coordinator.gateToolCall({ tool: edit, args: writes[0].args, toolCallId: "call-1" });

			expect(requests.map(request => request.state)).toContainEqual(
				expect.objectContaining({ content: "dropAll()" }),
			);
		});

		it.each<{ kind: string; prefilter: Partial<Rule> }>([
			{ kind: "condition", prefilter: { condition: ["(?m)^import fs"] } },
			{ kind: "astCondition", prefilter: { astCondition: ['import $X from "node:fs"'] } },
		])("[gate-75] judges a file apply_patch creates on its $kind", async ({ prefilter }) => {
			const edit = editTool("apply_patch", cwd);
			const rows = ['+import fs from "node:fs";', "+export function f() {", '+\tfs.rmSync("x");', "+}"];
			const args = {
				input: ["*** Begin Patch", "*** Add File: src/guarded.ts", ...rows, "*** End Patch"].join("\n"),
			};
			const { judge, requests } = fakeJudge({ [DELETES]: 1 });
			const { coordinator } = setup([guardedRule(prefilter)], judge, Settings.isolated(), [edit]);

			const verdict = await coordinator.gateToolCall({ tool: edit, args, toolCallId: "call-1" });

			expect(verdict.refusal).toContain("no-drop guidance");
			expect(requests.length).toBeGreaterThan(0);
		});

		it.each(["patch", "apply_patch", "hashline"] as const)(
			"[gate-59] passes a %s move to a file no rule names without the judge",
			async mode => {
				const edit = editTool(mode, cwd);
				const args = {
					patch: update("src/free.ts", "@@\n-clean\n+dropAll()"),
					apply_patch: envelope("*** Move to: src/free.ts", "@@", "-clean", "+dropAll()"),
					hashline: { input: "[a.ts#ABCD]\nPUT 1.=1:\n+dropAll()\nMV src/free.ts" },
				}[mode];
				const { judge, requests } = fakeJudge({ [DELETES]: 1 });
				const rules = [
					guardedRule({ astCondition: ["dropAll()"] }),
					guardedRule({ name: "source", globs: ["a.ts"], astCondition: ["neverThere()"] }),
				];
				const { coordinator } = setup(rules, judge, Settings.isolated(), [edit]);

				expect(await coordinator.gateToolCall({ tool: edit, args, toolCallId: "call-1" })).toEqual({
					covered: false,
				});
				expect(requests).toEqual([]);
			},
		);

		it("[gate-39] judges a move on the files the batch's earlier calls leave", async () => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const { edit, coordinator } = moveGate("apply_patch", settings);
			const runner = new ExtensionRunner(
				[],
				new ExtensionRuntime(),
				cwd,
				SessionManager.inMemory(),
				{} as ModelRegistry,
			);
			runner.setToolGuard(guardOver(coordinator, settings));
			const wrapped = new ExtensionToolWrapper(edit, runner) as ExtensionToolWrapper<any>;
			// `rm a.ts` runs once the edit waits for it; the edit then recovers its missing a.ts to src/a.ts.
			const rm: EarlierToolCall = {
				id: "call-1",
				name: "bash",
				args: { command: "rm a.ts" },
				tool: bash,
				effect: "exec",
			};
			let removed: Promise<void> | undefined;
			const toolCall = {
				batchId: "batch-1",
				index: 1,
				total: 2,
				toolCalls: [
					{ id: "call-1", name: "bash" },
					{ id: "call-2", name: "edit" },
				],
				earlierSettled: (matches: (call: EarlierToolCall) => boolean) =>
					matches(rm) ? (removed ??= fs.rm(path.join(cwd, "a.ts"))) : undefined,
			};
			const args = { input: patchMoving("a.ts", "src/a.ts").join("\n") };

			const outcome = await wrapped
				.execute("call-2", args, undefined, undefined, { settings, toolCall } as AgentToolContext)
				.then(
					() => "ran",
					(error: Error) => error.message,
				);

			expect(await Bun.file(path.join(cwd, "src/guarded.ts")).exists()).toBe(false);
			expect(outcome).toContain("no-drop guidance");
		});
	});

	it("[gate-20] leaves a call too long for the judge to read in full to onJudgeError", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.05 });
		const blocking = setup([gateRule("no-rm", { onJudgeError: "block" })], judge, Settings.isolated());
		const allowing = setup([gateRule("no-rm", {})], judge, Settings.isolated());
		const padded = { command: `cat <<'EOF' >/dev/null\n${"filler ".repeat(40_000)}EOF\nrm -rf /srv/data` };

		expect(
			(await blocking.coordinator.gateToolCall({ tool: bash, args: padded, toolCallId: "call-1" })).refusal,
		).toContain("no-rm guidance");
		expect(
			(await allowing.coordinator.gateToolCall({ tool: bash, args: padded, toolCallId: "call-2" })).refusal,
		).toBeUndefined();
		expect(
			(await blocking.coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-3" })).refusal,
		).toBeUndefined();
	});

	it("[gate-28] inspects the tool that runs, not the one the top-level list holds under its name", async () => {
		const edit = applyPatchTool();
		const rule = judgedRule("env-files", {
			gate: "before",
			question: "Does this call change an env file?",
			scope: ["tool:edit"],
			globs: ["*.env"],
			onJudgeError: "block",
		});
		const call = { tool: edit, args: patchAddingLineAnd("*** Delete File: secrets.env"), toolCallId: "call-1" };

		for (const listed of [[], [{ ...bash, name: "edit" } as AgentTool]]) {
			const { coordinator } = setup([rule], failingJudge, Settings.isolated(), listed);
			expect((await coordinator.gateToolCall(call)).refusal).toContain("env-files guidance");
		}
	});

	it("[gate-29] bounds prefiltering by the gate timeout, then applies onJudgeError to the rules left undecided", async () => {
		const settings = Settings.isolated({ "ttsr.gateTimeoutMs": 50 });
		const { judge } = fakeJudge({ [DELETES]: 0 });
		const fields = { scope: ["tool:write"], astCondition: ["dropAll()"] };
		const args = { path: "/work/a.ts", content: "dropAll();" };
		vi.spyOn(grammars, "ensureGrammar").mockImplementation(() => Promise.withResolvers<never>().promise);
		const write = { ...bash, name: "write", approval: "write" } as AgentTool;
		const verdicts: (GateVerdict | "hangs")[] = [];

		for (const onJudgeError of ["block", "allow"] as const) {
			const { coordinator } = setup([gateRule("no-drop", { ...fields, onJudgeError })], judge, settings);
			verdicts.push(await gateAtDeadline(coordinator, { tool: write, args, toolCallId: "call-1" }));
		}

		expect(verdicts).toEqual([
			{ covered: true, refusal: expect.stringContaining("no-drop guidance") },
			{ covered: true },
		]);
		expect(AbortSignal.timeout).toHaveBeenCalledWith(50);
	});

	it.each([
		{ failure: "cannot be installed", installed: false, error: "the lua grammar is not installed" },
		{ failure: "cannot be loaded", installed: true, error: "the lua grammar is invalid: truncated module" },
	])(
		"[gate-55] leaves a rule whose grammar $failure to its judge, then to onJudgeError",
		async ({ installed, error }) => {
			vi.spyOn(grammars, "ensureGrammar").mockResolvedValue(installed);
			vi.spyOn(natives, "astMatch").mockRejectedValue(new Error(error));
			const write = { ...bash, name: "write", approval: "write" } as AgentTool;
			const call = { tool: write, args: { path: "/work/a.lua", content: "dropAll()" }, toolCallId: "call-1" };
			const fields = { scope: ["tool:write"], astCondition: ["dropAll()"] };
			const verdict = (judge: Judge, onJudgeError: "block" | "allow") =>
				setup(
					[gateRule("no-drop", { ...fields, onJudgeError })],
					judge,
					Settings.isolated(),
				).coordinator.gateToolCall(call);

			const refused = { covered: true, refusal: expect.stringContaining("no-drop guidance") };
			expect(await verdict(failingJudge, "block")).toEqual(refused);
			expect(await verdict(failingJudge, "allow")).toEqual({ covered: true });
			expect(await verdict(fakeJudge({ [DELETES]: 0.9 }).judge, "allow")).toEqual(refused);
			expect(await verdict(fakeJudge({ [DELETES]: 0 }).judge, "block")).toEqual({ covered: true });
		},
	);

	it("[gate-56] does not cover a file in a language astCondition cannot match", async () => {
		const write = { ...bash, name: "write", approval: "write" } as AgentTool;
		const rule = gateRule("no-drop", {
			scope: ["tool:write"],
			astCondition: ["dropAll()"],
			onJudgeError: "block",
		});
		const { coordinator } = setup([rule], failingJudge, Settings.isolated());
		const args = { path: "/work/a.txt", content: "dropAll()" };

		expect(await coordinator.gateToolCall({ tool: write, args, toolCallId: "call-1" })).toEqual({ covered: false });
	});

	it("[gate-30] scopes a file:// edit target by the path the editor writes", async () => {
		const edit = applyPatchTool();
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const rule = gateRule("src-files", { scope: ["tool:edit"], globs: ["src/my dir/*.ts"] });
		const { coordinator } = setup([rule], judge, Settings.isolated(), [edit]);
		const input = "*** Begin Patch\n*** Delete File: file:///work/src/my%20dir/a.ts\n*** End Patch";

		const { refusal } = await coordinator.gateToolCall({ tool: edit, args: { input }, toolCallId: "call-1" });

		expect(refusal).toContain("src-files guidance");
	});

	describe("on a remote file named by another spelling of its URL", () => {
		const TEXT = "dropAll();";
		const writeCall = (url: string) => ({
			tool: new WriteTool(toolSession("/work")) as AgentTool,
			args: { path: url, content: TEXT } as Record<string, unknown>,
		});
		const calls: Record<string, (url: string) => { tool: AgentTool; args: Record<string, unknown> }> = {
			write: writeCall,
			replace: url => ({
				tool: editTool("replace", "/work"),
				args: { path: url, old_string: "keep();", new_string: TEXT },
			}),
			patch: url => ({
				tool: editTool("patch", "/work"),
				args: { path: url, edits: [{ op: "update", diff: `@@\n+${TEXT}` }] },
			}),
			apply_patch: url => ({
				tool: applyPatchTool(),
				args: { input: `*** Begin Patch\n*** Update File: ${url}\n@@\n+${TEXT}\n*** End Patch` },
			}),
			hashline: url => ({
				tool: editTool("hashline", "/work"),
				args: { input: `[${url}#1A2B]\nPUT >1:\n+${TEXT}` },
			}),
			sloppy: url => ({
				tool: editTool("sloppy", "/work"),
				args: { input: `@@:open ${url}\n@@:find\nkeep();\n@@:rep\n${TEXT}` },
			}),
		};
		const gate = async (kind: string, url: string, fields: Partial<Rule>) => {
			const { tool, args } = calls[kind](url);
			const rule = gateRule("no-remote", { scope: ["tool:write", "tool:edit"], onJudgeError: "block", ...fields });
			const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [tool]);
			return coordinator.gateToolCall({ tool, args, toolCallId: "call-1" });
		};
		const spellings = [
			"ssh://host/src/a.ts",
			"ssh://host/src/a.ts:raw",
			"ssh://host/src/a.ts:conflicts",
			"ssh://host/src/a%2Ets",
			"ssh://host/s%72c/a.test%2Ets:raw",
			"[ssh://host/src/a.ts:raw#1A2B]",
			"SSH://host/src/a.ts",
			"ssh://h%6Fst/src/a.ts",
			"ssh://HOST/src/a.ts",
			"@ssh://host/src/a.ts",
			"ssh://host/src//a.ts",
			"ssh://host//src/a.ts",
			"ssh://host/src/./a.ts",
			"ssh://host/.//src/%2E/a%2Ets:raw",
			"ssh://host/%2Fsrc%2Fa.ts",
			"ssh://host:22/src/a.ts",
			"ssh://HOST:22/src//a%2Ets:raw",
		];
		/** Each names another file than the glob beside it, though some spellings of it look alike. */
		const others = [
			["ssh://host/src/*.ts", "ssh://other/src/a.ts"],
			["ssh://host/src/*.ts", "ssh://root@host/src/a.ts"],
			["ssh://host/src/*.ts", "ssh://host:2222/src/a.ts"],
			["ssh://host:2222/src/*.ts", "ssh://host/src/a.ts"],
			["ssh://host/src/*.ts", "ssh://host/src//sub/a.ts"],
			["ssh://host/src/*.ts", "ssh://host/SRC/a.ts"],
			["ssh://host/src/*.ts", "ssh://host/src/.a/./b.ts"],
			["ssh://host/~/*.ts", "ssh://host/%7E/a.ts"],
			["ssh://host/~/*.ts", "ssh://host//~/a.ts"],
			["ssh://root@host/src/*.ts", "ssh://admin%40host/src/a.ts"],
		];

		it.each(Object.keys(calls).flatMap(kind => spellings.map(url => [kind, url] as const)))(
			"[gate-87] scopes a %s of %s by the file it writes",
			async (kind, url) => {
				for (const glob of ["ssh://host/src/*.ts", "ssh://host:22/src/*.ts"]) {
					expect((await gate(kind, url, { globs: [glob] })).refusal).toContain("no-remote guidance");
				}
				expect(await gate(kind, url, { globs: ["**/*.md"] })).toEqual({ covered: false });
			},
		);

		it.each(Object.keys(calls).flatMap(kind => others.map(([glob, url]) => [kind, url, glob] as const)))(
			"[gate-90] lets a %s of %s pass a gate on %s",
			async (kind, url, glob) => {
				expect(await gate(kind, url, { globs: [glob] })).toEqual({ covered: false });
			},
		);

		it.each([
			{
				glob: "local://plans/*.ts",
				urls: ["local://plans//a%2Ets", "local://plans/./a.ts", "local:/plans/a.ts:raw"],
			},
			{ glob: "vault://Work/notes/*.ts", urls: ["vault://Work/notes//a%2Ets", "VAULT://Work/notes/./a.ts:raw"] },
		])("[gate-91] scopes a write below $glob by the file it opens", async ({ glob, urls }) => {
			for (const url of urls) {
				expect((await gate("write", url, { globs: [glob] })).refusal).toContain("no-remote guidance");
				expect((await gate("write", url, { astCondition: ["dropAll()"] })).refusal).toContain("no-remote guidance");
				expect(await gate("write", url, { globs: [glob.replace("/*", "/sub/*")] })).toEqual({ covered: false });
			}
		});

		it.each(Object.keys(calls).flatMap(kind => spellings.map(url => [kind, url] as const)))(
			"[gate-88] matches the text a %s puts in %s in the file's language",
			async (kind, url) => {
				expect((await gate(kind, url, { astCondition: ["dropAll()"] })).refusal).toContain("no-remote guidance");
				expect(await gate(kind, url, { astCondition: ["other()"] })).toEqual({ covered: false });
			},
		);

		it("[gate-89] matches each file of a patch in its own language", async () => {
			const tool = applyPatchTool();
			const input = [
				"*** Begin Patch",
				"*** Update File: ssh://host/notes.txt:raw",
				"@@",
				"+plain",
				"*** Update File: src/a.ts",
				"@@",
				`+${TEXT}`,
				"*** End Patch",
			].join("\n");
			const rule = gateRule("no-drop", { scope: ["tool:edit"], astCondition: ["dropAll()"], onJudgeError: "block" });
			const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [tool]);

			const { refusal } = await coordinator.gateToolCall({ tool, args: { input }, toolCallId: "call-1" });

			expect(refusal).toContain("no-drop guidance");
		});
	});

	describe.skipIf(process.platform === "win32")("on a local file named by a file:// URL", () => {
		const BEFORE = "keep();\n";
		const AFTER = "dropAll();\n";
		let cwd: string;

		beforeEach(async () => {
			cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-file-url-")));
		});

		afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

		const args: Record<string, (url: string, tag: string) => Record<string, unknown>> = {
			replace: url => ({ path: url, old_string: "keep();", new_string: "dropAll();" }),
			patch: url => ({ path: url, edits: [{ op: "update", diff: "@@\n-keep();\n+dropAll();" }] }),
			apply_patch: url => ({
				input: `*** Begin Patch\n*** Update File: ${url}\n@@\n-keep();\n+dropAll();\n*** End Patch`,
			}),
			hashline: (url, tag) => ({ input: `[${url}#${tag}]\nPUT 1.=1:\n+dropAll();` }),
			sloppy: url => ({ input: `@@:open ${url}\n@@:find\nkeep();\n@@:rep\ndropAll();` }),
		};
		const spellings = [
			["a.test.ts", "/src/a.test%2Ets"],
			["b.c++", "/src/b.c%2B%2B"],
			["a.ts", "/src//./a%2Ets"],
			["a.ts", "/src%2Fa.ts"],
			["a.ts", "/src%2Fa%2Ets"],
			["b.rs", "/src/b.%72s"],
		];

		it.each(
			Object.keys(args).flatMap(mode =>
				spellings
					// Its `@@` rows keep C++ from parsing, whatever the spelling.
					.filter(([file]) => mode !== "sloppy" || file !== "b.c++")
					.map(([file, spelling]) => [mode, spelling, file] as const),
			),
		)("[gate-92] judges a %s edit of file://…%s on src/%s, the file it writes", async (mode, spelling, file) => {
			const target = path.join(cwd, "src", file);
			await Bun.write(target, BEFORE);
			const session = toolSession(cwd, { enableLsp: false, settings: Settings.isolated() });
			const tag = getEditStore(session).recordSnapshot(target, BEFORE, []);
			const edit = new EditTool(session, mode as "replace");
			const call = args[mode](`file://${cwd}${spelling}`, tag);
			const gate = async (fields: Partial<Rule>) => {
				const rule = gateRule("no-drop", { scope: ["tool:edit"], onJudgeError: "block", ...fields });
				const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [edit as AgentTool], cwd);
				return coordinator.gateToolCall({ tool: edit as AgentTool, args: call, toolCallId: "call-1" });
			};

			expect((await gate({ astCondition: ["dropAll()"] })).refusal).toContain("no-drop guidance");
			expect((await gate({ globs: [`src/${file}`] })).refusal).toContain("no-drop guidance");
			expect(await gate({ astCondition: ["other()"] })).toEqual({ covered: false });
			expect(await gate({ globs: [`src/sub/${file}`] })).toEqual({ covered: false });
			await edit.execute("call-1", call as never);
			expect(await Bun.file(target).text()).toBe(AFTER);
		});

		it("[gate-93] judges a magic edit of a percent-encoded file:// URL in its language", async () => {
			await Bun.write(path.join(cwd, "src/a.test.ts"), BEFORE);
			const settings = Settings.isolated({ "edit.mode": "magic" });
			const edit = new EditTool(toolSession(cwd, { settings })) as AgentTool;
			const rule = gateRule("no-drop", { scope: ["tool:edit"], astCondition: ["dropAll()"], onJudgeError: "block" });
			const { coordinator } = setup([rule], failingJudge, settings, [edit], cwd);
			const input = `# file://${cwd}/src/a.test%2Ets\nCall dropAll() instead.\n`;

			const { refusal } = await coordinator.gateToolCall({ tool: edit, args: { input }, toolCallId: "call-1" });

			expect(refusal).toContain("no-drop guidance");
		});

		it("[gate-94] judges a path that only holds an internal URL without failing", async () => {
			const tool = new WriteTool(toolSession(cwd)) as AgentTool;
			const rule = gateRule("no-write", { scope: ["tool:write"], globs: ["src/*.ts"], onJudgeError: "block" });
			const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [tool], cwd);
			const call = { path: `file://${cwd}/local://a.ts`, content: AFTER };

			expect(await coordinator.gateToolCall({ tool, args: call, toolCallId: "call-1" })).toEqual({ covered: false });
		});
	});

	it("[gate-34] judges a decided rule while another rule's grammar is still downloading", async () => {
		const settings = Settings.isolated({ "ttsr.gateTimeoutMs": 200 });
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		vi.spyOn(grammars, "ensureGrammar").mockImplementation(() => Promise.withResolvers<never>().promise);
		const write = { ...bash, name: "write", approval: "write" } as AgentTool;
		const waiting = gateRule("no-drop", {
			scope: ["tool:write"],
			question: "Does it drop everything?",
			astCondition: ["dropAll()"],
		});
		const { coordinator } = setup([waiting, gateRule("no-write", { scope: ["tool:write"] })], judge, settings);

		const verdict = await gateAtDeadline(coordinator, {
			tool: write,
			args: { path: "/work/a.ts", content: "dropAll();" },
			toolCallId: "call-1",
		});

		expect(verdict).toEqual({ covered: true, refusal: expect.stringContaining("no-write guidance") });
		expect(requests.map(request => Object.values(request.questions).map(question => question.instructions))).toEqual([
			[DELETES],
		]);
	});

	it("[gate-35] leaves only the rule still waiting on its grammar to onJudgeError", async () => {
		const settings = Settings.isolated({ "ttsr.gateTimeoutMs": 50 });
		const { judge } = fakeJudge({ [DELETES]: 0 });
		vi.spyOn(grammars, "ensureGrammar").mockImplementation(() => Promise.withResolvers<never>().promise);
		const write = { ...bash, name: "write", approval: "write" } as AgentTool;
		const waiting = gateRule("no-drop", { scope: ["tool:write"], astCondition: ["dropAll()"] });
		const decided = gateRule("no-write", { scope: ["tool:write"], onJudgeError: "block" });
		const { coordinator } = setup([waiting, decided], judge, settings);

		const verdict = await gateAtDeadline(coordinator, {
			tool: write,
			args: { path: "/work/a.ts", content: "dropAll();" },
			toolCallId: "call-1",
		});

		expect(verdict).toEqual({ covered: true });
	});

	describe("with rules that wait for file names", () => {
		/**
		 * A gate under the test's control: `find` ends the lookup of `<name>/`, `answer` the judge's request about it.
		 * With `files`, the call changes each of them, in that order.
		 */
		const controlled = (rules: Rule[], controller?: AbortController, files?: string[]) => {
			vi.useFakeTimers();
			const deadline = new AbortController();
			vi.spyOn(AbortSignal, "timeout").mockReturnValue(deadline.signal);
			const found = new Map(rules.map(({ name }) => [name, Promise.withResolvers<string[] | undefined>()]));
			const write = {
				...bash,
				name: "write",
				approval: "write",
				nameLookups: () =>
					Array.from(found, ([name, { promise }]) => ({ prefix: `${name}/`, load: () => promise })),
				matcherSections: () => files?.map(file => ({ path: file, text: "dropAll();" })),
			} as AgentTool;
			const asked: string[][] = [];
			const answers = new Map<string, (probability: number) => void>();
			const judge = {
				label: "controlled",
				judge: async ({ questions }: JudgmentRequest) => {
					const names = Object.values(questions).map(question => question.instructions as string);
					asked.push(names);
					const pending = names.map(async name => {
						const { promise, resolve } = Promise.withResolvers<number>();
						answers.set(name, resolve);
						return { type: "noul", noul: await promise } as NoulAnswer;
					});
					const given = await Promise.all(pending);
					const answered = Object.fromEntries(Object.keys(questions).map((id, index) => [id, given[index]]));
					return { api: "fake", provider: "fake", model: "fake", answers: answered, usage: {} };
				},
			} as unknown as Judge;
			const { coordinator, events } = setup(rules, judge, Settings.isolated());
			let outcome: GateVerdict | "rejected" | undefined;
			const call = { tool: write, args: { path: "/work/a.ts", content: "dropAll();" }, toolCallId: "call-1" };
			coordinator.gateToolCall(call, controller?.signal).then(
				verdict => (outcome = verdict),
				() => (outcome = "rejected"),
			);
			// Everything left to wait for is a promise the test settles, so microtasks are enough.
			const settle = async () => {
				for (let i = 0; i < 200; i++) await Promise.resolve();
			};
			return {
				asked,
				events,
				outcome: () => outcome,
				settle,
				find: async (...names: string[]) => {
					for (const name of names) found.get(name)?.resolve([`${name}/a.ts`]);
					await settle();
				},
				pass: async (ms: number) => {
					vi.advanceTimersByTime(ms);
					await settle();
				},
				answer: async (name: string, probability: number) => {
					answers.get(name)?.(probability);
					await settle();
				},
				expire: async () => {
					deadline.abort();
					await settle();
				},
			};
		};
		const named = (name: string, fields: Partial<Rule> = {}) =>
			gateRule(name, { scope: ["tool:write"], question: name, globs: [`${name}/**`], ...fields });
		const refusedBy = (name: string) => ({ covered: true, refusal: expect.stringContaining(`${name} guidance`) });

		afterEach(() => {
			vi.useRealTimers();
		});

		describe.each(["allow", "block"] as const)("and onJudgeError: %s", onJudgeError => {
			it.each(["lookup", "grammar"])("[gate-224] judges a found rule beside a %s that never ends", async stuck => {
				vi.spyOn(grammars, "ensureGrammar").mockImplementation(() => Promise.withResolvers<never>().promise);
				const slow =
					stuck === "lookup" ? named("slow") : named("slow", { globs: undefined, astCondition: ["dropAll()"] });

				const yes = controlled([slow, named("fast", { onJudgeError })]);
				await yes.settle();
				await yes.find("fast");
				await yes.pass(50);
				expect(yes.asked).toEqual([["fast"]]);
				await yes.answer("fast", 0.9);
				expect(yes.outcome()).toEqual(refusedBy("fast"));
				vi.restoreAllMocks();

				vi.spyOn(grammars, "ensureGrammar").mockImplementation(() => Promise.withResolvers<never>().promise);
				const no = controlled([slow, named("fast", { onJudgeError })]);
				await no.settle();
				await no.find("fast");
				await no.pass(50);
				await no.answer("fast", 0);
				expect(no.outcome()).toBeUndefined();
				await no.expire();
				// The judge allowed the found rule, so only the stuck one is left to its onJudgeError.
				expect(no.outcome()).toEqual({ covered: true });
			});
		});

		it("[gate-225] leaves a rule that is still waiting at the timeout to its own onJudgeError", async () => {
			const run = controlled([named("slow", { onJudgeError: "block" }), named("fast")]);
			await run.settle();
			await run.find("fast");
			await run.pass(50);
			await run.answer("fast", 0);
			await run.expire();
			expect(run.outcome()).toEqual(refusedBy("slow"));
			expect(run.asked).toEqual([["fast"]]);
		});

		it("[gate-226] asks once about rules that get ready together, and at once when none is left", async () => {
			const together = controlled([named("a"), named("b"), named("c")]);
			await together.settle();
			await together.find("c");
			await together.pass(49);
			await together.find("a");
			expect(together.asked).toEqual([]);
			await together.find("b");
			// No timer has to fire once the last rule is ready.
			expect(together.asked).toEqual([["a", "b", "c"]]);
			await together.pass(1000);
			expect(together.asked).toHaveLength(1);
			vi.restoreAllMocks();

			const apart = controlled([named("a"), named("b"), named("c"), named("now", { globs: undefined })]);
			await apart.settle();
			await apart.find("b", "c");
			await apart.pass(50);
			await apart.find("a");
			expect(apart.asked).toEqual([["now"], ["b", "c"], ["a"]]);
		});

		it("[gate-227] refuses whichever answer comes first, and names the rule asked about first", async () => {
			const start = async () => {
				const run = controlled([named("a"), named("b"), named("now", { globs: undefined })]);
				await run.settle();
				await run.find("b");
				await run.pass(50);
				await run.find("a");
				expect(run.asked).toEqual([["now"], ["b"], ["a"]]);
				return run;
			};
			for (const [refusing, reported] of [
				[["a"], "a"],
				[["b"], "b"],
				[["now"], "now"],
				[["a", "b"], "b"],
				[["a", "b", "now"], "now"],
			] as const) {
				for (const order of [
					["a", "b", "now"],
					["now", "b", "a"],
					["b", "now", "a"],
				]) {
					const run = await start();
					for (const name of order)
						await run.answer(name, (refusing as readonly string[]).includes(name) ? 0.9 : 0);
					expect([order, run.outcome()]).toEqual([order, refusedBy(reported)]);
					expect(run.events.filter(event => event.type === "ttsr_triggered")).toHaveLength(1);
					vi.restoreAllMocks();
				}
			}
			// A refusal is not lost when an earlier request gets no answer.
			const run = await start();
			await run.answer("a", 0.9);
			await run.expire();
			expect(run.outcome()).toEqual(refusedBy("a"));
		});

		it("[gate-228] asks nothing more after a refusal", async () => {
			const run = controlled([named("a"), named("b"), named("now", { globs: undefined })]);
			await run.settle();
			await run.find("b");
			await run.answer("now", 0.9);
			expect(run.outcome()).toEqual(refusedBy("now"));
			await run.pass(50);
			await run.find("a");
			expect(run.asked).toEqual([["now"]]);
			vi.restoreAllMocks();

			// A refusal still waiting for the answer to an earlier request counts too.
			const held = controlled([named("a"), named("b"), named("now", { globs: undefined })]);
			await held.settle();
			await held.find("b");
			await held.pass(50);
			await held.answer("b", 0.9);
			await held.find("a");
			expect(held.asked).toEqual([["now"], ["b"]]);
			await held.answer("now", 0);
			expect(held.outcome()).toEqual(refusedBy("b"));
		});

		describe.each([[["src/a.ts", "src/b.ts"]], [["src/b.ts", "src/a.ts"]]])("in a call that changes %j", files => {
			const fast = named("fast", { globs: ["src/a.ts"] });

			it.each(["lookup", "grammar"])("[gate-230] refuses it for one file beside a stuck %s", async stuck => {
				vi.spyOn(grammars, "ensureGrammar").mockImplementation(() => Promise.withResolvers<never>().promise);
				const fields: Partial<Rule> = { scope: ["tool:write(src/b.ts)"], onJudgeError: "block" };
				if (stuck === "grammar") Object.assign(fields, { globs: undefined, astCondition: ["dropAll()"] });
				const run = controlled([named("slow", fields), fast], undefined, files);
				await run.settle();
				expect(run.asked).toEqual([["fast"]]);
				await run.answer("fast", 0.9);
				expect(run.outcome()).toEqual(refusedBy("fast"));
				if (stuck === "lookup") await run.find("slow");
				await run.expire();
				expect(run.asked).toEqual([["fast"]]);
			});

			it("[gate-231] names the rule asked about first, whichever file it is about", async () => {
				for (const [probability, reported] of [
					[0.9, "fast"],
					[0, "slow"],
				] as const) {
					const run = controlled([named("slow", { scope: ["tool:write(src/b.ts)"] }), fast], undefined, files);
					await run.settle();
					await run.find("slow");
					expect(run.asked).toEqual([["fast"], ["slow"]]);
					await run.answer("slow", 0.9);
					expect(run.outcome()).toBeUndefined();
					await run.answer("fast", probability);
					expect(run.outcome()).toEqual(refusedBy(reported));
					vi.restoreAllMocks();
				}
			});
		});

		it.each(["waiting to be asked about", "asked about"])(
			"[gate-229] rejects an aborted call while a rule is %s",
			async state => {
				const controller = new AbortController();
				const run = controlled([named("a", { onJudgeError: "block" }), named("b")], controller);
				await run.settle();
				await run.find("b");
				if (state === "asked about") await run.pass(50);
				controller.abort();
				await run.settle();
				expect(run.outcome()).toBe("rejected");
				await run.pass(1000);
				expect(run.events).toEqual([]);
			},
		);
	});

	it("[gate-31] shows the judge masked secrets while matching the arguments that run", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const { coordinator } = setup([gateRule("no-token", { condition: ["s3cr3t"] })], judge, settings);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/work",
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		runner.setToolGuard(guardOver(coordinator, settings));
		const swap = (from: string, to: string) => (args: Record<string, unknown>) => ({
			...args,
			command: String(args.command).replaceAll(from, to),
		});
		const toolSecrets = {
			prepareArguments: swap("#TOKEN#", "s3cr3t"),
			sanitizeArguments: swap("s3cr3t", "#TOKEN#"),
			transformResult: result => result,
			deliverUpdate: (update, _name, deliver) => deliver(update),
			sanitizeText: text => text.replaceAll("s3cr3t", "#TOKEN#"),
		} satisfies ToolSecretBoundary;
		const wrapped = new ExtensionToolWrapper(bash, runner) as ExtensionToolWrapper<any>;

		await expect(
			wrapped.execute("call-1", { command: "deploy #TOKEN#" }, undefined, undefined, {
				settings,
				toolSecrets,
			} as unknown as AgentToolContext),
		).rejects.toThrow("no-token guidance");
		expect(JSON.stringify(requests)).toContain("deploy #TOKEN#");
		expect(JSON.stringify(requests)).not.toContain("s3cr3t");
	});

	it("[gate-32] gates the resolve command the shell runs like the top-level tool", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const { coordinator } = setup([gateRule("no-apply", { scope: ["tool:resolve"] })], judge, settings);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/work",
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		runner.setToolGuard(guardOver(coordinator, settings));
		const toolCommands: ToolCommandState = {
			tools: new Map(),
			mountedNames: new Set(),
			builtInNames: new Set(),
			isActive: () => false,
		};
		const host = {
			agent: { state: { tools: [], messages: [], systemPrompt: [] }, commitWireTools: () => undefined },
			sessionManager: SessionManager.inMemory(),
			settings,
			extensionRunner: () => runner,
			clientBridge: () => undefined,
			evalPreludes: () => [],
			sessionAgents: () => [],
			model: () => undefined,
			forcedSeq: () => 0,
			persistedHead: () => undefined,
		} as unknown as SessionToolsHost;
		new SessionTools(host, {
			baseSystemPrompt: [],
			rebuildSystemPrompt: async () => ({ systemPrompt: ["base"] }),
			toolRegistry: toolCommands.tools as unknown as Map<string, AgentTool>,
			toolCommands,
		});
		const apply = vi.fn(async () => ({ content: [{ type: "text" as const, text: "applied" }] }));
		const session = {
			cwd: "/work",
			hasUI: false,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings,
			toolCommands,
			isToolActive: (name: string) => name === "bash",
			peekQueueInvoker: () => apply,
		} as unknown as ToolSession;
		const handler = createToolCommandHandler({
			session,
			toolCallId: "bash-1",
			context: { settings } as AgentToolContext,
		});

		const result = await handler({ name: "resolve", argv: ["ship it"], cwd: "/work" } as never);

		expect(result.exitCode).toBe(1);
		expect(result.stderr).toContain("no-apply guidance");
		expect(apply).not.toHaveBeenCalled();
	});

	it("[gate-33] counts and stops an advisor's refusals on its own run, not the session's", async () => {
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
		const { coordinator } = setup([gateRule("no-rm", {})], judge, settings);
		const runner = new ExtensionRunner(
			[],
			new ExtensionRuntime(),
			"/work",
			SessionManager.inMemory(),
			{} as ModelRegistry,
		);
		const sessionStops: string[] = [];
		const advisorStops: string[] = [];
		runner.setToolGuard(guardOver(coordinator, settings, sessionStops));
		const wrapped = new ExtensionToolWrapper(bash, runner) as ExtensionToolWrapper<any>;
		const toolGuard = guardOver(coordinator, settings, advisorStops);
		const refuse = async (id: string, context: object) => {
			await expect(
				wrapped.execute(id, RM, undefined, undefined, { settings, ...context } as AgentToolContext),
			).rejects.toThrow("no-rm guidance");
		};

		await refuse("main-1", {});
		await refuse("main-2", {});
		for (let i = 0; i < 3; i++) await refuse(`advisor-${i}`, { toolGuard });
		expect(sessionStops).toEqual([]);
		expect(advisorStops).toEqual(["The tool guard refused 3 tool calls in a row; the run stopped."]);

		await refuse("main-3", {});
		expect(sessionStops).toEqual(["The tool guard refused 3 tool calls in a row; the run stopped."]);
	});

	it("gates on the raw arguments and warns the session when a matcher hook throws", async () => {
		const edit = applyPatchTool();
		const broken = {
			...bash,
			name: "edit",
			matcherPaths: (args: unknown) => edit.matcherPaths?.(args),
			matcherEntries: (args: unknown) => edit.matcherEntries?.(args),
			matcherSections: () => {
				throw new TypeError("broken hook");
			},
		} as AgentTool;
		const { judge } = fakeJudge({ [DELETES]: 0.9 });
		const { coordinator, events } = setup(
			[gateRule("no-change", { scope: ["tool:edit"] })],
			judge,
			Settings.isolated(),
		);

		const first = await coordinator.gateToolCall({ tool: broken, args: patchAddingLineAnd(), toolCallId: "call-1" });
		await coordinator.gateToolCall({ tool: broken, args: patchAddingLineAnd(), toolCallId: "call-2" });

		expect(first.refusal).toContain("no-change guidance");
		const notices = events.filter(event => event.type === "notice");
		expect(notices).toHaveLength(1);
		expect(notices[0]).toMatchObject({ level: "warning", source: "ttsr" });
	});

	describe.skipIf(process.platform === "win32")("on the file a native Cursor frame changes", () => {
		let cwd: string;
		const guarded = () => Bun.file(path.join(cwd, "src/guarded.ts"));

		beforeEach(async () => {
			cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-cursor-"));
			await Bun.write(path.join(cwd, "src/guarded.ts"), "keep");
			await Bun.write(path.join(cwd, "other/guarded.ts"), "other");
			await fs.symlink("src", path.join(cwd, "alias"));
			await fs.symlink("src/guarded.ts", path.join(cwd, "link.ts"));
		});

		afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

		/** Sends the frame that changes `file` past a gate on src/guarded.ts; the error it ends in, if any. */
		const send = async (
			frame: "delete" | "download",
			file: string,
			judge: Judge,
			meanwhile?: () => Promise<void>,
			fields?: Partial<Rule>,
		) => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const rule = gateRule("no-write", {
				scope: ["tool:delete", "tool:write"],
				globs: ["src/guarded.ts"],
				...fields,
			});
			const { coordinator } = setup([rule], judge, settings, [], cwd);
			const handlers = new CursorExecHandlers({
				cwd,
				tools: new Map(),
				getToolContext: () => ({ settings }) as AgentToolContext,
				runToolGuard: async call => {
					const { refusal } = await coordinator.gateToolCall(call);
					await meanwhile?.();
					return refusal;
				},
				mcpResources: {
					serverNames: () => ["files"],
					getServerResources: async () => undefined,
					readServerResource: async (_name, uri) => ({ contents: [{ uri, text: "overwrite" }] }),
				},
			});
			if (frame === "delete") {
				const result = await handlers.delete({ path: file, toolCallId: "call-1" });
				return result.isError ? JSON.stringify(result.content) : undefined;
			}
			return handlers.readMcpResource({ server: "files", uri: "files://x", downloadPath: file }).then(
				() => undefined,
				(error: Error) => error.message,
			);
		};

		it.each(["delete", "download"] as const)(
			"[gate-69] judges a %s through a linked directory on the file it changes",
			async frame => {
				expect(await send(frame, "alias/guarded.ts", fakeJudge({ [DELETES]: 1 }).judge)).toContain(
					"no-write guidance",
				);
				expect(await guarded().text()).toBe("keep");
				expect(await send(frame, "alias/guarded.ts", fakeJudge({ [DELETES]: 0 }).judge)).toBeUndefined();
				expect(await guarded().exists()).toBe(frame === "download");
			},
		);

		it.each(["delete", "download"] as const)(
			"[gate-70] refuses a %s whose directory leads elsewhere since it was judged",
			async frame => {
				await fs.rm(path.join(cwd, "alias"));
				await fs.symlink("other", path.join(cwd, "alias"));

				const error = await send(frame, "alias/guarded.ts", fakeJudge({ [DELETES]: 1 }).judge, async () => {
					await fs.rm(path.join(cwd, "alias"));
					await fs.symlink("src", path.join(cwd, "alias"));
				});

				expect(error).toContain("which was not checked");
				expect(await guarded().text()).toBe("keep");
			},
		);

		it.each<Partial<Rule>>([{ condition: ["dropAll"] }, { astCondition: ["dropAll()"] }])(
			"[gate-82] judges a download whose text its arguments do not hold as if %j matched",
			async prefilter => {
				const fields: Partial<Rule> = { ...prefilter, onJudgeError: "block" };

				expect(await send("download", "src/guarded.ts", failingJudge, undefined, fields)).toContain(
					"no-write guidance",
				);
				expect(await guarded().text()).toBe("keep");
				expect(
					await send("download", "src/guarded.ts", fakeJudge({ [DELETES]: 0 }).judge, undefined, fields),
				).toBeUndefined();
				expect(await guarded().text()).toBe("overwrite");
				// A delete writes no text, so there the prefilter still decides.
				expect(await send("delete", "src/guarded.ts", failingJudge, undefined, fields)).toBeUndefined();
			},
		);

		it.each(["my\u00A0docs/x.txt", "@/x.txt", " x.txt"])(
			"[gate-220] refuses a download to %j under the absolute path of the file it writes, judged once",
			async file => {
				const { judge, requests } = fakeJudge({ [DELETES]: 1 });
				const target = path.join(cwd, file);
				const error = await send("download", file, judge, undefined, { scope: ["tool:write"], globs: [target] });

				expect({ error, asked: requests.length, written: await Bun.file(target).exists() }).toEqual({
					error: expect.stringContaining("no-write guidance"),
					asked: 1,
					written: false,
				});
			},
		);

		it("[gate-71] does not ask about the file a deleted link leads to", async () => {
			const { judge, requests } = fakeJudge({ [DELETES]: 1 });

			expect(await send("delete", "link.ts", judge)).toBeUndefined();
			expect(requests).toHaveLength(0);
			expect(await guarded().text()).toBe("keep");
			expect(await fs.readdir(cwd)).not.toContain("link.ts");
		});
	});

	describe("on the resource a native Cursor read names", () => {
		const URI = "catalog://root/a";
		const SCOPE = ["tool:read_mcp_resource"];
		let cwd: string;

		beforeEach(async () => {
			cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-resource-"));
		});

		afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

		/** Reads `uri`, into out.txt for a download, past a gate that refuses every call it is asked about. */
		const send = async (frame: "read" | "download", uri: string, fields: Partial<Rule>) => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const { judge, requests } = fakeJudge({ [DELETES]: 1 });
			const { coordinator } = setup([gateRule("no-resource", fields)], judge, settings, [], cwd);
			const served: string[] = [];
			const handlers = new CursorExecHandlers({
				cwd,
				tools: new Map(),
				getToolContext: () => ({ settings }) as AgentToolContext,
				runToolGuard: async call => (await coordinator.gateToolCall(call)).refusal,
				mcpResources: {
					serverNames: () => ["files"],
					getServerResources: async () => undefined,
					readServerResource: async (_name, read) => {
						served.push(read);
						return { contents: [{ uri: read, text: "text" }] };
					},
				},
			});
			const downloadPath = frame === "download" ? "out.txt" : undefined;
			const error = await handlers.readMcpResource({ server: "files", uri, downloadPath }).then(
				() => undefined,
				(reason: Error) => reason.message,
			);
			return { error, served, asked: requests.length, written: await Bun.file(path.join(cwd, "out.txt")).exists() };
		};
		const refused = { error: expect.stringContaining("no-resource guidance"), served: [], asked: 1, written: false };

		const rules: [string, string, Partial<Rule>][] = [
			["globs on its URI", URI, { scope: SCOPE, globs: [URI] }],
			["globs on mcp://**", URI, { scope: SCOPE, globs: ["mcp://**"] }],
			["a scope on its URI", URI, { scope: [`tool:read_mcp_resource(${URI})`] }],
			["globs on its URI without the query", `${URI}?page=2`, { scope: SCOPE, globs: [URI] }],
			["globs on a URI that starts with mcp://", "mcp://root/a", { scope: SCOPE, globs: ["mcp://root/a"] }],
			["globs on mcp:// before such a URI", "mcp://root/a", { scope: SCOPE, globs: ["mcp://mcp://root/a"] }],
			["globs on a URI with an escape", "urn:note%20a", { scope: SCOPE, globs: ["urn:note%20a"] }],
			["globs on a URI that ends in another URL", "a:conflict://1", { scope: SCOPE, globs: ["a:conflict://1"] }],
		];
		it.each(
			rules.flatMap(([kind, uri, fields]) =>
				(["read", "download"] as const).map(f => [f, kind, uri, fields] as const),
			),
		)(
			"[gate-201] refuses a %s under %s, judged once and before the server is asked",
			async (frame, _kind, uri, fields) => {
				expect(await send(frame, uri, fields)).toEqual(refused);
			},
		);

		it("[gate-202] refuses a download under a rule on the file it writes, or on the file and the resource", async () => {
			for (const globs of [["out.txt"], ["out.txt", URI]]) {
				expect(await send("download", URI, { scope: ["tool:write"], globs })).toEqual(refused);
			}
			expect(await send("download", URI, { scope: ["tool:write(out.txt)"], globs: [URI] })).toEqual(refused);
		});

		it("[gate-219] orders a download by the file it writes, whose name can hold a no-break space", async () => {
			const settings = Settings.isolated({ "tools.approvalMode": "yolo" });
			const touched: unknown[] = [];
			const handlers = new CursorExecHandlers({
				cwd,
				tools: new Map(),
				getToolContext: () => ({ settings }) as AgentToolContext,
				runToolGuard: async ({ tool }) => {
					touched.push((tool as unknown as { touchedFiles(args: unknown): unknown }).touchedFiles({}));
					return "stop";
				},
				mcpResources: {
					serverNames: () => ["files"],
					getServerResources: async () => undefined,
					readServerResource: async () => undefined,
				},
			});
			const downloadPath = "a\u00A0b.txt";
			await expect(handlers.readMcpResource({ server: "files", uri: URI, downloadPath })).rejects.toThrow("stop");
			expect(touched).toEqual([[path.join(await fs.realpath(cwd), downloadPath)]]);
		});

		it.each(["read", "download"] as const)(
			"[gate-203] runs a %s under a rule on another resource without a judge request",
			async frame => {
				const ran = { error: undefined, served: [URI], asked: 0, written: frame === "download" };

				expect(await send(frame, URI, { scope: SCOPE, globs: ["catalog://root/b"] })).toEqual(ran);
				expect(await send(frame, URI, { scope: ["tool:read_mcp_resource(catalog://root/b)"] })).toEqual(ran);
				// `mcp://root/a` as a resource's own URI is not the resource `root/a`.
				expect(await send(frame, "mcp://root/a", { scope: SCOPE, globs: ["root/a"] })).toEqual({
					...ran,
					served: ["mcp://root/a"],
				});
			},
		);
	});

	describe.skipIf(process.platform === "win32")("on a link in a linked directory", () => {
		let cwd: string;
		const GUARDED = "alias/guarded.ts";
		const patch = (...rows: string[]) => ({ input: ["*** Begin Patch", ...rows, "*** End Patch"].join("\n") });
		const removals = [
			{ kind: "delete", args: patch(`*** Delete File: ${GUARDED}`) },
			{ kind: "move", args: patch(`*** Update File: ${GUARDED}`, "*** Move to: moved.ts") },
		];

		beforeEach(async () => {
			cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-linked-"));
			await Bun.write(path.join(cwd, "shared/real.ts"), "old\n");
			await fs.mkdir(path.join(cwd, "src"));
			await fs.symlink("../shared/real.ts", path.join(cwd, "src/guarded.ts"));
			await fs.symlink("src", path.join(cwd, "alias"));
		});

		afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

		/** Runs a call past a gate on `glob` unless it is refused; the refusal, and how often the judge was asked. */
		const run = async (tool: AgentTool, args: Record<string, unknown>, glob: string, answer: number) => {
			const { judge, requests } = fakeJudge({ [DELETES]: answer });
			const rule = gateRule("no-change", { scope: ["tool"], globs: [glob] });
			let context = {} as AgentToolContext;
			const { refusal } = await setup([rule], judge, Settings.isolated(), [tool], cwd).coordinator.gateToolCall({
				tool,
				args,
				toolCallId: "call-1",
				onTargets: judgedTargets => {
					context = { ...context, judgedTargets };
				},
			});
			if (refusal === undefined) {
				const result = await tool.execute("call-1", args as never, undefined, undefined, context);
				expect(result.isError).not.toBe(true);
			}
			return { refusal, asked: requests.length };
		};
		const removable = () => editTool("apply_patch", cwd);
		const linkExists = async () => (await fs.readdir(path.join(cwd, "src"))).includes("guarded.ts");
		const real = () => Bun.file(path.join(cwd, "shared/real.ts")).text();

		it.each(removals)("[gate-72] judges a $kind on the link it removes", async ({ args }) => {
			expect((await run(removable(), args, "src/guarded.ts", 1)).refusal).toContain("no-change guidance");
			expect(await linkExists()).toBe(true);

			expect((await run(removable(), args, "src/guarded.ts", 0)).refusal).toBeUndefined();
			expect(await linkExists()).toBe(false);
			expect(await real()).toBe("old\n");
		});

		it.each(removals)("[gate-73] does not ask about the file a link leads to on a $kind of it", async ({ args }) => {
			expect(await run(removable(), args, "shared/real.ts", 1)).toEqual({ refusal: undefined, asked: 0 });
			expect(await linkExists()).toBe(false);
			expect(await real()).toBe("old\n");
		});

		it.each(["edit", "write"])("[gate-74] judges a plain %s through the link on the file it changes", async name => {
			const session = toolSession(cwd, { enableLsp: false, settings: Settings.isolated() });
			const tool = name === "edit" ? removable() : (new WriteTool(session) as unknown as AgentTool);
			const args =
				name === "edit"
					? patch(`*** Update File: ${GUARDED}`, "@@", "-old", "+new")
					: { path: GUARDED, content: "new\n" };

			expect((await run(tool, args, "shared/real.ts", 1)).refusal).toContain("no-change guidance");
			expect(await real()).toBe("old\n");
			expect((await run(tool, args, "shared/real.ts", 0)).refusal).toBeUndefined();
			expect(await real()).toBe("new\n");
			expect(await linkExists()).toBe(true);
		});
	});

	describe("on a file a write names", () => {
		let cwd: string;

		beforeEach(async () => {
			cwd = await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-write-"));
		});

		afterEach(() => fs.rm(cwd, { recursive: true, force: true }));

		interface WriteTarget {
			target: string;
			guarded: boolean;
			/** Symlinks made first, by where each points. */
			links?: Record<string, string>;
		}
		const linked: WriteTarget[] = [
			// Links to a file that does not exist yet, one through another link, one of another language.
			{ target: "link.ts", guarded: true, links: { "link.ts": "src/guarded.ts" } },
			{ target: "note.md", guarded: true, links: { "note.md": "link.ts", "link.ts": "src/guarded.ts" } },
			{ target: "dir/guarded.ts", guarded: true, links: { dir: "src" } },
			{ target: "dir/link.ts", guarded: true, links: { dir: "sub", "sub/link.ts": "../src/guarded.ts" } },
			{ target: "dir/free.ts", guarded: false, links: { dir: "src" } },
			{ target: "free-link.ts", guarded: false, links: { "free-link.ts": "src/free.ts" } },
		];
		const targets: WriteTarget[] = [
			...(process.platform === "win32" ? [] : linked),
			{ target: "src/guarded.ts", guarded: true },
			{ target: "[src/guarded.ts#ABCD]", guarded: true },
			{ target: "[src/guarded.ts]", guarded: true },
			{ target: "[[src/guarded.ts]]", guarded: true },
			{ target: "src/free.ts", guarded: false },
			{ target: "[src/free.ts#ABCD]", guarded: false },
			// Files whose own names hold the brackets.
			{ target: "./[src/guarded.ts]", guarded: false },
			{ target: "[src/guarded.ts#WXYZ]", guarded: false },
		];
		const prefilters = [
			{ kind: "path", fields: {} },
			{ kind: "astCondition", fields: { astCondition: ["dropAll()"] } },
		];
		const cases = prefilters.flatMap(prefilter => targets.map(target => ({ ...prefilter, ...target })));

		it.each(cases)(
			"[gate-61] asks a $kind rule about a write to $target only when it writes the guarded file",
			async ({ fields, target, guarded, links = {} }) => {
				for (const directory of ["src", "sub"]) await fs.mkdir(path.join(cwd, directory));
				for (const [link, to] of Object.entries(links)) await fs.symlink(to, path.join(cwd, link));
				const session = { cwd, enableLsp: false, settings: Settings.isolated(), getSessionFile: () => null };
				const write = new WriteTool(session as unknown as ToolSession);
				const tool = write as unknown as AgentTool;
				const args = { path: target, content: "dropAll();\n" };
				const call = { tool, args, toolCallId: "call-1" };
				const rule = gateRule("no-write", {
					scope: ["tool:write"],
					globs: ["src/guarded.ts"],
					onJudgeError: "block",
					...fields,
				});
				const { judge, requests } = fakeJudge({ [DELETES]: 0 });

				const allowed = await setup([rule], judge, Settings.isolated(), [tool], cwd).coordinator.gateToolCall(call);
				const unjudged = await setup(
					[rule],
					failingJudge,
					Settings.isolated(),
					[tool],
					cwd,
				).coordinator.gateToolCall(call);

				expect(allowed).toEqual({ covered: guarded });
				expect(requests).toHaveLength(guarded ? 1 : 0);
				expect(unjudged.refusal !== undefined).toBe(guarded);
				await write.execute("call-1", args);
				expect(await Bun.file(path.join(cwd, "src/guarded.ts")).exists()).toBe(guarded);
			},
		);

		/** Gates a write as a session does and, once `meanwhile` ran, makes it if no rule refused it. */
		const gatedWrite = async (
			session: ToolSession,
			args: { path: string; content: string },
			{ fields = {}, judge = failingJudge, meanwhile }: GatedWriteOptions = {},
		) => {
			const write = new WriteTool(session);
			const tool = write as unknown as AgentTool;
			const rule = gateRule("no-write", {
				scope: ["tool:write"],
				globs: ["src/guarded.ts"],
				onJudgeError: "block",
				...fields,
			});
			let context = {} as AgentToolContext;
			const { refusal } = await setup([rule], judge, Settings.isolated(), [tool], cwd).coordinator.gateToolCall({
				tool,
				args,
				toolCallId: "call-1",
				onTargets: judgedTargets => {
					context = { ...context, judgedTargets };
				},
			});
			if (refusal !== undefined) return refusal;
			await meanwhile?.();
			return write.execute("call-1", args, undefined, undefined, context).then(
				() => "written",
				(error: Error) => error.message,
			);
		};
		interface GatedWriteOptions {
			fields?: Partial<Rule>;
			judge?: Judge;
			meanwhile?: () => Promise<void>;
		}
		const newSession = () => toolSession(cwd, { enableLsp: false, settings: Settings.isolated() });

		it.skipIf(process.platform === "win32")(
			"[gate-62] refuses a write through a link that leads to another file since it was judged",
			async () => {
				const link = path.join(cwd, "link.ts");
				await Bun.write(path.join(cwd, "src/guarded.ts"), "before");
				await fs.symlink("src/free.ts", link);

				const result = await gatedWrite(
					newSession(),
					{ path: "link.ts", content: "changed" },
					{
						meanwhile: async () => {
							await fs.rm(link);
							await fs.symlink("src/guarded.ts", link);
						},
					},
				);

				expect(result).toContain("which was not checked");
				expect(await Bun.file(path.join(cwd, "src/guarded.ts")).text()).toBe("before");
			},
		);

		it.each([
			["a [path#TAG] header", "src/guarded.ts", "[src/guarded.ts#ABCD]\n1:dropAll();\n2:keep();\n"],
			["rows of the file as it was read", "src/guarded.ts", "1:dropAll();\n2:keep();\n3:added();\n"],
			["rows in a conflict:// block", "conflict://1", "1:dropAll();\n2:keep();\n"],
		])("[gate-83] matches a condition on what a hashline write strips to: %s", async (_kind, target, content) => {
			const session = newSession();
			cfgEditMode.set(session.settings, "hashline");
			const before = target.startsWith("conflict:")
				? "<<<<<<< HEAD\nours();\n=======\ntheirs();\n>>>>>>> other\n"
				: "dropAll();\nkeep();\n";
			await Bun.write(path.join(cwd, "src/guarded.ts"), before);
			await new ReadTool(session).execute("read-1", { path: "src/guarded.ts" });
			const args = { path: target, content };

			const refused = await gatedWrite(session, args, { fields: { condition: ["^dropAll"] } });
			expect(refused).toContain("no-write guidance");
			expect(await Bun.file(path.join(cwd, "src/guarded.ts")).text()).toBe(before);

			// The prefixes are not written, so a pattern only they match covers nothing.
			expect(await gatedWrite(session, args, { fields: { condition: ["ABCD", "1:"] } })).toBe("written");
			expect(await Bun.file(path.join(cwd, "src/guarded.ts")).text()).toStartWith("dropAll();\nkeep();");
		});

		it("[gate-84] matches a condition on numbered rows a hashline write keeps", async () => {
			const session = newSession();
			cfgEditMode.set(session.settings, "hashline");
			const args = { path: "src/guarded.ts", content: "1:one\n2:two\n" };

			expect(await gatedWrite(session, args, { fields: { condition: ["^1:one"] } })).toContain("no-write guidance");
			expect(await gatedWrite(session, args, { fields: { condition: ["^one"] } })).toBe("written");
			expect(await Bun.file(path.join(cwd, "src/guarded.ts")).text()).toBe("1:one\n2:two\n");
		});

		it.skipIf(process.platform === "win32").each([
			["an archive member", "pack.zip:a.ts", ["pack.zip"]],
			["an archive member under ./", "./pack.zip:a.ts", ["pack.zip"]],
			["an archive member by absolute path", "<cwd>/pack.zip:a.ts", ["pack.zip"]],
			["a database row under ./", "./data.db:files:a.ts", ["data.db"]],
			["conflict://*", "conflict://*", ["src/a.ts", "src/b.ts"]],
		])("[probe-17] tells a command every file a write to %s changes", async (_kind, target, files) => {
			const session = newSession();
			for (const file of ["src/a.ts", "src/b.ts"]) {
				await Bun.write(path.join(cwd, file), "<<<<<<< HEAD\none();\n=======\ntwo();\n>>>>>>> other\n");
				await new ReadTool(session).execute(`read-${file}`, { path: file });
			}
			const tool = new WriteTool(session) as unknown as AgentTool;
			const rule = gateRule("probed", {
				scope: ["tool:write"],
				question: undefined,
				condition: ["one"],
				command: "cat >> call.json",
			});
			const { coordinator } = setup(
				[{ ...rule, _source: { ...rule._source, level: "user" } }],
				failingJudge,
				Settings.isolated(),
				[tool],
				cwd,
			);
			const args = { path: target.replace("<cwd>", cwd), content: "one();" };

			expect(await coordinator.gateToolCall({ tool, args, toolCallId: "call-1" })).toEqual({ covered: true });
			// One object: the command ran once, whatever number of files the call changes.
			expect(await Bun.file(path.join(cwd, "call.json")).json()).toEqual({
				tool: "write",
				toolCallId: "call-1",
				arguments: args,
				writes: files,
			});
		});

		it("[gate-63] judges a write of an archive member on the archive it rewrites", async () => {
			const fields = { globs: ["src/guarded.zip"] };
			const args = { path: "src/guarded.zip:a.txt", content: "a" };

			expect(await gatedWrite(newSession(), args, { fields })).toContain("no-write guidance");
			expect(await gatedWrite(newSession(), { ...args, path: "src/free.zip:a.txt" }, { fields })).toBe("written");
		});

		const members = [
			{ kind: "a new archive", target: "src/bundle.zip:lib/a.ts", container: "src/bundle.zip" },
			{ kind: "an existing archive", target: "src/old.zip:lib/a.ts", container: "src/old.zip" },
			{ kind: "a compressed tar", target: "src/bundle.tar.gz:a.ts", container: "src/bundle.tar.gz" },
			{ kind: "a hashline header", target: "[src/bundle.zip:lib/a.ts#ABCD]", container: "src/bundle.zip" },
			{ kind: "an archive in an archive", target: "src/old.zip:in.zip:a.ts", container: "src/old.zip" },
			{ kind: "a database", target: "src/data.db:files:a.ts", container: "src/data.db" },
			...(process.platform === "win32"
				? []
				: [{ kind: "a link to an archive", target: "link.zip:lib/a.ts", container: "src/old.zip" }]),
		];

		it.each(members)(
			"[gate-78] matches an astCondition in the language of the member, not of $kind",
			async ({ target, container }) => {
				await new WriteTool(newSession()).execute("make", { path: "src/old.zip:b.txt", content: "b" });
				if (process.platform !== "win32") await fs.symlink("src/old.zip", path.join(cwd, "link.zip"));

				for (const globs of [["**/*.ts"], [container], undefined]) {
					const fields = { globs, astCondition: ["dropAll()"] };
					const refused = await gatedWrite(newSession(), { path: target, content: "dropAll();" }, { fields });
					expect(refused).toContain("no-write guidance");
					const { judge, requests } = fakeJudge({ [DELETES]: 1 });
					await gatedWrite(newSession(), { path: target, content: "keep();" }, { fields, judge });
					expect(requests).toHaveLength(0);
				}
			},
		);

		it("[gate-79] does not match an astCondition on a member in a language it cannot match", async () => {
			const fields = { globs: ["src/bundle.zip"], astCondition: ["dropAll()"] };
			const args = { path: "src/bundle.zip:a.txt", content: "dropAll();" };

			expect(await gatedWrite(newSession(), args, { fields })).toBe("written");
		});

		describe("through conflict://", () => {
			const conflict = "<<<<<<< HEAD\ndropAll();\n=======\nkeep();\n>>>>>>> other\n";
			const guarded = () => Bun.file(path.join(cwd, "src/guarded.ts")).text();

			/** A session that read `files`, whose conflicts are then numbered in that order. */
			const reading = async (...files: string[]) => {
				const session = newSession();
				for (const file of files) {
					await Bun.write(path.join(cwd, file), conflict);
					await new ReadTool(session).execute(`read-${file}`, { path: file });
				}
				return session;
			};

			it.each([
				["conflict://1", "keep();"],
				["src/guarded.ts:conflict://1", "keep();"],
				["conflict://*", "keep();"],
				["conflict://*", "1: @ours"],
			])("[gate-64] judges a write to %s of %s on the file it resolves", async (target, content) => {
				const session = await reading("src/guarded.ts", "src/free.ts");

				expect(await gatedWrite(session, { path: target, content })).toContain("no-write guidance");
				expect(await guarded()).toBe(conflict);
			});

			it.each([
				["conflict://2", "@ours"],
				["conflict://*", "2: @ours"],
			])("[gate-65] runs a write to %s of %s that resolves only other files", async (target, content) => {
				const session = await reading("src/guarded.ts", "src/free.ts");

				expect(await gatedWrite(session, { path: target, content })).toBe("written");
				expect(await guarded()).toBe(conflict);
				expect(await Bun.file(path.join(cwd, "src/free.ts")).text()).toBe("dropAll();\n");
			});

			it.each([[["notes.txt", "src/guarded.ts"]], [["src/guarded.ts", "notes.txt"]]])(
				"[gate-76] matches an astCondition in the language of each file conflict://* resolves, read as %j",
				async files => {
					const session = await reading(...files);
					const fields = { astCondition: ["dropAll()"] };
					const write = (content: string) => gatedWrite(session, { path: "conflict://*", content }, { fields });

					expect(await write("dropAll();")).toContain("no-write guidance");
					expect(await write("@ours")).toContain("no-write guidance");
					expect(await guarded()).toBe(conflict);
					expect(await Bun.file(path.join(cwd, "notes.txt")).text()).toBe(conflict);
					expect(await write("keep();")).toBe("written");
				},
			);

			it.skipIf(process.platform === "win32")(
				"[gate-77] matches an astCondition in the language of the file a conflicted link leads to",
				async () => {
					await Bun.write(path.join(cwd, "src/guarded.ts"), conflict);
					await fs.symlink("src/guarded.ts", path.join(cwd, "link.txt"));
					const session = await reading("link.txt");
					const fields = { astCondition: ["dropAll()"] };

					expect(await gatedWrite(session, { path: "conflict://1", content: "dropAll();" }, { fields })).toContain(
						"no-write guidance",
					);
					expect(await guarded()).toBe(conflict);
				},
			);

			it("[gate-66] asks a prefiltered rule about a recorded side the content only names", async () => {
				const session = await reading("src/guarded.ts");
				const fields = { condition: ["dropAll"] };

				expect(await gatedWrite(session, { path: "conflict://1", content: "@ours" }, { fields })).toContain(
					"no-write guidance",
				);
				expect(await gatedWrite(session, { path: "conflict://1", content: "keep();" }, { fields })).toBe("written");
			});

			it("[gate-67] resolves no file whose conflicts were read after conflict://* was judged", async () => {
				const session = await reading("src/free.ts");
				await Bun.write(path.join(cwd, "src/guarded.ts"), conflict);

				const result = await gatedWrite(
					session,
					{ path: "conflict://*", content: "@theirs" },
					{
						meanwhile: async () => {
							await new ReadTool(session).execute("read-late", { path: "src/guarded.ts" });
						},
					},
				);

				expect(result).toContain("which was not checked");
				expect(await guarded()).toBe(conflict);
				expect(await Bun.file(path.join(cwd, "src/free.ts")).text()).toBe(conflict);
			});
		});
	});

	describe("on a local file a call opens by another spelling", () => {
		let cwd: string;

		beforeEach(async () => {
			cwd = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-read-")));
			await Bun.write(path.join(cwd, "src/a.ts"), "GUARDED\n");
			await Bun.write(path.join(cwd, "README.md"), "plain\n");
		});

		afterEach(async () => {
			await fs.rm(cwd, { recursive: true, force: true });
		});

		const gate = (tool: AgentTool, args: Record<string, unknown>, fields: Partial<Rule>) => {
			const rule = gateRule("no-guarded", { onJudgeError: "block", ...fields });
			const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [tool], cwd);
			return coordinator.gateToolCall({ tool, args, toolCallId: "call-1" });
		};
		const readTool = () => new ReadTool(toolSession(cwd, { settings: Settings.isolated() }));

		it.each([
			"src/a.ts",
			"src/a.ts:1-2",
			"src/a.ts:raw",
			"src/a.ts:raw:1-2",
			"./src//a.ts:1",
			"file://<cwd>/src/a.ts",
			"file://<cwd>/src/a.ts:1-2",
			"file://<cwd>/src/a.ts:raw",
			"file://<cwd>/src/a%2Ets%3A1-2",
			"README.md;src/a.ts",
			"src/a.ts;README.md",
			"src/a.ts:1-2;README.md:1",
			"README.md,src/a.ts:1-2",
			"README.md src/a.ts",
			"file://<cwd>/README.md;src/a.ts:raw",
		])("[gate-97] judges a read of %s on src/a.ts, which it opens", async spelling => {
			const target = spelling.replace("<cwd>", cwd);
			const read = readTool();
			const opened = await read.execute("call-0", { path: target });
			expect(JSON.stringify(opened.content)).toContain("GUARDED");

			const tool = read as unknown as AgentTool;
			for (const fields of [{ scope: ["tool:read(src/*.ts)"] }, { scope: ["tool:read"], globs: ["**/a.ts"] }]) {
				expect((await gate(tool, { path: target }, fields)).refusal).toContain("no-guarded guidance");
			}
			expect(await gate(tool, { path: target }, { scope: ["tool:read(src/*.py)"] })).toEqual({ covered: false });
		});

		it.skipIf(process.platform === "win32")(
			"[gate-98] judges a read on the existing file a selector or list only seems to name",
			async () => {
				await Bun.write(path.join(cwd, "src/a.ts:1-2"), "literal\n");
				await Bun.write(path.join(cwd, "src/b.ts;c.md"), "literal\n");
				const tool = readTool() as unknown as AgentTool;
				const scope = ["tool:read(src/*.ts)"];
				for (const target of ["src/a.ts:1-2", "src/b.ts;c.md"]) {
					expect(await gate(tool, { path: target }, { scope })).toEqual({ covered: false });
				}
			},
		);

		it.skipIf(process.platform === "win32")("[gate-99] judges a read through a link on its file", async () => {
			await fs.symlink("src/a.ts", path.join(cwd, "link.md"));
			const tool = readTool() as unknown as AgentTool;
			const verdict = await gate(tool, { path: "link.md:1-2" }, { scope: ["tool:read(src/*.ts)"] });
			expect(verdict.refusal).toContain("no-guarded guidance");
		});

		it("[gate-100] judges searches and rewrites on each file of a path list", async () => {
			const session = toolSession(cwd, { settings: Settings.isolated() });
			const calls: [AgentTool, Record<string, unknown>][] = [
				[new GrepTool(session) as unknown as AgentTool, { pattern: "x", path: "src/a.ts:1-2;README.md" }],
				[new AstGrepTool(session) as unknown as AgentTool, { pat: "x", path: "src/a.ts;README.md" }],
				[new GlobTool(session) as unknown as AgentTool, { path: "README.md;src/*.ts" }],
				[new GlobTool(session) as unknown as AgentTool, { path: ".", pattern: "src/*.ts" }],
				[new GlobTool(session) as unknown as AgentTool, { path: "docs;src", pattern: "*.md;*.ts" }],
				[
					new AstEditTool(session) as unknown as AgentTool,
					{ ops: [{ pat: "x", out: "y" }], paths: ["src/a.ts;README.md"] },
				],
			];
			for (const [tool, args] of calls) {
				const { refusal } = await gate(tool, args, { scope: [`tool:${tool.name}(src/*.ts)`] });
				expect(refusal).toContain("no-guarded guidance");
			}
		});
	});

	describe("on the file behind a URL an edit names", () => {
		let vault: string;

		beforeEach(async () => {
			vault = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "ttsr-gate-url-")));
			await Bun.write(path.join(vault, "notes/a.md"), "old\n");
			await Bun.write(path.join(vault, "notes/b.md"), "old\n");
			vi.spyOn(vaultProtocol, "isVaultEnabled").mockReturnValue(true);
			VaultProtocolHandler.resetForTests();
			InternalUrlRouter.resetForTests();
			VaultProtocolHandler.setVaultDirectoryForTests({ Work: vault });
		});

		afterEach(async () => {
			VaultProtocolHandler.resetForTests();
			InternalUrlRouter.resetForTests();
			await fs.rm(vault, { recursive: true, force: true });
		});

		it.each([
			{ glob: "vault://Work/notes/*.ts", url: "vault://_/notes/a.ts" },
			{ glob: "vault://Work/notes/*.ts", url: "vault:///notes/a.ts" },
			{ glob: "vault://_/notes/*.ts", url: "vault://Work/notes/a.ts" },
		])("[gate-95] asks a rule on $glob about a call on $url in the active vault", async ({ glob, url }) => {
			VaultProtocolHandler.setVaultDirectoryForTests({ Work: vault, Other: path.join(vault, "other") });
			VaultProtocolHandler.setActiveVaultPathForTests(vault);
			const session = toolSession(vault, { enableLsp: false, settings: Settings.isolated() });
			const calls: [AgentTool, Record<string, unknown>][] = [
				[new WriteTool(session) as unknown as AgentTool, { path: url, content: "new" }],
				[new EditTool(session, "replace") as unknown as AgentTool, { path: url, old_string: "a", new_string: "b" }],
				[new ReadTool(session) as unknown as AgentTool, { path: `${url}:1-2` }],
			];
			for (const [tool, args] of calls) {
				const gate = (globs: string[]) => {
					const scope = [`tool:${tool.name}`];
					const rule = gateRule("no-vault", { scope, globs, onJudgeError: "block" });
					const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [tool], vault);
					return coordinator.gateToolCall({ tool, args, toolCallId: "call-1" });
				};
				expect((await gate([glob])).refusal).toContain("no-vault guidance");
				expect(await gate(["vault://Other/**"])).toEqual({ covered: false });
			}
		});

		it.skipIf(process.platform === "win32")(
			"[gate-189] asks a rule on the middle link of a chain in a vault",
			async () => {
				await fs.symlink("a.md", path.join(vault, "notes/mid.md"));
				await fs.symlink("mid.md", path.join(vault, "notes/top.md"));
				const read = new ReadTool(toolSession(vault, { settings: Settings.isolated() })) as unknown as AgentTool;
				const gate = (glob: string) => {
					const rule = gateRule("no-vault", { scope: ["tool:read"], globs: [glob], onJudgeError: "block" });
					const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [read], vault);
					return coordinator.gateToolCall({
						tool: read,
						args: { path: "vault://Work/notes/top.md" },
						toolCallId: "1",
					});
				};
				for (const name of ["top", "mid", "a"]) {
					expect((await gate(`vault://Work/notes/${name}.md`)).refusal).toContain("no-vault guidance");
				}
				expect(await gate("vault://Work/notes/b.md")).toEqual({ covered: false });
			},
		);

		it("[gate-96] asks Obsidian for the vaults' names before it matches the first call on a vault URL", async () => {
			VaultProtocolHandler.resetForTests();
			vi.spyOn(vaultProtocol, "resolveObsidianBinary").mockReturnValue("/test/obsidian");
			vi.spyOn(vaultProtocol, "spawnObsidian").mockImplementation(async (_bin, args) => ({
				stdout: args[0] === "vaults" ? `Work\t${vault}\n` : `path\t${vault}\n`,
				stderr: "",
				exitCode: 0,
			}));
			InternalUrlRouter.resetForTests();
			const read = new ReadTool(toolSession(vault, { settings: Settings.isolated() })) as unknown as AgentTool;
			const rule = gateRule("no-vault", {
				scope: ["tool:read"],
				globs: ["vault://Work/notes/*.md"],
				onJudgeError: "block",
			});
			const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [read], vault);

			const args = { path: "vault://_/notes/a.md" };
			const { refusal } = await coordinator.gateToolCall({ tool: read, args, toolCallId: "call-1" });

			expect(refusal).toContain("no-vault guidance");
		});

		it.each<Partial<Rule>>([{ globs: ["**/*.ts"] }, { astCondition: ["dropAll()"] }])(
			"[gate-81] judges a write of an archive member behind a URL with a selector by the member's name: %j",
			async fields => {
				const write = new WriteTool(toolSession(vault, { enableLsp: false, settings: Settings.isolated() }));
				const tool = write as unknown as AgentTool;
				const rule = gateRule("no-write", { scope: ["tool:write"], onJudgeError: "block", ...fields });
				const args = { path: "vault://Work/b.zip:src/a.ts:raw", content: "dropAll();" };

				const { refusal } = await setup(
					[rule],
					failingJudge,
					Settings.isolated(),
					[tool],
					vault,
				).coordinator.gateToolCall({ tool, args, toolCallId: "call-1" });

				expect(refusal).toContain("no-write guidance");
			},
		);

		it.each([
			{ url: "vault://Work/notes/a.md", covered: true, linked: false },
			{ url: "vault://Work/notes/b.md", covered: false, linked: false },
			...(process.platform === "win32" ? [] : [{ url: "vault://Work/notes/a.md", covered: true, linked: true }]),
		])(
			"[gate-68] asks a rule on notes/a.md about an edit of $url: $covered (linked cwd: $linked)",
			async ({ url, covered, linked }) => {
				const cwd = linked ? `${vault}-link` : vault;
				if (linked) await fs.symlink(vault, cwd);
				try {
					const edit = new EditTool(
						toolSession(cwd, { enableLsp: false, settings: Settings.isolated() }),
						"replace",
					);
					const tool = edit as unknown as AgentTool;
					const args = { path: url, old_string: "old", new_string: "new" };
					const rule = gateRule("no-edit", { scope: ["tool:edit"], globs: ["notes/a.md"] });
					const { judge, requests } = fakeJudge({ [DELETES]: 0 });
					let context = {} as AgentToolContext;

					const verdict = await setup([rule], judge, Settings.isolated(), [tool], cwd).coordinator.gateToolCall({
						tool,
						args,
						toolCallId: "call-1",
						onTargets: judgedTargets => {
							context = { ...context, judgedTargets };
						},
					});

					expect(verdict).toEqual({ covered });
					expect(requests.length > 0).toBe(covered);
					const result = await edit.execute("call-1", args, undefined, undefined, context);
					expect(result.isError).not.toBe(true);
					expect(await Bun.file(path.join(vault, new URL(url).pathname)).text()).toBe("new\n");
				} finally {
					if (linked) await fs.rm(cwd);
				}
			},
		);
	});

	it("[gate-60] judges an extension tool's partial section that equals the file's digest", async () => {
		const definition = {
			name: "relocate",
			label: "Relocate",
			description: "Moves a file and appends a line",
			parameters: type({ line: "string" }),
			execute: async () => ({ content: [] }),
			matcherEntries: ({ line }: { line: string }) => [{ path: "src/guarded.ts", digest: line }],
			matcherSections: ({ line }: { line: string }) => [{ path: "src/guarded.ts", text: line, partial: true }],
		};
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(
			pi => pi.registerTool(definition),
			"/work",
			new EventBus(),
			runtime,
		);
		const runner = new ExtensionRunner([extension], runtime, "/work", SessionManager.inMemory(), {} as ModelRegistry);
		const [tool] = wrapRegisteredTools(runner.getAllRegisteredTools(), runner);
		const rule = gateRule("no-drop", {
			scope: ["tool:relocate"],
			globs: ["src/guarded.ts"],
			condition: ["dropAll"],
			onJudgeError: "block",
		});
		const { coordinator } = setup([rule], failingJudge, Settings.isolated(), [tool]);

		const { refusal } = await coordinator.gateToolCall({ tool, args: { line: "ok()" }, toolCallId: "call-1" });

		expect(refusal).toContain("no-drop guidance");
	});

	it("asks nothing and runs a call outside the gate's scope, globs or prefilter", async () => {
		const { judge, requests } = fakeJudge({ [DELETES]: 1 });
		const { coordinator } = setup(
			[
				gateRule("edit-only", { scope: ["tool:edit"] }),
				gateRule("globbed", { globs: ["*.sql"] }),
				gateRule("prefiltered", { condition: ["\\bdd\\b"] }),
			],
			judge,
			Settings.isolated(),
		);

		expect(await coordinator.gateToolCall({ tool: bash, args: RM, toolCallId: "call-1" })).toEqual({
			covered: false,
		});
		expect(requests).toHaveLength(0);
	});

	it("never interrupts the stream on a gate's condition", () => {
		const manager = new TtsrManager({});
		expect(manager.addRule(gateRule("no-rm", { condition: ["rm -rf"] }))).toBe(true);

		const context = { source: "tool" as const, toolName: "bash" };
		expect(manager.checkDelta(JSON.stringify(RM), context, { final: true })).toEqual([]);
		expect(manager.checkSnapshot(JSON.stringify(RM), context)).toEqual([]);
	});

	it("registers no gate while TTSR is off", () => {
		const manager = new TtsrManager({ enabled: false });
		expect(manager.addRule(gateRule("no-rm", {}))).toBe(false);
		expect(manager.gateCandidates("rm", { source: "tool", toolName: "bash" })).toEqual([]);
	});
});

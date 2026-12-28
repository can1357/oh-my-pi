import { describe, expect, it, vi } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { AgentTool, AgentToolContext } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, Message, ToolResultMessage } from "@oh-my-pi/pi-ai";
import type { MockHandler, MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { disposeVmContextsByOwner } from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { EVAL_STATE_CONTEXT_TYPE } from "@oh-my-pi/pi-coding-agent/eval/state";
import { releaseShellSessions } from "@oh-my-pi/pi-coding-agent/exec/bash-executor";
import { createNoOpUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/noop-ui-context";
import type { ExtensionUIContext } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import {
	createInterruptedToolResults,
	createInterruptedTurnAbortMessage,
	hasRestorableTurn,
	INTERRUPTED_TURN_ERROR,
	restoreTerminatedBashJobs,
	SESSION_EXIT_CUSTOM_TYPE,
	TOOL_EXECUTION_START_CUSTOM_TYPE,
} from "@oh-my-pi/pi-coding-agent/session/exit-diagnostics";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_TOOLS, type ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { AskTool } from "@oh-my-pi/pi-coding-agent/tools/ask";
import { BashTool } from "@oh-my-pi/pi-coding-agent/tools/bash";
import { MAX_STATUS_EVENTS } from "@oh-my-pi/pi-coding-agent/tools/details/eval";
import { EvalTool, type EvalToolParams } from "@oh-my-pi/pi-coding-agent/tools/eval";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { postmortem, TempDir } from "@oh-my-pi/pi-utils";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const model = sonnet();
const user = (content: string): Message => ({ role: "user", content, timestamp: Date.now() });
const call = (id: string, name: string, args: Record<string, unknown>) =>
	assistantMessage(model, [{ type: "toolCall", id, name, arguments: args }]);
const abort = (overrides: Partial<AssistantMessage> = {}) =>
	assistantMessage(model, [], { stopReason: "aborted", errorMessage: INTERRUPTED_TURN_ERROR, ...overrides });
const userAbort = (overrides: Partial<AssistantMessage> = {}) =>
	abort({ errorMessage: "Interrupted by user", ...overrides });
const toolResult = (id: string, toolName: string, text: string, extra?: Partial<ToolResultMessage>): Message => ({
	role: "toolResult",
	toolCallId: id,
	toolName,
	content: [{ type: "text", text }],
	isError: false,
	timestamp: Date.now(),
	...extra,
});
const backgrounded = (toolCallId: string, jobId: string) =>
	toolResult(toolCallId, "bash", `Backgrounded as job ${jobId}`, {
		details: { async: { state: "running", jobId, type: "bash" } },
	});
const reply = (text: string): MockResponse => ({ content: [text], stopReason: "stop" });

/** A transcript step: a message to append, or a direct write to the manager. */
type Step = Message | ((manager: SessionManager) => void);

const signalExit = { reason: "sighup", kind: "signal", recordedAt: new Date().toISOString() };
const exit: Step = m => void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, signalExit);
/** The marker a session persists as a tool call starts running. */
const startMarker =
	(toolCallId: string, toolName: string): Step =>
	m =>
		void m.appendCustomEntry(TOOL_EXECUTION_START_CUSTOM_TYPE, {
			toolCallId,
			toolName,
			startedAt: new Date().toISOString(),
		});
const quit: Step = m =>
	void m.appendCustomEntry(SESSION_EXIT_CUSTOM_TYPE, { ...signalExit, reason: "quit", kind: "normal" });
/** An eval state snapshot persisted as a custom message. */
const snapshot: Step = m =>
	void m.appendMessage({
		role: "custom",
		customType: EVAL_STATE_CONTEXT_TYPE,
		content: "<system-reminder>eval</system-reminder>",
		display: false,
		attribution: "agent",
		timestamp: Date.now(),
	});
/** An eval state snapshot persisted as a custom message entry. */
const snapshotEntry: Step = m =>
	void m.appendCustomMessageEntry(EVAL_STATE_CONTEXT_TYPE, "<system-reminder>eval</system-reminder>", false);
const extensionPrompt: Step = m => void m.appendCustomMessageEntry("extension-prompt", "check the build", true);
/** The records resume-time exit recovery (sdk.ts) closes a cut-off turn with. */
const recover: Step = m => {
	const branch = m.getBranch();
	const closing = createInterruptedTurnAbortMessage(branch, undefined, { assumeExit: true });
	if (!closing) throw new Error("Expected an unfinished turn to close");
	for (const result of createInterruptedToolResults(branch)) m.appendMessage(result);
	m.appendMessage(closing);
};
const answered: Step[] = [user("say hi"), assistantMessage(model, [{ type: "text", text: "hi" }])];

function transcript(...steps: Step[]): SessionManager {
	const manager = SessionManager.inMemory();
	for (const step of steps) {
		if (typeof step === "function") step(manager);
		else manager.appendMessage(step);
	}
	return manager;
}

const probeSchema = type({ value: "string" });

/** A `probe` tool handing each run's `value` to `run`. */
function probeTool(run: (value: string, signal?: AbortSignal) => unknown): AgentTool {
	const tool: AgentTool<typeof probeSchema, { value: string }> = {
		name: "probe",
		label: "Probe",
		description: "Probe tool",
		parameters: probeSchema,
		async execute(_toolCallId, params, signal) {
			await run(params.value, signal);
			return { content: [{ type: "text", text: `ok:${params.value}` }], details: params };
		},
	};
	return tool as AgentTool;
}

function asyncResultText(session: AgentSession): string | undefined {
	const msg = session.agent.state.messages.find(m => m.role === "custom" && m.customType === "async-result");
	return msg?.role === "custom" ? String(msg.content) : undefined;
}

async function restoreAndSettle(session: AgentSession) {
	await expect(session.restoreInterruptedTurn()).resolves.toBe(true);
	await session.waitForIdle();
}

describe("AgentSession.restoreInterruptedTurn (omp --restore)", () => {
	const harness = useSessionHarness();

	/** A session over `sessionManager`'s transcript as `--resume` builds it, its model answering from `responses`. */
	function open(
		sessionManager: SessionManager,
		tools: AgentTool[] = [],
		responses: MockHandler[] = [],
		toolSession?: ToolSession,
		config: Pick<SessionOptions, "agent" | "builtInToolNames" | "interactivePrompts" | "toolRegistry"> = {},
	) {
		const created = harness.create({
			...config,
			sessionManager,
			tools,
			messages: sessionManager.buildSessionContext().messages,
			mock: { responses },
			settings: { "compaction.enabled": false, "retry.enabled": false },
			evalToolSession: toolSession,
			agentId: toolSession?.getAgentId?.() ?? undefined,
			ownedAsyncJobManager:
				toolSession?.asyncJobManager instanceof AsyncJobManager ? toolSession.asyncJobManager : undefined,
		});
		created.session.subscribe(() => {});
		return created;
	}

	const toolSessionWith = (extra: Partial<ToolSession>): ToolSession => ({
		cwd: harness.dir.path(),
		hasUI: false,
		settings: Settings.isolated({ "launch.enabled": false }),
		getSessionFile: () => null,
		getSessionSpawns: () => null,
		...extra,
	});

	/** A `wait` tool over a fresh job manager, recording the text of its last result. */
	function waitHarness() {
		const manager = new AsyncJobManager({});
		const toolSession = toolSessionWith({ getAgentId: () => "main", asyncJobManager: manager });
		let replayedText = "";
		const waitTool = new WaitTool(toolSession);
		const executeWait = waitTool.execute.bind(waitTool);
		waitTool.execute = async (toolCallId, params, signal, onUpdate) => {
			const result = await executeWait(toolCallId, params, signal, onUpdate);
			replayedText = result.content.find(block => block.type === "text")?.text ?? "";
			return result;
		};
		return { manager, toolSession, tools: [waitTool as AgentTool], replayedText: () => replayedText };
	}

	/** A wait harness plus a session restoring a turn exit recovery closed in `wait` after backgrounding `command` as bg_1. */
	function openWait(command: string, responses: MockHandler[], ...between: Step[]) {
		const wait = waitHarness();
		const sessionManager = transcript(
			user("run"),
			call("call_bash", "bash", { command }),
			backgrounded("call_bash", "bg_1"),
			...between,
			call("call_wait", "wait", {}),
			recover,
		);
		return { ...wait, ...open(sessionManager, wait.tools, responses, wait.toolSession) };
	}

	/** Runs `prompt` in a session persisted to disk, stops it with `stop` once `started` settles, and returns its file. */
	async function runAndStop(
		prompt: string,
		tools: AgentTool[],
		responses: MockHandler[],
		started: Promise<void>,
		stop: (session: AgentSession) => Promise<void>,
	): Promise<string> {
		const sessionManager = SessionManager.create(harness.dir.path(), harness.dir.join("sessions"));
		const { session } = open(sessionManager, tools, responses);
		const running = session.prompt(prompt).catch(() => {});
		await started;
		await stop(session);
		await running;
		return sessionManager.getSessionFile()!;
	}

	const reopen = async (file: string, tools?: AgentTool[], responses?: MockHandler[]) =>
		open(await SessionManager.open(file), tools, responses);

	const largeHeredoc = `cat <<'EOF'\n${"echo payload-line\n".repeat(1_200)}EOF_SENTINEL\nEOF`;

	it("goes on with a turn a crash cut off before its tool call started, running the call", async () => {
		const executed: string[] = [];
		// The process died before `probe` started: no start marker, no tool result, no session_exit record.
		const { session, mock } = open(
			transcript(user("run the probe"), call("call_1", "probe", { value: "again" })),
			[probeTool(v => executed.push(v))],
			[reply("done after restore")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "done after restore" }] });
	});

	it.each([
		// A crash while `probe` ran: no tool result, no session_exit record.
		{ label: "a crash cut off", steps: [] },
		// The call took its own process down, which still persisted the call's result (an error) and the abort.
		{
			label: "its own process exit cut off",
			steps: [exit, toolResult("call_1", "probe", "raw output", { isError: true }), abort()],
		},
	])("never runs a call that started again after $label: the model answers from its outcome", async ({ steps }) => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(
				user("run the probe"),
				call("call_1", "probe", { value: "again" }),
				startMarker("call_1", "probe"),
				...steps,
			),
			[probeTool(v => executed.push(v))],
			[reply("checked the outcome")],
		);
		await restoreAndSettle(session);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		expect(session.agent.state.messages.at(-1)).toMatchObject({ content: [{ text: "checked the outcome" }] });
	});

	const askHtml = '<form><label>Release name <input name="release" required></label></form>';
	const cancelledAsk = toolResult("call_ask", "ask", "Ask input was cancelled", { isError: true });
	const askSteps = [
		user("ask for a release name"),
		call("call_ask", "ask", { html: askHtml }),
		startMarker("call_ask", "ask"),
	];
	const askTranscript = (...tail: Step[]) => transcript(...askSteps, ...tail);

	function openAsk(
		sessionManager: SessionManager,
		formDialog: NonNullable<ExtensionUIContext["formDialog"]>,
		response: MockHandler = reply("continued"),
		{
			customAsk,
			sibling,
			hasUI = true,
			canPromptUser,
			interactivePrompts = true,
		}: {
			customAsk?: AgentTool;
			sibling?: AgentTool;
			hasUI?: boolean;
			canPromptUser?: boolean;
			interactivePrompts?: boolean;
		} = {},
	) {
		const toolSession = toolSessionWith({
			hasUI,
			canPromptUser,
			settings: Settings.isolated({ "ask.notify": "off" }),
			getEvalSessionId: () => "restore-eval-state",
		});
		const ask = customAsk ?? (new AskTool(toolSession) as AgentTool);
		const ui = createNoOpUIContext(() => false);
		ui.formDialog = formDialog;
		const tools = sibling ? [ask, sibling] : [ask];
		const { session, mock } = open(sessionManager, tools, [response], toolSession, {
			builtInToolNames: customAsk ? [] : ["ask"],
			interactivePrompts,
			toolRegistry: new Map(tools.map(tool => [tool.name, tool])),
			agent: {
				getToolContext: (toolCall): AgentToolContext => ({
					...session.buildAskReanswerContext(ui),
					hasUI,
					toolCall,
				}),
			},
		});
		return { session, mock };
	}

	const evalHistory = [
		user("eval something"),
		call("call_eval", "eval", { code: "1" }),
		toolResult("call_eval", "eval", "1"),
		assistantMessage(model, [{ type: "text", text: "evaluated" }]),
	];

	it.each([
		{ reason: "crash with no tool result", tail: [] },
		{ reason: "shutdown that cancelled the form", tail: [exit, cancelledAsk, abort({ completedAt: 1 })] },
		{ reason: "crash after eval", tail: [], afterEval: true },
		{ reason: "recorded exit after eval", tail: [exit, recover], afterEval: true },
	])("reopens a started Ask before contacting the model after a $reason", async ({ tail, afterEval }) => {
		const manager = transcript(...(afterEval ? evalHistory : []), ...askSteps, ...tail);
		const assistantId = manager
			.getBranch()
			.findLast(
				e => e.type === "message" && e.message.role === "assistant" && e.message.stopReason === "toolUse",
			)?.id;
		const events: string[] = [];
		const { session, mock } = openAsk(
			manager,
			async html => {
				events.push(html);
				return { data: { release: "bluebird" } };
			},
			() => {
				events.push("model");
				return reply("continued with the answer");
			},
		);
		if (afterEval) {
			expect(manager.getBranch().at(-1)).toMatchObject({
				type: "custom_message",
				customType: EVAL_STATE_CONTEXT_TYPE,
			});
		}
		await restoreAndSettle(session);
		expect(events).toEqual([askHtml, "model"]);
		const results = mock.calls[0]!.context.messages.filter(
			m => m.role === "toolResult" && m.toolCallId === "call_ask",
		);
		expect(results).toEqual([
			expect.objectContaining({
				isError: false,
				content: [{ type: "text", text: expect.stringMatching(/"release"\s*:\s*"bluebird"/) }],
			}),
		]);
		const branch = session.sessionManager.getBranch();
		const index = branch.findIndex(e => e.id === assistantId);
		expect(index).toBeGreaterThan(-1);
		const answers = branch.filter(
			e => e.type === "message" && e.message.role === "toolResult" && e.message.toolCallId === "call_ask",
		);
		expect(answers).toHaveLength(1);
		expect(answers[0]).toMatchObject({ message: { isError: false, content: results[0]!.content } });
		const end = branch.indexOf(answers[0]!);
		expect(end).toBeGreaterThan(index);
		expect(branch.slice(index + 1, end)).not.toContainEqual(
			expect.objectContaining({ type: "custom_message", customType: EVAL_STATE_CONTEXT_TYPE }),
		);
	});

	it.each([
		{ reason: "no UI is available", options: { hasUI: false } },
		{ reason: "the UI cannot prompt the user", options: { canPromptUser: false } },
		{ reason: "interactive prompts are disabled", options: { interactivePrompts: false } },
	])("continues from the interrupted Ask result when $reason", async ({ options }) => {
		const form = vi.fn(async () => ({ data: { release: "bluebird" } }));
		const manager = askTranscript(exit, cancelledAsk, abort({ completedAt: 1 }));
		const { session, mock } = openAsk(manager, form, undefined, options);
		await restoreAndSettle(session);
		expect(form).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(1);
		const results = mock.calls[0]!.context.messages.filter(
			m => m.role === "toolResult" && m.toolCallId === "call_ask",
		);
		expect(results).toEqual([expect.objectContaining(cancelledAsk)]);
		expect(session.agent.state.messages.at(-1)).toMatchObject({
			role: "assistant",
			content: [{ text: "continued" }],
		});
	});

	it("does not replay an incomplete mixed Ask batch when history drops its unfinished sibling", async () => {
		const form = vi.fn(async () => ({ data: { release: "bluebird" } }));
		const run = vi.fn();
		const manager = transcript(
			user("ask and run"),
			assistantMessage(model, [
				{ type: "toolCall", id: "call_ask", name: "ask", arguments: { html: askHtml } },
				{ type: "toolCall", id: "shell", name: "bash", arguments: { command: "echo hello" } },
			]),
			startMarker("call_ask", "ask"),
			cancelledAsk,
			abort(),
		);
		const failure = manager.getBranch().at(-2)!;
		const sibling = { ...probeTool(run), name: "bash", parameters: type({ command: "string" }) };
		const { session } = openAsk(manager, form, undefined, { sibling });
		await restoreAndSettle(session);
		expect(form).not.toHaveBeenCalled();
		expect(run).not.toHaveBeenCalled();
		expect(manager.getBranch()).toContainEqual(failure);
	});

	it.each([
		{ reason: "saved answer before a crash", result: toolResult("call_ask", "ask", '{"release":"saved"}'), tail: [] },
		{
			reason: "user cancellation",
			result: toolResult("call_ask", "ask", "Ask tool was cancelled by the user", { isError: true }),
			tail: [abort()],
		},
		{ reason: "pending extension delivery", result: cancelledAsk, tail: [abort()], delivery: true },
	])("preserves the Ask result without reopening after a $reason", async ({ result, tail, delivery }) => {
		const form = vi.fn(async () => undefined);
		const manager = askTranscript(...(delivery ? [extensionPrompt] : []), result, ...tail);
		const { session, mock } = openAsk(manager, form);
		await restoreAndSettle(session);
		expect(form).not.toHaveBeenCalled();
		expect(mock.calls[0]!.context.messages).toContainEqual(expect.objectContaining(result));
		if (delivery) {
			expect(manager.getBranch()).toContainEqual(
				expect.objectContaining({ type: "custom_message", customType: "extension-prompt" }),
			);
		}
	});

	it("reports the interrupted outcome without rerunning a started custom tool named ask", async () => {
		const execute = vi.fn(async () => ({ content: [{ type: "text" as const, text: "custom output" }] }));
		const customAsk = { ...stubTool("ask", execute), parameters: type({ html: "string" }) };
		const { session, mock } = openAsk(askTranscript(), async () => undefined, undefined, { customAsk });

		await restoreAndSettle(session);
		expect(execute).not.toHaveBeenCalled();
		expect(mock.calls[0]?.context.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "call_ask", isError: true }),
		);
	});

	it("does not replay a failed batch containing another call alongside Ask", async () => {
		const formDialog = vi.fn(async () => undefined);
		const { session, mock } = openAsk(
			transcript(
				user("run and ask"),
				assistantMessage(model, [
					{ type: "toolCall", id: "shell", name: "bash", arguments: { command: "echo hello" } },
					{ type: "toolCall", id: "call_ask", name: "ask", arguments: { html: askHtml } },
				]),
				startMarker("shell", "bash"),
				toolResult("shell", "bash", "interrupted", { isError: true }),
				startMarker("call_ask", "ask"),
			),
			formDialog,
		);
		await restoreAndSettle(session);
		expect(formDialog).not.toHaveBeenCalled();
		expect(mock.calls[0]?.context.messages).toContainEqual(
			expect.objectContaining({ role: "toolResult", toolCallId: "shell", isError: true }),
		);
	});

	it("does not reopen an Ask the user deliberately interrupted", async () => {
		const formDialog = vi.fn(async () => undefined);
		const { session, mock } = openAsk(askTranscript(cancelledAsk, userAbort()), formDialog);

		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(formDialog).not.toHaveBeenCalled();
		expect(mock.calls).toHaveLength(0);
	});

	it("names subagents going on as background jobs instead of running their cut-off spawning call again", async () => {
		const executed: string[] = [];
		const { session, mock } = open(
			transcript(user("fan out"), call("call_1", "probe", { value: "spawn" })),
			[probeTool(v => executed.push(v))],
			[reply("waiting on Cut")],
		);
		await expect(session.restoreInterruptedTurn({ call_1: ["Cut"], call_old: ["Stale"] })).resolves.toBe(true);
		await session.waitForIdle();
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
		const sent = JSON.stringify(mock.calls[0]!.context.messages);
		expect(sent).toContain("`Cut`");
		expect(sent).not.toContain("Stale");
	});

	it("reports an unfinished background bash job, its label bounded, with unknown outcome to wait and proc without preempting tool replay", async () => {
		const { manager, toolSession, replayedText, session, mock } = openWait(largeHeredoc, [reply("done")]);
		await restoreAndSettle(session);

		const label = manager.getJob("bg_1")?.label ?? "";
		expect(label).toMatch(/^[^\n]{117}\.\.\.$/);
		const proc = await new ProcProtocolHandler().resolve(parseInternalUrl("proc://bg_1"), { session: toolSession });
		for (const text of ["bg_1", "Previous OMP process exited", "outcome is unknown", "verify before rerunning"]) {
			expect(replayedText()).toContain(text);
			expect(proc.content).toContain(text);
		}
		expect(proc.content).toContain("bg_1 [bash] — failed");
		expect(replayedText()).toContain(`Label: ${label}`);
		expect(proc.content).toContain(label);
		expect(`${replayedText()}${proc.content}`).not.toContain("EOF_SENTINEL");
		expect(replayedText()).not.toContain("Nothing to wait for");
		expect(mock.calls.length).toBe(1);
		expect(asyncResultText(session)).toBeUndefined();

		manager.evictCompletedJobs();
		const nextId = manager.register("bash", "next command", async () => "done");
		expect(nextId).toBe("next-command");
		await manager.getJob(nextId)?.promise;
	});

	it("keeps proc handles for shell children and Eval-launched Bash jobs after a JSON round trip", async () => {
		const dir = TempDir.createSync("omp-restore-bash-jobs-");
		const cwd = dir.path();
		const live = new AsyncJobManager({});
		const fresh = new AsyncJobManager({});
		const settings = Settings.isolated({ "launch.enabled": false, "eval.py": false, "eval.autoProvision": false });
		const toolSession: ToolSession = {
			cwd,
			settings,
			hasUI: false,
			backgroundLifecycle: "interactive",
			asyncJobManager: live,
			getAgentId: () => "main",
			getSessionId: () => cwd,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			getEvalKernelOwnerId: () => cwd,
			getAdvertisedEvalToolNames: () => ["bash"],
		};
		const bash = new BashTool(toolSession);
		const child = { command: "sleep 30 &" };
		const cell: EvalToolParams = {
			language: "js",
			code: `
				await tool.bash({ command: "printf inline", async: true });
				await sh("sleep 31 &");
				await tool.bash({ command: "sleep 34 &" });
				for (let i = 0; i <= ${MAX_STATUS_EVENTS}; i++) log("later");
				await tool.bash({ command: "sleep 32", timeout: 1.2 });
			`,
		};
		const root = { command: "sleep 33", timeout: 1.2 };
		const journal = transcript(
			user("start jobs"),
			assistantMessage(model, [
				{ type: "toolCall", id: "child", name: "bash", arguments: child },
				{ type: "toolCall", id: "cell", name: "eval", arguments: cell },
				{ type: "toolCall", id: "root", name: "bash", arguments: root },
			]),
		);
		try {
			const bridgedBash = (await BUILTIN_TOOLS.bash(toolSession)) ?? undefined;
			toolSession.getToolForEvalBridge = name => (name === "bash" ? bridgedBash : undefined);
			const results = [
				{ id: "child", name: "bash", result: await bash.execute("child", child) },
				{ id: "cell", name: "eval", result: await new EvalTool(toolSession).execute("cell", cell) },
				{ id: "root", name: "bash", result: await bash.execute("root", root) },
			];
			for (const { id, name, result } of results) {
				expect(result.isError).not.toBe(true);
				journal.appendMessage({
					role: "toolResult",
					toolCallId: id,
					toolName: name,
					isError: false,
					timestamp: Date.now(),
					...result,
				});
			}

			const branch = JSON.parse(JSON.stringify(journal.getBranch()));
			expect(hasRestorableTurn(branch)).toBe(true);
			const jobs = live.getRunningJobs();
			expect(jobs.map(job => job.label).sort()).toEqual([
				"sleep 30",
				"sleep 31",
				"sleep 32",
				"sleep 33",
				"sleep 34",
			]);

			restoreTerminatedBashJobs(branch, fresh, "main");
			const proc = new ProcProtocolHandler();
			const restoredSession = { ...toolSession, asyncJobManager: fresh };
			for (const { id, label } of jobs) {
				const result = await proc.resolve(parseInternalUrl(`proc://${id}`), { session: restoredSession });
				expect(result.content).toContain(`${id} [bash] — failed — ${label}`);
				expect(result.content).toContain("its outcome is unknown");
			}
			expect(new Set(fresh.getAllJobs().map(job => job.id))).toEqual(new Set(jobs.map(job => job.id)));
		} finally {
			live.cancelAll();
			await Promise.all([live.dispose(), fresh.dispose(), journal.close(), disposeVmContextsByOwner(cwd)]);
			releaseShellSessions(cwd);
			releaseShellSessions(`eval:${cwd}`);
			await dir.remove();
		}
	});

	it("replays a cut-off tool batch before delivering orphaned bash jobs' batched async-result with bounded labels", async () => {
		const executed: string[] = [];
		const { manager, toolSession } = waitHarness();
		const batch = open(
			transcript(
				user("run two background jobs and probe"),
				assistantMessage(model, [
					{ type: "toolCall", id: "call_bash_1", name: "bash", arguments: { command: largeHeredoc } },
					{ type: "toolCall", id: "call_bash_2", name: "bash", arguments: { command: "sleep 60" } },
				]),
				backgrounded("call_bash_1", "bg_1"),
				backgrounded("call_bash_2", "bg_2"),
				call("call_probe", "probe", { value: "again" }),
				recover,
			),
			[probeTool(v => executed.push(v))],
			[reply("probe done"), reply("noted batch")],
			toolSession,
		);
		await restoreAndSettle(batch.session);
		expect(executed).toEqual(["again"]);
		const batchText = asyncResultText(batch.session);
		expect(batchText).toContain("outcome is unknown");
		expect(batchText).toContain(`── Job bg_1 (${manager.getJob("bg_1")?.label}) ──`);
		expect(batchText).toContain("── Job bg_2 (sleep 60) ──");
		expect(batchText).not.toContain("EOF_SENTINEL");
	});

	it("does not publish lost bash jobs when restoreInterruptedTurn declines without a model", async () => {
		const { manager, session } = openWait("sleep 60", []);
		session.agent.state.model = undefined as unknown as typeof model;
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(manager.getJob("bg_1")).toBeUndefined();
	});

	it("does not turn delivered Bash results into process-exit failures", async () => {
		const { manager, replayedText, session } = openWait("sleep 1", [reply("done")], m => {
			m.appendMessage(call("child", "bash", { command: "sleep 2 &" }));
			m.appendMessage(
				toolResult("child", "bash", "proc://sleep-2", {
					details: { backgroundJobs: [{ id: "sleep-2", label: "sleep 2" }] },
				}),
			);
			m.appendMessage(call("cell", "eval", { language: "js", code: 'await sh("sleep 3 &")' }));
			m.appendMessage(
				toolResult("cell", "eval", "proc://sleep-3", {
					details: { backgroundJobs: [{ id: "sleep-3", label: "sleep 3" }] },
				}),
			);
			m.appendCustomMessageEntry("async-result", "Background jobs completed", true, {
				jobs: ["bg_1", "sleep-2", "sleep-3"].map(jobId => ({ jobId, type: "bash", status: "completed" })),
			});
		});
		await restoreAndSettle(session);
		expect(replayedText()).toContain("Nothing to wait for");
		expect(manager.getAllJobs()).toEqual([]);
	});

	it("goes on with a turn exit recovery closed when the eval state snapshot follows it (#16195)", async () => {
		const executed: string[] = [];
		// Eval history makes the reopened session persist an eval state snapshot right
		// after the turn the previous process's exit cut off and resume recovery closed.
		const { session, mock } = open(
			transcript(...evalHistory, user("run the probe"), call("call_1", "probe", { value: "again" }), recover),
			[probeTool(v => executed.push(v))],
			[reply("done")],
			toolSessionWith({ getEvalSessionId: () => "restore-eval-state" }),
		);
		const tail = session.sessionManager.getBranch().at(-1);
		expect(tail?.type === "custom_message" && tail.customType).toBe("eval-state-context");
		// The idle "F5 to Retry" row sees the closed turn through the snapshot too.
		expect(session.hasAbortedToolCallTail).toBe(true);

		await restoreAndSettle(session);
		expect(executed).toEqual(["again"]);
		expect(mock.calls.length).toBe(1);
	});

	it.each([
		// Lifecycle teardown of a running revived agent: the dispose itself cuts the request off.
		{ label: "process-exit dispose", reason: postmortem.Reason.EXIT, restored: true },
		// A host ending the process (a terminal restarting its panes, a closed pty).
		{ label: "SIGTERM dispose", reason: postmortem.Reason.SIGTERM, restored: true },
		{ label: "SIGHUP dispose", reason: postmortem.Reason.SIGHUP, restored: true },
		{ label: "SIGINT dispose", reason: postmortem.Reason.SIGINT, restored: false },
		// Task executor on manager shutdown: the run aborts first, then its session is released.
		{ label: "shutdown abort, then exit dispose", reason: postmortem.Reason.EXIT, abortFirst: true, restored: true },
		{ label: "normal quit", reason: undefined, restored: false },
	])("restores a request only a shutdown cut off: $label", async ({ reason, abortFirst, restored }) => {
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const file = await runAndStop("work", [], [hanging], requested.promise, async first => {
			if (abortFirst) await first.abort({ reason: INTERRUPTED_TURN_ERROR });
			await first.dispose(reason ? { reason } : undefined);
		});
		const { session, mock } = await reopen(file, [], [reply("done")]);
		expect(await session.restoreInterruptedTurn()).toBe(restored);
		await session.waitForIdle();
		expect(mock.calls.length).toBe(restored ? 1 : 0);
	});

	it("goes on again with a restored turn a second shutdown cut off, never running its started call again", async () => {
		let runs = 0;
		const started = Promise.withResolvers<void>();
		const hang = probeTool(async (_value, signal) => {
			runs++;
			started.resolve();
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			await aborted.promise;
			throw new Error("probe aborted");
		});
		const probeCall = { content: [{ type: "toolCall" as const, name: "probe", arguments: { value: "again" } }] };
		const file = await runAndStop("run the probe", [hang], [probeCall], started.promise, first =>
			first.dispose({ reason: postmortem.Reason.EXIT }),
		);

		// The restored turn asks the model about the cut-off call's outcome, and the next shutdown cuts that request off.
		const requested = Promise.withResolvers<void>();
		const hanging = () => {
			requested.resolve();
			return { delayMs: 60_000, content: ["never streamed"] };
		};
		const { session: second } = await reopen(file, [hang], [hanging]);
		await expect(second.restoreInterruptedTurn()).resolves.toBe(true);
		await requested.promise;
		await second.dispose({ reason: postmortem.Reason.EXIT });

		const executed: string[] = [];
		const { session: third, mock } = await reopen(file, [probeTool(v => executed.push(v))], [reply("done")]);
		await restoreAndSettle(third);
		expect(runs).toBe(1);
		expect(executed).toEqual([]);
		expect(mock.calls.length).toBe(1);
	});

	// An idle compaction persisted an eval snapshot after the finished turn, then omp got SIGHUP.
	const idleCompacted = [...answered, snapshot, exit];
	const declined: Record<string, Step[]> = {
		"a turn the user interrupted": [
			user("run the probe"),
			call("call_1", "probe", { value: "x" }),
			toolResult("call_1", "probe", "Execution interrupted", { isError: true }),
			userAbort(),
		],
		"a finished turn": answered,
		"a finished turn followed by an idle compaction's eval snapshot": idleCompacted,
		// An older release's resume read that snapshot as an unfinished tail and closed it; then another restart.
		"a finished turn whose idle snapshot an older release closed": [...idleCompacted, abort(), exit],
	};

	it.each(Object.entries(declined))("leaves %s as it is", async (_label, steps) => {
		const { session, mock } = open(transcript(...steps));
		await expect(session.restoreInterruptedTurn()).resolves.toBe(false);
		expect(mock.calls.length).toBe(0);
	});

	// An extension's prompt hit a context overflow; recovery compacted, wrote an eval snapshot,
	// and a hard kill (no exit recorded) cut off the retried request.
	const overflowKilled = [...answered, extensionPrompt, snapshot];
	// An idle compaction's snapshot, then an extension's prompt a kill cut off before any answer.
	const promptAfterSnapshot = [...answered, snapshot, extensionPrompt, exit];
	const restorable: Record<string, Step[]> = {
		// A compaction mid-turn: the prompt was never answered, then the snapshot, then a shutdown cut it off.
		"shutdown abort after a mid-turn snapshot": [user("go on"), snapshot, exit, abort()],
		// A restored request a second shutdown cut off: the first abort stays on disk before the second.
		"second shutdown abort": [user("go on"), abort(), exit, abort()],
		"second shutdown abort after the reopen's snapshot": [user("go on"), abort(), snapshotEntry, exit, abort()],
		// A `/retry` after a clean quit and reopen, cut off by SIGHUP: a live abort (it has `completedAt`).
		"live /retry abort after reopen": [
			user("go on"),
			userAbort(),
			quit,
			snapshotEntry,
			exit,
			abort({ completedAt: 1 }),
		],
		"shutdown abort of an extension prompt": [...answered, extensionPrompt, exit, abort()],
		"hard-killed extension prompt after overflow compaction": overflowKilled,
		// Killed again after `--restore` closed that turn with its recovery abort.
		"the same, killed again after its recovery abort": [...overflowKilled, recover],
		// Esc, then `/retry` that overflowed; recovery's snapshot follows the old user abort.
		"hard-killed /retry after overflow": [user("go on"), userAbort({ completedAt: 1 }), snapshot],
		"hard-killed extension prompt after quit and reopen": [...answered, quit, extensionPrompt, snapshot],
		"extension prompt after an idle snapshot": promptAfterSnapshot,
		"the same, closed by exit recovery": [...promptAfterSnapshot, recover],
	};
	// Rendered and saved, never sent to the model: it cannot have started a turn.
	const displayOnly: Step = m => void m.appendCustomMessageEntry("bash-row", "ls", true, undefined, "user", 1, true);
	const notRestorable: Record<string, Step[]> = {
		"older release's abort after a snapshot entry": [...answered, snapshotEntry, exit, abort()],
		"idle snapshot followed only by a display-only custom message": [...answered, snapshot, displayOnly, exit],
	};

	it.each(Object.entries(restorable))("hasRestorableTurn: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(true);
	});

	it.each(Object.entries(notRestorable))("hasRestorableTurn rejects: %s", (_label, steps) => {
		expect(hasRestorableTurn(transcript(...steps).getBranch())).toBe(false);
	});
});

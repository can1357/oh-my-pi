import { afterEach, describe, expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { Message, ThinkingContent } from "@oh-my-pi/pi-ai";
import {
	createMockModel,
	type MockContent,
	type MockResponse,
	type MockResponseSource,
} from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { COMMITTED_HEAD_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { RewindTool, toolCommandDispatches } from "@oh-my-pi/pi-coding-agent/tools";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

const STARTED_AT = "2026-01-01T00:00:00.000Z";
const goalSchema = type({ goal: type("string") });
const rewindSchema = type({ report: type("string") });
const commandSchema = type({ command: type("string") });

/** Bash transport that dispatches `checkpoint`/`rewind` tool commands, or their `--help`. */
const bashTool: AgentTool<typeof commandSchema, unknown> = {
	name: "bash",
	label: "Bash",
	description: "Run a session tool command",
	parameters: commandSchema,
	async execute(_toolCallId, params) {
		const [tool = "", ...restParts] = params.command.trim().split(/\s+/);
		const rest = restParts.join(" ");
		if (rest === "--help") {
			return {
				content: [{ type: "text", text: `${tool} usage` }],
				details: { toolCommands: [{ tool, mode: "help", exitCode: 0 }] },
			};
		}
		const value = rest.replace(/^"|"$/g, "");
		const isRewind = tool === "rewind";
		const args = isRewind ? { report: value } : { goal: value };
		const inner = isRewind ? { report: value, rewound: true } : { goal: value, startedAt: STARTED_AT };
		return {
			content: [{ type: "text", text: `${tool} ran` }],
			details: { toolCommands: [{ tool, mode: "execute", exitCode: 0, args, inner }] },
		};
	},
};

const checkpointTool: AgentTool<typeof goalSchema, { startedAt: string }> = {
	name: "checkpoint",
	label: "Checkpoint",
	description: "Create a checkpoint",
	parameters: goalSchema,
	async execute(_toolCallId, params) {
		return { content: [{ type: "text", text: `checkpoint:${params.goal}` }], details: { startedAt: STARTED_AT } };
	},
};

const rewindTool: AgentTool<typeof rewindSchema, { report: string; rewound: boolean }> = {
	name: "rewind",
	label: "Rewind",
	description: "Rewind to the checkpoint",
	parameters: rewindSchema,
	async execute(_toolCallId, params) {
		return {
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: params.report, rewound: true },
		};
	},
};

const taskTool: AgentTool<typeof goalSchema, unknown> = {
	name: "task",
	label: "Task",
	description: "Run a subagent",
	parameters: goalSchema,
	async execute() {
		return { content: [{ type: "text", text: "<task-result>completed work</task-result>" }] };
	},
};

const directTools = [checkpointTool as AgentTool, rewindTool as AgentTool];

const call = (id: string, name: string, args: Record<string, string>, thinking?: [string, string]): MockResponse => ({
	content: [
		...(thinking
			? [{ type: "thinking", thinking: thinking[0], thinkingSignature: thinking[1] } as unknown as MockContent]
			: []),
		{ type: "toolCall", id, name, arguments: args },
	],
	stopReason: "toolUse",
});
const checkpoint = (id = "call_checkpoint", goal = "inspect") => call(id, "checkpoint", { goal });
const rewind = (report: string, id = "call_rewind") => call(id, "rewind", { report });
const DONE: MockResponse = { content: ["DONE"], stopReason: "stop" };
const cycle = (report = "findings") => [checkpoint(), rewind(report), DONE];
const bashCycle = (report: string) => [
	call("call_checkpoint_tool_command", "bash", { command: "checkpoint inspect" }),
	call("call_rewind_tool_command", "bash", { command: `rewind "${report}"` }),
	DONE,
];

const completed = (report: string) => ({ report, startedAt: STARTED_AT, rewoundAt: expect.any(String) });
const hasToolResult = (messages: AgentMessage[], toolCallId: string) =>
	messages.some(message => message.role === "toolResult" && message.toolCallId === toolCallId);

function messageText(message: Message): string {
	if (typeof message.content === "string") return message.content;
	return message.content.flatMap(block => (block.type === "text" ? [block.text] : [])).join("\n");
}

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function rewindToolFor(session: AgentSession): RewindTool {
	return new RewindTool({
		cwd: "/tmp/test",
		hasUI: true,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		settings: Settings.isolated(),
		getCheckpointState: () => session.getCheckpointState(),
		getLastCompletedRewind: () => session.getLastCompletedRewind(),
	});
}

async function createHarness(
	responses: MockResponseSource,
	tools: AgentTool[] = directTools,
	onAgentEnd?: (willContinue: boolean | undefined) => void,
) {
	const tempDir = TempDir.createSync("pi-checkpoint-rewind-branch-");
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("mock", "test-key");
	cleanups.push(() => {
		authStorage.close();
		tempDir.removeSync();
	});
	const sessionManager = SessionManager.inMemory(tempDir.path());
	let registries = 0;

	/** Session on `sessionManager`; a second call resumes the persisted branch the way a reload does. */
	async function open(sessionTools: AgentTool[], source: MockResponseSource, messages: AgentMessage[] = []) {
		const mock = createMockModel({ responses: source });
		const modelRegistry = new ModelRegistry(authStorage, path.join(tempDir.path(), `models-${registries++}.yml`));
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"todo.enabled": false,
			"todo.eager": "default",
			"todo.reminders": false,
		});
		settings.setModelRole("default", `${mock.provider}/${mock.id}`);
		let extensionRunner: ExtensionRunner | undefined;
		if (onAgentEnd && messages.length === 0) {
			const runtime = new ExtensionRuntime();
			const extension = await loadExtensionFromFactory(
				pi => pi.on("agent_end", event => onAgentEnd(event.willContinue)),
				tempDir.path(),
				new EventBus(),
				runtime,
				"capture-agent-end",
			);
			extensionRunner = new ExtensionRunner([extension], runtime, tempDir.path(), sessionManager, modelRegistry);
		}
		const session = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model: mock, systemPrompt: ["Test"], tools: sessionTools, messages },
				convertToLlm,
				streamFn: mock.stream,
			}),
			sessionManager,
			settings,
			modelRegistry,
			toolRegistry: new Map(sessionTools.map(tool => [tool.name, tool])),
			extensionRunner,
		});
		cleanups.push(() => session.dispose());
		return { session, mock };
	}

	const harness = await open(tools, responses);
	const reload = async () => (await open(tools, [], sessionManager.buildSessionContext().messages)).session;
	return { ...harness, reload };
}

describe("AgentSession checkpoint rewind branch context", () => {
	it("rebuilds active history at the checkpoint before the post-rewind assistant turn", async () => {
		const report = "findings: kept checkpoint; risks: stale signed thinking";
		const { session, mock } = await createHarness([
			call("call_checkpoint", "checkpoint", { goal: "inspect" }, ["checkpoint before exploring", "sig_checkpoint"]),
			call("call_rewind", "rewind", { report }, ["ready to rewind", "sig_rewind"]),
			{
				content: [
					{
						type: "thinking",
						thinking: "answer after rewind",
						thinkingSignature: "sig_after_rewind",
					} as unknown as MockContent,
					"DONE",
				],
				stopReason: "stop",
			},
		]);

		await session.prompt("investigate with a checkpoint");

		expect(mock.calls).toHaveLength(3);
		const finalMessages = mock.calls[2]!.context.messages;
		const reportMessage = finalMessages.find(
			message => message.role === "developer" && messageText(message).includes(report),
		);
		expect(messageText(reportMessage!)).toContain(
			"Checkpoint called and rewound. Report retained below. Need explore again → new `checkpoint`.",
		);
		expect(hasToolResult(finalMessages, "call_rewind")).toBe(false);

		const activeRoles = session.messages.map(message => message.role);
		expect(activeRoles).toEqual(["user", "assistant", "toolResult", "custom", "assistant"]);
		expect(activeRoles).toEqual(session.sessionManager.buildSessionContext().messages.map(message => message.role));
		const finalAssistant = session.messages.at(-1);
		if (finalAssistant?.role !== "assistant") throw new Error("Expected final assistant message");
		expect(finalAssistant.content.find((block): block is ThinkingContent => block.type === "thinking")).toMatchObject(
			{
				thinking: "answer after rewind",
				thinkingSignature: "sig_after_rewind",
			},
		);
	});

	const siblingTurn = (report: string): MockResponse => ({
		content: [
			{ type: "toolCall", id: "rewind", name: "rewind", arguments: { report } },
			{ type: "toolCall", id: "task", name: "task", arguments: { goal: "complete work" } },
		],
		stopReason: "toolUse",
	});

	it("retains a sibling task result after rewinding the same assistant turn", async () => {
		const { session, mock } = await createHarness(
			[checkpoint("checkpoint"), siblingTurn("investigation complete"), DONE],
			[...directTools, taskTool as AgentTool],
		);

		await session.prompt("investigate with a subagent");

		const nextTurn = mock.calls[2]!.context.messages;
		expect(
			nextTurn.some(
				message =>
					message.role === "toolResult" &&
					message.toolCallId === "task" &&
					messageText(message).includes("<task-result>completed work</task-result>"),
			),
		).toBe(true);
		expect(
			nextTurn.some(
				message =>
					message.role === "assistant" &&
					message.content.some(block => block.type === "toolCall" && block.id === "task"),
			),
		).toBe(true);
		expect(hasToolResult(nextTurn, "rewind")).toBe(false);
		expect(hasToolResult(session.sessionManager.buildSessionContext().messages, "task")).toBe(true);
	});

	it("records the live head on the rewind branch before the next request", async () => {
		const { session } = await createHarness(
			[checkpoint("checkpoint"), siblingTurn("investigation complete"), DONE],
			[checkpointTool as AgentTool, rewindTool as AgentTool, taskTool as AgentTool],
		);
		const recordedHeadBefore = (entryId: string): unknown => {
			for (let entry = session.sessionManager.getEntry(entryId); entry;) {
				if (entry.type === "custom" && entry.customType === COMMITTED_HEAD_CUSTOM_TYPE) return entry.id;
				entry = entry.parentId ? session.sessionManager.getEntry(entry.parentId) : undefined;
			}
			return undefined;
		};

		await session.prompt("investigate with a subagent");

		const replies = session.sessionManager
			.getEntries()
			.flatMap(entry =>
				entry.type === "message" && entry.message.role === "assistant"
					? [{ id: entry.id, message: entry.message }]
					: [],
			);
		const callsTool = (id: string) => (reply: (typeof replies)[number]) =>
			reply.message.content.some(block => block.type === "toolCall" && block.id === id);
		const rewindReply = replies.find(callsTool("rewind"))!;
		const reparentedReply = replies.find(reply => reply !== rewindReply && callsTool("task")(reply))!;
		// The reply after the rewind is preceded by a head entry written on the rewind branch.
		const finalReply = replies.at(-1)!;
		expect(finalReply).not.toBe(reparentedReply);
		const head = recordedHeadBefore(finalReply.id);
		expect(head).toBeDefined();
		expect(head).not.toBe(recordedHeadBefore(rewindReply.id));
	});

	it("activates the checkpoint with a transient reminder that the rewind branch-cuts away", async () => {
		const report = "findings: transient reminder";
		const proceed = Promise.withResolvers<void>();
		const [first, ...rest] = cycle(report);
		const { session, mock } = await createHarness(
			(async function* () {
				yield first;
				await proceed.promise;
				yield* rest;
			})() as MockResponseSource,
		);
		const isReminder = (message: AgentMessage) =>
			message.role === "custom" && message.customType === "checkpoint-active-reminder";

		const promptPromise = session.prompt("investigate with a checkpoint");
		// Paused between the checkpoint and rewind calls: the transient notice is on the active path.
		while (!session.messages.some(isReminder) || mock.calls.length < 2) await Bun.sleep(10);
		expect(session.getCheckpointState()).toBeDefined();
		const reminder = session.messages.find(isReminder);
		expect(reminder?.role === "custom" ? reminder.content : undefined).toContain("MUST `rewind` before yielding");
		expect(
			mock.calls[1]!.context.messages.some(message =>
				messageText(message).includes("Exploration checkpoint active."),
			),
		).toBe(true);
		// The real RewindTool accepts the request against the active state.
		await expect(rewindToolFor(session).execute("probe", { report: "probe" })).resolves.toBeTruthy();
		proceed.resolve();
		await promptPromise;

		expect(session.messages.some(isReminder)).toBe(false);
		expect(session.getCheckpointState()).toBeUndefined();
		expect(session.getLastCompletedRewind()).toEqual(completed(report));
		// No negation guard anywhere in the model-visible context; exactly one forward-looking report.
		const finalMessages = mock.calls.at(-1)!.context.messages;
		for (const message of finalMessages) {
			expect(messageText(message)).not.toContain("NEVER call");
			expect(messageText(message)).not.toContain("Do not call `rewind` again");
		}
		const reportMessages = finalMessages.filter(
			message => message.role === "developer" && messageText(message).includes("Checkpoint called and rewound."),
		);
		expect(reportMessages).toHaveLength(1);
		expect(messageText(reportMessages[0]!)).toContain(report);
	});

	it("carries each rewind report into model context exactly once across checkpoint cycles", async () => {
		const [reportA, reportB] = ["findings from checkpoint cycle A", "findings from checkpoint cycle B"];
		const { session, mock } = await createHarness([
			checkpoint("call_checkpoint_a"),
			rewind(reportA, "call_rewind_a"),
			checkpoint("call_checkpoint_b"),
			rewind(reportB, "call_rewind_b"),
			DONE,
		]);

		await session.prompt("investigate with two checkpoints");

		const liveText = mock.calls.at(-1)!.context.messages.map(messageText).join("\n");
		// Resume rebuilds the same context from the persisted session.
		const resumedText = convertToLlm(session.sessionManager.buildSessionContext().messages)
			.map(messageText)
			.join("\n");
		for (const text of [liveText, resumedText]) {
			expect(text.split(reportA)).toHaveLength(2);
			expect(text.split(reportB)).toHaveLength(2);
		}
		// The transcript still shows each rewind as a branch summary.
		const summaries = session.sessionManager
			.buildSessionContext({ transcript: true })
			.messages.flatMap(message => (message.role === "branchSummary" ? [message.summary] : []));
		expect(summaries).toEqual([reportA, reportB]);
	});

	it("ignores a completed cycle's rewind result after rebuilding context", async () => {
		const staleReport = "findings from the previous checkpoint";
		const { session, mock } = await createHarness(cycle(staleReport));
		await session.prompt("investigate the first checkpoint");
		session.sessionManager.appendMessage({
			role: "toolResult",
			toolCallId: "call_rewind_a_late",
			toolName: "rewind",
			content: [{ type: "text", text: "rewind requested" }],
			details: { report: staleReport, rewound: true },
			isError: false,
			timestamp: Date.now(),
		});
		session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
		for (const response of [checkpoint("call_checkpoint_b"), rewind("current findings", "call_rewind_b"), DONE])
			mock.push(response);

		await session.prompt("investigate the second checkpoint");

		expect(session.getLastCompletedRewind()?.report).toBe("current findings");
	});

	it("keeps the live model preset recorded when a rewind cuts the branch that set it", async () => {
		const target: { session?: AgentSession } = {};
		const presetTool: AgentTool<typeof goalSchema, unknown> = {
			name: "preset",
			label: "Preset",
			description: "Edit a role of the session's model preset",
			parameters: goalSchema,
			async execute(_toolCallId, params) {
				target.session?.setModelPreset({ preset: "deep", roles: { smol: params.goal } });
				return { content: [{ type: "text", text: "edited" }] };
			},
		};
		const { session } = await createHarness(
			[checkpoint(), call("call_preset", "preset", { goal: "mock/smol" }), rewind("findings"), DONE],
			[...directTools, presetTool as AgentTool],
		);
		target.session = session;

		await session.prompt("explore");

		expect(session.sessionManager.getModelPreset()).toEqual({ preset: "deep", roles: { smol: "mock/smol" } });
	});

	it("does not start checkpoint tracking for tool command help output", async () => {
		const { session } = await createHarness(
			[call("call_checkpoint_help", "bash", { command: "checkpoint --help" }), DONE],
			[bashTool as AgentTool],
		);

		await session.prompt("show checkpoint help");

		expect(session.getCheckpointState()).toBeUndefined();
	});

	it("tracks checkpoint and rewind through bash tool commands", async () => {
		const report = "findings: bash transport";
		const { session, mock } = await createHarness(bashCycle(report), [bashTool as AgentTool]);

		await session.prompt("investigate with a checkpoint");

		expect(hasToolResult(mock.calls.at(-1)!.context.messages, "call_rewind_tool_command")).toBe(false);
		expect(hasToolResult(session.messages, "call_rewind_tool_command")).toBe(false);
		expect(session.messages).toEqual(session.sessionManager.buildSessionContext().messages);
		expect(session.getLastCompletedRewind()).toEqual(completed(report));
	});

	it("rehydrates completed rewind state from the retained report on resume", async () => {
		const report = "findings: retained after resume";
		const { session, reload } = await createHarness(cycle(report));
		await session.prompt("investigate with a checkpoint");

		const reloaded = await reload();

		expect(reloaded.getLastCompletedRewind()).toEqual(completed(report));
		await expect(rewindToolFor(reloaded).execute("repeat_rewind", { report: "retry" })).rejects.toThrow(
			"Checkpoint already completed; continue from the retained rewind report instead of calling rewind again.",
		);
	});

	it.each(["pending", "completed"])("does not revive a %s checkpoint from before /clear on resume", async state => {
		const { session, reload } = await createHarness(cycle());
		await session.prompt("investigate with a checkpoint");
		if (state === "pending") {
			const checkpointEntry = session.sessionManager
				.getBranch()
				.find(
					entry =>
						entry.type === "message" &&
						entry.message.role === "toolResult" &&
						entry.message.toolName === "checkpoint",
				);
			session.sessionManager.branch(checkpointEntry!.id);
		}
		await session.resetSessionContext();

		const resumed = await reload();
		await expect(rewindToolFor(resumed).execute("after_clear", { report: "new findings" })).rejects.toThrow(
			"No active checkpoint. Create a checkpoint before calling rewind.",
		);
	});

	it.each([
		["starting a new session", (session: AgentSession) => session.newSession()],
		[
			"branching before the checkpoint",
			(session: AgentSession) => {
				const userEntry = session.sessionManager
					.getEntries()
					.find(entry => entry.type === "message" && entry.message.role === "user");
				return session.branch(userEntry!.id);
			},
		],
	])("clears completed rewind state when %s", async (_case, leave) => {
		const { session } = await createHarness(cycle());
		await session.prompt("investigate with a checkpoint");
		expect(session.getLastCompletedRewind()).toBeDefined();

		await leave(session);

		expect(session.getLastCompletedRewind()).toBeUndefined();
		await expect(rewindToolFor(session).execute("repeat_rewind", { report: "retry" })).rejects.toThrow(
			"No active checkpoint. Create a checkpoint before calling rewind.",
		);
	});

	it.each([
		["a direct checkpoint call", cycle(), directTools],
		["a bash tool command", bashCycle("findings"), [bashTool as AgentTool]],
	])("rehydrates an active checkpoint from %s after branching to it and resuming", async (_case, responses, tools) => {
		const { session, reload } = await createHarness(responses, tools);
		await session.prompt("investigate with a checkpoint");
		expect(session.getLastCompletedRewind()).toBeDefined();
		// Simulate a run aborted between checkpoint and rewind: the checkpoint result becomes the leaf.
		const checkpointEntry = session.sessionManager
			.getBranch()
			.find(
				entry =>
					entry.type === "message" &&
					entry.message.role === "toolResult" &&
					(entry.message.toolName === "checkpoint" ||
						toolCommandDispatches(entry.message.toolName, entry.message).some(
							dispatch => dispatch.tool === "checkpoint",
						)),
			);
		session.sessionManager.branch(checkpointEntry!.id);

		const reloaded = await reload();

		expect(reloaded.getCheckpointState()).toMatchObject({
			checkpointEntryId: checkpointEntry!.id,
			startedAt: STARTED_AT,
		});
		expect(reloaded.getLastCompletedRewind()).toBeUndefined();
		await expect(
			rewindToolFor(reloaded).execute("call_rewind_after_resume", { report: "post-resume findings" }),
		).resolves.toMatchObject({
			details: { report: "post-resume findings", rewound: true },
		});
	});

	it("marks extension agent_end willContinue when enforceRewindBeforeYield continues", async () => {
		const agentEnds: (boolean | undefined)[] = [];
		const { session, mock } = await createHarness(
			[
				checkpoint(),
				// Text-only stop while checkpoint is open → #enforceRewindBeforeYield.
				{ content: ["done without rewind"], stopReason: "stop" },
				rewind("findings: enforced rewind before yield"),
				{ content: ["terminal after rewind"], stopReason: "stop" },
			],
			directTools,
			willContinue => agentEnds.push(willContinue),
		);

		await session.prompt("investigate with a checkpoint then yield early");
		await session.waitForIdle();

		// Exactly one intermediate enforceRewindBeforeYield settle continues; the terminal settle does not.
		expect(agentEnds.filter(willContinue => willContinue === true)).toHaveLength(1);
		expect(agentEnds.indexOf(true)).toBeLessThan(agentEnds.length - 1);
		expect(agentEnds.at(-1)).toBeFalsy();
		expect(mock.calls.length).toBeGreaterThanOrEqual(3);
		expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
	});
});

describe("AgentSession prompt digest records", () => {
	it("records each prompt once and finds the newest record without re-reading the branch", async () => {
		const retuneSchema = type({ goal: type("string") });
		const retuneTool: AgentTool<typeof retuneSchema, unknown> = {
			name: "retune",
			label: "Retune",
			description: "Change the system prompt",
			parameters: retuneSchema,
			async execute() {
				// The rest of the turn runs under a different prompt.
				session.agent.setSystemPrompt(["Changed"]);
				return { content: [{ type: "text", text: "retuned" }] };
			},
		};
		const { session } = await createHarness(
			[
				{ content: ["one"], stopReason: "stop" },
				{ content: ["two"], stopReason: "stop" },
				{
					content: [{ type: "toolCall", id: "retune", name: "retune", arguments: { goal: "retune" } }],
					stopReason: "toolUse",
				},
				{ content: ["three"], stopReason: "stop" },
			],
			[retuneTool as AgentTool],
		);
		const branchSearch = spyOn(session.sessionManager, "getLatestBranchMatching");
		try {
			await session.prompt("first");
			await session.prompt("second");
			await session.prompt("third");

			expect(branchSearch).toHaveBeenCalledTimes(1);
		} finally {
			branchSearch.mockRestore();
		}
		const digests = session.sessionManager
			.getBranch()
			.flatMap(entry =>
				entry.type === "custom" && entry.customType === "system-prompt-digest" ? [entry.data] : [],
			);
		expect(digests).toHaveLength(2);
		expect(new Set(digests).size).toBe(2);
	});
});

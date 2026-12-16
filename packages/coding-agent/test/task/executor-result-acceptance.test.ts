/**
 * Acceptance-boundary contract (#11079): a subagent whose terminal `yield` was
 * accepted must leave `running` and carry its run lifecycle milestones without
 * any parent message or extra poll — on the initial run, on a follow-up turn,
 * and on an autonomous IRC wake turn.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { setImmediate } from "node:timers/promises";
import { AgentBusyError, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage, ToolCall } from "@oh-my-pi/pi-ai";
import { type CursorExecResolvedCarrier, kCursorExecResolved } from "@oh-my-pi/pi-ai/utils/block-symbols";
import { AsyncJobManager, type AsyncJobManagerOptions } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { type AgentRef, AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import { IrcBridge, type IrcBridgeHost } from "@oh-my-pi/pi-coding-agent/session/irc-bridge";
import {
	attachIrcWakeTurnMonitor,
	type IrcWakeTurnMonitorOptions,
	runSubagentFollowUpTurn,
	runSubagentRunRequest,
	runSubprocess,
	subagentRunRequest,
} from "@oh-my-pi/pi-coding-agent/task/executor";
import {
	SessionObserverRegistry,
	type SubagentLifecyclePayload,
	TASK_SUBAGENT_LIFECYCLE_CHANNEL,
} from "@oh-my-pi/pi-coding-agent/task/session-observer-registry";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { WaitTool } from "@oh-my-pi/pi-coding-agent/tools/wait";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { executorOptions, fakeSession, mockCreateAgentSession, taskAgent } from "../helpers/ucodingagen9";

const AGENT_ID = "accepted-result";
const ACCEPTED = '{"report":"accepted verdict"}';
/** The output schema a structured (yield-returning) agent such as a workpool worker carries; ACCEPTED satisfies it. */
const REPORT_SCHEMA = { type: "object", properties: { report: { type: "string" } }, required: ["report"] };

type WakeObserver = (records: AgentMessage[]) => ((error?: unknown) => void | Promise<void>) | undefined;

interface SessionHarness {
	session: AgentSession;
	/** Resolves when the executor has dispatched the session's prompt. */
	promptEntered: Promise<void>;
	emitTerminalYield(data: unknown): void;
	emitAssistantText(text: string): void;
	emitAssistantContent(content: AssistantMessage["content"], stopReason?: AssistantMessage["stopReason"]): void;
	/** End the agent loop with every assistant message emitted so far. */
	emitAgentEnd(): void;
	emitToolResult(toolName: string, text: string): void;
	emitReadResult(): void;
	/** The session restarting an ended run with a todo reminder. */
	emitTodoReminder(): void;
	/** The session starting a loop on a new prompt; a synthetic prompt is a developer message. */
	emitPrompt(text: string, role?: "user" | "developer"): void;
	/** Developer context the agent loop injects mid-turn, such as a tool-call correction. */
	emitLoopContext(text: string): void;
	wakeObserver(): WakeObserver | undefined;
}

/**
 * Minimal session that satisfies the executor's run surface. `prompt` submits a
 * terminal `yield`, and `subscribeRunState` never fires — the run-state mirror
 * omits `idle`, which is exactly the leak the acceptance boundary must cover.
 */
function createHarness(options?: { hangPrompt?: boolean; asyncJobManager?: AsyncJobManager }): SessionHarness {
	const messages: AssistantMessage[] = [];
	const promptEntered = Promise.withResolvers<void>();
	let seq = 0;
	let wakeObserver: WakeObserver | undefined;
	const emitToolResult = (toolName: string, text: string, details?: unknown) =>
		fake.emit({
			type: "tool_execution_end",
			toolCallId: `${toolName}-${++seq}`,
			toolName,
			result: { content: [{ type: "text", text }], details },
		});
	const emitAssistantContent = (
		content: AssistantMessage["content"],
		stopReason: AssistantMessage["stopReason"] = "stop",
	) => {
		const message = { role: "assistant", content, stopReason, timestamp: Date.now() } as AssistantMessage;
		messages.push(message);
		fake.say(message);
	};
	const harness: SessionHarness = {
		session: undefined as unknown as AgentSession,
		promptEntered: promptEntered.promise,
		emitTerminalYield: data => emitToolResult("yield", "Result submitted.", { status: "success", data }),
		emitAssistantText: text => emitAssistantContent([{ type: "text", text }]),
		emitAssistantContent,
		emitAgentEnd: () => fake.emit({ type: "agent_end", messages: [...messages] }),
		emitToolResult,
		emitReadResult: () => {
			emitAssistantContent(
				[
					{ type: "text", text: "Checking." },
					{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
				],
				"toolUse",
			);
			fake.emit({
				type: "message_end",
				message: {
					role: "toolResult",
					toolCallId: "read-1",
					toolName: "read",
					content: [{ type: "text", text: "file contents" }],
					isError: false,
					timestamp: Date.now(),
				},
			});
		},
		emitTodoReminder: () => {
			fake.emit({ type: "todo_reminder", todos: [], attempt: 1, maxAttempts: 3 });
			fake.emit({ type: "agent_start" });
		},
		emitPrompt: (text, role = "user") => {
			fake.emit({ type: "agent_start" });
			fake.emit({
				type: "message_end",
				message: { role, content: [{ type: "text", text }], timestamp: Date.now() },
			});
		},
		emitLoopContext: text =>
			fake.emit({
				type: "message_end",
				message: { role: "developer", content: [{ type: "text", text }], timestamp: Date.now() },
			}),
		wakeObserver: () => wakeObserver,
	};
	const fake = fakeSession({
		onPrompt: async handle => {
			promptEntered.resolve();
			if (options?.hangPrompt) await new Promise(() => {});
			harness.emitAssistantText("submitting");
			harness.emitTerminalYield({ report: handle.prompts.at(-1)?.text });
		},
		extra: {
			state: { messages },
			setWorkPoolYieldItems: () => {},
			getAsyncJobSnapshot: () => ({ running: [], recent: [] }),
			setIrcWakeTurnObserver: (observer: WakeObserver | undefined) => {
				wakeObserver = observer;
			},
			trackIrcReply: () => {},
			hasIrcInterrupts: () => false,
			asyncJobManager: options?.asyncJobManager,
		},
	});
	harness.session = fake.session;
	return harness;
}

const registerRunning = (session: AgentSession) =>
	AgentRegistry.global().register({ id: AGENT_ID, displayName: AGENT_ID, kind: "sub", session, status: "running" });

/** Register the harness as an idle child of "Parent" with a wake monitor and return its wake observer. */
function idleChild(
	harness: SessionHarness,
	artifactsDir?: string,
	monitor: Partial<IrcWakeTurnMonitorOptions> = {},
): WakeObserver {
	AgentRegistry.global().register({
		id: AGENT_ID,
		displayName: AGENT_ID,
		kind: "sub",
		parentId: "Parent",
		session: harness.session,
		status: "idle",
	});
	if (artifactsDir) harness.session.sessionManager.getArtifactsDir = () => artifactsDir;
	attachIrcWakeTurnMonitor(harness.session, { ...monitor, id: AGENT_ID, agent: taskAgent, artifactsDir });
	const observer = harness.wakeObserver();
	if (!observer) throw new Error("wake-turn observer was not registered");
	return observer;
}

/** Observes the child's lifecycle frames on `eventBus` as the tray card and the fleet receipt do. */
function statusObserver(eventBus: EventBus) {
	const observers = new SessionObserverRegistry();
	observers.subscribeToEventBus(eventBus, eventBus);
	return {
		status: () => observers.getSession(AGENT_ID)?.status,
		[Symbol.dispose]: () => observers.dispose(),
	};
}

function ircRecord(from: string, body: string, id = `msg-${from}`): AgentMessage {
	return {
		role: "custom",
		customType: "irc:incoming",
		content: body,
		display: false,
		details: { id, from, message: body },
		attribution: "agent",
		timestamp: Date.now(),
	} as unknown as AgentMessage;
}

const parentToolSession = (manager: AsyncJobManager) =>
	({
		cwd: "/tmp",
		settings: Settings.isolated({ "launch.enabled": false }),
		agentRegistry: AgentRegistry.global(),
		asyncJobManager: manager,
		getAgentId: () => "Parent",
	}) as unknown as ToolSession;

async function writeAccepted(dir: string, md = ACCEPTED, json: string | undefined = ACCEPTED) {
	await Bun.write(path.join(dir, `${AGENT_ID}.md`), md);
	if (json !== undefined) await Bun.write(path.join(dir, `${AGENT_ID}.json`), json);
}

async function expectAcceptedKept(dir: string) {
	expect(await Bun.file(path.join(dir, `${AGENT_ID}.md`)).text()).toBe(ACCEPTED);
	expect(await Bun.file(path.join(dir, `${AGENT_ID}.json`)).text()).toBe(ACCEPTED);
}

function expectTerminalized() {
	const settled = AgentRegistry.global().get(AGENT_ID);
	expect(settled?.status).not.toBe("running");
	expect(settled?.lifecycle?.responseAt).toBeNumber();
	expect(settled?.lifecycle?.acceptedAt).toBeNumber();
	expect(settled?.lifecycle?.terminalAt).toBeNumber();
	return settled;
}

describe("runSubprocess result acceptance", () => {
	let tempDir: TempDir;
	let artifactsDir: string;
	const managers: AsyncJobManager[] = [];
	const manager = (options: AsyncJobManagerOptions = {}) => {
		const created = new AsyncJobManager(options);
		managers.push(created);
		return created;
	};
	const resetGlobals = () => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
	};

	beforeEach(() => {
		resetGlobals();
		tempDir = TempDir.createSync("omp-agent-result-");
		artifactsDir = tempDir.path();
	});

	afterEach(async () => {
		for (const created of managers.splice(0)) await created.dispose({ timeoutMs: 1000 });
		vi.restoreAllMocks();
		InternalUrlRouter.resetForTests();
		resetRegisteredArtifactDirsForTests();
		AsyncJobManager.resetForTests();
		resetGlobals();
		tempDir.removeSync();
	});

	const runOnce = (signal?: AbortSignal) =>
		runSubprocess({ cwd: "/tmp", agent: taskAgent, task: "do the work", index: 0, id: AGENT_ID, signal });

	it.each(["written", "unwritable", "copied markdown", "parent closed", "second continuation"])(
		"reports a reachable result pair as the parent continues: %s",
		async outcome => {
			const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
			const next = path.join(artifactsDir, "next");
			const markdown = `${AGENT_ID}.md`;
			const sidecar = `${AGENT_ID}.json`;
			const harness = createHarness();
			mockCreateAgentSession(() => {
				registerRunning(harness.session);
				return harness.session;
			});
			const data = { report: "new verdict" };
			vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
				harness.emitTerminalYield(data);
				return true;
			});
			const persist = artifacts.writeArtifact;
			vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
				if (outcome === "second continuation" && file === path.join(next, "again", markdown))
					throw new Error("Last directory unavailable");
				if (file === path.join(next, markdown) && outcome !== "written" && outcome !== "second continuation") {
					if (outcome === "parent closed")
						parent.adoptContinuation(path.join(next, "local"), null, Promise.resolve());
					throw new Error("Continuation cannot write markdown");
				}
				const bytes = await persist(file, content);
				if (outcome === "copied markdown" && file === path.join(artifactsDir, markdown)) {
					await writeAccepted(next, content, JSON.stringify({ report: "previous verdict" }));
				}
				if (file === path.join(artifactsDir, sidecar)) {
					parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
				}
				if (outcome === "second continuation" && file === path.join(next, sidecar)) {
					parent.adoptContinuation(path.join(next, "again", "local"), path.join(next, "again"), Promise.resolve());
				}
				return bytes;
			});
			const result = await runSubprocess(
				executorOptions({ id: AGENT_ID, artifactsDir, parentArtifactManager: parent, outputSchema: REPORT_SCHEMA }),
			);
			const published = outcome === "written" || outcome === "copied markdown" ? next : artifactsDir;
			const output = path.join(published, markdown);
			expect(result.outputPath).toBe(output);
			expect(result.outputMeta?.charCount).toBe(result.output.length);
			expect(AgentRegistry.global().get(AGENT_ID)?.history?.outputPath).toBe(output);
			expect(await Bun.file(output).json()).toEqual(data);
			expect(await Bun.file(path.join(published, sidecar)).json()).toEqual(data);
		},
	);

	it("launch-captured result-dir: publishes a worker-created run in the continuation dir when the parent continues before delivery", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		const next = path.join(artifactsDir, "next");
		const harness = createHarness();
		mockCreateAgentSession(() => {
			registerRunning(harness.session);
			return harness.session;
		});
		const data = { report: "new verdict" };
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitTerminalYield(data);
			return true;
		});

		const request = subagentRunRequest(
			executorOptions({ id: AGENT_ID, artifactsDir, parentArtifactManager: parent, outputSchema: REPORT_SCHEMA }),
		);
		parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
		const result = await runSubagentRunRequest(request);

		expect(result.outputPath).toBe(path.join(next, `${AGENT_ID}.md`));
		expect(await Bun.file(path.join(next, `${AGENT_ID}.md`)).json()).toEqual(data);
		expect(await Bun.file(path.join(next, `${AGENT_ID}.json`)).json()).toEqual(data);
		expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.md`)).exists()).toBe(false);
		expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.json`)).exists()).toBe(false);
	});

	it("launch-captured result-dir: keeps a pinned separate dir independent when the parent continues onto it before delivery and away again during the run", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		const pinned = path.join(artifactsDir, "pinned");
		const next = path.join(artifactsDir, "next");
		const harness = createHarness();
		mockCreateAgentSession(() => {
			registerRunning(harness.session);
			return harness.session;
		});
		const data = { report: "new verdict" };
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitTerminalYield(data);
			parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
			return true;
		});

		const request = subagentRunRequest(
			executorOptions({
				id: AGENT_ID,
				artifactsDir: pinned,
				parentArtifactManager: parent,
				outputSchema: REPORT_SCHEMA,
			}),
		);
		parent.adoptContinuation(path.join(pinned, "local"), pinned, Promise.resolve());
		const result = await runSubagentRunRequest(request);

		expect(result.outputPath).toBe(path.join(pinned, `${AGENT_ID}.md`));
		expect(await Bun.file(path.join(pinned, `${AGENT_ID}.md`)).json()).toEqual(data);
		expect(await Bun.file(path.join(pinned, `${AGENT_ID}.json`)).json()).toEqual(data);
		expect(await Bun.file(path.join(next, `${AGENT_ID}.md`)).exists()).toBe(false);
		expect(await Bun.file(path.join(next, `${AGENT_ID}.json`)).exists()).toBe(false);
	});

	it("keeps a completed result when the remote parent sessionDir getter throws during finalization", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		let closed = false;
		Object.defineProperty(parent, "sessionDir", {
			get() {
				if (closed) throw new Error("remote parent closed");
				return artifactsDir;
			},
		});
		const harness = createHarness();
		mockCreateAgentSession(() => {
			registerRunning(harness.session);
			return harness.session;
		});
		const data = { report: "accepted verdict" };
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitTerminalYield(data);
			closed = true;
			return true;
		});
		const setHistory = vi.spyOn(AgentRegistry.global(), "setHistory");

		const result = await runSubprocess(
			executorOptions({ id: AGENT_ID, artifactsDir, parentArtifactManager: parent, outputSchema: REPORT_SCHEMA }),
		);

		expect(result.exitCode).toBe(0);
		expect(result.structuredOutput).toMatchObject({ status: "valid", data });
		expect(result.output).toContain("accepted verdict");
		expect(result.outputPath).toBeUndefined();
		expect(setHistory).toHaveBeenCalledWith(AGENT_ID, { outputPath: undefined });
		expectTerminalized();
		expect(AgentRegistry.global().staleAcceptedRuns()).toEqual([]);
	});

	it("reports the published pair when the remote parent sessionDir disappears after the sidecar write", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		let closed = false;
		Object.defineProperty(parent, "sessionDir", {
			get() {
				if (closed) throw new Error("remote parent closed");
				return artifactsDir;
			},
		});
		const harness = createHarness();
		mockCreateAgentSession(() => {
			registerRunning(harness.session);
			return harness.session;
		});
		const data = { report: "accepted verdict" };
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitTerminalYield(data);
			return true;
		});
		const persist = artifacts.writeArtifact;
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
			const bytes = await persist(file, content);
			if (file === path.join(artifactsDir, `${AGENT_ID}.json`)) closed = true;
			return bytes;
		});

		const result = await runSubprocess(
			executorOptions({ id: AGENT_ID, artifactsDir, parentArtifactManager: parent, outputSchema: REPORT_SCHEMA }),
		);

		const expectedOutput = JSON.stringify(data, null, 2);
		expect(closed).toBe(true);
		expect(result.exitCode).toBe(0);
		expect(result.output).toBe(expectedOutput);
		expect(result.outputPath).toBe(path.join(artifactsDir, `${AGENT_ID}.md`));
		expect(result.outputMeta).toEqual({
			lineCount: expectedOutput.split("\n").length,
			charCount: expectedOutput.length,
		});
		expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.md`)).json()).toEqual(data);
		expect(await Bun.file(path.join(artifactsDir, `${AGENT_ID}.json`)).json()).toEqual(data);
	});

	it("finishes the old result pair when a parent continuation starts during the markdown write", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		const next = path.join(artifactsDir, "next");
		const harness = createHarness();
		harness.session.sessionManager.getArtifactManager = () => parent;
		const observer = idleChild(harness, artifactsDir, { outputSchema: REPORT_SCHEMA });
		await writeAccepted(artifactsDir);
		const persist = artifacts.writeArtifact;
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
			const bytes = await persist(file, content);
			if (file === path.join(artifactsDir, `${AGENT_ID}.md`)) {
				parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
			}
			return bytes;
		});

		const finish = observer([ircRecord("Parent", "review again")]);
		const data = { report: "revised verdict" };
		harness.emitTerminalYield(data);
		await finish?.();

		for (const dir of [artifactsDir, next]) {
			expect(await Bun.file(path.join(dir, `${AGENT_ID}.md`)).json()).toEqual(data);
			expect(await Bun.file(path.join(dir, `${AGENT_ID}.json`)).json()).toEqual(data);
		}
	});

	it("replaces a kept-alive child's markdown and sidecar on a wake after a parent continuation", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		const next = path.join(artifactsDir, "next");
		const harness = createHarness();
		harness.session.sessionManager.getArtifactManager = () => parent;
		const observer = idleChild(harness, artifactsDir, { outputSchema: REPORT_SCHEMA });
		await writeAccepted(artifactsDir);
		await writeAccepted(next);
		parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());

		const finish = observer([ircRecord("Parent", "review again")]);
		harness.emitTerminalYield({ report: "revised verdict" });
		await finish?.();

		expect(await Bun.file(path.join(next, `${AGENT_ID}.md`)).json()).toEqual({ report: "revised verdict" });
		expect(await Bun.file(path.join(next, `${AGENT_ID}.json`)).json()).toEqual({ report: "revised verdict" });
		await expectAcceptedKept(artifactsDir);
	});

	it("follows a second parent continuation while the next turn starts", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		const first = path.join(artifactsDir, "first");
		const second = path.join(artifactsDir, "second");
		const harness = createHarness();
		harness.session.sessionManager.getArtifactManager = () => parent;
		idleChild(harness, artifactsDir);
		await writeAccepted(first);
		await writeAccepted(second);
		parent.adoptContinuation(path.join(first, "local"), first, Promise.resolve());
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitAssistantText("revised verdict");
			return true;
		});
		const pending = runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: taskAgent,
			message: "revise",
			artifactsDir: first,
		});
		parent.adoptContinuation(path.join(second, "local"), second, Promise.resolve());
		const result = await pending;
		expect(result.outputPath).toBe(path.join(second, `${AGENT_ID}.md`));
		expect(await Bun.file(path.join(second, `${AGENT_ID}.md`)).text()).toBe("revised verdict");
		expect(await Bun.file(path.join(second, `${AGENT_ID}.json`)).exists()).toBe(false);
		await expectAcceptedKept(first);
	});

	it("clears the copied sidecar when a message follow-up publishes after a parent continuation", async () => {
		const parent = new artifacts.ArtifactManager(path.join(artifactsDir, "local"), artifactsDir);
		const next = path.join(artifactsDir, "next");
		const harness = createHarness();
		harness.session.sessionManager.getArtifactManager = () => parent;
		idleChild(harness, artifactsDir);
		await writeAccepted(artifactsDir);
		await writeAccepted(next);
		parent.adoptContinuation(path.join(next, "local"), next, Promise.resolve());
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitAssistantText("revised verdict");
			return true;
		});

		const result = await runSubagentFollowUpTurn({ id: AGENT_ID, agent: taskAgent, message: "revise", artifactsDir });

		expect(result.outputPath).toBe(path.join(next, `${AGENT_ID}.md`));
		expect(await Bun.file(path.join(next, `${AGENT_ID}.md`)).text()).toBe("revised verdict");
		expect(await Bun.file(path.join(next, `${AGENT_ID}.json`)).exists()).toBe(false);
		await expectAcceptedKept(artifactsDir);
	});

	it("terminalizes the ref and stamps the run lifecycle when the yield is accepted", async () => {
		const harness = createHarness();
		let ref: AgentRef | undefined;
		mockCreateAgentSession(() => {
			// Session creation registers the spawned agent.
			ref = registerRunning(harness.session);
			return harness.session;
		});

		expect((await runOnce()).exitCode).toBe(0);
		const settled = expectTerminalized();
		expect(AgentRegistry.global().staleAcceptedRuns()).toEqual([]);
		// Launch milestone is the registration timestamp the acceptance must not move.
		expect(settled?.createdAt).toBe(ref!.createdAt);
	});

	it.each(["no assistant message", "a reasoning-only stop"])(
		"fails a first run that ends after a tool result with %s",
		async ending => {
			const harness = createHarness();
			vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
				harness.emitReadResult();
				if (ending === "a reasoning-only stop") {
					harness.emitAssistantContent([{ type: "thinking", thinking: "I read the file." }]);
				}
				harness.emitAgentEnd();
				return true;
			});
			mockCreateAgentSession(() => {
				registerRunning(harness.session);
				return harness.session;
			});

			expect(await runOnce()).toMatchObject({
				exitCode: 1,
				error: expect.stringContaining("ended after a tool result without answering"),
			});
		},
	);

	it("settles the owning task job when Agent Hub tombstones a running subagent", async () => {
		const harness = createHarness({ hangPrompt: true });
		let ref: AgentRef | undefined;
		mockCreateAgentSession(() => {
			// Session creation registers the spawned agent.
			ref = registerRunning(harness.session);
			return harness.session;
		});
		const delivered = Promise.withResolvers<{ id: string; text: string }>();
		const jobs = manager({ onJobComplete: (id, text) => delivered.resolve({ id, text }) });
		const jobId = jobs.register("task", AGENT_ID, async ({ signal }) => {
			const result = await runOnce(signal);
			if (result.exitCode !== 0) throw new Error(result.abortReason ?? result.error ?? "Task failed");
			return result.output;
		});

		await harness.promptEntered;
		await harness.session.abort();
		await AgentLifecycleManager.global().release(AGENT_ID, ref!, { tombstone: true });
		const job = jobs.getJob(jobId);
		if (!job) throw new Error("job vanished");
		for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
		const settledInTime = job.status !== "running";
		if (!settledInTime) jobs.cancel(jobId);
		await job.promise;

		expect(settledInTime).toBe(true);
		expect(job.status).toBe("failed");
		expect(await delivered.promise).toMatchObject({ id: jobId });
	});

	it("terminalizes an existing ref on a follow-up turn whose run-state mirror omits idle", async () => {
		registerRunning(createHarness().session);

		expect((await runSubagentFollowUpTurn({ id: AGENT_ID, agent: taskAgent, message: "continue" })).exitCode).toBe(0);
		expectTerminalized();
	});

	it("keeps a follow-up active in the observer when the wake that won its prompt race reports after going idle", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		const eventBus = new EventBus();
		const observers = new SessionObserverRegistry();
		observers.subscribeToEventBus(eventBus, eventBus);
		const session = harness.session as unknown as {
			prompt: (text: string) => Promise<boolean>;
			waitForIdle: () => Promise<void>;
			waitForTurnObservations: () => Promise<void>;
		};
		const prompt = session.prompt;
		const settled: SubagentLifecyclePayload = {
			id: AGENT_ID,
			index: 0,
			agent: taskAgent.name,
			agentSource: "bundled",
			status: "completed",
		};
		// As in AgentSession: the wake's loop has ended once the session idles, but its observer settles
		// this id only afterwards, behind the turn's artifact write (a later macrotask).
		let wakeReported: Promise<void> | undefined;
		session.waitForIdle = async () => {
			wakeReported ??= setImmediate().then(() => eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, settled));
		};
		session.waitForTurnObservations = async () => {
			await wakeReported;
		};
		let attempts = 0;
		let statusDuringTurn: string | undefined;
		session.prompt = async text => {
			attempts += 1;
			if (attempts === 1) throw new AgentBusyError();
			// The follow-up turn outlasts the wake's report.
			await wakeReported;
			statusDuringTurn = observers.getSession(AGENT_ID)?.status;
			return prompt(text);
		};

		try {
			const result = await runSubagentFollowUpTurn({
				id: AGENT_ID,
				agent: taskAgent,
				message: "continue",
				eventBus,
			});
			expect(result.exitCode).toBe(0);
			expect(attempts).toBe(2);
			expect(statusDuringTurn).toBe("active");
		} finally {
			observers.dispose();
		}
	});

	it("terminalizes the ref when an autonomous wake turn's yield is accepted", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		attachIrcWakeTurnMonitor(harness.session, { id: AGENT_ID, agent: taskAgent });
		const finish = harness.wakeObserver()?.([
			{
				role: "custom",
				customType: "irc:incoming",
				content: "wake",
				display: false,
				attribution: "user",
				timestamp: Date.now(),
			} as unknown as AgentMessage,
		]);
		if (!finish) throw new Error("wake turn was not observed");

		harness.emitTerminalYield({ report: "answered while woken" });
		await finish(undefined);

		expectTerminalized();
	});

	it("delivers every yield of a woken agent to its parent as a job completion", async () => {
		const jobs = manager();
		const delivered: string[] = [];
		jobs.registerDeliverySink("Parent", (_jobId, text) => {
			delivered.push(text);
		});
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness);

		for (const report of ["followup-done", "broadcast-ok"]) {
			const finish = observer([ircRecord("Parent", "follow up", `msg-${report}`)]);
			harness.emitTerminalYield({ report });
			// Pending from acceptance until finalization: the parent's `wait` can block on it.
			expect(jobs.getRunningJobs({ ownerId: "Parent" }).map(job => job.agentId)).toEqual([AGENT_ID]);
			await finish?.(undefined);
			await jobs.waitForAll();
			await jobs.drainDeliveries({ timeoutMs: 1000 });
		}

		expect(delivered).toHaveLength(2);
		expect(delivered[0]).toContain("followup-done");
		expect(delivered[1]).toContain("broadcast-ok");
	});

	it("reads the latest message-result completion after an IRC wake instead of the first result", async () => {
		const harness = createHarness();
		const observer = idleChild(harness, artifactsDir);
		// A completed first run left a structured payload on disk.
		const round1 = '{"reports":[{"verdict":"round-1"}]}';
		await writeAccepted(artifactsDir, round1, round1);

		const finish = observer([ircRecord("Parent", "review the revised patch")]);
		harness.emitAssistantText('{"reports":[{"verdict":"round-2"}]}');
		await finish?.(undefined);
		AgentRegistry.global().setStatus(AGENT_ID, "idle");

		const resolved = await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}`);
		expect(resolved.content).toBe('{"reports":[{"verdict":"round-2"}]}');
		const reader = new ReadTool({
			cwd: artifactsDir,
			hasUI: false,
			getArtifactsDir: () => artifactsDir,
			getSessionFile: () => null,
			getSessionSpawns: () => "*",
			settings: Settings.isolated(),
		});
		const read = JSON.stringify((await reader.execute("latest-result", { path: `agent://${AGENT_ID}` })).content);
		expect(read).toContain("round-2");
		expect(read).not.toContain("round-1");
		// The previous structured sidecar must not shadow the new message result.
		expect((await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}/reports/0/verdict`)).content).toBe(
			"round-2",
		);
	});

	it("preserves the accepted message result and sidecar when a peer wakes the agent", async () => {
		const harness = createHarness();
		const observer = idleChild(harness, artifactsDir);
		await writeAccepted(artifactsDir);

		const finish = observer([ircRecord("OtherAgent", "is line 42 fine?")]);
		harness.emitAssistantText("line 42 is fine");
		await finish?.(undefined);

		await expectAcceptedKept(artifactsDir);
	});

	it("delivers a user-resumed message result when all execution slots are occupied", async () => {
		const jobs = manager({ maxRunningJobs: 1 });
		const blocker = Promise.withResolvers<string>();
		jobs.register("bash", "busy", () => blocker.promise, { ownerId: "Other" });
		expect(jobs.atCapacity).toBe(true);
		const delivered: string[] = [];
		jobs.registerDeliverySink("Parent", (_jobId, text) => {
			delivered.push(text);
		});
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, artifactsDir);
		// The initial run died on a provider error before reporting.
		await writeAccepted(artifactsDir, "", undefined);

		try {
			const finish = observer([
				{
					role: "user",
					content: "credits are back, finish the report",
					attribution: "user",
					timestamp: Date.now(),
				},
			]);
			harness.emitAssistantText("## Report\nroot cause found");
			await finish?.(undefined);
			expect(jobs.atCapacity).toBe(true);
			await jobs.drainDeliveries({ timeoutMs: 1000 });
			AgentRegistry.global().setStatus(AGENT_ID, "idle");

			expect((await InternalUrlRouter.instance().resolve(`agent://${AGENT_ID}`)).content).toBe(
				"## Report\nroot cause found",
			);
			expect(delivered).toHaveLength(1);
			expect(delivered[0]).toContain("root cause found");
		} finally {
			blocker.resolve("finished");
			await jobs.waitForAll();
		}
	});

	it("keeps the accepted artifact and sidecar when the parent cancels its wake job before finalization", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, artifactsDir);
		await writeAccepted(artifactsDir);

		const finish = observer([ircRecord("Parent", "recheck")]);
		harness.emitAssistantText("cancelled answer");
		expect(jobs.cancel(AGENT_ID)).toBe(true);
		await finish?.(undefined);

		await expectAcceptedKept(artifactsDir);
	});

	it("gives a turn the owner woke a job whose widget reads the turn's tool calls and whose progress wait reads", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness, artifactsDir);

		const finish = observer([ircRecord("Parent", "label every bash output")]);
		harness.emitToolResult("bash", "BENCH tok_s_stream=171");
		const inputs = jobs.getJob(AGENT_ID)?.widgetInputs;
		const [tools] = inputs?.sources() ?? [];
		expect(tools?.id).toBe("tools");
		expect(tools?.read(0).text).toContain("» bash\nBENCH tok_s_stream=171");
		expect(inputs?.brief()).toMatchObject({ kind: "task", task: "label every bash output" });

		harness.emitAssistantText("labelled");
		await finish?.(undefined);
		expect(jobs.getJob(AGENT_ID)?.latestDetails?.progress).toMatchObject([{ id: AGENT_ID }]);
	});

	it("keeps the accepted artifact and sidecar when an unstructured follow-up starts aborted", async () => {
		const harness = createHarness();
		registerRunning(harness.session);
		vi.spyOn(harness.session, "prompt").mockImplementation(async () => {
			harness.emitAssistantText("cancelled replacement");
			return true;
		});
		await writeAccepted(artifactsDir);

		const result = await runSubagentFollowUpTurn({
			id: AGENT_ID,
			agent: taskAgent,
			message: "continue",
			artifactsDir,
			signal: AbortSignal.abort("cancelled"),
		});

		expect(result.aborted).toBe(true);
		await expectAcceptedKept(artifactsDir);
	});

	it.each([true, false])(
		"reports an IRC-only wake accurately to the parent (already messaged: %s)",
		async alreadyMessaged => {
			const jobs = manager();
			const harness = createHarness({ asyncJobManager: jobs });
			AgentRegistry.global().register({
				id: "Parent",
				displayName: "Parent",
				kind: "main",
				session: createHarness().session,
				status: "running",
			});
			const eventBus = new EventBus();
			using observed = statusObserver(eventBus);
			const observer = idleChild(harness, undefined, { eventBus });

			const finish = observer([ircRecord("Parent", "report your findings")]);
			if (alreadyMessaged) {
				const reply = IrcBus.global().wait("Parent", { from: AGENT_ID }, 1000);
				const receipt = await IrcBus.global().send({ from: AGENT_ID, to: "Parent", body: "Found the cause." });
				expect(receipt.outcome).not.toBe("failed");
				expect((await reply)?.body).toBe("Found the cause.");
			}
			const waiting = new WaitTool(parentToolSession(jobs)).execute("parent-wait", {});
			// No yield or assistant prose: only the optional IRC message above.
			await finish?.(undefined);
			const job = (await waiting).details?.jobs?.[0];

			expect(job?.status).toBe("completed");
			// An empty final message does not fail a turn nothing asked for a result.
			expect(observed.status()).toBe("completed");
			expect(job?.resultText).toContain(`history://${AGENT_ID}`);
			expect(job?.resultText?.includes("produced no output")).toBe(!alreadyMessaged);
			if (alreadyMessaged) expect(job?.resultText).toContain(`${AGENT_ID} sent a message during this turn`);
		},
	);

	it.each(["Parent", "OtherAgent"])(
		"delivers an unanswered tool result as a failure to the parent (waker: %s)",
		async waker => {
			const jobs = manager();
			const delivered: string[] = [];
			jobs.registerDeliverySink("Parent", (_jobId, text) => {
				delivered.push(text);
			});
			const harness = createHarness({ asyncJobManager: jobs });
			const eventBus = new EventBus();
			using observed = statusObserver(eventBus);
			const finish = idleChild(harness, undefined, { eventBus })([ircRecord(waker, "check the file")]);
			harness.emitReadResult();
			if (waker === "Parent") harness.emitAssistantContent([]);
			harness.emitAgentEnd();
			await finish?.(undefined);
			await jobs.drainDeliveries({ timeoutMs: 1000 });

			expect(jobs.getAllJobs({ ownerId: "Parent" }).map(job => job.status)).toEqual(["failed"]);
			expect(observed.status()).toBe("failed");
			expect(delivered).toEqual([expect.stringContaining("ended after a tool result without answering")]);
			expect(delivered[0]).toContain(`history://${AGENT_ID}`);
		},
	);

	it("relays the failure to the parent when there is no job manager", async () => {
		AgentRegistry.global().register({
			id: "Parent",
			displayName: "Parent",
			kind: "sub",
			session: createHarness().session,
			status: "running",
		});
		const harness = createHarness();
		const finish = idleChild(harness)([ircRecord("OtherAgent", "check the file")]);
		const notice = IrcBus.global().wait("Parent", { from: AGENT_ID }, 1000);
		harness.emitReadResult();
		harness.emitAgentEnd();
		await finish?.(undefined);
		expect((await notice)?.body).toContain("ended after a tool result without answering");
	});

	it("blocks the parent's wait on a turn its message woke and returns the turn's answer once", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness);

		const finish = observer([ircRecord("Parent", "fix the mask path too")]);
		const waiting = new WaitTool(parentToolSession(jobs)).execute("parent-wait", {});
		harness.emitReadResult();
		// A conversational answer: the turn ends without a yield.
		harness.emitAssistantText("mask path fixed too");
		await finish?.(undefined);

		expect((await waiting).details?.jobs?.[0]).toMatchObject({
			id: AGENT_ID,
			status: "completed",
			resultText: "mask path fixed too",
		});
		// The job carries the answer; a relay message would deliver it twice.
		expect(IrcBus.global().take("Parent")).toBeUndefined();
	});

	it.each(["Parent", "OtherAgent"])(
		"settles a structured agent's prose answer to a wake from %s as completed, delivers it, and keeps its accepted result",
		async waker => {
			const jobs = manager();
			const eventBus = new EventBus();
			using observed = statusObserver(eventBus);
			const harness = createHarness({ asyncJobManager: jobs });
			AgentRegistry.global().register({
				id: "OtherAgent",
				displayName: "OtherAgent",
				kind: "sub",
				session: createHarness().session,
				status: "running",
			});
			const observer = idleChild(harness, artifactsDir, { outputSchema: REPORT_SCHEMA, eventBus });
			await writeAccepted(artifactsDir);
			const relay =
				waker === "OtherAgent" ? IrcBus.global().wait("OtherAgent", { from: AGENT_ID }, 1000) : undefined;

			const finish = observer([ircRecord(waker, "which finding matters most?")]);
			// A conversational answer: nothing asked this undriven turn for a new structured result.
			harness.emitAssistantText("finding 2 matters most");
			await finish?.(undefined);
			await jobs.waitForAll();

			expect(observed.status()).toBe("completed");
			await expectAcceptedKept(artifactsDir);
			const owned = jobs.getAllJobs({ ownerId: "Parent" });
			if (waker === "Parent") {
				// The parent's wake job carries the answer.
				expect(owned).toMatchObject([{ status: "completed", resultText: "finding 2 matters most" }]);
			} else {
				// A peer has no job: the wake relay delivers the answer to it.
				expect(owned).toEqual([]);
				expect((await relay)?.body).toBe("finding 2 matters most");
			}
		},
	);

	it("owes the parent no reply once the wake job its message started has delivered the turn's answer", async () => {
		const jobs = manager();
		const harness = createHarness({ asyncJobManager: jobs });
		const observer = idleChild(harness);
		// The parent's message reaches the idle child through the real bus and bridge, as a live send would.
		let finish: ((error?: unknown) => void | Promise<void>) | undefined;
		const bridge = new IrcBridge({
			isDisposed: () => false,
			isStreaming: () => false,
			planModeEnabled: () => false,
			emitSessionEvent: async () => {},
			wakeForIrc: (records: AgentMessage[]) => {
				finish = observer(records);
			},
		} as unknown as IrcBridgeHost);
		Object.assign(harness.session, { deliverIrcMessage: (msg: IrcMessage) => bridge.deliver(msg) });
		const parent = parentToolSession(jobs);

		const receipt = await IrcBus.global().send({ from: "Parent", to: AGENT_ID, body: "fix the mask path too" });
		expect(receipt.outcome).toBe("woken");
		const waiting = new WaitTool(parent).execute("parent-wait", {});
		harness.emitAssistantText("mask path fixed too");
		await finish?.(undefined);
		expect((await waiting).details?.jobs?.[0]).toMatchObject({
			id: AGENT_ID,
			status: "completed",
			resultText: "mask path fixed too",
		});

		// The job carried the answer: the child is not silent, and nothing is owed.
		const again = await new WaitTool(parent).execute("parent-wait-again", {});
		expect(again.content[0]).toMatchObject({
			text: expect.stringContaining("no agent you messaged this run owes a reply"),
		});
	});

	/** Wake an idle agent from a peer, play `turn`, and return the relay body the peer receives. */
	async function peerWakeRelay(turn: (harness: SessionHarness) => void): Promise<string | undefined> {
		const harness = createHarness();
		AgentRegistry.global().register({
			id: "OtherAgent",
			displayName: "OtherAgent",
			kind: "sub",
			session: createHarness().session,
			status: "running",
		});
		const finish = idleChild(harness)([ircRecord("OtherAgent", "is line 42 fine?")]);
		const relay = IrcBus.global().wait("OtherAgent", { from: AGENT_ID }, 1000);
		turn(harness);
		harness.emitAgentEnd();
		await finish?.(undefined);
		return (await relay)?.body;
	}

	it("relays only a woken agent's final report, not the narration before its tool calls", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantContent([
				{ type: "text", text: "Checking." },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
			]);
			harness.emitAssistantText("Answer.");
		});
		expect(body).toBe("Answer.");
	});

	it("keeps the report a woken agent ended on when its todo-reminder reply only marks todos done", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([
				{ type: "text", text: "Marking it done." },
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			harness.emitAssistantText("Todo marked done; the answer above stands.");
		});
		expect(body).toBe("Line 42 is fine.\n\nTodo marked done; the answer above stands.");
	});

	// Regression: a reminder reply's failed, empty or commentary-only first message ended the reply,
	// so the `todo` call that followed counted as new work and the closing line replaced the report.
	// The loop corrects a DSML tool call the model wrote as text and re-samples past its commentary.
	it.each([
		["a failed attempt", [], "error", undefined],
		["an empty stop", [], "stop", undefined],
		[
			"commentary the loop re-samples after a correction",
			[{ type: "text", text: "Marking it done." }],
			"stop",
			"The todo call was malformed; call todo again.",
		],
	] as const)(
		"keeps a woken agent's report when its todo-reminder reply continues after %s",
		async (_label, content, stop, correction) => {
			const body = await peerWakeRelay(harness => {
				harness.emitAssistantText("Line 42 is fine.");
				harness.emitTodoReminder();
				harness.emitAssistantContent([...content], stop);
				if (correction) harness.emitLoopContext(correction);
				harness.emitAssistantContent([
					{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
				]);
				harness.emitAssistantText("Todo marked done.");
			});
			expect(body).toBe("Line 42 is fine.\n\nTodo marked done.");
		},
	);

	it("keeps each closing line when a second todo reminder follows a todo-only reply", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			harness.emitAssistantText("Marked line 42 done.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-2", name: "todo", arguments: { op: "done", task: "Check line 43" } },
			]);
			harness.emitAssistantText("Marked line 43 done.");
		});
		expect(body).toBe("Line 42 is fine.\n\nMarked line 42 done.\n\nMarked line 43 done.");
	});

	it("relays a todo-reminder reply alone when it restates the report it follows", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			harness.emitAssistantText("Marked done. Line 42 is fine.");
		});
		expect(body).toBe("Marked done. Line 42 is fine.");
	});

	// Regression: an aborted reminder reply stayed open, so the next prompt's `todo` call read as
	// reconciling the list and its report was appended to the previous one.
	it("relays the next prompt's own report after a todo-reminder reply is aborted", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([{ type: "text", text: "Mark" }], "aborted");
			harness.emitPrompt("Now check line 43.");
			harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-2", name: "todo", arguments: { op: "init", items: ["Check line 43"] } },
			]);
			harness.emitAssistantText("Line 43 overflows on empty input.");
		});
		expect(body).toBe("Line 43 overflows on empty input.");
	});

	// Regression: a synthetic prompt (the forced wrap-up after a soft budget stop) is a developer
	// message, so it left the reminder reply open and the wrap-up was appended to the old report.
	it("relays a synthetic wrap-up prompt's own report after a todo-reminder reply", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
			]);
			harness.emitAssistantText("Marked done.");
			harness.emitPrompt("Wrap up now.", "developer");
			harness.emitAssistantText("Line 42 is fine; nothing else changed.");
		});
		expect(body).toBe("Line 42 is fine; nothing else changed.");
	});

	// Regression: a failed reminder-reply message was skipped whole, so a Cursor-resolved call it had
	// already run kept the reply open and the continuation's report was appended to the stale one.
	it("relays only the continuation's report after a failed todo-reminder reply ran a Cursor-resolved call", async () => {
		const body = await peerWakeRelay(harness => {
			const resolvedCall: ToolCall & CursorExecResolvedCarrier = {
				type: "toolCall",
				id: "exec-1",
				name: "edit",
				arguments: { path: "src/a.ts" },
			};
			resolvedCall[kCursorExecResolved] = true;
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([resolvedCall], "error");
			harness.emitAssistantText("Line 42 now handles empty input.");
		});
		expect(body).toBe("Line 42 now handles empty input.");
	});

	it("relays a todo-reminder reply's new report once the reply does more work", async () => {
		const body = await peerWakeRelay(harness => {
			harness.emitAssistantText("Line 42 is fine.");
			harness.emitTodoReminder();
			harness.emitAssistantContent([
				{ type: "toolCall", id: "todo-1", name: "todo", arguments: { op: "done", task: "Check line 42" } },
				{ type: "toolCall", id: "read-1", name: "read", arguments: { path: "src/a.ts" } },
			]);
			harness.emitAssistantText("Line 42 overflows on empty input.");
		});
		expect(body).toBe("Line 42 overflows on empty input.");
	});

	it("does not relay narration that preceded a woken agent's last Cursor-resolved call", async () => {
		const body = await peerWakeRelay(harness => {
			const resolvedCall: ToolCall & CursorExecResolvedCarrier = {
				type: "toolCall",
				id: "exec-1",
				name: "bash",
				arguments: { command: "bun test" },
			};
			resolvedCall[kCursorExecResolved] = true;
			harness.emitAssistantContent([{ type: "text", text: "Running the tests." }, resolvedCall]);
		});
		expect(body).not.toContain("Running the tests.");
		expect(body).toContain("produced no output");
	});
});

import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
	handleRpcMessageSubagent,
	handleRpcSteerSubagent,
	RPC_HOST_SENDER_ID,
	withSubagentLiveModels,
} from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry, readRpcSubagentTranscript } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import type { IrcMessage } from "@oh-my-pi/pi-coding-agent/irc/irc-types";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { PromptNotStreamingError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AgentRegistry, MAIN_AGENT_ID } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

describe("handleRpcMessageSubagent", () => {
	let registry: RpcSubagentRegistry;
	let eventBus: EventBus;
	let sessionDir: string;
	let ownSessionFile: string;
	let otherSessionFile: string;
	let steered: Array<{ id: string; text: unknown; streamingBehavior: unknown }>;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		steered = [];
		sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-rpc-message-"));
		ownSessionFile = path.join(sessionDir, "SubagentA.jsonl");
		otherSessionFile = path.join(sessionDir, "other-session", "SubagentA.jsonl");
		eventBus = new EventBus();
		registry = new RpcSubagentRegistry(eventBus, () => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		registry.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		IrcBus.resetGlobalForTests();
		removeSyncWithRetries(sessionDir);
	});

	function emitLifecycle(id: string, status: SubagentLifecyclePayload["status"]): void {
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id,
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status,
			sessionFile: ownSessionFile,
		} satisfies SubagentLifecyclePayload);
	}

	/** A live session that records steers and appends IRC deliveries to its transcript file. */
	function makeSession(id: string, sessionFile: string, isStreaming = true): never {
		return {
			isStreaming,
			subscribe: () => () => {},
			prompt: async (text: unknown, options: { streamingBehavior?: unknown }) => {
				steered.push({ id, text, streamingBehavior: options.streamingBehavior });
				return true;
			},
			deliverIrcMessage: async (msg: IrcMessage) => {
				fs.mkdirSync(path.dirname(sessionFile), { recursive: true });
				fs.appendFileSync(
					sessionFile,
					`${JSON.stringify({
						type: "message",
						id: msg.id,
						timestamp: new Date().toISOString(),
						message: { role: "user", content: `[${msg.from}] ${msg.body}` },
					})}\n`,
				);
				return "woken";
			},
			dispose: async () => {},
		} as never;
	}

	function registerRunning(id: string, sessionFile = ownSessionFile, isStreaming = true): void {
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: makeSession(id, sessionFile, isStreaming),
			sessionFile,
			status: "running",
		});
	}

	/** Register a parked ref whose revival rebuilds a session writing to its transcript. */
	function registerParked(id: string, sessionFile = ownSessionFile): { revived: () => number } {
		let revivals = 0;
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: null,
			sessionFile,
			status: "parked",
		});
		AgentLifecycleManager.global().adopt(id, {
			idleTtlMs: 0,
			revive: async () => {
				revivals++;
				return makeSession(id, sessionFile);
			},
		});
		return { revived: () => revivals };
	}

	test("steers a running subagent exactly like steer_subagent", async () => {
		emitLifecycle("SubagentA", "started");
		registerRunning("SubagentA");
		const message = "  keep the direct path\n";

		await expect(handleRpcMessageSubagent(registry, "SubagentA", message)).resolves.toBeUndefined();

		expect(steered).toEqual([{ id: "SubagentA", text: message, streamingBehavior: "steer" }]);
	});

	test("revives a finished parked subagent and the message lands in its transcript", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");
		registerParked("SubagentA");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "also cover empty input")).resolves.toBeUndefined();

		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("idle");
		const transcript = await readRpcSubagentTranscript(ownSessionFile);
		expect(JSON.stringify(transcript.messages)).toContain(`[${RPC_HOST_SENDER_ID}] also cover empty input`);
		expect(steered).toEqual([]);
	});

	test("revives a parked subagent through its reviver once", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");
		const parked = registerParked("SubagentA");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hello")).resolves.toBeUndefined();

		expect(parked.revived()).toBe(1);
	});

	test("refuses another session's same-name parked subagent without waking it", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");
		const foreign = registerParked("SubagentA", otherSessionFile);

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);

		expect(foreign.revived()).toBe(0);
		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("parked");
		expect(fs.existsSync(otherSessionFile)).toBe(false);
	});

	test("refuses another session's running same-name subagent", async () => {
		emitLifecycle("SubagentA", "started");
		registerRunning("SubagentA", otherSessionFile);

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
		expect(steered).toEqual([]);
	});

	test("refuses a parked agent this session never reported", async () => {
		const stranger = registerParked("Stranger", path.join(sessionDir, "Stranger.jsonl"));

		await expect(handleRpcMessageSubagent(registry, "Stranger", "hi")).resolves.toBe(
			"Subagent not available: Stranger",
		);
		expect(stranger.revived()).toBe(0);
	});

	test("refuses an unknown id", async () => {
		await expect(handleRpcMessageSubagent(registry, "Nobody", "hi")).resolves.toBe("Subagent not available: Nobody");
	});

	test("refuses a subagent the roster reported but the registry no longer holds", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
	});

	test("refuses a killed (aborted) subagent", async () => {
		emitLifecycle("SubagentA", "started");
		registerParked("SubagentA");
		const ref = AgentRegistry.global().get("SubagentA");
		AgentRegistry.global().setStatus("SubagentA", "aborted", ref);
		emitLifecycle("SubagentA", "aborted");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
		expect(AgentRegistry.global().get("SubagentA")?.status).toBe("aborted");
	});

	test("refuses a finished subagent after the session roster is cleared", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");
		const parked = registerParked("SubagentA");
		registry.clear();

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hi")).resolves.toBe(
			"Subagent not available: SubagentA",
		);
		expect(parked.revived()).toBe(0);
	});

	test("reports a revival that fails as refused", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");
		registerParked("SubagentA");
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockRejectedValue(new Error("transcript gone"));

		const failure = await handleRpcMessageSubagent(registry, "SubagentA", "hi");

		expect(failure).toStartWith("Subagent refused the message: ");
		expect(failure).toContain("transcript gone");
	});

	test("resumes a subagent that finishes while the steer brings it live", async () => {
		emitLifecycle("SubagentA", "started");
		registerRunning("SubagentA");
		const ref = AgentRegistry.global().get("SubagentA");
		vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(async () => {
			// The parent accepts the result during the await: the ref goes idle, still live.
			AgentRegistry.global().markResultAccepted("SubagentA");
			return ref?.session as never;
		});

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "late word")).resolves.toBeUndefined();

		expect(steered).toEqual([]);
		const transcript = await readRpcSubagentTranscript(ownSessionFile);
		expect(JSON.stringify(transcript.messages)).toContain(`[${RPC_HOST_SENDER_ID}] late word`);
	});

	test("revives an idle subagent through the finished path", async () => {
		emitLifecycle("SubagentA", "started");
		registerRunning("SubagentA");
		emitLifecycle("SubagentA", "completed");
		AgentRegistry.global().markResultAccepted("SubagentA");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "more")).resolves.toBeUndefined();

		expect(steered).toEqual([]);
		const transcript = await readRpcSubagentTranscript(ownSessionFile);
		expect(JSON.stringify(transcript.messages)).toContain("more");
	});

	test("sends a revived message as the rpc host, never as the seat's own agent", async () => {
		emitLifecycle("SubagentA", "started");
		emitLifecycle("SubagentA", "completed");
		registerParked("SubagentA");
		const send = vi.spyOn(IrcBus.global(), "send");

		await expect(handleRpcMessageSubagent(registry, "SubagentA", "hello")).resolves.toBeUndefined();

		expect(send).toHaveBeenCalledTimes(1);
		expect(send.mock.calls[0]?.[0]).toMatchObject({ from: RPC_HOST_SENDER_ID, to: "SubagentA" });
		expect(RPC_HOST_SENDER_ID).not.toBe(MAIN_AGENT_ID);
	});
});

describe("handleRpcSteerSubagent onlyIfStreaming", () => {
	const NOT_STREAMING = "not_streaming: Subagent is not mid-turn, no turn was started: SubagentA";
	let registry: RpcSubagentRegistry;
	let eventBus: EventBus;
	let promptCalls: Array<Record<string, unknown>>;
	const sessionFile = "/tmp/omp-only-if-streaming/SubagentA.jsonl";

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		promptCalls = [];
		eventBus = new EventBus();
		registry = new RpcSubagentRegistry(eventBus, () => {});
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: "SubagentA",
			index: 0,
			agent: "task",
			agentSource: "bundled",
			status: "started",
			sessionFile,
		} satisfies SubagentLifecyclePayload);
	});

	afterEach(() => {
		registry.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
	});

	/** A running subagent whose `prompt` mirrors the session: refuses an `onlyIfStreaming` prompt once its turn has ended. */
	function registerRunning(opts: { mirroredStreaming: boolean; turnEnded: boolean }): void {
		AgentRegistry.global().register({
			id: "SubagentA",
			displayName: "SubagentA",
			kind: "sub",
			session: {
				isStreaming: opts.mirroredStreaming,
				subscribe: () => () => {},
				prompt: async (_text: string, options: Record<string, unknown>) => {
					promptCalls.push(options);
					if (options.onlyIfStreaming && opts.turnEnded) throw new PromptNotStreamingError();
					return true;
				},
			} as never,
			sessionFile,
			status: "running",
		});
	}

	test("steers a subagent that is mid-turn, passing the flag to the session", async () => {
		registerRunning({ mirroredStreaming: true, turnEnded: false });

		await expect(
			handleRpcSteerSubagent(registry, "SubagentA", "go", { onlyIfStreaming: true }),
		).resolves.toBeUndefined();

		expect(promptCalls).toEqual([{ streamingBehavior: "steer", throwOnDrop: true, onlyIfStreaming: true }]);
	});

	test("refuses on the fast path when the mirrored view is not streaming, without calling prompt", async () => {
		registerRunning({ mirroredStreaming: false, turnEnded: true });

		await expect(handleRpcSteerSubagent(registry, "SubagentA", "go", { onlyIfStreaming: true })).resolves.toBe(
			NOT_STREAMING,
		);

		expect(promptCalls).toEqual([]);
	});

	test("refuses when the turn ends between the mirrored check and the session's own dispatch", async () => {
		registerRunning({ mirroredStreaming: true, turnEnded: true });

		await expect(handleRpcSteerSubagent(registry, "SubagentA", "go", { onlyIfStreaming: true })).resolves.toBe(
			NOT_STREAMING,
		);
	});

	test("without the flag a non-streaming running subagent is steered as before", async () => {
		registerRunning({ mirroredStreaming: false, turnEnded: true });

		await expect(handleRpcSteerSubagent(registry, "SubagentA", "go")).resolves.toBeUndefined();

		expect(promptCalls).toEqual([{ streamingBehavior: "steer", throwOnDrop: true }]);
	});
});

describe("withSubagentLiveModels", () => {
	const base = {
		index: 0,
		agent: "task",
		agentSource: "bundled",
		status: "running",
		sessionId: "s",
		lastUpdate: 1,
	} as const;

	test("prefers a running child's live model over the frame's", () => {
		const id = "LiveModelChild";
		const sessionFile = "/tmp/live-model-child.jsonl";
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: { model: { provider: "openrouter", id: "live-model" } } as never,
			sessionFile,
			status: "running",
		});
		try {
			const [snapshot] = withSubagentLiveModels([{ ...base, id, sessionFile, model: "anthropic/claude-opus-4-5" }]);
			expect(snapshot?.model).toBe("openrouter/live-model");
		} finally {
			AgentRegistry.global().unregister(id);
		}
	});
});

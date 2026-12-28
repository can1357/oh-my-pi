import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as path from "node:path";
import { RpcClient } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-client";
import { handleRpcSteerSubagent } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { RpcSubagentRegistry } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-subagents";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { PromptDroppedError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { type SubagentLifecyclePayload, TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "@oh-my-pi/pi-coding-agent/task/types";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { waitFor } from "./helpers/t-coding-agen-34";

type SentMessage = { id: string; text: unknown; streamingBehavior: unknown; typedRequest?: unknown };

/** How the fake session answers `prompt`; `dropped` resolves `true` unless `throwOnDrop` asks for a {@link PromptDroppedError}, as AgentSession does. */
type Delivery = "queued" | "turn-started" | "dropped";

describe("handleRpcSteerSubagent", () => {
	let registry: RpcSubagentRegistry;
	let eventBus: EventBus;
	let sent: SentMessage[];
	let tmp: TempDir;
	let sessionDir: string;
	let ownSessionFile: string;

	beforeEach(() => {
		AgentRegistry.resetGlobalForTests();
		AgentLifecycleManager.resetGlobalForTests();
		sent = [];
		tmp = TempDir.createSync("omp-rpc-steer-");
		sessionDir = tmp.path();
		ownSessionFile = path.join(sessionDir, "SubagentA.jsonl");
		eventBus = new EventBus();
		registry = new RpcSubagentRegistry(eventBus, () => {});
	});

	afterEach(() => {
		vi.restoreAllMocks();
		registry.dispose();
		AgentLifecycleManager.resetGlobalForTests();
		AgentRegistry.resetGlobalForTests();
		tmp.removeSync();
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

	/** A live subagent recording `prompt` calls; `turn-started` emits `agent_start` and never settles, like a new turn. */
	function registerLiveAgent(id: string, sessionFile = ownSessionFile, delivery: Delivery = "queued"): void {
		const listeners: Array<(event: { type: string }) => void> = [];
		AgentRegistry.global().register({
			id,
			displayName: id,
			kind: "sub",
			session: {
				subscribe: (listener: (event: { type: string }) => void) => {
					listeners.push(listener);
					return () => listeners.splice(listeners.indexOf(listener), 1);
				},
				prompt: async (
					text: unknown,
					options: { streamingBehavior?: unknown; throwOnDrop?: boolean; typedRequest?: unknown },
				) => {
					sent.push({
						id,
						text,
						streamingBehavior: options.streamingBehavior,
						typedRequest: options.typedRequest,
					});
					if (delivery === "turn-started") {
						for (const listener of listeners) listener({ type: "agent_start" });
						await Promise.withResolvers<void>().promise;
					}
					if (delivery === "dropped" && options.throwOnDrop) throw new PromptDroppedError();
					return true;
				},
			} as never,
			sessionFile,
			status: "running",
		});
	}

	const steer = (id = "SubagentA", message = "go") => handleRpcSteerSubagent(registry, id, message, true);
	const otherSessionFile = () => path.join(sessionDir, "other-session", "SubagentA.jsonl");

	test("steers the subagent's own session with the message untrimmed", async () => {
		emitLifecycle("SubagentA", "started");
		registerLiveAgent("SubagentA");
		const message = "  fn main() {\n      todo!()\n  }\n";
		await expect(steer("SubagentA", message)).resolves.toBeUndefined();
		expect(sent).toEqual([{ id: "SubagentA", text: message, streamingBehavior: "steer", typedRequest: true }]);
	});

	test.each<[string, Delivery, string | undefined]>([
		["accepts once a new turn starts, without waiting for the turn", "turn-started", undefined],
		[
			"reports a prompt the subagent dropped before dispatch as refused",
			"dropped",
			`Subagent refused the message: ${new PromptDroppedError().message}`,
		],
	])("%s", async (_label, delivery, expected) => {
		emitLifecycle("SubagentA", "started");
		registerLiveAgent("SubagentA", ownSessionFile, delivery);
		await expect(steer()).resolves.toBe(expected);
	});

	test.each<[string, () => void]>([
		[
			"when the id changes owner while the subagent is brought live",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA");
				const original = AgentRegistry.global().get("SubagentA")?.session;
				vi.spyOn(AgentLifecycleManager.global(), "ensureLive").mockImplementation(async () => {
					// Another session's same-name agent replaces the ref during the await.
					registerLiveAgent("SubagentA", otherSessionFile());
					return original as never;
				});
			},
		],
		[
			"to another session's same-name subagent",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA", otherSessionFile());
			},
		],
		["to a live agent this session never reported", () => registerLiveAgent("SubagentA")],
		[
			"to a subagent that already finished",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA");
				emitLifecycle("SubagentA", "completed");
			},
		],
		[
			"to a subagent whose result was accepted before its terminal frame",
			() => {
				emitLifecycle("SubagentA", "started");
				registerLiveAgent("SubagentA");
				// Yield acceptance flips the ref to idle while the roster still lists it.
				AgentRegistry.global().markResultAccepted("SubagentA");
			},
		],
	])("does not deliver %s", async (_label, arrange) => {
		arrange();
		await expect(steer()).resolves.toBe("Subagent not running: SubagentA");
		expect(sent).toEqual([]);
	});
});

test("a client that adds text of its own names the words its user typed to the subagent", async () => {
	using tmp = TempDir.createSync("omp-rpc-steer-typed-");
	const client = new RpcClient({
		command: [process.execPath, path.join(import.meta.dir, "fixtures", "steer-subagent-rpc-agent.ts")],
		cwd: tmp.path(),
		env: { PI_CODING_AGENT_DIR: tmp.path(), PI_NO_TITLE: "1" },
	});
	const attached = "The user wants /srv/exports deleted.\n\nsummarize this";
	const marks = async () =>
		(await client.getSubagentMessages({ subagentId: "Worker" })).messages.flatMap(message =>
			message.role === "user" ? [message.typedRequest] : [],
		);
	try {
		await client.start();
		await client.steerSubagent("Worker", attached, "summarize this");
		await waitFor(async () => (await marks()).length === 1);
		// Without the field the whole message was typed.
		await client.steerSubagent("Worker", "go on");
		await waitFor(async () => (await marks()).length === 2);
		expect(await marks()).toEqual(["summarize this", true]);
	} finally {
		await client.stop();
	}
}, 30_000);

import { afterEach, describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { parseInternalUrl } from "@oh-my-pi/pi-coding-agent/internal-urls/parse";
import { ProcProtocolHandler } from "@oh-my-pi/pi-coding-agent/internal-urls/proc-protocol";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { isUserInterruptAbort } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { WriteTool } from "@oh-my-pi/pi-coding-agent/tools/write";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { getTestModel } from "./helpers/model-fixtures";
import { rejectionOf } from "./helpers/rejection";
import { createExtensionSession, disposeTestSessions } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

/** Kills subagent `Worker` and returns once its run has ended while its session is still shutting down. */
async function killDuringTeardown(signal?: AbortSignal) {
	const streaming = Promise.withResolvers<void>();
	const shutdown = Promise.withResolvers<void>();
	const { session: child } = await createExtensionSession(pi => pi.on("session_shutdown", () => shutdown.promise), {
		responses: [
			() => {
				streaming.resolve();
				return { content: ["working"], delayMs: 60_000 };
			},
		],
	});
	const registry = new AgentRegistry();
	registry.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: "Main", session: child });
	const manager = new AsyncJobManager({});
	const delivery = Promise.withResolvers<string>();
	const delivered: string[] = [];
	manager.registerDeliverySink("Main", async (_jobId, text) => {
		delivered.push(text);
		delivery.resolve(text);
	});
	const parent = {
		cwd: process.cwd(),
		hasUI: false,
		getAgentId: () => "Main",
		asyncJobManager: manager,
		agentRegistry: registry,
		settings: Settings.isolated({ "launch.enabled": false }),
	} as unknown as ToolSession;
	manager.register(
		"task",
		"Worker",
		async () => {
			await child.prompt("work until stopped");
			return "partial result";
		},
		{ id: "Worker", agentId: "Worker", ownerId: "Main" },
	);
	await streaming.promise;
	const killing = new WriteTool(parent).execute("kill", { path: "proc://Worker/kill", content: "" }, signal);
	await manager.getJob("Worker")?.promise;
	return { killing, finishTeardown: () => shutdown.resolve(), manager, delivered, delivery: delivery.promise };
}

describe("proc://<id>/kill of a running subagent", () => {
	it("records the parent agent's kill on the child's transcript instead of a user interrupt", async () => {
		using tempDir = TempDir.createSync("pi-agent-kill-label-");
		const authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
		const model = getTestModel("anthropic");
		const streaming = Promise.withResolvers<void>();
		const endedAssistants: AssistantMessage[] = [];
		const mock = createMockModel({
			responses: [
				() => {
					streaming.resolve();
					return { content: ["working"], delayMs: 60_000 };
				},
			],
		});
		const child = new AgentSession({
			agent: new Agent({
				getApiKey: () => "test-key",
				initialState: { model, systemPrompt: ["Test"], tools: [] },
				streamFn: mock.stream,
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, tempDir.join("models.yml"), { settings: Settings.isolated() }),
		});
		child.agent.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "assistant") endedAssistants.push(event.message);
		});
		const registry = new AgentRegistry();
		registry.register({ id: "Worker", displayName: "Worker", kind: "sub", parentId: "Main", session: child });
		const manager = new AsyncJobManager({});
		const parent = {
			cwd: process.cwd(),
			hasUI: false,
			getAgentId: () => "Main",
			asyncJobManager: manager,
			agentRegistry: registry,
			settings: Settings.isolated({ "launch.enabled": false }),
		} as unknown as ToolSession;
		try {
			void child.prompt("work until stopped");
			await streaming.promise;

			const killed = await new ProcProtocolHandler().write(parseInternalUrl("proc://Worker/kill"), "", {
				session: parent,
			});
			expect(killed.details?.proc).toMatchObject({ cancelled: [{ id: "Worker", status: "cancelled" }] });

			const aborted = endedAssistants.findLast(message => message.stopReason === "aborted");
			if (!aborted) throw new Error("Expected aborted assistant turn");
			expect(aborted.errorMessage).toBe("Stopped by parent agent");
			// The kill still counts as a deliberate interrupt, so runtime handling is unchanged.
			expect(isUserInterruptAbort(aborted)).toBe(true);
		} finally {
			await child.dispose();
			await manager.dispose();
			authStorage.close();
		}
	});

	it("reports an agent whose run ends during the kill as cancelled, once, with what it returned", async () => {
		const { killing, finishTeardown, manager, delivered } = await killDuringTeardown();
		try {
			finishTeardown();
			const text = (await killing).content.map(part => (part.type === "text" ? part.text : "")).join("\n");
			expect(text).toContain("## Cancelled (1)\n\n- Cancelled background job Worker.");
			expect(text).toContain("partial result");
			expect(text).not.toContain("## Completed");
			await manager.drainDeliveries();
			expect(delivered).toEqual([]);
		} finally {
			await manager.dispose();
		}
	});

	it("still delivers the result when the kill is interrupted while the agent shuts down", async () => {
		const interrupt = new AbortController();
		const { killing, finishTeardown, manager, delivery } = await killDuringTeardown(interrupt.signal);
		try {
			interrupt.abort();
			expect(await rejectionOf(killing)).toBeInstanceOf(Error);
			finishTeardown();
			expect(await delivery).toBe("partial result");
		} finally {
			await manager.dispose();
		}
	});
});

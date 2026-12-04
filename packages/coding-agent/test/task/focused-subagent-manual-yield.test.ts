/**
 * Kept-alive subagent turns publish consumed parent follow-ups from focused,
 * peer-woken, queued and async continuations without adopting peer-only replies.
 */
import { expect, it, vi } from "bun:test";
import * as path from "node:path";
import { createMockModel, type MockHandler } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";
import { localSession } from "../helpers/local-session";
import { quietWorkerSettings, useMockWorkspace } from "../helpers/Ucodingagen10";

const AGENT_ID = "FocusedYield";
const PARENT_ID = "Main";
const MOCK_API_SOURCE = "test/focused-subagent-manual-yield";
const workspace = useMockWorkspace("@omp-focused-yield-", MOCK_API_SOURCE, { irc: true, jobs: true });

/** Result each typed prompt asks for; the spawn task and any non-user turn yield `initial result`. */
const PROMPT_RESULTS: Record<string, string> = { "go on": "manual result", "finish up": "final result" };

/** The yield data for the newest typed (user-role) prompt the mock model sees. */
function resultForLatestPrompt(messages: ReadonlyArray<{ role: string; content: unknown }>): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const text =
			typeof message.content === "string"
				? message.content
				: Array.isArray(message.content)
					? message.content
							.map(part => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
							.join("")
					: "";
		for (const prompt in PROMPT_RESULTS) {
			if (text.includes(prompt)) return PROMPT_RESULTS[prompt];
		}
	}
	return "initial result";
}

/** Starts an idle child with an accepted result and records subsequent parent deliveries. */
async function spawnKeptAliveChild(options?: { handler?: MockHandler; structured?: boolean; enableIrc?: boolean }) {
	const cwd = workspace.join("home", "work");
	const artifactsDir = workspace.join("artifacts");

	const authStorage = createInMemoryAuthStorage();
	authStorage.keys.setRuntime("mock", "test-key");
	const modelRegistry = new ModelRegistry(authStorage);
	const mock = createMockModel({
		handler:
			options?.handler ??
			(context => {
				if (!(context.tools ?? []).some(tool => tool.name === "yield")) return { content: ["label"] };
				// A turn that already yielded ends on the tool result; answer it with prose.
				if (context.messages.at(-1)?.role === "toolResult") return { content: ["ok"] };
				const data = resultForLatestPrompt(context.messages);
				return { content: [{ type: "toolCall", name: "yield", arguments: { type: "result", data } }] };
			}),
	});
	const catalogAvailable = modelRegistry.getAvailable.bind(modelRegistry);
	vi.spyOn(modelRegistry, "getAvailable").mockImplementation(kind => [mock, ...catalogAvailable(kind)]);

	const deliveries: string[] = [];
	const firstDelivery = Promise.withResolvers<string>();
	const unregisterSink = workspace.manager.registerDeliverySink(PARENT_ID, (_jobId, text) => {
		deliveries.push(text);
		firstDelivery.resolve(text);
	});
	const close = (): void => {
		unregisterSink();
		authStorage.close();
	};
	try {
		const result = await runSubprocess({
			cwd,
			artifactsDir,
			agent: { name: "task", description: "test", systemPrompt: "test", tools: ["read"], source: "bundled" },
			task: "report",
			index: 0,
			id: AGENT_ID,
			parentAgentId: PARENT_ID,
			asyncJobManager: workspace.manager,
			outputSchema: options?.structured === false ? undefined : {},
			modelOverride: "mock/mock-model",
			authStorage,
			modelRegistry,
			settings: quietWorkerSettings({
				"todo.enabled": false,
				modelRoles: { default: "mock/mock-model" },
			}),
			enableLsp: false,
			enableMCP: false,
			enableIrc: options?.enableIrc ?? false,
		});
		expect(result.exitCode).toBe(0);
	} catch (error) {
		close();
		throw error;
	}
	const artifact = path.join(artifactsDir, `${AGENT_ID}.md`);
	if (options?.structured === false) expect(await Bun.file(artifact).text()).toContain("INITIAL_FINAL");
	else expect(await Bun.file(artifact).text()).toContain("initial result");
	const session = AgentRegistry.global().get(AGENT_ID)?.session;
	if (!session) {
		close();
		throw new Error("kept-alive subagent has no live session");
	}
	return { session: localSession(session), artifact, deliveries, firstDelivery: firstDelivery.promise, close, mock };
}

async function drainParentDeliveries() {
	await workspace.manager.waitForOwnerJobs(PARENT_ID);
	await workspace.manager.drainDeliveries({ filter: { ownerId: PARENT_ID } });
}

it("a focused manual prompt's yield rewrites the artifact and notifies the parent", async () => {
	const child = await spawnKeptAliveChild();
	try {
		// The focused-session input path: a plain user prompt on the idle child.
		await child.session.prompt("go on");

		// The job settles only after finalization has rewritten the artifact.
		expect(await child.firstDelivery).toContain("manual result");
		expect(await Bun.file(child.artifact).text()).toContain("manual result");
	} finally {
		child.close();
	}
}, 15_000);

it("a prompt typed while the previous turn awaits owned background work reports each turn's own result", async () => {
	const child = await spawnKeptAliveChild();
	try {
		// Owned background work keeps the first manual turn's observation open
		// after the turn itself returns, leaving the child idle for another prompt.
		const gate = Promise.withResolvers<void>();
		workspace.manager.register(
			"bash",
			"background build",
			async () => {
				await gate.promise;
				return "build done";
			},
			{ ownerId: AGENT_ID, agentId: AGENT_ID },
		);
		await child.session.prompt("go on");
		await child.session.prompt("finish up");
		gate.resolve();

		await child.firstDelivery;
		await drainParentDeliveries();
		// One completion per turn, each carrying only that turn's yield.
		const manual = child.deliveries.filter(text => text.includes("manual result"));
		const final = child.deliveries.filter(text => text.includes("final result"));
		expect(child.deliveries).toHaveLength(2);
		expect(manual).toHaveLength(1);
		expect(final).toHaveLength(1);
		expect(manual[0]).not.toContain("final result");
		expect(await Bun.file(child.artifact).text()).toContain("final result");
	} finally {
		child.close();
	}
}, 15_000);

it("publishes a consumed parent injection during a peer wake without publishing peer-only replies", async () => {
	const peerStarted = Promise.withResolvers<void>();
	const releasePeer = Promise.withResolvers<void>();
	let request = 0;
	const child = await spawnKeptAliveChild({
		structured: false,
		enableIrc: true,
		handler: async () => {
			request++;
			if (request === 1) return { content: ["INITIAL_FINAL"] };
			if (request === 2) return { content: ["POSITIVE_FINAL"] };
			if (request === 3) {
				peerStarted.resolve();
				await releasePeer.promise;
				return { content: ["PEER_INTERMEDIATE"] };
			}
			return { content: [request === 4 ? "NEGATIVE_FINAL" : "PEER_ONLY_FINAL"] };
		},
	});
	try {
		const bus = IrcBus.global();
		const positive = await bus.send({ from: PARENT_ID, to: AGENT_ID, body: "First follow-up" });
		expect(positive.outcome).toBe("woken");
		await child.session.waitForIdle();
		await child.session.waitForIrcReplies();
		await drainParentDeliveries();
		expect(await Bun.file(child.artifact).text()).toContain("POSITIVE_FINAL");
		expect(child.deliveries.filter(text => text.includes("POSITIVE_FINAL"))).toHaveLength(1);
		const peer = await bus.send({ from: "Peer", to: AGENT_ID, body: "Can you check?" });
		expect(peer.outcome).toBe("woken");
		await peerStarted.promise;
		const parent = await bus.send({ from: PARENT_ID, to: AGENT_ID, body: "Publish the follow-up" });
		expect(parent.outcome).toBe("injected");
		// Receiving the request is not consumption; the prior result is still authoritative.
		expect(await Bun.file(child.artifact).text()).toContain("POSITIVE_FINAL");
		expect(child.deliveries).toHaveLength(1);
		expect(workspace.manager.getAllJobs({ ownerId: PARENT_ID })).toHaveLength(1);
		releasePeer.resolve();
		await child.session.waitForIdle();
		await child.session.waitForIrcReplies();
		await drainParentDeliveries();
		expect(JSON.stringify(child.mock.calls.at(-1)?.context.messages)).toContain("Publish the follow-up");
		expect(await Bun.file(child.artifact).text()).toContain("NEGATIVE_FINAL");
		expect(child.deliveries.filter(text => text.includes("NEGATIVE_FINAL"))).toHaveLength(1);
		expect(
			workspace.manager.getAllJobs({ ownerId: PARENT_ID }).filter(job => job.resultText?.includes("NEGATIVE_FINAL")),
		).toHaveLength(1);
		const peerOnly = await bus.send({ from: "Peer", to: AGENT_ID, body: "One more check?" });
		expect(peerOnly.outcome).toBe("woken");
		await child.session.waitForIdle();
		await child.session.waitForIrcReplies();
		await workspace.manager.waitForOwnerJobs(PARENT_ID);
		expect(await Bun.file(child.artifact).text()).toContain("NEGATIVE_FINAL");
		expect(child.deliveries).toHaveLength(2);
		expect(workspace.manager.getAllJobs({ ownerId: PARENT_ID })).toHaveLength(2);
	} finally {
		releasePeer.resolve();
		child.close();
	}
}, 15_000);

it.each([false, true])(
	"publishes an advisor-started report only with parent input (%s)",
	async parentSends => {
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const request = "Parent asks for a revised result.";
		const revised = "REVISED_FINAL";
		const advisorOnly = "ADVISOR_ONLY_FINAL";
		let calls = 0;
		const child = await spawnKeptAliveChild({
			structured: false,
			enableIrc: true,
			handler: async ({ messages }) => {
				if (++calls === 1) return { content: ["INITIAL_FINAL"] };
				if (calls === 2) {
					started.resolve();
					await release.promise;
				}
				return { content: [JSON.stringify(messages).includes(request) ? revised : advisorOnly] };
			},
		});
		const turn = child.session.sendCustomMessage(
			{ customType: "advisor", content: "Blocker: revise the report.", display: true, attribution: "agent" },
			{ deliverAs: "steer", triggerTurn: true },
		);
		try {
			await started.promise;
			if (parentSends) {
				const parent = await IrcBus.global().send({ from: PARENT_ID, to: AGENT_ID, body: request });
				expect(parent.outcome).toBe("injected");
			}
			release.resolve();
			await turn;
			await child.session.waitForTurnObservations();
			await drainParentDeliveries();

			expect(child.session.getLastAssistantMessage()?.content).toContainEqual({
				type: "text",
				text: parentSends ? revised : advisorOnly,
			});
			expect(child.deliveries).toHaveLength(parentSends ? 1 : 0);
			if (parentSends) expect(child.deliveries[0]).toContain(revised);
			expect(await Bun.file(child.artifact).text()).toBe(parentSends ? revised : "INITIAL_FINAL");
		} finally {
			release.resolve();
			await turn.catch(() => {});
			child.close();
		}
	},
	15_000,
);

for (const source of ["queued steering", "async completion"] as const) {
	it(`publishes a consumed parent injection during ${source}`, async () => {
		const continuationStarted = Promise.withResolvers<void>();
		const peerOnlySeen = Promise.withResolvers<void>();
		const releaseContinuation = Promise.withResolvers<void>();
		let request = 0;
		const child = await spawnKeptAliveChild({
			structured: false,
			enableIrc: true,
			handler: async () => {
				request++;
				if (request === 1) return { content: ["INITIAL_FINAL"] };
				if (request === 2) {
					continuationStarted.resolve();
					await releaseContinuation.promise;
					return { content: ["INTERMEDIATE_FINAL"] };
				}
				if (request === 4) peerOnlySeen.resolve();
				return { content: [request === 3 ? "PARENT_FRESH_FINAL" : "PEER_ONLY_FINAL"] };
			},
		});
		try {
			if (source === "queued steering") {
				await child.session.steer("Continue the task", undefined, { attribution: "agent" });
			} else {
				workspace.manager.register("bash", "child-owned work", async () => "work complete", {
					ownerId: AGENT_ID,
					agentId: AGENT_ID,
				});
			}
			await continuationStarted.promise;
			const parent = await IrcBus.global().send({ from: PARENT_ID, to: AGENT_ID, body: "Publish fresh result" });
			expect(parent.outcome).toBe("injected");
			expect(await Bun.file(child.artifact).text()).toContain("INITIAL_FINAL");
			releaseContinuation.resolve();
			await child.session.waitForRunEnd();
			await child.session.waitForIrcReplies();
			await drainParentDeliveries();
			expect(JSON.stringify(child.mock.calls.at(-1)?.context.messages)).toContain("Publish fresh result");
			expect(await Bun.file(child.artifact).text()).toContain("PARENT_FRESH_FINAL");
			expect(child.deliveries.filter(text => text.includes("PARENT_FRESH_FINAL"))).toHaveLength(1);
			expect(
				workspace.manager
					.getAllJobs({ ownerId: PARENT_ID })
					.filter(job => job.resultText?.includes("PARENT_FRESH_FINAL")),
			).toHaveLength(1);
			if (source === "queued steering") {
				await child.session.steer("Continue without parent input", undefined, { attribution: "agent" });
				await peerOnlySeen.promise;
				await child.session.waitForIdle();
				await child.session.waitForIrcReplies();
				expect(await Bun.file(child.artifact).text()).toContain("PARENT_FRESH_FINAL");
				expect(child.deliveries).toHaveLength(1);
			}
		} finally {
			releaseContinuation.resolve();
			child.close();
		}
	}, 15_000);
}

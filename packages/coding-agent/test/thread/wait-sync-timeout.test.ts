import { afterEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { AsyncJobManager } from "../../src/async/job-manager";
import { ModelRegistry } from "../../src/config/model-registry";
import { Settings } from "../../src/config/settings";
import { IrcBus } from "../../src/irc/bus";
import { AgentRegistry } from "../../src/registry/agent-registry";
import { AgentSession } from "../../src/session/agent-session";
import { AuthStorage } from "../../src/session/auth-storage";
import { convertToLlm } from "../../src/session/messages";
import { SessionManager } from "../../src/session/session-manager";
import type { ThreadService, WorkerPeer } from "../../src/thread/services";
import { agentsThreadService } from "../../src/thread/services/agents";
import { asyncJobsThreadService } from "../../src/thread/services/async-jobs";
import { identityThreadService } from "../../src/thread/services/identity";
import type { WaitProbe } from "../fixtures/wait-progress-worker";
import { spawnLinkedWorker, useAgentGlobals, waitFor } from "../helpers/t-coding-agen-34";

/** Main-side view of the fixture's probe: every call is async across the link. */
type Probe = (...args: Parameters<WaitProbe>) => Promise<unknown>;

interface Started {
	worker: Worker;
	peer: WorkerPeer;
	probe: Probe;
	/** Rejects once the worker reports an uncaught error. */
	crashed: Promise<never>;
}

/** Longer than the fixture's `SYNC_TIMEOUT_MS` plus the wait card's 500 ms progress coalescing, with slack for a loaded host. */
const MAIN_STALL_MS = 3_000;

/** Main-side halves of the services the fixture installs, in its order. */
const SERVICES: readonly ThreadService[] = [identityThreadService, agentsThreadService, asyncJobsThreadService];

const cleanups = useAgentGlobals();
const started: Array<Pick<Started, "worker" | "peer">> = [];
const managers: AsyncJobManager[] = [];

afterEach(async () => {
	vi.restoreAllMocks();
	for (const manager of managers.splice(0)) await manager.dispose({ timeoutMs: 100 });
	for (const { worker, peer } of started.splice(0)) {
		for (const service of SERVICES) service.onWorkerExit?.(peer, "test end");
		peer.link.close("test end");
		worker.terminate();
	}
});

/** Start the fixture worker; with `agents`, its registry, lifecycle and IRC bus are main's. */
async function startWorker({ agents = false } = {}): Promise<Started> {
	const { worker, link } = await spawnLinkedWorker(
		new URL("../fixtures/wait-progress-worker.ts", import.meta.url),
		"main↔w1",
	);
	const crash = Promise.withResolvers<never>();
	crash.promise.catch(() => {});
	worker.addEventListener("error", event => crash.reject(new Error(`worker crashed: ${event.message}`)));
	const peer: WorkerPeer = { threadId: "w1", link };
	started.push({ worker, peer });
	for (const service of SERVICES) service.installMain?.(peer);
	let probe: Probe | undefined;
	await link.call("boot", {
		...(agents ? { agents: agentsThreadService.globals?.(peer) } : {}),
		probe: (registered: Probe) => {
			probe = registered;
		},
	});
	if (!probe) throw new Error("fixture did not register its probe");
	return { worker, peer, probe, crashed: crash.promise };
}

/** A real main-thread session for `id` on a mock model, which answers once `turn` settles. */
async function mainSession(id: string, turn?: Promise<void>, asyncJobManager?: AsyncJobManager): Promise<AgentSession> {
	const model = getBundledModel("anthropic", "claude-sonnet-4-5");
	if (!model) throw new Error("bundled model missing");
	const mock = createMockModel({
		handler: async () => {
			await turn;
			return { content: ["Done"] };
		},
	});
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model, systemPrompt: ["Test"], tools: [] },
		convertToLlm,
		streamFn: mock.stream,
	});
	const authStorage = await AuthStorage.create(":memory:");
	authStorage.keys.setRuntime("anthropic", "test-key");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: new ModelRegistry(authStorage),
		asyncJobManager,
		agentId: id,
	});
	cleanups.push(async () => {
		await session.dispose();
		authStorage.close();
	});
	return session;
}

describe("wait on a worker", () => {
	it("shows a peer's wait in the worker's proc listing even without an owned job", async () => {
		const { probe, crashed } = await startWorker({ agents: true });
		const registry = AgentRegistry.global();
		const turn = Promise.withResolvers<void>();
		const session = await mainSession("Peer", turn.promise);
		registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session, status: "running" });
		const prompting = session.prompt("status?");
		const release = registry.awaits.hold("Peer", ["Worker"], { interruptible: true, message: true });
		try {
			await waitFor(() => session.isStreaming);
			const listing = await Promise.race([probe("proc"), crashed]);
			expect(listing).toMatch(/Peer .*waiting on Worker for /);
		} finally {
			release();
			turn.resolve();
			await prompting;
		}
	});

	it(
		"keeps the worker and finishes the wait when main answers a progress tick's job read late",
		async () => {
			const manager = new AsyncJobManager({});
			managers.push(manager);
			const { probe, crashed } = await startWorker();
			const finish = Promise.withResolvers<string>();
			let report: ((text: string) => Promise<void>) | undefined;
			manager.register(
				"bash",
				"build",
				async ({ reportProgress }) => {
					report = reportProgress;
					return finish.promise;
				},
				{ ownerId: "Worker" },
			);

			const waited = probe("wait", manager);
			await Promise.race([probe("awaitFirstUpdate"), crashed]);
			// The job's progress reaches the worker's listener, which schedules the wait card's next tick.
			if (!report) throw new Error("the job did not start");
			await report("halfway");
			// Main stalls (a host disk stall holds it in the kernel) past the worker's sync deadline while that
			// tick reads the job's row from main. Only a real block of this thread starves the worker's sync
			// call; no fake clock reaches the other thread.
			Bun.sleepSync(MAIN_STALL_MS);
			finish.resolve("build done");

			expect(await Promise.race([waited, crashed])).toContain("build done");
		},
		MAIN_STALL_MS + 10_000,
	);

	it(
		"keeps a reply wait when main answers the reply check after an asked agent's turn late, so a later change ends it",
		async () => {
			const { peer, probe, crashed } = await startWorker({ agents: true });
			const registry = AgentRegistry.global();
			const peerSession = await mainSession("Peer");
			registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peerSession, status: "running" });
			// `Peer` holds the question `Worker` asked for a turn of its own, so it can still answer.
			let holdsQuestion = true;
			vi.spyOn(peerSession, "hasQueuedIrcFrom").mockImplementation(() => holdsQuestion);
			IrcBus.global().park({ from: "Worker", to: "Peer", body: "which codeword?" });
			// When `Peer`'s turn ends, the worker's wait asks main for its pending replies, then re-checks through
			// sync reads of main's registry and bus. Main stalls right after it answers that call, before the reads.
			let stalled = false;
			vi.spyOn(peerSession, "waitForIrcReplies").mockImplementation(() => {
				const settled = Promise.resolve();
				if (!stalled) {
					stalled = true;
					// Runs after the reply to this call has been posted to the worker.
					void settled.then(() => queueMicrotask(() => Bun.sleepSync(MAIN_STALL_MS)));
				}
				return settled;
			});

			const waited = probe("replyWait");
			await Promise.race([waitFor(() => registry.awaits.blocksOn("Worker", "Peer", 0)), crashed]);
			await peerSession.prompt("status?");
			await Promise.race([waitFor(() => stalled), crashed]);
			// A round trip: the worker has finished the check it ran during the stall.
			await Promise.race([peer.link.call("ping", 1), crashed]);
			// `Peer` drops the question without answering and starts waiting on someone else: that change must end the wait.
			holdsQuestion = false;
			registry.awaits.hold("Peer", ["Other"], { interruptible: true });

			expect(await Promise.race([waited, crashed])).toContain("`Peer` finished its turn without replying");
		},
		MAIN_STALL_MS + 10_000,
	);

	it("ends a reply wait once the agent asked on main ends its turn without an answer, though a job holds its run open", async () => {
		const manager = new AsyncJobManager({});
		managers.push(manager);
		const build = Promise.withResolvers<string>();
		manager.register("bash", "build", () => build.promise, { ownerId: "Peer" });
		const { probe, crashed } = await startWorker({ agents: true });
		const registry = AgentRegistry.global();
		const turn = Promise.withResolvers<void>();
		const peerSession = await mainSession("Peer", turn.promise, manager);
		registry.register({ id: "Peer", displayName: "Peer", kind: "sub", session: peerSession, status: "running" });
		IrcBus.global().park({ from: "Worker", to: "Peer", body: "which codeword?" });
		const prompting = peerSession.prompt("status?");
		await waitFor(() => peerSession.isStreaming);

		const waited = probe("replyWait");
		await Promise.race([waitFor(() => registry.awaits.blocksOn("Worker", "Peer", 0)), crashed]);
		turn.resolve();
		await prompting;

		expect(await Promise.race([waited, crashed])).toContain("`Peer` finished its turn without replying");
		expect(peerSession.isRunActive).toBe(true);
		build.resolve("built");
	});
});

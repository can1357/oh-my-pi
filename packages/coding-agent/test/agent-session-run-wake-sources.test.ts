/** A run stays open while a child agent or a job of its own can still wake it and ends on its own once nothing can. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { ASYNC_RESULT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { TAN_RESULT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/transcript/messages";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession run held open by a child agent or an owned job", () => {
	const harness = useSessionHarness();
	let registry: AgentRegistry;
	let session: AgentSession;
	let runEvents: string[];
	let runStates: string[];
	let modelCalls: number;
	/** Holds each model reply until it resolves. */
	let beforeReply: () => Promise<void>;
	let jobs: AsyncJobManager;
	let bus: IrcBus;
	/** Holds and open jobs to release once the test ends. */
	let cleanup: Array<() => void>;

	beforeEach(() => {
		modelCalls = 0;
		beforeReply = async () => {};
		cleanup = [];
		registry = new AgentRegistry();
		bus = new IrcBus(registry);
		IrcBus.installGlobal(bus);
		jobs = new AsyncJobManager({});
		({ session } = harness.create({
			mock: {
				handler: async () => {
					modelCalls++;
					await beforeReply();
					return { content: ["Asked the child; waiting for its reply."] };
				},
			},
			settings: { "todo.enabled": false },
			config: { agentId: "Main", agentRegistry: registry, asyncJobManager: jobs },
		}));
		runEvents = [];
		runStates = [];
		session.subscribe(event => {
			if (event.type === "agent_pause") runEvents.push(`pause:${event.yielded}`);
			if (event.type === "agent_end") runEvents.push("end");
		});
		session.subscribeRunState(state => runStates.push(state));
	});

	afterEach(() => {
		for (const release of cleanup) release();
		IrcBus.resetGlobalForTests();
	});

	/** A child of Main whose own run is open (peer-woken: no job tracks it). */
	function registerRunningChild(id = "Child"): void {
		// Only the run-open corroboration `registry.isRunning` reads matters here.
		const childSession = { runStartedAt: Date.now() } as unknown as AgentSessionHandle;
		registry.register({ id, displayName: id, kind: "sub", parentId: "Main", session: childSession });
	}

	/** `Child` waits on Main (for its next message unless `message: false`), released after the test. */
	function childAwaitsMain(message = true): void {
		cleanup.push(registry.awaits.hold("Child", ["Main"], { interruptible: true, message }));
	}

	/**
	 * The incident's exchange: `Child` asks Main, Main promises a later answer, and `Child` waits
	 * for it. Recorded on the bus without a delivery: the test drives Main's turns itself.
	 */
	function childAwaitsPromise(): void {
		bus.park({ from: "Child", to: "Main", body: "gate please" });
		bus.park({ from: "Main", to: "Child", body: "accepted; it starts once the running gate ends", progress: true });
		childAwaitsMain();
	}

	/** A job of Main's that stays running until the test ends. */
	function registerOpenJob(type: "task" | "bash", label: string, options: { id?: string; agentId?: string }): string {
		const run = Promise.withResolvers<string>();
		cleanup.push(() => run.resolve("done"));
		return jobs.register(type, label, () => run.promise, { ownerId: "Main", ...options });
	}

	async function promptUntilIdle(text: string): Promise<void> {
		await session.prompt(text);
		await session.waitForIdle();
		await Promise.resolve();
	}

	/** Texts of the stall guard's notices in Main's transcript. */
	function stallNotices(): string[] {
		return session.messages.flatMap(message => {
			if (message.role !== "developer") return [];
			const texts =
				typeof message.content === "string"
					? [message.content]
					: message.content.flatMap(part => (part.type === "text" ? [part.text] : []));
			return texts.filter(text => text.includes("blocked on you"));
		});
	}

	it("pauses while the child runs and ends once the child stops without replying", async () => {
		registerRunningChild();
		await promptUntilIdle("Ask the child, then wait");

		expect(runEvents).toEqual(["pause:true"]);
		expect(runStates).toEqual(["running"]);
		expect(session.isRunActive).toBe(true);
		expect(session.wakeSources?.agents).toEqual(["Child"]);

		// The child's run ends without a message to Main: nothing can wake Main's run any more.
		registry.setStatus("Child", "idle");
		await session.waitForRunEnd();

		expect(runEvents).toEqual(["pause:true", "end"]);
		expect(runStates).toEqual(["running", "idle"]);
		expect(session.isRunActive).toBe(false);
	});

	it("names a waiting child only once nothing else can wake Main", async () => {
		registerRunningChild();
		registerRunningChild("Runner");
		childAwaitsMain();
		await promptUntilIdle("Ask the child, then wait");
		expect(modelCalls).toBe(1);
		expect(session.wakeSources?.agents).toEqual(["Runner"]);

		// The other child stops without writing: the paused run now has nothing to wait on.
		registry.setStatus("Runner", "idle");
		await session.waitForRunEnd();

		expect(modelCalls).toBe(2);
		const [notice, ...rest] = stallNotices();
		expect(rest).toEqual([]);
		expect(notice).toContain("`Child`");
		expect(notice).toContain("waiting for your next message");
		expect(runEvents).toEqual(["pause:true", "end"]);
	});

	it("names children that wait on each other in a ring and on Main once no other child can wake it", async () => {
		const ring = ["A", "B", "C"];
		for (const [i, id] of ring.entries()) {
			registerRunningChild(id);
			// A reply wait of a subagent ends on a message from the peer it asked or from its parent.
			const awaited = [ring[(i + 1) % ring.length]!, "Main"];
			cleanup.push(registry.awaits.hold(id, awaited, { interruptible: true, message: true }));
		}
		await promptUntilIdle("Hand out the work, then wait");

		expect(modelCalls).toBe(2);
		const [notice, ...rest] = stallNotices();
		expect(rest).toEqual([]);
		for (const id of ring) expect(notice).toContain(`\`${id}\``);
	});

	it("does not let Main silently end a turn while a child waits on its promise and nothing wakes it", async () => {
		registerRunningChild();
		// Main's only job is the child's own task, which cannot finish while the child waits on Main.
		registerOpenJob("task", "Child", { id: "Child", agentId: "Child" });
		childAwaitsPromise();
		await promptUntilIdle("Promise the child its gate run, then stop");

		expect(modelCalls).toBe(2);
		const [notice, ...rest] = stallNotices();
		expect(rest).toEqual([]);
		expect(notice).toContain("`Child`");
		expect(notice).toContain('asked "gate please"');
		expect(notice).toContain('you promised "accepted; it starts once the running gate ends"');
		// Ignoring the notice leaves Main paused on the child's job, with nothing that wakes it.
		expect(runEvents).toEqual(["pause:false", "pause:true"]);
		expect(session.hasPendingWake).toBe(false);

		// The same unanswered ask never draws a second notice.
		await promptUntilIdle("Anything else?");
		expect(modelCalls).toBe(3);
		expect(stallNotices()).toHaveLength(1);
	});

	it("names no waiter while a job of Main's own will wake it", async () => {
		registerRunningChild();
		const gateJob = registerOpenJob("bash", "run the gate", {});
		childAwaitsPromise();
		await promptUntilIdle("Promise the child its gate run, then stop");

		expect(modelCalls).toBe(1);
		expect(stallNotices()).toEqual([]);
		expect(session.wakeSources?.jobs).toEqual([gateJob]);
		expect(session.hasPendingWake).toBe(true);
	});

	/**
	 * A `/tan` of Main's as its controller sets it up: the clone joins the registry as Main's
	 * running child, and a job carrying the user's request runs it. The returned function ends
	 * it as the job body does: the clone parks, then the job settles with its report.
	 */
	function startTangent(): (report: string) => void {
		registerRunningChild("tan-also");
		const run = Promise.withResolvers<string>();
		cleanup.push(() => run.resolve("done"));
		jobs.register("task", "/tan also check the deploy host", () => run.promise, {
			ownerId: "Main",
			agentId: "tan-also",
			request: "also check the deploy host",
		});
		return report => {
			registry.setStatus("tan-also", "parked");
			run.resolve(report);
		};
	}

	/** Main's jobs have settled, every delivery for them has resolved, and the session is quiet again. */
	async function settleOwnedJobs(): Promise<void> {
		await jobs.waitForOwnerJobs("Main");
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: "Main" } });
		await session.waitForIdle();
		await Promise.resolve();
	}

	it("ends Main's run while a tangent and its clone keep running", async () => {
		startTangent();
		await promptUntilIdle("Do the work");

		// The tangent is the user's work: neither its job nor its clone can resume this run.
		expect(session.wakeSources).toBeUndefined();
		expect(session.isRunActive).toBe(false);
		expect(runEvents).toEqual(["end"]);
		expect(runStates).toEqual(["running", "idle"]);
	});

	it("keeps the answer to a message the user sent a finished tangent out of Main: no turn, no result", async () => {
		const finishTangent = startTangent();
		await promptUntilIdle("Do the work");
		finishTangent("Deploy host is healthy.");
		await settleOwnedJobs();

		// The user messaged the parked tangent; its turn's answer comes back as a job of Main's.
		jobs.publishCompleted(
			"task",
			"tan-also",
			{ text: "The disk is 40% full." },
			{ id: "tan-also", agentId: "tan-also", ownerId: "Main" },
		);
		await settleOwnedJobs();

		expect(modelCalls).toBe(1);
		expect(session.isRunActive).toBe(false);
		const results = session.messages.filter(
			message => message.role === "custom" && message.customType === ASYNC_RESULT_MESSAGE_TYPE,
		);
		expect(results).toEqual([]);
	});

	it("leaves a finished tangent's breadcrumb and record without a turn or a reopened run", async () => {
		const finishTangent = startTangent();
		await promptUntilIdle("Do the work");
		await promptUntilIdle("commit");

		finishTangent("Deploy host is healthy.");
		await settleOwnedJobs();

		expect(modelCalls).toBe(2);
		expect(session.isRunActive).toBe(false);
		expect(runEvents).toEqual(["end", "end"]);
		expect(runStates).toEqual(["running", "idle", "running", "idle"]);
		const rows = session.messages.flatMap(message =>
			message.role === "custom" && message.customType === TAN_RESULT_MESSAGE_TYPE
				? [{ shown: message.display, inContext: message.excludeFromContext !== true }]
				: [],
		);
		// The user's breadcrumb, kept from the model, then the model's hidden record.
		expect(rows).toEqual([
			{ shown: true, inContext: false },
			{ shown: false, inContext: true },
		]);
	});

	it("draws and saves a tangent that finishes mid-run at once, without a word to the model", async () => {
		const replying = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		cleanup.push(() => release.resolve());
		beforeReply = () => {
			replying.resolve();
			return release.promise;
		};
		const drawn: unknown[] = [];
		session.subscribe(event => {
			if (event.type === "message_end" && event.message.role === "custom" && event.message.display)
				drawn.push(event.message.details);
		});
		const saved = () =>
			session.sessionManager
				.getBranch()
				.flatMap(entry =>
					entry.type === "custom_message" && entry.customType === TAN_RESULT_MESSAGE_TYPE && entry.display
						? [entry.details]
						: [],
				);
		const finishTangent = startTangent();
		const run = session.prompt("Do the work");
		await replying.promise;
		finishTangent("Deploy host is healthy.");
		await jobs.waitForOwnerJobs("Main");
		await jobs.drainDeliveries({ timeoutMs: 1_000, filter: { ownerId: "Main" } });

		const card = expect.objectContaining({ agentId: "tan-also", report: "Deploy host is healthy." });
		expect(session.isStreaming).toBe(true);
		expect(drawn).toEqual([card]);
		expect(saved()).toEqual([card]);

		release.resolve();
		await run;
		await session.waitForIdle();
		// The run's end draws it no second time, and the card starts no turn.
		expect(drawn).toEqual([card]);
		expect(saved()).toEqual([card]);
		expect(modelCalls).toBe(1);
	});

	it("pauses on a job of Main's own and resumes once its result is delivered", async () => {
		const gate = Promise.withResolvers<string>();
		const gateJob = jobs.register("bash", "run the gate", () => gate.promise, { ownerId: "Main" });
		// A tangent running beside it stays out of what the run waits on.
		startTangent();
		await promptUntilIdle("Start the gate, then stop");

		expect(runEvents).toEqual(["pause:true"]);
		expect(session.isRunActive).toBe(true);
		expect(session.wakeSources).toEqual({ jobs: [gateJob], agents: [], queued: false });

		gate.resolve("gate: ALL GREEN");
		await jobs.waitForOwnerJobs("Main", { excludeSuppressed: true });
		// The delivery resolves when the turn it wakes takes the result.
		await jobs.drainDeliveries({ filter: { ownerId: "Main" } });
		await session.waitForRunEnd();

		// The result started the turn that resumed the run, and nothing is left to wait on.
		expect(modelCalls).toBe(2);
		const results = session.messages.filter(
			message => message.role === "custom" && message.customType === ASYNC_RESULT_MESSAGE_TYPE,
		);
		expect(JSON.stringify(results)).toContain("gate: ALL GREEN");
		expect(session.isRunActive).toBe(false);
		expect(runEvents).toEqual(["pause:true", "end"]);
		expect(runStates).toEqual(["running", "idle"]);
	});

	it("ends the paused run when the job it waited on is cancelled", async () => {
		const gate = Promise.withResolvers<string>();
		const gateJob = jobs.register(
			"bash",
			"run the gate",
			({ signal }) => {
				signal.addEventListener("abort", () => gate.reject(new Error("cancelled")), { once: true });
				return gate.promise;
			},
			{ ownerId: "Main" },
		);
		await promptUntilIdle("Start the gate, then stop");
		expect(session.wakeSources?.jobs).toEqual([gateJob]);

		// A cancelled job delivers nothing: no result will wake the run.
		jobs.cancel(gateJob);
		await settleOwnedJobs();

		expect(modelCalls).toBe(1);
		expect(session.isRunActive).toBe(false);
		expect(runEvents).toEqual(["pause:true", "end"]);
	});

	it("ends the paused run when the shell job it waited on is retired", async () => {
		const run = Promise.withResolvers<string>();
		cleanup.push(() => run.resolve("done"));
		const server = jobs.register("bash", "bun run dev", () => run.promise, {
			ownerId: "Main",
			origin: "shellChild",
		});
		const generation = jobs.getJob(server)?.generation;
		if (generation === undefined) throw new Error("Expected the job row");
		await promptUntilIdle("Start the server, then stop");
		expect(session.wakeSources?.jobs).toEqual([server]);

		// A retired row never settles: nothing else would tell the run its job is gone.
		jobs.retireShellJob(server, generation);
		await session.waitForIdle();
		await Promise.resolve();

		expect(modelCalls).toBe(1);
		expect(session.isRunActive).toBe(false);
		expect(runEvents).toEqual(["pause:true", "end"]);
	});

	it("does not wait for a child that is itself blocked until Main acts", async () => {
		registerRunningChild();
		childAwaitsMain(false);
		await session.prompt("Ask the child, then wait");
		await session.waitForRunEnd();

		expect(runEvents).toEqual(["end"]);
		expect(runStates).toEqual(["running", "idle"]);
	});
});

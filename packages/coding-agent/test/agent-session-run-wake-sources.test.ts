/** A run stays open while a child agent can still wake it and ends on its own once nothing can. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { IrcBus } from "@oh-my-pi/pi-coding-agent/irc/bus";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionHandle } from "@oh-my-pi/pi-coding-agent/session/agent-session-handle";
import { useSessionHarness } from "./helpers/agent-session-8";

describe("AgentSession run held open by a child agent", () => {
	const harness = useSessionHarness();
	let registry: AgentRegistry;
	let session: AgentSession;
	let runEvents: string[];
	let runStates: string[];
	let modelCalls: number;
	let jobs: AsyncJobManager;
	let bus: IrcBus;
	/** Holds and open jobs to release once the test ends. */
	let cleanup: Array<() => void>;

	beforeEach(() => {
		modelCalls = 0;
		cleanup = [];
		registry = new AgentRegistry();
		bus = new IrcBus(registry);
		IrcBus.installGlobal(bus);
		jobs = new AsyncJobManager({});
		({ session } = harness.create({
			mock: {
				handler: () => {
					modelCalls++;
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

	it("does not wait for a child that is itself blocked until Main acts", async () => {
		registerRunningChild();
		childAwaitsMain(false);
		await session.prompt("Ask the child, then wait");
		await session.waitForRunEnd();

		expect(runEvents).toEqual(["end"]);
		expect(runStates).toEqual(["running", "idle"]);
	});
});

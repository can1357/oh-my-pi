/** The cards of running tangents, fed from real sessions and jobs. */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { setImmediate } from "node:timers/promises";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async/job-manager";
import { TangentFeed } from "@oh-my-pi/pi-coding-agent/modes/tangents";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { TangentsModel } from "../../src/ui/dock/tangents";
import { useSessionHarness } from "../helpers/agent-session-8";

describe("TangentFeed", () => {
	const harness = useSessionHarness();
	let tangent: AgentSession;
	let feed: TangentFeed;
	let model: TangentsModel;
	/** The tangent's model call under way; `release` lets it answer. */
	let replying: PromiseWithResolvers<void>;
	let release: PromiseWithResolvers<void>;

	beforeEach(async () => {
		AgentRegistry.resetGlobalForTests();
		replying = Promise.withResolvers<void>();
		release = Promise.withResolvers<void>();
		({ session: tangent } = harness.create({
			mock: {
				handler: async () => {
					replying.resolve();
					await release.promise;
					return { content: ["On it."] };
				},
			},
			config: { agentId: "HostCheck" },
		}));
		AgentRegistry.global().register({
			id: "HostCheck",
			displayName: "tan",
			kind: "sub",
			parentId: "Main",
			session: tangent,
			status: "idle",
		});
		// Its `/tan` job is done.
		const jobs = new AsyncJobManager({});
		const jobId = jobs.register("task", "/tan check the host", async () => "Host is healthy.", {
			agentId: "HostCheck",
			request: "check the host",
		});
		await jobs.getJob(jobId)?.promise;
		model = new TangentsModel();
		feed = new TangentFeed(
			{
				jobs: () => jobs,
				observers: { getSession: () => undefined },
				revive: async () => tangent,
				send: async (_id, text) => {
					void tangent.prompt(text);
				},
				open: () => {},
				cancelJob: () => {},
				trayAct: () => {},
				record: () => {},
				copy: () => {},
			},
			model,
		);
		feed.refresh();
	});

	afterEach(() => {
		release.resolve();
		feed.dispose();
		AgentRegistry.resetGlobalForTests();
	});

	/** What the tangent's running cards say it was asked. */
	const asked = (): string[] => {
		feed.refresh();
		return model.cards.peek().map(card => card.work);
	};
	/** The tangent asked its model: the run has started, and the message that started it was announced. */
	const underWay = async (): Promise<void> => {
		await replying.promise;
		await setImmediate();
	};
	const messageFrom = (from: string, body: string) =>
		tangent.deliverIrcMessage({ id: `${from}-1`, from, to: "HostCheck", body, ts: Date.now() });

	it("shows the message that woke a finished tangent, and drops it with the run", async () => {
		expect(asked()).toEqual([]);
		await messageFrom("Main", "Now check\nthe disk too");
		await underWay();
		expect(asked()).toEqual(["Now check the disk too"]);

		// A message steered into the run does not replace what it was started for.
		await messageFrom("Peer", "unrelated question");
		expect(asked()).toEqual(["Now check the disk too"]);

		release.resolve();
		await tangent.waitForRunEnd();
		expect(asked()).toEqual([]);
	});

	it("shows the message when the feed first sees the tangent mid-run", async () => {
		feed.dispose();
		await messageFrom("Main", "Check the disk");
		await underWay();
		expect(asked()).toEqual(["Check the disk"]);
	});

	it("shows the user's own message over an earlier agent's", async () => {
		await messageFrom("Main", "Check the disk");
		await underWay();
		release.resolve();
		await tangent.waitForRunEnd();

		replying = Promise.withResolvers<void>();
		release = Promise.withResolvers<void>();
		feed.act("tan.focus", "HostCheck");
		await feed.submit("And the load?");
		await underWay();
		expect(asked()).toEqual(["And the load?"]);
	});
});

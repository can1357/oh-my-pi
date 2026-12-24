/** A subagent's result reaches its parent only once the subagent's transcript is saved. */
import { afterEach, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { attachIrcWakeTurnMonitor, runSubprocess } from "@oh-my-pi/pi-coding-agent/task/executor";
import { executorOptions, useJobManagers, yieldEnd } from "../helpers/Ucodingagen10";
import { fakeSession, mockCreateAgentSession, taskAgent } from "../helpers/ucodingagen9";

const jobManager = useJobManagers();

afterEach(() => {
	vi.restoreAllMocks();
});

function heldRun(signal?: AbortSignal) {
	const save = Promise.withResolvers<void>();
	const asked = Promise.withResolvers<void>();
	const fake = fakeSession({
		onPrompt: session => session.emit(yieldEnd({ report: "done" })),
		extra: {
			waitForSaves: () => {
				asked.resolve();
				return save.promise;
			},
		},
	});
	mockCreateAgentSession(fake.session);
	const outcome = { returned: false };
	const run = runSubprocess(executorOptions("held-save", { signal })).then(result => {
		outcome.returned = true;
		return result;
	});
	return { asked: asked.promise, outcome, run, save };
}

it("holds the result until the transcript is saved", async () => {
	const { asked, outcome, run, save } = heldRun();
	await asked;
	await Bun.sleep(30);
	expect(outcome.returned).toBe(false);
	save.resolve();
	expect((await run).exitCode).toBe(0);
});

it("lets the parent cancel the wait", async () => {
	const cancel = new AbortController();
	const { asked, outcome, run } = heldRun(cancel.signal);
	await asked;
	cancel.abort();
	await run;
	expect(outcome.returned).toBe(true);
});

it("lets the parent cancel the wait of a woken agent's turn", async () => {
	const jobs = jobManager();
	const asked = Promise.withResolvers<void>();
	let observe: ((records: AgentMessage[]) => ((error?: unknown) => Promise<void>) | undefined) | undefined;
	const child = fakeSession({
		extra: {
			asyncJobManager: jobs,
			setIrcWakeTurnObserver: (observer: typeof observe) => {
				observe = observer;
			},
			trackIrcReply: () => {},
			waitForSaves: () => {
				asked.resolve();
				return new Promise<void>(() => {});
			},
		},
	});
	AgentRegistry.global().register({
		id: "Woken",
		displayName: "Woken",
		kind: "sub",
		parentId: "Parent",
		session: child.session,
		status: "idle",
	});
	attachIrcWakeTurnMonitor(child.session, { id: "Woken", agent: taskAgent });
	const finish = observe?.([{ role: "user", content: "more work", timestamp: Date.now() }]);
	child.emit(yieldEnd({ report: "done" }));
	let settled = false;
	void finish?.(undefined).then(() => {
		settled = true;
	});
	await asked.promise;
	const [job] = jobs.getRunningJobs({ ownerId: "Parent" });
	expect(settled).toBe(false);
	jobs.cancel(job!.id);
	await Bun.sleep(30);
	expect(settled).toBe(true);
});

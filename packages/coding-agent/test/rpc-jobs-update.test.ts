import { afterEach, describe, expect, test, vi } from "bun:test";
import type { JobWidgetRegistry } from "@oh-my-pi/pi-coding-agent/job-widgets/types";
import { RpcAsyncJobsEmitter } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-jobs";
import type { RpcAsyncJobsUpdateFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";

type Listener = () => void;

function job(overrides: Partial<AsyncJobSnapshotItem> = {}): AsyncJobSnapshotItem {
	return {
		id: "build",
		type: "bash",
		status: "running",
		label: "bun run build",
		startTime: 1_000,
		...overrides,
	};
}

function harness() {
	const frames: RpcAsyncJobsUpdateFrame[] = [];
	const changeListeners = new Set<Listener>();
	const settleListeners = new Set<Listener>();
	const widgetListeners = new Set<Listener>();
	let tree = {
		running: [] as AsyncJobSnapshotItem[],
		recent: [] as AsyncJobSnapshotItem[],
		rootId: "Main",
		agents: [],
	};
	const widgets = {
		subscribe(listener: Listener) {
			widgetListeners.add(listener);
			return () => widgetListeners.delete(listener);
		},
	} as unknown as JobWidgetRegistry;
	const session = {
		asyncJobManager: {
			widgets,
			onJobsChanged(listener: Listener) {
				changeListeners.add(listener);
				return () => changeListeners.delete(listener);
			},
			onJobSettled(listener: Listener) {
				settleListeners.add(listener);
				return () => settleListeners.delete(listener);
			},
		},
		getAsyncJobTree: () => tree,
	} as unknown as AgentSession;
	const emitter = new RpcAsyncJobsEmitter(session, frame => frames.push(frame));
	return {
		frames,
		emitter,
		changeListeners,
		settleListeners,
		widgetListeners,
		setJobs(running: AsyncJobSnapshotItem[], recent: AsyncJobSnapshotItem[] = []) {
			tree = { running, recent, rootId: "Main", agents: [] };
		},
		jobsChanged() {
			for (const listener of changeListeners) listener();
		},
		jobSettled() {
			for (const listener of settleListeners) listener();
		},
		widgetChanged() {
			for (const listener of widgetListeners) listener();
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("RpcAsyncJobsEmitter", () => {
	test("a started job sends a leading frame and a burst of progress coalesces into one trailing frame", () => {
		vi.useFakeTimers();
		const h = harness();
		h.setJobs([job()]);
		h.jobsChanged();
		expect(h.frames).toHaveLength(1);
		expect(h.frames[0]).toMatchObject({ type: "async_jobs_update", jobs: [{ id: "build", status: "running" }] });

		for (let step = 1; step <= 5; step++) {
			h.setJobs([job({ stage: `step ${step}`, completionPercent: step * 20 })]);
			h.jobsChanged();
		}
		h.jobSettled();
		expect(h.frames).toHaveLength(1);
		vi.advanceTimersByTime(249);
		expect(h.frames).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(h.frames).toHaveLength(2);
		expect(h.frames[1]?.jobs).toEqual([
			expect.objectContaining({ id: "build", status: "running", stage: "step 5", completionPercent: 100 }),
		]);
	});

	test("settling sends the final list once, and a repeated identical list is not resent", () => {
		vi.useFakeTimers();
		const h = harness();
		h.setJobs([job()]);
		h.jobsChanged();
		vi.advanceTimersByTime(300);

		h.setJobs([], [job({ status: "completed", endTime: 2_500 })]);
		h.jobSettled();
		h.jobsChanged();
		vi.advanceTimersByTime(300);
		expect(h.frames).toHaveLength(2);
		expect(h.frames[1]?.jobs).toEqual([
			expect.objectContaining({ id: "build", status: "completed", endTime: 2_500, elapsedMs: 1_500 }),
		]);

		h.jobsChanged();
		vi.advanceTimersByTime(300);
		expect(h.frames).toHaveLength(2);
	});

	test("a widget change sends a frame even when the job rows did not change", () => {
		vi.useFakeTimers();
		const h = harness();
		h.setJobs([job({ caption: "old" })]);
		h.jobsChanged();
		expect(h.frames).toHaveLength(1);
		vi.advanceTimersByTime(300);

		h.setJobs([job({ caption: "new" })]);
		h.widgetChanged();
		vi.advanceTimersByTime(300);
		expect(h.frames).toHaveLength(2);
		expect(h.frames[1]?.jobs[0]).toMatchObject({ caption: "new" });

		h.widgetChanged();
		vi.advanceTimersByTime(300);
		expect(h.frames).toHaveLength(3);
	});

	test("dispose drops a pending frame and unsubscribes every listener", () => {
		vi.useFakeTimers();
		const h = harness();
		h.setJobs([job()]);
		h.jobsChanged();
		h.setJobs([job({ stage: "changed" })]);
		h.jobsChanged();
		expect(h.frames).toHaveLength(1);
		expect(h.changeListeners.size).toBe(1);
		expect(h.settleListeners.size).toBe(1);
		expect(h.widgetListeners.size).toBe(1);

		h.emitter.dispose();
		expect(h.changeListeners.size).toBe(0);
		expect(h.settleListeners.size).toBe(0);
		expect(h.widgetListeners.size).toBe(0);
		vi.advanceTimersByTime(1_000);
		expect(h.frames).toHaveLength(1);

		h.jobsChanged();
		h.jobSettled();
		h.widgetChanged();
		vi.advanceTimersByTime(1_000);
		expect(h.frames).toHaveLength(1);
	});
});

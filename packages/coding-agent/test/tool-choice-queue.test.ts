import { describe, expect, it } from "bun:test";
import {
	type RejectInfo,
	type ResolveInfo,
	ToolChoiceQueue,
} from "@oh-my-pi/pi-coding-agent/session/tool-choice-queue";

const forced = { type: "tool", name: "write" } as const;
const read = { type: "tool", name: "read" } as const;

describe("ToolChoiceQueue", () => {
	it("resolves the in-flight choice and consumes its label only once", () => {
		const q = new ToolChoiceQueue();
		const resolved: ResolveInfo[] = [];
		expect(q.hasInFlight).toBe(false);
		q.pushOnce(forced, { label: "write", onResolved: info => resolved.push(info) });
		expect(q.nextToolChoice()).toEqual(forced);
		expect(q.hasInFlight).toBe(true);
		q.resolve();
		expect(q.hasInFlight).toBe(false);
		expect(resolved).toEqual([{ choice: forced }]);
		expect(q.consumeLastServedLabel()).toBe("write");
		expect(q.consumeLastServedLabel()).toBeUndefined();
	});

	it("replays an aborted yield and keeps the sequence and rejection callback", () => {
		const q = new ToolChoiceQueue();
		const rejected: RejectInfo[] = [];
		q.pushSequence([forced, "none"], {
			label: "review",
			onRejected: info => {
				rejected.push(info);
				return "requeue";
			},
		});
		for (let attempt = 0; attempt < 2; attempt++) {
			expect(q.nextToolChoice()).toEqual(forced);
			q.reject("aborted");
		}
		expect(rejected).toEqual(Array(2).fill({ choice: forced, reason: "aborted" }));
		expect(q.nextToolChoice()).toEqual(forced);
		q.resolve();
		expect(q.nextToolChoice()).toBe("none");
		q.resolve();
		expect(q.nextToolChoice()).toBeUndefined();
	});

	it.each([
		["drop", false, "none"],
		["drop_sequence", false, read],
		["drop_sequence", true, read],
	] as const)("rejects with %s (replayed=%s)", (action, replay, next) => {
		const q = new ToolChoiceQueue();
		q.pushSequence([forced, "none"], {
			label: "review",
			onRejected: info => (replay && info.reason === "aborted" ? "requeue" : action),
		});
		q.pushOnce(read, { label: "later" });
		expect(q.nextToolChoice()).toEqual(forced);
		if (replay) {
			q.reject("aborted");
			expect(q.nextToolChoice()).toEqual(forced);
		}
		q.reject("unavailable");
		expect(q.nextToolChoice()).toEqual(next);
	});

	it.each([false, true])("removes only one label (in flight=%s)", inFlight => {
		const q = new ToolChoiceQueue();
		const rejected: RejectInfo[] = [];
		q.pushOnce(forced, {
			label: "write",
			onRejected: info => {
				rejected.push(info);
				return "drop";
			},
		});
		q.pushOnce(read, { label: "later" });
		if (inFlight) q.nextToolChoice();
		q.removeByLabel("write");
		expect(q.hasInFlight).toBe(false);
		if (inFlight) expect(rejected).toEqual([{ choice: forced, reason: "removed" }]);
		expect(q.nextToolChoice()).toEqual(read);
	});

	it("clears queued and in-flight choices despite a requeue request", () => {
		const q = new ToolChoiceQueue();
		const rejected: RejectInfo[] = [];
		q.pushSequence([forced, "none"], {
			label: "review",
			onRejected: info => {
				rejected.push(info);
				return "requeue";
			},
		});
		q.nextToolChoice();
		q.clear();
		expect(rejected).toEqual([{ choice: forced, reason: "cleared" }]);
		expect(q.nextToolChoice()).toBeUndefined();
	});

	it("keeps the invoker through replay and resolves only after invocation", async () => {
		const q = new ToolChoiceQueue();
		const rejected: RejectInfo[] = [];
		const resolved: ResolveInfo[] = [];
		q.pushOnce(forced, {
			label: "pending",
			onRejected: info => {
				rejected.push(info);
				return "requeue";
			},
			onResolved: info => resolved.push(info),
			onInvoked: async input => ({ received: input }),
		});
		expect(q.peekInFlightInvoker()).toBeUndefined();
		q.nextToolChoice();
		q.resolve();
		expect(rejected).toEqual([{ choice: forced, reason: "not_invoked" }]);
		expect(resolved).toEqual([]);
		expect(q.nextToolChoice()).toEqual(forced);
		expect(await q.peekInFlightInvoker()?.({ action: "apply" })).toEqual({ received: { action: "apply" } });
		q.resolve();
		expect(resolved).toEqual([{ choice: forced }]);
		expect(q.hasInFlight).toBe(false);
	});
});

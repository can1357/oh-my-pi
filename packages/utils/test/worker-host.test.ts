import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import { consumeWorkerInbox, installWorkerInbox, isWorkerHostSelector } from "../src/worker-host";

it.each([
	["__omp_worker_stats_sync", true],
	["--version", false],
	[undefined, false],
] as const)("recognizes worker-host selectors: %j", (arg, recognized) => {
	expect(isWorkerHostSelector(arg)).toBe(recognized);
});

// Bun can deliver the init handshake before worker code binds its handler.
describe("worker-host inbox", () => {
	// State is a module-global stash (one worker per process); drain it around
	// each test so nothing leaks into the next.
	beforeEach(() => consumeWorkerInbox());
	afterEach(() => consumeWorkerInbox());

	it("replays buffered messages in order and resumes buffering after unbind", () => {
		const port = new EventEmitter();
		const inbox = installWorkerInbox(port);
		port.emit("message", "init");
		port.emit("message", "early-run");
		const received: unknown[] = [];
		const unbind = inbox.bind(message => received.push(message));
		expect(received).toEqual(["init", "early-run"]);
		port.emit("message", "live-run");
		unbind();
		port.emit("message", "after-unbind");
		expect(received).toEqual(["init", "early-run", "live-run"]);
		const replayed: unknown[] = [];
		inbox.bind(message => replayed.push(message));
		expect(replayed).toEqual(["after-unbind"]);
	});

	it("hands the installed inbox to a single consumer, then reports none", () => {
		const port = new EventEmitter();
		const inbox = installWorkerInbox(port);

		expect(consumeWorkerInbox()).toBe(inbox);
		// A second consume (or a worker loaded directly with no host pre-buffering)
		// sees no inbox and falls back to its own synchronous listener.
		expect(consumeWorkerInbox()).toBeNull();
	});
});

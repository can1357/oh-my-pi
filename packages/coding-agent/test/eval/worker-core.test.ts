import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/eval/js/worker-core";
import type {
	SessionSnapshot,
	Transport,
	WorkerInbound,
	WorkerOutbound,
} from "@oh-my-pi/pi-coding-agent/eval/js/worker-protocol";
import { withPreludeArguments } from "@oh-my-pi/pi-coding-agent/tools/prelude-arguments";
import { postmortem } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox, installWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";

const SAME_REALM_RUN_ERROR = "Cannot run code while another same-realm JS runtime is running";

/** A same-realm WorkerCore wired to a microtask transport, plus host-side helpers. */
function createWorkerHarness(options: { chdir?: (cwd: string) => void } = {}) {
	const hostListeners = new Set<(message: WorkerOutbound) => void>();
	const workerListeners = new Set<(message: WorkerInbound) => void>();
	const deliver = <T>(listeners: Set<(message: T) => void>, message: T) =>
		queueMicrotask(() => {
			for (const listener of listeners) listener(message);
		});
	const transport: Transport = {
		send: message => deliver(hostListeners, message),
		onMessage: handler => {
			workerListeners.add(handler);
			return () => workerListeners.delete(handler);
		},
		close: () => {},
	};
	new WorkerCore(
		transport,
		options.chdir
			? { mode: "isolated", chdir: options.chdir }
			: { mode: "inline", interceptUnhandledRejections: postmortem.interceptUnhandledRejections },
	);
	const send = (message: WorkerInbound) => deliver(workerListeners, message);
	const waitFor = (predicate: (message: WorkerOutbound) => boolean): Promise<WorkerOutbound> => {
		const { promise, resolve } = Promise.withResolvers<WorkerOutbound>();
		const listener = (message: WorkerOutbound) => {
			if (!predicate(message)) return;
			hostListeners.delete(listener);
			resolve(message);
		};
		hostListeners.add(listener);
		return promise;
	};
	return {
		send,
		waitFor,
		/** Sends `init` and resolves with the `ready` or `init-failed` reply. */
		init(snapshot: SessionSnapshot) {
			const reply = waitFor(message => message.type === "ready" || message.type === "init-failed");
			send({ type: "init", snapshot });
			return reply;
		},
		/** Sends a run and resolves with its result message. */
		run(runId: string, code: string, snapshot: SessionSnapshot) {
			const result = waitFor(message => message.type === "result" && message.runId === runId);
			send({ type: "run", runId, code, filename: `[${runId}].js`, snapshot });
			return result;
		},
		close: () => send({ type: "close" }),
	};
}

const snap = (sessionId: string, cwd = process.cwd(), local?: string): SessionSnapshot => ({
	cwd,
	sessionId,
	localRoots: local ? { local } : {},
});

/** A global gate a cell can park on: `globalThis.__omp_gate.entered(); await globalThis.__omp_gate.wait;`. */
const GATE_CODE = "globalThis.__omp_gate.entered(); await globalThis.__omp_gate.wait;";
function installGate() {
	const gate = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	const holder = globalThis as { __omp_gate?: { entered(): void; wait: Promise<void> } };
	holder.__omp_gate = { entered: () => entered.resolve(), wait: gate.promise };
	return {
		entered: entered.promise,
		release: () => gate.resolve(),
		[Symbol.dispose]() {
			gate.resolve();
			delete holder.__omp_gate;
		},
	};
}

function installFatalCapture() {
	const fatal: unknown[] = [];
	const record = (reason: unknown): void => {
		fatal.push(reason);
	};
	process.on("unhandledRejection", record);
	process.on("uncaughtException", record);
	return {
		fatal,
		[Symbol.dispose]() {
			process.off("unhandledRejection", record);
			process.off("uncaughtException", record);
		},
	};
}

async function tempDirs(...prefixes: string[]) {
	const dirs = await Promise.all(prefixes.map(prefix => fs.mkdtemp(path.join(os.tmpdir(), prefix))));
	return {
		dirs,
		async [Symbol.asyncDispose]() {
			await Promise.all(dirs.map(dir => fs.rm(dir, { recursive: true, force: true })));
		},
	};
}

/** Runs `source` as a child Bun script and returns its output. */
async function runProbe(source: string) {
	await using temp = await tempDirs("omp-worker-probe-");
	const probePath = path.join(temp.dirs[0]!, "probe.ts");
	await Bun.write(probePath, source);
	const proc = Bun.spawn([process.execPath, probePath], { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" });
	// Real process liveness cannot use fake timers; bound a wedged child, cleared on the normal path.
	const watchdog = setTimeout(() => proc.kill("SIGKILL"), 20_000);
	try {
		const [stdout, stderr, exitCode] = await Promise.all([
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
			proc.exited,
		]);
		return { stdout, stderr, exitCode };
	} finally {
		clearTimeout(watchdog);
	}
}

const moduleUrl = (rel: string) => JSON.stringify(pathToFileURL(path.resolve(import.meta.dir, rel)).href);

describe("WorkerCore", () => {
	it("keeps state and reports a late bridge rejection once without killing the worker", async () => {
		const browserPrelude = withPreludeArguments(
			await Bun.file(path.resolve(import.meta.dir, "../../src/tools/browser/prelude.js")).text(),
		);
		const { stdout, stderr, exitCode } = await runProbe(`
import { WorkerCore } from ${moduleUrl("../../src/eval/js/worker-core.ts")};
process.once("uncaughtException", () => process.exit(17));
const messages = [];
const listeners = new Set();
const waiters = [];
const transport = {
	send(message) {
		messages.push(message);
		for (const waiter of [...waiters]) {
			if (waiter.predicate(message)) {
				waiters.splice(waiters.indexOf(waiter), 1);
				waiter.resolve(message);
			}
		}
	},
	onMessage(handler) { listeners.add(handler); return () => listeners.delete(handler); },
	close() {},
};
const send = message => { for (const listener of listeners) listener(message); };
const waitFor = predicate => {
	const { promise, resolve } = Promise.withResolvers();
	waiters.push({ predicate, resolve });
	return promise;
};
const snapshot = { cwd: process.cwd(), sessionId: "late-bridge",
	preludes: [{ name: "browser", exports: ["browser"], source: ${JSON.stringify(browserPrelude)} }] };
const run = (runId, code) => {
	const result = waitFor(message => message.type === "result" && message.runId === runId);
	send({ type: "run", runId, filename: "[" + runId + "].js", snapshot, code });
	return result;
};
const core = new WorkerCore(transport, { mode: "isolated" });
send({ type: "init", snapshot });
await run("first", 'var kept = 42; var floating = Array.from({length: 13}, () => browser.tab("main").waitForDownload()); throw new Error("Tab is busy");');
for (let index = 0; index < 257; index++) await run("evict-" + index, "");
const calls = messages.filter(message => message.type === "tool-call");
if (calls.length !== 13) throw new Error("expected thirteen pending browser calls");
const rejectCall = async pending => {
	const warning = waitFor(message => message.type === "log" && message.msg.includes("finished eval cell"));
	send({ type: "tool-reply", id: pending.id, reply: { ok: false, error: { name: "ToolError", message: "timed out" } } });
	await warning;
};
for (const pending of calls.slice(0, 12)) await rejectCall(pending);
const gateCall = waitFor(message => message.type === "tool-call" && message.runId === "second");
const second = run("second", 'await __omp_call_tool__("read", {}); print(kept);');
const gate = await gateCall;
await rejectCall(calls[12]);
send({ type: "tool-reply", id: gate.id, reply: { ok: true, value: null } });
await second;
await run("third", "print(kept);");
await run("fourth", "print(kept);");
core.dispose();
console.log(JSON.stringify(messages));
`);
		expect(exitCode, stderr).toBe(0);
		const messages: WorkerOutbound[] = JSON.parse(stdout);
		expect(
			messages.filter(message => message.type === "result" && !message.runId.startsWith("evict-")),
		).toMatchObject([
			{ runId: "first", ok: false },
			{ runId: "second", ok: true },
			{ runId: "third", ok: true },
			{ runId: "fourth", ok: true },
		]);
		const text = messages.filter(message => message.type === "text");
		const notices = text.filter(message => message.chunk.includes("at browser.call"));
		expect(notices).toHaveLength(11);
		expect(notices.filter(message => message.runId === "second")).toHaveLength(10);
		expect(notices.filter(message => message.runId === "third")).toHaveLength(1);
		expect(notices.every(message => message.chunk.includes("[first].js"))).toBe(true);
		expect(text.filter(message => message.chunk.includes("more late rejections"))).toMatchObject([
			{ runId: "second", chunk: expect.stringContaining("2 more late rejections") },
		]);
		expect(text.filter(message => message.chunk === "42\n")).toHaveLength(3);
	});

	it("delivers a completion handle id after its creating cell finishes", async () => {
		const harness = createWorkerHarness();
		const snapshot = snap(`late-handle-${crypto.randomUUID()}`);
		try {
			expect((await harness.init(snapshot)).type).toBe("ready");
			const toolCall = harness.waitFor(message => message.type === "tool-call" && message.name === "__completion__");
			expect(
				await harness.run("create-handle", 'var lateHandle = completion("hi"); print("started");', snapshot),
			).toMatchObject({ ok: true });
			const call = await toolCall;
			if (call.type !== "tool-call") throw new Error("expected completion bridge call");
			harness.send({ type: "tool-reply", id: call.id, reply: { ok: true, value: { id: "late-1" } } });

			const text = harness.waitFor(message => message.type === "text" && message.runId === "read-handle");
			expect(await harness.run("read-handle", "print((await globalThis.lateHandle).id);", snapshot)).toMatchObject({
				ok: true,
			});
			expect(await text).toMatchObject({ chunk: "late-1\n" });
		} finally {
			harness.close();
		}
	});

	it("concurrent re-inits under a live same-realm run stay process-safe", async () => {
		const harnesses = [createWorkerHarness(), createWorkerHarness(), createWorkerHarness()];
		const [first, second, third] = harnesses;
		const snapshots = ["init-live-first", "init-live-second", "init-live-third"].map(id => snap(id));
		for (const [index, harness] of harnesses.entries()) await harness.init(snapshots[index]!);
		using gate = installGate();
		using capture = installFatalCapture();
		try {
			first!.run("hold-for-multi-init", GATE_CODE, snapshots[0]!);
			await gate.entered;

			// A setCwd throw while another core owns the realm used to become a process-fatal rejection.
			const replies = await Promise.all([second!.init(snapshots[1]!), third!.init(snapshots[2]!)]);
			expect(replies.map(reply => reply.type)).toEqual(["ready", "ready"]);

			// Concurrent runs still fail at the exclusive run boundary, via protocol.
			const results = await Promise.all([
				second!.run("overlap-second", "2", snapshots[1]!),
				third!.run("overlap-third", "3", snapshots[2]!),
			]);
			for (const result of results) {
				expect(result).toMatchObject({ type: "result", ok: false, error: { message: SAME_REALM_RUN_ERROR } });
			}

			await Bun.sleep(0);
			expect(capture.fatal).toEqual([]);
		} finally {
			for (const harness of harnesses) harness.close();
		}
	});

	it("first init while a same-realm run is live fails via init-failed and recovers", async () => {
		const first = createWorkerHarness();
		const second = createWorkerHarness(); // never initialized: no runtime exists yet
		const firstSnapshot = snap("first-init-live-first");
		const secondSnapshot = snap("first-init-live-second");
		await first.init(firstSnapshot);
		using gate = installGate();
		using capture = installFatalCapture();
		try {
			const firstText = first.waitFor(message => message.type === "text" && message.runId === "hold-for-first-init");
			const firstResult = first.run("hold-for-first-init", `${GATE_CODE} __omp_session__.sessionId;`, firstSnapshot);
			await gate.entered;

			// A fresh runtime's install would Object.assign over the live runtime's globals mid-run.
			expect(await second.init(secondSnapshot)).toMatchObject({
				type: "init-failed",
				error: { message: "Cannot initialize a JS runtime while another same-realm JS runtime is running" },
			});

			// The held run's globals were not clobbered: it still resolves its own session bag.
			gate.release();
			expect(await firstText).toMatchObject({ chunk: "first-init-live-first\n" });
			expect(await firstResult).toMatchObject({ ok: true });

			// Once the realm is free, the same core initializes cleanly.
			expect((await second.init(secondSnapshot)).type).toBe("ready");
			for (let i = 0; i < 8; i++) await Promise.resolve();
			expect(capture.fatal).toEqual([]);
		} finally {
			first.close();
			second.close();
		}
	});

	it("keeps the process cwd while another cell is mid-run", async () => {
		await using temp = await tempDirs("omp-cwd-a-", "omp-cwd-b-");
		const [dirA, dirB] = temp.dirs as [string, string];
		const chdirs: string[] = [];
		const harness = createWorkerHarness({ chdir: cwd => chdirs.push(cwd) });
		using gate = installGate();
		try {
			await harness.init(snap("cwd-race", dirA));
			expect(chdirs).toEqual([dirA]);

			const holdResult = harness.run("cwd-hold", GATE_CODE, snap("cwd-race", dirA));
			await gate.entered;

			// A second cell with a different cwd must not move the realm-wide cwd under the live cell.
			const skipLog = harness.waitFor(
				message => message.type === "log" && message.msg.includes("kept its process cwd"),
			);
			expect(await harness.run("cwd-overlap", "1 + 1;", snap("cwd-race", dirB))).toMatchObject({ ok: true });
			expect(chdirs).not.toContain(dirB);
			await skipLog;

			gate.release();
			expect(await holdResult).toMatchObject({ ok: true });

			// With the realm quiet again, the next cell lands the deferred move.
			expect(await harness.run("cwd-solo", "2 + 2;", snap("cwd-race", dirB))).toMatchObject({ ok: true });
			expect(chdirs.at(-1)).toBe(dirB);
		} finally {
			harness.close();
		}
	});

	it("keeps a suspended run on its own local:// root while an overlapping run uses another", async () => {
		await using temp = await tempDirs("omp-local-a-", "omp-local-b-");
		const [dirA, dirB] = temp.dirs as [string, string];
		await Bun.write(path.join(dirA, "5.log"), "from A");
		await Bun.write(path.join(dirB, "5.log"), "from B");
		const harness = createWorkerHarness();
		using gate = installGate();
		const probe = globalThis as { __omp_roots_probe?: Record<string, unknown> };
		probe.__omp_roots_probe = {};
		try {
			await harness.init(snap("spill-roots", process.cwd(), dirA));
			const holdResult = harness.run(
				"hold",
				`${GATE_CODE} globalThis.__omp_roots_probe.hold = await read("local://5.log");`,
				snap("spill-roots", process.cwd(), dirA),
			);
			await gate.entered;

			const overlap = await harness.run(
				"overlap",
				`globalThis.__omp_roots_probe.overlap = await read("local://5.log");`,
				snap("spill-roots", process.cwd(), dirB),
			);
			expect(overlap).toMatchObject({ ok: true });

			gate.release();
			expect(await holdResult).toMatchObject({ ok: true });
			expect(probe.__omp_roots_probe).toEqual({ overlap: "from B", hold: "from A" });
		} finally {
			delete probe.__omp_roots_probe;
			harness.close();
		}
	});

	it("survives concurrent same-realm setCwd in a child process with postmortem loaded", async () => {
		// The production crash was postmortem killing the process after an unhandled rejection
		// from concurrent inline setCwd; it must stay green with postmortem's fatal handlers installed.
		const { stdout, stderr, exitCode } = await runProbe(`
await import(${moduleUrl("../../../utils/src/postmortem.ts")});
const { JsRuntime } = await import(${moduleUrl("../../src/eval/js/shared/runtime.ts")});

const first = new JsRuntime({ initialCwd: process.cwd(), sessionId: "child-first" });
const second = new JsRuntime({ initialCwd: process.cwd(), sessionId: "child-second" });
const gate = Promise.withResolvers();
const entered = Promise.withResolvers();
second.setRunScope({ gate: gate.promise, entered: () => entered.resolve() });
const hold = second.run("entered(); await gate;", "[child-second].js", { onText() {}, onDisplay() {}, callTool: async () => undefined });
await entered.promise;

first.setCwd(process.cwd() + "/child-pending");
second.setCwd(process.cwd());
// Microtask delivery must not become process-fatal either.
queueMicrotask(() => first.setCwd(process.cwd() + "/child-pending-2"));
await Promise.resolve();
await Bun.sleep(0);

gate.resolve();
await hold;
first.dispose();
second.dispose();
console.log("survived concurrent setCwd");
process.exit(0);
`);
		expect(exitCode).toBe(0);
		expect(stdout).toContain("survived concurrent setCwd");
		expect(stderr).not.toContain("[Unhandled Rejection]");
		expect(stderr).not.toContain("[Uncaught Exception]");
		expect(stderr).not.toContain("another same-realm JS runtime is running");
	});

	// The CLI host buffers the parent's messages until the eval worker module binds its handler, then replays them
	// inside `onMessage`. If a close queued there breaks the core, the worker module fails to load and the worker
	// crashes instead of exiting after its `closed`.
	it("answers a close replayed before the constructor returns and takes nothing queued after it", () => {
		const port = new EventEmitter();
		const inbox = installWorkerInbox(port);
		// The core binds this inbox through its transport; leave none pending for a later worker in this process.
		consumeWorkerInbox();
		const snapshot = { cwd: process.cwd(), sessionId: `early-close-${crypto.randomUUID()}`, localRoots: {} };
		port.emit("message", { type: "init", snapshot } satisfies WorkerInbound);
		port.emit("message", { type: "close" } satisfies WorkerInbound);
		// A core that took this would answer it with a second `ready`.
		port.emit("message", { type: "init", snapshot } satisfies WorkerInbound);
		const events: string[] = [];
		const transport: Transport = {
			send: message => {
				events.push(message.type);
			},
			onMessage: handler => {
				const unbind = inbox.bind(data => handler(data as WorkerInbound));
				return () => {
					events.push("unsubscribe");
					unbind();
				};
			},
			close: () => {
				events.push("close");
			},
		};
		// The isolated core's rejection guard is a process `unhandledRejection` listener.
		const listenersBefore = process.listenerCount("unhandledRejection");
		new WorkerCore(transport, { mode: "isolated" });

		expect(events.filter(event => event !== "unsubscribe")).toEqual(["ready", "closed", "close"]);
		expect(events.filter(event => event === "unsubscribe")).toEqual(["unsubscribe"]);
		expect(process.listenerCount("unhandledRejection")).toBe(listenersBefore);
	});
});

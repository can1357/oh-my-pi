import { describe, expect, it } from "bun:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { findFreeCdpPort } from "@oh-my-pi/pi-coding-agent/tools/browser/attach";
import type { WorkerInbound, WorkerInitPayload } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-protocol";
import { WorkerCore } from "@oh-my-pi/pi-coding-agent/tools/browser/tab-worker";
import { consumeWorkerInbox, installWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";

describe("browser tab worker released while it starts", () => {
	// The CLI host buffers the parent's messages until the tab worker module binds its handler, then replays them
	// inside `onMessage`. If a release queued there behind `init` breaks the core, the worker dies of an unhandled
	// rejection and the supervisor waits out its close grace for a `closed` that never comes.
	it("answers a close replayed before the constructor returns and sends nothing after it", async () => {
		await using dir = await fs.mkdtempDisposable(path.join(os.tmpdir(), "omp-tab-early-close-"));
		const port = new EventEmitter();
		const inbox = installWorkerInbox(port);
		// The core binds this inbox through its transport; leave none pending for a later worker in this process.
		consumeWorkerInbox();
		const payload: WorkerInitPayload = {
			mode: "headless",
			// A port that was free a moment ago and is closed now: the connect fails fast, with no browser.
			browserWSEndpoint: `ws://127.0.0.1:${await findFreeCdpPort()}/devtools/browser/closed`,
			safeDir: dir.path,
			uploadDir: path.join(dir.path, "uploads"),
		};
		port.emit("message", { type: "init", payload } satisfies WorkerInbound);
		port.emit("message", { type: "close" } satisfies WorkerInbound);
		// A core that ran this would answer it with a `result`.
		port.emit("message", {
			type: "run",
			id: "after-close",
			name: "main",
			code: "1",
			timeoutMs: 1_000,
			session: { cwd: dir.path },
		} satisfies WorkerInbound);

		const events: string[] = [];
		const fatal: unknown[] = [];
		const settled = Promise.withResolvers<void>();
		const onFatal = (reason: unknown): void => {
			fatal.push(reason);
			settled.resolve();
		};
		process.on("unhandledRejection", onFatal);
		process.on("uncaughtException", onFatal);
		// The isolated core's rejection guard is a process `unhandledRejection` listener.
		const listenersBefore = process.listenerCount("unhandledRejection");
		try {
			new WorkerCore(
				{
					send(message) {
						events.push(message.type);
					},
					onMessage(handler) {
						const unbind = inbox.bind(data => handler(data as WorkerInbound));
						return () => {
							events.push("unsubscribe");
							unbind();
						};
					},
					close() {
						events.push("close");
						settled.resolve();
					},
				},
				true,
			);
			await settled.promise;
			// Nothing marks the end of what a stopped core might still send, so wait out several macrotasks: the queued
			// run would answer after a zero-delay sleep, and the guard rethrows on a zero-delay timer.
			await Bun.sleep(100);

			expect(fatal.map(String)).toEqual([]);
			// The supervisor drops the worker once `closed` arrives, so it must go out before the transport closes.
			expect(events.filter(event => event === "closed" || event === "close")).toEqual(["closed", "close"]);
			expect(events.filter(event => event === "unsubscribe")).toEqual(["unsubscribe"]);
			// A stopped core sends nothing more: no `result` for the queued run, no `init-failed` for the refused connect.
			expect(events.slice(events.indexOf("close") + 1).filter(event => event !== "unsubscribe")).toEqual([]);
			expect(process.listenerCount("unhandledRejection")).toBe(listenersBefore);
		} finally {
			process.off("unhandledRejection", onFatal);
			process.off("uncaughtException", onFatal);
		}
	}, 15_000);
});

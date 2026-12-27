/**
 * Uses only helpers and modules older than the append worker, so it also loads without it, and fails because the
 * entry is written on the main thread. `pendingSaves` is as new as the worker, so its calls are optional.
 */
import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout, vi } from "bun:test";
import * as fs from "node:fs";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { useModeHarness } from "../helpers/tcodingagen19";

setDefaultTimeout(30_000);

let daemon: IsolatedDaemon;
beforeAll(async () => {
	daemon = await IsolatedDaemon.running();
});
afterAll(() => daemon.dispose());

describe("InteractiveMode session writes", () => {
	const h = useModeHarness({ sessionManager: dir => SessionManager.create(dir, dir) });

	it("does not write a new entry on the thread that reads keys, where a slow disk would stop typing", async () => {
		const manager = h.session.sessionManager;
		manager.appendMessage({ role: "user", content: "hi", timestamp: 1 });
		manager.appendMessage(createAssistantMessage("yo"));
		await manager.ensureOnDisk();
		await h.mode.init();
		await manager.pendingSaves?.();

		const { writeSync } = fs;
		const writtenHere: string[] = [];
		vi.spyOn(fs, "writeSync").mockImplementation(((fd: number, data: string | Uint8Array, ...rest: number[]) => {
			const text = typeof data === "string" ? data : Buffer.from(data).toString();
			if (text.includes("typing-probe")) writtenHere.push(text);
			return (writeSync as (...args: unknown[]) => number)(fd, data, ...rest);
		}) as typeof fs.writeSync);
		manager.appendCustomEntry("typing-probe", "line");
		await manager.pendingSaves?.();

		expect(writtenHere).toEqual([]);
		expect(fs.readFileSync(manager.getSessionFile()!, "utf8")).toContain("typing-probe");
	});
});

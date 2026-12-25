import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { setBackgroundSessionWrites } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { SubagentWorker } from "../../src/thread/subagent-worker";
import { IsolatedDaemon } from "../fixtures/daemon-harness";
import { createAssistantMessage } from "../helpers/agent-session-setup";
import { type HeldSessionWrites, holdSessionWrites } from "../helpers/held-session-write";

describe.skipIf(process.platform === "win32")("a session read on a subagent's worker thread", () => {
	const agentDir = getAgentDir();
	let daemon: IsolatedDaemon;
	let temp: TempDir;
	let held: HeldSessionWrites | undefined;
	let worker: SubagentWorker | undefined;
	beforeEach(async () => {
		daemon = await IsolatedDaemon.running();
		temp = TempDir.createSync("omp-session-writes-bridge-");
		setAgentDir(temp.join("agent"));
	});
	afterEach(async () => {
		held?.release();
		held = undefined;
		setBackgroundSessionWrites(false);
		await worker?.terminate();
		worker = undefined;
		setAgentDir(agentDir);
		await daemon.dispose();
		temp.removeSync();
	});

	it("has the reply the main thread has queued, and does not block that thread", async () => {
		const manager = SessionManager.create(temp.path());
		const channel = new BroadcastChannel("session-read-worker");
		try {
			manager.appendMessage({ role: "user", content: "question", timestamp: 1 });
			manager.appendMessage(createAssistantMessage("older"));
			await manager.flush();
			worker = new SubagentWorker({ entry: new URL("../fixtures/session-read-worker.ts", import.meta.url) });
			await worker.ready;

			held = holdSessionWrites(temp.path());
			manager.appendMessage(createAssistantMessage("newest"));
			const answer = Promise.withResolvers<string>();
			channel.onmessage = event => answer.resolve(event.data.content);
			channel.postMessage({ url: `session://${manager.getSessionId()}`, cwd: temp.path() });
			// Real time: a read that does not wait answers within it, and one that waits reports nothing meanwhile.
			await Promise.race([answer.promise, Bun.sleep(1000)]);
			expect(manager.pendingSaves()).toBeDefined();
			held.release();
			const content = await answer.promise;
			expect(content).toContain("older");
			expect(content).toContain("newest");
		} finally {
			channel.close();
			await manager.close();
		}
	}, 30_000);
});

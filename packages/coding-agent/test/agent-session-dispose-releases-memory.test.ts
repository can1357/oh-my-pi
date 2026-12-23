import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AsyncJobManager } from "@oh-my-pi/pi-coding-agent/async";
import * as artifacts from "@oh-my-pi/pi-coding-agent/session/artifacts";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { PROVIDER_REFUSAL_CUSTOM_TYPE } from "@oh-my-pi/pi-coding-agent/session/provider-refusal";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { FileSessionStorage } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { logger } from "@oh-my-pi/pi-utils";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { trackUnhandled } from "./helpers/rejection";
import {
	createExtensionSession,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
} from "./helpers/t-agent-session-7";

afterEach(async () => {
	await disposeTestSessions();
	AsyncJobManager.resetForTests();
	vi.restoreAllMocks();
});

function recordFrame(session: AgentSession, bulk: string): void {
	const data = `data: ${bulk}`;
	session.rawSseDebugBuffer.recordEvent(
		{ event: "content_block_delta", data, raw: ["event: content_block_delta", data] },
		session.agent.state.model,
	);
}

function expectReleased(session: AgentSession): void {
	expect(session.sessionManager.getEntries()).toHaveLength(0);
	expect(session.agent.state.messages).toHaveLength(0);
}

function messageTexts(manager: SessionManager): string[] {
	return manager.getEntries().flatMap(entry => (entry.type === "message" ? [JSON.stringify(entry.message)] : []));
}

/** A classifier refusal: the session records and reports it instead of saving it as a message. */
function classifierRefusal(): AssistantMessage {
	return {
		...createAssistantMessage(""),
		stopReason: "error",
		stopDetails: { type: "refusal", category: "reasoning_extraction", explanation: "Blocked." },
		errorMessage: "Refusal (reasoning_extraction): Blocked.",
	};
}

/** A persisted manager whose file already holds a `seed` user message. */
async function seededSessionManager(): Promise<SessionManager> {
	const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
	sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	await sessionManager.ensureOnDisk();
	return sessionManager;
}

/** Resolves on the `n`th `releaseRetainedEntries` call (dispose's, then the late drain's). */
function nthRelease(manager: SessionManager, n: number): Promise<void> {
	const done = Promise.withResolvers<void>();
	const release = manager.releaseRetainedEntries.bind(manager);
	let calls = 0;
	vi.spyOn(manager, "releaseRetainedEntries").mockImplementation(() => {
		release();
		if (++calls === n) done.resolve();
	});
	return done.promise;
}

/** Session whose extension parks `message_end` until `release()`, then runs `after`; a message is already parked. */
async function parkMessageEnd(text: string, sessionManager?: SessionManager, after?: () => Promise<void>) {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	const { session } = await createExtensionSession(
		pi => {
			pi.on("message_end", async () => {
				reached.resolve();
				await gate.promise;
				await after?.();
			});
		},
		{ sessionManager, config: { agentId: "Main" } },
	);
	onDispose(() => gate.resolve());
	session.agent.emitExternalEvent({ type: "message_end", message: createAssistantMessage(text) });
	await reached.promise;
	return { session, release: () => gate.resolve() };
}

// Regression #8003: a parked keep-alive subagent's disposed AgentSession stays reachable, so
// dispose() must shed transcripts, provider context, session entries, and raw-SSE frames.
describe("AgentSession dispose releases retained memory", () => {
	it("releases all in-memory transcript copies and the raw-SSE buffer on dispose", async () => {
		const { session } = createTestSession({ config: { agentId: "Main" } });
		const bulk = "x".repeat(4096);
		session.agent.replaceMessages([{ role: "user", content: [{ type: "text", text: bulk }], timestamp: Date.now() }]);
		session.sessionManager.appendMessage({ role: "user", content: bulk, timestamp: Date.now() });
		recordFrame(session, bulk);
		expect(session.sessionManager.getEntries().length).toBeGreaterThan(0);
		expect(session.rawSseDebugBuffer.toRawText().length).toBeGreaterThan(0);

		await session.dispose();

		expectReleased(session);
		expect(session.rawSseDebugBuffer.toRawText()).toBe("");
		expect(session.rawSseDebugBuffer.snapshot().records).toHaveLength(0);
	});

	it("rejects late artifact writes while dispose is waiting for its final close", async () => {
		const { session } = createTestSession();
		expect(await session.sessionManager.saveArtifact("live spill")).toBe("0");
		const reachedClose = Promise.withResolvers<void>();
		const finishClose = Promise.withResolvers<void>();
		onDispose(() => finishClose.resolve());
		const close = session.sessionManager.close.bind(session.sessionManager);
		vi.spyOn(session.sessionManager, "close").mockImplementation(async () => {
			reachedClose.resolve();
			await finishClose.promise;
			await close();
		});
		const disposing = session.dispose();
		await reachedClose.promise;
		expect(await session.sessionManager.saveArtifact(`late-${crypto.randomUUID()}`)).toBeUndefined();
		finishClose.resolve();
		await disposing;
	});

	it("waits for the active turn to settle before releasing memory", async () => {
		const { session, agent } = createTestSession({ config: { agentId: "Main" } });
		const bulk = "y".repeat(4096);
		recordFrame(session, bulk);
		const order: string[] = [];
		const reachedSettle = Promise.withResolvers<void>();
		const settle = Promise.withResolvers<void>();
		onDispose(() => settle.resolve());
		vi.spyOn(agent, "waitForIdle").mockImplementation(async () => {
			order.push("waitForIdle:start");
			reachedSettle.resolve();
			await settle.promise;
			// The aborted loop appends its terminal message just before dispose clears the transcript.
			agent.appendMessage({
				role: "assistant",
				content: [{ type: "text", text: bulk }],
				timestamp: Date.now(),
			} as AgentMessage);
			order.push("waitForIdle:end");
		});
		const setInterceptor = agent.setProviderResponseInterceptor.bind(agent);
		vi.spyOn(agent, "setProviderResponseInterceptor").mockImplementation(fn => {
			order.push(`detach:resp:${fn === undefined ? "off" : "on"}`);
			setInterceptor(fn);
		});
		const reset = agent.reset.bind(agent);
		vi.spyOn(agent, "reset").mockImplementation(() => {
			order.push("reset");
			reset();
		});

		const disposing = session.dispose();
		// Reaching the settle await must win the race: dispose finishing first would clear mid-turn.
		const winner = await Promise.race([
			reachedSettle.promise.then(() => "reached" as const),
			disposing.then(() => "disposed" as const),
		]);
		expect(winner).toBe("reached");
		expect(order).toEqual(["detach:resp:off", "waitForIdle:start"]);

		settle.resolve();
		await disposing;
		expect(order.indexOf("reset")).toBeGreaterThan(order.indexOf("waitForIdle:end"));
		expect(agent.state.messages).toHaveLength(0);
		expect(session.rawSseDebugBuffer.snapshot().records).toHaveLength(0);
	});

	it("drains pending notifications before releasing retained session memory", async () => {
		const { session, release } = await parkMessageEnd("x".repeat(4096));
		const reachedSettle = Promise.withResolvers<void>();
		const setInterceptor = session.agent.setProviderResponseInterceptor.bind(session.agent);
		vi.spyOn(session.agent, "setProviderResponseInterceptor").mockImplementation(fn => {
			setInterceptor(fn);
			reachedSettle.resolve();
		});
		let disposed = false;
		const disposing = session.dispose().then(() => {
			disposed = true;
		});
		await reachedSettle.promise;
		for (let i = 0; i < 10; i++) await Promise.resolve();
		expect(disposed).toBe(false);
		release();
		await disposing;
		expectReleased(session);
	});

	it("keeps session memory empty when notifications finish after the drain deadline", async () => {
		const { session, release } = await parkMessageEnd("z".repeat(4096));
		const lateRelease = nthRelease(session.sessionManager, 2);
		await session.dispose({ drainTimeoutMs: 20 });
		expectReleased(session);
		release();
		await lateRelease;
		expectReleased(session);
	});

	it("seals the session file at release so an immediate revival owns it exclusively", async () => {
		// park() resolves once dispose() returns, and revival may reopen this JSONL through a new
		// manager while the timed-out handler still holds the old one.
		const sessionManager = SessionManager.create(harnessDir().path(), harnessDir().path());
		sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const sessionFile = sessionManager.getSessionFile()!;
		let lateTitleAccepted: boolean | undefined;
		const { session, release } = await parkMessageEnd("completed before disposal", sessionManager, async () => {
			lateTitleAccepted = await sessionManager.setSessionName("late-title", "user");
			sessionManager.appendCustomEntry("late-custom", { note: "dropped" });
		});
		const lateRelease = nthRelease(sessionManager, 2);
		await session.dispose({ drainTimeoutMs: 20 });
		const bytesAfterDispose = await Bun.file(sessionFile).text();

		const revived = await SessionManager.open(sessionFile, harnessDir().path());
		const completed = [expect.stringContaining("seed"), expect.stringContaining("completed before disposal")];
		expect(messageTexts(revived)).toEqual(completed);
		release();
		await lateRelease;
		expect(sessionManager.getEntries()).toHaveLength(0);
		expect(await Bun.file(sessionFile).text()).toBe(bytesAfterDispose);
		expect(lateTitleAccepted).toBe(false);

		revived.appendMessage({ role: "user", content: "post-revive", timestamp: Date.now() });
		await revived.flush();
		await revived.close();
		const reread = await SessionManager.open(sessionFile, harnessDir().path());
		expect(messageTexts(reread)).toEqual([...completed, expect.stringContaining("post-revive")]);
		const serialized = JSON.stringify(reread.getEntries());
		expect(serialized).not.toContain("late-title");
		expect(serialized).not.toContain("late-custom");
		await reread.close();
	});

	it("saves the records queued behind a refusal report write that outlives the drain deadline", async () => {
		const sessionManager = await seededSessionManager();
		const sessionFile = sessionManager.getSessionFile()!;
		const reportStarted = Promise.withResolvers<void>();
		const reportGate = Promise.withResolvers<void>();
		const reportWritten = Promise.withResolvers<void>();
		onDispose(() => reportGate.resolve());
		const writeArtifact = artifacts.writeArtifact;
		vi.spyOn(artifacts, "writeArtifact").mockImplementation(async (file, content) => {
			reportStarted.resolve();
			await reportGate.promise;
			try {
				return await writeArtifact(file, content);
			} finally {
				reportWritten.resolve();
			}
		});
		const { session } = createTestSession({ sessionManager, config: { agentId: "Main" } });
		session.agent.emitExternalEvent({ type: "message_end", message: classifierRefusal() });
		await reportStarted.promise;
		session.agent.emitExternalEvent({
			type: "message_end",
			message: createAssistantMessage("answered before disposal"),
		});

		await session.dispose({ drainTimeoutMs: 20 });
		const bytesAfterDispose = await Bun.file(sessionFile).text();
		reportGate.resolve();
		await reportWritten.promise;
		await session.settleInFlightMessagePersistence();

		expect(await Bun.file(sessionFile).text()).toBe(bytesAfterDispose);
		const revived = await SessionManager.open(sessionFile, harnessDir().path());
		const refusalRecords = revived
			.getEntries()
			.filter(entry => entry.type === "custom" && entry.customType === PROVIDER_REFUSAL_CUSTOM_TYPE);
		expect(refusalRecords).toHaveLength(1);
		expect(messageTexts(revived)).toEqual([
			expect.stringContaining("seed"),
			expect.stringContaining("answered before disposal"),
		]);
		await revived.close();
	});

	it("logs a refusal report write that fails and still saves the records after it", async () => {
		const sessionManager = await seededSessionManager();
		const sessionFile = sessionManager.getSessionFile()!;
		vi.spyOn(artifacts, "writeArtifact").mockRejectedValue(new Error("ENOSPC: no space left on device"));
		const warn = vi.spyOn(logger, "warn").mockImplementation(() => {});
		const unhandled = trackUnhandled();
		onDispose(() => unhandled.release());
		const { session } = createTestSession({ sessionManager, config: { agentId: "Main" } });
		session.agent.emitExternalEvent({ type: "message_end", message: classifierRefusal() });
		session.agent.emitExternalEvent({
			type: "message_end",
			message: createAssistantMessage("answered after the failed report"),
		});

		await session.dispose();

		expect(warn).toHaveBeenCalledWith(
			"Failed to save refusal diagnostics",
			expect.objectContaining({ error: "ENOSPC: no space left on device" }),
		);
		const revived = await SessionManager.open(sessionFile, harnessDir().path());
		expect(messageTexts(revived)).toEqual([
			expect.stringContaining("seed"),
			expect.stringContaining("answered after the failed report"),
		]);
		expect(unhandled.release()).toEqual([]);
		await revived.close();
	});

	it("skips the authoritative repair rewrite once sealed so a failed batch cannot truncate the file", async () => {
		// Atomic-batch recovery escapes close() serialization; across the seal it must not publish
		// the emptied entry list over a file a revival may already own.
		const gate = Promise.withResolvers<void>();
		const reachedAtomic = Promise.withResolvers<void>();
		let armed = false;
		let atomicWrites = 0;
		class FailingAtomicStorage extends FileSessionStorage {
			override async writeTextAtomic(path: string, body: string, options?: { commitGuard?: () => boolean }) {
				if (!armed) return super.writeTextAtomic(path, body, options);
				atomicWrites++;
				reachedAtomic.resolve();
				await gate.promise;
				throw new Error("injected atomic write failure");
			}
		}
		const sessionManager = SessionManager.create(
			harnessDir().path(),
			harnessDir().path(),
			new FailingAtomicStorage(),
		);
		sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const sessionFile = sessionManager.getSessionFile()!;
		const bytesBeforeBatch = await Bun.file(sessionFile).text();

		armed = true;
		const settled = sessionManager
			.appendEntriesAtomically(() => sessionManager.appendCustomEntry("batch-entry", { note: "never durable" }))
			.catch((error: unknown) => error);
		await reachedAtomic.promise;
		sessionManager.seal();
		sessionManager.releaseRetainedEntries();
		gate.resolve();

		expect(String(await settled)).toContain("injected atomic write failure");
		expect(atomicWrites).toBe(1);
		expect(await Bun.file(sessionFile).text()).toBe(bytesBeforeBatch);
		const reopened = await SessionManager.open(sessionFile, harnessDir().path());
		expect(messageTexts(reopened)).toEqual([expect.stringContaining("seed")]);
		expect(JSON.stringify(reopened.getEntries())).not.toContain("never durable");
		await reopened.close();
	});

	it("preserves the agent_end transcript for an asynchronous extension during dispose", async () => {
		const reached = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const observedCount = Promise.withResolvers<number>();
		onDispose(() => release.resolve());
		const { session, agent } = await createExtensionSession(
			pi => {
				pi.on("agent_end", async event => {
					reached.resolve();
					await release.promise;
					observedCount.resolve(event.messages.length);
				});
			},
			{ config: { agentId: "Main" } },
		);
		agent.replaceMessages([createAssistantMessage("terminal transcript")]);
		agent.emitExternalEvent({ type: "agent_end", messages: agent.state.messages });
		await reached.promise;
		const resetDone = Promise.withResolvers<void>();
		const reset = agent.reset.bind(agent);
		vi.spyOn(agent, "reset").mockImplementation(() => {
			reset();
			resetDone.resolve();
		});

		const disposing = session.dispose();
		await resetDone.promise;
		expect(agent.state.messages).toHaveLength(0);
		release.resolve();
		expect(await observedCount.promise).toBe(1);
		await disposing;
	});
});

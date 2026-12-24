import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { AgentSession, SessionBusyError } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { isTranscriptEntry } from "@oh-my-pi/pi-coding-agent/session/session-context";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeWithRetries, spillUrl } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "./utilities";

describe("AgentSession.fork(entryId)", () => {
	let tempDir: string;
	let session: AgentSession | undefined;
	let authStorage: AuthStorage | undefined;
	/** Resolves once a prompt reaches the model, which then streams for a minute. */
	let providerStarted: PromiseWithResolvers<void>;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-fork-at-entry-"));
		providerStarted = Promise.withResolvers<void>();
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
		authStorage?.close();
		await removeWithRetries(tempDir);
		vi.restoreAllMocks();
	});

	/** A persisted session seeded with [user, assistant(spill URL), user, assistant]; returns the assistant entry to fork at. */
	async function createSeededSession(extensionRunner?: ExtensionRunner) {
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: getBundledModel("anthropic", "claude-sonnet-4-5")!, systemPrompt: ["Test"], tools: [] },
			streamFn: createMockModel({
				handler: () => {
					providerStarted.resolve();
					return { content: ["slow reply"], delayMs: 60_000 };
				},
			}).stream,
		});
		authStorage = await AuthStorage.create(":memory:");
		authStorage.keys.setRuntime("anthropic", "test-key");
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.create(tempDir, path.join(tempDir, "sessions")),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: new ModelRegistry(authStorage, path.join(tempDir, "models.yml"), {
				settings: Settings.isolated(),
			}),
			extensionRunner,
		});
		const manager = session.sessionManager;
		const artifactId = await manager.saveArtifact("kept tool output");
		if (artifactId === undefined) throw new Error("Expected a persisted artifact");
		manager.appendMessage({ role: "user", content: "first", timestamp: Date.now() });
		const forkAt = manager.appendMessage(assistantMsg(`Full output: ${spillUrl(artifactId)}`));
		manager.appendMessage({ role: "user", content: "second", timestamp: Date.now() });
		manager.appendMessage(assistantMsg("second reply"));
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		await manager.flush();
		return { session, artifactId, forkAt };
	}

	/** Starts user eval work on `target` that, like a real eval run, settles once `controller` aborts it. */
	function startUserEval(target: AgentSession, controller: AbortController): void {
		const run = Promise.withResolvers<void>();
		controller.signal.addEventListener("abort", () => run.resolve(), { once: true });
		void target.trackEvalExecution(run.promise, controller);
	}

	function branchHook(emit: (event: { type: string }) => Promise<unknown>): ExtensionRunner {
		return {
			hasHandlers: (eventType: string) => eventType === "session_before_branch",
			emit,
		} as unknown as ExtensionRunner;
	}

	/** The fork left `sourceFile` as the session's only transcript. */
	async function expectNoNewSessionFile(target: AgentSession, sourceFile: string): Promise<void> {
		expect(target.sessionFile).toBe(sourceFile);
		const transcripts = (await fs.readdir(path.dirname(sourceFile))).filter(name => name.endsWith(".jsonl"));
		expect(transcripts).toEqual([path.basename(sourceFile)]);
	}

	it("keeps cited artifacts resolvable and allocates fresh ids after the cut", async () => {
		const { session, artifactId, forkAt } = await createSeededSession();
		const sourceFile = session.sessionFile;

		expect(await session.fork(forkAt)).toBe(true);

		expect(session.sessionFile).not.toBe(sourceFile);
		const keptPath = await session.sessionManager.getArtifactPath(artifactId);
		expect(await Bun.file(keptPath!).text()).toBe("kept tool output");
		expect(await session.sessionManager.saveArtifact("fork output")).not.toBe(artifactId);
		expect(await Bun.file(keptPath!).text()).toBe("kept tool output");
	});

	it("forks at a notice row, keeping the conversation through it", async () => {
		const { session, forkAt } = await createSeededSession();
		const manager = session.sessionManager;
		manager.branch(forkAt);
		const notice = manager.appendCustomMessageEntry("async-result", "Background job bg_1 completed", true);
		manager.appendMessage({ role: "user", content: "after notice", timestamp: Date.now() });
		session.agent.replaceMessages(manager.buildSessionContext().messages);
		const sourceFile = session.sessionFile;

		expect(await session.fork(notice)).toBe(true);

		expect(session.sessionFile).not.toBe(sourceFile);
		expect(session.sessionManager.getBranch().findLast(isTranscriptEntry)?.id).toBe(notice);
		expect(session.messages.at(-1)).toMatchObject({ role: "custom", customType: "async-result" });
	});

	it("leaves the session file and live messages untouched when session_before_branch vetoes", async () => {
		const emit = vi.fn(async (event: { type: string }) =>
			event.type === "session_before_branch" ? { cancel: true } : undefined,
		);
		const { session, forkAt } = await createSeededSession(branchHook(emit));
		const sourceFile = session.sessionFile!;
		const sourceRaw = await Bun.file(sourceFile).text();
		const sourceMessages = structuredClone(session.messages);

		expect(await session.fork(forkAt)).toBe(false);

		expect(emit).toHaveBeenCalledWith({ type: "session_before_branch", reason: "fork", entryId: forkAt });
		expect(session.messages).toEqual(sourceMessages);
		expect(await Bun.file(sourceFile).text()).toBe(sourceRaw);
		await expectNoNewSessionFile(session, sourceFile);
	});

	it("refuses while a turn is streaming and keeps the session in place", async () => {
		const { session, forkAt } = await createSeededSession();
		const sourceFile = session.sessionFile;
		const turn = session.prompt("third");
		await providerStarted.promise;

		await expect(session.fork(forkAt)).rejects.toBeInstanceOf(SessionBusyError);
		expect(session.sessionFile).toBe(sourceFile);

		await session.abort({ goalReason: "internal", reason: "test cleanup" });
		await turn;
	});

	it("refuses when user work starts while session_before_branch awaits", async () => {
		// The hook admits user eval work, which keeps running after the hook returns.
		const userEval = new AbortController();
		const { session: seeded, forkAt } = await createSeededSession(
			branchHook(async () => startUserEval(session!, userEval)),
		);
		const sourceFile = seeded.sessionFile!;
		expect(seeded.isBusyForSnapshot).toBe(false);

		await expect(seeded.fork(forkAt)).rejects.toBeInstanceOf(SessionBusyError);

		await expectNoNewSessionFile(seeded, sourceFile);
		userEval.abort();
	});

	it.each([
		["an entry fork", false],
		["a whole-session fork that requires idle", true],
	])(
		"refuses %s when user work starts while the pre-cut flush awaits, keeping the old session's state",
		async (_label, wholeSession) => {
			const { session: seeded, forkAt } = await createSeededSession();
			const sourceFile = seeded.sessionFile!;
			// A running auto-learn capture is old-session state the transition would abort.
			const capture = Promise.withResolvers<void>();
			let captureSignal: AbortSignal | undefined;
			const captureRun = seeded.runAutolearnCapture(async signal => {
				captureSignal = signal;
				await capture.promise;
			});
			const userEval = new AbortController();
			const flush = seeded.sessionManager.flush.bind(seeded.sessionManager);
			vi.spyOn(seeded.sessionManager, "flush").mockImplementation(async () => {
				startUserEval(seeded, userEval);
				await flush();
			});
			expect(seeded.isBusyForSnapshot).toBe(false);

			const fork = wholeSession ? seeded.fork(undefined, { requireIdle: true }) : seeded.fork(forkAt);
			await expect(fork).rejects.toBeInstanceOf(SessionBusyError);

			expect(captureSignal?.aborted).toBe(false);
			await expectNoNewSessionFile(seeded, sourceFile);
			userEval.abort();
			capture.resolve();
			await captureRun;
		},
	);

	it.each(["original answer", "unanswered"])(
		"keeps the active %s when the batch has a later sibling answer",
		async state => {
			const { session } = await createSeededSession();
			const manager = session.sessionManager;
			const batch = manager.appendMessage({
				...assistantMsg("asking"),
				content: [{ type: "toolCall", id: "question", name: "ask", arguments: {} }],
				stopReason: "toolUse",
			});
			const answer = (text: string) =>
				manager.appendMessage({
					role: "toolResult",
					toolCallId: "question",
					toolName: "ask",
					content: [{ type: "text", text }],
					isError: false,
					timestamp: Date.now(),
				});
			const original = answer("original answer");
			manager.branch(batch);
			const abandoned = answer("abandoned answer");
			manager.branch(state === "unanswered" ? batch : original);

			expect(await session.fork(batch)).toBe(true);

			expect(manager.getEntry(abandoned)).toBeUndefined();
			if (state === "unanswered") expect(manager.getEntry(original)).toBeUndefined();
			else expect(manager.getEntry(original)).toBeDefined();
		},
	);

	it.each([
		["the assistant tool-call message", "batch"],
		["a mid-batch tool result", "firstResult"],
	] as const)("extends a cut at %s through the batch's recorded results", async (_label, cutAt) => {
		const emit = vi.fn(async (_event: { type: string }) => undefined);
		const { session } = await createSeededSession(branchHook(emit));
		const manager = session.sessionManager;
		const toolResult = (toolCallId: string) => ({
			role: "toolResult" as const,
			toolCallId,
			toolName: "read",
			content: [{ type: "text" as const, text: `result ${toolCallId}` }],
			isError: false,
			timestamp: Date.now(),
		});
		const ids = {
			batch: manager.appendMessage({
				...assistantMsg("reading"),
				content: [
					{ type: "toolCall", id: "call-a", name: "read", arguments: { path: "a" } },
					{ type: "toolCall", id: "call-b", name: "read", arguments: { path: "b" } },
				],
				stopReason: "toolUse",
			}),
			firstResult: manager.appendMessage(toolResult("call-a")),
		};
		// A label and an excluded display row between results are stepped over.
		manager.appendCustomMessageEntry("progress", "Still reading", true, undefined, "agent", undefined, true);
		manager.appendLabelChange(ids.firstResult, "checked");
		const lastResult = manager.appendMessage(toolResult("call-b"));
		manager.appendMessage({ role: "user", content: "after the batch", timestamp: Date.now() });
		session.agent.replaceMessages(manager.buildSessionContext().messages);

		expect(await session.fork(ids[cutAt])).toBe(true);

		const kept = session.sessionManager.getBranch().filter(entry => entry.type === "message");
		expect(kept.at(-1)?.id).toBe(lastResult);
		expect(session.messages.at(-1)).toMatchObject({ role: "toolResult", toolCallId: "call-b" });
		expect(emit).toHaveBeenCalledWith({ type: "session_before_branch", reason: "fork", entryId: lastResult });
	});

	it.each(["before", "after"])("keeps batch results across an in-context custom notice when cut %s it", async side => {
		const { session } = await createSeededSession();
		const manager = session.sessionManager;
		const batch = manager.appendMessage({
			...assistantMsg("reading"),
			content: [
				{ type: "toolCall", id: "a", name: "read", arguments: {} },
				{ type: "toolCall", id: "b", name: "read", arguments: {} },
			],
			stopReason: "toolUse",
		});
		manager.appendCustomMessageEntry("context", "New instructions", false);
		const result = (toolCallId: string) =>
			manager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: toolCallId }],
				isError: false,
				timestamp: Date.now(),
			});
		const first = result("a");
		const second = result("b");
		const cut = side === "before" ? batch : first;

		expect(await session.fork(cut)).toBe(true);
		const lastTranscriptRow = manager
			.getBranch()
			.findLast(row => row.type === "message" || row.type === "custom_message");
		expect(lastTranscriptRow?.id).toBe(second);
	});

	it.each(["before", "after"])("does not join results across a reset boundary when cut %s it", async side => {
		const { session } = await createSeededSession();
		const manager = session.sessionManager;
		const batch = manager.appendMessage({
			...assistantMsg("reading"),
			content: [
				{ type: "toolCall", id: "a", name: "read", arguments: {} },
				{ type: "toolCall", id: "b", name: "read", arguments: {} },
			],
			stopReason: "toolUse",
		});
		manager.appendResetBoundary();
		const result = (toolCallId: string) =>
			manager.appendMessage({
				role: "toolResult",
				toolCallId,
				toolName: "read",
				content: [{ type: "text", text: toolCallId }],
				isError: false,
				timestamp: Date.now(),
			});
		const first = result("a");
		result("b");
		const cut = side === "before" ? batch : first;

		expect(await session.fork(cut)).toBe(true);
		const lastTranscriptRow = manager
			.getBranch()
			.findLast(row => row.type === "message" || row.type === "custom_message");
		expect(lastTranscriptRow?.id).toBe(cut);
	});
});

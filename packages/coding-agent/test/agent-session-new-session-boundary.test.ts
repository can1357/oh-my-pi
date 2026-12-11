import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { Agent, AppendOnlyContextManager, type AgentMessage } from "@oh-my-pi/pi-agent-core";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";
import { assistantMsg } from "./utilities";
import { refusalDisplayRows } from "../../agent/test/helpers";
import { useSessionHarness } from "./helpers/agent-session-9";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";

const callbackHarness = useSessionHarness();

const cleanup: Array<() => Promise<void>> = [];
let sharedDir: TempDir;
let authStorage: AuthStorage;
let modelRegistry: ModelRegistry;

/** A hook that parks until opened; `pass` is the hook body. All gates are opened after each test. */
interface Gate {
	reached: Promise<void>;
	pass(): Promise<void>;
	open(): void;
}
const gates: Gate[] = [];
function gate(): Gate {
	const reached = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const created: Gate = {
		reached: reached.promise,
		pass: async () => {
			reached.resolve();
			await release.promise;
		},
		open: () => release.resolve(),
	};
	gates.push(created);
	return created;
}

/** Session on a fresh on-disk session dir, optionally with one extension registered via `on`. */
async function createHarness(
	on?: (pi: ExtensionAPI) => void,
): Promise<{ agent: Agent; session: AgentSession; sessionManager: SessionManager }> {
	const tempDir = TempDir.createSync("pi-new-session-boundary-");
	const cwd = tempDir.path();
	const sessionManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
	const agent = new Agent({ initialState: { systemPrompt: ["Test"], tools: [], messages: [] } });
	let extensionRunner: ExtensionRunner | undefined;
	if (on) {
		const runtime = new ExtensionRuntime();
		const extension = await loadExtensionFromFactory(on, cwd, new EventBus(), runtime, "test-extension");
		extensionRunner = new ExtensionRunner([extension], runtime, cwd, sessionManager, modelRegistry);
	}
	const session = new AgentSession({
		agent,
		sessionManager,
		settings: Settings.isolated(),
		modelRegistry,
		extensionRunner,
	});
	cleanup.push(async () => {
		await session.dispose();
		tempDir.removeSync();
	});
	return { agent, session, sessionManager };
}

/**
 * Asserts the session stays transitioning (and readiness pending) while `held` is parked, then opens it
 * and returns the operation's result once readiness is released.
 */
async function expectHeldUntilOpened<T>(
	session: AgentSession,
	held: Gate,
	operation: Promise<T>,
	whileHeld?: () => void,
): Promise<T> {
	await held.reached;
	whileHeld?.();
	expect(session.isSessionTransitioning).toBe(true);
	let ready = false;
	const waiting = session.waitForSessionTransition().then(() => {
		ready = true;
	});
	await Promise.resolve();
	expect(ready).toBe(false);
	held.open();
	const result = await operation;
	await waiting;
	expect(session.isSessionTransitioning).toBe(false);
	return result;
}

function texts(messages: readonly AgentMessage[]): Array<string | undefined> {
	return messages.map(message => {
		const content = "content" in message ? message.content : undefined;
		if (typeof content === "string") return content;
		return content
			?.filter(part => part.type === "text")
			.map(part => part.text)
			.join("");
	});
}

describe("AgentSession.newSession boundary", () => {
	beforeAll(async () => {
		sharedDir = TempDir.createSync("pi-new-session-boundary-shared-");
		authStorage = await AuthStorage.create(path.join(sharedDir.path(), "auth.db"));
		modelRegistry = new ModelRegistry(authStorage, path.join(sharedDir.path(), "models.yml"));
	});
	afterAll(() => {
		authStorage.close();
		sharedDir.removeSync();
	});
	afterEach(async () => {
		for (const parked of gates.splice(0)) parked.open();
		for (const run of cleanup.splice(0).reverse()) await run();
	});

	// Failure mode: releasing prewalk's todo ownership reports a rebuild failure and aborts /new before input cleanup.
	it.each(refusalDisplayRows())(
		"finishes new-session cleanup after a %s prewalk tool reconciliation failure",
		async (_label, failure) => {
			const target = getBundledModel("anthropic", "claude-haiku-4-5");
			if (!target) throw new Error("Expected prewalk target fixture");
			let reconciled = 0;
			const { session, mock } = callbackHarness.create({
				settings: { "prewalk.enabled": false, "compaction.enabled": false },
				prewalk: { target },
				reconcileSettingsGatedTools: async () => {
					reconciled++;
					throw failure;
				},
			});
			await session.sendCustomMessage(
				{
					customType: "prewalk-old-row",
					content: "OLD-PREWALK-NEXT-TURN",
					display: false,
				},
				{ deliverAs: "nextTurn" },
			);
			const outcome = await session.newSession().then(
				result => ({ result }),
				error => ({ error }),
			);
			expect(reconciled).toBe(1);
			expect(outcome).toEqual({ result: true });
			await session.prompt("request after prewalk reset");
			expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).not.toContain("OLD-PREWALK-NEXT-TURN");
		},
	);

	// Failure mode: a failed mode reconciler aborts the committed /new before its final prompt rebuild and notification.
	it.each(refusalDisplayRows())(
		"finishes the new-session prompt and next turn after a %s mode reconciler failure",
		async (_label, failure) => {
			const { session, mock } = callbackHarness.create({
				rebuildSystemPrompt: async () => ({ systemPrompt: ["fresh committed prompt"] }),
			});
			const previousId = session.sessionId;
			session.setSessionSwitchReconciler(async () => {
				throw failure;
			});
			const outcome = await session.newSession().then(
				result => ({ result }),
				error => ({ error }),
			);
			expect(outcome).toEqual({ result: true });
			expect(session.sessionId).not.toBe(previousId);
			await session.prompt("new-session request");
			expect(mock.calls.at(-1)?.context.systemPrompt).toEqual(["fresh committed prompt"]);
			expect(session.isSessionTransitioning).toBe(false);
		},
	);

	// Failure mode: a memory reset's rebuild failure prevents retiring the outgoing session's hidden next-turn rows.
	it.each(refusalDisplayRows())(
		"clears outgoing next-turn input after a %s memory-reset rebuild failure",
		async (_label, failure) => {
			let failRebuild = false;
			const { session, mock } = callbackHarness.create({
				memoryAgentDir: callbackHarness.dir.path(),
				sessionManager: SessionManager.inMemory(callbackHarness.dir.path()),
				settings: {
					"compaction.enabled": false,
					"memory.backend": "mnemopi",
					"mnemopi.noEmbeddings": true,
					"mnemopi.llmMode": "none",
					"mnemopi.autoRecall": false,
					"mnemopi.autoRetain": false,
				},
				rebuildSystemPrompt: async () => {
					if (failRebuild) {
						failRebuild = false;
						throw failure;
					}
					return { systemPrompt: ["fresh memory prompt"] };
				},
			});
			await session.applyMemoryBackend();
			await session.sendCustomMessage(
				{
					customType: "outgoing-only",
					content: "OLD-HIDDEN-NEXT-TURN",
					display: false,
				},
				{ deliverAs: "nextTurn" },
			);
			failRebuild = true;
			const outcome = await session.newSession().then(
				result => ({ result }),
				error => ({ error }),
			);
			expect(outcome).toEqual({ result: true });
			expect(failRebuild, "The real memory reset must have attempted its rebuild").toBe(false);
			await session.prompt("fresh request");
			expect(JSON.stringify(mock.calls.at(-1)?.context.messages)).not.toContain("OLD-HIDDEN-NEXT-TURN");
			expect(session.isSessionTransitioning).toBe(false);
		},
	);

	it("invalidates a primed append-only context and retargets routing identity to the new session", async () => {
		const { agent, session, sessionManager } = await createHarness();
		const appendOnlyContext = new AppendOnlyContextManager();
		agent.setAppendOnlyContext(appendOnlyContext);
		appendOnlyContext.syncMessages([
			{ role: "user", content: "previous conversation" },
			{ role: "assistant", content: "previous answer" },
		]);
		appendOnlyContext.build({ systemPrompt: ["Test"], messages: [], tools: [] }, { intentTracing: false });
		expect(appendOnlyContext.log.length).toBeGreaterThan(0);
		expect(appendOnlyContext.prefix.built).toBe(true);
		const previousSessionId = session.sessionId;

		expect(await session.newSession()).toBe(true);

		expect(appendOnlyContext.log.length).toBe(0);
		expect(appendOnlyContext.prefix.built).toBe(false);
		expect(session.sessionId).not.toBe(previousSessionId);
		expect(session.sessionId).toBe(sessionManager.getSessionId());
	});

	it("keeps the /delete successor lazy so quitting leaves no empty session", async () => {
		const { session, sessionManager } = await createHarness();
		await sessionManager.ensureOnDisk();
		const droppedSessionFile = sessionManager.getSessionFile()!;
		expect(fs.existsSync(droppedSessionFile)).toBe(true);

		expect(await session.newSession({ drop: true })).toBe(true);

		expect(fs.existsSync(droppedSessionFile)).toBe(false);
		const successorSessionFile = sessionManager.getSessionFile();
		expect(successorSessionFile).toBeDefined();
		expect(successorSessionFile).not.toBe(droppedSessionFile);
		expect(sessionManager.isSessionOnDisk()).toBe(false);
		expect(fs.existsSync(successorSessionFile!)).toBe(false);

		// A zero-turn quit must not materialize the successor either.
		await session.dispose();
		expect(fs.existsSync(successorSessionFile!)).toBe(false);
	});

	it("keeps old-session messages out of the new session when notifications finish late", async () => {
		const persisting = gate();
		const { agent, session, sessionManager } = await createHarness(pi => pi.on("message_end", persisting.pass));

		agent.emitExternalEvent({ type: "message_end", message: assistantMsg("previous conversation answer") });
		await persisting.reached;
		expect(await session.newSession()).toBe(true);
		const newSessionFile = sessionManager.getSessionFile();
		if (!newSessionFile) throw new Error("Expected persisted new session file");
		persisting.open();
		await session.settleInFlightMessagePersistence();
		await sessionManager.flush();

		expect(JSON.stringify(sessionManager.getEntries())).not.toContain("previous conversation answer");
		const reopened = await SessionManager.open(newSessionFile);
		try {
			expect(JSON.stringify(reopened.getEntries())).not.toContain("previous conversation answer");
		} finally {
			await reopened.close();
		}
	});

	it.each([
		{ transition: "new", expected: [] },
		{ transition: "fork", expected: ["ancestor", "branch point"] },
		{ transition: "branch", expected: ["ancestor"] },
		{ transition: "btw", expected: ["ancestor", "branch point", "side question", "side answer"] },
	] as const)(
		"keeps $transition unavailable through before/after hooks and exposes only the final context",
		async ({ transition, expected }) => {
			const before = gate();
			const after = gate();
			const { session, sessionManager, agent } = await createHarness(pi => {
				pi.on("session_before_switch", before.pass);
				pi.on("session_before_branch", before.pass);
				pi.on("session_switch", after.pass);
				pi.on("session_branch", after.pass);
			});
			sessionManager.appendMessage({ role: "user", content: "ancestor", timestamp: 1 });
			const entryId = sessionManager.appendMessage({ role: "user", content: "branch point", timestamp: 2 });
			agent.replaceMessages(sessionManager.buildSessionContext().messages);
			await sessionManager.flush();
			const previousId = sessionManager.getSessionId();
			const operations = {
				new: () => session.newSession(),
				fork: () => session.fork(),
				branch: () => session.branch(entryId),
				btw: () => session.branchFromBtw("side question", assistantMsg("side answer"), entryId, previousId),
			};
			const operation: Promise<unknown> = operations[transition]();

			await before.reached;
			expect(session.isSessionTransitioning).toBe(true);
			before.open();
			await expectHeldUntilOpened(session, after, operation, () => {
				expect(sessionManager.getSessionId()).not.toBe(previousId);
			});
			expect(texts(session.messages)).toEqual([...expected]);
		},
	);

	it("waits through full switch rollback before exposing the restored session", async () => {
		const { session, sessionManager, agent } = await createHarness();
		const target = await createHarness();
		sessionManager.appendMessage({ role: "user", content: "source", timestamp: 1 });
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const originalId = sessionManager.getSessionId();
		target.sessionManager.appendMessage({ role: "user", content: "target", timestamp: 2 });
		await target.sessionManager.ensureOnDisk();
		await target.sessionManager.flush();
		const targetFile = target.sessionManager.getSessionFile();
		if (!targetFile) throw new Error("Expected persisted target session");
		const adoption = gate();
		const rollback = gate();
		session.setSessionSwitchReconciler(rollback.pass);
		let firstCwdChange = true;
		const failure = new Error("settings adoption failed");
		const operation = session.switchSession(targetFile, {
			onCwdChange: async () => {
				if (!firstCwdChange) return true;
				firstCwdChange = false;
				await adoption.pass();
				throw failure;
			},
		});

		await adoption.reached;
		expect(sessionManager.getSessionId()).toBe(target.sessionManager.getSessionId());
		expect(session.isSessionTransitioning).toBe(true);
		adoption.open();
		const outcome = await expectHeldUntilOpened(
			session,
			rollback,
			operation.catch((error: unknown) => error),
			() => {
				expect(sessionManager.getSessionId()).toBe(originalId);
			},
		);
		expect(outcome).toBe(failure);
		expect(session.messages).toEqual([{ role: "user", content: "source", timestamp: 1 }]);
	});

	it("keeps the outer transition pending after an awaited reset finishes inside its hook", async () => {
		const hook = gate();
		const { session } = await createHarness(pi =>
			pi.on("session_switch", async () => {
				await session.resetSessionContext();
				await hook.pass();
			}),
		);
		await expectHeldUntilOpened(session, hook, session.newSession());
	});

	it("keeps an in-place reset unavailable until system-prompt refresh finishes", async () => {
		const { session, sessionManager, agent } = await createHarness();
		sessionManager.appendMessage({ role: "user", content: "discard", timestamp: 1 });
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const originalId = sessionManager.getSessionId();
		const refresh = gate();
		spyOn(session, "refreshBaseSystemPrompt").mockImplementation(refresh.pass);

		expect(await expectHeldUntilOpened(session, refresh, session.resetSessionContext())).toEqual({ droppedCount: 1 });
		expect(sessionManager.getSessionId()).toBe(originalId);
		expect(session.messages).toEqual([]);
	});

	it("invalidates extension instruction caches only after an in-place clear succeeds", async () => {
		const loadedInstructions = new Set(["project-rule"]);
		const observations: Array<{ messageCount: number; sessionId: string }> = [];
		let switches = 0;
		const { session, sessionManager, agent } = await createHarness(pi => {
			pi.on("session_clear", (_event, ctx) => {
				observations.push({ messageCount: session.messages.length, sessionId: ctx.sessionManager.getSessionId() });
				loadedInstructions.clear();
			});
			pi.on("session_switch", () => {
				switches++;
			});
		});
		const entryId = sessionManager.appendMessage({ role: "user", content: "project-rule", timestamp: 1 });
		agent.replaceMessages(sessionManager.buildSessionContext().messages);
		const originalId = sessionManager.getSessionId();
		const originalFile = sessionManager.getSessionFile();

		expect(await session.resetSessionContext()).toEqual({ droppedCount: 1 });
		expect(loadedInstructions.has("project-rule")).toBe(false);
		expect(sessionManager.getSessionFile()).toBe(originalFile);
		expect(sessionManager.getEntries().find(entry => entry.id === entryId)?.type).toBe("message");
		expect(sessionManager.buildSessionContext().messages).toEqual([]);

		// An empty successful clear is still a context boundary, not a session switch.
		loadedInstructions.add("project-rule");
		expect(await session.resetSessionContext()).toEqual({ droppedCount: 0 });
		expect(loadedInstructions.has("project-rule")).toBe(false);
		const observed = { messageCount: 0, sessionId: originalId };
		expect(observations).toEqual([observed, observed]);
		expect(switches).toBe(0);
	});

	it("keeps extension instruction caches intact when a busy clear is refused", async () => {
		let instructionsLoaded = true;
		const { session, agent } = await createHarness(pi =>
			pi.on("session_clear", () => {
				instructionsLoaded = false;
			}),
		);
		agent.state.isStreaming = true;
		try {
			expect(await session.resetSessionContext()).toBeUndefined();
			expect(instructionsLoaded).toBe(true);
		} finally {
			agent.state.isStreaming = false;
		}
	});

	it("waits for clear handlers before releasing the context boundary", async () => {
		const clear = gate();
		const { session } = await createHarness(pi => pi.on("session_clear", clear.pass));
		expect(await expectHeldUntilOpened(session, clear, session.resetSessionContext())).toEqual({ droppedCount: 0 });
	});

	it("releases readiness after a tree hook cancels without moving the leaf", async () => {
		const tree = gate();
		const { session, sessionManager } = await createHarness(pi =>
			pi.on("session_before_tree", async () => {
				await tree.pass();
				return { cancel: true };
			}),
		);
		const root = sessionManager.appendMessage({ role: "user", content: "ancestor", timestamp: 1 });
		const leaf = sessionManager.appendMessage({ role: "user", content: "leaf", timestamp: 2 });

		expect(await expectHeldUntilOpened(session, tree, session.navigateTree(root))).toMatchObject({ cancelled: true });
		expect(sessionManager.getLeafId()).toBe(leaf);
	});

	it("reports the replacement identity to session_switch extensions before /new returns", async () => {
		let reported: { reason: string; sessionId: string; sessionFile: string | undefined } | undefined;
		const { session, sessionManager } = await createHarness(pi =>
			pi.on("session_switch", (event, ctx) => {
				reported = {
					reason: event.reason,
					sessionId: ctx.sessionManager.getSessionId(),
					sessionFile: ctx.sessionManager.getSessionFile(),
				};
			}),
		);
		const previousSessionId = sessionManager.getSessionId();

		expect(await session.newSession()).toBe(true);

		expect(reported).toMatchObject({ reason: "new", sessionId: sessionManager.getSessionId() });
		expect(reported?.sessionId).not.toBe(previousSessionId);
		expect(await Bun.file(reported!.sessionFile!).exists()).toBe(true);
	});

	/** Event types the session forwards for one agent message, i.e. whether it still listens to its agent. */
	async function forwardedEvents(agent: Agent, session: AgentSession, text: string): Promise<string[]> {
		const observed: string[] = [];
		const unsubscribe = session.subscribe(event => observed.push(event.type));
		try {
			agent.emitExternalEvent({ type: "message_end", message: assistantMsg(text) });
			await session.settleInFlightMessagePersistence();
		} finally {
			unsubscribe();
		}
		return observed;
	}

	it("starts the new session and keeps answering when its memory context reset fails", async () => {
		const { agent, session } = await createHarness();
		const reset = spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
			new Error("memory prompt rebuild failed"),
		);
		try {
			expect(await session.newSession()).toBe(true);
		} finally {
			reset.mockRestore();
		}
		expect(await forwardedEvents(agent, session, "after reset failure")).toContain("message_end");
	});

	it("reports a failure after the commit and still answers in the new session", async () => {
		const { agent, session, sessionManager } = await createHarness();
		const previousSessionId = sessionManager.getSessionId();
		const reload = spyOn(session.scheduledPrompts, "reload").mockImplementationOnce(() => {
			throw new Error("scheduled prompts reload failed");
		});
		try {
			await expect(session.newSession()).rejects.toThrow("scheduled prompts reload failed");
		} finally {
			reload.mockRestore();
		}
		expect(sessionManager.getSessionId()).not.toBe(previousSessionId);
		expect(await forwardedEvents(agent, session, "after late failure")).toContain("message_end");
	});

	it("does not reattach agent subscriptions when dispose finishes while newSession awaits mode reconciliation", async () => {
		const reconcile = gate();
		const { agent, session } = await createHarness();
		session.setSessionSwitchReconciler(reconcile.pass);

		const starting = session.newSession();
		await reconcile.reached;
		await session.dispose();
		reconcile.open();
		await starting;

		expect(await forwardedEvents(agent, session, "after dispose")).toEqual([]);
	});

	it("preserves a nested transition's agent disconnect when an outer newSession unwinds", async () => {
		const childDisconnected = gate();
		const target: { file?: string } = {};
		let childSwitch: Promise<boolean> | undefined;
		const { agent, session, sessionManager } = await createHarness(pi =>
			pi.on("session_switch", async () => {
				if (childSwitch || !target.file) return;
				// An unawaited nested transition can reach #disconnectFromAgent() while the outer hook unwinds.
				childSwitch = session.switchSession(target.file);
				await childDisconnected.reached;
			}),
		);
		const cwd = sessionManager.getCwd();
		const targetManager = SessionManager.create(cwd, path.join(cwd, "sessions"));
		await targetManager.ensureOnDisk();
		target.file = targetManager.getSessionFile();
		await targetManager.close();
		if (!target.file) throw new Error("Expected persisted target session");
		session.setSessionBeforeSwitchReconciler(childDisconnected.pass);

		expect(await session.newSession()).toBe(true);
		expect(childSwitch).toBeDefined();

		try {
			expect(await forwardedEvents(agent, session, "while child disconnected")).toEqual([]);
		} finally {
			childDisconnected.open();
		}
		expect(await childSwitch!).toBe(true);
	});
});

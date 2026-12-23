import { afterEach, expect, it, vi } from "bun:test";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, type SessionOptions, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const CALL_ID = "toolu_running";
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

/** Start a turn whose only tool call runs until `settle` resolves. */
async function startTool(name: string, settle: (signal?: AbortSignal) => Promise<void>, options: SessionOptions = {}) {
	const started = Promise.withResolvers<void>();
	const tool = stubTool(name, async (_id, _params, signal) => {
		started.resolve();
		await settle(signal);
		return { content: [{ type: "text", text: `${name} settled` }] };
	});
	const created = h.create({
		tools: [tool],
		toolRegistry: new Map([[name, tool]]),
		mock: {
			responses: [{ content: [{ type: "toolCall", id: CALL_ID, name, arguments: {} }] }],
			handler: { content: ["done"] },
		},
		...options,
	});
	const prompt = created.session.prompt(`run ${name}`);
	await started.promise;
	return { ...created, prompt };
}

/** A running tool that settles when the turn is aborted, like `wait` on a long job, in an on-disk session. */
async function startAbortableTool(toolName = "wait") {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => ({
			compaction: {
				summary: "compacted",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	}, sessionManager);
	const settings = { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false };
	const { session, prompt } = await startTool(
		toolName,
		signal => {
			const aborted = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			return aborted.promise;
		},
		{ settings, sessionManager, extensionRunner },
	);
	const sessionFile = sessionManager.getSessionFile()!;
	/** Roles of the old session file's entries carrying the running call, read back from disk. */
	const persisted = async () => {
		await prompt;
		await sessionManager.flush();
		const reopened = await SessionManager.open(sessionFile, h.dir.join("sessions"));
		return reopened.getEntries().flatMap(entry => {
			if (entry.type !== "message") return [];
			const { message } = entry;
			if (message.role === "toolResult") return message.toolCallId === CALL_ID ? ["toolResult"] : [];
			if (message.role !== "assistant") return [];
			return message.content.some(block => block.type === "toolCall" && block.id === CALL_ID) ? ["assistant"] : [];
		});
	};
	return { session, sessionManager, sessionFile, persisted };
}

it("keeps the interrupted tool's result when /compact aborts it", async () => {
	const { session, sessionManager, persisted } = await startAbortableTool();
	await session.compact();
	expect(await persisted()).toEqual(["assistant", "toolResult"]);
	expect(sessionManager.getEntries().some(entry => entry.type === "compaction")).toBe(true);
});

it("does not record a rewind the interrupted turn never applied", async () => {
	const { session, persisted } = await startAbortableTool("rewind");
	await session.compact();
	expect(await persisted()).toEqual(["assistant"]);
});

it("keeps the interrupted tool's result in the old session on /new and on a session switch", async () => {
	const fresh = await startAbortableTool();
	await fresh.session.newSession();
	expect(await fresh.persisted()).toEqual(["assistant", "toolResult"]);
	expect(fresh.sessionManager.getSessionFile()).not.toBe(fresh.sessionFile);

	const target = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	target.appendMessage({ role: "user", content: "other session", timestamp: Date.now() });
	await target.flush();
	const switched = await startAbortableTool();
	await switched.session.switchSession(target.getSessionFile()!);
	expect(await switched.persisted()).toEqual(["assistant", "toolResult"]);
	expect(switched.sessionManager.getSessionFile()).toBe(target.getSessionFile());
});

// Failure mode: saves still queued when /compact commits land after the compaction entry: the live context lacks those
// messages, and a resumed session replays them after the summary.
it("lands the saves still queued at /compact before the compaction entry", async () => {
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.join("sessions"));
	const extensionRunner = await h.extensions(pi => {
		pi.on("session_before_compact", async event => ({
			compaction: {
				summary: "compacted",
				shortSummary: undefined,
				firstKeptEntryId: event.preparation.firstKeptEntryId,
				tokensBefore: event.preparation.tokensBefore,
				details: {},
			},
		}));
	}, sessionManager);
	const { session } = h.create({
		settings: { "compaction.keepRecentTokens": 1, "compaction.autoContinue": false },
		sessionManager,
		extensionRunner,
	});
	await session.prompt("first request");
	// Saves run one after another, so most of a burst is still queued when compaction starts in the same job.
	for (let row = 1; row <= 50; row++) {
		const message = assistantMessage(sonnet(), [{ type: "text", text: `burst row ${row}` }]);
		session.agent.emitExternalEvent({ type: "message_end", message });
	}
	await session.compact();
	await session.settleInFlightMessagePersistence();
	await sessionManager.flush();

	const resumed = await SessionManager.open(sessionManager.getSessionFile()!, h.dir.join("sessions"));
	try {
		const [live, persisted] = [session.agent.state.messages, resumed.buildSessionContext().messages].map(messages =>
			messages.map(message => `${message.role} ${JSON.stringify("content" in message ? message.content : "")}`),
		);
		expect(live).toEqual(persisted);
		// Agreement alone also holds when the queued saves are dropped from both; the last one must be in the file.
		const lastRow = resumed
			.getBranch()
			.filter(
				entry =>
					entry.type === "message" &&
					"content" in entry.message &&
					JSON.stringify(entry.message.content).includes("burst row 50"),
			);
		expect(lastRow).toHaveLength(1);
	} finally {
		await resumed.close();
	}
});

/**
 * Regression (#18450): a tool that settles inside dispose's bounded run drain must still reach
 * session subscribers as `tool_execution_end`; one that outlives the drain must not be forwarded.
 */
async function startUncancellableTool() {
	// Ignores abort and settles only when released, like a client-bridge read.
	const release = Promise.withResolvers<void>();
	const started = await startTool("read", () => release.promise);
	started.prompt.catch(() => {});
	const forwardedEnds: string[] = [];
	started.session.subscribe(event => {
		if (event.type === "tool_execution_end") forwardedEnds.push(event.toolCallId);
	});
	return { ...started, release: () => release.resolve(), forwardedEnds };
}

it("delivers the terminal tool event when the tool settles during dispose's bounded drain", async () => {
	const { session, agent, release, forwardedEnds, prompt } = await startUncancellableTool();
	// Detaching the provider interceptor is the first step of the bounded run drain; settle the
	// tool exactly there, after every earlier teardown stage.
	const setInterceptor = agent.setProviderResponseInterceptor.bind(agent);
	vi.spyOn(agent, "setProviderResponseInterceptor").mockImplementation(interceptor => {
		setInterceptor(interceptor);
		if (interceptor === undefined && session.isDisposed) release();
	});

	await session.dispose();
	await prompt.catch(() => {});
	expect(forwardedEnds).toEqual([CALL_ID]);
});

it("does not forward a tool end that lands after dispose's drain deadline", async () => {
	const { session, agent, release, forwardedEnds, prompt } = await startUncancellableTool();

	await session.dispose({ drainTimeoutMs: 20 });
	release();
	await agent.waitForIdle();
	await prompt.catch(() => {});
	expect(forwardedEnds).toEqual([]);
});

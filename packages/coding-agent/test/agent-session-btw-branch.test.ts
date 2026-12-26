import { afterEach, expect, it, vi } from "bun:test";
import { parseSessionFile } from "@oh-my-pi/omp-stats/parser";
import type { AssistantMessage, ImageContent, Model } from "@oh-my-pi/pi-ai";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionHandler,
	SessionBeforeBranchEvent,
	SessionBeforeBranchResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { journalCompletion } from "@oh-my-pi/pi-coding-agent/session/model-usage-journal";
import { createAssistantMessage } from "./helpers/agent-session-setup";
import { createTestImageDescriptions } from "./helpers/image-description";
import {
	createExtensionSession,
	createTestRegistry,
	createTestSession,
	disposeTestSessions,
	harnessDir,
	onDispose,
	sonnet,
	type TestSessionOptions,
} from "./helpers/t-agent-session-7";

const BUSY = "Cannot branch /btw while session maintenance or user work is still running";
const CHANGED = "Cannot branch /btw: session changed since /btw started";
const THINKING = "Check the failure mode first.";
const ANSWER = "The fix is to branch the side answer.";

function btwAssistant(): AssistantMessage {
	return {
		...createAssistantMessage(""),
		content: [
			{ type: "thinking", thinking: THINKING, thinkingSignature: "sig" },
			{ type: "redactedThinking", data: "encrypted-side-channel-thinking" },
			{ type: "text", text: ANSWER },
		],
		providerPayload: { type: "openaiResponsesHistory", items: [{ id: "side-channel" }] },
	};
}

/** The branch ends with the user's question and the /btw answer stripped of signatures and provider payload. */
function expectPromoted(session: AgentSession, question: string): void {
	expect(session.messages.slice(-2)).toEqual([
		expect.objectContaining({ role: "user", content: [{ type: "text", text: question }], attribution: "user" }),
		expect.objectContaining({
			role: "assistant",
			providerPayload: undefined,
			content: [
				{ type: "thinking", thinking: THINKING },
				{ type: "text", text: ANSWER },
			],
		}),
	]);
}

interface BtwOptions {
	inMemory?: boolean;
	model?: Model;
	onBranch?: ExtensionHandler<SessionBeforeBranchEvent, SessionBeforeBranchResult>;
}

/** A seeded session (persisted unless `inMemory`) whose text-only requests get images described as "A red square.". */
async function btwSession({ inMemory, model, onBranch }: BtwOptions = {}) {
	const registry = createTestRegistry();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const descriptions = createTestImageDescriptions({
		...registry,
		settings,
		artifactsDir: harnessDir().path(),
		description: "A red square.",
	});
	const options: TestSessionOptions = {
		model,
		responses: [{ content: ["ok"] }],
		settings,
		registry,
		sessionManager: inMemory ? undefined : "persisted",
		agent: { transformProviderContext: descriptions.transform },
	};
	const { session, mock } = onBranch
		? await createExtensionSession(pi => pi.on("session_before_branch", onBranch), options)
		: createTestSession(options);
	session.sessionManager.appendMessage({ role: "user", content: "seed", timestamp: Date.now() });
	session.sessionManager.appendMessage(createAssistantMessage("seed response"));
	session.agent.replaceMessages(session.sessionManager.buildSessionContext().messages);
	await session.sessionManager.flush();
	return { session, mock, visionCalls: descriptions.calls, originalFile: session.sessionFile };
}

function branch(session: AgentSession, question = "question", sessionId?: string, images?: ImageContent[]) {
	const { sessionManager } = session;
	const leafId = sessionManager.getLeafId()!;
	return session.branchFromBtw(question, btwAssistant(), leafId, sessionId ?? sessionManager.getSessionId(), images);
}

afterEach(async () => {
	await disposeTestSessions();
	vi.restoreAllMocks();
});

async function expectBusy({ session, originalFile }: { session: AgentSession; originalFile?: string }) {
	await expect(branch(session)).rejects.toThrow(BUSY);
	expect(session.sessionFile).toBe(originalFile);
}

it.each<[string, BtwOptions["onBranch"]]>([
	["creates a persisted branch with the /btw user input and complete assistant message", undefined],
	["syncs promoted messages into live context when hooks skip restore", () => ({ skipConversationRestore: true })],
])("%s", async (_label, onBranch) => {
	const { session, originalFile } = await btwSession({ onBranch });
	const originalRaw = await Bun.file(originalFile!).text();

	const result = await branch(session, "why did this fail?");

	expect(result).toEqual({ cancelled: false, sessionFile: session.sessionFile });
	expect(result.sessionFile).not.toBe(originalFile);
	expect(await Bun.file(originalFile!).text()).toBe(originalRaw);
	expectPromoted(session, "why did this fail?");
});

it.each([
	["a vision model", ["text", "image"]],
	["a text-only model, with a vision description", ["text"]],
] as const)("keeps the images of the /btw question in the branch for %s", async (_label, input) => {
	const { session, mock, visionCalls } = await btwSession({ model: { ...sonnet(), input: [...input] } });
	const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
	const asked = "what is wrong here? [Image #1]";

	await branch(session, asked, undefined, [screenshot]);

	expect(session.messages.at(-2)).toMatchObject({
		role: "user",
		content: [{ type: "text", text: asked }, screenshot],
	});
	// The next request carries the branched image, or its description for a text-only model.
	await session.prompt("continue");
	const textOnly = input.length === 1;
	const request = mock.calls.at(-1)?.context.messages ?? [];
	const question = JSON.stringify(request.find(m => JSON.stringify(m.content).includes("what is wrong"))?.content);
	expect(question.includes('"type":"image"')).toBe(!textOnly);
	expect(question.includes("A red square.")).toBe(textOnly);
	expect(visionCalls).toHaveLength(textOnly ? 1 : 0);
});

it("does not record a late advisor turn into a /btw branch", async () => {
	const { session } = await btwSession();
	session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	session.toggleAdvisorEnabled();
	const createBranchedSession = session.sessionManager.createBranchedSession.bind(session.sessionManager);
	vi.spyOn(session.sessionManager, "createBranchedSession").mockImplementation(parentId => {
		const result = createBranchedSession(parentId);
		const lateMessage = btwAssistant();
		lateMessage.usage.cost.total = 9;
		session.getAdvisorAgent()!.emitExternalEvent({ type: "message_end", message: lateMessage });
		return result;
	});

	expect((await branch(session)).cancelled).toBe(false);
	const replacementFile = session.sessionFile!;
	await session.dispose();
	expect((await loadAdvisorTranscriptCosts(replacementFile)).get("")).toBeUndefined();
});

it("branches past the usage the /btw answer recorded, leaving that usage in the original session", async () => {
	const { session } = await btwSession();
	const { sessionManager } = session;
	const leafId = sessionManager.getLeafId()!;
	const usageEntries = () => sessionManager.getEntries().filter(entry => entry.type === "model_usage");
	journalCompletion(sessionManager, { purpose: "btw" })!(btwAssistant());
	journalCompletion(sessionManager, { purpose: "title" })!(btwAssistant());
	expect(usageEntries()).toHaveLength(2);

	await session.branchFromBtw("question", btwAssistant(), leafId, sessionManager.getSessionId());
	expectPromoted(session, "question");
	expect(usageEntries()).toEqual([]);
});

it.each([
	["the original session's usage record", true],
	["the branch, when the usage record was never written", false],
])("counts a branched /btw answer once in omp stats, from %s", async (_label, recorded) => {
	const { session, originalFile } = await btwSession();
	const { sessionManager } = session;
	const leafId = sessionManager.getLeafId()!;
	const answer = btwAssistant();
	answer.usage = { ...answer.usage, input: 4321, totalTokens: 4321 };
	if (recorded) journalCompletion(sessionManager, { purpose: "btw" })!(answer);
	await session.branchFromBtw("question", answer, leafId, sessionManager.getSessionId());
	await sessionManager.flush();

	const counted = await Promise.all(
		[originalFile!, session.sessionFile!].map(async file => {
			const { stats } = await parseSessionFile(file);
			return stats.filter(row => row.usage.input === 4321).length;
		}),
	);
	expect(counted).toEqual(recorded ? [1, 0] : [0, 1]);
	// The answer keeps its usage in the branch, where it measures the context.
	expect(session.messages.at(-1)).toMatchObject({ role: "assistant", usage: { input: 4321 } });
});

it("refuses when anything but usage followed the question, even under a later usage record", async () => {
	const { session, originalFile } = await btwSession();
	const { sessionManager } = session;
	const leafId = sessionManager.getLeafId()!;
	sessionManager.appendCustomEntry("extension-state", { saved: true });
	journalCompletion(sessionManager, { purpose: "btw" })!(btwAssistant());
	await expect(
		session.branchFromBtw("question", btwAssistant(), leafId, sessionManager.getSessionId()),
	).rejects.toThrow(CHANGED);
	expect(session.sessionFile).toBe(originalFile);
});

it("honors session_before_branch cancellation without creating a branch", async () => {
	const events: SessionBeforeBranchEvent[] = [];
	const { session, originalFile } = await btwSession({
		onBranch: event => {
			events.push(event);
			return { cancel: true };
		},
	});

	expect(await branch(session)).toEqual({ cancelled: true, sessionFile: originalFile });
	expect(session.sessionFile).toBe(originalFile);
	const entryId = session.sessionManager.getLeafId();
	expect(events).toEqual([expect.objectContaining({ type: "session_before_branch", reason: "btw", entryId })]);
});

it("refuses when the session leaf advances while a branch hook is pending", async () => {
	const hookStarted = Promise.withResolvers<void>();
	const hookRelease = Promise.withResolvers<void>();
	onDispose(() => hookRelease.resolve());
	const { session, originalFile } = await btwSession({
		onBranch: async () => {
			hookStarted.resolve();
			await hookRelease.promise;
		},
	});

	const branching = branch(session);
	await hookStarted.promise;
	session.sessionManager.appendMessage({ role: "user", content: "late work", timestamp: Date.now() });
	await session.sessionManager.flush();
	hookRelease.resolve();

	await expect(branching).rejects.toThrow(CHANGED);
	expect(session.sessionFile).toBe(originalFile);
});

it.each([
	// A resumed/branched session preserves the entry id, so the leaf still matches.
	["the authorized session id no longer matches the loaded session", {}, "some-other-session", CHANGED],
	["the session is in-memory", { inMemory: true }, undefined, "Cannot branch /btw: session is not persisted"],
] as const)("refuses when %s", async (_label, options, sessionId, error) => {
	const { session, originalFile } = await btwSession(options);
	await expect(branch(session, "question", sessionId)).rejects.toThrow(error);
	expect(session.sessionFile).toBe(originalFile);
});

// Real streaming refusal through the same guard is covered by agent-session-fork-at-entry.
it.each(["isStreaming", "isCompacting"])("refuses to branch /btw while %s", async flag => {
	const harness = await btwSession();
	Object.defineProperty(harness.session, flag, { get: () => true });
	await expectBusy(harness);
});

it("refuses to branch /btw while user bash work is running", async () => {
	const harness = await btwSession();
	// The bun running this test, by path (PATH's `bun` may be a shim); `ready` proves the work is running.
	const bun = `'${process.execPath.replaceAll("'", `'\\''`)}'`;
	const ready = Promise.withResolvers<void>();
	const bash = harness.session.executeBash(
		`${bun} -e "console.log('ready'); await Bun.sleep(60_000)"`,
		chunk => chunk.includes("ready") && ready.resolve(),
		{ useUserShell: false },
	);
	onDispose(() => {
		harness.session.abortBash();
		return bash.catch(() => undefined);
	});
	await Promise.race([ready.promise, bash.then(() => Promise.reject(new Error("bash ended before it ran")))]);
	await expectBusy(harness);
});

it("refuses to branch /btw while user Python work is running", async () => {
	const harness = await btwSession();
	const abortController = new AbortController();
	onDispose(() => abortController.abort());
	harness.session.trackEvalExecution(Promise.withResolvers<void>().promise, abortController).catch(() => undefined);
	await expectBusy(harness);
});

it("refuses when post-prompt work starts a turn while a branch hook is pending", async () => {
	const harness = await btwSession({ onBranch: async () => undefined });
	const { session } = harness;
	session.queueDeferredMessage({ role: "custom", customType: "hidden", content: "", display: false, timestamp: 0 });
	await expectBusy(harness);
});

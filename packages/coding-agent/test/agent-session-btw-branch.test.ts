import { afterEach, expect, it, vi } from "bun:test";
import * as path from "node:path";
import type { ImageContent, Model } from "@oh-my-pi/pi-ai";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type {
	ExtensionHandler,
	SessionBeforeBranchEvent,
	SessionBeforeBranchResult,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { BtwHistoryTurn } from "@oh-my-pi/pi-coding-agent/session/btw-history-model";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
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
const ANSWER = "The fix is to branch the side answer.";

const turn = (question: string, answer = ANSWER, images?: ImageContent[]): BtwHistoryTurn => ({
	question,
	answer,
	images,
	status: "complete",
	createdAt: 1,
	updatedAt: 2,
});

/** Each message of the live context as its role and text. */
const conversation = (session: AgentSession) =>
	session.messages.map(message => {
		const content = "content" in message ? message.content : [];
		const text =
			typeof content === "string" ? content : content.map(part => ("text" in part ? part.text : part.type));
		return `${message.role}: ${text}`;
	});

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

const branch = (session: AgentSession, turns = [turn("question")], leafId = session.sessionManager.getLeafId()!) =>
	session.branchFromBtw(leafId, turns);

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

	const result = await branch(session, [turn("why did this fail?")]);

	expect(result).toEqual({ cancelled: false, sessionFile: session.sessionFile });
	expect(result.sessionFile).not.toBe(originalFile);
	expect(await Bun.file(originalFile!).text()).toBe(originalRaw);
	expect(conversation(session).slice(-2)).toEqual(["user: why did this fail?", `assistant: ${ANSWER}`]);
	// The original session recorded the request: counting its cost here too would bill it twice.
	expect(session.messages.at(-1)).toMatchObject({ usage: { totalTokens: 0, cost: { total: 0 } } });
});

it("branches every answered turn where the topic was asked, after main has moved on", async () => {
	const { session } = await btwSession();
	const { sessionManager } = session;
	const asked = sessionManager.getLeafId()!;
	sessionManager.appendMessage({ role: "user", content: "later work", timestamp: Date.now() });
	sessionManager.appendMessage(createAssistantMessage("later reply"));
	await sessionManager.flush();

	await branch(session, [turn("why?", "Because."), turn("unanswered?", ""), turn("and then?", "Done.")], asked);

	expect(conversation(session)).toEqual([
		"user: seed",
		"assistant: seed response",
		"user: why?",
		"assistant: Because.",
		"user: and then?",
		"assistant: Done.",
	]);
});

it("writes the branch beside the session, which stays where it is", async () => {
	const { session, originalFile } = await btwSession();
	const { sessionManager } = session;
	const asked = sessionManager.getLeafId()!;
	sessionManager.appendMessage({ role: "user", content: "later work", timestamp: Date.now() });
	sessionManager.appendMessage(createAssistantMessage("later reply"));
	await sessionManager.flush();
	const originalRaw = await Bun.file(originalFile!).text();
	const live = conversation(session);

	const branch = await session.writeBtwBranch(asked, [turn("why?", "Because.")]);

	expect(session.sessionFile).toBe(originalFile);
	expect(conversation(session)).toEqual(live);
	expect(await Bun.file(originalFile!).text()).toBe(originalRaw);
	const written = await SessionManager.open(branch.file, undefined, undefined, { throwIfMissing: true });
	expect(written.getSessionId()).toBe(branch.id);
	expect(written.buildSessionContext().messages.map(message => message.role)).toEqual([
		"user",
		"assistant",
		"user",
		"assistant",
	]);
	expect(written.buildSessionContext().messages.at(-1)).toMatchObject({ content: [{ text: "Because." }] });
	await written.close();
	// The original still takes writes of its own.
	sessionManager.appendMessage({ role: "user", content: "more work", timestamp: Date.now() });
	await sessionManager.flush();
	expect(await Bun.file(originalFile!).text()).toContain("more work");
});

it.each(["in place", "beside the session"])("carries spills but not the side history into a branch %s", async where => {
	const { session } = await btwSession();
	const artifacts = session.sessionManager.getArtifactsDir()!;
	await Bun.write(path.join(artifacts, "local", "7.log"), "spill");
	await Bun.write(path.join(artifacts, "btw-history", "topic.json"), "{}");

	const file =
		where === "in place"
			? (await branch(session)).sessionFile!
			: (await session.writeBtwBranch(session.sessionManager.getLeafId()!, [turn("why?")])).file;
	await session.sessionManager.waitForArtifactCopy();

	const copied = file.slice(0, -".jsonl".length);
	expect(await Bun.file(path.join(copied, "local", "7.log")).text()).toBe("spill");
	expect(await Bun.file(path.join(copied, "btw-history", "topic.json")).exists()).toBe(false);
});

it("keeps the results of the tool calls main was waiting for when the topic was asked", async () => {
	const { session } = await btwSession();
	const { sessionManager } = session;
	const asked = sessionManager.appendMessage({
		...createAssistantMessage(""),
		content: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "a" } }],
		stopReason: "toolUse",
	});
	sessionManager.appendMessage({
		role: "toolResult",
		toolCallId: "call-1",
		toolName: "read",
		content: [{ type: "text", text: "file a" }],
		isError: false,
		timestamp: Date.now(),
	});
	sessionManager.appendMessage(createAssistantMessage("later reply"));
	await sessionManager.flush();

	await branch(session, [turn("why?", "Because.")], asked);

	expect(conversation(session).slice(2)).toEqual([
		"assistant: toolCall",
		"toolResult: file a",
		"user: why?",
		"assistant: Because.",
	]);
});

it.each([
	["a vision model", ["text", "image"]],
	["a text-only model, with a vision description", ["text"]],
] as const)("keeps the images of the /btw question in the branch for %s", async (_label, input) => {
	const { session, mock, visionCalls } = await btwSession({ model: { ...sonnet(), input: [...input] } });
	const screenshot: ImageContent = { type: "image", data: "c2NyZWVuc2hvdA==", mimeType: "image/png" };
	const asked = "what is wrong here? [Image #1]";

	await branch(session, [turn(asked, ANSWER, [screenshot])]);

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
		const lateMessage = createAssistantMessage("late advice");
		lateMessage.usage.cost.total = 9;
		session.getAdvisorAgent()!.emitExternalEvent({ type: "message_end", message: lateMessage });
		return result;
	});

	expect((await branch(session)).cancelled).toBe(false);
	const replacementFile = session.sessionFile!;
	await session.dispose();
	expect((await loadAdvisorTranscriptCosts(replacementFile)).get("")).toBeUndefined();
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

it("leaves out work that lands while a branch hook is pending", async () => {
	const hookStarted = Promise.withResolvers<void>();
	const hookRelease = Promise.withResolvers<void>();
	onDispose(() => hookRelease.resolve());
	const { session } = await btwSession({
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

	expect((await branching).cancelled).toBe(false);
	expect(conversation(session)).toEqual([
		"user: seed",
		"assistant: seed response",
		"user: question",
		`assistant: ${ANSWER}`,
	]);
});

it.each([
	["the loaded session lacks the message it was asked at", {}, "another-session's-entry", "lacks the message"],
	["the session is in-memory", { inMemory: true }, undefined, "Cannot branch /btw: session is not persisted"],
] as const)("refuses when %s", async (_label, options, leafId, error) => {
	const { session, originalFile } = await btwSession(options);
	await expect(branch(session, undefined, leafId)).rejects.toThrow(error);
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

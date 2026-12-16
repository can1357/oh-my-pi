import { expect, it, spyOn } from "bun:test";
import * as path from "node:path";
import type { Message, UserMessage } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { SessionMemory } from "@oh-my-pi/pi-coding-agent/session/session-memory";
import { assistantMessage, useSessionHarness, userMessage } from "./helpers/agent-session-8";

const harness = useSessionHarness();
const sessionDir = () => path.join(harness.cwd, "sessions");

/** Records one `eval` call and its result, as a process that ran eval would persist them. */
function appendEval(manager: SessionManager, id: string): void {
	const call = { type: "toolCall" as const, id, name: "eval", arguments: { code: "print(6*7)" } };
	manager.appendMessage(assistantMessage([call], { stopReason: "toolUse" }));
	manager.appendMessage({
		role: "toolResult",
		toolCallId: id,
		toolName: "eval",
		content: [{ type: "text", text: "42" }],
		isError: false,
		timestamp: Date.now(),
	});
}

/** Persists a session with one user message and an `eval` call; returns its file. */
async function seedSession(content: UserMessage["content"] = "use eval"): Promise<string> {
	const seed = SessionManager.create(harness.cwd, sessionDir());
	seed.appendMessage(userMessage(content));
	appendEval(seed, "eval-1");
	await seed.flush();
	const file = seed.getSessionFile();
	if (!file) throw new Error("Expected a persisted session");
	return file;
}

/** One omp process on the session file: reopen it and wire an eval-capable session. */
async function openProcess(file: string, label: string) {
	const manager = await SessionManager.open(file, sessionDir());
	const { session, mock } = harness.create({
		mock: { provider: "anthropic", handler: { content: ["OK"] } },
		sessionManager: manager,
		messages: manager.buildSessionContext().messages,
		agent: { convertToLlm },
		config: {
			evalToolSession: {
				cwd: harness.cwd,
				hasUI: false,
				settings: Settings.isolated(),
				getSessionFile: () => file,
				getSessionSpawns: () => null,
				getEvalSessionId: () => `eval-resume-${label}`,
			},
		},
	});
	const prompt = async (text: string): Promise<Message[]> => {
		await session.prompt(text);
		await session.waitForIdle();
		await manager.flush();
		return structuredClone(mock.calls.at(-1)!.context.messages);
	};
	return { session, manager, prompt };
}

function expectPrefix(request: Message[], previous: Message[]): void {
	const strip = (messages: Message[]) => messages.map(message => ({ role: message.role, content: message.content }));
	expect(strip(request).slice(0, previous.length)).toEqual(strip(previous));
}

it("finds an eval call before the kept point on resume without retaining the old reply", async () => {
	const seed = SessionManager.create(harness.cwd, sessionDir());
	seed.appendMessage(userMessage("compute"));
	const call = { type: "toolCall" as const, id: "old", name: "eval", arguments: { code: "print(42)" } };
	const reply = assistantMessage([{ type: "text", text: "reasoning".repeat(500) }, call], { stopReason: "toolUse" });
	const id = seed.appendMessage(reply);
	const kept = seed.appendMessage(userMessage("next"));
	seed.appendMessage(assistantMessage());
	seed.appendCompaction("summary", undefined, kept, 1000);
	await seed.flush();
	const file = seed.getSessionFile()!;
	await seed.close();

	const { manager } = await openProcess(file, "compacted");
	expect(manager.getBranch().some(e => e.type === "custom_message" && e.customType === "eval-state-context")).toBe(
		true,
	);
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Missing compacted reply");
	expect(Object.getOwnPropertyDescriptor(entry.message, "content")?.get).toBeDefined();
	expect(entry.message.content).toEqual(reply.content);
});

it("uses the resident eval result without reading stowed assistant content on a context rebuild", async () => {
	const seed = SessionManager.create(harness.cwd, sessionDir());
	seed.appendMessage(userMessage("compute"));
	const id = seed.appendMessage(assistantMessage([{ type: "text", text: "before".repeat(1000) }]));
	appendEval(seed, "completed");
	const kept = seed.appendMessage(userMessage("next"));
	seed.appendMessage(assistantMessage());
	seed.appendCompaction("summary", undefined, kept, 1000);
	await seed.flush();
	const file = seed.getSessionFile()!;
	await seed.close();

	const { session, manager } = await openProcess(file, "completed");
	const entry = manager.getEntry(id);
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("Missing compacted reply");
	const load = Object.getOwnPropertyDescriptor(entry.message, "content")!.get!;
	let reads = 0;
	Object.defineProperty(entry.message, "content", {
		get() {
			reads++;
			return load.call(this);
		},
	});
	const context = session.buildDisplaySessionContext();
	expect(
		context.messages.some(message => message.role === "custom" && message.customType === "eval-state-context"),
	).toBe(true);
	expect(reads).toBe(0);
});

// #15736: each process resuming `eval` history must resend the previous process's request as a prefix, or the prompt
// cache misses from the eval-state-context slot on. That includes a snapshot an in-process history rewrite (shake,
// prune, dropping images) appended; eval run after the last snapshot still gets a fresh one.
it("keeps every process's request as the next resumed request's prefix", async () => {
	const file = await seedSession([
		{ type: "text", text: "use eval on this screenshot" },
		{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" },
	]);
	const live = await openProcess(file, "live");
	await live.prompt("Reply OK 1.");
	appendEval(live.manager, "eval-2");
	expect((await live.session.dropImages()).removed).toBe(1);
	const liveRequest = await live.prompt("Reply OK 2.");
	const snapshot = liveRequest.findIndex(
		(message, index) => index > 0 && liveRequest[index - 1]?.role === "toolResult" && message.role === "developer",
	);
	expect(snapshot).toBeGreaterThan(0);

	// One `omp -p --continue` process: prompt once, optionally record an eval call.
	const runProcess = async (label: string, evalCallId?: string): Promise<Message[]> => {
		const proc = await openProcess(file, label);
		const request = await proc.prompt(`Reply OK ${label}.`);
		if (evalCallId) appendEval(proc.manager, evalCallId);
		await proc.manager.flush();
		return request;
	};
	const third = await runProcess("3", "eval-3");
	const fourth = await runProcess("4");
	const fifth = await runProcess("5");
	expectPrefix(third, liveRequest);
	expectPrefix(fourth, third);
	expectPrefix(fifth, fourth);
	const evalResult = fourth.findIndex(message => message.role === "toolResult" && message.toolCallId === "eval-3");
	expect(fourth[evalResult + 1]?.role).toBe("developer");
});

// Tree navigation persists the snapshot its rebuild appends; revisiting a node must reuse that entry, not add
// another hidden sibling and move the leaf onto it.
it("adds no snapshot entries when the tree revisits a node", async () => {
	const live = await openProcess(await seedSession(), "tree");
	await live.prompt("Reply OK 1.");
	const entries = live.manager.getEntries();
	const evalResult = entries.find(entry => entry.type === "message" && entry.message.role === "toolResult")!;
	const prompt = entries.findLast(entry => entry.type === "message" && entry.message.role === "user")!;
	const snapshotEntries = () =>
		live.manager
			.getEntries()
			.filter(entry => entry.type === "custom_message" && entry.customType === "eval-state-context");
	const before = snapshotEntries().length;

	for (let visit = 0; visit < 3; visit++) {
		await live.session.navigateTree(prompt.id);
		await live.session.navigateTree(evalResult.id);
	}
	expect(snapshotEntries()).toHaveLength(before);
	expect(snapshotEntries().map(entry => entry.id)).toContain(live.manager.getLeafId() ?? "");
});

/** A switch that rolls back must leave the target session's journal as it found it. */
it("writes no snapshot into the target of a failed session switch", async () => {
	const targetFile = await seedSession();
	const before = await Bun.file(targetFile).text();
	const live = await openProcess(await seedSession("other"), "switch");
	spyOn(SessionMemory.prototype, "resetContextForNewTranscript").mockRejectedValueOnce(
		new Error("forced switch failure"),
	);

	await expect(live.session.switchSession(targetFile, { onCwdChange: async () => true })).rejects.toThrow(
		"forced switch failure",
	);
	expect(await Bun.file(targetFile).text()).toBe(before);
});

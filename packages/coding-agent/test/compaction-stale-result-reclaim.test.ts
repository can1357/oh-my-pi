import { afterEach, describe, expect, it, vi } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { SUPERSEDED_NOTICE, USELESS_NOTICE } from "@oh-my-pi/pi-agent-core/compaction/pruning";
import type { Model, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { assistantMessage, sonnet, useSessionHarness } from "./helpers/agent-session-9";
import { createPrefixBindingModel } from "./helpers/Ucodingagen19";

const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

const OLD_READ = "old file contents\n".repeat(100);
const NEW_READ = "new file contents\n".repeat(100);
const NO_MATCHES = "No matches found in any of the scanned files.\n".repeat(10);
const RESULT_IDS = ["read-old", "search", "read-new"];
const RECLAIMED = [SUPERSEDED_NOTICE, USELESS_NOTICE, NEW_READ];

/**
 * A session on `model` that read `src/foo.ts`, searched in vain and read the file again: the first read is
 * superseded and the search is flagged useless. Each call is its own turn and the model then answered, so a
 * request already sent every result; `batched` issues the three calls as one turn with no reply recorded since.
 * `keptId` is the prompt that started those reads.
 */
function seeded(model: Model, { batched = false }: { batched?: boolean } = {}) {
	h.auth.keys.setRuntime(model.provider, "test-key");
	const sessionManager = SessionManager.create(h.dir.path(), h.dir.path());
	sessionManager.appendMessage({ role: "user", content: "first question", timestamp: Date.now() });
	sessionManager.appendMessage(assistantMessage(model, [{ type: "text", text: "first answer" }]));
	const keptId = sessionManager.appendMessage({ role: "user", content: "Read foo twice.", timestamp: Date.now() });
	const calls: Array<[id: string, name: string, args: Record<string, unknown>, text: string]> = [
		["read-old", "read", { path: "src/foo.ts" }, OLD_READ],
		["search", "search", { pattern: "zzz" }, NO_MATCHES],
		["read-new", "read", { path: "src/foo.ts" }, NEW_READ],
	];
	const toolCalls = calls.map(([id, name, args]) => ({ type: "toolCall" as const, id, name, arguments: args }));
	if (batched) sessionManager.appendMessage(assistantMessage(model, toolCalls));
	for (const [index, [id, name, , text]] of calls.entries()) {
		if (!batched) sessionManager.appendMessage(assistantMessage(model, [toolCalls[index]!]));
		const result: ToolResultMessage = {
			role: "toolResult",
			toolCallId: id,
			toolName: name,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: Date.now(),
		};
		sessionManager.appendMessage(name === "search" ? { ...result, useless: true } : result);
	}
	if (!batched) sessionManager.appendMessage(assistantMessage(model, [{ type: "text", text: "Foo is unchanged." }]));
	const { session } = h.create({
		model,
		sessionManager,
		settings: {
			"compaction.enabled": false,
			"compaction.methodOrder": ["soft"],
			"compaction.keepRecentTokens": 1,
			"compaction.supersedeReads": true,
			"compaction.dropUseless": true,
			// A refusal ends the run instead of being retried.
			"retry.enabled": false,
		},
	});
	session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
	return { session, sessionManager, keptId };
}

const resultTexts = (messages: readonly AgentMessage[]) =>
	RESULT_IDS.map(id => {
		const result = messages.find(
			(message): message is ToolResultMessage => message.role === "toolResult" && message.toolCallId === id,
		);
		const block = result?.content[0];
		return block?.type === "text" ? block.text : undefined;
	});

const persistedResults = (sessionManager: SessionManager) =>
	RESULT_IDS.map(id =>
		JSON.stringify(
			sessionManager
				.getBranch()
				.find(
					entry =>
						entry.type === "message" && entry.message.role === "toolResult" && entry.message.toolCallId === id,
				),
		),
	);

/** A summary of everything before `keptId`, so the compaction keeps both reads and the search. */
const stubSummary = (keptId: string, preserveData?: Record<string, unknown>) =>
	vi.spyOn(compactionModule, "compact").mockImplementation(async preparation => ({
		summary: "summary",
		firstKeptEntryId: keptId,
		tokensBefore: preparation.tokensBefore,
		details: {},
		...(preserveData ? { preserveData } : {}),
	}));

describe("stale tool results and the provider prompt cache", () => {
	it("keeps sent stale results byte-identical on a normal turn and reclaims them at the next compaction", async () => {
		const model = sonnet();
		const { session, sessionManager, keptId } = seeded(model);
		const sent = persistedResults(sessionManager);

		const reply = assistantMessage(model, [{ type: "text", text: "Nothing else to do." }]);
		session.agent.emitExternalEvent({ type: "message_end", message: reply });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [reply] });
		await session.waitForIdle();
		expect(persistedResults(sessionManager)).toEqual(sent);
		expect(resultTexts(session.agent.state.messages)).toEqual([OLD_READ, NO_MATCHES, NEW_READ]);

		const compactSpy = stubSummary(keptId);
		await session.compact();
		expect(compactSpy).toHaveBeenCalledTimes(1);
		expect(resultTexts(session.agent.state.messages)).toEqual(RECLAIMED);

		await sessionManager.flush();
		const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, h.dir.path());
		expect(resultTexts(reloaded.buildSessionContext().messages)).toEqual(RECLAIMED);
	});

	// Bound thinking signed after a kept result stops verifying once the result changes.
	it.each<[string, Record<string, unknown> | undefined, Array<string | undefined>]>([
		["reclaims the kept tail behind a summary that already voids its bound thinking", undefined, RECLAIMED],
		[
			"keeps the kept tail behind a native Anthropic summary that keeps its bound thinking",
			{ anthropicCompaction: { provider: "anthropic", content: "native summary" } },
			[OLD_READ, NO_MATCHES, NEW_READ],
		],
	])("a prefix-binding model %s", async (_name, preserveData, expected) => {
		const { session, keptId } = seeded(createPrefixBindingModel());
		stubSummary(keptId, preserveData);
		await session.compact();
		expect(resultTexts(session.agent.state.messages)).toEqual(expected);
	});

	it("keeps a tool batch byte-identical when its request ends in a refusal the journal omits", async () => {
		const model = sonnet();
		const { session, sessionManager } = seeded(model, { batched: true });
		const sent = persistedResults(sessionManager);

		// The provider received the whole batch; its refusal stays out of the session file.
		const refusal = assistantMessage(model, [], {
			stopReason: "error",
			stopDetails: { type: "refusal" },
			errorMessage: "Refusal (cyber): Declined.",
		});
		session.agent.emitExternalEvent({ type: "message_end", message: refusal });
		session.agent.emitExternalEvent({ type: "agent_end", messages: [refusal] });
		await session.waitForIdle();

		expect(sessionManager.getBranch()).not.toContainEqual(expect.objectContaining({ message: refusal }));
		expect(persistedResults(sessionManager)).toEqual(sent);
		expect(resultTexts(session.agent.state.messages)).toEqual([OLD_READ, NO_MATCHES, NEW_READ]);
	});

	it("leaves the kept tail as the provider last saw it when the compaction entry fails to append", async () => {
		const { session, sessionManager, keptId } = seeded(sonnet());
		const sent = persistedResults(sessionManager);
		stubSummary(keptId);
		vi.spyOn(sessionManager, "appendCompaction").mockImplementation(() => {
			throw new Error("disk full");
		});

		await expect(session.compact()).rejects.toThrow("disk full");

		expect(persistedResults(sessionManager)).toEqual(sent);
		await sessionManager.flush();
		const reloaded = await SessionManager.open(sessionManager.getSessionFile()!, h.dir.path());
		expect(resultTexts(reloaded.buildSessionContext().messages)).toEqual([OLD_READ, NO_MATCHES, NEW_READ]);
	});
});

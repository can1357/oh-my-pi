// `AgentSession.resume` (the `.`/`c` continue shortcut): re-runs an unanswered prompt without adding a message,
// injects the hidden manual-continue directive after an answered turn, and refuses an empty conversation.
import { describe, expect, it, spyOn } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, SKILL_PROMPT_MESSAGE_TYPE } from "@oh-my-pi/pi-coding-agent/session/messages";
import manualContinuePrompt from "../src/prompts/system/manual-continue.md" with { type: "text" };
import { useSessionHarness } from "./helpers/agent-session-8";

const harness = useSessionHarness();

/** Replies come from `mock.push`. */
function createSession() {
	// Keep only the trailing answer on compaction: a compacted user prompt survives only in the summary.
	return harness.create({ settings: { "compaction.keepRecentTokens": 1 }, agent: { convertToLlm } });
}

function probeRule() {
	return buildRuleFromMarkdown(
		"probe-check.md",
		"---\ncondition: '\\bprobe\\b'\nscope: text\n---\nCheck before continuing.\n",
		"probe-check.md",
		createSourceMeta("test", "probe-check.md", "project"),
	);
}

/** A resume session with one active stream rule, so `/ttsr once` has something to suspend. */
function createTtsrSession() {
	const manager = new TtsrManager({ repeatMode: "once" });
	manager.addRule(probeRule());
	return {
		manager,
		...harness.create({
			settings: { "compaction.keepRecentTokens": 1 },
			agent: { convertToLlm },
			config: { ttsrManager: manager },
		}),
	};
}

/** Runs `run` against a reply that stalls until aborted, and aborts it once in flight. */
async function interrupt(session: AgentSession, mock: MockModel, run: () => Promise<unknown>): Promise<void> {
	const started = Promise.withResolvers<void>();
	mock.push(() => {
		started.resolve();
		return { content: ["too late"], delayMs: 60_000 };
	});
	const pending = run();
	await started.promise;
	await session.abort();
	await pending;
	await session.waitForIdle();
}

function textOf(message: AgentMessage): string {
	if (!("content" in message)) return "";
	if (typeof message.content === "string") return message.content;
	return message.content.map(part => (part.type === "text" ? part.text : "")).join("");
}

const transcript = (session: AgentSession) =>
	session.agent.state.messages.map(message => `${message.role}: ${textOf(message)}`);

/** The transcript after the turn that started a conversation: answered, then continued once. */
const CONTINUED = ["assistant: done", `developer: ${manualContinuePrompt}`, "assistant: more"];

describe("AgentSession.resume", () => {
	it("re-runs an interrupted prompt, then an interrupted continue directive, without adding messages", async () => {
		const { session, mock } = createSession();
		await interrupt(session, mock, () => session.prompt("do the thing"));
		const observed: string[][] = [];
		session.setIrcWakeTurnObserver(records => {
			observed.push(records.map(textOf));
			return () => {};
		});
		mock.push({ content: ["done"] });
		await session.resume();
		await session.waitForIdle();
		// A focused subagent's result reaches its parent only when the observer sees the operator's prompt (#14428).
		expect(observed).toEqual([["do the thing"]]);

		await interrupt(session, mock, () => session.resume());
		mock.push({ content: ["more"] });
		await session.resume();
		await session.waitForIdle();

		expect(transcript(session)).toEqual(["user: do the thing", ...CONTINUED]);
	});

	it("hands a continue to the turn observer under an IRC wake hold once no executor monitor drives the run", async () => {
		const { session, mock } = createSession();
		await interrupt(session, mock, () => session.prompt("do the thing"));
		const observed: string[][] = [];
		session.setIrcWakeTurnObserver(records => {
			observed.push(records.map(textOf));
			return () => {};
		});
		// A kept-alive run holds wakes until its result is published, after its monitor has detached.
		const release = session.holdIrcWakes();
		mock.push({ content: ["answer"] });

		await session.resume();
		await session.waitForIdle();
		release();

		expect(observed).toEqual([["do the thing"]]);
	});

	it("leaves a continue to the executor monitor driving the run, not the turn observer", async () => {
		const { session, mock } = createSession();
		await interrupt(session, mock, () => session.prompt("do the thing"));
		const observed: string[][] = [];
		session.setIrcWakeTurnObserver(records => {
			observed.push(records.map(textOf));
			return () => {};
		});
		const disown = session.ownContinuations();
		mock.push({ content: ["answer"] });

		await session.resume();
		await session.waitForIdle();
		disown();

		expect(observed).toEqual([]);
		expect(transcript(session)).toEqual(["user: do the thing", "assistant: answer"]);
	});

	it("returns an uncredentialed prompt for retry and refuses context-free resume", async () => {
		const getApiKey = spyOn(harness.modelRegistry, "getApiKey").mockResolvedValue(undefined);
		const { session, mock } = createSession();
		mock.push({ content: ["answer"] });
		const dropped: string[] = [];
		session.setPromptDropped(prompt => dropped.push(prompt.text));

		await expect(session.prompt("finish this request")).rejects.toThrow("No API key found for anthropic");
		expect(dropped).toEqual(["finish this request"]);
		await expect(session.resume()).rejects.toThrow("Nothing to resume");
		expect(mock.calls).toHaveLength(0);
		expect(session.agent.state.messages).toEqual([]);
		getApiKey.mockResolvedValue("test-key");
		await session.prompt(dropped[0]);
		await session.waitForIdle();
		expect(transcript(session)).toEqual(["user: finish this request", "assistant: answer"]);
	});

	it.each<[string, string, (session: AgentSession) => Promise<void>]>([
		[
			"a `/skill:` prompt",
			"custom: follow the skill",
			async session => {
				await session.promptCustomMessage({
					customType: SKILL_PROMPT_MESSAGE_TYPE,
					content: "follow the skill",
					display: true,
					details: { name: "disk-cleanup", path: "/skills/disk-cleanup/SKILL.md", lineCount: 1 },
					attribution: "user",
				});
				await session.waitForIdle();
			},
		],
		[
			"a handoff compacted into a summary",
			"compactionSummary: ",
			async session => {
				await session.prompt("do the thing");
				spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nFinish the thing");
				await session.compact(undefined, { mode: "handoff" });
			},
		],
	])("injects the continue directive after an answered turn started by %s", async (_case, first, start) => {
		const { session, mock } = createSession();
		mock.push({ content: ["done"] });
		await start(session);
		mock.push({ content: ["more"] });

		await session.resume();
		await session.waitForIdle();

		expect(transcript(session)).toEqual([first, ...CONTINUED]);
	});
	it("claims an armed /ttsr once when a bare manual continuation starts", async () => {
		const { session, mock } = createTtsrSession();
		await interrupt(session, mock, () => session.prompt("do the thing"));
		const probeState = () => session.ttsr.ruleStates()?.find(state => state.rule.name === "probe-check")?.suspended;
		session.ttsr.suspendNextRun(["probe-check"]);
		expect(probeState()).toBe("next-run");

		mock.push({ content: ["done"] });
		await session.resume();
		await session.waitForIdle();

		expect(probeState()).toBeUndefined();
	});

	it("keeps /ttsr once armed when a pre-model gate records input without a turn", async () => {
		let refused = true;
		const { session, mock } = createTtsrSession();
		session.agent.setBeforeModelCall(() => (refused ? { stop: true, reason: "test refusal" } : undefined));
		const probeState = () => session.ttsr.ruleStates()?.find(state => state.rule.name === "probe-check")?.suspended;
		session.ttsr.suspendNextRun(["probe-check"]);

		await session.prompt("do the thing");
		await session.waitForIdle();

		// The input was recorded, but no turn opened and no reply started: the once-suspension stays armed.
		expect(probeState()).toBe("next-run");

		refused = false;
		mock.push({ content: ["done"] });
		await session.resume();
		await session.waitForIdle();
		expect(probeState()).toBeUndefined();
	});

	it("keeps /ttsr once armed when a gate refuses the first prompt after a new session replaced an open turn", async () => {
		const { session, mock } = createTtsrSession();
		const started = Promise.withResolvers<void>();
		mock.push(() => {
			started.resolve();
			return { content: ["too late"], delayMs: 60_000 };
		});
		const pending = session.prompt("do the thing");
		await started.promise;
		expect(await session.newSession()).toBe(true);
		await pending;
		const probeState = () => session.ttsr.ruleStates()?.find(state => state.rule.name === "probe-check")?.suspended;
		session.agent.setBeforeModelCall(() => ({ stop: true, reason: "test refusal" }));
		session.ttsr.suspendNextRun(["probe-check"]);

		await session.prompt("next thing");
		await session.waitForIdle();

		expect(probeState()).toBe("next-run");
	});

	it("keeps /ttsr once armed for an agent-started turn after a new session cut off a bare resume", async () => {
		const { session, mock } = createTtsrSession();
		await interrupt(session, mock, () => session.prompt("do the thing"));
		const parked = Promise.withResolvers<void>();
		session.agent.setBeforeModelCall(async (_context, signal) => {
			parked.resolve();
			const released = Promise.withResolvers<void>();
			signal?.addEventListener("abort", () => released.resolve(), { once: true });
			await released.promise;
		});
		await session.resume();
		await parked.promise;
		expect(await session.newSession()).toBe(true);
		const probeState = () => session.ttsr.ruleStates()?.find(state => state.rule.name === "probe-check")?.suspended;
		session.agent.setBeforeModelCall(undefined);
		session.ttsr.suspendNextRun(["probe-check"]);

		mock.push({ content: ["noted"] });
		await session.sendCustomMessage(
			{ customType: "wake", content: "job done", display: true },
			{ triggerTurn: true },
		);
		await session.waitForIdle();

		expect(mock.calls).toHaveLength(2);
		expect(probeState()).toBe("next-run");
	});
});

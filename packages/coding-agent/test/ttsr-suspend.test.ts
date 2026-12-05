import { describe, expect, it } from "bun:test";
import type { Agent, AgentEvent, AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager, type TtsrMatchContext } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { handleTtsrCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/ttsr";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";

const TEXT: TtsrMatchContext = { source: "text" };

function rule(name: string, word: string) {
	return buildRuleFromMarkdown(
		`${name}.md`,
		`---\ncondition: '\\b${word}\\b'\nscope: text\n---\nCheck before continuing.\n`,
		`${name}.md`,
		createSourceMeta("test", `${name}.md`, "project"),
	);
}

function setup() {
	let generation = 0;
	const host = {
		agent: { state: { tools: [] } },
		sessionManager: { getCwd: () => "/" },
		sessionGeneration: () => generation,
	} as unknown as TtsrCoordinatorHost;
	const manager = new TtsrManager({ repeatMode: "once" });
	manager.addRule(rule("probe-check", "probe"));
	manager.addRule(rule("push-check", "push"));
	const coordinator = new TtsrCoordinator(host, manager);
	/** Names of the rules one finished assistant text fires; fired rules are marked injected, as delivery does. */
	const fires = (text: string): string[] => {
		manager.resetBuffer();
		const matches = manager.checkDelta(text, TEXT, { final: true });
		manager.markInjected(matches);
		return matches.map(match => match.name);
	};
	return { coordinator, fires, manager, newSession: () => generation++ };
}

interface CapturedContinue {
	source: string;
	onSkip?: (reason: string) => void;
	onError?: () => void;
}

function commandRuntime(coordinator: TtsrCoordinator, output: string[]): SlashCommandRuntime {
	return {
		session: { ttsr: coordinator },
		output: async (text: string) => {
			output.push(text);
		},
	} as unknown as SlashCommandRuntime;
}

/** A coordinator over a minimal session host whose rules interrupt on match, plus stream drivers. */
function interruptHarness() {
	const messages: AgentMessage[] = [];
	const postPromptTasks: Array<(signal: AbortSignal) => Promise<void>> = [];
	const continues: CapturedContinue[] = [];
	const host = {
		agent: {
			state: { messages, tools: [], isStreaming: false },
			abort: () => undefined,
			replaceMessages: (next: AgentMessage[]) => messages.splice(0, messages.length, ...next),
			appendMessage: (message: AgentMessage) => messages.push(message),
			waitForIdle: async () => undefined,
		} as unknown as Agent,
		sessionManager: {
			getCwd: () => "/tmp",
			appendCustomMessageEntry: () => undefined,
			appendTtsrInjection: () => undefined,
		},
		emitSessionEvent: async () => undefined,
		schedulePostPromptTask: (task: (signal: AbortSignal) => Promise<void>) => {
			postPromptTasks.push(task);
		},
		scheduleAgentContinue: (options: CapturedContinue) => {
			continues.push(options);
		},
		promptGeneration: () => 0,
		sessionGeneration: () => 0,
	} as unknown as TtsrCoordinatorHost;
	const manager = new TtsrManager({ interruptMode: "always", repeatMode: "once" });
	manager.addRule(rule("probe-check", "probe"));
	manager.addRule(rule("push-check", "push"));
	manager.addRule(rule("shove-check", "shove"));
	const coordinator = new TtsrCoordinator(host, manager);
	let timestamp = 0;

	/** Starts one assistant message the way the agent loop reports it. */
	const startMessage = (): AssistantMessage => {
		const message = { role: "assistant", content: [], timestamp: ++timestamp } as unknown as AssistantMessage;
		messages.push(message);
		coordinator.onTurnStart();
		coordinator.onAssistantMessageStart();
		return message;
	};

	/** Streams one text delta of an open assistant message; reports whether TTSR interrupted the run. */
	const streamDelta = (message: AssistantMessage, delta: string): Promise<boolean> =>
		coordinator.checkMessageUpdate({
			type: "message_update",
			message,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial: message },
		} as unknown as AgentEvent);

	/** Streams one assistant message holding only `text`. */
	const stream = (text: string): Promise<boolean> => streamDelta(startMessage(), text);

	return { coordinator, postPromptTasks, continues, startMessage, streamDelta, stream };
}

describe("/ttsr suspensions", () => {
	it("holds named rules back for the session and lets them fire once resumed", () => {
		const { coordinator, fires } = setup();
		expect(coordinator.suspendSession(["probe-check"])).toEqual({ rules: new Set(["probe-check"]), unknown: [] });

		expect(fires("probe")).toEqual([]);
		expect(fires("push")).toEqual(["push-check"]);
		expect(coordinator.resumeRules()).toBe(true);
		// A held-back rule was never injected, so even a repeat-once rule still fires.
		expect(fires("probe")).toEqual(["probe-check"]);
	});

	it("holds every rule back for the next run only", () => {
		const { coordinator, fires } = setup();
		coordinator.suspendNextRun([]);
		expect(fires("push")).toEqual(["push-check"]);

		coordinator.onUserPrompt();
		expect(fires("probe")).toEqual([]);
		coordinator.onRunEnd();
		coordinator.onUserPrompt();
		expect(fires("probe")).toEqual(["probe-check"]);
	});

	it("keeps a session suspension when the session generation changes", () => {
		// Transcript retry/edit aborts bump the session generation; a suspension must survive
		// them: only replacing the transcript (newSession, switchSession, reset) ends it, and
		// the session clears suspensions explicitly there.
		const { coordinator, fires, newSession } = setup();
		coordinator.suspendSession([]);
		newSession();
		expect(fires("probe")).toEqual([]);
		expect(fires("push")).toEqual([]);
	});

	it("clears every suspension on resumeRules, the session replacement hook", () => {
		const { coordinator, fires } = setup();
		coordinator.suspendSession(["probe-check"]);
		coordinator.suspendNextRun(["push-check"]);
		coordinator.onUserPrompt();
		expect(coordinator.isSuspended("probe-check")).toBe(true);
		expect(coordinator.isSuspended("push-check")).toBe(true);
		expect(coordinator.resumeRules()).toBe(true);
		expect(fires("probe")).toEqual(["probe-check"]);
		expect(fires("push")).toEqual(["push-check"]);
		// Everything was cleared: a second resume reports nothing to end.
		expect(coordinator.resumeRules()).toBe(false);
	});

	it("keeps an armed once-suspension armed until a user prompt claims it", () => {
		// Runs no user prompt started (an idle wake, an autonomous continuation) neither
		// claim nor drop what `/ttsr once` armed: the next real prompt still claims it.
		const { coordinator, fires } = setup();
		coordinator.suspendNextRun([]);
		// Only armed, not yet claimed: rules still fire (probe is spent on repeat-once here).
		expect(fires("probe")).toEqual(["probe-check"]);
		// An autonomous run starts and ends without a user prompt: nothing is consumed.
		coordinator.onRunEnd();
		coordinator.onUserPrompt();
		expect(fires("push")).toEqual([]);
		coordinator.onRunEnd();
		// Held back rather than injected, the rule still fires once the run has ended.
		expect(fires("push")).toEqual(["push-check"]);
	});

	it("reports names that match no rule and suspends nothing when none matched", async () => {
		const { coordinator, fires } = setup();
		const output: string[] = [];
		const runtime = {
			session: { ttsr: coordinator },
			output: async (text: string) => {
				output.push(text);
			},
		} as unknown as SlashCommandRuntime;

		await handleTtsrCommand("suspend prob", runtime);
		expect(output).toEqual(["ttsr: no active stream rule named prob"]);
		expect(fires("push")).toEqual(["push-check"]);

		output.length = 0;
		await handleTtsrCommand("list", runtime);
		expect(output).toEqual(["Stream rules (2)\nprobe-check\npush-check"]);
	});

	it("rejects a separator-only selection instead of suspending every rule", async () => {
		const { coordinator, fires } = setup();
		const output: string[] = [];

		await handleTtsrCommand("suspend ,", commandRuntime(coordinator, output));

		expect(output).toHaveLength(1);
		expect(output[0]).toStartWith("Usage: /ttsr");
		expect(fires("probe")).toEqual(["probe-check"]);
		expect(fires("push")).toEqual(["push-check"]);
	});

	it("selects quoted rule names losslessly and prints copyable single-line labels", async () => {
		const { coordinator, manager } = setup();
		manager.addRule(rule("no TODO", "todo"));
		manager.addRule(rule("line\nbreak", "line"));
		manager.addRule(rule("bell\u0007", "bell"));
		const output: string[] = [];

		await handleTtsrCommand('suspend "no TODO" "line\\nbreak" bell\\u0007', commandRuntime(coordinator, output));

		expect(coordinator.isSuspended("no TODO")).toBe(true);
		expect(coordinator.isSuspended("line\nbreak")).toBe(true);
		expect(coordinator.isSuspended("bell\u0007")).toBe(true);
		expect(output).toEqual(['Suspended "no TODO", "line\\nbreak", bell\\u0007 for this session.']);
	});

	it("escapes line breaks in listed rule labels without changing lookup names", async () => {
		const { coordinator, manager } = setup();
		manager.addRule(rule("line\nbreak", "line"));
		const output: string[] = [];
		const runtime = commandRuntime(coordinator, output);

		await handleTtsrCommand("list", runtime);

		expect(output).toEqual(['Stream rules (3)\nprobe-check\npush-check\n"line\\nbreak"']);
	});

	it("reports mixed known and unknown selections in one outcome", async () => {
		const { coordinator } = setup();
		const output: string[] = [];

		await handleTtsrCommand("suspend probe-check typo", commandRuntime(coordinator, output));

		expect(output).toHaveLength(1);
		expect(output[0]).toContain("Suspended probe-check for this session");
		expect(output[0]).toContain("no active stream rule named typo");
	});

	it("ends a once-suspension when the rewind is dropped before its continuation", async () => {
		const { coordinator, postPromptTasks, stream } = interruptHarness();
		coordinator.suspendNextRun(["probe-check"]);
		coordinator.onUserPrompt();
		expect(coordinator.isSuspended("probe-check")).toBe(true);

		expect(await stream("push the branch")).toBe(true);
		expect(postPromptTasks).toHaveLength(1);

		// The interrupted run ends with its abort pending, so no agent_end closes it; then the
		// rewind is dropped: the user aborts before the continuation ever starts.
		const aborted = new AbortController();
		aborted.abort();
		await postPromptTasks[0](aborted.signal);

		expect(coordinator.isSuspended("probe-check")).toBe(false);
		// The next prompt's run is not covered either: the suspension ended with that run.
		coordinator.onUserPrompt();
		expect(coordinator.isSuspended("probe-check")).toBe(false);
	});

	it("keeps a once-suspension when its rewind continuation is skipped until the run closes", async () => {
		const { coordinator, postPromptTasks, continues, stream } = interruptHarness();
		coordinator.suspendNextRun(["probe-check"]);
		coordinator.onUserPrompt();

		expect(await stream("push the branch")).toBe(true);
		await postPromptTasks[0](new AbortController().signal);
		expect(continues).toHaveLength(1);
		// While the continuation can still start, the interrupted run remains covered.
		expect(coordinator.isSuspended("probe-check")).toBe(true);

		// A skipped continuation never started: the session run can still be resumed by a wake source.
		continues[0].onSkip?.("stale-generation");
		expect(coordinator.isSuspended("probe-check")).toBe(true);
		coordinator.onRunEnd();
		expect(coordinator.isSuspended("probe-check")).toBe(false);
	});

	it("keeps a once-suspension through the rewind continuation until the run ends", async () => {
		const { coordinator, postPromptTasks, continues, stream } = interruptHarness();
		coordinator.suspendNextRun(["probe-check"]);
		coordinator.onUserPrompt();

		expect(await stream("push the branch")).toBe(true);
		await postPromptTasks[0](new AbortController().signal);
		expect(continues).toHaveLength(1);
		// The continuation continuing the run must stay covered; only its agent_end ends that.
		expect(coordinator.isSuspended("probe-check")).toBe(true);

		coordinator.onRunEnd();
		expect(coordinator.isSuspended("probe-check")).toBe(false);
	});

	it("keeps a once-suspension when a newer interrupt supersedes the rewind", async () => {
		const { coordinator, postPromptTasks, continues, startMessage, streamDelta } = interruptHarness();
		coordinator.suspendNextRun(["probe-check"]);
		coordinator.onUserPrompt();

		// Two rules match while the abort unwinds; each interrupt schedules a retry and
		// only the newer one owns the run.
		const message = startMessage();
		expect(await streamDelta(message, "push ")).toBe(true);
		expect(await streamDelta(message, "shove ")).toBe(true);
		expect(postPromptTasks).toHaveLength(2);

		// The superseded retry bails without owning the run: the suspension must survive.
		await postPromptTasks[0](new AbortController().signal);
		expect(coordinator.isSuspended("probe-check")).toBe(true);

		// The newer retry's continuation never ran, but that outcome alone does not close the run.
		await postPromptTasks[1](new AbortController().signal);
		expect(continues).toHaveLength(1);
		continues[0].onError?.();
		expect(coordinator.isSuspended("probe-check")).toBe(true);
		coordinator.onRunEnd();
		expect(coordinator.isSuspended("probe-check")).toBe(false);
	});

	it("keeps text streamed while a rule was suspended from matching it after /ttsr resume", async () => {
		const { coordinator, startMessage, streamDelta, stream } = interruptHarness();
		coordinator.suspendSession(["probe-check"]);
		const message = startMessage();
		expect(await streamDelta(message, "probe the branch ")).toBe(false);

		// Resumed mid-stream: the buffered "probe" was written while suspended and must not fire.
		expect(coordinator.resumeRules()).toBe(true);
		expect(await streamDelta(message, "and carry on")).toBe(false);

		// The next message is a new stream, checked from its first character.
		expect(await stream("probe again")).toBe(true);
	});

	it("keeps an open run's once-suspension when a second /ttsr once is claimed in it", () => {
		const { coordinator, fires } = setup();
		coordinator.suspendNextRun(["probe-check"]);
		coordinator.onUserPrompt();
		// A steer in the same open run claims a second `/ttsr once`.
		coordinator.suspendNextRun(["push-check"]);
		coordinator.onUserPrompt();

		expect(fires("probe push")).toEqual([]);
		coordinator.onRunEnd();
		expect(fires("probe push")).toEqual(["probe-check", "push-check"]);
	});
});

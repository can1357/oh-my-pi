import { describe, expect, it, spyOn } from "bun:test";
import type { Agent, AgentEvent, AgentMessage, AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { buildRuleFromMarkdown, createSourceMeta } from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { TtsrManager, type TtsrMatchContext } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { TtsrCoordinator, type TtsrCoordinatorHost } from "@oh-my-pi/pi-coding-agent/session/ttsr-coordinator";
import { handleTtsrCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/ttsr";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import * as grammars from "@oh-my-pi/pi-coding-agent/utils/grammars";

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
function interruptHarness(tools: AgentTool[] = []) {
	const messages: AgentMessage[] = [];
	const postPromptTasks: Array<(signal: AbortSignal) => Promise<void>> = [];
	const continues: CapturedContinue[] = [];
	const host = {
		agent: {
			state: { messages, tools, isStreaming: false },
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

	return { coordinator, manager, postPromptTasks, continues, startMessage, streamDelta, stream };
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
		expect(output).toHaveLength(1);
		expect(output[0]).toContain("prob");
		expect(coordinator.isSuspended("probe-check")).toBe(false);
		expect(fires("push")).toEqual(["push-check"]);

		output.length = 0;
		await handleTtsrCommand("list", runtime);
		expect(output).toHaveLength(1);
		expect(output[0]).toContain("probe-check");
		expect(output[0]).toContain("push-check");
		expect(output[0]).not.toContain("suspended");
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
		// The labels are meant to be copied back into `/ttsr`, so their bytes are the contract.
		expect(output).toHaveLength(1);
		for (const label of ['"no TODO"', '"line\\nbreak"', "bell\\u0007"]) expect(output[0]).toContain(label);
	});

	it("escapes line breaks in listed rule labels without changing lookup names", async () => {
		const { coordinator, manager } = setup();
		manager.addRule(rule("line\nbreak", "line"));
		const output: string[] = [];
		const runtime = commandRuntime(coordinator, output);

		await handleTtsrCommand("list", runtime);

		expect(output).toHaveLength(1);
		expect(output[0]).toContain('"line\\nbreak"');
		expect(output[0]).not.toContain("line\nbreak");
	});

	it("reports mixed known and unknown selections in one outcome", async () => {
		const { coordinator } = setup();
		const output: string[] = [];

		await handleTtsrCommand("suspend probe-check typo", commandRuntime(coordinator, output));

		expect(output).toHaveLength(1);
		expect(output[0]).toContain("Suspended probe-check for this session");
		expect(output[0]).toContain("no active stream rule named typo");
	});

	it("keeps a once-suspension when the rewind is dropped until the session closes the run", async () => {
		const { coordinator, postPromptTasks, stream } = interruptHarness();
		coordinator.suspendNextRun(["probe-check"]);
		coordinator.onUserPrompt();
		expect(coordinator.isSuspended("probe-check")).toBe(true);

		expect(await stream("push the branch")).toBe(true);
		expect(postPromptTasks).toHaveLength(1);

		// The rewind is dropped before its continuation starts: a user abort, or a manual /compact
		// whose own continuation keeps the run going. Only the session knows whether the run is over.
		const aborted = new AbortController();
		aborted.abort();
		await postPromptTasks[0](aborted.signal);
		expect(coordinator.isSuspended("probe-check")).toBe(true);

		coordinator.onRunEnd();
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

	it("keeps a newer message's resume hold when an older message's end settles late", async () => {
		const { coordinator, startMessage, streamDelta } = interruptHarness();
		const older = startMessage();
		const olderStream = coordinator.streamGeneration;
		coordinator.suspendSession(["probe-check"]);
		// The older reply's message_end is still in its extension hooks when the next reply starts.
		const newer = startMessage();
		expect(await streamDelta(newer, "probe the branch ")).toBe(false);
		expect(coordinator.resumeRules()).toBe(true);
		coordinator.onAssistantMessageEnd({ ...older, stopReason: "stop" } as AssistantMessage, olderStream);
		// The newer reply's buffered "probe" was written while suspended and must still not fire.
		expect(await streamDelta(newer, "and carry on")).toBe(false);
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

	it("applies rules resumed with no message streaming to the next bridged call at once", async () => {
		const { coordinator, manager } = interruptHarness();
		manager.addRule(
			buildRuleFromMarkdown(
				"rm-check.md",
				"---\ncondition: 'rm -rf'\nscope: tool:bash\n---\nCheck before deleting.\n",
				"rm-check.md",
				createSourceMeta("test", "rm-check.md", "project"),
			),
		);
		coordinator.suspendSession(["rm-check"]);
		// A backgrounded eval keeps issuing calls after the reply ended; the user resumes meanwhile.
		expect(coordinator.resumeRules()).toBe(true);
		const result = await coordinator.beforeBridgedToolCall("call-1", { name: "bash" } as AgentTool, {
			command: "rm -rf build",
		});
		expect(result?.block).toBe(true);
	});

	it("drops a bridged call's regex match whose rule a suspension took while the AST matcher awaited", async () => {
		// A write tool exposing its source snapshot, as the real one does, so the AST matcher runs.
		const write = {
			name: "write",
			matcherDigest: (args: { content?: string }) => args.content,
		} as unknown as AgentTool;
		const { coordinator, manager } = interruptHarness([write]);
		for (const [name, frontmatter] of [
			["console-check", "condition: 'console'"],
			["no-console", "astCondition: 'console.log($$$)'"],
		]) {
			manager.addRule(
				buildRuleFromMarkdown(
					`${name}.md`,
					`---\n${frontmatter}\nscope: tool:write(*.ts)\n---\nNo console.\n`,
					`${name}.md`,
					createSourceMeta("test", `${name}.md`, "project"),
				),
			);
		}
		const ensure = spyOn(grammars, "ensureGrammar").mockImplementation(async () => {
			coordinator.suspendSession(["console-check"]);
			return true;
		});
		try {
			const result = await coordinator.beforeBridgedToolCall("call-1", write, {
				path: "a.ts",
				content: "console.log('x');",
			});
			expect(ensure).toHaveBeenCalled();
			expect(result?.reason ?? "").not.toContain("console-check");
		} finally {
			ensure.mockRestore();
		}
		// Never delivered, so never recorded as injected: it fires again once resumed.
		expect(coordinator.resumeRules()).toBe(true);
		const context: TtsrMatchContext = { source: "tool", toolName: "write", filePaths: ["a.ts"], streamKey: "c2" };
		expect(manager.checkDelta("console", context, { final: true }).map(rule => rule.name)).toContain("console-check");
	});

	it("blocks both of two overlapping bridged calls an AST-only once rule matches", async () => {
		const write = {
			name: "write",
			matcherDigest: (args: { content?: string }) => args.content,
		} as unknown as AgentTool;
		const { coordinator, manager } = interruptHarness([write]);
		manager.addRule(
			buildRuleFromMarkdown(
				"no-console.md",
				"---\nastCondition: 'console.log($$$)'\nscope: tool:write(*.ts)\n---\nNo console.log.\n",
				"no-console.md",
				createSourceMeta("test", "no-console.md", "project"),
			),
		);
		// The second call's matcher is held until the first call has blocked and recorded the rule.
		const secondMayMatch = Promise.withResolvers<void>();
		let matchers = 0;
		const ensure = spyOn(grammars, "ensureGrammar").mockImplementation(async () => {
			if (++matchers === 2) await secondMayMatch.promise;
			return true;
		});
		try {
			const args = { path: "a.ts", content: "console.log('x');" };
			const first = coordinator.beforeBridgedToolCall("call-1", write, args);
			const second = coordinator.beforeBridgedToolCall("call-2", write, args);
			expect((await first)?.block).toBe(true);
			secondMayMatch.resolve();
			expect((await second)?.block).toBe(true);
			expect(matchers).toBe(2);
		} finally {
			ensure.mockRestore();
		}
	});

	it("drops an AST match whose rule a suspension took while the matcher awaited", async () => {
		const { coordinator, manager } = setup();
		manager.addRule(
			buildRuleFromMarkdown(
				"no-console.md",
				"---\nastCondition: 'console.log($$$)'\nscope: tool:write(*.ts)\n---\nNo console.log.\n",
				"no-console.md",
				createSourceMeta("test", "no-console.md", "project"),
			),
		);
		const ensure = spyOn(grammars, "ensureGrammar").mockImplementation(async () => {
			coordinator.suspendSession(["no-console"]);
			return true;
		});
		try {
			const matches = await manager.checkAstSnapshot("console.log('x');", {
				source: "tool",
				toolName: "write",
				filePaths: ["a.ts"],
				streamKey: "call-1",
			});
			expect(ensure).toHaveBeenCalled();
			expect(matches).toEqual([]);
		} finally {
			ensure.mockRestore();
		}
	});
});

import { afterEach, expect, it } from "bun:test";
import * as fsp from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import type { AdvisorConfig } from "@oh-my-pi/pi-coding-agent/advisor/advisor-config-types";
import {
	discoverAdvisorConfigs,
	loadWatchdogConfigFile,
	saveWatchdogConfigFile,
} from "@oh-my-pi/pi-coding-agent/advisor/config";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { getSettingDef } from "@oh-my-pi/pi-coding-agent/config/settings-defs";
import { createSettingsHost } from "@oh-my-pi/pi-coding-agent/config/settings-ui";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { SyncEndPhase } from "@oh-my-pi/pi-coding-agent/session/sync-end-gate";
import { TempDir } from "@oh-my-pi/pi-utils";
import { advisorHarness, settleUntil } from "./helpers/tcodingagen25";
import { createTestRegistry, disposeTestSessions, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

const REWRITE_MARKER = "The user has NOT seen that reply";

function advise(id: string, note: string, severity: "nit" | "concern" | "blocker"): MockResponse {
	return { content: [{ type: "toolCall" as const, id, name: "advise", arguments: { note, severity } }] };
}

/**
 * A blocker sent together with a read: an advise-only turn ends the review at once, so the read
 * keeps it running past the note, into the follow-up request the test stalls or fails.
 */
function adviseThenRead(note: string): MockResponse {
	return {
		content: [
			{ type: "toolCall" as const, id: "a1", name: "advise", arguments: { note, severity: "blocker" } },
			{ type: "toolCall" as const, id: "r1", name: "read", arguments: { path: "README.md" } },
		],
	};
}

function syncEndSession(options: {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings?: Record<string, unknown>;
	advisorConfigs?: AdvisorConfig[];
}) {
	const primaryMock = createMockModel(options.primary);
	const advisorMock = createMockModel(options.advisor);
	const step = {
		name: "step",
		label: "step",
		description: "step",
		parameters: type({}),
		execute: async () => ({ content: [{ type: "text" as const, text: "STEP_RESULT" }] }),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["sync end"], tools: [step] },
		convertToLlm,
		streamFn: primaryMock.stream,
	});
	const settings = Settings.isolated({
		"advisor.syncBacklog": "off",
		"advisor.syncEnd": "on",
		...options.settings,
	});
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: advisorMock.stream,
		advisorConfigs: options.advisorConfigs,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const phases: (SyncEndPhase | undefined)[] = [];
	session.onSyncEnd(update => phases.push(update.phase));
	const shownReplies: AssistantMessage[] = [];
	session.subscribe(event => {
		if (event.type === "message_end" && event.message.role === "assistant") shownReplies.push(event.message);
	});
	const contexts = () => primaryMock.calls.map(call => JSON.stringify(call.context.messages));
	const replies = () =>
		agent.state.messages.filter((m): m is AssistantMessage => m.role === "assistant" && m.stopReason === "stop");
	const cards = () => agent.state.messages.filter(m => m.role === "custom" && m.customType === "advisor");
	return { session, advisorMock, phases, shownReplies, contexts, replies, cards };
}

async function run(session: AgentSession, text: string): Promise<void> {
	await session.prompt(text);
	await session.waitForIdle();
}

it("shows the reply once its reviewers finish while an opted-out advisor's strict backlog wait still holds the agent", async () => {
	const { session, shownReplies, replies, contexts } = syncEndSession({
		primary: { responses: [{ content: ["held answer"] }], handler: { content: ["unexpected"] } },
		advisor: {
			handler: context =>
				(context.systemPrompt ?? []).join("\n").includes("CATCH_UP_ADVISOR")
					? { content: [], delayMs: 1_000 }
					: { content: [] },
		},
		advisorConfigs: [
			{ name: "reviewer", instructions: "REPLY_REVIEWER", syncEnd: "on" },
			{ name: "catch-up", instructions: "CATCH_UP_ADVISOR", syncEnd: "off", syncBacklog: "strict" },
		],
	});
	let reviewingAt = 0;
	let shownAt = 0;
	session.onSyncEnd(update => {
		if (update.phase === "reviewing") reviewingAt = Date.now();
		else if (update.phase === undefined && reviewingAt > 0) shownAt ||= Date.now();
	});
	await run(session, "answer");
	const finishedAt = Date.now();

	// No input from the user: the reply shows when its reviewer finishes, not after the catch-up review.
	expect(shownAt).toBeGreaterThan(0);
	expect(shownAt - reviewingAt).toBeLessThan(500);
	// The opted-out advisor's strict wait still held the run until its review ended.
	expect(finishedAt - reviewingAt).toBeGreaterThanOrEqual(900);
	expect(shownReplies).toEqual([replies()[0]!]);
	expect(contexts()).toHaveLength(1);
});

it("does not rewrite on a blocker whose review then stalls past its cap", async () => {
	const { session, phases, contexts, cards } = syncEndSession({
		settings: { "advisor.syncTimeoutMs": 300 },
		primary: { responses: [{ content: ["held answer"] }], handler: { content: ["unexpected"] } },
		// The blocker arrives at once; the review's follow-up after it never finishes in time.
		advisor: {
			responses: [adviseThenRead("STALLED_BLOCKER"), { content: [], delayMs: 2_000 }],
			handler: { content: [] },
		},
	});
	await run(session, "answer");
	// Real time: the advisor runtime's cap and the mock's delay both run on the platform clock.
	await Bun.sleep(300);
	await session.waitForIdle();

	expect(phases).toEqual(["writing", "reviewing", undefined]);
	expect(contexts()).toHaveLength(1);
	expect(contexts().join("\n")).not.toContain(REWRITE_MARKER);
	expect(JSON.stringify(cards())).not.toContain("STALLED_BLOCKER");
});

it("does not rewrite on a blocker whose review then fails, and the failed review is not retried into a wake-up", async () => {
	const { session, phases, contexts, cards, advisorMock } = syncEndSession({
		primary: { responses: [{ content: ["held answer"] }], handler: { content: ["unexpected"] } },
		advisor: {
			responses: [
				adviseThenRead("FAILED_BLOCKER"),
				{ throw: "upstream exploded" },
				// A retry of the cancelled review would raise this after the reply was shown.
				advise("a2", "RETRIED_BLOCKER", "blocker"),
			],
			handler: { content: [] },
		},
	});
	await run(session, "answer");
	// Real time: the session's advisor runtime retries a failed review after about one second on the
	// platform clock, with no seam for fake timers; wait past it so a retry would have landed.
	await Bun.sleep(1_500);
	await session.waitForIdle();

	expect(phases).toEqual(["writing", "reviewing", undefined]);
	expect(contexts()).toHaveLength(1);
	expect(contexts().join("\n")).not.toContain(REWRITE_MARKER);
	const shownCards = JSON.stringify(cards());
	expect(shownCards).not.toContain("FAILED_BLOCKER");
	expect(shownCards).not.toContain("RETRIED_BLOCKER");
	expect(advisorMock.calls).toHaveLength(2);
});

it("does not review a timed-out reply again in a headless drain", async () => {
	const { session, phases, advisorMock, cards } = syncEndSession({
		settings: { "advisor.syncTimeoutMs": 100 },
		primary: { responses: [{ content: ["held answer"] }], handler: { content: ["unexpected"] } },
		advisor: {
			responses: [{ ...advise("a1", "LATE_NOTE", "blocker"), delayMs: 300 }],
			// A re-review raises its note once, then ends quietly after the tool result.
			handler: context =>
				context.messages.at(-1)?.role === "toolResult"
					? { content: [] }
					: advise("again", "REREVIEW_NOTE", "blocker"),
		},
	});
	await run(session, "answer");
	// Real time, as above: let the aborted review unwind into the held updates before print mode drains.
	await Bun.sleep(50);
	const drainStarted = Date.now();
	session.prepareForHeadlessAdvisorDrain();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);
	await session.waitForIdle();

	expect(Date.now() - drainStarted).toBeLessThan(200);
	expect(phases).toEqual(["writing", "reviewing", undefined]);
	expect(advisorMock.calls).toHaveLength(1);
	const shownCards = JSON.stringify(cards());
	expect(shownCards).not.toContain("REREVIEW_NOTE");
	expect(shownCards).not.toContain("LATE_NOTE");
});

it("cancels a failed review during its recovery so it is held, not retried", async () => {
	const recoveryStarted = Promise.withResolvers<void>();
	const recoveryEnded = Promise.withResolvers<void>();
	const h = advisorHarness({
		messages: ["start"],
		retryDelayMs: 0,
		prompt: (_input, h) => {
			h.agent.state.error = h.inputs.length === 1 ? "429 rate limited" : undefined;
		},
		host: {
			// A cooldown wait that only the iteration signal ends; it then reports the batch recovered.
			onTurnError: async (_error, _failed, signal) => {
				recoveryStarted.resolve();
				const { promise, resolve } = Promise.withResolvers<void>();
				signal.addEventListener("abort", () => resolve(), { once: true });
				await promise;
				recoveryEnded.resolve();
				return true;
			},
		},
	});
	h.turn("FIRST_WORK");
	await recoveryStarted.promise;

	expect(h.runtime.supersede()).toBe(true);
	await recoveryEnded.promise;
	await settleUntil(() => h.runtime.backlog === 0);
	// The recovered batch was not sent again.
	expect(h.inputs).toHaveLength(1);

	// The next review covers the cancelled work together with the new update.
	await h.review("SECOND_WORK");
	expect(h.inputs).toHaveLength(2);
	expect(h.sent()).toContain("FIRST_WORK");
	expect(h.sent()).toContain("SECOND_WORK");
});

it("accepts sync timeouts only up to the longest timer delay in YAML, the global setting and SDK configs", async () => {
	const max = 2_147_483_647;
	using tmp = TempDir.createSync("@omp-advisor-sync-timeout-");
	await fsp.mkdir(path.join(tmp.path(), ".git"));
	const agentDir = path.join(tmp.path(), "agent");
	await fsp.mkdir(agentDir);
	const file = path.join(tmp.path(), "WATCHDOG.yml");
	await Bun.write(
		file,
		[
			"advisors:",
			"  - name: Longest",
			`    syncTimeoutMs: ${max}`,
			"  - name: Overflowing",
			`    syncTimeoutMs: ${max + 1}`,
		].join("\n"),
	);
	for (const loaded of [await discoverAdvisorConfigs(tmp.path(), agentDir), await loadWatchdogConfigFile(file)]) {
		expect(loaded.advisors.map(advisor => [advisor.name, advisor.syncTimeoutMs])).toEqual([["Longest", max]]);
		expect(loaded.warnings).toEqual([expect.stringContaining('"Overflowing"')]);
	}
	await expect(
		saveWatchdogConfigFile(file, { advisors: [{ name: "Overflowing", syncTimeoutMs: max + 1 }] }),
	).rejects.toThrow();

	// A cap that overflows the timer would end a numeric syncBacklog wait at once; it uses the default instead.
	const timed = async (settings: Record<string, unknown>, advisorConfigs?: AdvisorConfig[]): Promise<number> => {
		const { session } = syncEndSession({
			settings: { "advisor.syncEnd": "off", "advisor.syncBacklog": "1", ...settings },
			primary: { responses: [{ content: ["answer"] }] },
			advisor: { responses: [{ content: [], delayMs: 600 }], handler: { content: [] } },
			advisorConfigs,
		});
		const started = Date.now();
		await run(session, "answer");
		return Date.now() - started;
	};
	expect(await timed({ "advisor.syncTimeoutMs": max + 1 })).toBeGreaterThanOrEqual(550);
	expect(await timed({}, [{ name: "sdk", syncTimeoutMs: max + 1 }])).toBeGreaterThanOrEqual(550);
});

it("lists the global sync timeout in the Settings panel", () => {
	const def = getSettingDef(createSettingsHost().entries, "advisor.syncTimeoutMs");
	expect(def).toMatchObject({ type: "submenu", label: "Advisor Sync Timeout" });
	expect(def?.type === "submenu" && def.options.some(option => option.value === "30000")).toBe(true);
});

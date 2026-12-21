import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { Agent, type AgentMessage, type AgentTool, type AgentTurnEndContext } from "@oh-my-pi/pi-agent-core";
import { type AssistantMessage, type Context, NativeJudge, type ToolResultMessage } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { type CustomMessage, convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { STUCK_TURN_NUDGE_TYPE, StuckTurnGuard } from "@oh-my-pi/pi-coding-agent/session/stuck-turn-guard";
import { TOOL_CALL_LOOP_REDIRECT_TYPE } from "@oh-my-pi/pi-coding-agent/session/tool-call-loop-redirect";
import { TempDir } from "@oh-my-pi/pi-utils";
import { asGlobalFetch, type FetchHandler, mockFetch } from "./helpers/fetch-mock";

const zeroUsage = {
	input: 0,
	output: 0,
	cacheRead: 0,
	cacheWrite: 0,
	totalTokens: 0,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
} satisfies AssistantMessage["usage"];

/** Option probabilities as the wire carries them, a raw `mode` answer, or a transport outcome. */
type Verdict = Record<string, unknown> | "throw" | "hang";

/** P(re_investigating) + P(retrying) = 0.9: a strike at the default 0.8 threshold. */
const STUCK: Verdict = { re_investigating: 0.6, retrying: 0.3, advancing: 0.1 };
const ADVANCING: Verdict = { advancing: 0.85, re_investigating: 0.1, retrying: 0.05 };

function modeAnswer(verdict: Record<string, unknown>): Record<string, unknown> {
	if ("type" in verdict) return verdict;
	const [choice] = Object.entries(verdict).sort((a, b) => Number(b[1]) - Number(a[1]))[0]!;
	return { type: "choice", choice, probabilities: verdict, confidence: 0.9 };
}

/** A System One endpoint answering the `mode` question with each verdict in turn; `bodies` records the requests. */
function scriptedEndpoint(verdicts: Verdict[]): { bodies: string[]; handler: FetchHandler } {
	const bodies: string[] = [];
	return {
		bodies,
		handler: (_input, init) => {
			const verdict = verdicts[bodies.length] ?? ADVANCING;
			bodies.push(String(init?.body));
			if (verdict === "throw") return new Response("rejected", { status: 400 });
			if (verdict === "hang") {
				const { promise, reject } = Promise.withResolvers<Response>();
				init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
				return promise;
			}
			return Response.json({ model: "jev-test", answers: { mode: modeAnswer(verdict) }, usage: {} });
		},
	};
}

function assistantTurn(index: number, ranTools: boolean): AssistantMessage {
	return {
		role: "assistant",
		content: ranTools
			? [{ type: "toolCall", id: `call-${index}`, name: "read", arguments: { path: "src/app.ts" } }]
			: [{ type: "text", text: "Still looking." }],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-test",
		usage: zeroUsage,
		stopReason: ranTools ? "toolUse" : "stop",
		timestamp: index,
	};
}

interface TurnOptions {
	willContinue?: boolean;
	continuesTurn?: boolean;
	ranTools?: boolean;
	corrected?: boolean;
}

interface Harness {
	messages: AgentMessage[];
	journal: () => { customType: string; details: unknown }[];
	judgeCalls: () => number;
	/** Runs one turn end through the guard; a completed tool batch by default. */
	turn(options?: TurnOptions): Promise<void>;
	nextPrompt(): void;
	setPlanMode(enabled: boolean): void;
}

function harness(verdicts: Verdict[], overrides: Record<string, unknown> = {}, timeoutMs?: number): Harness {
	const settings = Settings.isolated({ "model.stuckTurnGuard.enabled": true, ...overrides });
	const agent = new Agent({
		initialState: {
			messages: [{ role: "user", content: "fix the flaky test", attribution: "user", timestamp: 0 }],
		},
	});
	const messages = agent.state.messages;
	const sessionManager = SessionManager.inMemory();
	let generation = 1;
	let planMode = false;
	const endpoint = scriptedEndpoint(verdicts);
	const judge = new NativeJudge({ apiKey: "test-key", fetch: mockFetch(endpoint.handler) });
	const guard = new StuckTurnGuard(
		{
			settings,
			agent,
			sessionManager,
			promptGeneration: () => generation,
			planModeEnabled: () => planMode,
			obfuscator: () => undefined,
			judge: () => judge,
		},
		timeoutMs,
	);
	let index = 0;
	return {
		messages,
		journal: () =>
			sessionManager
				.getEntries()
				.flatMap(entry =>
					entry.type === "custom_message" ? [{ customType: entry.customType, details: entry.details }] : [],
				),
		judgeCalls: () => endpoint.bodies.length,
		async turn({ willContinue = true, continuesTurn = false, ranTools = true, corrected = false } = {}) {
			const message = assistantTurn(++index, ranTools);
			const toolResults: ToolResultMessage[] = ranTools
				? [
						{
							role: "toolResult",
							toolCallId: `call-${index}`,
							toolName: "read",
							content: [{ type: "text", text: "export const app = 1;" }],
							isError: false,
							timestamp: index,
						},
					]
				: [];
			messages.push(message, ...toolResults);
			const context: AgentTurnEndContext = {
				message,
				toolResults,
				additionalMessages: [],
				willContinue,
				continuesTurn,
			};
			const pending = guard.ask(messages, context, undefined, corrected);
			if (pending) await guard.settle(messages, pending);
		},
		nextPrompt: () => {
			generation++;
		},
		setPlanMode: enabled => {
			planMode = enabled;
		},
	};
}

function nudges(messages: AgentMessage[]): CustomMessage[] {
	return messages.filter(
		(message): message is CustomMessage => message.role === "custom" && message.customType === STUCK_TURN_NUDGE_TYPE,
	);
}

describe("StuckTurnGuard", () => {
	it("nudges once after three stuck turns in a row, then counts a fresh streak", async () => {
		const run = harness([STUCK, STUCK, STUCK, STUCK, STUCK, STUCK]);

		await run.turn();
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(0);
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(1);
		expect(nudges(run.messages)[0]!.display).toBe(false);
		expect(run.journal()).toEqual([
			{
				customType: STUCK_TURN_NUDGE_TYPE,
				details: { strikes: 3, threshold: 0.8, choice: "re_investigating", stuckProbability: 0.8999999999999999 },
			},
		]);

		// The counter reset: two more stuck turns are not enough for a second nudge.
		await run.turn();
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(1);
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(2);
	});

	it("breaks the streak on a non-stuck verdict, counting P(re_investigating) + P(retrying) against the threshold", async () => {
		// 0.5 + 0.29 = 0.79 sits just under the 0.8 threshold; `unclear` also breaks a streak.
		const justUnder: Verdict = { re_investigating: 0.5, retrying: 0.29, advancing: 0.21 };
		const unclear: Verdict = { unclear: 0.6, re_investigating: 0.2, retrying: 0.1, advancing: 0.1 };
		const run = harness([STUCK, STUCK, justUnder, STUCK, STUCK, unclear, STUCK, STUCK, ADVANCING]);

		for (let i = 0; i < 9; i++) await run.turn();

		expect(nudges(run.messages)).toHaveLength(0);
	});

	it("honors the configured threshold and strike count", async () => {
		const run = harness(
			[
				{ retrying: 0.55, advancing: 0.45 },
				{ retrying: 0.55, advancing: 0.45 },
			],
			{
				"model.stuckTurnGuard.threshold": 0.5,
				"model.stuckTurnGuard.strikes": 2,
			},
		);

		await run.turn();
		await run.turn();

		expect(nudges(run.messages)).toHaveLength(1);
	});

	it.each([
		{ key: "threshold", value: 0 },
		{ key: "threshold", value: 1.5 },
		{ key: "strikes", value: 0 },
		{ key: "strikes", value: 2.5 },
	])("rejects a persisted $key of $value on settings load", async ({ key, value }) => {
		using box = TempDir.createSync("@pi-stuck-turn-settings-");
		await Bun.write(box.join("config.yml"), JSON.stringify({ model: { stuckTurnGuard: { [key]: value } } }));
		await expect(Settings.loadReadOnly({ cwd: box.path(), agentDir: box.path() })).rejects.toThrow(
			`model.stuckTurnGuard.${key}`,
		);
	});

	it("fails open: a failed or timed-out verdict injects nothing and breaks the streak", async () => {
		const run = harness([STUCK, STUCK, "throw", STUCK, STUCK, "hang", STUCK], {}, 20);

		for (let i = 0; i < 7; i++) await run.turn();

		expect(run.judgeCalls()).toBe(7);
		expect(nudges(run.messages)).toHaveLength(0);
		expect(run.journal()).toHaveLength(0);
	});

	it("treats a choice without probabilities as a failed verdict", async () => {
		const bare: Verdict = { type: "choice", choice: "retrying", confidence: 1 };
		const run = harness([STUCK, STUCK, bare, STUCK, STUCK]);

		for (let i = 0; i < 5; i++) await run.turn();

		expect(run.judgeCalls()).toBe(5);
		expect(nudges(run.messages)).toHaveLength(0);
	});

	it("treats out-of-range or unknown-option probabilities as a failed verdict", async () => {
		const run = harness([
			STUCK,
			STUCK,
			{ re_investigating: 5 },
			STUCK,
			STUCK,
			{ retrying: 0.9, advancing: -0.5 },
			STUCK,
			STUCK,
			{ retrying: 0.9, bogus: 0.1 },
			STUCK,
			STUCK,
			{ retrying: null, re_investigating: 0.9, advancing: 0.1 },
		]);

		for (let i = 0; i < 12; i++) await run.turn();

		expect(run.judgeCalls()).toBe(12);
		expect(nudges(run.messages)).toHaveLength(0);
	});

	it("treats probabilities that do not total 1 as a failed verdict, allowing for rounding on the wire", async () => {
		const over: Verdict = { re_investigating: 0.7, retrying: 0.7 };
		const under: Verdict = { re_investigating: 0.45, retrying: 0.4 };
		const malformed = harness([over, over, over, under, under, under]);
		for (let i = 0; i < 6; i++) await malformed.turn();
		expect(malformed.judgeCalls()).toBe(6);
		expect(nudges(malformed.messages)).toHaveLength(0);

		const rounded: Verdict = { re_investigating: 0.67, retrying: 0.17, advancing: 0.17 };
		const run = harness([rounded, rounded, rounded]);
		for (let i = 0; i < 3; i++) await run.turn();
		expect(nudges(run.messages)).toHaveLength(1);
	});

	it.each([
		{ label: "a paused reply that ran no tools", turn: { ranTools: false, continuesTurn: true } },
		{ label: "a paused reply whose tools ran", turn: { ranTools: true, continuesTurn: true } },
		{ label: "a continuing reply that ran no tools", turn: { ranTools: false } },
	])("does not ask for $label", async ({ turn }) => {
		const run = harness([STUCK, STUCK, STUCK]);

		for (let i = 0; i < 3; i++) await run.turn(turn);

		expect(run.judgeCalls()).toBe(0);
		expect(nudges(run.messages)).toHaveLength(0);
	});

	it("does not ask while disabled or for a turn that ends the run, and never carries strikes into a new prompt", async () => {
		const off = harness([STUCK, STUCK, STUCK], { "model.stuckTurnGuard.enabled": false });
		for (let i = 0; i < 3; i++) await off.turn();
		expect(off.judgeCalls()).toBe(0);

		const run = harness([STUCK, STUCK, STUCK, STUCK]);
		await run.turn({ willContinue: false });
		expect(run.judgeCalls()).toBe(0);
		await run.turn();
		await run.turn();
		run.nextPrompt();
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(0);
	});

	it("does not ask for a turn another guard corrected, and gives that corrective a full streak", async () => {
		const run = harness([STUCK, STUCK, STUCK, STUCK, STUCK]);

		await run.turn();
		await run.turn();
		await run.turn({ corrected: true });
		expect(run.judgeCalls()).toBe(2);
		await run.turn();
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(0);
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(1);
	});

	it("does not ask while plan mode is on, and drops the streak it had", async () => {
		const run = harness([STUCK, STUCK, STUCK, STUCK]);

		await run.turn();
		await run.turn();
		run.setPlanMode(true);
		await run.turn();
		expect(run.judgeCalls()).toBe(2);
		run.setPlanMode(false);
		await run.turn();
		await run.turn();
		expect(nudges(run.messages)).toHaveLength(0);
	});
});

describe("AgentSession stuck-turn guard", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeEach(async () => {
		tempDir = TempDir.createSync("@pi-stuck-turn-guard-");
		authStorage = await AuthStorage.create(path.join(tempDir.path(), "auth.db"));
		authStorage.keys.setRuntime("openai", "openai-test-key");
		authStorage.keys.setRuntime("typesafe", "typesafe-test-key");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await session?.dispose();
		authStorage.close();
		tempDir.removeSync();
	});

	/**
	 * A session whose model reads `paths` one call per turn, then answers. Its `judge` role is a bundled
	 * System One model, so verdicts pass role resolution and the wire; only the HTTP call is scripted.
	 */
	function startSession(options: {
		paths: string[];
		verdicts: Verdict[];
		output?: string;
		settings?: Record<string, unknown>;
		obfuscator?: SecretObfuscator;
	}): { session: AgentSession; contexts: Context[]; judgeBodies: string[] } {
		const endpoint = scriptedEndpoint(options.verdicts);
		spyOn(globalThis, "fetch").mockImplementation(asGlobalFetch(endpoint.handler));
		const model = createMockModel({ provider: "openai", id: "gpt-test" }).model;
		const readTool: AgentTool = {
			name: "read",
			label: "Read",
			description: "Mock read tool",
			parameters: type({ "path?": "string" }),
			execute: async () => ({ content: [{ type: "text", text: options.output ?? "export const app = 1;" }] }),
		};
		const contexts: Context[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools: [readTool], messages: [] },
			convertToLlm,
			streamFn: (_model, context) => {
				const path = options.paths[contexts.length];
				const id = `tc-${contexts.length}`;
				contexts.push(context);
				const reason = path === undefined ? "stop" : "toolUse";
				const message: AssistantMessage = {
					role: "assistant",
					content:
						path === undefined
							? [{ type: "text", text: "Done." }]
							: [{ type: "toolCall", id, name: "read", arguments: { path } }],
					api: model.api,
					provider: model.provider,
					model: model.id,
					usage: zeroUsage,
					stopReason: reason,
					timestamp: Date.now(),
				};
				const stream = new AssistantMessageEventStream();
				queueMicrotask(() => {
					stream.push({ type: "start", partial: message });
					stream.push({ type: "done", reason, message });
				});
				return stream;
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"todo.enabled": false,
			"model.stuckTurnGuard.enabled": true,
			...options.settings,
		});
		settings.setModelRole("default", `${model.provider}/${model.id}`);
		settings.setModelRole("judge", "typesafe/jev-1.14.0");
		session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings,
			modelRegistry: new ModelRegistry(authStorage),
			toolRegistry: new Map([[readTool.name, readTool]]),
			obfuscator: options.obfuscator,
		});
		return { session, contexts, judgeBodies: endpoint.bodies };
	}

	it("puts the nudge into the request after the third stuck turn", async () => {
		const { session, contexts, judgeBodies } = startSession({
			paths: ["src/a.ts", "src/b.ts", "src/c.ts"],
			verdicts: [STUCK, STUCK, STUCK],
		});

		await session.prompt("fix the flaky test");
		await session.waitForIdle();

		expect(judgeBodies).toHaveLength(3);
		expect(JSON.parse(judgeBodies[2]!)).toMatchObject({ state: { goal: "fix the flaky test" } });
		expect(contexts).toHaveLength(4);
		expect(nudges(session.agent.state.messages)).toHaveLength(1);
		const nudge = nudges(session.agent.state.messages)[0]!.content;
		expect(JSON.stringify(contexts[2]!.messages)).not.toContain(JSON.stringify(nudge).slice(1, -1));
		expect(JSON.stringify(contexts[3]!.messages)).toContain(JSON.stringify(nudge).slice(1, -1));
	});

	it("keeps a configured secret out of the judge request, even one the cut would split", async () => {
		const secret = "correct-horse-battery-staple";
		const { session, judgeBodies } = startSession({
			paths: [`config/${secret}.env`],
			verdicts: [ADVANCING],
			// The result note keeps 300 characters, so cutting before masking would leave a prefix of the secret.
			output: `${"x".repeat(285)} ${secret}`,
			obfuscator: new SecretObfuscator([{ type: "plain", content: secret }]),
		});

		await session.prompt(`log in with ${secret}`);
		await session.waitForIdle();

		expect(judgeBodies).toHaveLength(1);
		expect(judgeBodies[0]).toContain("log in with");
		expect(judgeBodies[0]).not.toContain(secret.slice(0, 8));
	});

	it("spends no judge call on a turn the tool-call loop guard redirected", async () => {
		const { session, judgeBodies } = startSession({
			paths: ["src/a.ts", "src/a.ts"],
			verdicts: [STUCK, STUCK],
			settings: { "model.toolCallLoopGuard.threshold": 2 },
		});

		await session.prompt("fix the flaky test");
		await session.waitForIdle();

		expect(
			session.agent.state.messages.some(m => m.role === "custom" && m.customType === TOOL_CALL_LOOP_REDIRECT_TYPE),
		).toBe(true);
		expect(judgeBodies).toHaveLength(1);
	});
});

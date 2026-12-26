/**
 * An interrupt that stops nothing must not label a later turn's abort as a user interrupt:
 * a rebuilt context keeps user-interrupted turns, so a mislabelled TTSR discard would return.
 */

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { Agent, type AgentOptions } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import type { Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { convertToLlm, isUserInterruptAbort, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { removeSyncWithRetries, Snowflake } from "@oh-my-pi/pi-utils";

const MODEL = getBundledModel("anthropic", "claude-sonnet-4-5")!;
const UNWRAP = "let val = result.unwrap(";

let sharedDir: string;
let sharedAuthStorage: AuthStorage;
let sharedModelRegistry: ModelRegistry;
let session: AgentSession | undefined;

beforeAll(async () => {
	sharedDir = path.join(os.tmpdir(), `pi-idle-interrupt-${Snowflake.next()}`);
	fs.mkdirSync(sharedDir, { recursive: true });
	sharedAuthStorage = await AuthStorage.create(path.join(sharedDir, "auth.db"));
	sharedAuthStorage.keys.setRuntime("anthropic", "test-key");
	sharedModelRegistry = new ModelRegistry(sharedAuthStorage, path.join(sharedDir, "models.yml"));
});

afterAll(() => {
	sharedAuthStorage.close();
	removeSyncWithRetries(sharedDir);
});

afterEach(async () => {
	await session?.dispose();
	session = undefined;
});

const msg = (text: string, stopReason: "stop" | "aborted" = "stop"): AssistantMessage => ({
	role: "assistant",
	content: [{ type: "text", text }],
	api: "anthropic-messages",
	provider: "anthropic",
	model: "mock",
	usage: {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
	stopReason,
	timestamp: Date.now(),
});

/** Request number `hanging` streams `firstText` until aborted; the others finish cleanly. */
function createSession(firstText: string, hanging = 0): AgentSession {
	let calls = 0;
	const streamFn: AgentOptions["streamFn"] = (_model, _context, options) => {
		const hang = calls++ === hanging;
		const stream = new AssistantMessageEventStream();
		queueMicrotask(() => {
			if (!hang) {
				stream.push({ type: "start", partial: msg("") });
				stream.push({ type: "done", reason: "stop", message: msg("clean reply") });
				return;
			}
			options?.signal?.addEventListener(
				"abort",
				() => stream.push({ type: "error", reason: "aborted", error: msg(firstText, "aborted") }),
				{ once: true },
			);
			stream.push({ type: "start", partial: msg("") });
			stream.push({ type: "text_delta", contentIndex: 0, delta: firstText, partial: msg(firstText) });
		});
		return stream;
	};
	const rulePath = "/tmp/no-unwrap.md";
	const rule: Rule = {
		name: "no-unwrap",
		path: rulePath,
		content: "Do not use .unwrap()",
		condition: ["\\.unwrap\\("],
		_source: { provider: "test", providerName: "test", path: rulePath, level: "project" },
	};
	const ttsrManager = new TtsrManager({
		enabled: true,
		contextMode: "discard",
		interruptMode: "always",
		repeatMode: "once",
		repeatGap: 10,
	});
	ttsrManager.addRule(rule);
	session = new AgentSession({
		sessionManager: SessionManager.inMemory(),
		settings: Settings.isolated(),
		modelRegistry: sharedModelRegistry,
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model: MODEL, systemPrompt: ["Test"], tools: [] },
			streamFn,
			convertToLlm,
		}),
		ttsrManager,
	});
	return session;
}

/** Assistant turn number `index` as persisted, and the context a reload rebuilds from the session. */
function persistedAndRebuilt(s: AgentSession, index = 0) {
	const entry = s.sessionManager.getBranch().filter(e => e.type === "message" && e.message.role === "assistant")[
		index
	];
	if (entry?.type !== "message" || entry.message.role !== "assistant") throw new Error("no assistant entry");
	// Assistant turns only: the TTSR reminder legitimately quotes the matched text.
	const rebuilt = s.sessionManager.buildSessionContext().messages.filter(m => m.role === "assistant");
	return { turn: entry.message, rebuilt: JSON.stringify(rebuilt) };
}

describe("user interrupt labelling", () => {
	it("does not label a TTSR-discarded turn after an idle interrupt", async () => {
		const s = createSession(UNWRAP);

		await s.abort({ reason: USER_INTERRUPT_LABEL });
		await s.prompt("Write some Rust code");
		await s.waitForIdle();

		const { turn, rebuilt } = persistedAndRebuilt(s);
		expect(turn.stopReason).toBe("aborted");
		expect(isUserInterruptAbort(turn)).toBe(false);
		expect(rebuilt).toContain("clean reply");
		expect(rebuilt).not.toContain(UNWRAP);
	});

	it("does not label a TTSR-discarded turn after an interrupt that landed once the reply had ended", async () => {
		const s = createSession(UNWRAP, 1);
		const yielding = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		s.agent.setOnBeforeYield(() => {
			yielding.resolve();
			return release.promise;
		});

		const first = s.prompt("Say hello");
		await yielding.promise;
		const aborted = s.abort({ reason: USER_INTERRUPT_LABEL });
		release.resolve();
		await aborted;
		await first;
		await s.waitForIdle();

		await s.prompt("Write some Rust code");
		await s.waitForIdle();

		const { turn, rebuilt } = persistedAndRebuilt(s, 1);
		expect(turn.stopReason).toBe("aborted");
		expect(isUserInterruptAbort(turn)).toBe(false);
		expect(rebuilt).not.toContain(UNWRAP);
	});

	it("labels and keeps a turn the user interrupts while it streams", async () => {
		// Text no rule matches, so only the user's interrupt ends the stream.
		const s = createSession("a plain partial answer");
		const streaming = Promise.withResolvers<void>();
		s.subscribe(event => {
			if (event.type === "message_update") streaming.resolve();
		});
		const prompt = s.prompt("Write some Rust code");
		await streaming.promise;
		await s.abort({ reason: USER_INTERRUPT_LABEL });
		await prompt;
		await s.waitForIdle();

		const { turn, rebuilt } = persistedAndRebuilt(s);
		expect(isUserInterruptAbort(turn)).toBe(true);
		expect(rebuilt).toContain("a plain partial answer");
	});
});

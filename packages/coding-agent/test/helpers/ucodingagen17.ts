/** Shared fakes for the print-mode tests. */
import { vi } from "bun:test";
import * as path from "node:path";
import { Agent, type AgentMessage, type AgentTool } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import type { MockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { ZERO_USAGE } from "./agent-session-9";

export interface CapturedStdio {
	/** `write` per non-empty stdout chunk, `flush` per completed write callback, in order. */
	stdoutEvents: Array<"write" | "flush">;
	out(): string;
	err(): string;
}

/** Captures stdout/stderr writes, completing every stdout write callback; undone by `vi.restoreAllMocks()`. */
export function captureStdio(): CapturedStdio {
	const stdout: string[] = [];
	const stderr: string[] = [];
	const stdoutEvents: Array<"write" | "flush"> = [];
	vi.spyOn(process.stdout, "write").mockImplementation((...args: unknown[]) => {
		const chunk = args[0];
		if (typeof chunk === "string") {
			stdout.push(chunk);
			if (chunk.length > 0) stdoutEvents.push("write");
		}
		const callback = args.at(-1);
		if (typeof callback === "function") {
			stdoutEvents.push("flush");
			callback();
		}
		return true;
	});
	vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
		stderr.push(String(chunk));
		return true;
	});
	return { stdoutEvents, out: () => stdout.join(""), err: () => stderr.join("") };
}

export function assistantText(text: string, overrides: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-sonnet-4-5",
		stopReason: "stop",
		usage: ZERO_USAGE,
		timestamp: Date.now(),
		...overrides,
	};
}

/**
 * The AgentSession surface runPrintMode drives. `prompt` appends `reply` (if any) to
 * `state.messages`; `overrides` replace any member.
 */
export function fakePrintSession(overrides: Record<string, unknown> = {}, reply?: AgentMessage): AgentSession {
	const messages: AgentMessage[] = [];
	return {
		state: { messages },
		getLastAssistantMessage: () => messages.findLast(message => message.role === "assistant"),
		sessionManager: {
			getCwd: () => "/tmp",
			getHeader: () => undefined,
			buildSessionContext: () => ({ messages: [] }),
			getEntries: () => [],
			onPersistenceError: () => () => {},
			onPersistenceNotice: () => () => {},
		},
		settings: Settings.isolated(),
		extensionRunner: undefined,
		isStreaming: false,
		subscribe: () => () => {},
		prompt: async () => {
			if (reply) messages.push(reply);
			return true;
		},
		setTextOutput: () => {},
		disableStopTimeTodoReminders: () => {},
		restorePrePlanServiceTiers: () => {},
		waitForRunEnd: async () => {},
		prepareForHeadlessAdvisorDrain: () => {},
		waitForIdle: async () => {},
		waitForAdvisorCatchup: async () => true,
		dispose: async () => {},
		...overrides,
	} as unknown as AgentSession;
}

/** A real AgentSession over a mock `model`; dispose with `await using`. */
export async function mockModelSession(
	model: MockModel,
	{
		settings,
		tools = [],
		sessionManager,
	}: { settings: Record<string, unknown>; tools?: AgentTool[]; sessionManager?: SessionManager },
) {
	const dir = TempDir.createSync("pi-print-mode-");
	const auth = await AuthStorage.create(path.join(dir.path(), "auth.db"));
	auth.keys.setRuntime(model.provider, "test-key");
	const session = new AgentSession({
		agent: new Agent({
			getApiKey: () => "test-key",
			initialState: { model, systemPrompt: ["Test"], tools, messages: [] },
			streamFn: model.stream,
		}),
		sessionManager: sessionManager ?? SessionManager.inMemory(dir.path()),
		settings: Settings.isolated(settings),
		modelRegistry: new ModelRegistry(auth, path.join(dir.path(), "models.yml")),
	});
	return {
		session,
		dir,
		async [Symbol.asyncDispose]() {
			await session.abort().catch(() => {});
			await session.dispose();
			auth.close();
			await dir.remove();
		},
	};
}

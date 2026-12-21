import { afterEach, beforeAll, beforeEach, vi } from "bun:test";
import * as path from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { stripGitRepoLocationEnv } from "@oh-my-pi/pi-utils/env";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionEventListener } from "@oh-my-pi/pi-coding-agent/session/agent-session-events";
import type { Subprocess } from "bun";
import { initTheme } from "../../src/ui/theme/service";
import { createAssistantMessage } from "./agent-session-setup";

/** Registers the theme, fresh in-memory settings and mock/timer restore hooks controller tests share. */
export function useControllerEnv(overrides?: Readonly<Record<string, unknown>>): void {
	beforeAll(() => initTheme());
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true, cwd: process.cwd(), overrides });
	});
	afterEach(() => {
		vi.restoreAllMocks();
		vi.useRealTimers();
		resetSettingsForTest();
	});
}

export type SessionEvent<T extends AgentSessionEvent["type"]> = Extract<AgentSessionEvent, { type: T }>;

export const AGENT_START: SessionEvent<"agent_start"> = { type: "agent_start" };

type RunStateListener = (state: "running" | "idle") => void;

/**
 * A session stub's `subscribe` and `subscribeRunState`; `emit` and `emitRunState` fire every
 * current listener without awaiting, as `AgentSession` does.
 */
export function sessionEvents() {
	const listeners = new Set<AgentSessionEventListener>();
	const runStateListeners = new Set<RunStateListener>();
	return {
		subscribe(listener: AgentSessionEventListener): () => void {
			listeners.add(listener);
			return () => {
				listeners.delete(listener);
			};
		},
		subscribeRunState(listener: RunStateListener): () => void {
			runStateListeners.add(listener);
			return () => {
				runStateListeners.delete(listener);
			};
		},
		emit(event: AgentSessionEvent): void {
			for (const listener of listeners) listener(event);
		},
		emitRunState(state: "running" | "idle"): void {
			for (const listener of runStateListeners) listener(state);
		},
	};
}

export function agentEnd(messages: AgentMessage[] = []): SessionEvent<"agent_end"> {
	return { type: "agent_end", messages };
}

export function agentPause(yielded: boolean, messages: AgentMessage[] = []): SessionEvent<"agent_pause"> {
	return { type: "agent_pause", messages, yielded, awaiting: yielded };
}

/** A complete assistant message with the given content (default: one text block) and field overrides. */
export function assistantMessage(
	content: AssistantMessage["content"] = [{ type: "text", text: "hello" }],
	patch: Partial<AssistantMessage> = {},
): AssistantMessage {
	return { ...createAssistantMessage(""), content, ...patch };
}

export function messageUpdate(message: AssistantMessage): SessionEvent<"message_update"> {
	return { type: "message_update", message, assistantMessageEvent: undefined as never };
}

export function toolStart(toolCallId: string, toolName: string, args: Record<string, unknown> = {}, intent?: string) {
	return {
		type: "tool_execution_start",
		toolCallId,
		toolName,
		args,
		...(intent === undefined ? {} : { intent }),
	} as SessionEvent<"tool_execution_start">;
}

export function toolEnd(
	toolCallId: string,
	toolName: string,
	result: { content: unknown[]; details?: unknown },
	isError = false,
): SessionEvent<"tool_execution_end"> {
	return { type: "tool_execution_end", toolCallId, toolName, result, isError } as SessionEvent<"tool_execution_end">;
}

type SpawnOptions = Bun.SpawnOptions.SpawnOptions<
	Bun.SpawnOptions.Writable,
	Bun.SpawnOptions.Readable,
	Bun.SpawnOptions.Readable
>;
export interface SpawnCall {
	cmd: string[];
	options: SpawnOptions;
	/** The child's stdin when it was handed a buffer, decoded as UTF-8. */
	stdin: string;
}
export type SpawnOutput = string | Uint8Array;

/** A finished child with the given stdout, exit code and stderr. */
export function fakeProcess(stdout: SpawnOutput = "", exitCode = 0, stderr = ""): Subprocess {
	return {
		pid: 1,
		stdout: new Response(stdout).body,
		stderr: new Response(stderr).body,
		exitCode,
		exited: Promise.resolve(exitCode),
		kill: () => true,
	} as unknown as Subprocess;
}

/** Spies `Bun.spawn`, recording each call; `respond` builds the child (default: an empty success). */
export function spySpawn(respond: (call: SpawnCall, index: number) => Subprocess = () => fakeProcess()) {
	const calls: SpawnCall[] = [];
	const spawn = (first: string[] | (SpawnOptions & { cmd: string[] }), second?: SpawnOptions): Subprocess => {
		const options = (Array.isArray(first) ? second : first) ?? {};
		const stdin = options.stdin instanceof Uint8Array ? Buffer.from(options.stdin).toString() : "";
		const call = { cmd: Array.isArray(first) ? first : first.cmd, options, stdin };
		calls.push(call);
		return respond(call, calls.length - 1);
	};
	const spy = vi.spyOn(Bun, "spawn").mockImplementation(spawn as unknown as typeof Bun.spawn);
	return { calls, spy, cmds: () => calls.map(call => call.cmd) };
}

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform")!;

/**
 * Clears `envKeys` before each test and restores them, `process.platform` and every mock after it.
 * Returns the setter that fakes `process.platform` for the running test.
 */
export function usePlatformEnv(envKeys: readonly string[] = []): (platform: NodeJS.Platform) => void {
	const saved = new Map<string, string | undefined>();
	beforeEach(() => {
		for (const key of envKeys) {
			saved.set(key, process.env[key]);
			delete process.env[key];
		}
	});
	afterEach(() => {
		for (const [key, value] of saved) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		Object.defineProperty(process, "platform", platformDescriptor);
		vi.restoreAllMocks();
	});
	return platform => Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

const GIT_ENV = {
	GIT_AUTHOR_NAME: "t",
	GIT_AUTHOR_EMAIL: "t@example.com",
	GIT_AUTHOR_DATE: "2001-02-03T04:05:06Z",
	GIT_COMMITTER_NAME: "t",
	GIT_COMMITTER_EMAIL: "t@example.com",
	GIT_COMMITTER_DATE: "2001-02-03T04:05:06Z",
	GIT_DEFAULT_HASH: "sha1",
	GIT_DEFAULT_REF_FORMAT: "files",
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_SYSTEM: "/dev/null",
	LC_ALL: "C",
	LC_MESSAGES: "C",
};
const GIT_PLUMBING_ENV = [
	"PATH",
	"Path",
	"SYSTEMROOT",
	"SystemRoot",
	"COMSPEC",
	"ComSpec",
	"PATHEXT",
	"Pathext",
	"TEMP",
	"TMP",
	"TMPDIR",
] as const;

/** Child environment for Git fixtures: only executable plumbing plus fixed identity, dates, hash/ref format, neutral or supplied home/config paths and C diagnostics. */
export function gitEnv(cwd: string, home?: string): Record<string, string> {
	const env: Record<string, string> = {};
	for (const name of GIT_PLUMBING_ENV) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	const neutralHome = home ?? path.join(cwd, ".git", "omp-empty-home");
	const neutralXdg = home ? path.join(home, ".config") : path.join(cwd, ".git", "omp-empty-xdg");
	Object.assign(env, GIT_ENV, {
		HOME: neutralHome,
		USERPROFILE: neutralHome,
		XDG_CONFIG_HOME: neutralXdg,
	});
	stripGitRepoLocationEnv(env);
	return env;
}

/** Runs `git` in `cwd` with a fixed identity, SHA-1/files fixtures, no inherited Git settings and no host ignore/config files; returns trimmed stdout. */
export function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync({
		cmd: ["git", ...args],
		cwd,
		env: gitEnv(cwd),
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr.toString()}`);
	return result.stdout.toString().trim();
}

import { afterEach, expect, it, vi } from "bun:test";
import { type Context, Effort, type Model, type ProviderSessionState } from "@oh-my-pi/pi-ai";
import * as autoThinkingClassifier from "@oh-my-pi/pi-coding-agent/auto-thinking/classifier";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { CommandController } from "@oh-my-pi/pi-coding-agent/modes/controllers/command-controller";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import * as sdk from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import type { SessionHeader } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import type { TerminalLaunchRequest } from "@oh-my-pi/pi-coding-agent/subprocess/terminal-launch";
import { TempDir } from "@oh-my-pi/pi-utils";
import {
	interactiveContext,
	luna,
	mockResponsesWire,
	muse,
	openMockSession,
	runTanJob,
} from "../helpers/Ucodingagen10";

afterEach(() => {
	vi.restoreAllMocks();
	AgentLifecycleManager.resetGlobalForTests();
	AgentRegistry.resetGlobalForTests();
});

async function fixture(settingOverrides: Record<string, unknown> = {}) {
	const dir = TempDir.createSync("omp-task-cache-forks-");
	const auth = await AuthStorage.create(dir.join("auth.db"));
	auth.keys.setRuntime("muse-code", "test-key");
	auth.keys.setRuntime("openai-codex", "test-key");
	const sessions: AgentSession[] = [];
	const requests: Array<{
		key: unknown;
		sessionId: string | undefined;
		state: Map<string, ProviderSessionState> | undefined;
		context: Context;
	}> = [];
	mockResponsesWire("Review complete.", ({ key, options, context }) => {
		requests.push({ key, sessionId: options?.sessionId, state: options?.providerSessionState, context });
	});
	const settings = Settings.isolated({
		"marketplace.autoUpdate": "off",
		"compaction.enabled": false,
		"task.enableLsp": false,
		...settingOverrides,
	});
	async function create(options: sdk.CreateAgentSessionOptions = {}) {
		const session = await openMockSession(dir, auth, {
			settings,
			systemPrompt: ["Review the supplied code."],
			...options,
		});
		sessions.push(session);
		return session;
	}
	async function request(session: AgentSession, model: Model, key: string | undefined) {
		await session.setModel(model);
		await session.prompt("Continue the code review.");
		expect(requests.at(-1)?.key).toBe(key ?? session.agent.sessionId);
	}
	return {
		dir,
		sessions,
		requests,
		create,
		request,
		async [Symbol.asyncDispose]() {
			await Promise.all(sessions.map(session => session.dispose()));
			auth.close();
			dir[Symbol.dispose]();
		},
	};
}

async function persistedHeader(manager: SessionManager): Promise<SessionHeader> {
	await manager.ensureOnDisk();
	await manager.flush();
	const file = manager.getSessionFile();
	if (!file) throw new Error("Expected a persisted session");
	const records = Bun.JSONL.parse(await Bun.file(file).text()) as Array<{ type: string }>;
	const header = records.find(record => record.type === "session");
	if (!header) throw new Error("Missing session header");
	return header as SessionHeader;
}

it.each([false, true])(
	"preserves automatic versus explicit routing through live and terminal forks (explicit=%s)",
	async explicit => {
		await using h = await fixture();
		const manager = SessionManager.create(h.dir.path(), h.dir.join("parent"));
		const parent = await h.create({
			sessionManager: manager,
			taskPromptCacheKey: "parent:task",
			providerPromptCacheKey: explicit ? "explicit-cache" : undefined,
		});
		await h.request(parent, muse, explicit ? "explicit-cache" : "parent:task");
		const before = h.requests.at(-1)!;
		const launches: TerminalLaunchRequest[] = [];
		const controller = new CommandController(interactiveContext(parent), {
			environment: () => ({ TMUX: "server,1,0", TMUX_PANE: "%1" }),
			resolveCliEntryCmd: () => ["omp-entry"],
			getActiveProfile: () => undefined,
			argv: () => [],
			launchTerminal: async request => {
				launches.push(request);
				return { multiplexer: request.multiplexer, placement: request.placement };
			},
		});
		await controller.handleForkCommand("pane");
		expect(launches).toHaveLength(1);
		const command = launches[0]!.command;
		const parsed = parseArgs(command.slice(command.indexOf("omp-entry") + 1));
		expect(parsed.providerPromptCacheKey).toBe(explicit ? "explicit-cache" : undefined);
		const childManager = await SessionManager.forkFrom(
			manager.getSessionFile()!,
			h.dir.path(),
			h.dir.join("terminal"),
		);
		const child = await h.create({
			sessionManager: childManager,
			providerPromptCacheKey: parsed.providerPromptCacheKey,
		});
		await h.request(child, muse, explicit ? "explicit-cache" : "parent:task");
		expect(h.requests.at(-1)?.sessionId).not.toBe(before.sessionId);
		expect(h.requests.at(-1)?.state).not.toBe(before.state);
		await h.request(child, luna, explicit ? "explicit-cache" : undefined);
		await h.request(child, muse, explicit ? "explicit-cache" : "parent:task");
		expect(await parent.fork(undefined, { requireIdle: true })).toBe(true);
		await h.request(parent, muse, explicit ? "explicit-cache" : "parent:task");
		expect(h.requests.at(-1)?.sessionId).not.toBe(before.sessionId);
		await h.request(parent, luna, explicit ? "explicit-cache" : undefined);
		await h.request(parent, muse, explicit ? "explicit-cache" : "parent:task");
		for (const current of [manager, childManager]) {
			const header = await persistedHeader(current);
			expect(header.taskPromptCacheKey).toBe("parent:task");
			expect(header.providerPromptCacheKey).toBeUndefined();
		}
	},
);

it.each([false, true])("keeps tan's copied candidate model-gated (explicit=%s)", async explicit => {
	await using h = await fixture();
	const parent = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("parent")),
		taskPromptCacheKey: "parent:task",
		providerPromptCacheKey: explicit ? "explicit-cache" : undefined,
	});
	await h.request(parent, muse, explicit ? "explicit-cache" : "parent:task");
	const parentRequest = h.requests.at(-1)!;
	const realCreate = sdk.createAgentSession;
	vi.spyOn(sdk, "createAgentSession").mockImplementation(async options => {
		const created = await realCreate(options);
		h.sessions.push(created.session);
		await h.request(created.session, muse, explicit ? "explicit-cache" : "parent:task");
		expect(h.requests.at(-1)?.sessionId).not.toBe(parentRequest.sessionId);
		expect(h.requests.at(-1)?.state).not.toBe(parentRequest.state);
		await h.request(created.session, luna, explicit ? "explicit-cache" : undefined);
		await h.request(created.session, muse, explicit ? "explicit-cache" : "parent:task");
		return created;
	});
	await runTanJob(parent, "Review another file");
	expect(h.requests).toHaveLength(5);
});

it("sends a tan's first request with the interactive parent's system prompt and tools", async () => {
	// Under a prompting mode an allow rule adds approval guidance to `bash`; the tan runs in yolo mode without it.
	await using h = await fixture({
		"tools.approvalMode": "write",
		"bash.patterns": [{ match: "git status", approval: "allow" }],
	});
	// The interactive TUI session the `/tan` command runs in (see `main.ts`).
	const parent = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("parent")),
		hasUI: true,
		tuiTranscript: true,
		toolNames: ["read", "bash", "edit", "ask", "eval", "glob", "grep", "find", "task", "wait", "write"],
	});
	await h.request(parent, muse, undefined);
	const parentRequest = h.requests.at(-1)!;
	await runTanJob(parent, "Review another file");
	const tanRequest = h.requests.at(-1)!;
	expect(tanRequest).not.toBe(parentRequest);
	// Any byte of drift ahead of the transcript misses the provider's prompt cache and,
	// on prefix-bound reasoning (Claude, GPT-6.2), drops every inherited thinking block.
	expect(tanRequest.context.systemPrompt).toEqual(parentRequest.context.systemPrompt);
	expect(tanRequest.context.tools).toEqual(parentRequest.context.tools);
});

it("restores automatic affinity from disk without promoting a legacy fork fallback", async () => {
	await using h = await fixture();
	const manager = SessionManager.create(h.dir.path(), h.dir.join("parent"));
	const seed = await h.create({ sessionManager: manager });
	await h.request(seed, muse, undefined);
	await seed.fork();
	const inherited = manager.getHeader()?.providerPromptCacheKey;
	expect(inherited).toBeDefined();
	await seed.dispose();
	const reopened = await SessionManager.open(manager.getSessionFile()!, h.dir.path());
	const seeded = await h.create({
		sessionManager: reopened,
		taskPromptCacheKey: "restored:task",
		providerPromptCacheKey: inherited,
		providerPromptCacheKeySource: "fork",
	});
	await h.request(seeded, muse, "restored:task");
	expect((await persistedHeader(reopened)).providerPromptCacheKey).toBeUndefined();
	await seeded.dispose();
	const restored = await h.create({
		sessionManager: await SessionManager.open(reopened.getSessionFile()!, h.dir.path()),
	});
	await h.request(restored, muse, "restored:task");
	await h.request(restored, luna, undefined);
	await h.request(restored, muse, "restored:task");
	await restored.dispose();
	const overridden = await h.create({
		sessionManager: await SessionManager.open(reopened.getSessionFile()!, h.dir.path()),
		providerPromptCacheKey: "caller-override",
	});
	await h.request(overridden, muse, "caller-override");
	await h.request(overridden, luna, "caller-override");
});

it("keeps an inherited key through a model switch undone before the next request and drops it once one is sent", async () => {
	await using h = await fixture();
	const manager = SessionManager.create(h.dir.path(), h.dir.join("fork"));
	const forked = await h.create({
		sessionManager: manager,
		model: muse,
		providerPromptCacheKey: "parent-cache",
		providerPromptCacheKeySource: "fork",
	});
	await h.request(forked, muse, "parent-cache");
	await forked.setModel(luna);
	await h.request(forked, muse, "parent-cache");
	await h.request(forked, luna, undefined);
	await h.request(forked, muse, undefined);
});

it("keeps an inherited key when a pinned thinking level is put back to auto before the next request", async () => {
	vi.spyOn(autoThinkingClassifier, "classifyDifficulty").mockResolvedValue(Effort.Medium);
	await using h = await fixture({ defaultThinkingLevel: "auto" });
	const forked = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("fork")),
		model: muse,
		providerPromptCacheKey: "parent-cache",
		providerPromptCacheKeySource: "fork",
	});
	expect(forked.configuredThinkingLevel()).toBe("auto");
	await h.request(forked, muse, "parent-cache");
	forked.setThinkingLevel(Effort.Low);
	forked.setThinkingLevel("auto");
	await h.request(forked, muse, "parent-cache");
	forked.setThinkingLevel(Effort.High);
	await h.request(forked, muse, undefined);
});

it("keeps an inherited key across auto and pinned selectors at the same effort and releases when effort changes", async () => {
	const classifier = vi.spyOn(autoThinkingClassifier, "classifyDifficulty");
	await using h = await fixture({ defaultThinkingLevel: "auto" });

	// High -> auto(High) retains the inherited key.
	classifier.mockResolvedValue(Effort.High);
	const highToAutoSame = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("high-auto-same")),
		model: muse,
		thinkingLevel: Effort.High,
		providerPromptCacheKey: "parent-cache",
		providerPromptCacheKeySource: "fork",
	});
	await h.request(highToAutoSame, muse, "parent-cache");
	highToAutoSame.setThinkingLevel("auto");
	await h.request(highToAutoSame, muse, "parent-cache");

	// auto(Medium) -> pinned Medium retains the inherited key.
	classifier.mockResolvedValue(Effort.Medium);
	const autoToPinnedSame = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("auto-pinned-same")),
		model: muse,
		providerPromptCacheKey: "parent-cache",
		providerPromptCacheKeySource: "fork",
	});
	await h.request(autoToPinnedSame, muse, "parent-cache");
	autoToPinnedSame.setThinkingLevel(Effort.Medium);
	await h.request(autoToPinnedSame, muse, "parent-cache");

	// High -> auto(Low) releases the inherited key (falls back to fork session ID).
	classifier.mockResolvedValue(Effort.Low);
	const highToAutoDiff = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("high-auto-diff")),
		model: muse,
		thinkingLevel: Effort.High,
		providerPromptCacheKey: "parent-cache",
		providerPromptCacheKeySource: "fork",
	});
	await h.request(highToAutoDiff, muse, "parent-cache");
	highToAutoDiff.setThinkingLevel("auto");
	await h.request(highToAutoDiff, muse, highToAutoDiff.sessionId);
});

it("clears automatic affinity on new and partial sessions and restores the destination on switch", async () => {
	await using h = await fixture();
	const session = await h.create({
		sessionManager: SessionManager.create(h.dir.path(), h.dir.join("parent")),
		taskPromptCacheKey: "parent:task",
	});
	await h.request(session, muse, "parent:task");
	const originalFile = session.sessionManager.getSessionFile()!;
	expect(await session.newSession()).toBe(true);
	await h.request(session, muse, undefined);
	expect(await session.switchSession(originalFile)).toBe(true);
	await h.request(session, muse, "parent:task");
	const leaf = session.sessionManager.getBranch().find(entry => entry.type === "message");
	if (!leaf) throw new Error("Missing message to fork");
	expect(await session.fork(leaf.id)).toBe(true);
	await h.request(session, muse, undefined);
	expect((await persistedHeader(session.sessionManager)).taskPromptCacheKey).toBeUndefined();
});

import { beforeAll, describe, expect, it, spyOn } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Tokenizer } from "@oh-my-pi/pi-agent-core";
import type { ResetCreditTarget, UsageReport } from "@oh-my-pi/pi-ai";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { PluginManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins";
import { MarketplaceManager } from "@oh-my-pi/pi-coding-agent/extensibility/plugins/marketplace";
import * as mcpConfigWriter from "@oh-my-pi/pi-coding-agent/mcp/config-writer";
import { cfgMemoryBackend } from "@oh-my-pi/pi-coding-agent/memory-backend/settings";
import { cfgPlanEnabled } from "@oh-my-pi/pi-coding-agent/plan-mode/settings";
import type { AgentSession, AsyncJobSnapshotItem, SessionStats } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { cfgExtendedContext } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand as run } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import * as sshConfigWriter from "@oh-my-pi/pi-coding-agent/ssh/config-writer";
import { cfgOvnfsPath, cfgWorktreeCleanSource } from "@oh-my-pi/pi-coding-agent/task/settings";
import { cfgBrowserEnabled, cfgBrowserHeadless } from "@oh-my-pi/pi-coding-agent/tools/browser/settings";
import { getProjectDir, setProjectDir, TempDir } from "@oh-my-pi/pi-utils";
import { initTheme } from "../src/ui/theme/service";
import { makeAssistantMessage } from "./session-manager/helpers";

type TodoPhase = { name: string; tasks: Array<{ content: string; status: string }> };
type FakeModel = { provider: string; api?: string; id: string; contextWindow?: number };

const CONSUMED = { consumed: true } as const;
const FAILED = { consumed: true, failed: true } as const;

function createRuntime() {
	const settings = Settings.isolated();
	const output: string[] = [];
	const fakeSessionManager = {
		_sessionFile: undefined as string | undefined,
		_cwd: "/tmp/project",
		_customEntries: [] as Array<{ customType: string; data: unknown }>,
		_movedTo: undefined as string | undefined,
		_sessionName: undefined as string | undefined,
		getSessionId: () => "fake-session-id",
		getSessionFile: () => fakeSessionManager._sessionFile,
		getBranch: () => [],
		appendCustomEntry(customType: string, data?: unknown) {
			fakeSessionManager._customEntries.push({ customType, data });
			return "fake-entry-id";
		},
		async moveTo(newCwd: string) {
			fakeSessionManager._cwd = newCwd;
			fakeSessionManager._movedTo = newCwd;
		},
		captureState: () => ({ cwd: fakeSessionManager._cwd, sessionDir: "/tmp/fake-sessions" }),
		async rollbackMove(snapshot: { cwd: string }) {
			await fakeSessionManager.moveTo(snapshot.cwd);
		},
		getCwd: () => fakeSessionManager._cwd,
		async setSessionName(name: string, _source: string): Promise<boolean> {
			fakeSessionManager._sessionName = name;
			return true;
		},
	};
	const session = {
		fastMode: false,
		forcedToolChoice: undefined as string | undefined,
		isStreaming: false,
		sessionFile: undefined as string | undefined,
		sessionId: "fake-session-id",
		hasSlashCommand: () => false,
		sessionName: undefined as string | undefined,
		titleGenerationSignal: new AbortController().signal,
		// A typed title passes through uncarded; a bare /rename has nothing to generate from.
		renameTitle: async (title?: string) => title || null,
		_todoPhases: [] as TodoPhase[],
		dispose: async () => {},
		setTitleSystemPrompt: () => {},
		refreshSkillsAndCommands: async () => {},
		refreshProjectScope: async () => {},
		isFastModeEnabled: () => session.fastMode,
		isUltrafastModeEnabled: () => false,
		isSlowModeEnabled: () => false,
		getEvalPreludes: () => [],
		setForcedToolChoice(toolName: string) {
			session.forcedToolChoice = toolName;
		},
		newSession: async (_opts?: { drop?: boolean; parentSession?: string }) => true,
		async moveSession(newCwd: string) {
			await fakeSessionManager.moveTo(newCwd);
		},
		// Custom messages recorded by the session, e.g. a `/move` notice.
		_sentMessages: [] as Array<{ customType?: string; content?: string; display?: boolean; details?: unknown }>,
		async abort() {},
		async withQueueDrainPaused(teardown: () => Promise<void>) {
			await teardown();
		},
		async sendCustomMessage(message: {
			customType?: string;
			content?: string;
			display?: boolean;
			details?: unknown;
		}) {
			session._sentMessages.push(message);
			return false;
		},
		exportToHtml: async (outputPath?: string) => outputPath ?? "/tmp/exported-session.html",
		getTodoPhases: () => session._todoPhases,
		commitTodoPhases(phases: TodoPhase[]) {
			session._todoPhases = phases;
			fakeSessionManager.appendCustomEntry("user_todo_edit", { phases });
		},
		getAsyncJobTree: () => null,
		requestJobCaptions: () => {},
		formatSessionAsText: () => "",
		dumpLlmRequestToTmpDir: async () => undefined,
		messages: [] as unknown[],
		model: undefined as FakeModel | undefined,
		settings,
		compact: async (_args?: string) => {},
		getAvailableModels: (): FakeModel[] => [],
		scopedModels: [],
		modelRegistry: {
			getAll: (): FakeModel[] => session.getAvailableModels(),
			getAvailable: (): FakeModel[] => session.getAvailableModels(),
			awaitBackgroundRefresh: async () => {},
		},
		setModel: async (_model: unknown) => {},
		setModelTemporary: async (_model: unknown, _thinkingLevel?: string) => {},
		setModelSpeed: (_speed: string) => true,
		getSessionStats: (): Pick<SessionStats, "aiu"> => ({}),
	};
	return {
		output,
		session,
		fakeSessionManager,
		runtime: {
			session: session as unknown as AgentSession,
			sessionManager: fakeSessionManager as unknown as SessionManager,
			settings,
			cwd: "/tmp/project",
			output: (text: string) => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: (async () => {}) as SlashCommandRuntime["reloadPlugins"],
			notifyTitleChanged: undefined as (() => Promise<void> | void) | undefined,
			notifyConfigChanged: undefined as (() => Promise<void> | void) | undefined,
		},
	};
}
/** The parts of a `createRuntime()` result that table setups adjust. */
interface Fake {
	session: {
		isStreaming: boolean;
		sessionName: string | undefined;
		model: FakeModel | undefined;
		_todoPhases: TodoPhase[];
		exportToHtml(): Promise<string>;
		compact(): Promise<void>;
	};
	fakeSessionManager: { _sessionFile: string | undefined };
	runtime: { session: AgentSession; settings: Settings };
}

function codexReport(now: number): UsageReport {
	return {
		provider: "openai-codex",
		fetchedAt: now,
		limits: [
			{
				id: "codex-5h",
				label: "5 hours",
				scope: { provider: "openai-codex", tier: "prolite", accountId: "account-1" },
				window: { id: "5h", label: "5 hours", resetsAt: now + 60 * 60 * 1000 },
				amount: { used: 0.24, usedFraction: 0.24, unit: "unknown" },
			},
		],
		metadata: { email: "user@example.com" },
	};
}

const job = (id: string, label: string, extra: Partial<AsyncJobSnapshotItem> = {}): AsyncJobSnapshotItem => ({
	id,
	type: "bash",
	status: "running",
	label,
	startTime: Date.now(),
	...extra,
});
const emptySnapshot = () => ({
	running: [],
	recent: [],
	delivery: { queued: 0, delivering: false, pendingJobIds: [] },
});

/** Commands whose observable effect is their result and the text they print. */
const outputCases: Array<{
	cmd: string;
	failed?: boolean;
	out: Array<string | RegExp>;
	/** Substrings the output must not contain. */
	absent?: string[];
	setup?: (t: Fake) => void;
}> = [
	{
		cmd: "/session info",
		out: ["Session: fake-session-id", "Fast tier: off", "Slow mode: off", "Computer use: disabled"],
		absent: ["Title:"],
	},
	{
		cmd: "/session info",
		out: ["Session: fake-session-id\nTitle: Release notes\nCWD: /tmp/project"],
		setup: t => (t.session.sessionName = "Release notes"),
	},
	{ cmd: "/jobs", out: ["background jobs"] },
	{ cmd: "/jobs", out: ["background jobs"], setup: t => (t.runtime.session.getAsyncJobSnapshot = emptySnapshot) },
	{ cmd: "/jobs kill", out: ["Usage: /jobs kill <id>|all"] },
	{ cmd: "/dump", out: ["No messages"] },
	{ cmd: "/model", out: ["No model"] },
	{
		cmd: "/model",
		out: ["anthropic/claude-opus-4-5"],
		setup: t => (t.session.model = { provider: "anthropic", id: "claude-opus-4-5" }),
	},
	{ cmd: "/session delete", failed: true, out: ["in-memory"] },
	{
		cmd: "/session delete",
		failed: true,
		out: ["streaming"],
		setup: t => {
			t.session.isStreaming = true;
			t.fakeSessionManager._sessionFile = "/tmp/session.jsonl";
		},
	},
	{ cmd: "/move", failed: true, out: ["Usage: /move"] },
	{ cmd: "/move /no/such/path/xyz", failed: true, out: ["does not exist"] },
	{ cmd: "/export /tmp/out.html", out: ["Session exported to: /tmp/out.html"] },
	{
		cmd: "/export",
		failed: true,
		out: ["Failed to export session: disk full"],
		setup: t =>
			(t.session.exportToHtml = async () => {
				throw new Error("disk full");
			}),
	},
	{ cmd: "/todo", out: ["No todos. Use /todo append <task> to start one."] },
	{
		cmd: "/todo export agent://1",
		failed: true,
		out: ["Failed to write todos:", "internal scheme"],
		setup: t => (t.session._todoPhases = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }]),
	},
	{ cmd: "/todo import agent://1", failed: true, out: ["Failed to read todos:", "internal scheme"] },
	{ cmd: "/todo edit", failed: true, out: ["TUI editor"] },
	{ cmd: "/todo expand", failed: true, out: ["interactive HUD"] },
	{ cmd: "/todo foobar", failed: true, out: ["Unknown /todo subcommand"] },
	{ cmd: "/memory unknownverb", failed: true, out: ["Usage: /memory"] },
	// Memory off is not an "off backend".
	{ cmd: "/memory stats", out: ["Memory backend is off — there is nothing to show."] },
	{ cmd: "/memory diagnose", out: ["Memory backend is off — there is nothing to show."] },
	{
		cmd: "/memory stats",
		out: ["Memory stats is not available for the local backend."],
		setup: t => cfgMemoryBackend.set(t.runtime.settings, "local"),
	},
	{ cmd: "/compact", out: ["Compacted."] },
	{
		// Print mode maps the `failed` marker to a nonzero exit.
		cmd: "/compact",
		failed: true,
		out: ["Compaction failed: no available model"],
		setup: t =>
			(t.session.compact = async () => {
				throw new Error("no available model");
			}),
	},
	{ cmd: "/mcp help", out: ["list", "enable", "disable", "remove", "reload"] },
	{ cmd: "/mcp add", failed: true, out: ["Usage"] },
	{ cmd: "/mcp resources", out: [/No MCP servers configured|No resources/] },
	{ cmd: "/mcp frobnicate", failed: true, out: ["Unknown"] },
	{ cmd: "/mcp test bogus", failed: true, out: ["not found"] },
	{ cmd: "/ssh", out: ["list", "remove"] },
	{ cmd: "/ssh help", out: ["list", "remove"] },
	{ cmd: "/ssh add", failed: true, out: ["Usage"] },
	{ cmd: "/ssh frobnicate", failed: true, out: ["Unknown"] },
	{ cmd: "/marketplace help", out: ["Marketplace commands", "install"] },
	{ cmd: "/marketplace install", failed: true, out: ["TUI-only"] },
	{ cmd: "/marketplace uninstall", failed: true, out: ["TUI-only"] },
	{ cmd: "/loop 3 x", failed: true, out: ["Loop mode is not available in this mode."] },
	{ cmd: "/plan-review", failed: true, out: ["Plan review is not available in this mode."] },
];

describe("ACP builtin slash commands", () => {
	beforeAll(() => {
		initTheme();
	});

	it.each(outputCases)("$cmd prints $out", async ({ cmd, failed, out, absent = [], setup }) => {
		const t = createRuntime();
		setup?.(t);
		expect(await run(cmd, t.runtime)).toEqual(failed ? FAILED : CONSUMED);
		for (const text of out) expect(t.output[0]).toMatch(text);
		for (const text of absent) expect(t.output[0]).not.toContain(text);
	});

	it("leaves the name of a feature this host lacks to the user's own command, and no other name", async () => {
		const { output, runtime } = createRuntime();
		runtime.session.hasSlashCommand = () => true;
		expect(await run("/loop 3 x", runtime)).toBe(false);
		expect(output).toEqual([]);
		expect(await run("/mcp help", runtime)).toEqual(CONSUMED);
	});

	// Unknown, legacy, and TUI-only commands fall through to the model.
	it.each([
		"/not-a-real-command-xyz",
		"/reset-usage active",
		"/login",
		"/logout",
		"/resume",
		"/tree",
		"/branch",
		"/hotkeys",
		"/extensions",
		"/agents",
		"/copy",
		"/btw hi",
		"/new",
		"/delete",
		"/fork",
	])("%s is not consumed", async cmd => {
		const { output, runtime } = createRuntime();
		expect(await run(cmd, runtime)).toBe(false);
		expect(output).toEqual([]);
	});

	it("reloads without folding on /reload keep", async () => {
		const { output, runtime } = createRuntime();
		let reloads = 0;
		runtime.reloadPlugins = async () => {
			reloads++;
		};
		const kept: (boolean | undefined)[] = [];
		Object.assign(runtime.session, {
			agentKind: "main",
			headChangeHeld: true,
			reloadAll: async (reload: () => Promise<void>, keepCache?: boolean) => {
				await reload();
				kept.push(keepCache);
				return { head: "unchanged", errors: [] };
			},
		});
		expect(await run("/reload keep", runtime)).toEqual(CONSUMED);
		expect(reloads).toBe(1);
		expect(kept).toEqual([true]);
		expect(output).toEqual(["Reloaded. Changes are held for the warm prompt cache; `/reload` applies them now."]);
	});

	it("returns at once from a /reload during a reply and reports it when it ran", async () => {
		const { output, runtime } = createRuntime();
		const yielded = Promise.withResolvers<void>();
		const reported = Promise.withResolvers<void>();
		const emit = runtime.output;
		runtime.output = async (text, ...rest) => {
			await emit(text, ...rest);
			if (output.length === 2) reported.resolve();
		};
		Object.assign(runtime.session, {
			reloadWouldWait: true,
			reloadAll: async () => {
				await yielded.promise;
				return { head: "unchanged", errors: [{ path: "/ext/broken.ts", error: "no" }] };
			},
		});
		expect(await run("/reload", runtime)).toEqual(CONSUMED);
		expect(output).toEqual(["Reload queued; it runs once the agent yields."]);
		yielded.resolve();
		await reported.promise;
		expect(output[1]).toContain("/ext/broken.ts");
	});

	it("restarts extensions on /reload, folds them in and reports the cache break", async () => {
		const { output, runtime } = createRuntime();
		const reload = spyOn(runtime, "reloadPlugins");
		Object.assign(runtime.session, {
			reloadAll: async (reloadState: () => Promise<void>) => {
				await reloadState();
				return { head: "folded", errors: [] };
			},
		});
		expect(await run("/reload", runtime)).toEqual(CONSUMED);
		expect(reload.mock.calls).toEqual([[true]]);
		expect(output).toEqual(["Reloaded. The next request rewrites the cached prompt (one cache break)."]);
	});

	it("toggles extended context for the session without changing the saved setting", async () => {
		const { output, runtime } = createRuntime();
		const states: boolean[] = [];
		for (const cmd of ["/extended-context off", "/extended-context on", "/extended-context"]) {
			expect(await run(cmd, runtime)).toEqual(CONSUMED);
			states.push(cfgExtendedContext.get(runtime.settings));
		}
		await run("/extended-context status", runtime);
		expect(states).toEqual([false, true, false]);
		expect(runtime.settings.globalValue(cfgExtendedContext)).toBeUndefined();
		expect(output).toEqual([
			"Extended context disabled for this session.",
			"Extended context enabled for this session.",
			"Extended context disabled for this session.",
			"Extended context is off.",
		]);
	});

	it("forces a tool and returns remaining prompt text", async () => {
		const { output, runtime, session } = createRuntime();
		expect(await run("/force read inspect package.json", runtime)).toEqual({ prompt: "inspect package.json" });
		expect(session.forcedToolChoice).toBe("read");
		expect(output).toEqual(["Next turn forced to use read."]);
	});

	it("renders provider usage reports followed by the session's own spend", async () => {
		const { output, runtime, session } = createRuntime();
		runtime.session.fetchUsageReports = async () => [codexReport(Date.now())];
		session.getSessionStats = () => ({ aiu: { nano: 1_250_000_000, unknownCalls: 1 } });

		expect(await run("/usage", runtime)).toEqual(CONSUMED);
		expect(output[0]).toContain("OpenAI Codex");
		expect(output[0]).toContain("5 hours (prolite)");
		expect(output[0]).toContain("user@example.com: 0.24 unknown used (76.0% left)");
		expect(output[0]).toContain("resets in");
		expect(output[0]).toContain("█");
		// A lower bound when a call missed its billing frame.
		expect(output[0]).toContain("Session spend\nAI credits (reported): 1.2500+\nCalls without billing frame: 1");
	});

	it("suppresses redundant usage window suffixes while retaining legitimate ones", async () => {
		const { output, runtime } = createRuntime();
		runtime.session.fetchUsageReports = async () => [
			{
				provider: "anthropic",
				fetchedAt: Date.now(),
				limits: [
					{
						id: "anthropic:extra",
						label: "Claude Extra Usage",
						scope: { provider: "anthropic", windowId: "extra" },
						amount: { used: 123.45, unit: "usd" },
					},
					{
						id: "anthropic:daily",
						label: "Daily quota",
						scope: { provider: "anthropic", windowId: "24h" },
						window: { id: "24h", label: "24 hours" },
						amount: { used: 20, unit: "requests" },
					},
				],
				metadata: { email: "user@example.com" },
			},
		];
		await run("/usage", runtime);
		expect(output[0]).toContain("Claude Extra Usage");
		expect(output[0]).not.toContain("Claude Extra Usage — extra");
		expect(output[0]).toContain("123.45 usd used");
		expect(output[0]).toContain("Daily quota — 24 hours");
	});

	it("/usage show renders the same report as plain /usage", async () => {
		const now = 1_700_000_000_000;
		const nowSpy = spyOn(Date, "now").mockReturnValue(now);
		try {
			const [plain, show] = [createRuntime(), createRuntime()];
			plain.runtime.session.fetchUsageReports = show.runtime.session.fetchUsageReports = async () => [
				codexReport(now - 5_000),
			];
			expect(await run("/usage show", show.runtime)).toEqual(await run("/usage", plain.runtime));
			expect(show.output).toEqual(plain.output);
		} finally {
			nowSpy.mockRestore();
		}
	});

	it.each([
		{
			selector: "openai-codex/active",
			expected: { provider: "openai-codex", credentialId: 42, accountId: "account-1", email: "user@example.com" },
		},
		{
			// Claude pins provider, credential, organization, and grant even when emails collide.
			selector: "anthropic/9",
			expected: {
				provider: "anthropic",
				credentialId: 9,
				accountId: "claude-account",
				email: "user@example.com",
				orgId: "org-claude",
				creditId: "grant-next",
			},
		},
	])("/usage reset $selector redeems the matching saved reset", async ({ selector, expected }) => {
		const { runtime } = createRuntime();
		let redeemedTarget: ResetCreditTarget | undefined;
		runtime.session.listResetCredits = async () => [
			{
				provider: "openai-codex",
				credentialId: 42,
				accountId: "account-1",
				email: "user@example.com",
				availableCount: 1,
				credits: [],
				active: true,
			},
			{
				provider: "anthropic",
				credentialId: 9,
				accountId: "claude-account",
				email: "user@example.com",
				orgId: "org-claude",
				availableCount: 2,
				redeemableCount: 1,
				nextCreditId: "grant-next",
				credits: [
					{
						id: "grant-next",
						title: "Claude reset",
						program: "cedar_ember",
						remainingCount: 2,
						usable: true,
						requiresLimit: true,
						clears: ["anthropic:5h", "anthropic:7d"],
						blocking: [],
						usedFractions: {},
					},
				],
				active: false,
			},
		];
		runtime.session.redeemResetCredit = async target => {
			redeemedTarget = target;
			return { ok: true, code: "reset", email: target.email };
		};
		expect(await run(`/usage reset ${selector}`, runtime)).toEqual(CONSUMED);
		expect(redeemedTarget).toEqual(expected);
	});

	describe("/jobs", () => {
		it("nests a subagent's jobs under the task job that runs it, inside one fence", async () => {
			const { output, runtime } = createRuntime();
			const now = Date.now();
			runtime.session.getAsyncJobTree = () => ({
				rootId: "Main",
				agents: [{ id: "Worker", parentId: "Main" }],
				running: [
					job("j1", "npm install", { ownerId: "Main", startTime: now - 5000 }),
					job("Worker", "Worker", { type: "task", ownerId: "Main", agentId: "Worker", startTime: now - 4000 }),
					job("j3", "cargo build", { ownerId: "Worker", startTime: now - 3000 }),
				],
				recent: [
					job("j2", "build done", {
						status: "completed",
						ownerId: "Main",
						startTime: now - 60_000,
						endTime: now - 50_000,
					}),
				],
			});

			expect(await run("/jobs", runtime)).toEqual(CONSUMED);
			const lines = output[0].split("\n");
			expect(lines.slice(lines.indexOf("```text") + 1, lines.lastIndexOf("```"))).toEqual([
				expect.stringMatching(/^\[Worker\] task \(running\) — \S+$/),
				expect.stringMatching(/^└─ \[j3\] bash \(running\) — \S+$/),
				"     cargo build",
				expect.stringMatching(/^\[j1\] bash \(running\)/),
				"  npm install",
				expect.stringMatching(/^\[j2\] bash \(completed\)/),
				"  build done",
			]);
		});

		it("full shows the untruncated command, fenced past any backticks in it", async () => {
			const { output, runtime } = createRuntime();
			const command = `echo \`\`\` && pytest ${"tests/a ".repeat(40)}-q`;
			runtime.session.getAsyncJobTree = () => ({
				agents: [],
				running: [job("j1", "pytest tests/a...", { command })],
				recent: [job("j2", "build done", { type: "task", status: "completed" })],
			});

			for (const cmd of ["/jobs", "/jobs full", "/jobs bogus"]) await run(cmd, runtime);

			expect(output[0]).not.toContain(command);
			expect(output[1]).toContain(`  ${command}`);
			expect(output[1]).toContain("````text\n");
			expect(output[1]).toContain("build done");
			expect(output[2]).toContain("Usage: /jobs [full|kill <id>|kill all]");
		});

		it("full strips control sequences and fences the command", async () => {
			const { output, runtime } = createRuntime();
			const command = `printf ${"x".repeat(150)} \x1b[2J\`\`\`\n# heading TAIL`;
			runtime.session.getAsyncJobTree = () => ({
				running: [job("j1", "printf x...", { command })],
				recent: [],
				agents: [],
			});

			await run("/jobs full", runtime);

			expect(output[0]).not.toContain("\x1b");
			expect(output[0]).toMatch(
				/````text\n\[j1\] bash \(running\) — \S+\n {2}printf x{150} ```\n {2}# heading TAIL\n````$/,
			);
		});

		it("kill collapses tabs/newlines and bounds the echoed id", async () => {
			const { output, runtime } = createRuntime();
			runtime.session.getAsyncJobSnapshot = emptySnapshot;

			await run(`/jobs kill "a\tb\nc${"x".repeat(200)}"`, runtime);

			expect(output[0]).not.toMatch(/[\t\n]/);
			expect(output[0]).toContain("a b c");
			expect(output[0]).not.toContain("x".repeat(70));
		});

		it("kill <id> cancels the running job and reports it", async () => {
			const { output, runtime } = createRuntime();
			const cancelled: string[] = [];
			runtime.session.getAsyncJobSnapshot = () => ({ ...emptySnapshot(), running: [job("j1", "npm install")] });
			runtime.session.cancelAsyncJob = id => {
				cancelled.push(id);
				return true;
			};

			expect(await run("/jobs kill j1", runtime)).toEqual(CONSUMED);
			expect(cancelled).toEqual(["j1"]);
			expect(output[0]).toContain("Cancelled background job j1");
		});
	});

	describe("/dump", () => {
		it("appends the LLM request JSON path when the sidecar succeeds, and omits it when it throws", async () => {
			const ok = createRuntime();
			ok.session.formatSessionAsText = () => "Session content here";
			ok.runtime.session.dumpLlmRequestToTmpDir = async () => "/tmp/omp-llm-request-test.json";
			const broken = createRuntime();
			broken.session.formatSessionAsText = () => "Session content here";
			broken.runtime.session.dumpLlmRequestToTmpDir = async () => {
				throw new Error("convert failed");
			};

			expect(await run("/dump", ok.runtime)).toEqual(CONSUMED);
			expect(await run("/dump", broken.runtime)).toEqual(CONSUMED);

			expect(ok.output[0]).toContain("Session content here");
			expect(ok.output[0]).toContain("LLM request JSON: /tmp/omp-llm-request-test.json");
			expect(ok.output[0]).toContain("persists on disk");
			expect(broken.output[0]).toBe("Session content here");
		});

		it("all reports the archive and reaches subagents only via the all argument", async () => {
			const { output, runtime, session } = createRuntime();
			session.formatSessionAsText = () => "Session content here";
			runtime.session.dumpSessionArchiveToTmpDir = async () => ({
				path: "/tmp/omp-dump-test.zip",
				files: ["session.md", "llm-request.json", "subagents/Scout.md"],
				subagentCount: 1,
				subagentError: "EACCES: permission denied",
			});

			for (const cmd of ["/dump all", "/dump", "/dump everything"]) await run(cmd, runtime);

			expect(output[0]).toContain("Session dump archive: /tmp/omp-dump-test.zip");
			expect(output[0]).toContain("  subagents/Scout.md");
			expect(output[0]).toContain("Subagent transcripts unavailable: EACCES: permission denied");
			expect(output[1]).toBe("Session content here");
			expect(output[2]).toContain("Usage: /dump [all|anon]");
		});
	});

	describe("/model and /switch", () => {
		const opus = { provider: "anthropic", api: "anthropic-messages", id: "claude-opus-4-5", contextWindow: 200_000 };
		const haiku = {
			provider: "anthropic",
			api: "anthropic-messages",
			id: "claude-haiku-4-5",
			contextWindow: 200_000,
		};

		function withModels() {
			const t = createRuntime();
			t.session.getAvailableModels = () => [opus, haiku];
			const counts = { title: 0, config: 0 };
			t.runtime.notifyTitleChanged = () => void counts.title++;
			t.runtime.notifyConfigChanged = () => void counts.config++;
			const setModel = spyOn(t.session, "setModel").mockResolvedValue(undefined);
			const setModelTemporary = spyOn(t.session, "setModelTemporary").mockResolvedValue(undefined);
			const setModelSpeed = spyOn(t.session, "setModelSpeed").mockReturnValue(true);
			return { ...t, counts, setModel, setModelTemporary, setModelSpeed };
		}

		it("/model and /switch set a :speed after switching, refusing one the model cannot run", async () => {
			const { output, runtime, setModel, setModelTemporary, setModelSpeed } = withModels();
			expect(await run("/model opus:fast", runtime)).toEqual(CONSUMED);
			expect(setModel).toHaveBeenCalledWith(opus);
			expect(await run("/switch haiku:low:std", runtime)).toEqual(CONSUMED);
			expect(setModelTemporary).toHaveBeenCalledWith(haiku, "low");
			expect(setModelSpeed.mock.calls).toEqual([["fast"], ["std"]]);
			expect(await run("/switch opus:ultrafast", runtime)).toEqual(FAILED);
			expect(output.at(-1)).toContain('cannot run at the "ultrafast" speed');
			expect(setModelTemporary).toHaveBeenCalledTimes(1);
		});

		it("/model <id> applies a known model and emits title + config change notifications", async () => {
			const { output, runtime, counts, setModel } = withModels();
			expect(await run("/model claude-haiku-4-5", runtime)).toEqual(CONSUMED);
			expect(setModel).toHaveBeenCalledWith(haiku);
			expect(output[0]).toContain("Model set to anthropic/claude-haiku-4-5");
			expect(counts).toEqual({ title: 1, config: 1 });
		});

		it("/model <unknown> fails without notifying", async () => {
			const { output, runtime, counts, setModel } = withModels();
			expect(await run("/model gpt-fake-9000", runtime)).toEqual(FAILED);
			expect(output[0]).toContain("Unknown model");
			expect(setModel).not.toHaveBeenCalled();
			expect(counts.config).toBe(0);
		});

		// /switch resolves like `omp bench`: fuzzy ids, @role aliases, :level suffixes.
		it("/switch fuzzy-resolves a session-only model with the thinking suffix", async () => {
			const { output, runtime, setModel, setModelTemporary } = withModels();
			expect(await run("/switch opus:low", runtime)).toEqual(CONSUMED);
			expect(setModelTemporary).toHaveBeenCalledWith(opus, "low");
			expect(setModel).not.toHaveBeenCalled();
			expect(output[0]).toContain("Session-only model: anthropic/claude-opus-4-5");
		});

		it("/switch @smol resolves the configured role alias", async () => {
			const { runtime, setModelTemporary } = withModels();
			runtime.settings.setModelRole("smol", "anthropic/claude-haiku-4-5");
			await run("/switch @smol", runtime);
			expect(setModelTemporary).toHaveBeenCalledWith(haiku, undefined);
		});

		it("/switch <unknown> reports the selector and leaves the model alone", async () => {
			const { output, runtime, setModelTemporary } = withModels();
			await run("/switch gpt-fake-9000", runtime);
			expect(setModelTemporary).not.toHaveBeenCalled();
			expect(output[0]).toContain("Unknown model: gpt-fake-9000");
		});
	});
});

describe("session lifecycle commands", () => {
	it("/session delete moves the live session and keeps the next turn resumable", async () => {
		using tempDir = TempDir.createSync("pi-acp-session-delete-");
		const manager = SessionManager.create(tempDir.path(), tempDir.path());
		try {
			manager.appendMessage({ role: "user", content: "first turn", timestamp: 1 });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			const deletedFile = manager.getSessionFile();
			const deletedId = manager.getSessionId();
			if (!deletedFile) throw new Error("Expected a persisted session");

			const { output, session, runtime } = createRuntime();
			runtime.sessionManager = manager;
			session.newSession = async options => {
				await manager.newSession(options);
				session.sessionId = manager.getSessionId();
				session.sessionFile = manager.getSessionFile();
				return true;
			};
			expect(await run("/session delete", runtime)).toEqual(CONSUMED);
			expect(await Bun.file(deletedFile).exists()).toBe(false);
			expect(manager.getSessionId()).not.toBe(deletedId);
			expect(output[0]).toContain(manager.getSessionId());
			const nextFile = manager.getSessionFile();
			if (!nextFile) throw new Error("Expected a new session path");
			expect(output[0]).toContain(nextFile);
			// The successor stays lazy: deleting must not leave an empty listed session behind.
			expect(await Bun.file(nextFile).exists()).toBe(false);
			expect(await SessionManager.list(tempDir.path(), tempDir.path())).toEqual([]);

			manager.appendMessage({ role: "user", content: "second turn", timestamp: 2 });
			manager.appendMessage(makeAssistantMessage());
			await manager.flush();
			const resumed = await SessionManager.open(nextFile);
			try {
				const messages = resumed.buildSessionContext().messages;
				expect(messages.map(message => message.role)).toEqual(["user", "assistant"]);
				expect(messages[0]).toMatchObject({ content: "second turn" });
			} finally {
				await resumed.close();
			}
		} finally {
			await manager.close();
		}
	});

	it.each([
		{ accepted: true, out: "Session renamed to Project Apex." },
		{ accepted: false, out: "takes precedence" },
	])("/rename notifies the title change only when the name is accepted ($accepted)", async ({ accepted, out }) => {
		const { output, fakeSessionManager, runtime } = createRuntime();
		let notified = false;
		runtime.notifyTitleChanged = () => {
			notified = true;
		};
		if (!accepted) fakeSessionManager.setSessionName = async () => false;
		expect(await run("/rename Project Apex", runtime)).toEqual(CONSUMED);
		expect(output[0]).toContain(out);
		expect(notified).toBe(accepted);
		if (accepted) expect(fakeSessionManager._sessionName).toBe("Project Apex");
	});
});

describe("/todo", () => {
	it("append stores phases and records a custom entry", async () => {
		const { session, fakeSessionManager, runtime } = createRuntime();
		expect(await run('/todo append "Build" "Wire setup"', runtime)).toEqual(CONSUMED);
		expect(session._todoPhases).toEqual([
			{ name: "Build", tasks: [expect.objectContaining({ content: "Wire setup" })] },
		]);
		expect(fakeSessionManager._customEntries.map(entry => entry.customType)).toEqual(["user_todo_edit"]);
	});
	it.each([
		{ verb: "done", status: "completed" },
		{ verb: "drop", status: "abandoned" },
	])("bare /todo $verb marks every task $status", async ({ verb, status }) => {
		const { output, session, runtime } = createRuntime();
		session._todoPhases = [
			{ name: "Release", tasks: [{ content: "Ship it", status: "pending" }] },
			{ name: "Docs", tasks: [{ content: "Write the notes", status: "in_progress" }] },
		];
		expect(await run(`/todo ${verb}`, runtime)).toEqual(CONSUMED);
		expect(output[0]).toBe(`Marked all tasks ${status}.`);
		expect(session._todoPhases).toEqual([
			{ name: "Release", tasks: [{ content: "Ship it", status }] },
			{ name: "Docs", tasks: [{ content: "Write the notes", status }] },
		]);
	});

	it.each([
		["the default file under the session cwd", (dir: string) => ({ arg: "", target: path.join(dir, "TODO.md") })],
		[
			"a quoted path with spaces",
			(dir: string) => ({ arg: ` "${path.join(dir, "a b.md")}"`, target: path.join(dir, "a b.md") }),
		],
	])("export and import round-trip through %s", async (_name, resolve) => {
		using tmp = TempDir.createSync("pi-todo-io-");
		const { arg, target } = resolve(tmp.path());
		const exporter = createRuntime();
		exporter.fakeSessionManager._cwd = tmp.path();
		exporter.session._todoPhases = [{ name: "Work", tasks: [{ content: "Ship it", status: "pending" }] }];
		expect(await run(`/todo export${arg}`, exporter.runtime)).toEqual(CONSUMED);
		expect(exporter.output[0]).toBe(`Wrote todos to ${target}`);
		expect(await Bun.file(target).text()).toBe("# Work\n- [ ] Ship it\n");

		const importer = createRuntime();
		importer.fakeSessionManager._cwd = tmp.path();
		expect(await run(`/todo import${arg}`, importer.runtime)).toEqual(CONSUMED);
		expect(importer.output[0]).toBe(`Imported 1 phase(s), 1 task(s) from ${target}.`);
		expect(importer.session._todoPhases).toEqual([
			{ name: "Work", tasks: [{ content: "Ship it", status: "in_progress" }] },
		]);
	});

	it("import reports parse errors without committing", async () => {
		using tmp = TempDir.createSync("pi-todo-import-invalid-");
		await Bun.write(tmp.join("TODO.md"), "# Imported\nnot a todo\n");
		const { output, session, fakeSessionManager, runtime } = createRuntime();
		fakeSessionManager._cwd = tmp.path();

		expect(await run("/todo import", runtime)).toEqual(FAILED);
		expect(output[0]).toContain(`Could not parse ${tmp.join("TODO.md")}:`);
		expect(session._todoPhases).toEqual([]);
	});

	it("start finds a pending task by substring, preferring active tasks over completed ones", async () => {
		const { output, session, runtime } = createRuntime();
		session._todoPhases = [
			{
				name: "Phase 1",
				tasks: [
					{ content: "Wire session store", status: "completed" },
					{ content: "Wire auth middleware", status: "pending" },
				],
			},
		];
		expect(await run('/todo start "wire"', runtime)).toEqual(CONSUMED);
		expect(output[0]).toContain("Wire auth middleware");
		expect(session._todoPhases[0]?.tasks[1]?.status).toBe("in_progress");
	});
});

describe("/move", () => {
	// The fake has no switchSession: switching to an empty target session instead of moving would throw.
	it("relocates the current session after flushing settings, instead of switching to an empty target session", async () => {
		using target = TempDir.createSync("omp-move-target-");
		const targetDir = target.path();
		const originalProjectDir = process.cwd();
		const { output, runtime, fakeSessionManager, session } = createRuntime();
		const flush = spyOn(runtime.settings, "flush").mockResolvedValue(undefined);
		const reloadForCwd = spyOn(runtime.settings, "reloadForCwd");
		let configNotified = 0;
		runtime.notifyConfigChanged = () => void configNotified++;
		try {
			expect(await run(`/move ${targetDir}`, runtime)).toEqual(CONSUMED);
			expect(flush).toHaveBeenCalled();
			expect(fakeSessionManager.getCwd()).toBe(targetDir);
			expect(reloadForCwd).toHaveBeenCalledWith(targetDir);
			expect(configNotified).toBe(1);
			expect(output[0]).toContain(`Moved to ${targetDir}.`);
			// Nothing happened in the session yet: the model needs no notice.
			expect(session._sentMessages).toEqual([]);
			// Bash tools and discovery must run in the new project.
			expect(getProjectDir()).toBe(path.resolve(targetDir));
		} finally {
			setProjectDir(originalProjectDir);
		}
	});

	it("interrupts a running turn instead of refusing, and records the move for the model", async () => {
		using target = TempDir.createSync("omp-acp-move-streaming-");
		const targetDir = target.path();
		const originalProjectDir = process.cwd();
		const { runtime, fakeSessionManager, session, output } = createRuntime();
		const order: string[] = [];
		const abort = spyOn(session, "abort").mockImplementation(async () => {
			order.push("abort");
		});
		spyOn(session, "withQueueDrainPaused").mockImplementation(async teardown => {
			order.push("pause");
			await teardown();
			order.push("resume");
		});
		session.isStreaming = true;
		try {
			expect(await run(`/move ${targetDir}`, runtime)).toEqual(CONSUMED);
			// The turn stops inside the paused drain, before the relocation, so nothing
			// restarts in the directory being left.
			expect(order).toEqual(["pause", "abort", "resume"]);
			expect(abort).toHaveBeenCalledTimes(1);
			expect(fakeSessionManager.getCwd()).toBe(targetDir);
			expect(session._sentMessages).toEqual([
				expect.objectContaining({
					customType: "session-move",
					display: true,
					details: { fromCwd: "/tmp/project", cwd: targetDir },
				}),
			]);
			expect(session._sentMessages[0]?.content).toContain(targetDir);
			expect(output[0]).toContain(`Moved to ${targetDir}.`);
		} finally {
			setProjectDir(originalProjectDir);
		}
	});

	it("aborts when pending settings flush fails", async () => {
		using target = TempDir.createSync("omp-acp-move-");
		const { output, fakeSessionManager, runtime } = createRuntime();
		spyOn(runtime.settings, "flush").mockRejectedValue(new Error("disk full"));

		expect(await run(`/move ${target.path()}`, runtime)).toEqual(FAILED);
		expect(output[0]).toContain("disk full");
		expect(fakeSessionManager._movedTo).toBeUndefined();
	});

	it("disposes the session when headless workspace rollback cannot recover", async () => {
		using target = TempDir.createSync("omp-acp-move-fatal-");
		const originalProjectDir = getProjectDir();
		const { output, runtime, session } = createRuntime();
		const dispose = spyOn(session, "dispose");
		spyOn(runtime.settings, "reloadForCwd").mockRejectedValue(new Error("workspace reload failed"));
		try {
			expect(await run(`/move ${target.path()}`, runtime)).toEqual(CONSUMED);
			expect(dispose).toHaveBeenCalledTimes(1);
			expect(output.some(text => text.includes("failed to re-align workspace"))).toBe(true);
		} finally {
			setProjectDir(originalProjectDir);
		}
	});
});

describe("/wt", () => {
	/** Runs `fn` against a fresh git repo whose worktrees land under `<root>/wt`, isolated from host hooks. */
	async function withRepo(
		fn: (repo: { root: string; repoDir: string; git: (...args: string[]) => Promise<string> }) => Promise<void>,
	) {
		await using tmp = await TempDir.create("omp-wt-");
		const root = tmp.path();
		const repoDir = path.join(root, "repo");
		const originalProjectDir = process.cwd();
		const originalWorktreeDir = process.env.OMP_WORKTREE_DIR;
		process.env.OMP_WORKTREE_DIR = path.join(root, "wt");
		const git = async (...args: string[]) => {
			const proc = Bun.spawn(["git", ...args], { cwd: repoDir, stdout: "pipe", stderr: "pipe" });
			const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
			expect(code).toBe(0);
			return stdout.trim();
		};
		try {
			await fs.mkdir(repoDir, { recursive: true });
			await git("init", "-q", "-b", "main");
			await git("config", "user.email", "t@example.com");
			await git("config", "user.name", "t");
			// The reset source is compared byte-for-byte; Git for Windows' `core.autocrlf=true` would restore CRLF.
			await git("config", "core.autocrlf", "false");
			// `/wt` runs post-checkout: the repo gets its own hooks directory.
			await git("config", "core.hooksPath", path.join(root, "hooks"));
			await fn({ root, repoDir, git });
		} finally {
			setProjectDir(originalProjectDir);
			if (originalWorktreeDir === undefined) delete process.env.OMP_WORKTREE_DIR;
			else process.env.OMP_WORKTREE_DIR = originalWorktreeDir;
		}
	}

	function wtRuntime(repoDir: string, cleanSource = false) {
		const t = createRuntime();
		cfgOvnfsPath.override(t.runtime.settings, "/nonexistent/ovnfs");
		if (cleanSource) cfgWorktreeCleanSource.override(t.runtime.settings, true);
		t.fakeSessionManager._cwd = repoDir;
		return t;
	}

	it("refuses outside a git checkout", async () => {
		using plain = TempDir.createSync("omp-wt-plain-");
		const { output, runtime, fakeSessionManager } = wtRuntime(plain.path());
		expect(await run("/wt feature", runtime)).toEqual(FAILED);
		expect(output[0]).toContain("Not inside a git repository");
		expect(fakeSessionManager._movedTo).toBeUndefined();
	});

	it.each([false, true])(
		"creates a worktree carrying uncommitted changes and relocates the session into it (cleanSource=%p)",
		cleanSource =>
			withRepo(async ({ root, repoDir, git }) => {
				await Bun.write(path.join(repoDir, "tracked.txt"), "committed\n");
				await Bun.write(path.join(repoDir, ".gitignore"), "build/\n");
				await git("add", "-A");
				await git("commit", "-qm", "init");
				await Bun.write(path.join(repoDir, "tracked.txt"), "edited\n");
				await Bun.write(path.join(repoDir, "untracked.txt"), "new\n");
				await Bun.write(path.join(repoDir, "build/out.txt"), "ignored\n");
				const { output, runtime, fakeSessionManager } = wtRuntime(repoDir, cleanSource);

				expect(await run("/wt feature/x", runtime)).toEqual(CONSUMED);

				const movedTo = fakeSessionManager._movedTo!;
				expect(movedTo.startsWith(await fs.realpath(path.join(root, "wt")))).toBe(true);
				expect(output[0]).toContain(`Moved to worktree ${movedTo} on branch feature/x`);
				expect(await Bun.file(path.join(movedTo, "tracked.txt")).text()).toBe("edited\n");
				expect(await Bun.file(path.join(movedTo, "untracked.txt")).text()).toBe("new\n");
				expect(await git("worktree", "list", "--porcelain")).toContain("branch refs/heads/feature/x");
				expect(await git("symbolic-ref", "HEAD")).toBe("refs/heads/main");
				// Ignored files always survive in the source checkout.
				expect(await Bun.file(path.join(repoDir, "build/out.txt")).text()).toBe("ignored\n");
				if (cleanSource) {
					expect(output[0]).toContain("uncommitted changes moved, source checkout cleaned");
					expect(await Bun.file(path.join(repoDir, "tracked.txt")).text()).toBe("committed\n");
					expect(await Bun.file(path.join(repoDir, "untracked.txt")).exists()).toBe(false);
					expect(await git("status", "--porcelain")).toBe("");
				} else {
					expect(await Bun.file(path.join(repoDir, "tracked.txt")).text()).toBe("edited\n");
				}
			}),
	);

	it.skipIf(process.platform === "win32").each([
		["and reports its failure", false],
		["and drops its warning once the prompt was cancelled", true],
	])("reports the move, then runs the post-checkout hook after the source cleanup %s", (_what, cancelled) =>
		withRepo(async ({ root, repoDir, git }) => {
			const prompt = new AbortController();
			const hook = path.join(root, "hooks", "post-checkout");
			await git("commit", "-q", "--allow-empty", "-m", "init");
			await Bun.write(hook, `#!/bin/sh\nls "${repoDir}" > .source-at-hook\necho not today >&2\nexit 3\n`);
			await fs.chmod(hook, 0o755);
			await Bun.write(path.join(repoDir, "untracked.txt"), "new\n");
			const { output, runtime, fakeSessionManager } = wtRuntime(repoDir, true);

			// The summary comes before the hook starts: a cancel then is a cancel while the hook runs.
			const result = await run("/wt feature/hook", {
				...runtime,
				signal: prompt.signal,
				output: text => {
					runtime.output(text);
					if (cancelled) prompt.abort();
				},
			});

			expect(result).toEqual(CONSUMED);
			const movedTo = fakeSessionManager._movedTo!;
			expect(output).toEqual([
				expect.stringContaining(`Moved to worktree ${movedTo} on branch feature/hook`),
				...(cancelled ? [] : ["Warning: Worktree created, but post-checkout hook exited with 3: not today"]),
			]);
			// The hook ran in the worktree, and the carried-over file had already left the source.
			expect(await Bun.file(path.join(movedTo, ".source-at-hook")).text()).toBe("");
			expect(await Bun.file(path.join(movedTo, "untracked.txt")).text()).toBe("new\n");
		}),
	);

	it("aborts before creating a branch or worktree and leaves the source untouched when settings flush fails", () =>
		withRepo(async ({ root, repoDir, git }) => {
			await Bun.write(path.join(repoDir, "tracked.txt"), "committed\n");
			await git("add", "-A");
			await git("commit", "-qm", "init");
			await Bun.write(path.join(repoDir, "tracked.txt"), "dirty\n");
			const { output, runtime, fakeSessionManager } = wtRuntime(repoDir);
			spyOn(runtime.settings, "flush").mockRejectedValue(new Error("disk full"));

			expect(await run("/wt feature/flush-fail", runtime)).toEqual(FAILED);
			expect(output[0]).toContain("Failed to save pending settings: disk full");
			expect(fakeSessionManager._movedTo).toBeUndefined();
			expect(await Bun.file(path.join(repoDir, "tracked.txt")).text()).toBe("dirty\n");
			expect(await git("branch", "--list", "feature/flush-fail")).toBe("");
			expect(await git("worktree", "list", "--porcelain")).not.toContain("feature/flush-fail");
			expect(await fs.readdir(path.join(root, "wt")).catch(() => [])).toEqual([]);
		}));

	it("interrupts a running turn instead of refusing, and records the move for the model", () =>
		withRepo(async ({ repoDir, git }) => {
			await git("commit", "-q", "--allow-empty", "-m", "init");
			const { runtime, fakeSessionManager, session } = wtRuntime(repoDir);
			const order: string[] = [];
			spyOn(session, "withQueueDrainPaused").mockImplementation(async teardown => {
				order.push("pause");
				await teardown();
				order.push("resume");
			});
			spyOn(session, "abort").mockImplementation(async () => {
				order.push("abort");
			});
			session.isStreaming = true;

			expect(await run("/wt feature/streaming", runtime)).toEqual(CONSUMED);

			expect(order).toEqual(["pause", "abort", "resume"]);
			const movedTo = fakeSessionManager._movedTo!;
			expect(session._sentMessages).toEqual([
				expect.objectContaining({
					customType: "session-move",
					display: true,
					details: { fromCwd: repoDir, cwd: movedTo },
				}),
			]);
		}));
});

describe("settings, MCP, SSH, plugins, and context commands", () => {
	it("/browser visible sets headless=false idempotently; bare /browser toggles back to headless", async () => {
		const { output, runtime } = createRuntime();
		cfgBrowserEnabled.set(runtime.settings, true);
		cfgBrowserHeadless.set(runtime.settings, true);
		for (let i = 0; i < 2; i++) {
			expect(await run("/browser visible", runtime)).toEqual(CONSUMED);
			expect(cfgBrowserHeadless.get(runtime.settings)).toBe(false);
		}
		expect(await run("/browser", runtime)).toEqual(CONSUMED);
		expect(output.at(-1)).toContain("headless");
		expect(cfgBrowserHeadless.get(runtime.settings)).toBe(true);
	});

	it("/mcp reload refreshes commands", async () => {
		const { output, runtime } = createRuntime();
		let refreshed = false;
		runtime.refreshCommands = () => {
			refreshed = true;
		};
		expect(await run("/mcp reload", runtime)).toEqual(CONSUMED);
		expect(refreshed).toBe(true);
		expect(output[0]).toContain("reload");
	});

	it("/mcp add parses --url, --token, and --scope into the written server config", async () => {
		const spy = spyOn(mcpConfigWriter, "addMCPServer").mockResolvedValue(undefined);
		try {
			const { output, runtime } = createRuntime();
			expect(await run("/mcp add foo --url https://example.com --token X --scope project", runtime)).toEqual(
				CONSUMED,
			);
			expect(output[0]).toContain('Added MCP server "foo" (project).');
			expect(spy).toHaveBeenCalledTimes(1);
			const [configPath, serverName, serverConfig] = spy.mock.calls[0]!;
			expect(configPath).toContain("project");
			expect(serverName).toBe("foo");
			expect(serverConfig).toMatchObject({
				type: "http",
				url: "https://example.com",
				headers: { Authorization: "Bearer X" },
			});
		} finally {
			spy.mockRestore();
		}
	});

	it("/ssh add writes the parsed host config", async () => {
		const spy = spyOn(sshConfigWriter, "addSSHHost").mockResolvedValue(undefined);
		try {
			const { output, runtime } = createRuntime();
			expect(await run("/ssh add foo --host x --user y --scope user", runtime)).toEqual(CONSUMED);
			expect(output[0]).toContain('Added SSH host "foo" (user).');
			expect(spy).toHaveBeenCalledTimes(1);
			const [, name, hostConfig] = spy.mock.calls[0]!;
			expect(name).toBe("foo");
			expect(hostConfig).toMatchObject({ host: "x", username: "y" });
		} finally {
			spy.mockRestore();
		}
	});

	it("/plugin (singular alias) list and /marketplace discover render plugin lists", async () => {
		const spies = [
			spyOn(PluginManager.prototype, "list").mockResolvedValue([
				{ name: "@czottmann/pi-automode", version: "1.16.0" } as never,
			]),
			spyOn(MarketplaceManager.prototype, "listInstalledPlugins").mockResolvedValue([]),
			spyOn(MarketplaceManager.prototype, "listAvailablePlugins").mockResolvedValue([
				{ name: "hello", version: "1.0.0", description: "A greeting plugin" } as never,
				{ name: "world", version: "2.0.0", description: undefined } as never,
			]),
		];
		try {
			const { output, runtime } = createRuntime();
			expect(await run("/plugin list", runtime)).toEqual(CONSUMED);
			expect(await run("/marketplace discover", runtime)).toEqual(CONSUMED);
			expect(output[0]).toContain("@czottmann/pi-automode@1.16.0");
			expect(output[1]).toContain("  - ");
			expect(output[1]).toContain("hello@1.0.0");
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
	});

	it("/context lists a multi-line token breakdown for a session with messages", async () => {
		const { output, session, runtime } = createRuntime();
		Object.assign(session, {
			model: { provider: "anthropic", id: "claude-test", contextWindow: 200_000 },
			skills: [],
			agent: { state: { tools: [] }, tokenizer: new Tokenizer() },
			systemPrompt: ["You are a helpful assistant."],
			messages: [
				{ role: "user", content: "Hello, how are you?" },
				{ role: "assistant", content: [{ type: "text", text: "I am doing well." }] },
			],
		});
		expect(await run("/context", runtime)).toEqual(CONSUMED);
		expect(output[0]).toContain("tokens");
		expect(output[0].split("\n").length).toBeGreaterThan(1);
	});

	it("/context all: adds per-tool and per-skill token estimates", async () => {
		const { output, session, runtime } = createRuntime();
		const skillLine = "- review: Review the current change.";
		const systemPrompt = [`You are a helpful assistant.\n${skillLine}`];
		Object.assign(session, {
			model: { provider: "anthropic", id: "claude-test", contextWindow: 200_000 },
			agent: {
				state: {
					tools: [
						{ name: "read", description: "Read a file.", parameters: { type: "object" } },
						{ name: "edit", description: "Edit a file.", parameters: { type: "object" } },
					],
				},
				tokenizer: new Tokenizer(),
			},
			systemPrompt,
			systemPromptSources: {
				blocks: systemPrompt,
				sources: [
					{ id: "skill-0", kind: "skills", label: "review", block: 0, start: 29, end: 29 + skillLine.length },
				],
			},
		});

		expect(await run("/context all", runtime)).toEqual(CONSUMED);
		const text = output[0] ?? "";
		expect(text).toContain("\nSystem tools\n");
		expect(text).toMatch(/[├└] read: \d+ tokens/);
		expect(text).toMatch(/[├└] edit: \d+ tokens/);
		expect(text).toContain("\nSkills\n└ review:");

		const aggregateTools = text.match(/System tools\s+.*?(\d+) tokens/)?.[1];
		const toolSection = text.split("\nSystem tools\n")[1]?.split("\n\nSkills\n")[0] ?? "";
		const detailTools = Array.from(toolSection.matchAll(/: (\d+) tokens/g), match => Number(match[1])).reduce(
			(total, tokens) => total + tokens,
			0,
		);
		expect(detailTools).toBe(Number(aggregateTools));
	});

	it("/context rejects unsupported arguments as a failed consumed command", async () => {
		const { output, runtime } = createRuntime();

		expect(await run("/context verbose", runtime)).toEqual(FAILED);
		expect(output).toEqual(["Usage: /context [all]"]);
	});
});

describe("/plan in text-mode hosts", () => {
	/** A host runtime whose plan mode records every switch the command asks for. */
	function planRuntime(
		options: {
			goal?: boolean;
			restrict?: boolean;
			planYolo?: boolean;
			disabled?: boolean;
			noPlanMode?: boolean;
			planning?: boolean;
		} = {},
	) {
		const { runtime: base, session, output } = createRuntime();
		if (options.disabled) cfgPlanEnabled.set(base.settings, false);
		const switches: boolean[] = [];
		let planning = options.planning === true;
		Object.assign(session, {
			restrictToolNames: options.restrict === true,
			planYoloConfigured: options.planYolo === true,
			getGoalModeState: () => (options.goal ? { enabled: true } : undefined),
			getPlanModeState: () => (planning ? { enabled: true, planFilePath: "local://PLAN.md" } : undefined),
		});
		const runtime: SlashCommandRuntime = {
			...base,
			setPlanMode: options.noPlanMode
				? undefined
				: async enabled => {
						switches.push(enabled);
						planning = enabled;
					},
		};
		return { runtime, output, switches };
	}

	it("switches once for repeated on and off requests", async () => {
		const { runtime, switches } = planRuntime();
		for (const command of ["/plan on", "/plan on", "/plan off", "/plan off"]) {
			expect(await run(command, runtime)).toEqual(CONSUMED);
		}
		expect(switches).toEqual([true, false]);
	});

	it("toggles on a bare /plan and plans a task given as arguments", async () => {
		const { runtime, switches } = planRuntime();
		expect(await run("/plan", runtime)).toEqual(CONSUMED);
		expect(await run("/plan", runtime)).toEqual(CONSUMED);
		expect(await run("/plan add login", runtime)).toEqual({ prompt: "add login" });
		expect(switches).toEqual([true, false, true]);
	});

	it.each([
		["plan.enabled is off", { disabled: true }, "plan.enabled"],
		["a goal is active", { goal: true }, "goal"],
		["tools are restricted", { restrict: true }, "--no-tools"],
		["the session runs --plan-yolo", { planYolo: true }, "--plan-yolo"],
	])("refuses to enter when %s", async (_case, options, reason) => {
		const { runtime, output, switches } = planRuntime(options);
		expect(await run("/plan on", runtime)).toEqual(FAILED);
		expect(output[0]).toContain(reason);
		expect(switches).toEqual([]);
	});

	it("leaves --plan-yolo's plan mode to its own approval", async () => {
		const { runtime, output, switches } = planRuntime({ planYolo: true, planning: true });
		expect(await run("/plan off", runtime)).toEqual(FAILED);
		expect(output[0]).toContain("--plan-yolo");
		expect(switches).toEqual([]);
	});

	it("reports plan mode as unavailable where the host has none", async () => {
		const { runtime, output } = planRuntime({ noPlanMode: true });
		expect(await run("/plan on", runtime)).toEqual(FAILED);
		expect(output[0]).toContain("not available");
	});
});

describe("/goal in text-mode hosts", () => {
	it.each(["/goal ship it", "/guided-goal ship it"])(
		"reports %s as unavailable where the host has no goal controller",
		async text => {
			const { runtime, output } = createRuntime();
			expect(await run(text, runtime)).toEqual(FAILED);
			expect(output[0]).toContain("not available");
		},
	);
});

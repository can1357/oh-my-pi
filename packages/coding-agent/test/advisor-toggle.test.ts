import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setSystemTime, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { scheduler } from "node:timers/promises";
import { Agent, type AgentMessage, type StreamFn } from "@oh-my-pi/pi-agent-core";
import * as compactionModule from "@oh-my-pi/pi-agent-core/compaction";
import { type AssistantMessage, AuthStorage, type FetchImpl, type Model, streamSimple } from "@oh-my-pi/pi-ai";
import { resolveApiKeyOnce } from "@oh-my-pi/pi-ai/auth-retry";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgAdvisorEnabled, cfgAdvisorMaxNotesPerUpdate } from "@oh-my-pi/pi-coding-agent/advisor/settings";
import { loadAdvisorTranscriptCosts } from "@oh-my-pi/pi-coding-agent/advisor/transcript-recorder";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AgentSessionConfig } from "@oh-my-pi/pi-coding-agent/session/agent-session-types";
import { AgentStorage } from "@oh-my-pi/pi-coding-agent/session/agent-storage";
import { cfgCompactionKeepRecentTokens } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { executeAcpBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/acp-builtins";
import { __resetDirsFromEnvForTests, getProjectAgentDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import * as advisorModule from "../src/advisor";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockFetch } from "./helpers/fetch-mock";

const ENV_KEYS = ["PI_CODING_AGENT_DIR", "PI_PROFILE", "OMP_PROFILE"] as const;
const originalEnv = ENV_KEYS.map(key => process.env[key]);

function restoreEnv(): void {
	ENV_KEYS.forEach((key, index) => {
		const value = originalEnv[index];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	});
	__resetDirsFromEnvForTests();
}

describe("AgentSession advisor toggle", () => {
	let authStorage: AuthStorage;
	let modelRegistry: ModelRegistry;
	let model: Model;
	let replacementModel: Model;
	let advisorRole: string;
	let replacementRole: string;
	let tempDir: TempDir;
	let session: AgentSession;
	let sessionManager: SessionManager;
	let extraSessions: AgentSession[] = [];

	beforeAll(() => {
		authStorage = createInMemoryAuthStorage();
		for (const provider of ["anthropic", "openai", "openrouter"]) authStorage.keys.setRuntime(provider, "test-key");
		modelRegistry = new ModelRegistry(authStorage);
		model = getBundledModel("anthropic", "claude-sonnet-4-5")!;
		replacementModel = getBundledModel("openai", "gpt-4o-mini")!;
		advisorRole = `${model.provider}/${model.id}`;
		replacementRole = `${replacementModel.provider}/${replacementModel.id}`;
	});

	afterAll(() => {
		authStorage.close();
		restoreEnv();
	});

	/** A session over a fresh primary agent; disposed after the test. */
	function newSession(
		config: Partial<AgentSessionConfig> & { settings?: Settings; streamFn?: StreamFn } = {},
	): AgentSession {
		const { streamFn, ...rest } = config;
		const created = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] }, streamFn }),
			sessionManager,
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry,
			...rest,
		});
		extraSessions.push(created);
		return created;
	}

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-advisor-toggle-");
		const testAgentDir = path.join(tempDir.path(), "agent");
		await fs.mkdir(testAgentDir, { recursive: true });
		setAgentDir(testAgentDir);
		sessionManager = SessionManager.create(tempDir.path(), tempDir.path());
		session = newSession();
		extraSessions = [];
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		try {
			for (const extra of extraSessions) await extra.dispose();
			await session?.dispose();
		} finally {
			restoreEnv();
			await tempDir?.remove().catch(() => {});
		}
	});

	function advisorMessage(cost: number, timestamp: number): AssistantMessage {
		return {
			role: "assistant",
			content: [{ type: "text", text: "reviewed" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: cost, cacheRead: 0, cacheWrite: 0, total: cost },
			},
			stopReason: "stop",
			timestamp,
		};
	}

	function appendAdvisorCost(advisor: Agent, cost: number, timestamp: number): void {
		advisor.emitExternalEvent({ type: "message_end", message: advisorMessage(cost, timestamp) });
	}

	function enableAdvisor(target: AgentSession = session): Agent {
		target.settings.setModelRole("advisor", advisorRole);
		target.toggleAdvisorEnabled();
		const advisor = target.getAdvisorAgent();
		if (!advisor) throw new Error("Expected advisor agent to exist");
		return advisor;
	}

	const advisorModelOf = (target: AgentSession = session) => {
		const live = target.getAdvisorAgent()?.state.model;
		return live && `${live.provider}/${live.id}`;
	};
	const advisorNames = () => session.getAdvisorStats().advisors.map(advisor => advisor.name);
	const advisorPrompt = () => session.getAdvisorAgent()?.state.systemPrompt.join("\n");
	const transcriptCost = async (file: string) => (await loadAdvisorTranscriptCosts(file)).get("");

	function requireSessionFile(): string {
		const file = session.sessionFile;
		if (!file) throw new Error("Expected the session to be persisted");
		return file;
	}

	/**
	 * Persist advisor turns beside a session file the same way the recorder does,
	 * so the fixture stays valid if the transcript format ever moves.
	 */
	async function writeAdvisorTranscript(sessionFile: string, filename: string, costs: number[]): Promise<void> {
		const dir = sessionFile.slice(0, -".jsonl".length);
		await fs.mkdir(dir, { recursive: true });
		const manager = await SessionManager.open(path.join(dir, filename), undefined, undefined, {
			initialCwd: dir,
			suppressBreadcrumb: true,
		});
		try {
			for (const [index, cost] of costs.entries()) manager.appendMessage(advisorMessage(cost, index + 1));
		} finally {
			await manager.close();
		}
	}

	it("toggles the advisor and its runtime on and off", () => {
		session.settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		expect(session.toggleAdvisorEnabled()).toBe(true);
		expect(session.isAdvisorActive()).toBe(true);
		expect(session.isAdvisorEnabled()).toBe(true);
		expect(session.formatAdvisorStatus()).toContain("Advisor is enabled (anthropic/claude-sonnet-4-5)");

		expect(session.toggleAdvisorEnabled()).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
		expect(session.isAdvisorEnabled()).toBe(false);
	});

	it("uses current WATCHDOG.yml imports after /advisor off and on", async () => {
		const cwd = tempDir.path();
		const agentDir = tempDir.join("watchdog-agent");
		const config = path.join(agentDir, "WATCHDOG.yml");
		const rule = path.join(agentDir, "rule.md");
		const settings = Settings.isolated({ "advisor.enabled": true });
		settings.setModelRole("advisor", advisorRole);
		await Bun.write(config, "instructions: '@./rule.md'\nadvisors:\n  - name: Reviewer\n");
		await Bun.write(rule, "Original shared watchdog rule.");

		const { session: watchdogSession } = await createAgentSession({
			cwd,
			agentDir,
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			enableMCP: false,
			enableLsp: false,
		});
		extraSessions.push(watchdogSession);
		let output = "";
		const runtime = {
			session: watchdogSession,
			sessionManager: watchdogSession.sessionManager,
			settings,
			cwd,
			output: (text: string) => {
				output = text;
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		};
		await executeAcpBuiltinSlashCommand("/advisor dump raw", runtime);
		expect(output).toContain("Original shared watchdog rule.");

		await executeAcpBuiltinSlashCommand("/advisor off", runtime);
		await Bun.write(rule, "Updated shared watchdog rule.");
		await Bun.write(path.join(agentDir, "specialization.md"), "New advisor-specific rule.");
		await Bun.write(
			config,
			"instructions: '@./rule.md'\nadvisors:\n  - name: Reviewer\n    instructions: '@./specialization.md'\n",
		);
		await executeAcpBuiltinSlashCommand("/advisor on", runtime);
		await executeAcpBuiltinSlashCommand("/advisor dump raw", runtime);
		expect(output).toContain("Updated shared watchdog rule.");
		expect(output).toContain("New advisor-specific rule.");
		expect(output).not.toContain("Original shared watchdog rule.");
	});

	it("rebuilds the live advisor when the advisor role changes, on explicit enable or by itself", async () => {
		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorModelOf()).toBe(advisorRole);

		session.settings.setModelRole("advisor", replacementRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorModelOf()).toBe(replacementRole);

		session.settings.setModelRole("advisor", advisorRole);
		// Role listeners run on the next microtask.
		await Promise.resolve();
		expect(advisorModelOf()).toBe(advisorRole);
	});

	it("refreshes the live advisor when only the advisor route changes", async () => {
		const routing = () =>
			(session.getAdvisorAgent()?.requireModel().compat as { openRouterRouting?: { only?: string[] } } | undefined)
				?.openRouterRouting?.only;
		session.settings.setModelRole("advisor", "openrouter/z-ai/glm-4.7@cerebras");
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorModelOf()).toBe("openrouter/z-ai/glm-4.7");
		expect(routing()).toEqual(["cerebras"]);

		session.settings.setModelRole("advisor", "openrouter/z-ai/glm-4.7@fireworks");
		await Promise.resolve();
		expect(advisorModelOf()).toBe("openrouter/z-ai/glm-4.7");
		expect(routing()).toEqual(["fireworks"]);
	});

	it("rebuilds a running advisor on budget edits without overriding a session-only disable", async () => {
		session.settings.setModelRole("advisor", advisorRole);
		cfgAdvisorEnabled.set(session.settings, true);
		await Promise.resolve();
		expect(session.isAdvisorActive()).toBe(true);

		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 3);
		await Promise.resolve();
		expect(advisorPrompt()).toContain("max 3 non-blockers/update");

		// `/advisor` off is session-only: a later budget edit must not bring it back.
		session.setAdvisorEnabled(false);
		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 2);
		await Promise.resolve();
		expect(session.isAdvisorEnabled()).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
	});

	it("refreshes the live advisor after project model-role reloads", async () => {
		const projectA = path.join(tempDir.path(), "project-a");
		const projectB = path.join(tempDir.path(), "project-b");
		for (const [project, role] of [
			[projectA, advisorRole],
			[projectB, replacementRole],
		]) {
			await Bun.write(
				path.join(getProjectAgentDir(project), "settings.json"),
				JSON.stringify({ modelRoles: { advisor: role } }),
			);
		}
		const settings = await Settings.loadIsolated({
			cwd: projectA,
			agentDir: path.join(tempDir.path(), "agent"),
			overrides: { "compaction.enabled": false },
		});
		const customSession = newSession({ settings });
		try {
			expect(customSession.setAdvisorEnabled(true)).toBe(true);
			expect(advisorModelOf(customSession)).toBe(advisorRole);
			await settings.reloadForCwd(projectB);
			expect(advisorModelOf(customSession)).toBe(replacementRole);
		} finally {
			await customSession.dispose();
			AgentStorage.close();
		}
	});

	it("keeps explicit enable idempotent when the advisor config is unchanged", () => {
		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const advisor = session.getAdvisorAgent()!;
		const historyMessage: AgentMessage = { role: "user", content: "prior advisor context", timestamp: 1 };
		advisor.state.messages.push(historyMessage);

		expect(session.setAdvisorEnabled(true)).toBe(true);

		expect(session.getAdvisorAgent()).toBe(advisor);
		expect(advisor.state.messages).toEqual([historyMessage]);
	});

	it("enables per session only, even when sessions share a default-off Settings", () => {
		const shared = Settings.isolated({ "compaction.enabled": false });
		shared.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
		cfgAdvisorEnabled.override(shared, false);
		const sessionA = newSession({ agent: session.agent, settings: shared });
		const sessionB = newSession({ agent: session.agent, settings: shared });
		expect(sessionA.isAdvisorEnabled()).toBe(false);

		expect(sessionA.setAdvisorEnabled(true)).toBe(true);
		expect(sessionA.isAdvisorActive()).toBe(true);
		expect(cfgAdvisorEnabled.get(shared)).toBe(false);
		expect(sessionB.isAdvisorActive()).toBe(false);
		expect(sessionB.formatAdvisorStatus()).toBe("Advisor is disabled.");

		expect(sessionB.toggleAdvisorEnabled()).toBe(true);
		sessionA.setAdvisorEnabled(false);
		expect(sessionA.isAdvisorActive()).toBe(false);
		expect(sessionB.isAdvisorEnabled()).toBe(true);
		expect(sessionB.isAdvisorActive()).toBe(true);
	});

	it("reports an unresolvable advisor role as enabled but inactive, yielded even mid-turn", () => {
		// An unset role falls back to the `slow` chain; only an unresolvable model has no runtime.
		session.settings.setModelRole("advisor", "nonexistent/advisor-model");
		expect(session.setAdvisorEnabled(true)).toBe(false);
		expect(session.isAdvisorActive()).toBe(false);
		expect(session.isAdvisorEnabled()).toBe(true);
		expect(session.formatAdvisorStatus()).toBe(
			"Advisor setting is enabled, but no model is assigned to the 'advisor' role.",
		);
		// A runtime-less advisor can never review: the streaming mask must not reopen its eye.
		session.agent.state.isStreaming = true;
		expect(session.getAdvisorStatusOverview().advisors[0]?.yielded).toBe(true);
		session.agent.state.isStreaming = false;
	});

	it.each([false, true])("names the unavailable WATCHDOG model in /advisor status (multi=%s)", async multi => {
		const cwd = tempDir.path();
		const selector = "missing-provider/missing-model:high";
		const config = path.join(cwd, "WATCHDOG.yml");
		await Bun.write(
			config,
			`advisors:\n  - name: Reviewer\n    model: ${selector}\n${multi ? "  - name: Default\n" : ""}`,
		);
		const settings = Settings.isolated({ "advisor.enabled": true });
		settings.setModelRole("advisor", advisorRole);
		const { session: target } = await createAgentSession({
			cwd,
			agentDir: tempDir.join("agent"),
			sessionManager: SessionManager.inMemory(cwd),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			contextFiles: [],
			skills: [],
			enableMCP: false,
			enableLsp: false,
		});
		extraSessions.push(target);
		const output: string[] = [];
		await executeAcpBuiltinSlashCommand("/advisor status", {
			session: target,
			sessionManager: target.sessionManager,
			settings,
			cwd,
			output: text => {
				output.push(text);
			},
			refreshCommands: () => {},
			reloadPlugins: async () => {},
		});
		const status = output.join("\n");
		expect(status).toMatch(new RegExp(`Reviewer[^\\n]*${selector}[^\\n]*unavailable`));
		expect(status).not.toContain("no model is assigned");
	});

	it("activates the default advisor when discovery starts after session construction", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false, "advisor.enabled": true });
		settings.setModelRole("advisor", replacementRole);
		const registry = new ModelRegistry(authStorage);
		const fullCatalog = registry.getAvailable();
		const withoutAdvisorModel = fullCatalog.filter(m => `${m.provider}/${m.id}` !== replacementRole);
		let discovered = false;
		vi.spyOn(registry, "getAvailable").mockImplementation(() => (discovered ? fullCatalog : withoutAdvisorModel));
		const { promise: refreshSettled, resolve: settleRefresh } = Promise.withResolvers<void>();
		vi.spyOn(registry, "refresh").mockImplementation(() => refreshSettled);

		const raceSession = newSession({ settings, modelRegistry: registry });
		try {
			expect(raceSession.isAdvisorEnabled()).toBe(true);
			expect(raceSession.isAdvisorActive()).toBe(false);
			await registry.awaitBackgroundRefresh();
			await Promise.resolve();
			expect(raceSession.isAdvisorActive()).toBe(false);

			registry.refreshInBackground();
			await Promise.resolve();
			expect(raceSession.isAdvisorActive()).toBe(false);
			discovered = true;
			settleRefresh();
			await registry.awaitBackgroundRefresh();
			expect(advisorModelOf(raceSession)).toBe(replacementRole);
		} finally {
			settleRefresh();
		}
	});

	it("exposes provider sessionId on live advisor stats", () => {
		enableAdvisor();
		const [stats] = session.getAdvisorStats().advisors;
		// Full UUIDv7 — must not contain the display-label "-advisor" suffix
		expect(stats?.sessionId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
	});

	it("closes the eye only after a review completes on a yielded primary", async () => {
		// Review feedback on #10463: `yielded` means "finished reviewing", not
		// merely "no queued work": open at rest before any review, open while
		// the primary streams, closed after a completed review.
		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.setModelRole("advisor", advisorRole);
		const reviewSession = newSession({
			sessionManager: SessionManager.inMemory(),
			settings,
			streamFn: createMockModel({ responses: [{ content: ["primary complete"] }] }).stream,
		});
		expect(reviewSession.setAdvisorEnabled(true)).toBe(true);
		const advisorAgent = reviewSession.getAdvisorAgent()!;
		vi.spyOn(advisorAgent, "prompt").mockImplementation(async () => {
			advisorAgent.state.messages.push(advisorMessage(0.1, 1));
		});
		const yielded = () => reviewSession.getAdvisorStatusOverview().advisors[0]?.yielded;

		expect(yielded()).toBe(false);
		reviewSession.agent.state.isStreaming = true;
		expect(yielded()).toBe(false);
		reviewSession.agent.state.isStreaming = false;

		await reviewSession.agent.prompt("do work");
		await reviewSession.waitForAdvisorCatchup(2000);
		expect(yielded()).toBe(true);
	});

	it("reports each advisor's review start and end by name, already visible in the status overview", async () => {
		const settings = Settings.isolated({ "compaction.enabled": false });
		settings.setModelRole("advisor", advisorRole);
		const live = newSession({
			sessionManager: SessionManager.inMemory(),
			settings,
			streamFn: createMockModel({ handler: { content: ["primary complete"] } }).stream,
			advisorStreamFn: createMockModel({ handler: { content: ["reviewed"] } }).stream,
		});
		live.applyAdvisorConfigs([{ name: "Security" }, { name: "Style" }], undefined);
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const reviewing = (name: string) =>
			live.getAdvisorStatusOverview().advisors.find(advisor => advisor.name === name)?.reviewing;
		const changes: Array<[string, boolean, boolean | undefined]> = [];
		live.subscribe(event => {
			if (event.type === "advisor_reviewing_changed") {
				changes.push([event.name, event.reviewing, reviewing(event.name)]);
			}
		});
		expect([reviewing("Security"), reviewing("Style")]).toEqual([false, false]);

		await live.prompt("do work");
		await live.waitForIdle();
		await live.waitForAdvisorCatchup(2000);

		for (const name of ["Security", "Style"]) {
			expect(changes.filter(change => change[0] === name)).toEqual([
				[name, true, true],
				[name, false, false],
			]);
		}
	});

	it("attributes advisor subscription spend after teardown without rescanning the catalog", () => {
		// #10131: with the runtime gone, isUsingSubscription() reads the attribution
		// captured as spend accrued, not a per-render getAvailable() scan.
		vi.spyOn(modelRegistry, "isUsingSubscription").mockReturnValue(true);
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		session.setAdvisorEnabled(false);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);

		const scanSpy = vi.spyOn(modelRegistry, "getAvailable");
		expect(session.isAdvisorUsingSubscription()).toBe(true);
		expect(scanSpy).not.toHaveBeenCalled();
	});

	it("does not attribute paid spend to a subscription after a zero-cost subscription turn", () => {
		let usingSubscription = false;
		vi.spyOn(modelRegistry, "isUsingSubscription").mockImplementation(() => usingSubscription);
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		usingSubscription = true;
		appendAdvisorCost(advisor, 0, 2);
		session.setAdvisorEnabled(false);

		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(session.isAdvisorUsingSubscription()).toBe(false);
	});

	it.each([true, false])(
		"attributes restored advisor spend to a subscription only with subscription credentials (%p), without a catalog scan",
		hasSubscription => {
			vi.spyOn(authStorage.credentials, "hasSubscription").mockImplementation(
				provider => hasSubscription && provider === "anthropic",
			);
			const scanSpy = vi.spyOn(modelRegistry, "getAvailable");
			session.restoreInitialAdvisorCosts(new Map([["", 0.5]]), new Map(), new Map([["", new Set(["anthropic"])]]));
			expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
			expect(session.isAdvisorUsingSubscription()).toBe(hasSubscription);
			expect(scanSpy).not.toHaveBeenCalled();
		},
	);

	it("retains cumulative advisor cost across roster changes, history rewrites and reloads", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		sessionManager.appendMessage({
			role: "user",
			content: [
				{ type: "text", text: "look" },
				{ type: "image", data: "iVBORw0KGgo", mimeType: "image/png" },
			],
			timestamp: 2,
		});
		expect(await session.dropImages()).toMatchObject({ removed: 1 });
		expect(advisor.state.messages).toHaveLength(0);
		expect(session.getAdvisorStats().cost).toBeCloseTo(0.5, 8);

		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
		expect(session.formatAdvisorStatus()).toContain("$0.5000");

		await session.reload();
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});

	it("applies a replacement roster to the live status and a roster saved while disabled on enable", () => {
		session.settings.setModelRole("advisor", advisorRole);
		const roster = [
			{ name: "Architecture", instructions: "Review module boundaries." },
			{ name: "Testing", instructions: "Require regression coverage." },
		];
		// Saved while disabled: nothing is live yet.
		expect(session.applyAdvisorConfigs([roster[0]!], "Keep advice concrete.")).toBe(0);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(advisorNames()).toEqual(["Architecture"]);
		expect(advisorPrompt()).toContain("Keep advice concrete.");
		expect(advisorPrompt()).toContain("Review module boundaries.");

		expect(session.applyAdvisorConfigs([{ name: "Security" }], undefined)).toBe(1);
		expect(advisorNames()).toEqual(["Security"]);
		expect(session.applyAdvisorConfigs(roster, "Keep advice concrete.")).toBe(2);
		expect(advisorNames()).toEqual(["Architecture", "Testing"]);
	});

	it.each([
		{
			name: "a session switch fails before reset",
			arrange: () => {
				const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
				vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async file => {
					await setSessionFile(file);
					throw new Error("switch failed before advisor reset");
				});
			},
			act: () => session.switchSession(SessionManager.createEmptySessionFile(tempDir.path())),
		},
		{
			name: "a new session fails before commit",
			arrange: () => vi.spyOn(sessionManager, "newSession").mockRejectedValue(new Error("new session failed")),
			act: () => session.newSession(),
		},
		{
			name: "a fork fails",
			arrange: () => vi.spyOn(sessionManager, "fork").mockRejectedValue(new Error("fork failed")),
			act: () => session.fork(),
		},
	])("restores advisor recording when $name", async ({ arrange, act }) => {
		const advisor = enableAdvisor();
		const previousSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.5, 1);
		arrange();

		await expect(act()).rejects.toThrow();

		expect(sessionManager.getSessionFile()).toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		appendAdvisorCost(advisor, 0.25, 2);
		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		await session.dispose();
		expect(await transcriptCost(previousSessionFile)).toBeCloseTo(0.75, 8);
	});

	it("adopts only the target session's recorded advisor cost after a switch", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const targetSessionFile = SessionManager.createEmptySessionFile(tempDir.path());
		await writeAdvisorTranscript(targetSessionFile, "__advisor.jsonl", [0.25]);
		const setSessionFile = sessionManager.setSessionFile.bind(sessionManager);
		vi.spyOn(sessionManager, "setSessionFile").mockImplementation(async file => {
			await setSessionFile(file);
			// An old advisor finishing after the target file became active.
			appendAdvisorCost(advisor, 9, 2);
		});

		expect(await session.switchSession(targetSessionFile)).toBe(true);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect(await transcriptCost(targetSessionFile)).toBeCloseTo(0.25, 8);
	});

	it("hydrates persisted advisor cost during SDK session startup", async () => {
		const sessionFile = SessionManager.createEmptySessionFile(tempDir.path());
		await writeAdvisorTranscript(sessionFile, "__advisor.jsonl", [0.5]);
		// A subagent advisor's spend, one directory deeper, belongs to that subagent.
		await writeAdvisorTranscript(
			path.join(sessionFile.slice(0, -".jsonl".length), "SubAgent.jsonl"),
			"__advisor.jsonl",
			[9],
		);
		const settings = Settings.isolated({
			"advisor.enabled": true,
			"compaction.enabled": false,
		});
		settings.setModelRole("advisor", advisorRole);
		const result = await createAgentSession({
			cwd: tempDir.path(),
			agentDir: tempDir.path(),
			sessionManager: await SessionManager.open(sessionFile),
			authStorage,
			modelRegistry,
			settings,
			model,
			disableExtensionDiscovery: true,
			skills: [],
			contextFiles: [],
			workspaceTree: { rootPath: tempDir.path(), rendered: "", truncated: false, totalLines: 0, agentsMdFiles: [] },
			promptTemplates: [],
			slashCommands: [],
			enableMCP: false,
			enableLsp: false,
		});
		extraSessions.push(result.session);
		// The scan runs off the critical path (issue #9553): await its backfill signal.
		await result.session.advisorCostRestore;
		expect(result.session.getAdvisorCost()).toBeCloseTo(0.5, 8);
	});

	/** Hold the initial cost scan at `restore`, passing its options to `onLoad`. */
	function holdCostRestore(
		onLoad: (options: advisorModule.LoadAdvisorTranscriptCostsOptions | undefined) => Promise<void> | void = () => {},
	) {
		const restore = Promise.withResolvers<Map<string, number>>();
		vi.spyOn(advisorModule, "loadAdvisorTranscriptCosts").mockImplementation(async (_file, options) => {
			await onLoad(options);
			options?.onSnapshot?.();
			return restore.promise;
		});
		return restore;
	}

	it("adds a turn billed while the resume scan is running to persisted spend", async () => {
		const restore = holdCostRestore(async options => {
			await options?.beforeSnapshot;
		});
		const events: string[] = [];
		session.subscribe(event => events.push(event.type));
		const advisor = enableAdvisor();
		session.beginInitialAdvisorCostRestore();
		appendAdvisorCost(advisor, 0.25, 1);
		restore.resolve(new Map([["", 0.5]]));
		await session.advisorCostRestore;

		expect(session.getAdvisorCost()).toBeCloseTo(0.75, 8);
		expect(events).toContain("advisor_cost_changed");
	});

	it("cancels an initial cost restore when the session is disposed", async () => {
		let shouldContinue: (() => boolean) | undefined;
		const restore = holdCostRestore(options => {
			shouldContinue = options?.shouldContinue;
		});
		session.beginInitialAdvisorCostRestore();
		await Promise.resolve();
		expect(shouldContinue?.()).toBe(true);
		session.beginDispose();
		expect(shouldContinue?.()).toBe(false);
		restore.resolve(new Map([["", 0.5]]));
		await session.advisorCostRestore;
		expect(session.getAdvisorCost()).toBe(0);
	});

	it("ignores an initial cost restore after the active session changes", async () => {
		const restore = holdCostRestore();
		session.beginInitialAdvisorCostRestore();
		await session.newSession();
		restore.resolve(new Map([["", 0.5]]));
		await session.advisorCostRestore;
		expect(session.getAdvisorCost()).toBe(0);
	});

	it("starts a new session with only post-transition advisor cost", async () => {
		const advisor = enableAdvisor();
		appendAdvisorCost(advisor, 0.5, 1);
		const newSessionImpl = sessionManager.newSession.bind(sessionManager);
		vi.spyOn(sessionManager, "newSession").mockImplementation(async options => {
			const result = await newSessionImpl(options);
			appendAdvisorCost(advisor, 9, 2);
			return result;
		});

		await session.newSession();
		const replacementSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.25, 3);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect(await transcriptCost(replacementSessionFile)).toBeCloseTo(0.25, 8);
	});

	it("records an advisor completion that races abort onto the previous session", async () => {
		const advisor = enableAdvisor();
		const previousSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.5, 1);
		const abort = advisor.abort.bind(advisor);
		let injected = false;
		vi.spyOn(advisor, "abort").mockImplementation((reason?: unknown) => {
			// Provider completes with billed usage while we stop the advisor for /new.
			if (!injected) appendAdvisorCost(advisor, 0.41, 2);
			injected = true;
			return abort(reason);
		});

		await session.newSession();
		const replacementSessionFile = requireSessionFile();
		expect(session.getAdvisorCost()).toBe(0);
		await session.dispose();

		expect(await transcriptCost(previousSessionFile)).toBeCloseTo(0.91, 8);
		expect(await transcriptCost(replacementSessionFile)).toBeUndefined();
	});

	it("does not record a late advisor turn into a branched session", async () => {
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "ancestor", timestamp: 1 });
		sessionManager.appendMessage({ role: "user", content: "branch point", timestamp: 2 });
		const entryId = sessionManager.getLeafId()!;
		const createBranchedSession = sessionManager.createBranchedSession.bind(sessionManager);
		vi.spyOn(sessionManager, "createBranchedSession").mockImplementation(parentId => {
			const result = createBranchedSession(parentId);
			queueMicrotask(() => appendAdvisorCost(advisor, 9, 3));
			return result;
		});

		await expect(session.branch(entryId)).resolves.toMatchObject({ cancelled: false });
		const replacementSessionFile = requireSessionFile();
		appendAdvisorCost(advisor, 0.25, 4);
		expect(session.getAdvisorCost()).toBeCloseTo(0.25, 8);
		await session.dispose();
		expect(await transcriptCost(replacementSessionFile)).toBeCloseTo(0.25, 8);
	});

	it("keeps advisor cost across a fork of the same conversation", async () => {
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "keep me", timestamp: 1 });
		appendAdvisorCost(advisor, 0.5, 1);
		const previousSessionFile = sessionManager.getSessionFile();
		const fork = sessionManager.fork.bind(sessionManager);
		vi.spyOn(sessionManager, "fork").mockImplementation(async () => {
			const result = await fork();
			// The outgoing advisor finalizing after the fork selected its file.
			appendAdvisorCost(advisor, 9, 2);
			return result;
		});

		expect(await session.fork()).toBe(true);

		// A fork keeps the conversation under a new file; its spend continues with it.
		expect(sessionManager.getSessionFile()).not.toBe(previousSessionFile);
		expect(session.getAdvisorCost()).toBeCloseTo(0.5, 8);
		expect(advisor.state.messages).toContainEqual(advisorMessage(0.5, 1));
		const forkedSessionFile = requireSessionFile();
		await session.dispose();
		expect(await transcriptCost(forkedSessionFile)).toBeCloseTo(0.5, 8);
	});

	it("commits a handoff on the same branch while an advisor is attached", async () => {
		vi.spyOn(compactionModule, "generateHandoffFromContext").mockResolvedValue("## Goal\nContinue from here");
		const advisor = enableAdvisor();
		sessionManager.appendMessage({ role: "user", content: "work to hand off", timestamp: 1 });
		sessionManager.appendMessage({ ...advisorMessage(0, 2), content: [{ type: "text", text: "done" }] });
		session.agent.replaceMessages(sessionManager.buildSessionContext().messages);
		appendAdvisorCost(advisor, 0.5, 1);
		cfgCompactionKeepRecentTokens.set(session.settings, 1);
		const sessionFile = session.sessionFile;

		await session.compact(undefined, { mode: "handoff" });
		expect(session.sessionFile).toBe(sessionFile);
		const compaction = sessionManager.getBranch().at(-1);
		expect(compaction?.type === "compaction" && compaction.summary).toContain("Continue from here");
	});

	/** A session with its own persisted manager and `extensionRunner`, one branchable entry and $0.50 advisor spend. */
	async function branchableSession(extensionRunner: object) {
		const branchDir = TempDir.createSync("pi-advisor-branch-");
		const branchManager = SessionManager.create(branchDir.path(), branchDir.path());
		const branchSession = newSession({
			sessionManager: branchManager,
			extensionRunner: extensionRunner as unknown as ExtensionRunner,
		});
		const advisor = enableAdvisor(branchSession);
		branchManager.appendMessage({ role: "user", content: "branch point", timestamp: 1 });
		const entryId = branchManager.getLeafId()!;
		return { branchDir, branchManager, branchSession, advisor, entryId };
	}

	it("clears advisor cost when a branch skips conversation restore", async () => {
		const { branchDir, branchManager, branchSession, advisor, entryId } = await branchableSession({
			hasHandlers: (eventType: string) => eventType === "session_before_branch",
			emit: async () => ({ skipConversationRestore: true }),
		});
		try {
			branchManager.appendMessage({ role: "user", content: "after the branch point", timestamp: 2 });
			branchSession.agent.replaceMessages(branchManager.buildSessionContext().messages);
			await branchManager.flush();
			appendAdvisorCost(advisor, 0.5, 1);

			expect(await branchSession.branch(entryId)).toMatchObject({ cancelled: false });

			// The extension owns the rewind, so both messages stay; only the spend must not follow.
			expect(branchSession.messages).toHaveLength(2);
			expect(branchSession.getAdvisorCost()).toBe(0);
		} finally {
			await branchSession.dispose();
			await branchDir.remove().catch(() => {});
		}
	});

	it("clears advisor cost when a branch hook throws after the session changed", async () => {
		const failure = new Error("session_branch handler failed");
		const { branchDir, branchManager, branchSession, advisor, entryId } = await branchableSession({
			hasHandlers: () => false,
			emit: async (event: { type: string }) => {
				if (event.type === "session_branch") throw failure;
				return undefined;
			},
		});
		try {
			const previousSessionFile = branchManager.getSessionFile();
			await branchManager.flush();
			appendAdvisorCost(advisor, 0.5, 1);

			await expect(branchSession.branch(entryId)).rejects.toThrow(failure);

			// The branch already took over the transcript; the abandoned spend stays behind.
			expect(branchManager.getSessionFile()).not.toBe(previousSessionFile);
			expect(branchSession.getAdvisorCost()).toBe(0);
			appendAdvisorCost(advisor, 0.25, 2);
			expect(branchSession.getAdvisorCost()).toBeCloseTo(0.25, 8);
		} finally {
			await branchSession.dispose();
			await branchDir.remove().catch(() => {});
		}
	});

	it("retries an advisor after a short authoritative usage-limit block", async () => {
		let calls = 0;
		const providerFetch = mockFetch(() =>
			++calls === 1
				? anthropicErrorResponse(
						429,
						{ type: "insufficient_quota", message: "Generic provider failure" },
						{ "retry-after-ms": "20" },
					)
				: anthropicTextResponse("reviewed"),
		);
		const { auth, live } = await realProviderAdvisorSession(
			{
				"retry.enabled": true,
				"retry.baseDelayMs": 0,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			providerAdvisorStreamFn(providerFetch, "advisor-quota-key"),
		);
		const markUsageLimitReached = vi.spyOn(auth.limits, "markReached");
		const yielded = nextAdvisorYield(live);
		try {
			await live.prompt("Trigger advisor");
			await live.waitForIdle();
			await yielded;

			expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
			expect(calls).toBe(2);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", yielded: true });
		} finally {
			markUsageLimitReached.mockRestore();
			await live.dispose();
			auth.close();
		}
	});

	function anthropicTextResponse(text: string): Response {
		const events: Array<Record<string, unknown>> = [
			{
				type: "message_start",
				message: {
					id: "msg_advisor",
					type: "message",
					role: "assistant",
					model: model.id,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 10, output_tokens: 0 },
				},
			},
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
			{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } },
			{ type: "content_block_stop", index: 0 },
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 5 },
			},
			{ type: "message_stop" },
		];
		const body = events.map(event => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join("");
		return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
	}

	function anthropicErrorResponse(
		status: number,
		error: { type: string; message: string },
		headers: Record<string, string> = {},
	): Response {
		return new Response(JSON.stringify({ type: "error", error }), {
			status,
			headers: { "content-type": "application/json", ...headers },
		});
	}

	/**
	 * Advisor over the real Anthropic stream with an isolated stored credential,
	 * so credential limits record the block and the primary stays scripted.
	 */
	async function realProviderAdvisorSession(
		overrides: Record<string, unknown> = {},
		advisorStreamFn?: StreamFn,
		primaryResponses?: MockResponse[],
	) {
		const auth = createInMemoryAuthStorage();
		await auth.credentials.upsert(model.provider, { type: "api_key", key: "advisor-quota-key", source: "login" });
		const primary = primaryResponses
			? createMockModel({ responses: primaryResponses })
			: createMockModel({ handler: { content: ["primary complete"] } });
		const settings = Settings.isolated({ "compaction.enabled": false, ...overrides });
		settings.setModelRole("advisor", advisorRole);
		const modelRegistry = new ModelRegistry(auth);
		const live = newSession({
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry,
			streamFn: primary.stream,
			advisorStreamFn,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);
		const advisorAgent = live.getAdvisorAgent()!;
		const advisorModel = advisorAgent.state.model;
		if (!advisorModel) throw new Error("advisor model missing");
		return { auth, live, primary, advisorAgent, advisorModel };
	}

	function providerAdvisorStreamFn(fetchImpl: FetchImpl, apiKey?: string): StreamFn {
		return (requestModel, context, streamOptions) =>
			streamSimple(requestModel, context, {
				...streamOptions,
				...(apiKey === undefined ? {} : { apiKey }),
				fetch: fetchImpl,
			});
	}

	it("preserves a structured usage-limit hint instead of capping it as transient", async () => {
		let calls = 0;
		const providerFetch = mockFetch(() => {
			calls++;
			return anthropicErrorResponse(
				429,
				{ type: "insufficient_quota", message: "Generic provider failure" },
				{ "retry-after-ms": "18000000" },
			);
		});
		const { auth, live, advisorModel } = await realProviderAdvisorSession(
			{ "retry.enabled": false },
			providerAdvisorStreamFn(providerFetch),
		);
		const yielded = nextAdvisorYield(live);
		try {
			const startedAt = Date.now();
			await live.prompt("Trigger advisor");
			await live.waitForIdle();
			await yielded;
			const finishedAt = Date.now();

			expect(calls).toBe(1);
			const blocks = auth.limits.credentialBlocks(advisorModel.provider, undefined, advisorModel.id);
			expect(blocks).toHaveLength(1);
			expect(blocks[0]?.providerTimed).toBe(true);
			const blockedUntilMs = blocks[0]?.blockedUntilMs;
			expect(blockedUntilMs).toBeDefined();
			expect(blockedUntilMs!).toBeGreaterThanOrEqual(startedAt + 18_000_000);
			expect(blockedUntilMs!).toBeLessThanOrEqual(finishedAt + 18_000_000);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "quota_exhausted",
				backlog: 1,
			});
		} finally {
			await live.dispose();
			auth.close();
		}
	});

	it("does not replay a finalized 429 whose gateway vetoed retries", async () => {
		let calls = 0;
		const providerFetch = mockFetch(() =>
			calls++ === 0
				? anthropicTextResponse("reviewed")
				: anthropicErrorResponse(
						429,
						{ type: "rate_limit_error", message: "Rate limit exceeded, too many requests" },
						{ "x-should-retry": "false", "retry-after-ms": "18000000" },
					),
		);
		const { auth, live, advisorAgent, advisorModel } = await realProviderAdvisorSession(
			{},
			providerAdvisorStreamFn(providerFetch),
		);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		try {
			let yielded = nextAdvisorYield(live);
			await live.prompt("First turn");
			await live.waitForIdle();
			await yielded;

			yielded = nextAdvisorYield(live);
			await live.prompt("Second turn");
			await live.waitForIdle();
			await yielded;

			expect(calls).toBe(2);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "error", backlog: 0 });
			expect(advisorAgent.state.model?.id).toBe(advisorModel.id);
		} finally {
			await live.dispose();
			auth.close();
		}
	});

	it("allows configured model fallback for a finalized 429 whose gateway vetoed retries", async () => {
		const fallbackModel = getBundledModel("anthropic", "claude-opus-4-5")!;
		const fallbackSelector = `${fallbackModel.provider}/${fallbackModel.id}`;
		let calls = 0;
		const providerFetch = mockFetch(() =>
			++calls === 1
				? anthropicErrorResponse(
						429,
						{ type: "rate_limit_error", message: "Rate limit exceeded, too many requests" },
						{ "x-should-retry": "false", "retry-after-ms": "18000000" },
					)
				: anthropicTextResponse("reviewed on fallback"),
		);
		const { auth, live, advisorAgent, advisorModel } = await realProviderAdvisorSession(
			{ "retry.fallbackChains": { advisor: [fallbackSelector] } },
			providerAdvisorStreamFn(providerFetch),
		);
		const applied: Array<{ to: string; role: string }> = [];
		live.subscribe(event => {
			if (event.type === "retry_fallback_applied") applied.push({ to: event.to, role: event.role });
		});
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const yielded = nextAdvisorYield(live);
		try {
			await live.prompt("Trigger advisor");
			await live.waitForIdle();
			await yielded;

			expect(calls).toBe(2);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(applied).toEqual([{ to: fallbackSelector, role: "advisor" }]);
			expect(advisorAgent.state.model?.id).toBe(fallbackModel.id);
			expect(advisorAgent.state.model?.id).not.toBe(advisorModel.id);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "running",
				backlog: 0,
			});
		} finally {
			await live.dispose();
			auth.close();
		}
	});

	it("waits 5s for a marked concurrency-admission 429 in the session-advisor layer", async () => {
		let calls = 0;
		const providerFetch = mockFetch(() =>
			++calls === 1
				? anthropicErrorResponse(
						429,
						{
							type: "rate_limit_error",
							message: "Rate limit exceeded. Limit type: max_parallel_requests. Current limit: 4, Remaining: 0.",
						},
						{ "retry-after-ms": "18000000" },
					)
				: anthropicTextResponse("reviewed"),
		);
		const { auth, live } = await realProviderAdvisorSession(
			{
				"retry.enabled": true,
				"retry.baseDelayMs": 0,
				"retry.maxDelayMs": 90_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			providerAdvisorStreamFn(providerFetch),
		);
		const waits: number[] = [];
		const waitSpy = vi.spyOn(scheduler, "wait").mockImplementation(async (delayMs, options) => {
			waits.push(delayMs);
			options?.signal?.throwIfAborted();
		});
		const yielded = nextAdvisorYield(live);
		try {
			await live.prompt("Trigger advisor");
			await live.waitForIdle();
			await yielded;

			expect(calls).toBe(2);
			expect(waits).toEqual([5_000]);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", yielded: true });
		} finally {
			waitSpy.mockRestore();
			await live.dispose();
			auth.close();
		}
	});

	it("drops a session-advisor batch when a timed 429 wait exceeds retry.maxDelayMs", async () => {
		let calls = 0;
		const providerFetch = mockFetch(() =>
			++calls === 1
				? anthropicTextResponse("reviewed")
				: anthropicErrorResponse(
						429,
						{ type: "rate_limit_error", message: "Rate limit exceeded, too many requests" },
						{ "retry-after-ms": "18000000" },
					),
		);
		const { auth, live } = await realProviderAdvisorSession(
			{
				"retry.enabled": true,
				"retry.baseDelayMs": 0,
				"retry.maxDelayMs": 100,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			providerAdvisorStreamFn(providerFetch),
		);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		try {
			let yielded = nextAdvisorYield(live);
			await live.prompt("First turn");
			await live.waitForIdle();
			await yielded;

			yielded = nextAdvisorYield(live);
			await live.prompt("Second turn");
			await live.waitForIdle();
			await yielded;

			expect(calls).toBe(2);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "error",
				yielded: true,
				backlog: 0,
			});
		} finally {
			waitSpy.mockRestore();
			await live.dispose();
			auth.close();
		}
	});

	it("does not drop a session-advisor batch for a long Retry-After on a 503", async () => {
		let calls = 0;
		const providerFetch = mockFetch(() => {
			calls++;
			if (calls === 1) return anthropicTextResponse("reviewed");
			if (calls === 2) {
				return anthropicErrorResponse(
					503,
					{ type: "overloaded_error", message: "Service overloaded" },
					{ "retry-after-ms": "18000000" },
				);
			}
			return anthropicTextResponse("reviewed after retry");
		});
		const { auth, live } = await realProviderAdvisorSession(
			{
				"retry.enabled": true,
				"retry.baseDelayMs": 0,
				"retry.maxDelayMs": 90_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
			},
			providerAdvisorStreamFn(providerFetch),
		);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async () => {});
		try {
			let yielded = nextAdvisorYield(live);
			await live.prompt("First turn");
			await live.waitForIdle();
			await yielded;

			yielded = nextAdvisorYield(live);
			await live.prompt("Second turn");
			await live.waitForIdle();
			await yielded;

			expect(calls).toBe(3);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "running",
				yielded: true,
				backlog: 0,
			});
		} finally {
			sleepSpy.mockRestore();
			waitSpy.mockRestore();
			await live.dispose();
			auth.close();
		}
	});

	async function expectAdvisorRecoveryContinues(
		overrides: Record<string, unknown>,
		errorResponse: () => Response,
	): Promise<void> {
		let calls = 0;
		const providerFetch = mockFetch(() => {
			calls++;
			if (calls === 1) return anthropicTextResponse("reviewed");
			if (calls === 2) return errorResponse();
			return anthropicTextResponse("reviewed after retry");
		});
		const { auth, live } = await realProviderAdvisorSession(
			{
				"retry.baseDelayMs": 0,
				"retry.maxDelayMs": 90_000,
				"retry.maxRetries": 1,
				"retry.modelFallback": false,
				...overrides,
			},
			providerAdvisorStreamFn(providerFetch),
		);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async () => {});
		try {
			let yielded = nextAdvisorYield(live);
			await live.prompt("First turn");
			await live.waitForIdle();
			await yielded;

			yielded = nextAdvisorYield(live);
			await live.prompt("Second turn");
			await live.waitForIdle();
			await yielded;

			expect(calls).toBe(3);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "running",
				yielded: true,
				backlog: 0,
			});
		} finally {
			sleepSpy.mockRestore();
			waitSpy.mockRestore();
			await live.dispose();
			auth.close();
		}
	}

	it("does not drop a session-advisor batch for a timed 429 when retry is disabled", async () => {
		await expectAdvisorRecoveryContinues({ "retry.enabled": false }, () =>
			anthropicErrorResponse(
				429,
				{ type: "rate_limit_error", message: "Rate limit exceeded, too many requests" },
				{ "retry-after-ms": "18000000" },
			),
		);
	});

	it("does not drop a session-advisor batch for a timed 429 when the provider wait budget is exhausted", async () => {
		await expectAdvisorRecoveryContinues({ "retry.enabled": true, "retry.maxRetries": 0 }, () =>
			anthropicErrorResponse(
				429,
				{ type: "rate_limit_error", message: "Rate limit exceeded, too many requests" },
				{ "retry-after-ms": "18000000" },
			),
		);
	});

	it("does not drop a session-advisor batch for a 429 without a provider retry hint", async () => {
		const reviewer = createMockModel({
			responses: [
				{ content: ["reviewed"] },
				{ stopReason: "error", errorMessage: "429 Rate limit exceeded, too many requests" },
				{ content: ["reviewed after retry"] },
			],
		});
		const { auth, live } = await realProviderAdvisorSession({ "retry.enabled": true }, reviewer.stream);
		const waitSpy = vi.spyOn(scheduler, "wait").mockResolvedValue(undefined);
		const sleepSpy = vi.spyOn(Bun, "sleep").mockImplementation(async () => {});
		try {
			let yielded = nextAdvisorYield(live);
			await live.prompt("First turn");
			await live.waitForIdle();
			await yielded;

			yielded = nextAdvisorYield(live);
			await live.prompt("Second turn");
			await live.waitForIdle();
			await yielded;

			expect(reviewer.calls).toHaveLength(3);
			expect(waitSpy).not.toHaveBeenCalled();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({
				status: "running",
				yielded: true,
				backlog: 0,
			});
		} finally {
			sleepSpy.mockRestore();
			waitSpy.mockRestore();
			await live.dispose();
			auth.close();
		}
	});

	it("marks structurally classified advisor usage limits", async () => {
		const note = "The final result still needs a regression test.";
		const providerFetch = mockFetch(() =>
			anthropicErrorResponse(429, { type: "insufficient_quota", message: "Generic provider failure" }),
		);
		const { auth, live, primary, advisorAgent } = await realProviderAdvisorSession(
			{},
			providerAdvisorStreamFn(providerFetch, "advisor-quota-key"),
			[
				{ content: ["primary complete"] },
				{
					content: [{ type: "toolCall", id: "continuing-turn", name: "missing-tool", arguments: {} }],
					stopReason: "toolUse",
				},
				{ content: ["primary still complete"] },
			],
		);
		const markUsageLimitReached = vi.spyOn(auth.limits, "markReached");
		const yielded = nextAdvisorYield(live);
		try {
			await live.prompt("Trigger advisor");
			await live.waitForIdle();
			await yielded;

			expect(markUsageLimitReached).toHaveBeenCalledTimes(1);
			expect(markUsageLimitReached.mock.calls[0]?.[0]).toBe(model.provider);
			const quotaStatus = live.getAdvisorStatusOverview().advisors[0];
			expect(quotaStatus).toMatchObject({ yielded: true });
			expect(quotaStatus?.backlog).toBeGreaterThan(0);
			// A quota-paused runtime cannot accept work: the streaming mask must not reopen its eye.
			live.agent.state.isStreaming = true;
			expect(live.getAdvisorStatusOverview().advisors[0]?.yielded).toBe(true);
			live.agent.state.isStreaming = false;

			const adviseTool = advisorAgent.state.tools.find(tool => tool.name === "advise");
			if (!(adviseTool instanceof advisorModule.AdviseTool)) throw new Error("Expected advisor advise tool");
			adviseTool.beginUpdate(true);
			const deferred = await adviseTool.execute("deferred-before-quota", { note, severity: "nit" });
			expect(deferred.content.length).toBeGreaterThan(0);
			// A note deferred behind an in-progress turn holds only a reservation:
			// out of the primary transcript until the terminal-boundary flush.
			const mentions = (messages: readonly unknown[]) =>
				messages.some(message => JSON.stringify(message).includes(note));
			expect(mentions(live.messages)).toBe(false);

			// The tool boundary keeps the note out of the continuing model request;
			// terminal completion then releases it into the primary transcript.
			await live.prompt("Complete another primary turn");
			await live.waitForIdle();
			expect(mentions(primary.calls[2]!.context.messages)).toBe(false);
			expect(
				live.messages.some(
					message =>
						message.role === "custom" && typeof message.content === "string" && message.content.includes(note),
				),
			).toBe(true);
		} finally {
			markUsageLimitReached.mockRestore();
			await live.dispose();
			auth.close();
		}
	});

	function nextAdvisorYield(live: AgentSession): Promise<void> {
		const { promise, resolve } = Promise.withResolvers<void>();
		const unsubscribe = live.subscribe(event => {
			if (event.type !== "advisor_yielded") return;
			unsubscribe();
			resolve();
		});
		return promise;
	}

	async function latchedAdvisor(auth: AuthStorage, quotaError: string) {
		auth.keys.setRuntime(model.provider, "primary-key");
		await auth.credentials.upsert(replacementModel.provider, { type: "api_key", key: "old-key", source: "login" });
		const reviewer = createMockModel({
			provider: replacementModel.provider,
			id: replacementModel.id,
			responses: [
				{ content: ["Prior advisor review"] },
				{ stopReason: "error", errorMessage: quotaError },
				{ content: ["Resumed advisor review"] },
			],
		});
		const primary = createMockModel({ handler: { content: ["Primary response"] } });
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.enabled": false,
			"advisor.syncBacklog": "off",
		});
		settings.setModelRole("advisor", replacementRole);
		const live = newSession({
			sessionManager: SessionManager.inMemory(tempDir.path()),
			modelRegistry: new ModelRegistry(auth, tempDir.join("models.yml"), {
				cacheDbPath: tempDir.join("models.db"),
			}),
			settings,
			streamFn: primary.stream,
			advisorStreamFn: reviewer.stream,
		});
		expect(live.setAdvisorEnabled(true)).toBe(true);

		let yielded = nextAdvisorYield(live);
		await live.prompt("Already reviewed work");
		await yielded;
		yielded = nextAdvisorYield(live);
		await live.prompt("Review queued by quota failure");
		await yielded;
		expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "quota_exhausted", backlog: 1 });
		return { live, reviewer };
	}

	it("replays the failed advisor review with a new usable credential, not an unrelated or still-blocked change", async () => {
		const authPath = tempDir.join("quota-auth.db");
		const auth = await AuthStorage.create(authPath);
		const peer = await AuthStorage.create(authPath);
		try {
			const { live, reviewer } = await latchedAdvisor(auth, "429 insufficient_quota: monthly quota exhausted");
			const provider = replacementModel.provider;
			await auth.credentials.upsert("openrouter", { type: "api_key", key: "unrelated-key", source: "login" });
			await peer.credentials.upsert(provider, { type: "api_key", key: "blocked-key", source: "login" });
			const blocked = peer.credentials
				.list(provider)
				.find(({ credential }) => credential.type === "api_key" && credential.key === "blocked-key")!;
			peer.blocks.upsert({
				credentialId: blocked.id,
				providerKey: `${provider}:api_key`,
				blockScope: "",
				blockedUntilMs: Date.now() + 24 * 60 * 60_000,
			});
			await auth.credentials.poll();
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "quota_exhausted", backlog: 1 });
			expect(reviewer.calls).toHaveLength(2);

			const yielded = nextAdvisorYield(live);
			await auth.credentials.upsert(provider, { type: "api_key", key: "new-key", source: "login" });
			await yielded;
			expect(await Promise.all(reviewer.calls.map(call => resolveApiKeyOnce(call.options?.apiKey)))).toEqual([
				"old-key",
				"old-key",
				"new-key",
			]);
			const resumed = JSON.stringify(reviewer.calls[2]?.context.messages);
			expect(resumed).toContain("Prior advisor review");
			expect(resumed).toContain("Review queued by quota failure");
			expect(resumed).not.toContain("monthly quota exhausted");
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", backlog: 0 });
			await live.dispose();
		} finally {
			peer.close();
			auth.close();
		}
	});

	function quotaClock() {
		const cooldownMs = 60 * 60_000;
		const now = Date.now();
		const alarm = Promise.withResolvers<() => void>();
		const schedule = globalThis.setTimeout;
		// Freeze wall time and drive only the quota alarm: the session itself
		// still needs its real event-loop timers for prompting and disposal.
		setSystemTime(now);
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((
			callback: (...args: unknown[]) => void,
			delay?: number,
			...args: unknown[]
		) => {
			if (delay === cooldownMs) alarm.resolve(() => callback(...args));
			return schedule(callback, delay, ...args);
		}) as typeof globalThis.setTimeout);
		return { alarm: alarm.promise, cooldownMs, deadline: now + cooldownMs };
	}

	it("retries a latched review when its recorded usage block expires, without a credential change", async () => {
		const auth = createInMemoryAuthStorage();
		const { alarm, cooldownMs, deadline } = quotaClock();
		try {
			const { live, reviewer } = await latchedAdvisor(auth, `429 insufficient_quota: retry-after-ms=${cooldownMs}`);
			const yielded = nextAdvisorYield(live);

			const expire = await alarm;
			setSystemTime(deadline - 1);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "quota_exhausted", backlog: 1 });
			expect(reviewer.calls).toHaveLength(2);
			setSystemTime(deadline);
			expire();
			await yielded;
			expect(reviewer.calls).toHaveLength(3);
			expect(await resolveApiKeyOnce(reviewer.calls[2]!.options?.apiKey)).toBe("old-key");
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", backlog: 0 });
			await live.dispose();
		} finally {
			setSystemTime();
			auth.close();
		}
	});

	it("does not retry a disposed advisor's queued review on a credential change or unblock", async () => {
		const auth = createInMemoryAuthStorage();
		const { alarm, cooldownMs, deadline } = quotaClock();
		try {
			const { live, reviewer } = await latchedAdvisor(auth, `429 insufficient_quota: retry-after-ms=${cooldownMs}`);
			const expire = await alarm;
			expect(live.setAdvisorEnabled(false)).toBe(false);
			expect(live.setAdvisorEnabled(true)).toBe(true);
			await auth.credentials.upsert(replacementModel.provider, { type: "api_key", key: "new-key", source: "login" });
			setSystemTime(deadline);
			expire();
			await Promise.resolve();
			expect(reviewer.calls).toHaveLength(2);
			expect(live.getAdvisorStatusOverview().advisors[0]).toMatchObject({ status: "running", backlog: 0 });
			await live.dispose();
		} finally {
			setSystemTime();
			auth.close();
		}
	});

	it("enforces budget precedence through advisor calls: per-advisor > shared WATCHDOG.yml > settings > default", async () => {
		const exerciseBudget = async (prefix: string, budget: number): Promise<void> => {
			const tool = session.getAdvisorAgent()?.state.tools?.find(candidate => candidate.name === "advise");
			if (!(tool instanceof advisorModule.AdviseTool)) throw new Error("Expected advise tool");
			// The model-visible prompt carries the same resolved budget.
			expect(advisorPrompt()).toContain(`max ${budget} non-blockers/update (\`blocker\` exempt)`);
			tool.beginUpdate(true);
			for (let i = 1; i <= budget + 1; i++) {
				const result = await tool.execute(`${prefix}-${i}`, { note: `${prefix} note ${i}`, severity: "concern" });
				expect(JSON.stringify(result.content)).toContain(
					i > budget ? "budget is spent" : "Queued for the end of the turn",
				);
			}
		};

		cfgAdvisorMaxNotesPerUpdate.set(session.settings, 2);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		expect(session.applyAdvisorConfigs([{ name: "Specific", maxNotesPerUpdate: 5 }], undefined, 3)).toBe(1);
		await exerciseBudget("specific", 5);
		expect(session.applyAdvisorConfigs([{ name: "Inheriting" }], undefined, 3)).toBe(1);
		await exerciseBudget("inheriting", 3);
		expect(session.applyAdvisorConfigs([{ name: "SettingsOnly" }], undefined, undefined)).toBe(1);
		await exerciseBudget("settings", 2);
	});

	it("filters WATCHDOG.yml advisors by scope (main vs subagent vs all)", () => {
		session.settings.setModelRole("advisor", advisorRole);
		expect(session.setAdvisorEnabled(true)).toBe(true);
		const roster = [
			{ name: "Main Guard", scope: "main" as const },
			{ name: "Subagent Verifier", scope: "subagent" as const, includeReasoning: false },
			{ name: "Universal Guard", scope: "all" as const },
		];

		expect(session.applyAdvisorConfigs(roster, undefined)).toBe(2);
		expect(advisorNames()).toEqual(["Main Guard", "Universal Guard"]);

		const subSettings = Settings.isolated({ "compaction.enabled": false, "advisor.enabled": true });
		subSettings.setModelRole("advisor", advisorRole);
		const subSession = newSession({ settings: subSettings, agentKind: "sub", advisorConfigs: roster });
		expect(subSession.getAdvisorStats().advisors.map(a => a.name)).toEqual(["Subagent Verifier", "Universal Guard"]);
	});
});

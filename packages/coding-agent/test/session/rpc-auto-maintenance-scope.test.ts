import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets";
import { AgentSession, type AgentSessionEvent } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { CacheWarmer } from "@oh-my-pi/pi-coding-agent/session/cache-warmer";
import { cfgCompactionEnabled } from "@oh-my-pi/pi-coding-agent/session/context-settings";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	cfgProvidersCacheRetention,
	cfgProvidersCacheWarming,
	cfgRetryEnabled,
} from "@oh-my-pi/pi-coding-agent/session/settings";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createAssistantMessage, createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const converseModel = getBundledModel("amazon-bedrock", "global.anthropic.claude-opus-5-5");
const model = { ...getBundledModel("anthropic", "claude-sonnet-4-5"), promptCache: { short: 11 } } as Model;

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 100; i++) await Promise.resolve();
}

/**
 * Regression guard for #11431: `set_auto_compaction`/`set_auto_retry` configure only the calling
 * session by default; only the explicit `persist` flag (TUI settings panel) writes global `config.yml`.
 */
describe("AgentSession auto-maintenance controls and cache-warming retention", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let settings: Settings;
	let session: AgentSession;
	let configPath: string;
	let warmer: CacheWarmer;
	let refreshCount: number;
	let reply: Promise<void>;

	beforeEach(async () => {
		tempDir = TempDir.createSync("pi-auto-scope-");
		const agentDir = tempDir.path();
		configPath = path.join(agentDir, "config.yml");
		authStorage = createInMemoryAuthStorage();
		settings = await Settings.loadIsolated({ agentDir, cwd: agentDir });
		refreshCount = 0;
		reply = Promise.resolve();
		warmer = new CacheWarmer({
			getMode: () => cfgProvidersCacheWarming.get(settings),
			getPromptTokens: () => 100_000,
			stream: () => {
				refreshCount++;
				const base = createAssistantMessage("");
				const message = {
					...base,
					usage: { ...base.usage, input: 1, cacheRead: 100_000, totalTokens: 100_001, aiu: { nano: 400_000_000 } },
				};
				return {
					async *[Symbol.asyncIterator]() {
						await reply;
						yield { type: "done" as const, reason: "stop" as const, message };
					},
					result: () => Promise.resolve(message),
				};
			},
		});
		session = new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] } }),
			sessionManager: SessionManager.create(agentDir, agentDir),
			settings,
			cacheWarmer: warmer,
			modelRegistry: new ModelRegistry(authStorage),
			obfuscator: new SecretObfuscator([]),
		});
	});

	afterEach(async () => {
		warmer.cancel();
		vi.useRealTimers();
		authStorage.close();
		await tempDir.remove().catch(() => undefined);
	});

	it("applies changes in-session only, persisting to global config.yml only when persist=true", async () => {
		session.setAutoCompactionEnabled(false);
		session.setAutoRetryEnabled(false);
		session.setCacheWarmingMode("off");
		await settings.flush();
		expect(cfgCompactionEnabled.get(settings)).toBe(false);
		expect(cfgRetryEnabled.get(settings)).toBe(false);
		expect(cfgProvidersCacheWarming.get(settings)).toBe("off");
		expect(settings.getGlobalSettings()).toEqual({});
		expect(await Bun.file(configPath).exists()).toBe(false);

		session.setAutoCompactionEnabled(true, true);
		session.setAutoRetryEnabled(true, true);
		await settings.flush();

		expect(cfgCompactionEnabled.get(settings)).toBe(true);
		expect(cfgRetryEnabled.get(settings)).toBe(true);
		expect(settings.getGlobalSettings()).toMatchObject({ compaction: { enabled: true }, retry: { enabled: true } });
		expect(await Bun.file(configPath).text()).toContain("enabled: true");
	});

	it.each([
		{ label: "configured long retention", retention: "long", minutes: 54 },
		{ label: "explicit per-request short over long setting", retention: "long", request: "short", minutes: 4.5 },
		// `auto` leaves retention unset so PI_CACHE_RETENTION stays authoritative.
		{ label: "auto deferring to PI_CACHE_RETENTION", retention: "auto", env: "long", minutes: 54 },
		{ label: "retention none never replays", retention: "none", minutes: null },
	] as const)("schedules Converse warming: $label", async ({ retention, request, env, minutes }) => {
		const savedEnv = process.env.PI_CACHE_RETENTION;
		if (env) process.env.PI_CACHE_RETENTION = env;
		try {
			vi.useFakeTimers();
			session.agent.setModel(converseModel);
			cfgProvidersCacheRetention.override(settings, retention);

			session.startCacheWarming(converseModel, { messages: [] }, request ? { cacheRetention: request } : {});

			if (minutes === null) {
				expect(warmer.status).toMatchObject({ state: "inactive", reason: "request disabled prompt caching" });
				vi.advanceTimersByTime(60 * 60_000);
				await Promise.resolve();
				expect(refreshCount).toBe(0);
			} else {
				expect(warmer.status.state).toBe("scheduled");
				expect(warmer.status.nextWarmAt! - Date.now()).toBe(minutes * 60_000);
			}
		} finally {
			if (savedEnv === undefined) delete process.env.PI_CACHE_RETENTION;
			else process.env.PI_CACHE_RETENTION = savedEnv;
		}
	});

	it("disabling cache warming cancels the live timer through the settings override", async () => {
		vi.useFakeTimers();
		warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "short" } }, () => undefined);
		session.setCacheWarmingMode("off");
		expect(warmer.status).toMatchObject({ state: "inactive", reason: "cache warming disabled" });
		vi.advanceTimersByTime(2_000);
		await flushMicrotasks();
		expect(refreshCount).toBe(0);
	});

	it("emits the persisted cache-warm usage so event consumers can reconcile session costs", async () => {
		vi.useFakeTimers();
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => events.push(event));
		warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "short" } }, () => undefined);
		vi.advanceTimersByTime(1_000);
		await flushMicrotasks();
		const entries = session.sessionManager.getEntries().filter(entry => entry.type === "model_usage");
		expect(entries).toHaveLength(1);
		expect(entries[0]?.purpose).toBe("cache-warm");
		const base = { phase: "streaming", method: "prewarm", provider: model.provider, model: model.id } as const;
		expect(events).toEqual([
			{ type: "cache_warming_start", ...base },
			{ type: "cache_warming_end", ...base, outcome: "hit", usage: entries[0]?.usage },
		]);
	});

	it("counts a refresh in the session's totals after /fresh gives the provider a new session id", async () => {
		vi.useFakeTimers();
		session.freshSession();
		expect(session.sessionId).not.toBe(session.sessionManager.getSessionId());
		warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "short" } }, () => undefined);
		vi.advanceTimersByTime(1_000);
		await flushMicrotasks();
		expect(session.sessionManager.getEntries().filter(entry => entry.type === "model_usage")).toHaveLength(1);
		expect(session.sessionManager.getUsageStatistics()).toMatchObject({ cacheRead: 100_000, aiuNano: 400_000_000 });
	});

	it("keeps a refresh still in flight across /new out of the new session's totals and its end event", async () => {
		vi.useFakeTimers();
		const events: AgentSessionEvent[] = [];
		session.subscribe(event => events.push(event));
		const held = Promise.withResolvers<void>();
		reply = held.promise;
		warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "short" } }, () => undefined);
		vi.advanceTimersByTime(1_000);
		await flushMicrotasks();
		expect(refreshCount).toBe(1);
		vi.useRealTimers();
		await session.newSession();
		held.resolve();
		await flushMicrotasks();
		expect(session.sessionManager.getUsageStatistics()).toMatchObject({ cacheRead: 0, aiuNano: 0 });
		// Event usage is what the totals already include, so an unrecorded refresh reports none.
		const end = events.find(event => event.type === "cache_warming_end");
		expect(end).toMatchObject({ outcome: "hit" });
		expect(end).not.toHaveProperty("usage");
	});

	it.each([
		{ name: "the session forks", change: () => session.fork() },
		{
			name: "a write conflict moves the session to a new file",
			// Another program replaced the file, so the next rewrite continues the conversation in a new one.
			change: async () => {
				await Bun.write(session.sessionManager.getSessionFile()!, "not this session");
				await session.sessionManager.rewriteEntries();
			},
		},
	])("counts a refresh still in flight when $name", async ({ change }) => {
		const { sessionManager } = session;
		sessionManager.appendMessage({ role: "user", content: "hi", timestamp: Date.now() });
		await sessionManager.ensureOnDisk();
		const sentFrom = sessionManager.getSessionId();
		vi.useFakeTimers();
		const held = Promise.withResolvers<void>();
		reply = held.promise;
		warmer.start({ model, context: { messages: [] }, options: { cacheRetention: "short" } }, () => undefined);
		vi.advanceTimersByTime(1_000);
		await flushMicrotasks();
		expect(refreshCount).toBe(1);
		vi.useRealTimers();
		await change();
		expect(sessionManager.getSessionId()).not.toBe(sentFrom);
		held.resolve();
		await flushMicrotasks();
		expect(sessionManager.getUsageStatistics()).toMatchObject({ cacheRead: 100_000, aiuNano: 400_000_000 });
	});
});

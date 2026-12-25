/**
 * Usage-aware fallback with a saved reset, for Claude and Codex. A fake service
 * answers usage, reset listing and redemption, so the real usage cache, planners
 * and redemption code run and every spend is counted.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Model } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ExtensionRuntime } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import { ExtensionRunner } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/runner";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	type CodexAutoRedeemCoordinator,
	createCodexAutoRedeemCoordinator,
} from "@oh-my-pi/pi-coding-agent/session/codex-auto-reset";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getTestModel } from "./helpers/model-fixtures";

type Provider = "anthropic" | "openai-codex";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const USAGE_LIMIT_ERROR =
	'429 {"type":"error","error":{"type":"rate_limit_error","message":"usage_limit_reached"}} retry-after-ms=259200000';
const PROVIDERS: Provider[] = ["anthropic", "openai-codex"];

const FULL = ["five_hour", "seven_day", "seven_day_overage_included"];
const FABLE_ONLY = ["five_hour", "seven_day_overage_included"];

interface FakeAccount {
	/** Percent used of the weekly, 5h and Claude Fable limits. */
	weekly: number;
	fiveHour: number;
	fable: number;
	weeklyResetsInMs: number;
	resets: number;
	resetExpiresInMs: number;
	/** Claude's windows the offered grant clears, and those a second banked grant clears. */
	clears: string[];
	otherClears?: string[];
	/** The service refuses the redemption. */
	refuses: boolean;
	/** The service lets a reset be spent before any limit is used up. */
	acceptsAnytime: boolean;
	/** The saved-reset list fails to load. */
	listingFails: boolean;
	/** Codex keeps answering past the plan limit, billed to paid credits. */
	paidCredits: boolean;
	redeemed: number;
}

/** Answers both providers' usage, reset listing and redemption endpoints for accounts named by their bearer token. */
class FakeService {
	readonly accounts = new Map<string, FakeAccount>();

	add(name: string, state: Partial<FakeAccount> = {}): FakeAccount {
		const account: FakeAccount = {
			weekly: 10,
			fiveHour: 20,
			fable: 0,
			weeklyResetsInMs: 3 * DAY,
			resets: 1,
			resetExpiresInMs: 10 * DAY,
			clears: FULL,
			refuses: false,
			acceptsAnytime: false,
			listingFails: false,
			paidCredits: false,
			redeemed: 0,
			...state,
		};
		this.accounts.set(name, account);
		return account;
	}

	readonly fetch = (async (input: string | URL | Request, init?: RequestInit) => {
		const url = new URL(input instanceof Request ? input.url : String(input));
		const token = new Headers(init?.headers).get("authorization")?.replace("Bearer access-", "") ?? "";
		const account = this.accounts.get(token);
		if (!account) return new Response("unauthorized", { status: 401 });
		if (url.pathname.endsWith("/oauth/usage")) {
			// Claude lists saved resets on the usage endpoint, behind a query.
			if (account.listingFails && url.search) return new Response("unavailable", { status: 500 });
			return Response.json(this.#claudeUsage(account));
		}
		if (url.pathname.endsWith("/reset_rate_limits")) {
			if (!this.#redeem(account)) return Response.json({ result: "refused" }, { status: 409 });
			return Response.json({ result: "reset", resets_left: account.resets, cleared: account.clears });
		}
		if (url.pathname.endsWith("/wham/usage")) return Response.json(this.#codexUsage(account));
		if (url.pathname.endsWith("/rate-limit-reset-credits/consume")) {
			return Response.json({ code: this.#redeem(account) ? "reset" : "rejected" });
		}
		if (url.pathname.endsWith("/rate-limit-reset-credits")) {
			if (account.listingFails) return new Response("unavailable", { status: 500 });
			return Response.json({ available_count: account.resets, credits: this.#codexCredits(account) });
		}
		return new Response("not found", { status: 404 });
	}) as typeof fetch;

	#redeem(account: FakeAccount): boolean {
		if (account.refuses || account.resets < 1) return false;
		if (account.weekly < 100 && !account.acceptsAnytime) return false;
		account.redeemed++;
		account.resets--;
		account.weekly = 0;
		return true;
	}

	/** As Claude reports it: a grant that needs a used-up limit is unusable, and none is offered, until one is. */
	#claudeUsage(account: FakeAccount) {
		const atLimit = account.weekly >= 100;
		const usable = (atLimit || account.acceptsAnytime) && account.resets > 0;
		const weeklyReset = new Date(Date.now() + account.weeklyResetsInMs).toISOString();
		const grant = (id: string, clears: string[]) => ({
			id,
			label: "Saved reset",
			resets_total: 1,
			resets_left: account.resets,
			starts_at: new Date(Date.now() - DAY).toISOString(),
			ends_at: new Date(Date.now() + account.resetExpiresInMs).toISOString(),
			clears,
			paused: false,
			usable_now: usable && id === "grant-1",
			use_requires_limit: !account.acceptsAnytime,
			percent_used: { seven_day: account.weekly },
			blocking: atLimit ? ["seven_day"] : [],
		});
		return {
			five_hour: { utilization: account.fiveHour, resets_at: new Date(Date.now() + 2 * HOUR).toISOString() },
			seven_day: { utilization: account.weekly, resets_at: weeklyReset },
			limits: [
				{
					kind: "weekly_scoped",
					percent: account.fable,
					resets_at: weeklyReset,
					scope: { model: { display_name: "Fable" } },
				},
			],
			cedar_ember: {
				eligible: true,
				at_limit: atLimit,
				exhausted: atLimit ? ["seven_day"] : [],
				next_grant_id: usable ? "grant-1" : null,
				grants: [
					grant("grant-1", account.clears),
					...(account.otherClears ? [grant("grant-2", account.otherClears)] : []),
				],
			},
			juniper_tide: { eligible: false, in_experiment: false, available: false, arm: "control" },
		};
	}

	#codexUsage(account: FakeAccount) {
		const window = (used: number, seconds: number, resetsInMs: number) => ({
			used_percent: used,
			limit_window_seconds: seconds,
			reset_at: Math.round((Date.now() + resetsInMs) / 1000),
		});
		return {
			plan_type: "plus",
			rate_limit: {
				allowed: account.weekly < 100,
				limit_reached: account.weekly >= 100,
				primary_window: window(account.fiveHour, 5 * 3600, 2 * HOUR),
				secondary_window: window(account.weekly, 7 * 24 * 3600, account.weeklyResetsInMs),
			},
			rate_limit_reset_credits: { available_count: account.resets },
			...(account.paidCredits ? { credits: { has_credits: true, balance: "50" } } : {}),
		};
	}

	#codexCredits(account: FakeAccount) {
		return Array.from({ length: account.resets }, (_, index) => ({
			id: `credit-${index}`,
			status: "available",
			granted_at: new Date(Date.now() - DAY).toISOString(),
			expires_at: new Date(Date.now() + account.resetExpiresInMs).toISOString(),
		}));
	}
}

interface SessionSetup {
	settings?: Record<string, unknown>;
	/** Answer to the switch question; without it the session has no one to ask. */
	switchAnswer?: boolean;
	/** Answer to the reset consent prompt, or `pending` to leave it open; without it the session has no prompt UI. */
	consent?: string;
	fallback?: boolean;
	/** Runs a Claude Fable model, which has its own weekly limit. */
	fableModel?: boolean;
	/** Shares another session's coordinator, as sessions of one process do. */
	coordinator?: CodexAutoRedeemCoordinator;
}

describe("usage-aware fallback with a saved reset", () => {
	let service: FakeService;
	let tempDir: TempDir;
	let cleanups: (() => unknown)[];

	beforeEach(() => {
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		service = new FakeService();
		tempDir = TempDir.createSync("pi-fallback-reset-");
		cleanups = [];
	});

	afterEach(async () => {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
		tempDir.removeSync();
		vi.restoreAllMocks();
	});

	async function openStorage(provider: Provider, names: string[]) {
		const storage = await AuthStorage.create(":memory:", { usageFetch: service.fetch });
		cleanups.push(() => storage.close());
		storage.keys.setRuntime("openai", "fallback-key");
		await storage.credentials.set(
			provider,
			names.map(name => ({
				type: "oauth" as const,
				access: `access-${name}`,
				refresh: `refresh-${name}`,
				expires: Date.now() + DAY,
				accountId: `acct-${name}`,
				email: `${name}@example.com`,
				orgId: `org-${name}`,
			})),
		);
		return storage;
	}

	function models(provider: Provider, fable = false) {
		const claude = fable ? "claude-fable-5" : "claude-sonnet-4-5";
		return {
			primary:
				provider === "anthropic"
					? getTestModel("anthropic", candidate => candidate.id === claude)
					: getTestModel("openai-codex", candidate => !candidate.id.includes("-spark")),
			backup: getTestModel("openai"),
		};
	}

	const selector = (model: Model) => `${model.provider}/${model.id}`;

	function resetSettings(provider: Provider, mode: "yes" | "no" | "unset", extra: Record<string, unknown> = {}) {
		const group = provider === "anthropic" ? "claudeResets" : "codexResets";
		const entries = Object.entries(extra).map(([key, value]) => [`${group}.${key}`, value]);
		return { [`${group}.autoRedeem5h`]: mode, [`${group}.autoRedeemWeekly`]: mode, ...Object.fromEntries(entries) };
	}

	function settingsFor(provider: Provider, setup: SessionSetup) {
		const { primary, backup } = models(provider, setup.fableModel);
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": 100,
			"retry.maxRetries": 1,
			"retry.usageAwareFallback": true,
			"retry.usageReservePct": 10,
			"claudeResets.salvageHorizonHours": 0,
			"codexResets.salvageHorizonHours": 0,
			...resetSettings(provider, "yes"),
			...(setup.fallback === false ? {} : { "retry.fallbackChains": { default: [selector(backup)] } }),
			...setup.settings,
		});
		settings.setModelRole("default", selector(primary));
		return settings;
	}

	/** Requests answer with the model that served them; the primary fails while its account is used up. */
	function respondAs(calls: string[], provider: Provider) {
		const mock = createMockModel();
		return ((model, context, options) => {
			calls.push(selector(model));
			const usedUp =
				model.provider === provider &&
				[...service.accounts.values()].every(account => account.weekly >= 100 && !account.paidCredits);
			mock.push(usedUp ? { throw: USAGE_LIMIT_ERROR } : { content: ["done"], stopReason: "stop" });
			return mock.stream(model, context, options);
		}) as NonNullable<ConstructorParameters<typeof Agent>[0]>["streamFn"];
	}

	async function start(provider: Provider, setup: SessionSetup = {}) {
		const storage = await openStorage(provider, [...service.accounts.keys()]);
		const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true });
		const { primary, backup } = models(provider, setup.fableModel);
		const settings = settingsFor(provider, setup);
		const calls: string[] = [];
		const agent = new Agent({
			getApiKey: () => "test-key",
			initialState: { model: primary, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: respondAs(calls, provider),
		});
		const sessionManager = SessionManager.inMemory();
		cleanups.push(() => sessionManager.close());
		const coordinator = setup.coordinator ?? createCodexAutoRedeemCoordinator();
		const asked = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<string | undefined>();
		coordinator.resetLockPath = `${tempDir.path()}/agent.db`;
		let extensionRunner: ExtensionRunner | undefined;
		const consentQuestions: string[] = [];
		if (setup.consent !== undefined) {
			extensionRunner = new ExtensionRunner([], new ExtensionRuntime(), tempDir.path(), sessionManager, registry);
			vi.spyOn(extensionRunner, "hasUI").mockReturnValue(true);
			vi.spyOn(extensionRunner.getUIContext(), "select").mockImplementation((question, _options, dialog) => {
				consentQuestions.push(question);
				asked.resolve();
				if (setup.consent !== "pending") return Promise.resolve(setup.consent);
				dialog?.signal?.addEventListener("abort", () => answered.resolve(undefined));
				return answered.promise;
			});
		}
		const session = new AgentSession({
			agent,
			sessionManager,
			settings,
			modelRegistry: registry,
			codexResetCoordinator: coordinator,
			extensionRunner,
		});
		cleanups.push(() => session.dispose());
		const switchQuestions: string[] = [];
		if (setup.switchAnswer !== undefined) {
			session.setUsageFallbackConfirmer(async ({ to }) => {
				switchQuestions.push(to);
				return setup.switchAnswer === true;
			});
		}
		const run = async () => {
			await session.prompt("hello");
			await session.waitForIdle();
		};
		/** Changes the account's usage as the next report shows it. */
		const use = async (account: FakeAccount, weekly: number) => {
			account.weekly = weekly;
			await storage.usage.invalidate(provider);
			await storage.usage.reports({ provider, baseUrlResolver: () => primary.baseUrl });
		};
		await storage.usage.reports({ provider, baseUrlResolver: () => primary.baseUrl });
		return {
			session,
			storage,
			calls,
			switchQuestions,
			consentQuestions,
			run,
			use,
			coordinator,
			/** Settles once the reset consent prompt opens. */
			asked: asked.promise,
			/** Answers a `pending` consent prompt. */
			answer: answered.resolve,
			/** The key the session's next request to the primary would use. */
			key: () => registry.getApiKey(primary, session.sessionId),
			primary: selector(primary),
			backup: selector(backup),
		};
	}

	describe.each(PROVIDERS)("%s", provider => {
		it("stays on a low model without asking, switching or spending", async () => {
			const account = service.add("one", { weekly: 98 });
			const s = await start(provider, { switchAnswer: true });
			await s.run();
			expect(s.calls).toEqual([s.primary]);
			expect(s.switchQuestions).toEqual([]);
			expect(account.redeemed).toBe(0);
		});

		it.each([{ "retry.usageReservePolicy": "confirm" }, { "retry.usageReservePolicy": "auto" }])(
			"keeps a low model in a session nobody can answer (%o)",
			async settings => {
				const account = service.add("one", { weekly: 98 });
				const s = await start(provider, { settings });
				await s.run();
				expect(s.calls).toEqual([s.primary]);
				expect(account.redeemed).toBe(0);
			},
		);

		it("spends one reset when the quota runs out before a request, and stays for the next one", async () => {
			const account = service.add("one", { weekly: 100, resets: 2 });
			const s = await start(provider);
			await s.run();
			await s.run();
			expect(s.calls).toEqual([s.primary, s.primary]);
			expect(account).toMatchObject({ redeemed: 1, resets: 1 });
		});

		it("falls back when the reset is refused", async () => {
			const account = service.add("one", { weekly: 100, refuses: true });
			const s = await start(provider);
			await s.run();
			expect(s.calls).toEqual([s.backup]);
			expect(account.redeemed).toBe(0);
		});

		it("falls back when the list of saved resets fails to load", async () => {
			const account = service.add("one", { weekly: 100 });
			const s = await start(provider);
			account.listingFails = true;
			await s.run();
			expect(s.calls).toEqual([s.backup]);
			expect(account.redeemed).toBe(0);
		});

		it.each<[string, Partial<FakeAccount>, Record<string, unknown>]>([
			["automatic resets are off", {}, resetSettings(provider, "no")],
			["resets need consent", {}, resetSettings(provider, "unset")],
			["the limit clears by itself soon", { weeklyResetsInMs: HOUR / 2 }, {}],
			["the last reset is kept back", {}, resetSettings(provider, "yes", { keepCredits: 1 })],
			["no reset is left", { resets: 0 }, {}],
			["the reset has expired", { resetExpiresInMs: -HOUR }, {}],
		])("still asks at the reserve when %s", async (_reason, state, settings) => {
			const account = service.add("one", { weekly: 98, ...state });
			const s = await start(provider, { switchAnswer: true, settings });
			await s.run();
			expect(s.switchQuestions).toHaveLength(1);
			expect(s.calls).toEqual([s.backup]);
			expect(account.redeemed).toBe(0);
		});

		it("never spends used-up quota's reset when automatic resets are off", async () => {
			const account = service.add("one", { weekly: 100 });
			const s = await start(provider, { settings: resetSettings(provider, "no") });
			await s.run();
			expect(s.calls).toEqual([s.backup]);
			expect(account.redeemed).toBe(0);
		});

		it("asks about the reset once the quota runs out, even after a declined switch", async () => {
			const account = service.add("one", { weekly: 98 });
			const s = await start(provider, {
				switchAnswer: false,
				consent: "Redeem once",
				settings: resetSettings(provider, "unset"),
			});
			await s.run();
			expect(s.switchQuestions).toHaveLength(1);
			expect(s.consentQuestions).toEqual([]);
			await s.use(account, 100);
			await s.run();
			expect(s.consentQuestions).toHaveLength(1);
			expect(s.calls).toEqual([s.primary, s.primary]);
			expect(account.redeemed).toBe(1);
		});

		it.each([["Not now"], [undefined]])("falls back without spending when consent is %s", async consent => {
			const account = service.add("one", { weekly: 100 });
			const s = await start(provider, { consent, settings: resetSettings(provider, "unset") });
			await s.run();
			expect(s.calls).toEqual([s.backup]);
			expect(account.redeemed).toBe(0);
		});

		it("uses the reset after a failed request when there is no fallback model", async () => {
			const account = service.add("one", { weekly: 98 });
			const s = await start(provider, { fallback: false });
			await s.run();
			await s.use(account, 100);
			await s.run();
			expect(new Set(s.calls)).toEqual(new Set([s.primary]));
			expect(account.redeemed).toBe(1);
			expect(s.session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
		});

		it("counts only resets on accounts the session may use", async () => {
			const own = service.add("own", { weekly: 98, resets: 0 });
			const other = service.add("other", { weekly: 98 });
			const s = await start(provider);
			s.storage.sessions.restrict(provider, s.session.sessionId, ["email:own@example.com|org:org-own"]);
			await s.run();
			expect(s.calls).toEqual([s.backup]);
			expect([own.redeemed, other.redeemed]).toEqual([0, 0]);
		});

		it("moves to the restored account when the reset belongs to another one", async () => {
			service.add("spent", { weekly: 100, resets: 0 });
			const banked = service.add("banked", { weekly: 100 });
			const s = await start(provider);
			expect(await s.key()).toBe("access-spent");
			await s.run();
			expect(s.calls).toEqual([s.primary]);
			expect(banked.redeemed).toBe(1);
			expect(await s.key()).toBe("access-banked");
		});

		it("spends one reset when two processes reach the limit together", async () => {
			const account = service.add("one", { weekly: 100, resets: 2 });
			const first = await start(provider);
			const second = await start(provider);
			await Promise.all([first.run(), second.run()]);
			expect(account.redeemed).toBe(1);
			expect([...first.calls, ...second.calls]).toEqual([first.primary, first.primary]);
		});

		it("finds the account for a new chat's first request when an API key is also in the environment", async () => {
			vi.spyOn(envApiKey, "getEnvApiKey").mockImplementation(name => (name === provider ? "env-key" : undefined));
			const account = service.add("one", { weekly: 100 });
			const s = await start(provider);
			await s.run();
			expect(s.calls).toEqual([s.primary]);
			expect(account.redeemed).toBe(1);
		});

		it("spends nothing on usage that another client already restored", async () => {
			const account = service.add("one", { weekly: 100, resets: 2, acceptsAnytime: true });
			const s = await start(provider);
			account.weekly = 5;
			await s.run();
			expect(account.redeemed).toBe(0);
		});

		it("asks at the reserve when the limit that may run out first needs its own consent", async () => {
			service.add("one", { fiveHour: 95, weekly: 91 });
			const group = provider === "anthropic" ? "claudeResets" : "codexResets";
			const s = await start(provider, { switchAnswer: true, settings: { [`${group}.autoRedeem5h`]: "no" } });
			await s.run();
			expect(s.switchQuestions).toHaveLength(1);
		});

		it("does not take an expiring reset on another account for a restored one", async () => {
			service.add("own", { weekly: 100, resets: 0 });
			const other = service.add("other", { weekly: 100, resetExpiresInMs: 2 * HOUR });
			const s = await start(provider, { settings: resetSettings(provider, "yes", { salvageHorizonHours: 12 }) });
			s.storage.sessions.restrict(provider, s.session.sessionId, ["email:own@example.com|org:org-own"]);
			await s.run();
			expect(s.calls).toEqual([s.backup]);
			expect(other.redeemed).toBe(0);
		});

		it("stops at once when aborted during the reset question, and spends nothing", async () => {
			const account = service.add("one", { weekly: 100 });
			const s = await start(provider, { consent: "pending", settings: resetSettings(provider, "unset") });
			const running = s.run();
			await s.asked;
			await s.session.abort();
			await running;
			expect(s.calls).toEqual([]);
			expect(account.redeemed).toBe(0);
		});

		it.each([
			["before a request", true],
			["after a failed one", false],
		])("does not make a session nobody can answer wait for a question asked %s", async (_when, fallback) => {
			const account = service.add("one", { weekly: 100 });
			const settings = resetSettings(provider, "unset");
			const first = await start(provider, { consent: "pending", settings, fallback });
			const second = await start(provider, { settings, coordinator: first.coordinator });
			const running = first.run();
			await first.asked;
			await second.run();
			expect(second.calls).toEqual([second.backup]);
			first.answer("Not now");
			await running;
			expect(account.redeemed).toBe(0);
		});

		it("still redeems after a failed request that joined another session's miss", async () => {
			const account = service.add("one", { weekly: 100 });
			const s = await start(provider, { fallback: false });
			const { inFlightByAccount } = s.coordinator;
			const get = inFlightByAccount.get.bind(inFlightByAccount);
			vi.spyOn(inFlightByAccount, "get")
				.mockImplementation(get)
				.mockImplementationOnce(() => Promise.resolve({ restored: false, beforeRequest: true }));
			await s.run();
			expect(account.redeemed).toBe(1);
			expect(new Set(s.calls)).toEqual(new Set([s.primary]));
		});

		describe("with the fail-closed policy", () => {
			const failClosed = { "retry.usageReservePolicy": "fail-closed" };

			it("still blocks at the reserve", async () => {
				const account = service.add("one", { weekly: 98 });
				const s = await start(provider, { settings: failClosed });
				await expect(s.run()).rejects.toThrow("reserve policy is fail-closed");
				expect(s.calls).toEqual([]);
				expect(account.redeemed).toBe(0);
			});

			it("spends the reset once the quota is used up, and blocks without one", async () => {
				const account = service.add("one", { weekly: 100 });
				const s = await start(provider, { settings: failClosed });
				await s.run();
				expect(s.calls).toEqual([s.primary]);
				expect(account.redeemed).toBe(1);
				await s.use(account, 100);
				await expect(s.run()).rejects.toThrow("reserve policy is fail-closed");
				expect(s.calls).toEqual([s.primary]);
			});
		});

		describe("when a subagent starts", () => {
			async function startSubagent(
				settings: Record<string, unknown> = {},
				fallbackRole: string | null = "subagent:test",
			) {
				const storage = await openStorage(provider, [...service.accounts.keys()]);
				const registry = new ModelRegistry(storage, undefined, { ignoreLocalModelConfig: true });
				const { primary, backup } = models(provider);
				await storage.usage.reports({ provider, baseUrlResolver: () => primary.baseUrl });
				const sessionManager = SessionManager.inMemory();
				const { session } = await createAgentSession({
					cwd: tempDir.path(),
					agentDir: tempDir.path(),
					authStorage: storage,
					modelRegistry: registry,
					settings: settingsFor(provider, { settings }),
					sessionManager,
					modelPattern: [selector(primary), selector(backup)],
					modelPatternFallbackRole: fallbackRole ?? undefined,
					hasUI: false,
					disableExtensionDiscovery: true,
					enableMCP: false,
					enableLsp: false,
					skills: [],
					rules: [],
					contextFiles: [],
					toolNames: [],
				});
				cleanups.push(() => session.dispose());
				return { model: selector(session.model!), primary: selector(primary), backup: selector(backup) };
			}

			it.each([98, 100])("keeps its model at %i%% used", async weekly => {
				const account = service.add("one", { weekly });
				const started = await startSubagent();
				expect(started.model).toBe(started.primary);
				expect(account.redeemed).toBe(0);
			});

			it.each([98, 100])("starts on the fallback at %i%% used without a usable reset", async weekly => {
				service.add("one", { weekly, resets: 0 });
				const started = await startSubagent();
				expect(started.model).toBe(started.backup);
			});

			it("starts on the fallback at 100% used when nobody can consent", async () => {
				service.add("one", { weekly: 100 });
				const started = await startSubagent(resetSettings(provider, "unset"));
				expect(started.model).toBe(started.backup);
			});

			it("starts on the next model in the list when it could not fall back later", async () => {
				service.add("one", { weekly: 98 });
				const started = await startSubagent({ "retry.fallbackChains": {} }, null);
				expect(started.model).toBe(started.backup);
			});
		});
	});

	it("asks before spending paid Codex credits, though a reset is saved", async () => {
		const account = service.add("one", { weekly: 100, paidCredits: true });
		const s = await start("openai-codex", { switchAnswer: true });
		await s.run();
		expect(s.switchQuestions).toHaveLength(1);
		expect(s.calls).toEqual([s.backup]);
		expect(account.redeemed).toBe(0);
	});

	it("asks when one low Codex account has a reset but another would spend paid credits", async () => {
		service.add("credits", { weekly: 100, resets: 0, paidCredits: true });
		service.add("low", { weekly: 98 });
		const s = await start("openai-codex", { switchAnswer: true });
		await s.run();
		expect(s.switchQuestions).toHaveLength(1);
		expect(s.calls).toEqual([s.backup]);
	});

	it("does not count a Fable-only Claude reset toward a low weekly limit", async () => {
		const account = service.add("one", { weekly: 98, clears: FABLE_ONLY });
		const s = await start("anthropic", { settings: { "claudeResets.autoRedeemFable": "yes" } });
		await s.run();
		expect(s.calls).toEqual([s.backup]);
		expect(account.redeemed).toBe(0);
	});

	it("answers from the last usage reports when a refresh hangs", async () => {
		service.add("one", { weekly: 98 });
		const s = await start("anthropic");
		await s.run();
		vi.spyOn(s.storage.usage, "reports").mockImplementation(() => new Promise(() => {}));
		await s.run();
		expect(s.calls).toEqual([s.primary, s.primary]);
	});

	it.each<[string, string[] | undefined, string[]]>([
		["keeps a low Fable model with a Fable-only Claude reset", undefined, []],
		["asks when Claude could offer a wider reset than a low Fable limit needs", FULL, ["asked"]],
	])("%s", async (_name, otherClears, asked) => {
		service.add("one", { fable: 98, clears: FABLE_ONLY, otherClears });
		const s = await start("anthropic", {
			fableModel: true,
			switchAnswer: true,
			settings: { "claudeResets.autoRedeemFable": "yes" },
		});
		await s.run();
		expect(s.switchQuestions).toHaveLength(asked.length);
		expect(s.calls).toEqual([asked.length > 0 ? s.backup : s.primary]);
	});
});

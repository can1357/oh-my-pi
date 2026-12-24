import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { AuthStorageOptions, SimpleStreamOptions, UsageProvider } from "@oh-my-pi/pi-ai";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { createMockModel, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { opencodeGoUsageProvider } from "@oh-my-pi/pi-ai/usage/opencode-go";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { TempDir } from "@oh-my-pi/pi-utils";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";
import { bundled, lastAssistant, recordEvents, sel, turn } from "./helpers/retry-fallback-harness";

const PROVIDER = "opencode-go";
const KEY = "opencode-go-usage-key";
const SESSION = "early-reset-session";
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const QUOTA_ERROR = "429 quota exceeded for this account";
const OTHER_KEY = "opencode-go-second-key";
/** A request listed with this is answered by a successful turn without output. */
const EMPTY_STOP = "empty-stop";

interface Window {
	limited: boolean;
	resetsAtMs: number;
	/** The window is reported without any reset stamp. */
	untimed?: boolean;
}

interface RunOptions {
	waitForUsageReset?: boolean;
	maxRetries?: number;
	/** Sign in a second account while the first early wait runs. */
	loginDuringWait?: boolean;
}

/** The bearer the provider stream was called with. */
function keyOf(options: SimpleStreamOptions | undefined): string {
	const apiKey = options?.apiKey;
	const resolved = typeof apiKey === "function" ? apiKey({ lastChance: false, error: undefined }) : apiKey;
	const bearer =
		typeof resolved === "string" ? resolved : resolved && "apiKey" in resolved ? resolved.apiKey : undefined;
	if (typeof bearer !== "string") throw new Error("Expected API key to be resolved before streaming");
	return bearer;
}

describe("usage-limit wait with several exhausted windows", () => {
	const disposers: (() => unknown)[] = [];

	afterEach(async () => {
		for (const dispose of disposers.splice(0).reverse()) await dispose();
		vi.restoreAllMocks();
	});

	/**
	 * One OpenCode Go key whose usage endpoint reports `report(now - start)`; the
	 * first provider requests are refused: `refusals` of them with a hintless usage
	 * limit, or one per listed error message or `EMPTY_STOP`.
	 */
	async function run(
		report: (start: number) => { rolling: Window; weekly: Window },
		refusals: number | readonly string[],
		{ waitForUsageReset = true, maxRetries = 1, loginDuringWait = false }: RunOptions = {},
	) {
		const errors = typeof refusals === "number" ? Array<string>(refusals).fill(QUOTA_ERROR) : refusals;
		vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
		// Clock first: the report's reset stamps must be on the advancing clock.
		mockSchedulerWaitWithClock();
		const start = Date.now();
		const tempDir = TempDir.createSync("pi-early-reset-");
		disposers.push(() => tempDir.removeSync());
		const window = ({ limited, resetsAtMs }: Window) => ({
			status: limited ? "rate-limited" : "ok",
			percent: limited ? 100 : 12,
			resetsAt: new Date(resetsAtMs).toISOString(),
		});
		// OpenCode Go drops a window without a reset stamp, so untimed ones are stripped after parsing.
		const usageProvider: UsageProvider = {
			...opencodeGoUsageProvider,
			fetchUsage: async (params, context) => {
				const parsed = await opencodeGoUsageProvider.fetchUsage(params, context);
				if (parsed && report(start).rolling.untimed) {
					for (const limit of parsed.limits) {
						if (limit.id.startsWith("rolling")) delete limit.window?.resetsAt;
					}
				}
				return parsed;
			},
		};
		const respond = async (_input: string | URL | Request, init?: RequestInit) => {
			// The account signed in during a wait still has quota.
			const fresh = new Headers(init?.headers).get("authorization")?.includes(OTHER_KEY) === true;
			const healthy = { limited: false, resetsAtMs: start + HOUR };
			const { rolling, weekly } = fresh ? { rolling: healthy, weekly: healthy } : report(start);
			return Response.json({
				usage: {
					rolling: window(rolling),
					weekly: window(weekly),
					monthly: window({ limited: false, resetsAtMs: start + 30 * DAY }),
				},
			});
		};
		const options: AuthStorageOptions = {
			usageProviderResolver: provider => (provider === PROVIDER ? usageProvider : undefined),
			usageFetch: Object.assign(respond, { preconnect: fetch.preconnect }),
		};
		const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), options);
		disposers.push(() => storage.close());
		await storage.credentials.reload();
		await storage.credentials.set(PROVIDER, [{ type: "api_key", key: KEY }]);
		const registry = new ModelRegistry(storage, path.join(tempDir.path(), "models.yml"));

		const model = bundled("opencode-go/deepseek-v4-flash");
		const mock = createMockModel({ id: model.id, provider: model.provider });
		const times: number[] = [];
		const keys: string[] = [];
		const blockedUntil: (number | undefined)[] = [];
		const agent: Agent = new Agent({
			getApiKey: target => registry.resolver(target, SESSION),
			sessionId: SESSION,
			initialState: { model, systemPrompt: ["Test"], tools: [], messages: [] },
			streamFn: (target, context, streamOptions) => {
				times.push(Date.now() - start);
				keys.push(keyOf(streamOptions));
				blockedUntil.push(storage.limits.credentialBlocks(PROVIDER, SESSION, model.id)[0]?.blockedUntilMs);
				const error = errors[times.length - 1];
				const reply: MockResponse =
					error === undefined
						? { content: ["resumed"] }
						: error === EMPTY_STOP
							? { content: [] }
							: { throw: error };
				mock.push(reply);
				return mock.stream(target, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": waitForUsageReset ? 100 : 0,
			"retry.maxRetries": maxRetries,
			"retry.modelFallback": false,
			"retry.waitForUsageReset": waitForUsageReset,
		});
		settings.setModelRole("default", sel(model));
		const session = new AgentSession({
			agent,
			sessionManager: SessionManager.inMemory(),
			settings,
			modelRegistry: registry,
			providerSessionId: SESSION,
		});
		disposers.push(() => session.dispose());
		const events = recordEvents(session);
		if (loginDuringWait) {
			let signedIn = false;
			session.subscribe(async event => {
				if (event.type !== "auto_retry_start" || signedIn) return;
				signedIn = true;
				await storage.credentials.upsert(PROVIDER, { type: "api_key", key: OTHER_KEY });
			});
		}
		await turn(session, "Go");
		const delays = events("auto_retry_start").map(event => event.delayMs);
		return { session, events, times, keys, delays, blockedUntil, start };
	}

	/** Asserts `actual` is within a few real seconds of `expected` on the mocked clock. */
	function expectNear(actual: number, expected: number) {
		expect(actual).toBeGreaterThan(expected - 5_000);
		expect(actual).toBeLessThan(expected + 5_000);
	}

	it("retries at the short window's reset and leaves the shared block at the long one", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			1,
		);

		expect(result.keys).toEqual([KEY, KEY]);
		expectNear(result.times[1], HOUR);
		expect(result.delays).toHaveLength(1);
		expectNear(result.delays[0], HOUR);
		expectNear(result.blockedUntil[1]! - result.start, 3 * DAY);
		expect(lastAssistant(result.session).content).toEqual([{ type: "text", text: "resumed" }]);
	});

	it("waits for the next reset after a refused early attempt without spending the retry budget", async () => {
		const result = await run(
			start => ({
				rolling: { limited: Date.now() < start + HOUR, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			2,
		);

		expect(result.times).toHaveLength(3);
		expectNear(result.times[1], HOUR);
		expectNear(result.times[2], 3 * DAY);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
	});

	it("tries an imminent reset no sooner than 60s, then falls back to the full block on a stale report", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + 3_000 },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			2,
		);

		expect(result.times).toHaveLength(3);
		expectNear(result.times[1], 60_000);
		expectNear(result.times[2], 3 * DAY);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
	});

	it("spaces repeated early attempts further apart while the report keeps naming a later reset", async () => {
		// Every report names a reset 6 minutes ahead: past the report cache, so each refusal reads a later one.
		const result = await run(
			() => ({
				rolling: { limited: true, resetsAtMs: Date.now() + 6 * 60_000 },
				weekly: { limited: true, resetsAtMs: Date.now() + 3 * DAY },
			}),
			5,
		);

		expect(result.times).toHaveLength(6);
		const gaps = result.times.slice(1).map((time, index) => time - result.times[index]!);
		// The named reset first, then the doubling floor (480s, 960s) once it outgrows it.
		const expected = [361_000, 361_000, 361_000, 480_000, 960_000];
		for (const [index, gap] of gaps.entries()) expectNear(gap, expected[index]!);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: true })]);
	});

	it.each([
		{ name: "a single exhausted window", rollingLimited: false, waitForUsageReset: true },
		{ name: "retry.waitForUsageReset off", rollingLimited: true, waitForUsageReset: false },
	])("waits the full block with $name", async ({ rollingLimited, waitForUsageReset }) => {
		const result = await run(
			start => ({
				rolling: { limited: rollingLimited, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			1,
			{ waitForUsageReset },
		);

		expect(result.times).toHaveLength(2);
		expectNear(result.times[1], 3 * DAY);
		expectNear(result.delays[0], 3 * DAY);
	});

	it("never retries before the retry-after the refusal states", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			[`${QUOTA_ERROR} retry-after-ms=${DAY}`],
		);

		expect(result.times).toHaveLength(2);
		expectNear(result.times[1], DAY);
	});

	it("does not refund a refusal that follows a probe answered by another error", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			[QUOTA_ERROR, "503 service unavailable", QUOTA_ERROR],
			{ maxRetries: 2 },
		);

		expect(result.times).toHaveLength(3);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: false })]);
	});

	it("does not refund a refusal that follows a probe answered by an empty stop", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			[QUOTA_ERROR, EMPTY_STOP, QUOTA_ERROR],
		);

		expect(result.times).toHaveLength(3);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: false })]);
	});

	it("does not refund a refusal from an account signed in during the early wait", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			2,
			{ loginDuringWait: true },
		);

		expect(result.keys).toEqual([KEY, OTHER_KEY]);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: false })]);
	});

	it("fails at the delay cap when the probe meets an exhausted window with no reset", async () => {
		const result = await run(
			start => ({
				rolling: { limited: true, resetsAtMs: start + HOUR, untimed: Date.now() >= start + HOUR },
				weekly: { limited: true, resetsAtMs: start + 3 * DAY },
			}),
			2,
		);

		expect(result.times).toHaveLength(2);
		expect(result.events("auto_retry_end")).toEqual([expect.objectContaining({ success: false })]);
	});
});

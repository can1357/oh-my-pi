import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { ApiKey, AuthStorageOptions, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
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

interface Window {
	limited: boolean;
	resetsAtMs: number;
}

/** The bearer the provider stream was called with. */
function keyOf(options: SimpleStreamOptions | undefined): string {
	const apiKey = options?.apiKey as ApiKey | undefined;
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
	 * first `refusals` provider requests hit a hintless usage limit.
	 */
	async function run(
		report: (start: number) => { rolling: Window; weekly: Window },
		refusals: number,
		waitForUsageReset = true,
	) {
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
		const options: AuthStorageOptions = {
			usageProviderResolver: provider => (provider === PROVIDER ? opencodeGoUsageProvider : undefined),
			usageFetch: (async () => {
				const { rolling, weekly } = report(start);
				return Response.json({
					usage: {
						rolling: window(rolling),
						weekly: window(weekly),
						monthly: window({ limited: false, resetsAtMs: start + 30 * DAY }),
					},
				});
			}) as unknown as typeof fetch,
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
				const reply: MockResponse = times.length <= refusals ? { throw: QUOTA_ERROR } : { content: ["resumed"] };
				mock.push(reply);
				return mock.stream(target, context, streamOptions);
			},
		});
		const settings = Settings.isolated({
			"compaction.enabled": false,
			"retry.baseDelayMs": 5,
			"retry.maxDelayMs": waitForUsageReset ? 100 : 0,
			"retry.maxRetries": 1,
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
			waitForUsageReset,
		);

		expect(result.times).toHaveLength(2);
		expectNear(result.times[1], 3 * DAY);
		expectNear(result.delays[0], 3 * DAY);
	});
});

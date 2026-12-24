/**
 * Regression #19411: a usage report that never settles must not hold the run's
 * terminal `agent_end`; usage-limit bookkeeping on that path is bounded.
 */
import { Database } from "bun:sqlite";
import { afterEach, expect, it, vi } from "bun:test";
import * as envApiKey from "@oh-my-pi/pi-ai/env-api-key";
import { opencodeGoUsageProvider } from "@oh-my-pi/pi-ai/usage/opencode-go";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage, SqliteAuthCredentialStore } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { useSessionHarness } from "./helpers/agent-session-9";

/** Mirrors USAGE_LIMIT_BOOKKEEPING_TIMEOUT_MS in turn-recovery.ts. */
const BOOKKEEPING_TIMEOUT_MS = 3_000;
const h = useSessionHarness();
afterEach(() => vi.restoreAllMocks());

it("emits agent_end when the usage report never settles", async () => {
	// The bound's signal is ours, so the test never waits on the real timer; the usage endpoint never answers.
	const bookkeeping = new AbortController();
	const realTimeout = AbortSignal.timeout.bind(AbortSignal);
	vi.spyOn(AbortSignal, "timeout").mockImplementation(ms =>
		ms === BOOKKEEPING_TIMEOUT_MS ? bookkeeping.signal : realTimeout(ms),
	);
	vi.spyOn(envApiKey, "getEnvApiKey").mockReturnValue(undefined);
	const reportStarted = Promise.withResolvers<void>();
	const storage = new AuthStorage(new SqliteAuthCredentialStore(new Database(":memory:")), {
		usageProviderResolver: provider => (provider === "opencode-go" ? opencodeGoUsageProvider : undefined),
		usageFetch: (() => {
			reportStarted.resolve();
			return new Promise<Response>(() => {});
		}) as unknown as typeof fetch,
	});
	h.defer(() => storage.close());
	await storage.credentials.reload();
	await storage.credentials.set("opencode-go", { type: "api_key", key: "opencode-go-stalled-key" });

	const { session } = h.create({
		model: getBundledModel("opencode-go", "deepseek-v4-flash")!,
		mock: { responses: [{ throw: "429 quota exceeded. retry-after-ms=11180000" }] },
		settings: { "compaction.enabled": false, "retry.enabled": false },
		defaultRole: true,
		modelRegistry: new ModelRegistry(storage, h.dir.join("models.yml"), { settings: Settings.isolated() }),
	});
	let agentEnds = 0;
	session.subscribe(event => {
		if (event.type === "agent_end") agentEnds++;
	});

	const prompt = session.prompt("Trigger usage limit with a stalled usage report");
	await reportStarted.promise;
	bookkeeping.abort();
	await prompt;
	await session.waitForIdle();

	expect(agentEnds).toBe(1);
	expect(session.agent.state.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "error" });
}, 10_000);

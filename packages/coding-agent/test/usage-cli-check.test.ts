import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import * as ai from "@oh-my-pi/pi-ai";
import { closeModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { __resetDirsFromEnvForTests, getAgentDbPath, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";
import { runUsageCommand, type UsageCommandArgs } from "@oh-my-pi/pi-coding-agent/cli/usage-cli";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	captureOutput,
	fakeFetch,
	memoryAuthStorage,
	oauthCredential,
	useUsageEnv,
} from "./helpers/tcodingagen35-usage";

let requestedHosts: string[] = [];
/** Claude usage answers bearer `claude-ok`; every other usage request is refused with a 401 that echoes its bearer. */
const usageFetch = fakeFetch(async (input, init) => {
	const url = new URL(String(input));
	requestedHosts.push(url.host);
	if (
		url.pathname.endsWith("/api/oauth/usage") &&
		new Headers(init?.headers).get("authorization") === "Bearer claude-ok"
	) {
		return Response.json({
			five_hour: { utilization: 12, resets_at: new Date(Date.now() + 3_600_000).toISOString() },
		});
	}
	const authorization = new Headers(init?.headers).get("authorization");
	return Response.json({ error: { message: `invalid key: ${authorization}` } }, { status: 401 });
});

/** A chat completion that failed the way a provider reports a rejected key. */
function failedCompletion(errorMessage: string): ai.AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "openai-responses",
		provider: "openai",
		model: "gpt-probe",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "error",
		errorMessage,
		timestamp: Date.now(),
	};
}

async function seedPool(storage: ai.AuthStorage): Promise<void> {
	await storage.credentials.set("anthropic", oauthCredential("claude-ok", { email: "ok@example.test" }));
	await storage.credentials.set("opencode-go", [
		{ type: "api_key", key: "sk-go-dead" },
		// A command reference that prints nothing never reaches the provider.
		{ type: "api_key", key: "!exit 1" },
	]);
	await storage.credentials.set("openai", { type: "api_key", key: "sk-openai-secret" });
}

describe("omp usage check", () => {
	let tempDir: TempDir;

	beforeEach(() => {
		tempDir = TempDir.createSync("omp-usage-check-");
		setAgentDir(tempDir.path());
		requestedHosts = [];
	});

	afterEach(() => {
		vi.restoreAllMocks();
		process.exitCode = 0;
		__resetDirsFromEnvForTests();
		closeModelCache();
		tempDir.removeSync();
	});

	async function check(
		seed: (storage: ai.AuthStorage) => Promise<void>,
		args: Partial<UsageCommandArgs> = {},
		settings = Settings.isolated(),
	): Promise<{ raw: string; text: string; stderr: string; rows: string[]; exitCode: number }> {
		vi.restoreAllMocks();
		process.exitCode = 0;
		const storage = memoryAuthStorage({ usageFetch });
		await seed(storage);
		useUsageEnv(storage, settings);
		const out = captureOutput();
		await runUsageCommand({ action: "check", noExtensions: true, ...args });
		const text = stripVTControlCharacters(out.stdout);
		const rows = text.split("\n").filter(line => line.startsWith("  "));
		return {
			raw: out.stdout,
			text,
			stderr: stripVTControlCharacters(out.stderr),
			rows,
			exitCode: Number(process.exitCode ?? 0),
		};
	}

	it("reports an empty store as 0 total and succeeds", async () => {
		const { text, rows, exitCode } = await check(async () => {});
		expect(rows).toEqual([]);
		expect(text).toContain("0 ok, 0 failed, 0 unverifiable, 0 total");
		expect(exitCode).toBe(0);
	});

	it("prints ok, FAIL and unknown per credential without secrets and exits 1 when one fails", async () => {
		const { text, rows, exitCode } = await check(seedPool);
		expect(rows).toEqual([
			"  ok       id=  1 oauth   ok@example.test",
			"  unknown  id=  4 api_key (api key) — no usage probe configured for provider openai",
			"  FAIL     id=  2 api_key (api key) — OpenCode Go usage endpoint returned 401: invalid key: Bearer [credential redacted]",
			"  unknown  id=  3 api_key (api key) — api key reference could not be resolved",
		]);
		expect(text).toContain("1 ok, 1 failed, 2 unverifiable, 4 total");
		expect(text).not.toMatch(/claude-ok|refresh-|sk-go-dead|sk-openai-secret/);
		expect(exitCode).toBe(1);
	});

	it("probes only --provider, rejects a --provider with no stored credential, and never probes disabledProviders", async () => {
		const limited = await check(seedPool, { provider: "Anthropic" });
		expect(limited.rows).toEqual(["  ok       id=  1 oauth   ok@example.test"]);
		expect(requestedHosts).not.toContain("opencode.ai");
		expect(limited.exitCode).toBe(0);

		const unknown = await check(seedPool, { provider: "nope" });
		expect(unknown.text).toBe("");
		expect(unknown.stderr).toContain('No credentials stored for provider "nope"');
		expect(unknown.exitCode).toBe(1);

		requestedHosts = [];
		const disabled = await check(seedPool, {}, Settings.isolated({ disabledProviders: ["opencode-go"] }));
		expect(disabled.text).not.toContain("opencode-go");
		expect(disabled.text).toContain("1 ok, 0 failed, 1 unverifiable, 2 total");
		expect(requestedHosts).not.toContain("opencode.ai");
		expect(disabled.exitCode).toBe(0);
	});

	it("rejects --redact instead of printing unredacted identities", async () => {
		const { text, stderr, exitCode } = await check(seedPool, { redact: true });
		expect(text).toBe("");
		expect(stderr).toContain("does not support --redact");
		expect(exitCode).toBe(1);
	});

	it("--strict fails a credential whose chat probe fails and skips one without a probe model", async () => {
		const { text, rows, exitCode } = await check(
			async storage => {
				vi.spyOn(ai, "completeSimple").mockResolvedValue(failedCompletion("401 invalid key"));
				await storage.credentials.set("openai", { type: "api_key", key: "sk-openai" });
				await storage.credentials.set("stub-custom", { type: "api_key", key: "sk-custom" });
			},
			{ strict: true },
		);
		expect(rows).toEqual([
			"  unknown  [chat: FAIL] id=  1 api_key (api key) — no usage probe configured for provider openai; chat: 401 invalid key",
			"  unknown  [chat: skip] id=  2 api_key (api key) — no usage probe configured for provider stub-custom; chat: no bearer-compatible probe model bundled for provider stub-custom",
		]);
		expect(text).toContain("0 failed, 2 unverifiable, 1 chat-failed, 2 total");
		expect(exitCode).toBe(1);
	});

	it("prints a multiline or escape-laden diagnostic and identity as one clean row", async () => {
		const out = await check(
			async storage => {
				vi.spyOn(ai, "completeSimple").mockResolvedValue(failedCompletion("401 bad key\n\x1b[2Jforged row\tend"));
				await storage.credentials.set(
					"anthropic",
					oauthCredential("claude-ok", { email: "ok@example.test\n  ok       id=  9 forged" }),
				);
			},
			{ strict: true, provider: "anthropic" },
		);
		expect(out.raw).not.toContain("\x1b[2J");
		expect(out.rows).toHaveLength(1);
		expect(out.rows[0]).toStartWith(
			"  ok       [chat: FAIL] id=  1 oauth   ok@example.test   ok       id=  9 forged — chat: 401 bad key forged row",
		);
		expect(out.rows[0]).not.toContain("\t");
	});

	it("--strict never sends a credential to the bundled host of a provider routed elsewhere in models.yml", async () => {
		await Bun.write(
			`${tempDir.path()}/models.yml`,
			"providers:\n  openai:\n    baseUrl: http://127.0.0.1:9/proxy/v1\n",
		);
		const complete = vi.fn<typeof ai.completeSimple>();
		const { rows, exitCode } = await check(
			async storage => {
				vi.spyOn(ai, "completeSimple").mockImplementation(complete);
				await storage.credentials.set("openai", { type: "api_key", key: "sk-proxy-scoped" });
			},
			{ strict: true },
		);
		expect(complete).not.toHaveBeenCalled();
		expect(rows).toEqual([
			"  unknown  [chat: skip] id=  1 api_key (api key) — no usage probe configured for provider openai; chat: provider openai is configured with its own endpoint; chat probe skipped",
		]);
		expect(exitCode).toBe(0);
	});

	it("names this machine's store beside the broker when a broker view includes local rows", async () => {
		const saved = [process.env.OMP_AUTH_BROKER_URL, process.env.OMP_AUTH_BROKER_TOKEN];
		process.env.OMP_AUTH_BROKER_URL = "http://127.0.0.1:9";
		process.env.OMP_AUTH_BROKER_TOKEN = "stub-broker-token";
		try {
			const { text } = await check(async storage => {
				vi.spyOn(storage.health, "check").mockResolvedValue([
					{ id: 4, provider: "anthropic", type: "oauth", ok: true, email: "broker@example.test" },
					{ id: -2, provider: "cursor", type: "oauth", ok: null, email: "local@example.test" },
				]);
			});
			expect(text.split("\n")[0]).toBe(`broker: http://127.0.0.1:9; local store (ids < 0): ${getAgentDbPath()}`);
		} finally {
			if (saved[0] === undefined) delete process.env.OMP_AUTH_BROKER_URL;
			else process.env.OMP_AUTH_BROKER_URL = saved[0];
			if (saved[1] === undefined) delete process.env.OMP_AUTH_BROKER_TOKEN;
			else process.env.OMP_AUTH_BROKER_TOKEN = saved[1];
		}
	});

	it("--json prints every result and exits 1 when one fails", async () => {
		const { text, exitCode } = await check(seedPool, { json: true });
		const parsed = JSON.parse(text) as { strict: boolean; credentials: ai.CredentialHealthResult[] };
		expect(parsed.strict).toBe(false);
		expect(parsed.credentials.map(({ id, provider, ok }) => [id, provider, ok])).toEqual([
			[1, "anthropic", true],
			[2, "opencode-go", false],
			[3, "opencode-go", null],
			[4, "openai", null],
		]);
		expect(text).not.toMatch(/claude-ok|refresh-|sk-go-dead|sk-openai-secret/);
		expect(exitCode).toBe(1);
	});
});

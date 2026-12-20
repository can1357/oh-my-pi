/**
 * The gateway's list request itself. It carries the provider's credential header (a bearer token, or
 * Anthropic's `x-api-key` without `anthropic-version`) and none of the entry's configured `headers`. When the
 * gateway never answers, it gives up at the discovery deadline, and the pass ends with the outcome of a list the
 * gateway refused at once (models.dev down).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { FetchImpl } from "@oh-my-pi/pi-ai";
import { DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS } from "@oh-my-pi/pi-catalog/discovery/openai-compatible";
import { readModelCache } from "@oh-my-pi/pi-catalog/model-cache";
import { resolveModelCacheProviderId } from "@oh-my-pi/pi-catalog/provider-models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { Snowflake } from "@oh-my-pi/pi-utils";

const A = "https://gateway.example/v1";
const KEY = "api" + "Key";
const K1 = "fixture-key-one";
const TAGS = { "x-litellm-tags": "account:team" };
const ENV = [
	"ANTHROPIC_API_KEY",
	"OPENAI_API_KEY",
	"GEMINI_API_KEY",
	"GOOGLE_API_KEY",
	"OPENAI_BASE_URL",
	"ANTHROPIC_BASE_URL",
	"FOUNDRY_BASE_URL",
	"CLAUDE_CODE_USE_FOUNDRY",
	"CLAUDE_CODE_CLIENT_CERT",
	"CLAUDE_CODE_CLIENT_KEY",
	"ANTHROPIC_FOUNDRY_API_KEY",
	"ANTHROPIC_OAUTH_TOKEN",
	"NODE_EXTRA_CA_CERTS",
	"GATEWAY_TOKEN",
];
/** The variable docs/models.md's gateway example names, and the gateway key this fixture puts in it. */
const TOKEN_VARIABLE = "GATEWAY_TOKEN";
const GATEWAY_KEY = "fixture-gateway-key";
const unavailable = () => new Response("unavailable", { status: 503 });

// The production cache namespace contract, applied to fixture-only addresses and keys.
function gatewayRowId(provider: string): string {
	const namespace = resolveModelCacheProviderId(provider, { baseUrl: A });
	return `${namespace}:gateway-litellm-v1:${Bun.hash(`${K1}\u0000${A}`).toString(36)}`;
}

describe("gateway list request", () => {
	let dir: string;
	let configPath: string;
	let auth: AuthStorage;
	let savedEnv: Array<[string, string | undefined]>;

	beforeEach(async () => {
		resetSettingsForTest();
		savedEnv = ENV.map(name => [name, Bun.env[name]]);
		for (const name of ENV) delete Bun.env[name];
		dir = path.join(os.tmpdir(), `gateway-list-request-${Snowflake.next()}`);
		fs.mkdirSync(dir, { recursive: true });
		configPath = path.join(dir, "models.json");
		auth = await AuthStorage.create(":memory:");
	});
	afterEach(() => {
		vi.useRealTimers();
		auth.close();
		resetSettingsForTest();
		for (const [name, value] of savedEnv) {
			if (value === undefined) delete Bun.env[name];
			else Bun.env[name] = value;
		}
		fs.rmSync(dir, { recursive: true, force: true });
	});

	const configure = (provider: string, entry: Record<string, unknown>) =>
		fs.writeFileSync(configPath, JSON.stringify({ providers: { [provider]: entry } }));
	const registry = (fetch: FetchImpl, db: string) => new ModelRegistry(auth, configPath, { fetch, cacheDbPath: db });
	const offered = (r: ModelRegistry, provider: string) =>
		r
			.getAvailableForProviders(new Set([provider]), "chat")
			.map(model => model.id)
			.sort();
	const gatewayRow = (provider: string, db: string) => {
		const entry = readModelCache(gatewayRowId(provider), 60 * 60 * 1000, Date.now, db);
		return (
			entry && {
				authoritative: entry.authoritative,
				payloadAuthoritative: entry.payloadAuthoritative,
				ids: entry.models.map(model => model.id).sort(),
			}
		);
	};

	for (const { provider, credential, api } of [
		{ provider: "openai", credential: ["authorization", `Bearer ${K1}`], api: undefined },
		{ provider: "anthropic", credential: ["x-api-key", K1], api: undefined },
		{ provider: "google", credential: ["authorization", `Bearer ${K1}`], api: "openai-completions" },
	] as const) {
		test(`${provider}: the list request carries its credential header and none of the configured headers`, async () => {
			configure(provider, { baseUrl: A, [KEY]: K1, gateway: "litellm", headers: TAGS, ...(api && { api }) });
			const sent: Headers[] = [];
			const fetch: FetchImpl = async (input, init) => {
				if (String(input) !== `${A}/models`) return unavailable();
				sent.push(new Headers(init?.headers));
				return Response.json({ object: "list", data: [] });
			};
			await registry(fetch, path.join(dir, "models.db")).refreshProvider(provider, "online");
			// Accept, and the credential: no configured header, and for Anthropic no `anthropic-version`.
			expect(sent.map(headers => [...headers.keys()].sort())).toEqual([["accept", credential[0]].sort()]);
			expect(sent[0]?.get(credential[0])).toBe(credential[1]);
		});
	}

	test("an apiKey that names an environment variable sends that variable's value to the gateway", async () => {
		// The form docs/models.md shows: `apiKey: GATEWAY_TOKEN`.
		Bun.env[TOKEN_VARIABLE] = GATEWAY_KEY;
		configure("openai", { baseUrl: A, [KEY]: TOKEN_VARIABLE, gateway: "litellm" });
		const sent: Array<string | null> = [];
		const fetch: FetchImpl = async (input, init) => {
			if (String(input) !== `${A}/models`) return unavailable();
			sent.push(new Headers(init?.headers).get("authorization"));
			return Response.json({ object: "list", data: [{ id: "gpt-review-gateway", mode: "responses" }] });
		};
		const active = registry(fetch, path.join(dir, "models.db"));
		await active.refreshProvider("openai", "online");
		expect({ sent, offered: offered(active, "openai") }).toEqual({
			sent: [`Bearer ${GATEWAY_KEY}`],
			offered: ["gpt-review-gateway"],
		});
	});

	test("a gateway that never answers: the list request gives up at the discovery deadline with a failed list's outcome", async () => {
		configure("anthropic", { baseUrl: A, [KEY]: K1, gateway: "litellm" });
		// The reference: the same gateway refusing the list at once, and models.dev down (R9's first failure).
		const refusedDb = path.join(dir, "refused.db");
		const refusing: FetchImpl = async () => unavailable();
		const reference = registry(refusing, refusedDb);
		await reference.refreshProvider("anthropic", "online");
		const expected = {
			offered: offered(reference, "anthropic"),
			row: gatewayRow("anthropic", refusedDb),
			restart: offered(registry(refusing, refusedDb), "anthropic"),
		};
		expect(expected.offered.length).toBeGreaterThan(0);

		const hungDb = path.join(dir, "hung.db");
		const listed = Promise.withResolvers<AbortSignal | undefined>();
		const hanging: FetchImpl = (input, init) => {
			if (String(input) !== `${A}/models`) return Promise.resolve(unavailable());
			const signal = init?.signal ?? undefined;
			listed.resolve(signal);
			const { promise, reject } = Promise.withResolvers<Response>();
			signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
			return promise;
		};
		vi.useFakeTimers();
		const active = registry(hanging, hungDb);
		const pass = active.refreshProvider("anthropic", "online");
		const signal = await listed.promise;
		vi.advanceTimersByTime(DEFAULT_OPENAI_COMPATIBLE_DISCOVERY_TIMEOUT_MS - 1);
		const abortedBefore = signal?.aborted ?? false;
		vi.advanceTimersByTime(1);
		const abortedAtDeadline = signal?.aborted ?? false;
		// On real time from here: a fake timer of any later bound never fires, so the pass ends only on its own.
		vi.useRealTimers();
		const ended = await Promise.race([pass.then(() => true), Bun.sleep(5_000).then(() => false)]);
		expect({ abortedBefore, abortedAtDeadline, ended }).toEqual({
			abortedBefore: false,
			abortedAtDeadline: true,
			ended: true,
		});
		expect({
			offered: offered(active, "anthropic"),
			row: gatewayRow("anthropic", hungDb),
			restart: offered(registry(hanging, hungDb), "anthropic"),
		}).toEqual(expected);
	});
});

import { describe, expect, test } from "bun:test";
import type { Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { invalidateCommandConfig } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { mergeDiscoveredModel } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { TempDir } from "@oh-my-pi/pi-utils";

/**
 * Regression for the v15.2.4 tp- key bug: Xiaomi `tp-` token-plan keys discover models on
 * `token-plan-sgp.xiaomimimo.com`, but the old merge forced the bundled `api.xiaomimimo.com` host → 401.
 */
const STANDARD = "https://api.xiaomimimo.com/v1";
const TOKEN_PLAN = "https://token-plan-sgp.xiaomimimo.com/v1";
const PROXY = "https://my-proxy.example.com/v1";
const GATEWAY = "http://localhost:4000";

function bundled(baseUrl: string, extra: Partial<Model<"openai-completions">> = {}): Model<"openai-completions"> {
	return {
		...buildModel({
			id: "mimo-v2.5",
			name: "MiMo v2.5",
			api: "openai-completions",
			provider: "xiaomi",
			baseUrl,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128000,
			maxTokens: 8192,
		}),
		...extra,
	};
}

/** Runs `body` with a `!command` that prints a token file's contents, rotated via the returned `rotate`. */
async function withTokenCommand(body: (command: string, rotate: (token: string) => Promise<void>) => Promise<void>) {
	using dir = TempDir.createSync("@omp-rot-");
	const tokenFile = dir.join("token.txt");
	// Re-invoke the running Bun; JSON-quoted paths survive spaces under both `/bin/sh -c` and `cmd.exe /c`.
	const readScript = "process.stdout.write(await Bun.file(Bun.argv[1]).text())";
	const command = `!${JSON.stringify(process.execPath)} -e "${readScript}" ${JSON.stringify(tokenFile)}`;
	await Bun.write(tokenFile, "token-A");
	try {
		await body(command, async token => {
			// A 401 auth-retry rotation invalidates the command cache.
			await Bun.write(tokenFile, token);
			invalidateCommandConfig(command);
		});
	} finally {
		invalidateCommandConfig(command);
	}
}

describe("mergeDiscoveredModel", () => {
	test.each<[string, string, Model<"openai-completions"> | undefined, Record<string, string> | undefined, string]>([
		[
			"prefers the discovered baseUrl over the bundled one (xiaomi tp-)",
			TOKEN_PLAN,
			bundled(STANDARD),
			undefined,
			TOKEN_PLAN,
		],
		["falls back to the existing baseUrl when discovery supplied none", "", bundled(STANDARD), undefined, STANDARD],
		[
			"lets an override baseUrl win when no bundled entry exists",
			STANDARD,
			undefined,
			{ baseUrl: TOKEN_PLAN },
			TOKEN_PLAN,
		],
		[
			"lets a user override baseUrl win over discovery with a bundled entry",
			STANDARD,
			bundled(STANDARD),
			{ baseUrl: PROXY },
			PROXY,
		],
	])("%s", (_label, discoveredUrl, existing, override, expected) => {
		const discovered = bundled(STANDARD, { baseUrl: (discoveredUrl || undefined) as string });
		expect(mergeDiscoveredModel(discovered, existing, override).baseUrl).toBe(expected);
	});

	test("merges headers: existing first, discovered overrides per-key", async () => {
		const merged = mergeDiscoveredModel(
			bundled(TOKEN_PLAN, { headers: { "x-tp": "1", "x-shared": "discovered" } }),
			bundled(STANDARD, { headers: { "x-bundled": "1", "x-shared": "existing" } }),
		);
		expect(await merged.resolveHeaders?.()).toEqual({ "x-bundled": "1", "x-shared": "discovered", "x-tp": "1" });
	});

	test("preserves provider override transport on rediscovery (#2555 openrouter gateway regression)", async () => {
		// Discovered catalogs never set transport, so the override applied at boot must survive the merge.
		const headers = { Authorization: "Bearer gateway-token" };
		const merged = mergeDiscoveredModel(bundled(GATEWAY), bundled(GATEWAY, { transport: "pi-native", headers }), {
			baseUrl: GATEWAY,
			transport: "pi-native",
			headers,
		});
		expect([merged.transport, merged.baseUrl]).toEqual(["pi-native", GATEWAY]);
		expect(await merged.resolveHeaders?.()).toEqual(headers);
		const noBundled = mergeDiscoveredModel(bundled(GATEWAY), undefined, { baseUrl: GATEWAY, transport: "pi-native" });
		expect(noBundled.transport).toBe("pi-native");
	});

	test("returns model untouched when no existing entry and no override", () => {
		const discovered = bundled(TOKEN_PLAN);
		expect(mergeDiscoveredModel(discovered, undefined)).toEqual(discovered);
	});

	test.each<[string, Model<"openai-completions"> | undefined, Record<string, Record<string, string>> | undefined]>([
		["a provider override", undefined, { headers: { "X-Project-Id": "!echo resolved-value" } }],
		["a bundled entry", bundled(STANDARD, { headers: { "X-Project-Id": "!echo resolved-value" } }), undefined],
	])(
		"resolves `!command` headers merged from %s instead of leaking the literal (#10457)",
		async (_label, existing, override) => {
			const merged = mergeDiscoveredModel(bundled(STANDARD), existing, override);
			expect((await merged.resolveHeaders?.())?.["X-Project-Id"]).toBe("resolved-value");
		},
	);

	test("raw provider `!command` headers win over the discovery snapshot and re-resolve on rotation (#10458)", async () => {
		await withTokenCommand(async (command, rotate) => {
			const stale = { headers: { "X-Token": "stale-snapshot" } };
			const merged = mergeDiscoveredModel(bundled(STANDARD, stale), bundled(STANDARD, stale), {
				headers: { "X-Token": command },
			});
			expect((await merged.resolveHeaders?.())?.["X-Token"]).toBe("token-A");
			await rotate("token-B");
			expect((await merged.resolveHeaders?.())?.["X-Token"]).toBe("token-B");
		});
	});

	test("authHeader+apiKey provider re-derives Authorization live on rotation (#10551)", async () => {
		await withTokenCommand(async (apiKey, rotate) => {
			// The discovered model's baked bearer must not shadow the command-backed `apiKey`.
			const discovered = bundled(STANDARD, { headers: { Authorization: "Bearer stale-token" } });
			const merged = mergeDiscoveredModel(discovered, undefined, { authHeader: true, apiKey });
			expect((await merged.resolveHeaders?.())?.Authorization).toBe("Bearer token-A");
			await rotate("token-B");
			expect((await merged.resolveHeaders?.())?.Authorization).toBe("Bearer token-B");
		});
	});
});

import { describe, expect, test } from "bun:test";
import { withEnv } from "./helpers";
import { diskAuthFixture } from "./helpers/uai1";

// Clear every env var the providers under test alias, so ambient shell / ~/.env
// state can't leak an env origin into precedence assertions.
const SUPPRESS_ENV = {
	OPENAI_API_KEY: undefined,
	ANTHROPIC_API_KEY: undefined,
	ANTHROPIC_OAUTH_TOKEN: undefined,
	COPILOT_GITHUB_TOKEN: undefined,
} as const;

describe("AuthStorage.keys.source", () => {
	const fixture = diskAuthFixture();

	test("undefined when no auth is configured", async () => {
		await withEnv(SUPPRESS_ENV, () => {
			// Provider absent from the env map entirely — no env fallback can apply.
			expect(fixture.auth.keys.source("no-such-provider")).toBeUndefined();
		});
	});

	test("env origin carries the backing variable name for single-var providers", async () => {
		await withEnv({ ...SUPPRESS_ENV, COPILOT_GITHUB_TOKEN: "ghp_fake" }, () => {
			expect(fixture.auth.keys.source("github-copilot")).toEqual({
				kind: "env",
				envVar: "COPILOT_GITHUB_TOKEN",
				concrete: true,
			});
		});
	});

	test("env origin omits the variable name for computed resolvers", async () => {
		// anthropic resolves through $pickenv(...) — no single variable describes it.
		await withEnv({ ...SUPPRESS_ENV, ANTHROPIC_API_KEY: "sk-fake" }, () => {
			expect(fixture.auth.keys.source("anthropic")).toEqual({ kind: "env", concrete: true });
		});
	});

	test("a stored OAuth credential outranks an env var", async () => {
		await withEnv({ ...SUPPRESS_ENV, COPILOT_GITHUB_TOKEN: "ghp_fake" }, async () => {
			await fixture.auth.credentials.set("github-copilot", [
				{ type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
			]);
			expect(fixture.auth.keys.source("github-copilot")).toEqual({ kind: "oauth", concrete: true });
		});
	});

	test("a stored OAuth credential outranks a co-stored api key", async () => {
		await withEnv(SUPPRESS_ENV, async () => {
			// keys.get() resolves stored OAuth before a stored api_key, so the source must match.
			await fixture.auth.credentials.set("openai", [
				{ type: "oauth", access: "a", refresh: "r", expires: Date.now() + 60_000 },
				{ type: "api_key", key: "sk-stored" },
			]);
			expect(fixture.auth.keys.source("openai")).toEqual({ kind: "oauth", concrete: true });
		});
	});

	test("an explicit env var outranks a stored api key", async () => {
		// Regression: a live env var is the user's current choice and must win over a stored
		// static api_key (e.g. a stale broker-migrated copy) so `GEMINI_API_KEY` etc. take effect.
		await withEnv({ ...SUPPRESS_ENV, OPENAI_API_KEY: "sk-env" }, async () => {
			await fixture.auth.credentials.set("openai", [{ type: "api_key", key: "sk-stored" }]);
			expect(fixture.auth.keys.source("openai")).toEqual({ kind: "env", envVar: "OPENAI_API_KEY", concrete: true });
			expect(await fixture.auth.keys.get("openai")).toBe("sk-env");
		});
	});

	test("config then runtime overrides take precedence over stored credentials", async () => {
		await withEnv(SUPPRESS_ENV, async () => {
			await fixture.auth.credentials.set("openai", [{ type: "api_key", key: "sk-stored" }]);
			expect(fixture.auth.keys.source("openai")).toEqual({ kind: "api_key", concrete: true });

			fixture.auth.keys.setConfig("openai", "gateway-bearer");
			expect(fixture.auth.keys.source("openai")).toEqual({ kind: "config", concrete: true });

			fixture.auth.keys.setRuntime("openai", "cli-flag-bearer");
			expect(fixture.auth.keys.source("openai")).toEqual({ kind: "runtime", concrete: true });
		});
	});
});

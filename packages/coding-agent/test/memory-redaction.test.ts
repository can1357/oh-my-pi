import { describe, expect, it } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	redactMemorySecrets,
	redactMemoryTextFields,
	redactRememberWrite,
} from "@oh-my-pi/pi-coding-agent/memory-backend/redact";
import { loadMnemopiConfig } from "@oh-my-pi/pi-coding-agent/mnemopi/config";
import { loadMnemopi, loadMnemopiCore } from "@oh-my-pi/pi-coding-agent/mnemopi/module";
import { MnemopiSessionState } from "@oh-my-pi/pi-coding-agent/mnemopi/state";
import { TempDir } from "@oh-my-pi/pi-utils";

const NPM_TOKEN = `npm_${"a1B2c3D4e5F6g7H8i9J0kLmNoPqRsTuVwXy".slice(0, 36)}`;
const AWS_KEY = "AKIAIOSFODNN7EXAMPLE";

describe("memory secret redaction", () => {
	it("redacts provider token shapes", () => {
		expect(redactMemorySecrets(`token is ${NPM_TOKEN} ok`)).toBe("token is [REDACTED] ok");
		expect(redactMemorySecrets(`id ${AWS_KEY}`)).toBe("id [REDACTED]");
		expect(redactMemorySecrets("ghp_abcdefghijklmnopqrstuvwxyz0123")).toBe("[REDACTED]");
		expect(redactMemorySecrets("xoxb-1234567890-abcdef")).toBe("[REDACTED]");
		expect(redactMemorySecrets("secret_aB3dEfGh1JkLmN0pQ")).toBe("[REDACTED]");
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(24)}.${"b".repeat(20)}`;
		expect(redactMemorySecrets(`bearer ${jwt} sent`)).toBe("bearer [REDACTED] sent");
		expect(redactMemorySecrets("use password-supersecretvalue here")).toBe("use [REDACTED] here");
		expect(redactMemorySecrets("API token-abcdefghijklmnop leaked")).toBe("API [REDACTED] leaked");
	});

	it("leaves ordinary identifiers alone", () => {
		for (const identifier of [
			"passwordAuthenticationMiddleware",
			"tokenizationStrategy",
			"keyboardInterruptHandler",
			"token_bucket_rate_limiter",
			"secret_manager_client",
			"password_authentication",
			"token_authorization",
			"key_configuration",
		]) {
			expect(redactMemorySecrets(`calls ${identifier} twice`), identifier).toBe(`calls ${identifier} twice`);
		}
	});

	// 220 KB of one unbroken run. The earlier lookahead form took ~25s on this input and
	// would exceed the per-test timeout; a single pass returns in milliseconds.
	it("scans a large unbroken run without rescanning its tail", () => {
		const input = "token_aaaa-".repeat(20000);
		expect(redactMemorySecrets(input)).toBe(input);
	});

	it("scrubs text, aliases, source, and nested metadata without changing ordinary fields", () => {
		const keys = ["content", "embedText", "embed_text", "extractText", "extract_text", "source"];
		const input = {
			...Object.fromEntries(keys.map(key => [key, `${key} ${NPM_TOKEN}`])),
			importance: 0.5,
			metadata: { context: `auth uses ${NPM_TOKEN}`, cwd: "/work/app", nested: [`also ${NPM_TOKEN}`] },
		};
		const scrubbed = redactMemoryTextFields(input);
		expect(scrubbed).toEqual({
			...Object.fromEntries(keys.map(key => [key, `${key} [REDACTED]`])),
			importance: 0.5,
			metadata: { context: "auth uses [REDACTED]", cwd: "/work/app", nested: ["also [REDACTED]"] },
		});
	});

	it("redacts global Mnemopi memories and metadata before persistence", async () => {
		await Promise.all([loadMnemopi(), loadMnemopiCore()]);
		using dbDir = TempDir.createSync("@memory-redaction-global-");
		const settings = Settings.isolated({
			"memory.backend": "mnemopi",
			"mnemopi.dbPath": dbDir.join("mnemopi.db"),
			"mnemopi.scoping": "per-project-tagged",
			"mnemopi.noEmbeddings": true,
			"mnemopi.llmMode": "none",
			"mnemopi.proactiveLinking": false,
			"mnemopi.autoRetain": false,
		});
		const state = new MnemopiSessionState({
			sessionId: "global-redaction",
			config: loadMnemopiConfig(settings, dbDir.path()),
			session: {} as never,
		});
		try {
			const id = await state.rememberScoped(
				`global token is ${NPM_TOKEN}`,
				{ source: `agent-${NPM_TOKEN}`, metadata: { context: `auth uses ${NPM_TOKEN}` } },
				state.getGlobalRetainTarget(),
			);
			expect(await state.globalMemory!.get(id!)).toMatchObject({
				content: "global token is [REDACTED]",
				source: "agent-[REDACTED]",
				metadata_json: JSON.stringify({ context: "auth uses [REDACTED]" }),
			});
		} finally {
			await state.dispose();
		}
	});

	it("handles a string memory and an absent options bag", () => {
		const [memory, options] = redactRememberWrite(`leak ${NPM_TOKEN}`, undefined);
		expect(memory).toBe("leak [REDACTED]");
		expect(options).toBeUndefined();
	});
});

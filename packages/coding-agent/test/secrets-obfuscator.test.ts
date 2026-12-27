/**
 * Tests for secrets regex parsing, compilation, and obfuscation.
 */

import { describe, expect, it, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import type { AgentToolResult } from "@oh-my-pi/pi-agent-core";
import { buildOpenAiNativeHistory } from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Context, ImageContent, Message } from "@oh-my-pi/pi-ai";
import { convertMessages } from "@oh-my-pi/pi-ai/providers/google-shared";
import { buildParams } from "@oh-my-pi/pi-ai/providers/openai-responses";
import type {
	ResponseFileSearchToolCall,
	ResponseFunctionWebSearch,
	ResponseInputItem,
	ResponseToolSearchOutputItemParam,
} from "@oh-my-pi/pi-ai/providers/openai-responses-wire";
import { buildResponsesInput } from "@oh-my-pi/pi-ai/providers/openai-shared";
import { isJsonSchemaValueValid } from "@oh-my-pi/pi-ai/utils/schema/json-schema-validator";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { richTextFromProviderText, richTextToMarkdownView } from "@oh-my-pi/pi-coding-agent/atoms/format";
import type { AsyncJob } from "@oh-my-pi/pi-coding-agent/async";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import {
	buildSecretObfuscator,
	builtinCredentialSecretEntries,
	collectEnvSecrets,
	getExistingSecretPlaceholderKey,
	getSecretPlaceholderKey,
	getSecretPlaceholderKeySync,
	loadSecrets,
} from "@oh-my-pi/pi-coding-agent/secrets";
import {
	collectNativeReplayRegexSecretValues,
	deobfuscateToolArguments,
	obfuscateMessages,
	obfuscateNativeReplay,
	obfuscateProviderContext,
	obfuscateToolArguments,
	obfuscateToolResult,
} from "@oh-my-pi/pi-coding-agent/secrets/message-transform";
import { type SecretEntry, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import {
	sanitizeSecretFriendlyName,
	secretEntriesNeedPlaceholderKey,
	secretEntryNeedsPlaceholderKey,
	stripPendingSecretPlaceholderSuffix,
} from "@oh-my-pi/pi-coding-agent/secrets/placeholder";
import { compileSecretRegex } from "@oh-my-pi/pi-coding-agent/secrets/regex";
import { regexRematchesInContext } from "@oh-my-pi/pi-coding-agent/secrets/replacement";
import { cfgSecretsEnabled } from "@oh-my-pi/pi-coding-agent/secrets/settings";
import { buildAsyncResultBatchMessage } from "@oh-my-pi/pi-coding-agent/session/async-job-delivery";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { TempDir } from "@oh-my-pi/pi-utils";
import { getActiveProfile, getAgentDir, setProfile } from "@oh-my-pi/pi-utils/dirs";

type AssistantContent = AssistantMessage["content"][number];

const KEY = "Q".repeat(43);
const plain = (content: string, extra: Partial<SecretEntry> = {}): SecretEntry => ({
	type: "plain",
	content,
	...extra,
});
const rx = (content: string, extra: Partial<SecretEntry> = {}): SecretEntry => ({ type: "regex", content, ...extra });
/** Plain secret whose friendly label normalizes to the `tok_abc123` value the regex protects. */
const tokCollision = (regex: Partial<SecretEntry> = {}): SecretObfuscator =>
	new SecretObfuscator([plain("OTHERSECRET", { friendlyName: "TOKABC123" }), rx("tok_[a-z0-9]+", regex)]);

function assistant(content: AssistantMessage["content"], extra: Partial<AssistantMessage> = {}): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: "anthropic-messages",
		provider: "anthropic",
		model: "test-model",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 1,
		...extra,
	};
}

const toolResult = (text: string): Message => ({
	role: "toolResult",
	toolCallId: "call-1",
	toolName: "bash",
	content: [{ type: "text", text }],
	isError: false,
	timestamp: 3,
});

describe("compileSecretRegex", () => {
	it.each([
		["i", "gi"],
		[undefined, "g"],
	])("compiles flags %p to %p", (flags, expected) => {
		const regex = compileSecretRegex("api[_-]?key\\s*=\\s*\\w+", flags);
		expect(regex.source).toBe("api[_-]?key\\s*=\\s*\\w+");
		expect(regex.flags).toBe(expected);
	});

	it("rejects invalid patterns and flags", () => {
		expect(() => compileSecretRegex("(")).toThrow();
		expect(() => compileSecretRegex("x", "zz")).toThrow();
	});
});

it("redacts from a slash-delimited Unicode set without changing excluded characters", () => {
	const obfuscator = new SecretObfuscator([rx(String.raw`/[[\p{L}]--[a-z]]+/v`)]);
	const secret = "帳戶密碼測試資料";
	const input = `public ${secret} reserved`;
	const output = obfuscator.obfuscate(input);
	expect(output).toStartWith("public ");
	expect(output).toEndWith(" reserved");
	expect(output).not.toContain(secret);
	expect(obfuscator.deobfuscate(output)).toBe(input);
});

describe("Unicode empty regex matches", () => {
	// A broken scan loops synchronously forever, so bound the real RegExp calls
	// and surface the lack of progress as a failure instead of hanging the suite.
	function finishScan<T>(scan: () => T): T {
		const exec = RegExp.prototype.exec;
		let emptyMatches = 0;
		const execSpy = spyOn(RegExp.prototype, "exec").mockImplementation(function (this: RegExp, text: string) {
			const match = exec.call(this, text);
			if (match?.[0] === "" && (this.unicode || this.unicodeSets)) {
				emptyMatches++;
				if (emptyMatches > 64) throw new Error("Unicode empty-match scan stopped making progress");
			}
			return match;
		});
		try {
			return scan();
		} finally {
			execSpy.mockRestore();
		}
	}
	const optionalSecret = () => new SecretObfuscator([rx("(?:SECRET123)?", { flags: "u" })]);

	it.each(["u", "v"])("finishes secret-value collection in Unicode mode %s", flags => {
		const obfuscator = new SecretObfuscator([rx("(?:secret)?", { flags })]);
		expect(finishScan(() => obfuscator.obfuscate("😀"))).toBe("😀");
	});

	it("finishes match collection before redacting a later secret", () => {
		const obfuscator = optionalSecret();
		const output = finishScan(() => obfuscator.obfuscate("😀SECRET123"));
		expect(output).not.toContain("SECRET123");
		expect(obfuscator.deobfuscate(output)).toBe("😀SECRET123");
	});

	it("finishes prefix scans without stranding the cut inside a code point", () => {
		expect(finishScan(() => optionalSecret().redactionPrefixEnd("😀SECRET123", 1))).toBe(1);
	});

	it("finishes replacement-context probes around an earlier supplementary character", () => {
		const regex = compileSecretRegex("(?:TOKEN)?", "u");
		expect(finishScan(() => regexRematchesInContext("B", regex, { text: "😀A", start: 2, end: 3 }))).toBe(false);
	});
});

describe("SecretObfuscator stream cuts", () => {
	it("settles only prefixes whose redaction the rest of the text cannot change", () => {
		const obfuscator = new SecretObfuscator(
			[
				...builtinCredentialSecretEntries(),
				{ type: "plain", content: "open sesame now" },
				{ type: "regex", content: "(?:alpha|gamma)\\s+beta" },
			],
			"Q".repeat(43),
		);
		const armor = (edge: string) => `-----${edge} PRIVATE KEY-----`;
		const text = [
			"Intro words before anything else.",
			"say open sesame now please",
			`token gh${"p_"}Zx9Qm2Lp7Rt4Vb8Nc1Kd5Hf3Jg6Ws0YeAa1Bb done`,
			`Authorization: ${"Bearer"} abcdefghijklmnopqrstuvwx1234 ok`,
			"alpha  beta then gamma\nbeta",
			armor("BEGIN"),
			"MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
			armor("END"),
			"trailing words that let everything above settle, with enough of them to pass the window.",
		].join("\n");
		const whole = obfuscator.obfuscate(text);
		for (const secret of ["sesame", "Zx9Qm2", "abcdefghij", "alpha  beta", "gamma\nbeta", "MIIEvQ"]) {
			expect(whole).not.toContain(secret);
		}
		let cut = 0;
		for (let length = 1; length <= text.length; length++) {
			const next = obfuscator.streamPrefixEnd(text.slice(0, length), cut);
			expect(next).toBeGreaterThanOrEqual(cut);
			cut = next;
			expect(whole.startsWith(obfuscator.obfuscate(text.slice(0, cut)))).toBe(true);
		}
		expect(cut).toBeGreaterThan(text.indexOf("trailing"));
	});
});

describe("builtinCredentialSecretEntries", () => {
	// Issue #6968: unconfigured credential-shaped tokens must be hidden from the
	// provider AND restored byte-exact in tool-call arguments (edit `old_string`).
	it.each([
		["MOONSHOT_API_KEY=", `sk-${"a1B-c2D".repeat(7)}e3F`],
		["MOONSHOT_API_KEY=", `ghp_${"aB1".repeat(12)}`],
		["MOONSHOT_API_KEY=", `glpat-${"xY2-".repeat(5)}`],
		["aws_access_key_id = ", `AKIA${"Z9".repeat(8)}`],
		["google api key: ", `AIza${"xQ9_".repeat(8)}abc`],
		["SLACK_BOT_TOKEN=", `xoxb-${"1a2B".repeat(6)}`],
		["//registry.npmjs.org/:_authToken=", `npm_${"Cd34".repeat(9)}`],
		["stripe secret: ", `sk_live_${"Ef56".repeat(6)}`],
		["endpoint_secret = ", `whsec_${"Gh78".repeat(8)}`],
		["HF_TOKEN=", `hf_${"Ij90".repeat(8)}ab`],
		["SENDGRID_API_KEY=", `SG.${"K1".repeat(11)}.${"M2".repeat(21)}M`],
		["id_token: ", `eyJ${"N3".repeat(10)}.eyJ${"O4".repeat(10)}.${"P5".repeat(13)}P`],
		["Authorization: Bearer ", `${"Q7w".repeat(13)}Z`],
	])("hides the credential after %p and restores it in tool-call arguments", (prefix, secret) => {
		const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries());
		const line = `${prefix}${secret}`;
		const providerView = obfuscator.obfuscate(line);
		expect(providerView).toStartWith(prefix);
		expect(providerView).not.toContain(secret);
		// Re-obfuscation is a fixed point: the placeholder itself is never re-matched.
		expect(obfuscator.obfuscate(providerView)).toBe(providerView);
		expect(deobfuscateToolArguments(obfuscator, { old_string: providerView }).old_string).toBe(line);
	});

	it("hides a multi-line PEM private key block as a single placeholder", () => {
		const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries());
		const dash = "-".repeat(5);
		const bodyLine = "A".repeat(64);
		const pem = `${dash}BEGIN RSA PRIVATE KEY${dash}\n${bodyLine}\n${bodyLine}\n${dash}END RSA PRIVATE KEY${dash}`;
		const input = `before line\n${pem}\nafter line`;

		const providerView = obfuscator.obfuscate(input);

		expect(providerView).toMatch(/^before line\n\$\$[^$]+\$\$\nafter line$/);
		expect(deobfuscateToolArguments(obfuscator, { old_string: providerView }).old_string).toBe(input);
	});

	it("leaves publishable keys, identifiers, and plain hashes alone", () => {
		const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries());
		const input = [
			`publishable = pk_live_${"Ab12".repeat(6)}`,
			"token = get_token_expiry_seconds()",
			`commit ${"a1b2c3d4".repeat(5)}`,
			"keyboard_shortcut_secret_value",
		].join("\n");
		expect(obfuscator.obfuscate(input)).toBe(input);
	});
});

describe("collectEnvSecrets connection URLs", () => {
	const pw = "pw0123456789ab";
	const dsn = `postgres://app:${pw}@db.internal:5432/shop`;
	it.each([
		{ name: "DSN", url: dsn, present: [pw], absent: [dsn] },
		{
			name: "percent-encoded",
			url: "postgres://app:p%40ss12345678%3Ax@db.internal:5432/shop",
			present: ["p%40ss12345678%3Ax", "p@ss12345678:x"],
			absent: [],
		},
		{ name: "userless", url: `redis://:${pw}@redis.internal:6379/0`, present: [pw], absent: [] },
		{
			name: "raw at sign",
			url: "postgres://app:passwrd1@correcthorse@db.internal/shop",
			present: ["passwrd1@correcthorse"],
			absent: [],
		},
		{ name: "short password", url: "postgres://app:pw@db.internal:5432/shop", present: [], absent: ["pw"] },
		{ name: "non-URL value", url: "hello-world-value-123", present: [], absent: ["hello-world-value-123"] },
	])("registers connection-URL passwords: $name", ({ name, url, present, absent }) => {
		const envName = `OMP_TEST_CONNURL_${name.replace(/\W/g, "_").toUpperCase()}`;
		process.env[envName] = url;
		try {
			const entries = collectEnvSecrets();
			for (const value of present) {
				expect(entries.find(e => e.content === value)).toMatchObject({ type: "plain", mode: "obfuscate" });
				expect(new SecretObfuscator(entries).obfuscate(url)).not.toContain(value);
			}
			for (const value of absent) expect(entries.some(e => e.content === value)).toBe(false);
		} finally {
			delete process.env[envName];
		}
	});
});

describe("lazy placeholder key", () => {
	// Built-in credential entries match dynamically, so the key provider runs only
	// when a credential is actually obfuscated, and only once.
	it("resolves the key provider only on the first real credential match", () => {
		let resolutions = 0;
		const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries(), () => {
			resolutions++;
			return crypto.randomBytes(32).toString("base64url");
		});
		obfuscator.obfuscate("MOONSHOT_API_KEY=huntsville");
		expect(resolutions).toBe(0);

		const token = `sk-${"a1B-c2D".repeat(7)}e3F`;
		const providerView = obfuscator.obfuscate(`MOONSHOT_API_KEY=${token}`);
		obfuscator.obfuscate(`repeat: ${token}`);
		expect(resolutions).toBe(1);
		expect(providerView).not.toContain(token);
		expect(deobfuscateToolArguments(obfuscator, { old_string: providerView }).old_string).toBe(
			`MOONSHOT_API_KEY=${token}`,
		);
	});

	it("redacts a lazily resolved key from the same input that triggers resolution", () => {
		const key = "K".repeat(43);
		const obfuscator = new SecretObfuscator(builtinCredentialSecretEntries(), () => key);
		const token = `sk-${"a1B-c2D".repeat(7)}e3F`;
		const providerView = obfuscator.obfuscate(`key=${key}\ncredential=${token}`);
		expect(providerView).not.toContain(key);
		expect(providerView).not.toContain(token);
	});

	it("getSecretPlaceholderKeySync creates the key file on demand and shares it with the async readers", async () => {
		const dir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-lazy-placeholder-key-"));
		try {
			expect(await getExistingSecretPlaceholderKey(dir)).toBeUndefined();
			const key = getSecretPlaceholderKeySync(dir);
			expect(key).toMatch(/^[A-Za-z0-9_-]{43}$/);
			expect(await getExistingSecretPlaceholderKey(dir)).toBe(key);
			expect(await getSecretPlaceholderKey(dir)).toBe(key);
		} finally {
			await fs.rm(dir, { recursive: true, force: true });
		}
	});
});

describe("SecretObfuscator named secrets", () => {
	it("reads legacy boolean settings as explicitly enabled or disabled, not auto", () => {
		expect(cfgSecretsEnabled.get(Settings.isolated({ "secrets.enabled": true }))).toBe("on");
		expect(cfgSecretsEnabled.get(Settings.isolated({ "secrets.enabled": false }))).toBe("off");
	});

	it("round-trips an explicit short PIN by either token without returning plaintext in display metadata", () => {
		const obfuscator = new SecretObfuscator([], KEY);
		const pin = "0420";
		const token = obfuscator.registerNamedSecret("door-pin", pin);
		const bare = token.replace("DOORPIN_", "");
		expect(token).toMatch(/^\$\$DOORPIN_/);
		expect(obfuscator.obfuscate(`enter ${pin}`)).toBe(`enter ${token}`);
		for (const spelling of [token, bare]) {
			expect(obfuscator.describePlaceholder(spelling)).toEqual({ id: "door-pin", ephemeral: false, n: undefined });
			expect(obfuscator.deobfuscate(spelling)).toBe(pin);
		}
		expect(obfuscator.describePlaceholder("$$NOTMINTED:M$$")).toBeUndefined();
		expect(obfuscator.describePlaceholder(token.replace(/^\$\$|\$\$$/g, "xx"))).toBeUndefined();
		expect(() => obfuscator.registerNamedSecret("door-pin", "")).toThrow("A secret cannot be empty");
		expect(obfuscator.placeholderForNamedSecret("door-pin")).toBe(token);
	});

	it("replaces a cached outbound projection and revokes both aliases when a named value rotates", () => {
		const obfuscator = new SecretObfuscator([], KEY);
		const oldValue = "former-password";
		const oldToken = obfuscator.registerNamedSecret("remote", oldValue);
		const oldKey = obfuscator.projectionKey;
		const newValue = "current-password";
		const input = `${oldValue} ${newValue}`;
		expect(obfuscator.batch(() => obfuscator.obfuscate(input))).toBe(`${oldToken} ${newValue}`);

		const newToken = obfuscator.registerNamedSecret("remote", newValue);
		expect(obfuscator.projectionKey).not.toBe(oldKey);
		expect(obfuscator.batch(() => obfuscator.obfuscate(input))).toBe(`${oldValue} ${newToken}`);
		for (const spelling of [oldToken, oldToken.replace("REMOTE_", "")]) {
			expect(obfuscator.describePlaceholder(spelling)).toBeUndefined();
			expect(obfuscator.deobfuscate(spelling)).toBe(spelling);
		}
		expect(obfuscator.deobfuscate(newToken)).toBe(newValue);

		const enabledKey = obfuscator.projectionKey;
		obfuscator.setObfuscating(false);
		expect(obfuscator.projectionKey).not.toBe(enabledKey);
		expect(obfuscator.obfuscate(newValue)).toBe(newValue);
		expect(obfuscator.deobfuscate(newToken)).toBe(newValue);
	});

	it.each([
		{ source: "plain", entry: plain("configured-password") },
		{ source: "regex", entry: rx("configured-[a-z]+") },
	])("keeps a $source scanner token usable after named takeover and removal", ({ entry }) => {
		const value = "configured-password";
		const obfuscator = new SecretObfuscator([entry], KEY);
		const scannerToken = obfuscator.obfuscate(value);
		expect(obfuscator.describePlaceholder(scannerToken)).toEqual({});

		const namedToken = obfuscator.registerNamedSecret("server", value);
		expect(obfuscator.obfuscate(value)).toBe(namedToken);
		expect(obfuscator.deobfuscate(scannerToken)).toBe(value);

		expect(obfuscator.removeNamedSecret("server")).toBe(true);
		expect(obfuscator.obfuscate(value)).toBe(scannerToken);
		expect(obfuscator.describePlaceholder(scannerToken)).toEqual({});
		expect(obfuscator.deobfuscate(scannerToken)).toBe(value);
	});

	it("retains a shared bare alias until all named owners are removed", () => {
		const obfuscator = new SecretObfuscator([], KEY);
		const value = "shared-password";
		const first = obfuscator.registerNamedSecret("alpha", value);
		const ephemeralId = "e-d4e5f6";
		obfuscator.registerNamedSecret(ephemeralId, value, { ephemeral: true, n: 2 });
		const bare = first.replace("ALPHA_", "");

		expect(obfuscator.describePlaceholder(bare)?.id).toBe(ephemeralId);
		expect(obfuscator.describeNamedSecret("alpha")?.ephemeral).toBe(false);
		obfuscator.removeNamedSecret(ephemeralId);
		expect(obfuscator.findNamedSecretIdByValue(value)).toBe("alpha");
		expect(obfuscator.obfuscate(value)).toBe(first);
		expect(obfuscator.describePlaceholder(bare)?.id).toBe("alpha");
		expect(obfuscator.deobfuscate(bare)).toBe(value);

		obfuscator.removeNamedSecret("alpha");
		expect(obfuscator.describePlaceholder(bare)).toBeUndefined();
		expect(obfuscator.deobfuscate(bare)).toBe(bare);
	});

	it("omits a formerly safe friendly prefix once a new secret collides with it", () => {
		const obfuscator = new SecretObfuscator([], KEY);
		const value = "sensitive-password";
		const original = obfuscator.registerNamedSecret("drive-access", value);
		expect(original).toMatch(/^\$\$DRIVEACCESS_/);
		const ephemeral = obfuscator.registerNamedSecret("e-a1b2c3", "ACCESS", { ephemeral: true, n: 4 });
		expect(obfuscator.describePlaceholder(ephemeral)).toEqual({ id: "e-a1b2c3", ephemeral: true, n: 4 });
		expect(obfuscator.nextEphemeralIndex()).toBe(5);

		const current = obfuscator.placeholderForNamedSecret("drive-access")!;
		expect(current).not.toContain("ACCESS");
		expect(obfuscator.deobfuscate(current)).toBe(value);
	});

	it("creates a persisted placeholder key only for named secrets in auto mode and protects it one-way", async () => {
		using dir = TempDir.createSync("pi-named-obfuscator-");
		const options = { cwd: dir.path(), agentDir: dir.path(), keyDir: dir.path(), includeScanner: false };
		const configured = "not-a-session-secret";
		await Bun.write(dir.join("secrets.yml"), `- type: plain\n  content: ${configured}\n`);
		expect(await buildSecretObfuscator(options)).toBeUndefined();
		expect(await getExistingSecretPlaceholderKey(dir.path())).toBeUndefined();

		const first = await buildSecretObfuscator({
			...options,
			namedSecrets: [{ id: "saved", value: "my-saved-password", ephemeral: false }],
		});
		const key = (await getExistingSecretPlaceholderKey(dir.path()))!;
		const token = first!.placeholderForNamedSecret("saved");
		expect(first!.obfuscate(configured)).toBe(configured);
		expect(first!.obfuscate(key)).not.toContain(key);
		expect(() => first!.registerNamedSecret("placeholder-key", key)).toThrow(
			"Encryption keys cannot be registered as named secrets",
		);

		const restored = await buildSecretObfuscator({ ...options, namedSecrets: first!.getNamedSecrets() });
		expect(restored!.placeholderForNamedSecret("saved")).toBe(token);
		const unrelated = await buildSecretObfuscator(options);
		expect(unrelated!.describePlaceholder(token!)).toBeUndefined();
		expect(unrelated!.deobfuscate(token!)).toBe(token!);
		expect(unrelated!.obfuscate(key)).not.toContain(key);

		const scanner = await buildSecretObfuscator({ ...options, includeScanner: true });
		expect(scanner!.obfuscate(configured)).not.toContain(configured);
		expect(scanner!.describePlaceholder(token!)).toBeUndefined();
	});
});

describe("SecretObfuscator message transforms", () => {
	const secret = "SUPER_SECRET_TOKEN_12345";
	const obfuscator = new SecretObfuscator([plain(secret)]);

	it("deobfuscates placeholders through tool-call arguments", () => {
		const regexObfuscator = new SecretObfuscator([rx("api[_-]?key\\s*=\\s*\\w+", { flags: "i" })]);
		const original = { cmd: "API_KEY=abc and api-key=def", status: "ok", nested: { note: "API_KEY=zzz" } };
		const obfuscated = {
			cmd: regexObfuscator.obfuscate(original.cmd),
			status: original.status,
			nested: { note: regexObfuscator.obfuscate(original.nested.note) },
		};
		expect(JSON.stringify(obfuscated)).not.toContain("API_KEY=abc");
		expect(deobfuscateToolArguments(regexObfuscator, obfuscated)).toEqual(original);
	});

	it("masks tool result text, detail keys and values, and provider metadata without rewriting image bytes", () => {
		const obfuscator = new SecretObfuscator([rx("srv_[a-z0-9]{12}", { friendlyName: "server" })], KEY);
		const pin = "0420";
		const scannerValue = `srv_${"xy12".repeat(3)}`;
		const pinToken = obfuscator.registerNamedSecret("door-pin", pin);
		// The bytes happen to contain the PIN's literal digits, but they are opaque.
		const image: ImageContent = { type: "image", data: "QUJD0420REVG", mimeType: "image/png" };
		const result: AgentToolResult<unknown> = {
			content: [{ type: "text", text: `Token: ${scannerValue}` }, image],
			details: { files: { [`path/${scannerValue}`]: [{ pin, status: "locked" }] } },
			providerMetadata: {
				type: "computer",
				screenshot: { type: "computer_screenshot", file_id: `file-${pin}` },
				acknowledgedSafetyChecks: [{ id: "check_1", message: `Lock ${scannerValue}` }],
			},
		};

		const masked = obfuscateToolResult(obfuscator, result);
		const text = masked.content[0];
		if (text?.type !== "text") throw new Error("expected redacted tool output");
		const scannerToken = text.text.slice("Token: ".length);
		expect(text.text).toMatch(/^Token: \$\$SERVER_[A-Z0-9]+:L\$\$$/);
		expect(obfuscator.describePlaceholder(scannerToken)).toEqual({});
		expect(masked.details).toEqual({ files: { [`path/${scannerToken}`]: [{ pin: pinToken, status: "locked" }] } });
		expect(masked.providerMetadata).toEqual({
			type: "computer",
			screenshot: { type: "computer_screenshot", file_id: `file-${pinToken}` },
			acknowledgedSafetyChecks: [{ id: "check_1", message: `Lock ${scannerToken}` }],
		});
		expect(masked.content[1]).toBe(image);
		expect(obfuscateToolResult(obfuscator, masked)).toBe(masked);
	});

	it("obfuscates conversation messages but passes the system prompt and tool schemas through by reference", () => {
		const parameters = type({ note: "string" }).describe(`write ${secret}`);
		const context: Context = {
			systemPrompt: [`workspace contains ${secret}`],
			messages: [{ role: "user", content: `use ${secret}`, timestamp: 1 }],
			tools: [{ name: "extension_tool", description: `preserve ${secret}`, parameters }],
		};

		const obfuscated = obfuscateProviderContext(obfuscator, context);

		expect(JSON.stringify(obfuscated.messages)).not.toContain(secret);
		expect(obfuscator.deobfuscate(JSON.stringify(obfuscated.messages))).toContain(secret);
		expect(obfuscated.systemPrompt).toBe(context.systemPrompt);
		expect(obfuscated.tools).toBe(context.tools);
	});

	it("redacts a background bash job's command and output in its agent-attributed notice", () => {
		const job = {
			type: "bash",
			status: "completed",
			label: "curl",
			process: { command: `curl -H "Authorization: ${secret}" https://example.test` },
		} as unknown as AsyncJob;
		const notice = buildAsyncResultBatchMessage([
			{ jobId: "bg_1", result: `token is ${secret}`, job, durationMs: 5, epoch: 0 },
		]);
		if (!notice) throw new Error("expected a background job notice");

		const serialized = JSON.stringify(
			obfuscateProviderContext(obfuscator, { messages: convertToLlm([notice]) }).messages,
		);

		expect(serialized).not.toContain(secret);
		expect(obfuscator.deobfuscate(serialized)).toContain(`Authorization: ${secret}`);
		expect(obfuscator.deobfuscate(serialized)).toContain(`token is ${secret}`);
	});

	it("redacts every message role and attribution, including assistant replay fields", () => {
		const messages: Message[] = [
			{ role: "user", content: `user says ${secret}`, timestamp: 1 },
			{ role: "developer", content: `system reminder ${secret}`, timestamp: 1 },
			{ role: "developer", content: `<file>${secret}</file>`, attribution: "user", timestamp: 1 },
			assistant(
				[
					{
						type: "toolCall",
						id: "call_1",
						name: "handoff",
						arguments: { note: secret },
						intent: `handoff ${secret}`,
					},
				],
				{ stopReason: "toolUse" },
			),
			toolResult(`tool output ${secret}`),
			{
				role: "developer",
				content: [{ type: "text", text: `background job output ${secret}` }],
				attribution: "agent",
				timestamp: 1,
			},
		];
		for (const message of obfuscateMessages(obfuscator, messages)) {
			expect(JSON.stringify(message)).not.toContain(secret);
		}
	});

	it("obfuscates file metadata on a replayed compaction payload but keeps the block verbatim", () => {
		const message: Message = {
			role: "user",
			content: "Prior model work available.",
			timestamp: 1,
			providerPayload: {
				type: "anthropicCompaction",
				provider: "anthropic",
				content: "## Goal\nAudit the handlers.",
				filesText: `<files>\n# /repo/\n${secret}.key (Read)\n</files>`,
				retainedFiles: [{ text: `<files>\n# /repo/\n${secret}.old (Read)\n</files>`, after: 0 }],
			},
		};

		const [obfuscated] = obfuscateMessages(obfuscator, [message]);
		if (obfuscated?.role !== "user") throw new Error("expected user message");
		const payload = obfuscated.providerPayload;
		if (payload?.type !== "anthropicCompaction") throw new Error("expected compaction payload");
		expect(payload.filesText).not.toContain(secret);
		expect(obfuscator.deobfuscate(payload.filesText ?? "")).toContain(secret);
		expect(payload.retainedFiles?.[0]?.text).not.toContain(secret);
		expect(payload.retainedFiles?.[0]?.after).toBe(0);
		// The replayed block stays byte-identical to the API summary.
		expect(payload.content).toBe("## Goal\nAudit the handlers.");
	});

	it("never rewrites inline image bytes", () => {
		// Rewriting a base64 payload that contains the secret would corrupt the data URL.
		const imageData = `iVBORw0KGgo${secret}AAAASUVORK5CYII=`;
		const message: Message = {
			role: "toolResult",
			toolCallId: "call_1",
			toolName: "read",
			content: [
				{ type: "text", text: `read ${secret}` },
				{ type: "image", data: imageData, mimeType: "image/png" },
			],
			isError: false,
			timestamp: 1,
		};

		const [obfuscated] = obfuscateMessages(obfuscator, [message]) as [typeof message];
		const [text, image] = obfuscated.content;
		expect(image.type === "image" && image.data).toBe(imageData);
		expect(text.type === "text" && text.text.includes(secret)).toBe(false);
	});

	it.each([plain("esp"), rx("esp")])("ignores secrets shorter than 8 characters (%p)", entry => {
		const input = "the response despite whitespace";
		expect(new SecretObfuscator([entry]).obfuscate(input)).toBe(input);
	});
});

describe("getSecretPlaceholderKey", () => {
	// Isolate under a fresh $HOME so the default-arg path resolves through the
	// same `getAgentDir()` the runtime uses without touching the real home.
	async function withTempAgentHome(run: () => Promise<void>): Promise<void> {
		const originalProfile = getActiveProfile();
		const originalHome = process.env.HOME;
		const tempHomeDir = await fs.mkdtemp(path.join(os.tmpdir(), "omp-secret-key-"));
		process.env.HOME = tempHomeDir;
		const homedirSpy = spyOn(os, "homedir").mockReturnValue(tempHomeDir);
		try {
			setProfile(undefined);
			await run();
		} finally {
			setProfile(originalProfile);
			homedirSpy.mockRestore();
			if (originalHome === undefined) delete process.env.HOME;
			else process.env.HOME = originalHome;
			await fs.rm(tempHomeDir, { recursive: true, force: true });
		}
	}
	async function writeProfileKey(profile: string, key: string): Promise<string> {
		setProfile(profile);
		await fs.mkdir(getAgentDir(), { recursive: true });
		const keyPath = path.join(getAgentDir(), "secret-placeholder.key");
		await fs.writeFile(keyPath, key);
		return keyPath;
	}

	it("caches placeholder keys per profile agent dir", async () => {
		await withTempAgentHome(async () => {
			await writeProfileKey("alpha", "A".repeat(43));
			expect(await getSecretPlaceholderKey()).toBe("A".repeat(43));
			await writeProfileKey("beta", "B".repeat(43));
			expect(await getSecretPlaceholderKey()).toBe("B".repeat(43));
		});
	});

	it("rejects an invalid key for obfuscation but treats it as absent for redaction", async () => {
		await withTempAgentHome(async () => {
			await writeProfileKey("invalid-existing", "abc123");
			// A corrupt key must not block replace-only startup; the obfuscate-mode loader still rejects it.
			await expect(getExistingSecretPlaceholderKey()).resolves.toBeUndefined();
			await expect(getSecretPlaceholderKey()).rejects.toThrow("secret placeholder key");
		});
	});

	it("retries empty existing placeholder key files without creating a new one", async () => {
		await withTempAgentHome(async () => {
			const keyPath = await writeProfileKey("race", "");
			// Real delay: exercises the retry loop against an actual concurrent write.
			const writer = Bun.sleep(25).then(() => fs.writeFile(keyPath, "C".repeat(43)));
			await expect(getExistingSecretPlaceholderKey()).resolves.toBe("C".repeat(43));
			await writer;
		});
	});
});

describe("SecretObfuscator placeholders", () => {
	const BARE = /^\$\$[A-Z0-9]+:L\$\$$/;
	const ANY_BARE = /^\$\$[A-Z0-9]{4,}(?::[ULCM])?\$\$$/;
	const TWO_BARE = /^use \$\$[A-Z0-9]{4,}(?::[ULCM])?\$\$ and \$\$[A-Z0-9]{4,}(?::[ULCM])?\$\$ now$/;
	const PLAIN_THEN_REGEX = /^use \$\$[A-Z0-9]{4,}:U\$\$ and \$\$[A-Z0-9]{4,}:L\$\$ now$/;
	const LONG_SECRET = "github_pat_abcdefghijklmnopqrstuvwxyz0123456789";

	interface PlaceholderCase {
		name: string;
		entries: SecretEntry[];
		key?: string;
		/** Obfuscated first (a prior-call placeholder); its output is passed to `input`. */
		prime?: string;
		input: string | ((token: string) => string);
		absent?: string[];
		shape?: RegExp;
		exact?: (token: string) => string;
		restored?: string;
		keepsToken?: boolean;
		/** A fresh obfuscator with the same key must also leave the output unchanged. */
		restart?: boolean;
		check?: (out: string, token: string, obf: SecretObfuscator) => void;
	}

	// Every case also asserts re-obfuscation is a fixed point: prior turns re-enter
	// obfuscate() every request, so any drift busts the provider prompt cache.
	const cases: PlaceholderCase[] = [
		// Friendly-name prefixes.
		{
			name: "prefixes plain secret placeholders with sanitized friendly names",
			entries: [plain("github_pat_abc123", { friendlyName: "GitHub Token!" })],
			input: "use github_pat_abc123 now",
			shape: /^use \$\$GITHUBTOKEN_[A-Z0-9]+:L\$\$ now$/,
			restored: "use github_pat_abc123 now",
		},
		{
			name: "uses regex entry friendly names for discovered matches",
			entries: [rx("tok_[a-z0-9]+", { friendlyName: "API Key" })],
			input: "use tok_abc123 please",
			shape: /^use \$\$APIKEY_[A-Z0-9]+:L\$\$ please$/,
			restored: "use tok_abc123 please",
		},
		{
			name: "does not replace plain secrets inside generated friendly placeholders",
			entries: [plain("long-secret-token", { friendlyName: "token" }), plain("TOKENABC")],
			input: "long-secret-token TOKENABC",
			shape: /^\$\$TOKEN_[A-Z0-9]+:L\$\$ \$\$[A-Z0-9]+:U\$\$$/,
			restored: "long-secret-token TOKENABC",
		},
		{
			name: "redacts configured secrets that already look like placeholders",
			entries: [plain("#PASSWORD123#")],
			input: "value #PASSWORD123#",
			shape: /^value \$\$[A-Z0-9]+:U\$\$$/,
			restored: "value #PASSWORD123#",
		},
		// Friendly labels that would expose a secret fall back to a bare placeholder.
		{
			name: "withholds a friendlyName that is a case/punctuation variant of its own secret",
			entries: [plain("github_pat_abc123", { friendlyName: "GitHub_Pat_Abc123" })],
			input: "github_pat_abc123",
			absent: ["GITHUBPATABC123_"],
			shape: BARE,
			restored: "github_pat_abc123",
		},
		...[LONG_SECRET, "GITHUBPATABCDEFGHIJKLMNOPQRSTUVW"].map((friendlyName): PlaceholderCase => ({
			name: `withholds friendlyName ${friendlyName} on a placeholder-shaped secret`,
			entries: [plain(LONG_SECRET, { friendlyName })],
			input: LONG_SECRET,
			absent: [friendlyName],
			shape: BARE,
			restored: LONG_SECRET,
		})),
		// Raw match of its own pattern, and the normalized form of a value it discovers.
		...["tok_abc123", "TOKABC123"].map((friendlyName): PlaceholderCase => ({
			name: `withholds regex friendlyName ${friendlyName} that spells a value the regex discovers`,
			entries: [rx("tok_[a-z0-9]+", { friendlyName })],
			input: "use tok_abc123 now",
			absent: ["TOKABC123_"],
			shape: /^use \$\$[A-Z0-9]+:L\$\$ now$/,
			restored: "use tok_abc123 now",
		})),
		{
			name: "withholds an unrelated regex label normalizing to a value a later regex discovers in the same input",
			entries: [rx("zeta_[a-z0-9]+", { friendlyName: "TOKABC123" }), rx("tok_[a-z0-9]+")],
			input: "use zeta_secret1 and tok_abc123 now",
			absent: ["TOKABC123_", "zeta_secret1", "tok_abc123"],
			shape: TWO_BARE,
			restored: "use zeta_secret1 and tok_abc123 now",
		},
		// The replace phase can produce text a later regex protects; one-way `X` is never restored.
		...[plain("X"), rx("X")].map((producer): PlaceholderCase => ({
			name: `withholds an unrelated regex label normalizing to a value a ${producer.type} replace mapping produces`,
			entries: [
				{ ...producer, mode: "replace", replacement: "tok_abc123" },
				rx("zeta_[a-z0-9]+", { friendlyName: "TOKABC123" }),
				rx("tok_[a-z0-9]+"),
			],
			input: "use X and zeta_secret1 now",
			absent: ["TOKABC123_", "zeta_secret1", "tok_abc123"],
			shape: TWO_BARE,
			restored: "use tok_abc123 and zeta_secret1 now",
		})),
		{
			// Plain placeholders are minted in the constructor, before any replace forecast.
			name: "withholds a plain secret's own label normalizing to a value a later regex replace produces",
			entries: [
				plain("OTHERSECRET", { friendlyName: "TOKABC123" }),
				rx("X", { mode: "replace", replacement: "tok_abc123" }),
				rx("tok_[a-z0-9]+"),
			],
			input: "use OTHERSECRET and X now",
			absent: ["TOKABC123_", "OTHERSECRET", "tok_abc123"],
			shape: PLAIN_THEN_REGEX,
			restored: "use OTHERSECRET and tok_abc123 now",
		},
		{
			// The forecast must simulate the default `X` -> `Z` hop that feeds the custom `Z` entry.
			name: "withholds a plain secret's own label normalizing to a value produced through a default replace hop",
			entries: [
				plain("OTHERSECRET", { friendlyName: "TOKABC123" }),
				rx("X", { mode: "replace" }),
				rx("Z", { mode: "replace", replacement: "tok_abc123" }),
				rx("tok_[a-z0-9]+"),
			],
			input: "use OTHERSECRET and X now",
			absent: ["TOKABC123_", "OTHERSECRET", "tok_abc123"],
			shape: PLAIN_THEN_REGEX,
			restored: "use OTHERSECRET and tok_abc123 now",
		},
		// Regex entries are compiled before any placeholder is minted, so declaration order does not matter.
		...[plain("LEAKTOKEN"), rx("LEAKTOKEN")].map((other): PlaceholderCase => ({
			name: `withholds a friendly name matched by a later-declared ${other.type} secret`,
			entries: [plain("ABCDEFGH", { friendlyName: "LEAKTOKEN" }), other],
			input: "ABCDEFGH",
			absent: ["LEAKTOKEN"],
			shape: ANY_BARE,
			restored: "ABCDEFGH",
		})),
		// Regex matches overlapping generated placeholders.
		{
			name: "redacts regex matches after rejected placeholder-shaped text",
			entries: [plain("ABCDEFGH"), rx("SECRET[A-Z]{12}", { mode: "replace" })],
			input: "#SECRETUVKABCDEFGHI",
			absent: ["SECRET", "ABCDEFGH"],
		},
		{
			name: "redacts regex matches that span known placeholders",
			entries: [plain("abcdefgh"), rx("api_key=\\S+", { friendlyName: "api-key" })],
			input: "api_key=abcdefghXYZ",
			shape: /^\$\$APIKEY_[A-Z0-9]+:M\$\$$/,
			restored: "api_key=abcdefghXYZ",
		},
		{
			name: "redacts bounded obfuscate regex spans around generated placeholders",
			entries: [plain("abcdefgh"), rx("api_key=[A-Za-z0-9]{11}", { friendlyName: "api-key" })],
			input: "api_key=abcdefghXYZ",
			shape: /^\$\$APIKEY_[A-Z0-9]+:M\$\$$/,
			restored: "api_key=abcdefghXYZ",
		},
		{
			name: "redacts literal hash-delimited text inside regex matches",
			entries: [rx("api_key=\\S+", { friendlyName: "api-key" })],
			key: "F".repeat(43),
			input: "api_key=#XRRS#",
			shape: /^\$\$APIKEY_[A-Z0-9]+(?::[ULCM])?\$\$$/,
			restored: "api_key=#XRRS#",
		},
		{
			// The key is chosen so the placeholder itself contains `XYZ`.
			name: "obfuscates bounded regex remainders around prior placeholders",
			entries: [plain("abcdefgh"), rx("api_key=[A-Za-z0-9]{11}", { friendlyName: "api-key" })],
			key: "collision-6422",
			prime: "abcdefgh",
			input: t => `api_key=${t}XYZ`,
			absent: ["api_key="],
			keepsToken: true,
			restored: "api_key=abcdefghXYZ",
			check: (out, token) => {
				expect(token).toContain("XYZ");
				expect(out.replaceAll(token, "")).not.toContain("XYZ");
			},
		},
		{
			// `[A-Z]{6}` is below the short-match floor even when extended across the placeholder.
			name: "skips sub-threshold obfuscate regex matches that straddle a generated placeholder",
			entries: [plain("SECRETUV"), rx("[A-Z]{6}")],
			input: "XXSECRETUVYY",
			absent: ["SECRETUV"],
			shape: /^XX\$\$.+\$\$YY$/,
			restored: "XXSECRETUVYY",
		},
		{
			name: "leaves placeholders intact when a regex match cuts across their expanded value",
			entries: [plain("ABCDEFGH"), rx("[A-Z]{8}")],
			input: "YYBBABCDEFGHSECRETUV",
			absent: ["ABCDEFGH", "SECRETUV"],
			restored: "YYBBABCDEFGHSECRETUV",
		},
		{
			// The short-match floor must measure the full match, not the clamped `YYBB` prefix.
			name: "keeps the full cut-match length when a match's outside prefix is clamped below the floor",
			entries: [plain("ABCDEFGH"), rx("[A-Z]{8}")],
			prime: "ABCDEFGH",
			input: t => `YYBB${t}`,
			absent: ["YYBB"],
			restored: "YYBBABCDEFGH",
		},
		{
			name: "keeps replace regexes from rewriting placeholders their match cuts across",
			entries: [plain("ABCDEFGH"), rx("[A-Z]{8}", { mode: "replace" })],
			input: "YYBBABCDEFGHSECRETUV",
			absent: ["ABCDEFGH", "SECRETUV"],
		},
		{
			name: "leaves replace spillover verbatim when the straddled placeholder's value satisfies the regex",
			entries: [plain("ABCDEFGH"), rx("[A-Z0-9]{8,12}", { mode: "replace" })],
			key: KEY,
			input: "YYBBABCDEFGHSECRETUV",
			absent: ["ABCDEFGH"],
		},
		{
			name: "redacts an independently matching prefix before a cut placeholder",
			entries: [plain("ABCDEFGH"), rx("[A-Z0-9]{8,12}")],
			key: KEY,
			input: "SECRETUVABCDEFGH",
			absent: ["SECRETUV", "ABCDEFGH"],
			restored: "SECRETUVABCDEFGH",
		},
		{
			name: "redacts an independently matching prefix one-way before a cut placeholder in replace mode",
			entries: [plain("ABCDEFGH"), rx("[A-Z0-9]{8,12}", { mode: "replace" })],
			key: KEY,
			input: "SECRETUVABCDEFGH",
			absent: ["SECRETUV", "ABCDEFGH"],
			check: (out, _token, obf) => {
				expect(obf.deobfuscate(out)).toMatch(/ABCDEFGH$/);
				expect(obf.deobfuscate(out)).not.toContain("SECRETUV");
			},
		},
		{
			name: "leaves a greedy spillover tail verbatim when the placeholder's value already satisfies the regex",
			entries: [plain("ABCDEFGH"), plain("SECRETUV"), rx("[A-Z0-9]{8,12}")],
			key: KEY,
			input: "ZZZZZZZZABCDEFGHSECRETUVA",
			absent: ["SECRETUV", "ABCDEFGH"],
			shape: /A$/,
			restored: "ZZZZZZZZABCDEFGHSECRETUVA",
		},
		{
			// The resume point chains past adjacent placeholders so call 1 already matches call 2.
			name: "settles an exact-quantifier spill past two adjacent placeholders on the first call",
			entries: [plain("ABCDEFGH"), plain("SECRETUV"), rx("[A-Z]{9}")],
			key: KEY,
			input: "ZZZZZZZZABCDEFGHSECRETUVA",
			shape: /A$/,
			restored: "ZZZZZZZZABCDEFGHSECRETUVA",
		},
		{
			name: "redacts raw text flanking a fresh placeholder on both sides on the first pass",
			entries: [plain("SECRETUV"), rx("[A-Z]{9}", { mode: "replace" })],
			key: KEY,
			input: "XSECRETUVY",
			absent: ["SECRETUV"],
			shape: /[^Y]$/,
			check: (out, _token, obf) => {
				expect(obf.deobfuscate(out)).toContain("SECRETUV");
				expect(obf.deobfuscate(out)).not.toBe("XSECRETUVY");
			},
		},
		{
			// Each outside chunk is tested in its own flanked context, not concatenated.
			name: "redacts a two-sided independently matching chunk instead of leaking it as spillover",
			entries: [plain("SECRETUV"), rx("\\b[A-Z]{8}\\b|[A-Z]{17}")],
			key: KEY,
			prime: "SECRETUV",
			input: t => `ABCDEFGH${t}I`,
			absent: ["ABCDEFGH", "SECRETUV"],
			restored: "ABCDEFGHSECRETUVI",
		},
		{
			name: "leaves a genuine one-sided spillover chunk verbatim under the same union regex",
			entries: [plain("SECRETUV"), rx("\\b[A-Z]{8}\\b|[A-Z]{17}")],
			key: KEY,
			prime: "SECRETUV",
			input: t => `${t}IJKLMNOPQ`,
			shape: /IJKLMNOPQ$/,
			restored: "SECRETUVIJKLMNOPQ",
		},
		{
			name: "redacts a lookbehind-anchored prefix tested in its real source context",
			entries: [plain("ABCDEFGH"), rx("(?<=api=)[0-9]{8}[A-Z]{8}|(?<=api=)[0-9]{8}|[A-Z]{8}")],
			key: KEY,
			prime: "ABCDEFGH",
			input: t => `api=12345678${t}`,
			absent: ["12345678", "ABCDEFGH"],
			restored: "api=12345678ABCDEFGH",
		},
		{
			name: "redacts a suffix whose lookbehind only resolves against the expanded placeholder",
			entries: [plain("ABCDEFGH"), rx("ABCDEFGHSECRET|(?<=ABCDEFGH)SECRET|ABCDEFGH")],
			key: KEY,
			prime: "ABCDEFGH",
			input: t => `${t}SECRET`,
			absent: ["SECRET", "ABCDEFGH"],
			restored: "ABCDEFGHSECRET",
		},
		{
			name: "redacts a cut prefix using placeholder right context",
			entries: [plain("ABCDEFGH"), rx("SECRETUVABCD|SECRETUV(?=ABCD)|[A-Z]{8}")],
			key: KEY,
			prime: "ABCDEFGH",
			input: t => `SECRETUV${t}`,
			absent: ["SECRETUV"],
			keepsToken: true,
			restored: "SECRETUVABCDEFGH",
		},
		{
			name: "redacts a cut suffix using placeholder left context",
			entries: [plain("ABCDEFGH"), rx("(?<=ABCD)[A-Z]{8}", { mode: "replace" })],
			key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1n",
			prime: "ABCDEFGH",
			input: "ABCDEFGHIJKL",
			absent: ["IJKL"],
			keepsToken: true,
			restart: true,
		},
		{
			name: "obfuscates a short cut suffix covered by a full-length placeholder-context match",
			entries: [plain("ABCDEFGH"), rx("(?<=ABCD)[A-Z]{8}")],
			key: KEY,
			input: "ABCDEFGHIJKL",
			absent: ["IJKL"],
			restored: "ABCDEFGHIJKL",
		},
		{
			name: "keeps default replace markers stable when a lookbehind match spills into a prior placeholder",
			entries: [plain("ABCDEFGH"), rx("(?<=api=)[0-9]{8}[A-Z]{8}|(?<=api=)[0-9]{8}|[A-Z]{8}", { mode: "replace" })],
			key: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA1n",
			prime: "ABCDEFGH",
			input: t => `api=12345678${t}`,
			absent: ["12345678", "ABCDEFGH"],
			keepsToken: true,
			restart: true,
		},
		{
			// PR #2735: a preserved fresh placeholder must keep its same-call origin across entries.
			name: "preserves a same-call fresh placeholder's origin across sequential replace-mode regex entries",
			entries: [plain("ABCDEFGH"), rx("[A-Z]{8}", { mode: "replace" }), rx("[A-Z]{8,14}", { mode: "replace" })],
			key: KEY,
			input: "ABCDEFGHSECRET",
			absent: ["SECRET"],
		},
		// Re-redacting around an existing placeholder used to grow `REDACTED` -> `REDACTEDDACTED`.
		...["[A-Z0-9]{8,}", "[A-Z0-9]{10}"].map((content): PlaceholderCase => ({
			name: `redacts custom replace ${content} spans next to a generated placeholder`,
			entries: [plain("SECRETUV"), rx(content, { mode: "replace", replacement: "REDACTED" })],
			key: "A".repeat(43),
			input: "SECRETUVX1",
			shape: /^\$\$[A-Z0-9]+:U\$\$REDACTED$/,
			restored: "SECRETUVREDACTED",
		})),
		{
			// A custom replacement is one marker for the whole match, not one per side of the placeholder.
			name: "emits a custom replacement once around a generated placeholder",
			entries: [plain("abcdefgh"), rx("api_key=\\S+", { mode: "replace", replacement: "REDACTED" })],
			key: "C".repeat(43),
			input: "api_key=abcdefghXYZ",
			shape: /^REDACTED\$\$[A-Z0-9]+:L\$\$$/,
			restored: "REDACTEDabcdefgh",
		},
		{
			// Range-based origin tracking distinguishes the prior token from the fresh same-token span.
			name: "cross-matches a fresh placeholder whose token already appears in the input",
			entries: [plain("abcdefgh"), rx("api_key=\\S+", { mode: "replace", replacement: "REDACTED" })],
			key: "G".repeat(43),
			prime: "abcdefgh",
			input: t => `${t} api_key=abcdefghXYZ`,
			exact: t => `${t} REDACTED${t}`,
			restored: "abcdefgh REDACTEDabcdefgh",
		},
		...["api_key=\\S+", "api_key=[A-Za-z0-9]{11}"].map((content): PlaceholderCase => ({
			name: `redacts new ${content} bytes around a prior-call placeholder without re-redacting markers`,
			entries: [plain("abcdefgh"), rx(content, { mode: "replace", replacement: "REDACTED" })],
			key: "H".repeat(43),
			prime: "abcdefgh",
			input: t => `api_key=${t}XYZ`,
			exact: t => `REDACTED${t}`,
			restored: "REDACTEDabcdefgh",
		})),
		{
			name: "redacts custom replacement prefixes that are raw regex remainders",
			entries: [plain("SECRETUV"), rx("[A-Z0-9]{9}", { mode: "replace", replacement: "REDACTED" })],
			key: "K".repeat(43),
			prime: "SECRETUV",
			input: t => `${t}R`,
			exact: t => `${t}REDACTED`,
			restored: "SECRETUVREDACTED",
		},
		{
			name: "redacts trailing bytes after existing custom replacement markers",
			entries: [plain("SECRETUV"), rx("[A-Z0-9]{17}", { mode: "replace", replacement: "REDACTED" })],
			key: "L".repeat(43),
			prime: "SECRETUV",
			input: t => `${t}REDACTEDX`,
			exact: t => `${t}REDACTED`,
		},
		{
			name: "keeps bounded custom replacement matches idempotent around preserved placeholders",
			entries: [plain("SECRETUV"), rx("[A-Z0-9]{8,12}", { mode: "replace", replacement: "REDACTED" })],
			key: "M".repeat(43),
			input: "XSECRETUVREDACTED",
			shape: /^REDACTED\$\$[A-Z0-9]+:U\$\$REDACTED$/,
			restored: "REDACTEDSECRETUVREDACTED",
		},
		{
			name: "redacts default replace regex remainders around prior placeholders",
			entries: [plain("abcdefgh"), rx("api_key=[A-Za-z0-9]{11}", { mode: "replace" })],
			key: "J".repeat(43),
			prime: "abcdefgh",
			input: t => `api_key=${t}XYZ`,
			absent: ["XYZ", "api_key="],
			keepsToken: true,
		},
		{
			name: "redacts default replace raw suffixes after prior placeholders",
			entries: [plain("SECRETUV"), rx("[A-Z0-9]{10}", { mode: "replace" })],
			key: "N".repeat(43),
			prime: "SECRETUV",
			input: t => `${t}X1`,
			absent: ["X1"],
			keepsToken: true,
		},
		...["[A-Z0-9]{12}", "[A-Z0-9]{4,12}"].map((content): PlaceholderCase => ({
			// Raw sentinel-shaped bytes were never emitted by this obfuscator; skipping them by shape leaks them.
			name: `redacts a raw sentinel-shaped suffix bridged into ${content} by a prior placeholder`,
			entries: [plain("SECRETUV"), rx(content, { mode: "replace" })],
			key: "R".repeat(43),
			prime: "SECRETUV",
			input: t => `${t}ZZZZ`,
			absent: ["ZZZZ"],
			keepsToken: true,
		})),
		...["[A-Za-z0-9]{10}", "[A-Za-z0-9]+"].map((content): PlaceholderCase => ({
			name: `keeps default replace ${content} output stable around a fresh placeholder across restart`,
			entries: [plain("SECRETUV"), rx(content, { mode: "replace" })],
			key: "P".repeat(43),
			input: "SECRETUVX1",
			absent: ["SECRETUV"],
			check: out => expect(out).not.toEndWith("X1"),
			restart: true,
		})),
		{
			// The remainder marker depends only on key and length, not session state.
			name: "keeps a multi-char default replace remainder stable across restart",
			entries: [plain("ABCDEFGH"), rx("[A-Z0-9]{12}", { mode: "replace" })],
			key: "Z".repeat(43),
			prime: "ABCDEFGH",
			input: "BBBBABCDEFGH",
			absent: ["BBBB"],
			keepsToken: true,
			restart: true,
		},
		...[rx("P+", { mode: "replace", replacement: "REDACTED" }), rx("P{8}", { friendlyName: "inner" })].map(
			(inner): PlaceholderCase => ({
				name: `ignores ${inner.content} matches that fall entirely inside known placeholders`,
				entries: [plain("abcdefgh"), inner],
				input: "abcdefgh",
				shape: BARE,
				restored: "abcdefgh",
			}),
		),
		{
			name: "ignores obfuscate regex matches that partially overlap known placeholders",
			entries: [plain("secretuv"), rx("P{3}X", { friendlyName: "partial" })],
			input: "secretuvX",
			shape: /^\$\$[A-Z0-9]+:L\$\$X$/,
			restored: "secretuvX",
		},
	];

	it.each(cases)("$name", c => {
		const obf = new SecretObfuscator(c.entries, c.key);
		const token = c.prime === undefined ? "" : obf.obfuscate(c.prime);
		const out = obf.obfuscate(typeof c.input === "string" ? c.input : c.input(token));
		for (const value of c.absent ?? []) expect(out).not.toContain(value);
		if (c.shape) expect(out).toMatch(c.shape);
		if (c.exact) expect(out).toBe(c.exact(token));
		if (c.keepsToken) expect(out).toContain(token);
		if (c.restored !== undefined) expect(obf.deobfuscate(out)).toBe(c.restored);
		c.check?.(out, token, obf);
		expect(obf.obfuscate(out)).toBe(out);
		if (c.restart) expect(new SecretObfuscator(c.entries, c.key).obfuscate(out)).toBe(out);
	});

	it("does not preserve a raw outside chunk merely because its bytes match a replacement minted elsewhere", () => {
		// PR #4636: preservation must require a same-call origin, not just a value
		// collision with a replacement emitted for an unrelated secret.
		const obf = new SecretObfuscator(
			[plain("ABCDEFGH"), rx("[A-Z]{9}", { mode: "replace" }), rx("X", { mode: "replace" })],
			KEY,
		);
		const placeholder = obf.obfuscate("ABCDEFGH");
		// Seeds "Z" as a generated 1-char replacement chunk.
		obf.obfuscate(`X${placeholder}`);

		const result = obf.obfuscate(`${placeholder}Z`);

		expect(result).toStartWith(placeholder);
		expect(result.endsWith("Z")).toBe(false);
		expect(obf.obfuscate(result)).toBe(result);
		expect(obf.deobfuscate(result)).toContain("ABCDEFGH");
		expect(obf.deobfuscate(result)).not.toBe("ABCDEFGHZ");
	});

	it("never mints a placeholder equal to another configured secret's literal value", () => {
		// PR #2735: the conflict check must cover configured literals, in either entry order.
		const collidingPlaceholder = new SecretObfuscator([plain("ABCDEFGH")], KEY).obfuscate("ABCDEFGH");
		const input = "value=ABCDEFGH other=stuff";
		for (const entries of [
			[plain("ABCDEFGH"), plain(collidingPlaceholder)],
			[plain(collidingPlaceholder), plain("ABCDEFGH")],
		]) {
			const obf = new SecretObfuscator(entries, KEY);
			const out = obf.obfuscate(input);
			expect(out).not.toContain(collidingPlaceholder);
			expect(obf.deobfuscate(out)).toBe(input);
			expect(obf.obfuscate(out)).toBe(out);
		}
	});

	it.each(["$$TOKABC123_OLDHASH:L$$", "$$FOOO$$$$TOKABC123_OLDHASH:L$$"])(
		"strips an unsafe prefix from unknown historical friendly placeholders in %p",
		stale => {
			expect(tokCollision().stripUnsafeFriendlyPlaceholderPrefixes(stale, new Set(["tok_abc123"]))).toBe(
				stale.replace("TOKABC123_", ""),
			);
		},
	);

	it("strips an already-emitted placeholder's friendly prefix once a later input reveals the value it spells", () => {
		const obfuscator = tokCollision();
		const turn1 = obfuscator.obfuscate("use OTHERSECRET now");
		expect(turn1).toMatch(/^use \$\$TOKABC123_[A-Z0-9]+:U\$\$ now$/);
		const bareAlias = turn1.slice(4, -4).replace("TOKABC123_", "");

		// Prior history re-enters verbatim alongside text revealing tok_abc123.
		const turn2 = obfuscator.obfuscate(`${turn1} and now use tok_abc123`);

		expect(turn2).not.toContain("TOKABC123_");
		expect(turn2).not.toContain("tok_abc123");
		expect(turn2).toContain(bareAlias);
		expect(obfuscator.deobfuscate(turn2)).toBe("use OTHERSECRET now and now use tok_abc123");
		expect(obfuscator.obfuscate(turn2)).toBe(turn2);
	});

	it("keeps regex placeholders stable when inner friendly names change", () => {
		const key = "E".repeat(43);
		const regex = rx("api_key=\\S+", { friendlyName: "api-key" });
		const persisted = new SecretObfuscator([plain("abcdefgh", { friendlyName: "old" }), regex], key).obfuscate(
			"api_key=abcdefghXYZ",
		);
		const after = new SecretObfuscator([plain("abcdefgh", { friendlyName: "new" }), regex], key);
		expect(after.obfuscate("api_key=abcdefghXYZ")).toBe(persisted);
		expect(after.deobfuscate(persisted)).toBe("api_key=abcdefghXYZ");
	});

	it.each(["api_key=[a-z]{8}[A-Za-z0-9]{3}|(?<=abcdefgh)[A-Za-z0-9]{3}", "api_key=[A-Za-z0-9]{11}"])(
		"redacts default replace remainders %p around a renamed friendly placeholder",
		regex => {
			const key = "E".repeat(43);
			const oldToken = new SecretObfuscator([plain("abcdefgh", { friendlyName: "old" })], key).obfuscate("abcdefgh");
			const after = new SecretObfuscator(
				[plain("abcdefgh", { friendlyName: "new" }), rx(regex, { mode: "replace" })],
				key,
			);
			const out = after.obfuscate(`api_key=${oldToken}XYZ`);
			expect(out).toContain(oldToken);
			expect(out).not.toContain("XYZ");
			expect(after.obfuscate(out)).toBe(out);
		},
	);
});

describe("SecretObfuscator replace-mode sentinels", () => {
	// Each redaction must differ from the raw value, keep its length, avoid the
	// regex itself, and stay a fixed point.
	it.each([
		{ entry: plain("ZZTOPSECRET", { mode: "replace" }), input: "ZZTOPSECRET" },
		{ entry: plain("Z", { mode: "replace" }), input: "Z" },
		{ entry: plain("ZZ", { mode: "replace" }), input: "ZZ" },
		{ entry: rx("Z", { mode: "replace" }), input: "Z" },
		{ entry: rx("ZZ", { mode: "replace" }), input: "ZZ" },
		// The first A/B perturbation also matches, so the search must continue.
		{ entry: rx("Z|A", { mode: "replace" }), input: "Z" },
		{ entry: rx("[AZ]", { mode: "replace" }), input: "Z" },
		// Every alphanumeric candidate matches: falls back to punctuation.
		{ entry: rx("[A-Za-z0-9]{2}", { mode: "replace" }), input: "ZZ" },
		{ entry: rx(".{4}[A-Za-z0-9]", { mode: "replace" }), input: "ZZLB6" },
		{ entry: rx("[A-Za-z0-9].*", { mode: "replace" }), input: "ZZLB6" },
		// Every non-whitespace candidate matches: falls back to whitespace, then a mixed marker.
		{ entry: rx("\\S{5}", { mode: "replace" }), input: "ZZLB6" },
		{ entry: rx("(?:\\S{5}| {5}|\\t{5})", { mode: "replace" }), input: "ZZLB6" },
	])("redacts $input under $entry.type $entry.content", ({ entry, input }) => {
		const obf = new SecretObfuscator([entry], KEY);
		const out = obf.obfuscate(input);
		expect(out).not.toBe(input);
		expect(out).toHaveLength(input.length);
		if (entry.type === "regex") expect(new RegExp(entry.content).test(out)).toBe(false);
		expect(obf.obfuscate(out)).toBe(out);
	});

	it.each([
		[".", "Z"],
		["[\\s\\S]", "Z"],
		["[\\s\\S]{2}", "ZZ"],
	])("drops replace regex %p that can never redact a short match distinctly", (content, input) => {
		const obf = new SecretObfuscator([rx(content, { mode: "replace" })], KEY);
		expect(obf.hasSecrets()).toBe(false);
		expect(obf.obfuscate(input)).toBe(input);
	});

	it("resolves a three-character match-everything regex with the bounded search", () => {
		// The removed exhaustive `len <= 3` sweep tried 90**3 candidates per match, each with a regex run.
		const obf = new SecretObfuscator([rx("[\\s\\S]{3}", { mode: "replace" })], KEY);
		const exec = spyOn(RegExp.prototype, "exec");
		let out: string;
		let regexRuns: number;
		try {
			out = obf.obfuscate("ZZc");
			regexRuns = exec.mock.calls.length;
		} finally {
			exec.mockRestore();
		}
		expect(regexRuns).toBeGreaterThan(0);
		expect(regexRuns).toBeLessThan(5_000);
		expect(out).toHaveLength(3);
		expect(obf.obfuscate(out)).toBe(out);
	});

	it("keeps a whole-match default replace regex stable when no candidate avoids it, across restart", () => {
		// The fallback marker depends on key and length only; a content hash would churn every pass.
		const entries = [rx("[\\s\\S]{8}", { mode: "replace" })];
		const obf = new SecretObfuscator(entries, "R".repeat(43));
		const out = obf.obfuscate("SECRET12");
		expect(out).toHaveLength(8);
		expect(obf.obfuscate(out)).toBe(out);
		expect(new SecretObfuscator(entries, "R".repeat(43)).obfuscate(out)).toBe(out);
	});

	it.each([
		["(?<=api=)[AZ]", "api=Z"],
		["(?<=api=)[AZ]", "api=A"],
		// Wider than the 512-char re-match back-scan window.
		[`(?<=${"A".repeat(600)})[AZ]`, `${"A".repeat(600)}Z`],
		[`(?<=${"A".repeat(600)})[AZ]`, `${"A".repeat(600)}A`],
	])("redacts context-sensitive replace regex #%# to a value stable in place", (content, input) => {
		const obf = new SecretObfuscator([rx(content, { mode: "replace" })], KEY);
		const out = obf.obfuscate(input);
		expect(out).toHaveLength(input.length);
		expect(out).toStartWith(input.slice(0, -1));
		expect(new RegExp(content).test(out)).toBe(false);
		expect(obf.obfuscate(out)).toBe(out);
		expect(obf.obfuscate(obf.obfuscate(out))).toBe(out);
	});
});

describe("placeholder key need", () => {
	it.each([
		// Short plain obfuscate entries are toned down and never placehold.
		[plain("abc"), false],
		[plain("abcdefgh"), true],
		[rx("[A-Z]{2}"), true],
		[plain("abc", { mode: "replace" }), false],
		// A default replace regex can reach the key-derived fixed-point fallback marker.
		[rx("[\\s\\S]{8}", { mode: "replace" }), true],
		[rx("[\\s\\S]{8}", { mode: "replace", replacement: "REDACTED" }), false],
	])("secretEntryNeedsPlaceholderKey(%p) is %p", (entry, expected) => {
		expect(secretEntryNeedsPlaceholderKey(entry)).toBe(expected);
		expect(secretEntriesNeedPlaceholderKey([entry])).toBe(expected);
	});

	const secret = "ghp_exampletoken1234567890";
	const obf = plain(secret, { mode: "obfuscate" });
	const repl = (content: string, replacement?: string) =>
		plain(content, replacement === undefined ? { mode: "replace" } : { mode: "replace", replacement });
	it.each<{ name: string; entries: SecretEntry[]; input?: string; need: boolean }>([
		{ name: "same-content replace shadows obfuscate", entries: [obf, repl(secret)], need: false },
		{ name: "unshadowed obfuscate", entries: [obf], need: true },
		{ name: "different-content replace", entries: [obf, repl("unrelated-other-secret")], need: true },
		{
			name: "custom replacement reintroduces the secret",
			entries: [obf, repl(secret, `PREFIX_${secret}_SUFFIX`)],
			need: true,
		},
		// Same-content replace mappings are content-keyed: the last one wins.
		{ name: "later duplicate reintroduces", entries: [obf, repl(secret), repl(secret, secret)], need: true },
		{ name: "later duplicate is safe", entries: [obf, repl(secret, `X_${secret}_X`), repl(secret)], need: false },
		{
			name: "transitive chain rewrites alias back",
			entries: [obf, repl(secret, "ALIAS_TOKEN_XYZ"), repl("ALIAS_TOKEN_XYZ", secret)],
			need: true,
		},
		{
			name: "fragment joins passthrough bytes",
			entries: [plain("SECRET12"), repl("SECRET12", "SAFE"), repl("A", "SEC")],
			input: "x ARET12 y",
			need: true,
		},
		{
			name: "delete joins passthrough bytes",
			entries: [plain("SECRET12"), repl("SECRET12", "SAFE"), repl("X", "")],
			input: "SECRETX12",
			need: true,
		},
		{
			name: "later replacement erases the fragment",
			entries: [plain("SECRET12"), repl("SECRET12", "SAFE"), repl("AA", "SEC"), repl("S", "X")],
			input: "AARET12 and AART12",
			need: false,
		},
		{
			name: "later replacement erases the surrounding bytes",
			entries: [plain("SECRET12"), repl("SECRET12", "SAFE"), repl("AA", "SEC"), repl("R", "X")],
			input: "AARET12 and SECRET12",
			need: false,
		},
	])("models replace shadowing: $name", ({ entries, input, need }) => {
		expect(secretEntriesNeedPlaceholderKey(entries)).toBe(need);
		const out = new SecretObfuscator(entries, "test-placeholder-key").obfuscate(input ?? `value=${secret}`);
		if (need) expect(out).toMatch(/\$\$[A-Z0-9]/);
		else {
			expect(out).not.toMatch(/\$\$[A-Z0-9]/);
			expect(out).not.toContain(entries[0]!.content);
		}
	});
});

describe("SecretObfuscator placeholder identity", () => {
	it("does not recursively rewrite plain secrets that look like placeholders", () => {
		const key = "D".repeat(43);
		const firstPlaceholder = new SecretObfuscator([plain("legacy-secret", { friendlyName: "old" })], key).obfuscate(
			"legacy-secret",
		);
		const secondPlaceholder = new SecretObfuscator(
			[plain(firstPlaceholder, { friendlyName: "other" })],
			key,
		).obfuscate(firstPlaceholder);
		const obfuscator = new SecretObfuscator(
			[plain("legacy-secret", { friendlyName: "old" }), plain(firstPlaceholder, { friendlyName: "other" })],
			key,
		);

		expect(secondPlaceholder).toMatch(/^\$\$OTHER_[A-Z0-9]+(?::[ULCM])?\$\$$/);
		expect(obfuscator.deobfuscate(secondPlaceholder)).toBe(firstPlaceholder);
	});

	// A persisted token must not shift when another secret loads earlier, or old
	// session text would alias to a different secret.
	it.each([
		["secret397", "secret658"],
		// Same normalized value, both `:M`.
		["SecRetuv", "SeCretuv"],
		// Unicode case cannot be rebuilt from the ASCII hint, so these need distinct bases.
		["Äbcdefgh", "äbcdefgh"],
	])(
		"derives the placeholder for %p purely from its own value, independent of %p loading first",
		(secret, sibling) => {
			const persisted = new SecretObfuscator([plain(secret)]).obfuscate(secret);
			expect(persisted).toMatch(/^\$\$[A-Z0-9]+:[ULCM]\$\$$/);
			const reordered = new SecretObfuscator([plain(sibling), plain(secret)]);
			expect(reordered.obfuscate(secret)).toBe(persisted);
			expect(reordered.obfuscate(sibling)).not.toBe(persisted);
			expect(reordered.deobfuscate(persisted)).toBe(secret);
			expect(reordered.deobfuscate(reordered.obfuscate(sibling))).toBe(sibling);
		},
	);

	it("leaves legacy hash-delimited tokens inert while resolving current keyed tool arguments", () => {
		const obfuscator = new SecretObfuscator([plain("legacy-secret")]);
		const current = obfuscator.obfuscate("legacy-secret");
		expect(deobfuscateToolArguments(obfuscator, { command: `legacy #XRRS# current ${current}` })).toEqual({
			command: "legacy #XRRS# current legacy-secret",
		});
	});

	it("deobfuscates placeholders after friendlyName changes", () => {
		const renamed = new SecretObfuscator([plain("renamed-secret", { friendlyName: "new name" })]);
		const current = renamed.obfuscate("renamed-secret");
		expect(current).toMatch(/^\$\$NEWNAME_[A-Z0-9]+:L\$\$$/);
		const oldName = current.replace("$$NEWNAME_", () => "$$OLDNAME_");
		expect(renamed.deobfuscate(oldName)).toBe("renamed-secret");
		expect(new SecretObfuscator([plain("renamed-secret")]).deobfuscate(oldName)).toBe("renamed-secret");
	});

	it("keeps friendly-name-independent aliases unique for same-base same-hint secrets, across a rename", () => {
		const entries = [plain("SeCretuv", { friendlyName: "alpha" }), plain("SecRetuv", { friendlyName: "bravo" })];
		const obfuscator = new SecretObfuscator(entries);
		const obfuscated = obfuscator.obfuscate("SeCretuv SecRetuv");
		const [tokenA, tokenB] = obfuscated.split(" ") as [string, string];
		expect(tokenA).toMatch(/^\$\$ALPHA_[A-Z0-9]+:M\$\$$/);
		expect(tokenB).toMatch(/^\$\$BRAVO_[A-Z0-9]+:M\$\$$/);
		expect(obfuscator.deobfuscate(obfuscated)).toBe("SeCretuv SecRetuv");

		const aliasA = tokenA.replace(/^\$\$[A-Z0-9]+_/, () => "$$");
		const aliasB = tokenB.replace(/^\$\$[A-Z0-9]+_/, () => "$$");
		expect(aliasA).not.toBe(aliasB);
		expect(obfuscator.deobfuscate(aliasA)).toBe("SeCretuv");
		expect(obfuscator.deobfuscate(aliasB)).toBe("SecRetuv");

		const renamed = new SecretObfuscator([entries[0]!, plain("SecRetuv", { friendlyName: "charlie" })]);
		expect(renamed.deobfuscate(tokenB)).toBe("SecRetuv");
	});

	// A forged `$$<SECRET>_<real alias suffix>$$` must never be treated as an
	// already-generated placeholder: the dropped prefix would leak the secret.
	it.each([
		{ name: "configured plain secret", leaked: "LEAKEDSECRETALPHA", entry: plain("LEAKEDSECRETALPHA") },
		{
			name: "regex-discovered secret",
			leaked: "LEAKTOKEN42",
			entry: rx("LEAKTOKEN[0-9]+", { friendlyName: "leak" }),
		},
	])("rejects a forged placeholder wrapper smuggling a $name past obfuscate()", ({ leaked, entry }) => {
		const obfuscator = new SecretObfuscator([entry, plain("bravo-secret-value", { friendlyName: "BRAVO" })]);
		expect(obfuscator.obfuscate(leaked)).not.toContain(leaked);
		const bravo = obfuscator.obfuscate("bravo-secret-value");
		expect(bravo).toMatch(/^\$\$BRAVO_[A-Z0-9]{4,}(?::[ULCM])?\$\$$/);
		const aliasSuffix = bravo.replace(/^\$\$BRAVO/, "");

		for (const forged of [`$$${leaked}${aliasSuffix}`, `#X${leaked}Y${aliasSuffix}`]) {
			expect(obfuscator.obfuscate(forged)).not.toContain(leaked);
		}
		const mixed = obfuscator.obfuscate(`${bravo} then $$${leaked}${aliasSuffix}`);
		expect(mixed).not.toContain(leaked);
		expect(mixed).toContain(bravo);
		expect(obfuscator.deobfuscate(bravo)).toBe("bravo-secret-value");
	});

	it("rejects a forged alias wrapper whose prefix only matches a case-variant regex-discovered secret", () => {
		// Only `tokabc123` was discovered; the prefix must be tested against the pattern itself.
		const obf = new SecretObfuscator([rx("tok[a-z0-9]+", { flags: "i" })], KEY);
		const suffix = /\$\$([A-Z0-9]{4,}(?::[ULCM])?)\$\$/.exec(obf.obfuscate("use tokabc123 now"))?.[1];
		expect(obf.obfuscate(`see $$TOKABC123_${suffix}$$ here`)).not.toContain("TOKABC123");
	});

	it("refuses deobfuscate()'s bare-alias fallback for a secret-shaped prefix", () => {
		// The restore path reconstitutes real secrets for tool calls, so a forged prefix must stay literal.
		const secret = "github_pat_abc123";
		const obfuscator = new SecretObfuscator([plain(secret)]);
		const suffix = /\$\$([A-Z0-9]{4,}(?::[ULCM])?)\$\$/.exec(obfuscator.obfuscate(secret))?.[1];
		const restored = obfuscator.deobfuscate(`run tool with $$GITHUBPATABC123_${suffix}$$ now`);
		expect(restored).not.toContain(secret);
		expect(restored).toContain("$$GITHUBPATABC123_");
	});

	it("derives placeholders from a keyed digest, not a public content hash", () => {
		const secret = "hunter2-password";
		const tokenA = new SecretObfuscator([plain(secret)], "install-key-a").obfuscate(secret);
		const tokenB = new SecretObfuscator([plain(secret)], "install-key-b").obfuscate(secret);
		expect(tokenA).not.toBe(tokenB);
		const again = new SecretObfuscator([plain(secret)], "install-key-a");
		expect(again.obfuscate(secret)).toBe(tokenA);
		expect(again.deobfuscate(tokenA)).toBe(secret);
	});

	it("redacts its own keyed-hash key from obfuscated output", () => {
		const key = "install-key-that-must-never-leak-1234567890";
		const obfuscated = new SecretObfuscator([plain("real-secret")], key).obfuscate(
			`cat secret-placeholder.key => ${key} (and real-secret)`,
		);
		expect(obfuscated).not.toContain(key);
		expect(obfuscated).not.toContain("real-secret");
	});

	it.each([
		["before $", "before "],
		["before $$", "before "],
		["before $$AB12:", "before "],
		["before $$TOKEN", "before "],
		["before $$TOKEN_", "before "],
		["before $$TOKEN_AB12:", "before "],
		["before $$TOKEN_AB12:U", "before "],
		// A trailing delimiter is buffered because it can open an adjacent placeholder.
		["before $$TOKEN_AB12:U$$", "before $$TOKEN_AB12:U"],
		["prefix ID$", "prefix ID"],
		["before $$TOKEN ", "before $$TOKEN "],
		// A single `$` followed by non-`$` can never open a placeholder.
		["run $HOME", "run $HOME"],
		["pay $100", "pay $100"],
		["cost $$100", "cost "],
	])("withholds pending placeholders while streaming: %p -> %p", (input, expected) => {
		expect(stripPendingSecretPlaceholderSuffix(input)).toBe(expected);
	});

	it("uses independent bases across casing variants with distinct hints", () => {
		const obfuscator = new SecretObfuscator(
			["secretuv", "SECRETUV", "Secretuv"].map(content => plain(content, { friendlyName: "token" })),
		);
		const obfuscated = obfuscator.obfuscate("secretuv SECRETUV Secretuv");
		const tokens = obfuscated.split(" ");
		// A shared case-folded base would let a provider synthesize a sibling by swapping the hint.
		expect(new Set(tokens.map(token => /^\$\$TOKEN_([A-Z0-9]+):/.exec(token)?.[1])).size).toBe(3);
		expect(tokens.map(token => token.slice(-4))).toEqual([":L$$", ":U$$", ":C$$"]);
		expect(obfuscator.deobfuscate(obfuscated)).toBe("secretuv SECRETUV Secretuv");
	});

	it("does not restore a case-variant sibling synthesized by swapping the hint", () => {
		const obfuscator = new SecretObfuscator([plain("abc12345"), plain("ABC12345")], "case-variant-install-key");
		const visible = obfuscator.obfuscate("abc12345");
		const base = /^\$\$([A-Z0-9]+):L\$\$$/.exec(visible)?.[1];
		const synthesized = `$$${base}:U$$`;
		expect(obfuscator.obfuscate("ABC12345")).not.toBe(synthesized);
		expect(obfuscator.deobfuscate(synthesized)).toBe(synthesized);
		expect(obfuscator.deobfuscateObject({ cmd: synthesized })).toEqual({ cmd: synthesized });
		expect(obfuscator.deobfuscate(visible)).toBe("abc12345");
	});

	it.each([
		{ contents: ["SeCretuv", "SecRetuv"], name: "token", input: "SeCretuv SecRetuv" },
		{ contents: ["first-token", "second-token"], name: "api", input: "first-token second-token" },
	])("gives secrets sharing friendly name $name distinct placeholders", ({ contents, name, input }) => {
		const obfuscator = new SecretObfuscator(contents.map(content => plain(content, { friendlyName: name })));
		const obfuscated = obfuscator.obfuscate(input);
		const tokens = obfuscated.split(" ");
		for (const token of tokens) expect(token).toStartWith(`$$${name.toUpperCase()}_`);
		expect(new Set(tokens).size).toBe(2);
		expect(obfuscator.deobfuscate(obfuscated)).toBe(input);
	});

	it("sanitizes and caps friendly names", () => {
		expect(sanitizeSecretFriendlyName("git hub-token!!!")).toBe("GITHUBTOKEN");
		expect(sanitizeSecretFriendlyName("0123456789abcdefghijklmnopqrstuvwxyz")).toBe(
			"0123456789ABCDEFGHIJKLMNOPQRSTUV",
		);
		expect(sanitizeSecretFriendlyName("***")).toBeUndefined();
	});
});

describe("loadSecrets", () => {
	async function loadYaml(yaml: string): Promise<SecretEntry[]> {
		const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-secret-friendly-"));
		try {
			const project = path.join(root, "project");
			const agentDir = path.join(root, "agent");
			await fs.mkdir(path.join(project, ".omp"), { recursive: true });
			await fs.mkdir(agentDir, { recursive: true });
			await Bun.write(path.join(project, ".omp", "secrets.yml"), yaml);
			return await loadSecrets(project, agentDir);
		} finally {
			await fs.rm(root, { recursive: true, force: true });
		}
	}

	it.each(["'***'", "123"])("omits invalid friendlyName %p without dropping the secret", async friendlyName => {
		const entries = await loadYaml(
			`- type: plain\n  content: invalid-friendly-secret\n  friendlyName: ${friendlyName}\n`,
		);
		expect(entries).toHaveLength(1);
		expect(entries[0]?.friendlyName).toBeUndefined();
		const obfuscator = new SecretObfuscator(entries);
		const obfuscated = obfuscator.obfuscate("invalid-friendly-secret");
		expect(obfuscated).toMatch(/^\$\$[A-Z0-9]+:L\$\$$/);
		expect(obfuscator.deobfuscate(obfuscated)).toBe("invalid-friendly-secret");
	});

	it("rejects a replace regex entry that can never redact a 1-2 char match distinctly", async () => {
		expect(await loadYaml('- type: regex\n  mode: replace\n  content: "."\n')).toEqual([]);
	});

	it("preserves the raw friendlyName so a regex entry's self-collision check still catches it", async () => {
		const entries = await loadYaml('- type: regex\n  content: "tok_[a-z0-9]+"\n  friendlyName: "tok_abc123"\n');
		expect(entries[0]?.friendlyName).toBe("tok_abc123");
		expect(new SecretObfuscator(entries).obfuscate("use tok_abc123 now")).toMatch(/^use \$\$[A-Z0-9]+:L\$\$ now$/);
	});
});

describe("SecretObfuscator cross-turn cache stability", () => {
	// The provider prompt cache is content-addressed and the whole message array is
	// re-obfuscated every turn, so already-sent bytes must never change.
	it("keeps earlier message placeholders stable when a later message reveals a new regex secret", () => {
		const obfuscator = new SecretObfuscator([rx("tok_[a-z0-9]+")]);
		const early: Message[] = [{ role: "user", content: "first uses tok_aaaa", timestamp: 1 }];
		const earlyTurnN = JSON.stringify(obfuscateMessages(obfuscator, early));
		expect(earlyTurnN).not.toContain("tok_aaaa");
		const later = JSON.stringify(
			obfuscateMessages(obfuscator, [{ role: "user", content: "later uses tok_bbbb", timestamp: 2 }]),
		);
		expect(later).not.toContain("tok_bbbb");
		expect(JSON.stringify(obfuscateMessages(obfuscator, early))).toEqual(earlyTurnN);
	});

	// Regex values are collected across the whole batch first, so an earlier
	// message's friendly label cannot spell a value a later message reveals.
	it.each([
		{
			name: "a later user message",
			later: { role: "user", content: "later message reveals tok_abc123", timestamp: 2 },
		},
		{
			name: "assistant replay content",
			later: assistant([{ type: "toolCall", id: "call-1", name: "read", arguments: { token: "tok_abc123" } }]),
		},
	] satisfies Array<{ name: string; later: Message }>)(
		"shares regex-protected values found in $name across the batch",
		({ later }) => {
			const obfuscator = tokCollision();
			const first: Message = { role: "user", content: "first message carries OTHERSECRET", timestamp: 1 };
			// Results are reused across requests: request 1 alone keeps the label.
			expect(JSON.stringify(obfuscateMessages(obfuscator, [first]))).toContain("TOKABC123_");

			const obfuscated = obfuscateMessages(obfuscator, [first, later]);
			const serialized = JSON.stringify(obfuscated);
			expect(serialized).not.toContain("OTHERSECRET");
			expect(serialized).not.toContain("tok_abc123");
			expect(serialized).not.toContain("TOKABC123_");
			const restored = obfuscator.deobfuscate(serialized);
			expect(restored).toContain("OTHERSECRET");
			expect(restored).toContain("tok_abc123");
			expect(JSON.stringify(obfuscateMessages(obfuscator, obfuscated))).toEqual(serialized);
		},
	);

	it("collects regex-protected values across the whole tool-call argument payload first", () => {
		const obfuscator = tokCollision();
		const args = { first: "OTHERSECRET", nested: { later: "tok_abc123" } };
		const obfuscated = obfuscateToolArguments(obfuscator, args);
		const serialized = JSON.stringify(obfuscated);
		expect(serialized).not.toContain("OTHERSECRET");
		expect(serialized).not.toContain("tok_abc123");
		expect(serialized).not.toContain("TOKABC123_");
		expect(deobfuscateToolArguments(obfuscator, obfuscated)).toEqual(args);
		expect(JSON.stringify(obfuscateToolArguments(obfuscator, obfuscated))).toEqual(serialized);
	});

	// A friendly placeholder persisted into assistant history before `tok_abc123`
	// appeared must be scrubbed to its bare alias in every replayed block type.
	const staleBlockCases: Array<{
		kind: string;
		block: (stale: string) => AssistantContent;
		read: (block: AssistantContent | undefined) => string[];
	}> = [
		{
			kind: "text",
			block: text => ({ type: "text", text }),
			read: block => (block?.type === "text" ? [block.text] : []),
		},
		{
			kind: "toolCall",
			block: stale => ({
				type: "toolCall",
				id: "call-1",
				name: "bash",
				arguments: { command: stale, note: "no secret material here" },
				intent: stale,
				rawBlock: stale,
			}),
			read: block =>
				block?.type === "toolCall"
					? [JSON.stringify(block.arguments), block.intent ?? "", block.rawBlock ?? ""]
					: [],
		},
		{
			// Thinking is otherwise opaque, but a stale label must not keep leaking; the
			// signature no longer matches the rewritten text.
			kind: "thinking",
			block: thinking => ({ type: "thinking", thinking, thinkingSignature: "signed-original-thinking" }),
			read: block => (block?.type === "thinking" && block.thinkingSignature === undefined ? [block.thinking] : []),
		},
	];
	it.each(staleBlockCases)(
		"strips a stale friendly prefix from a persisted assistant $kind block",
		({ block, read }) => {
			const obfuscator = tokCollision();
			const [minted] = obfuscateMessages(obfuscator, [
				{ role: "user", content: "remember OTHERSECRET for later", timestamp: 1 },
			]);
			const placeholder = /\$\$TOKABC123_[A-Z0-9]+(?::[ULCM])?\$\$/.exec(minted?.content as string)?.[0] ?? "";
			const bareAlias = placeholder.replace("TOKABC123_", "");
			const stale = `keep before ${placeholder} keep after`;

			const result = obfuscateMessages(obfuscator, [
				assistant([block(stale)], { timestamp: 2 }),
				toolResult("the real token is tok_abc123"),
			]);

			const fields = read((result[0] as AssistantMessage).content[0]);
			expect(fields.length).toBeGreaterThan(0);
			for (const field of fields) {
				expect(field).not.toContain("TOKABC123_");
				expect(field).toContain(`keep before ${bareAlias} keep after`);
			}
			const serialized = JSON.stringify(result);
			expect(JSON.stringify(result[1])).not.toContain("tok_abc123");
			expect(obfuscator.deobfuscate(serialized)).toContain("OTHERSECRET");
			expect(obfuscator.deobfuscate(serialized)).toContain("tok_abc123");
			expect(JSON.stringify(obfuscateMessages(obfuscator, result))).toEqual(serialized);
		},
	);
});

describe("assistant replay thought signatures", () => {
	// A signature attests to the bytes it was computed over, so a rewritten payload
	// must not keep it. https://ai.google.dev/gemini-api/docs/thought-signatures
	it("drops the functionCall signature when obfuscation rewrites the tool call arguments", () => {
		const secret = "REPLAY_SIGNATURE_SECRET_1234";
		const obfuscator = new SecretObfuscator([plain(secret)]);
		const model = getBundledModel<"google-generative-ai">("google", "gemini-3.5-flash");
		const message = assistant(
			[
				{
					type: "toolCall",
					id: "call_rewritten",
					name: "bash",
					arguments: { command: `deploy --token ${secret}` },
					thoughtSignature: "c2lnbmVkLW9yaWdpbmFsLWNhbGw=",
				},
				{
					type: "toolCall",
					id: "call_untouched",
					name: "grep",
					arguments: { pattern: "needle" },
					thoughtSignature: "c2lnbmVkLXVudG91Y2hlZC1jYWxs",
				},
			],
			{ api: model.api, provider: model.provider, model: model.id, stopReason: "toolUse" },
		);

		const [obfuscated] = obfuscateMessages(obfuscator, [message]) as [AssistantMessage];
		const [rewritten, untouched] = obfuscated.content;
		if (rewritten?.type !== "toolCall" || untouched?.type !== "toolCall") {
			throw new Error("expected two replayed tool calls");
		}
		expect(JSON.stringify(rewritten.arguments)).not.toContain(secret);
		expect(rewritten.thoughtSignature).toBeUndefined();
		expect(untouched.thoughtSignature).toBe("c2lnbmVkLXVudG91Y2hlZC1jYWxs");

		// On the wire the rewritten call falls back to the provider's unsigned rules.
		const contents = convertMessages(model, { systemPrompt: [], messages: [obfuscated] });
		const [rewrittenPart, untouchedPart] = contents.find(entry => entry.role === "model")?.parts ?? [];
		expect(rewrittenPart?.functionCall?.name).toBe("bash");
		expect(String(rewrittenPart?.functionCall?.args?.command)).not.toContain(secret);
		expect(rewrittenPart?.thoughtSignature).not.toBe("c2lnbmVkLW9yaWdpbmFsLWNhbGw=");
		expect(untouchedPart?.thoughtSignature).toBe("c2lnbmVkLXVudG91Y2hlZC1jYWxs");

		expect(deobfuscateToolArguments(obfuscator, rewritten.arguments)).toEqual({
			command: `deploy --token ${secret}`,
		});
		expect(obfuscateMessages(obfuscator, [obfuscated])).toEqual([obfuscated]);
	});

	// A chat-completions turn keeps `reasoning_details` on the first thinking block;
	// they hold every block's raw text and call signatures, so any rewrite drops them.
	it("drops the turn's reasoning_details envelope when obfuscation rewrites any thinking or arguments", () => {
		const secret = "REPLAY_DETAILS_SECRET_1234";
		const obfuscator = new SecretObfuscator([plain(secret)]);
		const encrypted = { type: "reasoning.encrypted", id: "call_1", data: "blob-1", index: 1 };
		const envelope = JSON.stringify({
			reasoningDetails: [{ type: "reasoning.text", text: `Plan.Use ${secret} now.`, index: 0 }, encrypted],
			field: "reasoning",
		});
		const turn = (content: AssistantMessage["content"]) =>
			assistant(content, {
				api: "openai-completions",
				provider: "openrouter",
				model: "google/gemini-3-pro-preview",
				stopReason: "toolUse",
			});
		const laterThinking = turn([
			{ type: "thinking", thinking: "Plan.", thinkingSignature: envelope },
			{ type: "text", text: "Working." },
			{ type: "thinking", thinking: `Use ${secret} now.`, thinkingSignature: "reasoning" },
			{ type: "toolCall", id: "call_1", name: "get_weather", arguments: { city: "Paris" } },
		]);
		const rewrittenArguments = turn([
			{ type: "thinking", thinking: "Write the file.", thinkingSignature: envelope.replaceAll(secret, "x") },
			{
				type: "toolCall",
				id: "call_1",
				name: "write",
				arguments: { content: `TOKEN=${secret}` },
				thoughtSignature: JSON.stringify({ perCall: encrypted }),
			},
		]);

		for (const message of [laterThinking, rewrittenArguments]) {
			const [obfuscated] = obfuscateMessages(obfuscator, [message]) as [AssistantMessage];
			const serialized = JSON.stringify(obfuscated.content);
			expect(serialized).not.toContain(secret);
			expect(serialized).not.toContain("blob-1");
			// The first block keeps its field marker, so the reasoning text still replays.
			expect(obfuscated.content[0]).toMatchObject({ type: "thinking", thinkingSignature: "reasoning" });
		}
	});
});

describe("native replay secret obfuscation", () => {
	it("redacts dynamic discovery descriptions and schema examples without changing identifiers", () => {
		const secret = "DISCOVERY_SECRET_123";
		const obfuscator = new SecretObfuscator([plain(secret)]);
		const schemaFor = (text: string) => ({
			type: "object",
			description: text,
			required: ["description"],
			properties: { description: { type: "array", items: { $ref: "#/$defs/value" }, examples: [[text]] } },
			$defs: { value: { type: "string", title: text, $comment: text } },
		});
		const itemsFor = (text: string) => [
			{
				type: "mcp_list_tools",
				id: secret,
				server_label: secret,
				tools: [
					{
						name: secret,
						description: text,
						input_schema: schemaFor(text),
						annotations: { title: text, readOnlyHint: true },
					},
				],
			} satisfies ResponseInputItem.McpListTools,
			{
				type: "tool_search_output",
				id: secret,
				call_id: secret,
				execution: "client",
				status: "completed",
				tools: [
					{
						type: "namespace",
						name: secret,
						description: text,
						tools: [
							{ type: "function", name: secret, description: text, parameters: schemaFor(text), strict: true },
							{
								type: "custom",
								name: secret,
								description: text,
								format: { type: "grammar", syntax: "regex", definition: secret },
							},
						],
					},
					{
						type: "mcp",
						server_label: secret,
						server_description: text,
						server_url: `https://example.test/${secret}`,
						authorization: secret,
					},
					{
						type: "shell",
						environment: { type: "local", skills: [{ name: secret, path: secret, description: text }] },
					},
				],
			} satisfies ResponseToolSearchOutputItemParam,
			{
				type: "additional_tools",
				role: "developer",
				id: secret,
				tools: [
					{ type: "tool_search", execution: "client", description: text, parameters: schemaFor(text) },
					{
						type: "shell",
						environment: {
							type: "container_auto",
							file_ids: [secret],
							skills: [
								{
									type: "inline",
									name: secret,
									description: text,
									source: { type: "base64", media_type: "application/zip", data: secret },
								},
								{ type: "skill_reference", skill_id: secret, version: "latest" },
							],
						},
					},
					{ type: "shell", environment: { type: "container_reference", container_id: secret } },
				],
			} satisfies ResponseInputItem.AdditionalTools,
		];
		const original = {
			providerPayload: { type: "openaiResponsesHistory" as const, provider: "openai", items: itemsFor(secret) },
			preserveData: { openaiRemoteCompaction: { provider: "openai", replacementHistory: itemsFor(secret) } },
		};
		const snapshot = structuredClone(original);
		const scrubbed = obfuscateNativeReplay(obfuscator, original, new Set());
		const expected = itemsFor(obfuscator.obfuscate(secret));
		expect(scrubbed.providerPayload.items).toEqual(expected);
		expect(scrubbed.preserveData.openaiRemoteCompaction.replacementHistory).toEqual(expected);
		expect(original).toEqual(snapshot);
		expect(obfuscateNativeReplay(obfuscator, scrubbed, new Set())).toBe(scrubbed);
	});

	it("preserves satisfiable discovery constraints while redacting descriptions", () => {
		const secret = "NATIVE_SECRET_123456";
		const obfuscator = new SecretObfuscator([
			{ type: "plain", content: "OTHERSECRET", friendlyName: "NATIVESECRET123456" },
			{ type: "regex", content: "NATIVE_SECRET_[0-9]+" },
		]);
		const stale = obfuscator.obfuscate("OTHERSECRET");
		const parameters = {
			type: "object",
			description: "Choose OTHERSECRET",
			required: ["token", "mode"],
			additionalProperties: false,
			properties: {
				token: { type: "string", const: secret, pattern: "^NATIVE_SECRET_[0-9]+$", maxLength: secret.length },
				mode: { type: "string", enum: [secret, "public"], default: secret },
			},
			"x-mcp-header": secret,
		};
		const replay = {
			providerPayload: {
				type: "openaiResponsesHistory" as const,
				provider: "openai",
				items: [
					{
						type: "tool_search_output",
						id: secret,
						execution: "client",
						status: "completed",
						tools: [{ type: "function", name: secret, parameters, strict: false }],
					} satisfies ResponseToolSearchOutputItemParam,
				],
			},
		};
		const values = new Set<string>();
		collectNativeReplayRegexSecretValues(obfuscator, replay, values);
		expect(values).toEqual(new Set());
		const scrubbed = obfuscateNativeReplay(obfuscator, replay, values);
		const schema = scrubbed.providerPayload.items[0]!.tools[0]!.parameters;
		expect(isJsonSchemaValueValid(schema, { token: secret, mode: secret })).toBe(true);
		expect(isJsonSchemaValueValid(schema, { token: secret, mode: "public" })).toBe(true);
		expect(isJsonSchemaValueValid(schema, { token: "invalid", mode: "public" })).toBe(false);
		expect(isJsonSchemaValueValid(schema, { token: secret, mode: "invalid" })).toBe(false);
		expect(schema.description).not.toContain("OTHERSECRET");
		expect(parameters.description).toBe("Choose OTHERSECRET");
		expect(obfuscator.obfuscate(stale, values)).toContain("NATIVESECRET123456_");
	});

	it.each([
		{
			source: "provider replay",
			kind: "MCP schema examples",
			item: {
				type: "mcp_list_tools",
				id: "discovery",
				server_label: "catalog",
				tools: [
					{
						name: "lookup",
						description: "Available lookup",
						input_schema: { properties: { query: { examples: ["tok_abc123"] } } },
					},
				],
			} satisfies ResponseInputItem.McpListTools,
		},
		{
			source: "detached next-compaction history",
			kind: "function schema examples",
			item: {
				type: "tool_search_output",
				id: "discovery",
				execution: "server",
				status: "completed",
				tools: [
					{
						type: "function",
						name: "lookup",
						strict: false,
						parameters: { $defs: { query: { examples: [{ value: "tok_abc123" }] } } },
					},
				],
			} satisfies ResponseToolSearchOutputItemParam,
		},
		{
			source: "provider replay",
			kind: "local shell skill",
			item: {
				type: "tool_search_output",
				execution: "server",
				status: "completed",
				tools: [
					{
						type: "shell",
						environment: {
							type: "local",
							skills: [{ name: "lookup", path: "/tmp/lookup", description: "tok_abc123" }],
						},
					},
				],
			} satisfies ResponseToolSearchOutputItemParam,
		},
		{
			source: "detached next-compaction history",
			kind: "inline shell skill",
			item: {
				type: "additional_tools",
				role: "developer",
				tools: [
					{
						type: "shell",
						environment: {
							type: "container_auto",
							skills: [
								{
									type: "inline",
									name: "lookup",
									description: "tok_abc123",
									source: {
										type: "base64",
										media_type: "application/zip",
										data: "UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==",
									},
								},
							],
						},
					},
				],
			} satisfies ResponseInputItem.AdditionalTools,
		},
	])("discovers regex values only in $source ($kind) before encoding earlier history", ({ source, item }) => {
		const model = getBundledModel<"openai-responses">("openai", "gpt-5.4");
		if (!model || model.api !== "openai-responses") throw new Error("Expected bundled OpenAI Responses model");
		const obfuscator = tokCollision({ mode: "replace", replacement: "[hidden]" });
		const stale = obfuscator.obfuscate("remember OTHERSECRET");
		expect(stale).toContain("TOKABC123_");
		const opaque = { type: "compaction", encrypted_content: "opaque TOKABC123_" };
		const providerItems = source === "provider replay" ? [item, opaque] : [opaque];
		const replay = {
			role: "developer" as const,
			attribution: "agent" as const,
			content: "Native replay",
			timestamp: 2,
			providerPayload: { type: "openaiResponsesHistory" as const, provider: model.provider, items: providerItems },
			preserveData: {
				openaiRemoteCompaction: {
					provider: model.provider,
					compactionItem: opaque,
					replacementHistory: [
						{ type: "message", role: "user", content: [{ type: "input_text", text: stale }] },
						...(source === "provider replay" ? [] : [structuredClone(item)]),
						opaque,
					],
				},
			},
		};
		const messages: Message[] = [{ role: "user", content: stale, timestamp: 1 }, replay];
		const snapshot = structuredClone(messages);
		const values = new Set<string>();
		collectNativeReplayRegexSecretValues(obfuscator, replay, values);
		expect(values).toEqual(new Set(["tok_abc123"]));
		const scrubbed = obfuscateMessages(obfuscator, messages);
		const retained = scrubbed[1] as typeof replay;
		const input = buildParams(model, { messages: scrubbed }, undefined, undefined).params.input;
		const responsesInput = buildResponsesInput({
			model,
			context: { messages: scrubbed },
			strictResponsesPairing: false,
			supportsImageDetailOriginal: false,
			nativeHistory: { replay: true, filterReasoning: false },
		});
		if (!Array.isArray(input)) throw new Error("Expected encoded Responses input");
		const nextCompaction = buildOpenAiNativeHistory(
			[],
			model,
			retained.preserveData.openaiRemoteCompaction.replacementHistory,
		);
		for (const history of [input, responsesInput, nextCompaction]) {
			const plaintext = JSON.stringify(history.filter(entry => entry.type !== "compaction"));
			expect(plaintext).not.toContain("tok_abc123");
			expect(plaintext).not.toContain("TOKABC123_");
			expect(plaintext).not.toContain("OTHERSECRET");
			expect(obfuscator.deobfuscate(plaintext)).toContain("remember OTHERSECRET");
			expect(history.find(entry => entry.type === "compaction")).toMatchObject(opaque);
		}
		const expectedTools = JSON.parse(JSON.stringify(item.tools).replaceAll("tok_abc123", "[hidden]"));
		if (source === "provider replay") {
			expect(input.find(entry => entry.type === item.type)).toMatchObject({ tools: expectedTools });
			expect(responsesInput.find(entry => entry.type === item.type)).toMatchObject({ tools: expectedTools });
		} else {
			expect(nextCompaction.find(entry => entry.type === item.type)).toMatchObject({ tools: expectedTools });
			expect(retained.providerPayload).toBe(replay.providerPayload);
		}
		expect(messages).toEqual(snapshot);
		expect(obfuscateMessages(obfuscator, scrubbed)).toBe(scrubbed);
	});

	it("scrubs native plaintext and tool data without rewriting encrypted or structural fields", () => {
		const obfuscator = tokCollision({ mode: "replace" });
		const stale = obfuscator.obfuscate("OTHERSECRET");
		const image = { type: "input_image", image_url: `data:image/png;base64,${stale}`, detail: "auto" };
		const file = { type: "input_file", file_id: stale, file_data: stale };
		const compactionItem = { type: "compaction_summary", summary: stale, encrypted_content: stale };
		const items: Array<Record<string, unknown>> = [
			{ type: "message", role: "user", id: stale, content: [{ type: "input_text", text: stale }, image, file] },
			{
				type: "message",
				role: "assistant",
				phase: "final_answer",
				content: [
					{ type: "output_text", text: stale, annotations: [{ type: "file_citation", file_id: stale }] },
					{ type: "refusal", refusal: stale },
				],
			},
			{
				type: "reasoning",
				id: stale,
				encrypted_content: stale,
				summary: [{ type: "summary_text", text: stale }],
				content: [{ type: "reasoning_text", text: stale }],
			},
			{
				type: "function_call",
				call_id: stale,
				name: stale,
				arguments: JSON.stringify({ nested: [stale], [stale]: 1 }),
				encrypted_function_args: [],
			},
			{ type: "function_call", call_id: "structured", name: "search", arguments: { nested: { query: stale } } },
			{ type: "function_call_output", call_id: stale, output: [{ type: "input_text", text: stale }, image, file] },
			{ type: "custom_tool_call", call_id: stale, name: "apply_patch", input: stale },
			{ type: "custom_tool_call_output", call_id: stale, output: stale },
			{
				type: "function_call",
				call_id: "encrypted",
				name: "collaborate",
				arguments: stale,
				encrypted_function_args: [stale],
			},
			{
				type: "shell_call_output",
				call_id: "shell",
				output: [{ stdout: stale, stderr: stale, outcome: { type: "exit", exit_code: 1 } }],
			},
			{
				type: "computer_call",
				call_id: "computer",
				actions: [
					{ type: "type", text: stale },
					{ type: "keypress", keys: ["ENTER"] },
				],
			},
			compactionItem,
		];
		const original = {
			providerPayload: { type: "openaiResponsesHistory" as const, provider: "openai-codex", dt: true, items },
			preserveData: {
				openaiRemoteCompaction: { provider: "openai-codex", replacementHistory: items, compactionItem },
				extension: { text: stale },
			},
		};
		const collisions = new Set(["tok_abc123"]);
		const redacted = obfuscator.obfuscate(stale, collisions);
		expect(redacted).not.toContain("TOKABC123_");
		const scrubbed = obfuscateNativeReplay(obfuscator, original, collisions);
		expect(scrubbed.providerPayload.items).toEqual([
			{ ...items[0], content: [{ type: "input_text", text: redacted }, image, file] },
			{
				...items[1],
				content: [
					{ type: "output_text", text: redacted, annotations: [{ type: "file_citation", file_id: stale }] },
					{ type: "refusal", refusal: redacted },
				],
			},
			{
				...items[2],
				summary: [{ type: "summary_text", text: redacted }],
				content: [{ type: "reasoning_text", text: redacted }],
			},
			{ ...items[3], arguments: JSON.stringify({ nested: [redacted], [stale]: 1 }) },
			{ ...items[4], arguments: { nested: { query: redacted } } },
			{ ...items[5], output: [{ type: "input_text", text: redacted }, image, file] },
			{ ...items[6], input: redacted },
			{ ...items[7], output: redacted },
			items[8],
			{ ...items[9], output: [{ stdout: redacted, stderr: redacted, outcome: { type: "exit", exit_code: 1 } }] },
			{
				...items[10],
				actions: [
					{ type: "type", text: redacted },
					{ type: "keypress", keys: ["ENTER"] },
				],
			},
			{ ...compactionItem, summary: redacted },
		]);
		expect(scrubbed.preserveData.openaiRemoteCompaction.replacementHistory).toBe(scrubbed.providerPayload.items);
		expect(scrubbed.preserveData.openaiRemoteCompaction.compactionItem).toEqual({
			...compactionItem,
			summary: redacted,
		});
		expect(scrubbed.preserveData.extension).toBe(original.preserveData.extension);
		expect(original.providerPayload.items[6]?.input).toBe(stale);
		expect(original.preserveData.openaiRemoteCompaction.compactionItem.summary).toBe(stale);
		expect(obfuscateNativeReplay(obfuscator, scrubbed, collisions)).toBe(scrubbed);
		expect(obfuscateNativeReplay(new SecretObfuscator([]), original, collisions)).toBe(original);
		const detached = { ...original, preserveData: structuredClone(original.preserveData) };
		const detachedScrubbed = obfuscateNativeReplay(obfuscator, detached, collisions);
		expect(detachedScrubbed.preserveData.openaiRemoteCompaction.replacementHistory).toEqual(
			scrubbed.providerPayload.items,
		);
	});

	const fileSearch = { type: "file_search_call" as const, id: "fs-search", status: "completed" as const, queries: [] };
	const webSearch = { type: "web_search_call" as const, id: "ws-search", status: "completed" as const };
	const searchCollisionCases: Array<{
		name: string;
		item: ResponseFileSearchToolCall | ResponseFunctionWebSearch;
	}> = [
		{ name: "file queries", item: { ...fileSearch, queries: ["tok_abc123"] } },
		{ name: "file result text", item: { ...fileSearch, results: [{ text: "tok_abc123" }] } },
		{ name: "file result filename", item: { ...fileSearch, results: [{ filename: "tok_abc123.txt" }] } },
		{
			name: "file result attributes",
			item: { ...fileSearch, results: [{ attributes: { label: "tok_abc123", count: 3, enabled: true } }] },
		},
		{ name: "web queries", item: { ...webSearch, action: { type: "search", queries: ["tok_abc123"] } } },
		{ name: "web legacy query", item: { ...webSearch, action: { type: "search", query: "tok_abc123" } } },
		{
			name: "web source URL",
			item: {
				...webSearch,
				action: { type: "search", sources: [{ type: "url", url: "https://example.test/tok_abc123" }] },
			},
		},
		{
			name: "web opened URL",
			item: { ...webSearch, action: { type: "open_page", url: "https://example.test/tok_abc123" } },
		},
		{
			name: "web find pattern",
			item: {
				...webSearch,
				action: { type: "find_in_page", url: "https://example.test", pattern: "tok_abc123" },
			},
		},
		{
			name: "web find URL",
			item: {
				...webSearch,
				action: { type: "find_in_page", url: "https://example.test/tok_abc123", pattern: "public text" },
			},
		},
	];
	it.each(searchCollisionCases)(
		"collects a collision appearing only in $name before rewriting earlier history",
		({ item }) => {
			const obfuscator = tokCollision({ mode: "replace", replacement: "[hidden]" });
			const stale = obfuscator.obfuscate("remember OTHERSECRET");
			expect(stale).toContain("TOKABC123_");
			const opaque = { type: "compaction", encrypted_content: "tok_abc123 TOKABC123_" };
			const messages: Message[] = [
				{ role: "user", content: stale, timestamp: 1 },
				{
					role: "developer",
					attribution: "agent",
					content: "native replay",
					timestamp: 2,
					providerPayload: { type: "openaiResponsesHistory", provider: "openai", items: [{ ...item }, opaque] },
				},
			];
			const snapshot = structuredClone(messages);
			const scrubbed = obfuscateMessages(obfuscator, messages);
			const prompt = scrubbed[0]!;
			if (prompt.role !== "user" || typeof prompt.content !== "string") throw new Error("Missing earlier prompt");
			expect(prompt.content).not.toContain("TOKABC123_");
			expect(obfuscator.deobfuscate(prompt.content)).toBe("remember OTHERSECRET");
			const replay = scrubbed[1]!;
			if (replay.role !== "developer" || replay.providerPayload?.type !== "openaiResponsesHistory")
				throw new Error("Missing native search replay");
			expect(JSON.stringify(replay.providerPayload.items[0])).not.toContain("tok_abc123");
			expect(JSON.stringify(replay.providerPayload.items[0])).toContain("[hidden]");
			expect(replay.providerPayload.items[1]).toBe(opaque);
			expect(messages).toEqual(snapshot);
			expect(obfuscateMessages(obfuscator, scrubbed)).toBe(scrubbed);
		},
	);

	it("collects collisions from decoded native arguments but never from opaque replay bytes", () => {
		const obfuscator = tokCollision({ mode: "replace" });
		const opaque = { type: "compaction", encrypted_content: "tok_abc123", id: "tok_abc123" };
		const messages: Message[] = [
			{ role: "user", content: "OTHERSECRET", timestamp: 1 },
			{
				role: "developer",
				attribution: "agent",
				content: "native replay",
				timestamp: 2,
				providerPayload: { type: "openaiResponsesHistory", provider: "openai", items: [opaque] },
			},
		];
		const first = obfuscateMessages(obfuscator, messages);
		expect(JSON.stringify(first[0])).toContain("TOKABC123_");
		const replay = first[1]!;
		if (replay.role !== "developer" || replay.providerPayload?.type !== "openaiResponsesHistory")
			throw new Error("Missing native replay");
		const argumentItem = {
			type: "function_call",
			call_id: "call",
			name: "read",
			arguments: '{"token":"tok_abc\\u003123"}',
		};
		const next = obfuscateMessages(obfuscator, [
			first[0]!,
			{ ...replay, providerPayload: { ...replay.providerPayload, items: [argumentItem, opaque] } },
		]);
		expect(JSON.stringify(next[0])).not.toContain("TOKABC123_");
		const nextReplay = next[1]!;
		if (nextReplay.role !== "developer" || nextReplay.providerPayload?.type !== "openaiResponsesHistory")
			throw new Error("Missing native replay");
		expect(JSON.parse(nextReplay.providerPayload.items[0]?.arguments as string).token).not.toBe("tok_abc123");
		expect(nextReplay.providerPayload.items[1]).toBe(opaque);
		expect(obfuscateMessages(obfuscator, next)).toBe(next);
	});
});

describe("SecretObfuscator.obfuscateShown", () => {
	it.each(["obfuscate", "replace"] as const)(
		"masks a value a pattern found in one text where the pattern does not match it: %s",
		mode => {
			const obfuscator = new SecretObfuscator(
				[{ type: "regex", content: "(?<=password=)[A-Za-z0-9-]+", mode }],
				KEY,
			);
			obfuscator.setRecordingFoundValues(true);
			const command = "login front-back-value now";
			expect(obfuscator.obfuscateShown(command)).toBe(command);
			const masked = obfuscator.obfuscate("password=front-back-value").slice("password=".length);

			expect(obfuscator.obfuscateShown(command)).toBe(`login ${masked} now`);
			expect(obfuscator.obfuscateShown(`password=front-back-value, front-back-value`)).toBe(
				`password=${masked}, ${masked}`,
			);
			// Text that can be written back keeps what the pattern does not match.
			expect(obfuscator.obfuscate(command)).toBe(command);
		},
	);

	it.each(["obfuscate", "replace"] as const)("masks a value first seen half printed as a whole: %s", mode => {
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "tok_[a-z0-9]+", mode }], KEY);
		obfuscator.setRecordingFoundValues(true);
		obfuscator.obfuscateShown("tok_abcdefgh");

		const whole = "use tok_abcdefgh1234 now";
		expect(obfuscator.obfuscateShown(whole)).toBe(obfuscator.obfuscate(whole));
		expect(obfuscator.obfuscateShown(whole)).not.toContain("1234");
	});

	it("masks a found value whole when it contains a plain secret, and a plain secret that contains one", () => {
		const longer = "outer-front-inner-value-back-outer";
		const obfuscator = new SecretObfuscator(
			[plain("inner-value"), plain(longer), { type: "regex", content: "(?<=password=)[A-Za-z0-9-]+" }],
			KEY,
		);
		obfuscator.setRecordingFoundValues(true);
		obfuscator.obfuscateShown("password=front-inner-value-back");

		expect(obfuscator.obfuscateShown("login front-inner-value-back")).not.toMatch(/front|inner|back/);
		expect(obfuscator.obfuscateShown(longer)).toBe(obfuscator.obfuscate(longer));
	});

	it("masks a secret containing CR in its LF form as the same secret, and only there", () => {
		const secret = "first-line\r\nsecond-line\rthird-line";
		const obfuscator = new SecretObfuscator([plain(secret)], KEY);
		const lf = "key first-line\nsecond-line\nthird-line end";

		expect(obfuscator.obfuscateShown(lf)).toBe(obfuscator.obfuscate(`key ${secret} end`));
		expect(obfuscator.obfuscateShown(`key ${secret} end`)).toBe(obfuscator.obfuscate(`key ${secret} end`));
		expect(obfuscator.obfuscate(lf)).toBe(lf);
	});

	it("keeps a longer secret whole when it contains the LF form of another", () => {
		const longer = "head-part\nfirst-line\nsecond-line\ntail-part";
		const obfuscator = new SecretObfuscator([plain("first-line\r\nsecond-line"), plain(longer)], KEY);

		expect(obfuscator.obfuscateShown(longer)).toBe(obfuscator.obfuscate(longer));
	});

	it.each([
		["obfuscate", "obfuscate"],
		["obfuscate", "replace"],
		["replace", "obfuscate"],
		["replace", "replace"],
	] as const)("masks a found value whole around a plain secret in it: plain %s, pattern %s", (plainMode, mode) => {
		const value = "front-$$-inner-value-back";
		const entries: SecretEntry[] = [
			{ type: "plain", content: "inner-value", mode: plainMode },
			{ type: "regex", content: "(?<=password=)[^ ]+", mode },
		];
		const obfuscator = new SecretObfuscator(entries, KEY);
		obfuscator.setRecordingFoundValues(true);
		const maskedBefore = obfuscator.obfuscate(`login ${value} now`);
		expect(maskedBefore).toContain("front-");
		obfuscator.obfuscate(`password=${value}`);

		// As written, and where only the plain secret was masked before the pattern found the value.
		for (const text of [`login ${value} now`, maskedBefore]) {
			const shown = obfuscator.obfuscateShown(text);
			// A replacement for `[^ ]+` is made of characters the pattern does not match: spaces.
			expect(shown).toMatch(/^login .+ now$/);
			expect(shown).not.toMatch(/front|inner|back/);
			expect(obfuscator.obfuscateShown(shown)).toBe(shown);
			const restored = obfuscator.deobfuscate(shown);
			// Only two reversible secrets give a placeholder for the text as written; a one-way one never comes back.
			if (plainMode === "obfuscate" && mode === "obfuscate") expect(restored).toBe(`login ${value} now`);
			else expect(restored).not.toContain(mode === "replace" ? "front" : "inner");
		}
		// Text that can be written back is masked as before.
		expect(obfuscator.obfuscate(`login ${value} now`)).toBe(maskedBefore);
	});

	it.each<[string, string, SecretEntry[], RegExp]>([
		[
			"adjoining plain secrets, and a shorter value the pattern matches in masked text",
			"postgres://app-user-name:db-pass-secret@db.internal/orders",
			[
				plain("app-user-name"),
				{ type: "plain", content: "db-pass-secret", mode: "replace" },
				{ type: "regex", content: "(?<=KEY=)[a-z0-9:/@._-]+", mode: "replace", replacement: "postgres://***" },
			],
			/app-user|db-pass|internal|orders/,
		],
		[
			"adjoining plain secrets without a separator",
			"deployuserhunterpass-prodtail",
			[
				plain("deployuser"),
				{ type: "plain", content: "hunterpass", mode: "replace" },
				{ type: "regex", content: "(?<=KEY=)[a-z-]+", mode: "replace", replacement: "[GONE]" },
			],
			/deployuser|hunterpass|prodtail/,
		],
		[
			"a plain secret that overlaps another pattern's match",
			"front-inner-value/back-part",
			[
				plain("inner-value"),
				{ type: "regex", content: "inner-value/", mode: "replace" },
				{ type: "regex", content: "(?:^|(?<=KEY=))[a-z/-]+", mode: "replace", replacement: "***" },
			],
			/front|inner|back|part/,
		],
	])("masks a found value whole in text masked before it was found: %s", (_name, value, entries, leak) => {
		const obfuscator = new SecretObfuscator(entries, KEY);
		obfuscator.setRecordingFoundValues(true);
		const stored = obfuscator.obfuscate(`"${value}"`);
		expect(stored).toMatch(leak);
		obfuscator.obfuscateShown(`KEY=${value}`);

		const shown = obfuscator.obfuscateShown(stored);
		expect(shown).not.toMatch(leak);
		expect(obfuscator.deobfuscate(shown)).not.toMatch(leak);
	});

	it("finds the values of a text it scanned itself before, to see how it masks another value", () => {
		// Long enough that its scan is cached.
		const value = `tokabcdefgh${"-".repeat(1200)}`;
		const obfuscator = new SecretObfuscator(
			[
				{ type: "regex", content: "(?<=KEY=)\\S+" },
				{ type: "regex", content: "(?<=^ )tok[a-z]{8}", mode: "replace", replacement: "***" },
			],
			KEY,
		);
		obfuscator.setRecordingFoundValues(true);
		obfuscator.obfuscateShown(`KEY=${value}`);
		obfuscator.obfuscateShown(` ${value} `);

		expect(obfuscator.obfuscateShown("login tokabcdefgh now")).toBe("login *** now");
	});

	it("leaves a found value of fewer than 8 characters in other texts", () => {
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "(?<=PIN=)\\d+", mode: "replace" }], KEY);
		obfuscator.setRecordingFoundValues(true);
		obfuscator.obfuscate("PIN=1234567 PIN=87654321");

		const shown = obfuscator.obfuscateShown("unlock 1234567 or 87654321");
		expect(shown).toStartWith("unlock 1234567 or ");
		expect(shown).not.toContain("87654321");
	});

	it.each(["obfuscate", "replace"] as const)("knows found values only while recording is on: %s", mode => {
		const obfuscator = new SecretObfuscator([{ type: "regex", content: "(?<=password=)[a-z-]+", mode }], KEY);
		// Long enough that its result is cached, from the second time on.
		const printed = `password=front-back-value ${"word ".repeat(400)}`;
		const command = "login front-back-value now";
		obfuscator.obfuscateShown(printed);
		obfuscator.obfuscateShown(printed);
		expect(obfuscator.obfuscateShown(command)).toBe(command);

		obfuscator.setRecordingFoundValues(true);
		obfuscator.obfuscateShown(printed);
		expect(obfuscator.obfuscateShown(command)).not.toContain("front-back-value");

		obfuscator.setRecordingFoundValues(false);
		expect(obfuscator.obfuscateShown(command)).toBe(command);
	});

	it("follows secrets added and removed later", () => {
		const obfuscator = new SecretObfuscator([plain("unrelated-value")], KEY);
		const lf = "first-line\nsecond-line";
		expect(obfuscator.obfuscateShown(lf)).toBe(lf);
		const placeholder = obfuscator.registerNamedSecret("pem", "first-line\r\nsecond-line");
		expect(obfuscator.obfuscateShown(lf)).toBe(placeholder);
		obfuscator.removeNamedSecret("pem");
		expect(obfuscator.obfuscateShown(lf)).toBe(lf);
	});
});

describe("masked secret rendering", () => {
	it("renders named, ephemeral, and scanner echoes as chips, not values or keyed tokens", () => {
		const scannerValue = "scanner-secret";
		const obfuscator = new SecretObfuscator([plain(scannerValue)], KEY);
		const named = obfuscator.registerNamedSecret("deploy-key", "svc_password");
		const ephemeral = obfuscator.registerNamedSecret("e-a1b2c3", "session_password", { ephemeral: true, n: 2 });
		const scanner = obfuscator.obfuscate(scannerValue);
		const answer = richTextFromProviderText(`Use ${named}, ${ephemeral}, then ${scanner}.`, obfuscator);

		const { text } = richTextToMarkdownView(answer, { symbols: () => "🔒" });
		expect(text).toBe("Use 🔒 #deploy-key, 🔒 #2, then 🔒.");
	});
});

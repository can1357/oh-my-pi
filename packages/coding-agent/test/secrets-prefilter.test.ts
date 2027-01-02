/**
 * Contract: the literal-prefix gate in front of every built-in credential
 * regex never changes what is redacted. For each built-in pattern, a
 * representative token of every alternative (and every case variant a
 * case-insensitive pattern accepts) is redacted identically with and without
 * the metadata; a custom regex without metadata is gated only by a literal
 * every match provably contains, so it still redacts every match. The gate
 * exists because the whole provider context is rescanned on every request,
 * and the regex pass was the dominant synchronous cost in a long session.
 */
import { describe, expect, it } from "bun:test";
import { builtinCredentialSecretEntries } from "@oh-my-pi/pi-coding-agent/secrets";
import { type SecretEntry, SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";

const KEY = "prefilter-test-key";

/** One token per alternative of every built-in pattern. */
const TOKENS: Record<string, string[]> = {
	Credential: [
		`ghp_${"a".repeat(36)}`,
		`gho_${"b".repeat(36)}`,
		`ghu_${"c".repeat(36)}`,
		`ghs_${"d".repeat(36)}`,
		`ghr_${"e".repeat(36)}`,
		`github_pat_${"f".repeat(36)}`,
		`glpat-${"g".repeat(20)}`,
		`sk-proj-${"h".repeat(36)}`,
		`sk-ant-${"i".repeat(36)}`,
		`sk-${"j".repeat(48)}`,
		// Case-insensitive pattern: an upper-cased prefix must still be caught.
		`GHP_${"K".repeat(36)}`,
		`SK-${"L".repeat(48)}`,
	],
	AWSAccessKey: [`AKIA${"A".repeat(16)}`, `ASIA${"B".repeat(16)}`],
	GoogleAPIKey: [`AIza${"c".repeat(30)}`],
	SlackToken: ["xoxa-", "xoxb-", "xoxp-", "xoxr-", "xoxs-"].map(prefix => `${prefix}${"d".repeat(12)}`),
	NpmToken: [`npm_${"e".repeat(30)}`],
	StripeKey: ["sk_live_", "sk_test_", "rk_live_", "rk_test_"].map(prefix => `${prefix}${"f".repeat(20)}`),
	StripeWebhookSecret: [`whsec_${"g".repeat(20)}`],
	HuggingFaceToken: [`hf_${"h".repeat(30)}`],
	SendGridKey: [`SG.${"i".repeat(22)}.${"j".repeat(43)}`],
	JWT: [`eyJ${"k".repeat(10)}.eyJ${"l".repeat(10)}.${"m".repeat(10)}`],
	BearerToken: [`Bearer ${"n".repeat(24)}`, `BEARER ${"o".repeat(24)}`, `bearer ${"p".repeat(24)}`],
	PrivateKey: [
		`${"-".repeat(5)}BEGIN PRIVATE KEY${"-".repeat(5)}\nMIIB\n${"-".repeat(5)}END PRIVATE KEY${"-".repeat(5)}`,
	],
};

/** The same rules with every literal gate off: no declared prefixes, and none can be read from a pattern that opens with a group. */
function ungated(entries: SecretEntry[]): SecretEntry[] {
	return entries.map(entry =>
		entry.type === "regex" ? { ...entry, content: `(?:${entry.content})`, literalPrefixes: undefined } : entry,
	);
}

describe("credential regex literal prefilter", () => {
	it("redacts every alternative of every built-in pattern exactly as the unfiltered scan does", () => {
		const gated = new SecretObfuscator(builtinCredentialSecretEntries(), KEY);
		const full = new SecretObfuscator(ungated(builtinCredentialSecretEntries()), KEY);
		for (const [name, tokens] of Object.entries(TOKENS)) {
			for (const token of tokens) {
				const text = `prefix text ${token} suffix text`;
				const expected = full.obfuscate(text);
				expect(expected, `${name}: ${token} must be redacted by the unfiltered scan`).not.toContain(token);
				expect(gated.obfuscate(text), `${name}: ${token}`).toBe(expected);
			}
		}
	});

	it("drops a label that is itself a credential exactly as the unfiltered check does", () => {
		const labelled = (entries: SecretEntry[], friendlyName: string) =>
			new SecretObfuscator(
				[...entries, { type: "plain", content: "hunter2-plain-secret", friendlyName }],
				KEY,
			).obfuscate("the value is hunter2-plain-secret");
		const builtin = builtinCredentialSecretEntries();
		for (const token of [...Object.values(TOKENS).flat(), "ORDINARY"]) {
			expect(labelled(builtin, token), token).toBe(labelled(ungated(builtin), token));
		}
		expect(labelled(builtin, "ORDINARY")).toContain("ORDINARY");
		expect(labelled(builtin, `AKIA${"A".repeat(16)}`)).not.toContain("AKIA");

		// A custom pattern has no declared prefixes: its gate is read from the pattern.
		const cases: Array<[pattern: string, flags: string | undefined, credential: string, ordinary: string]> = [
			["ZQX[0-9]{6}", undefined, "ZQX123456", "ZQX12"],
			["TOK_?ABC[0-9]{6}", undefined, "TOKABC123456", "TOKAB"],
			["TOKX{0,2}Y[0-9]{8}", undefined, "TOKY12345678", "TOKY"],
			["FOO[0-9]{8}|BAR[0-9]{8}", undefined, "BAR12345678", "FOOBAR"],
			["key[a-z0-9]{10}", "i", "KEYABCDEFGHIJ", "KEY"],
			["\\bSECRET[0-9]{8}", undefined, "SECRET12345678", "SECRET"],
			["ABC+DEF[0-9]{8}", undefined, "ABCCCCDEF12345678", "ABDEF"],
			// Matches only the name as configured, then only its sanitized label.
			["tok_[0-9]{8}", undefined, "tok_12345678", "tok_"],
			["ZQX[0-9]{6}", undefined, "zqx-123456", "zqx-12"],
		];
		for (const [content, flags, credential, ordinary] of cases) {
			const custom: SecretEntry[] = [{ type: "regex", content, flags, mode: "obfuscate" }];
			const unlabelled = labelled(ungated(custom), credential);
			expect(unlabelled, content).not.toBe(labelled([], credential));
			expect(labelled(custom, credential), content).toBe(unlabelled);
			expect(labelled(custom, ordinary), content).toBe(labelled(ungated(custom), ordinary));
		}
	});

	it("skips the regex over text with no candidate prefix and leaves it untouched", () => {
		const gated = new SecretObfuscator(builtinCredentialSecretEntries(), KEY);
		const text = "token_expiry_seconds = 3600; nothing credential-shaped here";
		expect(gated.obfuscate(text)).toBe(text);
	});

	it("always scans a custom regex without prefix metadata", () => {
		const custom: SecretEntry = { type: "regex", content: "zq[0-9]{6}", mode: "obfuscate", friendlyName: "Custom" };
		const obfuscator = new SecretObfuscator([custom], KEY);
		expect(obfuscator.obfuscate("id zq123456 here")).not.toContain("zq123456");
	});

	it("still redacts custom-regex matches whose leading literal is optional, alternated or cased", () => {
		const cases: Array<[pattern: string, flags: string | undefined, secret: string]> = [
			// Optional character after the leading run: the gate must not require `_`.
			["tok_?abc[0-9]{6}", undefined, "tokabc123456"],
			// Counted character: `x{0,2}` may be absent.
			["tokx{0,2}_[0-9]{8}", undefined, "tok_12345678"],
			// Top-level alternation: a literal from one branch must not gate the other.
			["foo_[0-9]{8}|bar_[0-9]{8}", undefined, "bar_12345678"],
			// Case-insensitive rule: the gate must accept every case variant.
			["key=[a-z0-9]{10}", "i", "KEY=ABCDEFGHIJ"],
			// Escaped literal and a leading word boundary.
			["\\bsecret\\.[0-9]{8}", undefined, "secret.12345678"],
			// Repeated character: `+` keeps one copy, the rest is unconstrained.
			["abc+def[0-9]{8}", undefined, "abccccdef12345678"],
		];
		for (const [content, flags, secret] of cases) {
			const obfuscator = new SecretObfuscator([{ type: "regex", content, flags, mode: "obfuscate" }], KEY);
			expect(obfuscator.obfuscate(`value ${secret} here`), content).not.toContain(secret);
		}
	});

	it("treats an empty prefix list as no metadata", () => {
		const entry: SecretEntry = {
			type: "regex",
			content: "zq[0-9]{6}",
			mode: "obfuscate",
			friendlyName: "Custom",
			literalPrefixes: [],
		};
		const obfuscator = new SecretObfuscator([entry], KEY);
		expect(obfuscator.obfuscate("id zq123456 here")).not.toContain("zq123456");
	});
});

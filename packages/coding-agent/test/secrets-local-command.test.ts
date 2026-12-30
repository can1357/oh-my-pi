/**
 * `!` / `$` drafts with hidden values, resolved and masked directly: the output of a
 * command keeps every hidden value masked, and a draft the masking cannot cover is refused.
 */
import { describe, expect, test } from "bun:test";
import { type LocalDraftSession, resolveLocalDraft } from "@oh-my-pi/pi-coding-agent/secrets/local-command";
import { SecretObfuscator } from "@oh-my-pi/pi-coding-agent/secrets/obfuscator";
import { PLACEHOLDER_RE } from "@oh-my-pi/pi-coding-agent/secrets/placeholder";

const VALUE = "synthetic-local-value-5521-abcdefgh";

function sessionFor(obfuscator: SecretObfuscator): LocalDraftSession {
	return { obfuscator, activateNamedSecret: async () => undefined };
}

describe("resolveLocalDraft", () => {
	test("output masks a hidden value to a placeholder that still restores it", async () => {
		const obfuscator = new SecretObfuscator([{ type: "plain", content: VALUE }]);
		const draft = await resolveLocalDraft(`echo ${VALUE}`, sessionFor(obfuscator));
		if (draft.kind !== "hidden") throw new Error(`expected a hidden draft, got ${draft.kind}`);

		const output = draft.hide("echo [masked]").mask(`got ${VALUE}`);

		// The placeholder keeps its `$$` delimiters, so Ctrl+R replay still recognises it.
		expect(output).toMatch(new RegExp(`^got ${PLACEHOLDER_RE.source}$`));
		expect(obfuscator.deobfuscate(output)).toBe(`got ${VALUE}`);
	});

	test("refuses a command whose replace-mode match is masked only with its context", async () => {
		const obfuscator = new SecretObfuscator([
			{ type: "regex", content: "(?<=password: )\\S+", mode: "replace" },
		]);
		const draft = await resolveLocalDraft(`echo password: ${VALUE}`, sessionFor(obfuscator));

		expect(draft.kind).toBe("refused");
	});

	test("counts lookbehind width in UTF-16 units as the regex engine reads them", async () => {
		const kindWithRule = async (rule: { content: string; flags?: string }) => {
			const obfuscator = new SecretObfuscator([{ type: "plain", content: VALUE }, { type: "regex", ...rule }]);
			return (await resolveLocalDraft(`echo ${VALUE}`, sessionFor(obfuscator))).kind;
		};

		// One ASCII unit per literal: 2049 units fit the 4096-unit context.
		expect(await kindWithRule({ content: "(?<=a{2049})ZZ" })).toBe("hidden");
		// A u-flag braced escape is one code point, so 5000 repeats are 5000 units: refused.
		expect(await kindWithRule({ content: "(?<=\\u{100}{5000})ZZ", flags: "u" })).toBe("refused");
	});
});

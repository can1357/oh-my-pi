import { describe, expect, it } from "bun:test";
import { SecretObfuscator } from "../../../src/secrets/obfuscator";
import { providerDisplayText, providerMarkdown } from "../../../src/ui/transcript/provider-text";

const secrets = new SecretObfuscator([], "K".repeat(43));
const KNOWN = secrets.registerNamedSecret("staging", "invented-value-57");
/** Written by another session, in each shape a session can write. */
const UNKNOWN = ["$$Q7KQ4M2XZ9AB$$", "$$Q7KQ4M2XZ9AB:M$$", "$$BILLING_Q7KQ4M2XZ9AB$$", "$$BILLING_Q7KQ4M2XZ9AB:U$$"];
const MATH = [
	"$$2026$$",
	"$$NASA$$",
	"$$ABCDE$$",
	"$$X_1234$$",
	"$$ABCD:U$$",
	"$$ABCDEFGHIJKLM$$",
	"$$X_SEC123456789$$",
	"$$2026$$INTRODUCTION$$2027$$",
	"$$2026$$$INTRODUCTION$$$2027$$",
];

describe("provider text on screen", () => {
	it("keeps math that only resembles a secret", () => {
		for (const math of MATH) {
			expect(providerMarkdown(`In ${math} now`, secrets)).toEqual({ text: `In ${math} now` });
			expect(providerMarkdown(`In ${math} now`)).toEqual({ text: `In ${math} now` });
		}
	});

	it("masks another session's secrets", () => {
		for (const token of UNKNOWN) {
			const { text, marks } = providerMarkdown(`Use ${token} now`, secrets);
			expect(marks).toHaveLength(1);
			expect(text).not.toMatch(/BILLING|Q7KQ/);
		}
	});

	it("tells known, unknown and math apart side by side", () => {
		const { text, marks } = providerMarkdown(`${KNOWN}$$2026$$${UNKNOWN[3]}$$NASA$$${KNOWN}`, secrets);
		expect(marks).toHaveLength(3);
		expect(text?.split("#staging")).toHaveLength(3);
		expect(text).toContain("$$2026$$");
		expect(text).toContain("$$NASA$$");
		expect(text).not.toMatch(/BILLING|Q7KQ/);
	});

	it("masks a secret opened by the closing delimiter of another run", () => {
		for (const opening of ["$$2026", "$$IMG99", "$$ABCDEFGHIJKL"]) {
			for (const token of [KNOWN, UNKNOWN[3]]) {
				expect(providerDisplayText(`${opening}${token}`, secrets)).not.toMatch(/STAGING|BILLING|Q7KQ/);
			}
		}
	});

	it("never shows part of a secret while it streams in after math", () => {
		for (const token of [KNOWN, ...UNKNOWN]) {
			const source = `In $$2026$$ use ${token}`;
			for (let end = "In $$2026$$ use ".length; end <= source.length; end++) {
				const shown = providerDisplayText(source.slice(0, end), secrets, true);
				expect(shown).toStartWith("In $$2026$$ use ");
				expect(shown).not.toMatch(/\$\$[A-Z]|STAGING|BILLING|Q7/);
			}
		}
	});

	it("shows math as soon as its closing delimiter has streamed in", () => {
		expect(providerDisplayText("In $$2026$$", secrets, true)).toBe("In $$2026$$");
		expect(providerDisplayText("In $$2026$", secrets, true)).toBe("In ");
	});
});

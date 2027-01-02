import { describe, expect, it } from "bun:test";
import type { RichTextAtom } from "@oh-my-pi/pi-wire";
import type { WireReferenceResolver } from "../../../src/atoms";
import { SecretObfuscator } from "../../../src/secrets/obfuscator";
import {
	providerDisplayData,
	providerDisplayText,
	providerMarkdown,
	providerTextView,
} from "../../../src/ui/transcript/provider-text";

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

	it("handles streaming dollar and pending-suffix edge cases", () => {
		expect(providerDisplayText("$", secrets, true)).toBe("");
		expect(providerDisplayText("echo $HOME", secrets, true)).toBe("echo $HOME");
		expect(providerDisplayText("echo $HOME $", secrets, true)).toBe("echo $HOME ");
		expect(providerDisplayText("a$$$", secrets, true)).toBe("a");
		expect(providerDisplayText("a$$$$", secrets, true)).toBe("a");
		expect(providerDisplayText("a$$$$$", secrets, true)).toBe("a$");
		expect(providerDisplayText("x $$A_", secrets, true)).toBe("x ");
		expect(providerDisplayText("x $$A:", secrets, true)).toBe("x ");
		expect(providerDisplayText("x $$A:U", secrets, true)).toBe("x ");
		expect(providerDisplayText("x $$A:U$", secrets, true)).toBe("x ");
		expect(providerDisplayText("x $$A:X", secrets, true)).toBe("x $$A:X");
		expect(providerDisplayText("x $$_A", secrets, true)).toBe("x $$_A");
		expect(providerDisplayText(`${KNOWN} $$STAGING_Q7`, secrets, true)).toBe(
			`${providerDisplayText(KNOWN, secrets)} `,
		);
		expect(providerDisplayText(`${KNOWN}$$2026$$`, secrets, true)).toBe(
			`${providerDisplayText(KNOWN, secrets)}$$2026$$`,
		);
		expect(providerDisplayText(`${KNOWN}$$2026$`, secrets, true)).toBe(providerDisplayText(KNOWN, secrets));
		expect(providerTextView("echo $HOME", secrets, true)).toBeUndefined();
		expect(providerTextView("echo $HOME $", secrets, true)?.text).toBe("echo $HOME ");
	});

	it("resolves session wire references and keeps bare SEC literal", () => {
		const atoms: Record<string, RichTextAtom> = {
			"IMG:1": { type: "image", n: 1, ref: 1 },
			"MDL:2": { type: "model", name: "Gemini", selector: "gemini" },
		};
		const resolver: WireReferenceResolver = {
			resolve: (kind, n) => {
				const atom = atoms[`${kind}:${n}`];
				return atom ? { kind, n, atom } : undefined;
			},
			resolveAtom: (kind, n) => atoms[`${kind}:${n}`],
		};
		const shown = providerDisplayText("see $$IMG1$$ with $$MDL2$$ and $$SEC1$$", secrets, false, resolver);
		expect(shown).toContain("#1");
		expect(shown).toContain("Gemini");
		expect(shown).toContain("$$SEC1$$");
		expect(shown).not.toContain("$$IMG1$$");
		expect(shown).not.toContain("$$MDL2$$");
	});
});

describe("providerDisplayData", () => {
	it("preserves object identity when unchanged and shares unchanged subtrees on edits", () => {
		const keep = { line: 42, cmd: "echo $HOME/bin", nums: [1, 2, 3] };
		const clean = { keep, list: ["ok", "$PATH", 0, true, null, undefined] };
		expect(providerDisplayData(clean, secrets, false)).toBe(clean);
		expect(providerDisplayData(clean, secrets, true)).toBe(clean);

		const changed = { keep, secret: { value: KNOWN } };
		const projected = providerDisplayData(changed, secrets, false);
		expect(projected).not.toBe(changed);
		expect(projected.keep).toBe(keep);
		expect(projected.secret).not.toBe(changed.secret);
		expect(projected.secret.value).toContain("#staging");
		expect(changed.secret.value).toBe(KNOWN);
	});

	it("masks secret object keys, disambiguates collisions, and never streams keys", () => {
		const label = providerDisplayText(KNOWN, secrets);
		const anonLabel = providerDisplayText(UNKNOWN[0], secrets);
		const input = {
			[label]: "existing",
			[KNOWN]: "masked-value",
			[UNKNOWN[0]]: 1,
			[UNKNOWN[1]]: 2,
			trailing$: "val$",
		};
		const projected: Record<string, unknown> = providerDisplayData(input, secrets, true);
		expect(projected[label]).toBe("existing");
		expect(projected[`${label} (2)`]).toBe("masked-value");
		expect(projected[KNOWN]).toBeUndefined();
		expect(projected[UNKNOWN[0]]).toBeUndefined();
		expect(projected[UNKNOWN[1]]).toBeUndefined();
		expect(projected[anonLabel]).toBe(1);
		expect(projected[`${anonLabel} (2)`]).toBe(2);
		expect(projected.trailing$).toBe("val");
	});
});

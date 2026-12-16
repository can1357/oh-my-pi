/** @jsxImportSource @oh-my-pi/pi-tui */
import { describe, expect, test } from "bun:test";
import { type SecretPasteAnswer, SecretPastePrompt } from "../../../../src/ui/overlays/panels/secret-paste-prompt";
import { mountOverlay } from "../../../helpers/overlay-terminal";

/** Drives the prompt in a terminal with `keys` (a string is typed, `[id]` pressed) and returns its answers. */
function answer(
	keys: readonly (string | [string])[],
	validate: (name: string) => string | undefined = () => undefined,
) {
	const answers: SecretPasteAnswer[] = [];
	const terminal = mountOverlay(
		() => (
			<SecretPastePrompt
				title="Secret detected"
				secret={{ kind: "Credential", length: 40, head: "ghp_Ab3d", tail: "Ab7d" }}
				validate={validate}
				onAnswer={value => void answers.push(value)}
			/>
		),
		{ focusKind: "input" },
	);
	try {
		for (const key of keys) {
			if (typeof key === "string") terminal.type(key);
			else terminal.press(key[0]);
		}
		return { answers, screen: terminal.screen().join("\n") };
	} finally {
		terminal.dispose();
	}
}

describe("SecretPastePrompt", () => {
	test.each<[string, (string | [string])[], SecretPasteAnswer]>([
		["Enter on the blank field protects it for this session", [["enter"]], { kind: "protect" }],
		["a typed name saves it under that name", ["stripe-key", ["enter"]], { kind: "protect", name: "stripe-key" }],
		["↓ then Enter pastes it as text", [["down"], ["enter"]], { kind: "plain" }],
		["Esc pastes it as text, even mid-name", ["stri", ["escape"]], { kind: "plain" }],
		["typing after ↓ goes back to the name field", [["down"], "x", ["enter"]], { kind: "protect", name: "x" }],
		["↑ returns from Not a secret to the field", [["down"], ["up"], ["enter"]], { kind: "protect" }],
	])("%s", (_case, keys, expected) => {
		expect(answer(keys).answers).toEqual([expected]);
	});

	test("a refused name keeps the prompt open with the reason, and a valid one then submits", () => {
		const validate = (name: string) => (name === "bad" ? "That name gives the secret away" : undefined);
		const refused = answer(["bad", ["enter"]], validate);
		expect(refused.answers).toEqual([]);
		expect(refused.screen).toContain("That name gives the secret away");
		const keys: (string | [string])[] = [
			"bad",
			["enter"],
			["backspace"],
			["backspace"],
			["backspace"],
			"good",
			["enter"],
		];
		expect(answer(keys, validate).answers).toEqual([{ kind: "protect", name: "good" }]);
	});
});

import { expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { validateToolArguments } from "@oh-my-pi/pi-ai/utils/validation";

it("trims a trailing newline on the ArkType-emitted eval language enum", () => {
	const parameters = type({
		language: type("'py' | 'js' | 'rb' | 'jl'").describe(""),
		code: type("string").describe(""),
		"title?": type("string").describe(""),
	});
	const args = { language: "js\n", code: "console.log('hi')", title: "smoke" };
	expect(
		validateToolArguments(
			{ name: "eval", description: "", parameters },
			{ type: "toolCall", id: "call-eval", name: "eval", arguments: args },
		),
	).toEqual({ ...args, language: "js" });
});

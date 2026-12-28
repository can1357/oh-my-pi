import { describe, expect, test } from "bun:test";
import { needQuestions } from "../src/cli/git-tui/ai-stage";

describe("needQuestions", () => {
	test("asks about rejected units that share a name with accepted ones", () => {
		const changes = ["+redirect(next_url)", "+let next_url = home();", "-fn old() {}", undefined];
		expect(needQuestions(changes, [true, false, false, false])).toEqual([{ index: 1, context: [0] }]);
	});

	test("a name every unit holds links nothing", () => {
		expect(needQuestions(["use alpha_mod;", "use beta_mod;"], [true, false])).toEqual([]);
	});

	test("nothing is asked once the verification rejected every unit", () => {
		expect(needQuestions(["+redirect(next_url)", "+let next_url = home();"], [false, false])).toEqual([]);
	});
});

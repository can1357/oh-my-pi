import { describe, expect, it } from "bun:test";
import {
	computeUserMessageMetrics,
	EMPTY_USER_METRICS,
	type UserMessageMetrics,
} from "@oh-my-pi/omp-stats/user-metrics";

type Signal = keyof Omit<UserMessageMetrics, "chars" | "words">;

/** `[text, signal, expected count]`, grouped by the rule each row pins. */
const CASES: Record<string, [string, Signal, number][]> = {
	"yelling: >50% uppercase letters over multiple words or an elongated shout, per sentence": [
		["STOP DOING THAT NOW", "yelling", 1],
		["Hi there, please STOP doing THAT immediately, it is really annoying.", "yelling", 0],
		// Very short uppercase fragments sit below the letter floor.
		["OK", "yelling", 0],
		["WIP.", "yelling", 0],
		["WHY IS THIS BROKEN? FIX IT NOW!! please.", "yelling", 2],
		["call getHTMLParser then exit", "yelling", 0],
		["Follow AGENTS.md and SYSTEM.md carefully.", "yelling", 0],
		["HELLO", "yelling", 0],
		["WHAT THE HELL", "yelling", 1],
		["CMOOON", "yelling", 1],
	],
	// Regression: a non-raw template literal compiled `\b` as backspace, so the regex matched nothing in real prose.
	"profanity: case-insensitive at word boundaries, never technical or opinion vocabulary": [
		["oh FUCK this is bullshit, damn it", "profanity", 3],
		["import classes from module", "profanity", 0],
		["this is garbage, useless and horrible work", "profanity", 0],
		["dummy data, blast radius, and config knob", "profanity", 0],
		// #2457: `git` is not profanity (the slang plural `gits` is intentionally retained).
		["git status shows the rebase failed", "profanity", 0],
		["run git commit then git push", "profanity", 0],
		["ugh", "profanity", 0],
		["ughh", "profanity", 0],
	],
	"anguish: drama runs, elongated and plain interjections, `1` mishits, sad emoticons": [
		["why!!! seriously??? omg!?!?!?", "anguish", 3],
		["nooo whyyy", "anguish", 2],
		["ok!! sure??", "anguish", 0],
		["waiting.. still loading...", "anguish", 0],
		["ugh", "anguish", 1],
		["argh", "anguish", 1],
		["grr", "anguish", 1],
		["ughh", "anguish", 1],
		// Shift-key `1` mishits fold into a single burst.
		["what!!!111", "anguish", 1],
		["are you serious!?!?!??111", "anguish", 1],
		["port 8111 please", "anguish", 0],
		["nope still same :(", "anguish", 1],
		[":((", "anguish", 1],
		["match foo:(bar) in code", "anguish", 0],
	],
	"negation: message-leading correction openers and rejection phrases": [
		["no this is the renderer", "negation", 1],
		["nope, still wrong", "negation", 1],
		["nah look at this", "negation", 1],
		["wrong file", "negation", 1],
		["nvm got it", "negation", 1],
		// Bare leading `no` counts only as an interjection.
		["no extensions to the landing page", "negation", 0],
		["no-op change for the flag", "negation", 0],
		["no - not that one", "negation", 1],
		["no—wait", "negation", 1],
		["no i meant the other one", "negation", 1],
		["no, wait", "negation", 1],
		// Words sharing a prefix with negation tokens.
		["now everything works", "negation", 0],
		["nobody knows why", "negation", 0],
		["normal operation resumed", "negation", 0],
		// Only the message start anchors: pasted error text trips a per-line anchor.
		["i instantly get Finalizing ->\nNo speech detected", "negation", 0],
		["Authentication failed\n\nWrong user name or password", "negation", 0],
		// The TUI's `[Image #N]` placeholders are stripped ahead of the prose.
		["[Image #1] nope still broken", "negation", 1],
		["thats not what i wanted", "negation", 1],
		["that's not right", "negation", 1],
		["this is not what i meant at all", "negation", 1],
		["ok but this makes no sense", "negation", 1],
		["ok but this makes zero sense", "negation", 1],
		["the docs explain it well and it makes sense", "negation", 0],
	],
	"repetition: recall verbs, `i asked` only of us, `still` only with a negative or sameness marker": [
		["i meant the other file", "repetition", 1],
		["i told you to skip it", "repetition", 1],
		["i asked you for json not yaml", "repetition", 1],
		["like i said earlier", "repetition", 1],
		// Bare `i asked` is overwhelmingly about a third party; `(like|as) i asked` always refers to our own ask.
		["i asked the committee to review", "repetition", 0],
		["so i asked a bunch of experts", "repetition", 0],
		["you're not doing AST rewriting like i asked", "repetition", 1],
		["the agent still works fine", "repetition", 0],
		["it still doesnt work", "repetition", 1],
		["still the same issue", "repetition", 1],
		["still failing on darwin", "repetition", 1],
	],
	"blame: accusatory second-person verbs, blamey why-did-you, sentence-leading `stop X-ing`": [
		["you broke the layout", "blame", 1],
		["you didnt update AGENTS", "blame", 1],
		["you missed a callsite", "blame", 1],
		["you forgot to commit", "blame", 1],
		["you keep doing that", "blame", 1],
		// Bare `you` is dominated by neutral instructions.
		["can you fix the bug?", "blame", 0],
		["could you also add a test", "blame", 0],
		["why did you list the request as is?", "blame", 1],
		["why would u delete the config?", "blame", 1],
		["why is this slow", "blame", 0],
		["why does it use webpack", "blame", 0],
		["stop touching git", "blame", 1],
		["please stop making yolo changes", "blame", 0],
		["ok. stop reverting things", "blame", 1],
		["the loop keeps stopping", "blame", 0],
	],
};

describe("computeUserMessageMetrics", () => {
	for (const rule in CASES) {
		it.each(CASES[rule])(`${rule}: %p → %s = %d`, (text, signal, expected) => {
			expect(computeUserMessageMetrics(text)[signal]).toBe(expected);
		});
	}

	it("returns zeros for empty / whitespace-only text", () => {
		expect(computeUserMessageMetrics("")).toEqual({ ...EMPTY_USER_METRICS });
		expect(computeUserMessageMetrics("   \n\t ")).toEqual({ ...EMPTY_USER_METRICS });
	});

	it("zeros out behavior signals on long structured prompts but still counts the raw text", () => {
		// >= 3 non-empty prose lines after stripping = deliberate prompt, not a tantrum.
		const m = computeUserMessageMetrics(
			[
				"no this is wrong, you broke it, i meant the other one.",
				"please undo and try again.",
				"acceptance: green tests.",
				"thanks!",
			].join("\n"),
		);
		expect(m).toMatchObject({ negation: 0, repetition: 0, blame: 0, anguish: 0, profanity: 0, yelling: 0 });
		expect(m.chars).toBeGreaterThan(0);
		expect(m.words).toBeGreaterThan(0);
	});

	it("captures multiple frustration signals on a single short message", () => {
		// Repetition: `i told you` + `still doesnt`.
		expect(computeUserMessageMetrics("no, you broke it AGAIN. i told you it still doesnt work")).toMatchObject({
			negation: 1,
			blame: 1,
			repetition: 2,
		});
	});
});

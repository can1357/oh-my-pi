import { describe, expect, it } from "bun:test";
import { SpeakableStream } from "@oh-my-pi/pi-coding-agent/tts/speakable";

/** Push each delta in order, then flush; returns per-push segments plus everything spoken. */
function speak(...deltas: string[]): { pushed: string[][]; all: string[] } {
	const stream = new SpeakableStream();
	const pushed = deltas.map(delta => stream.push(delta));
	return { pushed, all: [...pushed.flat(), ...stream.flush()] };
}

/** Every segment fits the 280-char cap and there is more than one. */
function expectCapped(segments: string[]): void {
	expect(segments.length).toBeGreaterThan(1);
	for (const segment of segments) expect(segment.length).toBeLessThanOrEqual(280);
}

describe("SpeakableStream", () => {
	it.each([
		[
			"silences a fenced block",
			"Here is the code:\n```ts\nconst x = 1;\nconsole.log(x);\n```\nAnd that is all of it now.\n",
			["Here is the code:", "And that is all of it now."],
		],
		[
			"silences table rows",
			"Results below.\n| a | b |\n| --- | --- |\n| 1 | 2 |\nDone with the table now.\n",
			["Results below.", "Done with the table now."],
		],
		[
			"speaks only a bare URL's host",
			"Repo lives at https://github.com/foo/bar?x for now.\n",
			["Repo lives at github.com for now."],
		],
		[
			"speaks a www URL's host without www or path",
			"Visit www.example.com/path when you can.\n",
			["Visit example.com when you can."],
		],
		[
			"speaks inline code without ticks",
			"Call `parseConfig` before use today.\n",
			["Call parseConfig before use today."],
		],
		[
			"strips bold, italic, and strikethrough markers",
			"This **bold** and *ital* and ~~struck~~ text stays.\n",
			["This bold and ital and struck text stays."],
		],
		[
			"strips heading markers",
			"## Release Notes\nBody text follows here.\n",
			["Release Notes", "Body text follows here."],
		],
		[
			"strips bullet markers",
			"- item one is ready\n- item two is ready\n",
			["item one is ready", "item two is ready"],
		],
		["speaks numbered list markers as a numeric prefix", "1. First\n", ["1, First"]],
		[
			"collapses a multi-directory path to its basename",
			"Edit packages/coding-agent/src/tts/vocalizer.ts to fix it.\n",
			["Edit vocalizer.ts to fix it."],
		],
		[
			"leaves two-component tokens like and/or untouched",
			"Use and/or as needed today.\n",
			["Use and/or as needed today."],
		],
		[
			"yields nothing for a reply of only markup, whitespace, and label-less links",
			"---\n\n   \n**\n![](https://x.com/a.png)\n```\nlet a = 1;\n```\n| a |\n",
			[],
		],
	])("%s", (_name, input, spoken) => {
		expect(speak(input).all).toEqual(spoken);
	});

	it("silences a block whose fences are split across deltas", () => {
		const { pushed, all } = speak(
			"Intro line here.\n``",
			"`ts\nconst hidden = 42;\n``",
			"`\nOutro after code block.\n",
		);
		expect(pushed.slice(0, 2)).toEqual([["Intro line here."], []]);
		expect(all).toEqual(["Intro line here.", "Outro after code block."]);
	});

	it("speaks only the label of a markdown link split across deltas, with no early mid-link cut", () => {
		const { pushed, all } = speak("See [the do", "cs](https://exam", "ple.com/path) for details.\n");
		expect(pushed.slice(0, 2)).toEqual([[], []]);
		expect(all).toEqual(["See the docs for details."]);
	});

	// The second abbreviation sits past the first-segment minimum, so only the abbreviation guard prevents a cut.
	it.each([
		"First sentence is long enough here. ",
		"See e.g. the docs for more. ",
		"See the docs e.g. the guide for more info. ",
	])("push() emits the completed sentence %p itself, uncut at abbreviations", input => {
		const stream = new SpeakableStream();
		expect(stream.push(input)).toEqual([input.trimEnd()]);
		expect(stream.flush()).toEqual([]);
	});

	it("flush() drains a held-back partial; flushIdle() drains only a complete thought", () => {
		const partial = new SpeakableStream();
		expect(partial.push("The")).toEqual([]);
		expect(partial.flushIdle()).toEqual([]);
		expect(partial.flush()).toEqual(["The"]);

		const complete = new SpeakableStream();
		expect(complete.push("Done here now.")).toEqual([]);
		expect(complete.flushIdle()).toEqual(["Done here now."]);
		expect(complete.flush()).toEqual([]);
	});

	it("force-splits an unpunctuated 1000+ char run into capped segments that preserve every word", () => {
		const run = Array.from({ length: 200 }, (_, i) => `word${i}`).join(" ");
		const { all } = speak(run);
		expectCapped(all);
		expect(all.join(" ")).toBe(run);
	});

	it("keeps a single long punctuated sentence under the cap by cutting clauses", () => {
		const { all } = speak(
			"The overnight rehearsal gave the whole launch team a useful scare, " +
				"because the backup sensor reported a shallow dip near the intake, " +
				"the navigation laptop briefly lost its shared clock, " +
				"the deck crew found two crates mislabeled beside the winch, " +
				"the weather desk revised the noon window twice, " +
				"and the captain still wanted the first survey pass finished before the harbor traffic thickened. ",
		);
		expectCapped(all);
		for (const segment of all.slice(0, -1)) expect(segment).toMatch(/[,;:—–]$/);
		expect(all.at(-1)).toMatch(/[.!?…][)\]"'»”’]?$/);
	});

	it("force-splits the first segment when the first clause boundary is past the cap", () => {
		const { all } = speak(
			`${"The maintenance lead reviewed the pressure logs from every pump station while the night operator compared ".repeat(3)}and then, finally, the report. `,
		);
		expectCapped(all);
		expect(all[0].length).toBeLessThanOrEqual(140);
	});

	it("drains a large newline-terminated paragraph at sentence or clause boundaries", () => {
		const { all } = speak(
			"Morning fog rolled over the harbor as the crew finished loading the research skiff. " +
				"The tide had been gentle all week, but the forecast called for a quick turn after noon. " +
				"Mara asked everyone to check the ropes again, confirm the battery packs were dry, and keep the spare radio close. " +
				"By the time the first buoy blinked on the horizon, the engine note had settled and a clean lane of water opened ahead.\n",
		);
		expect(all.length).toBeGreaterThan(1);
		for (const segment of all) expect(segment).toMatch(/[.!?…,:;—–][)\]"'»”’]?$/);
	});
});

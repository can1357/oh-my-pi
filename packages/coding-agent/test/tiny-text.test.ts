import { describe, expect, it } from "bun:test";
import {
	formatTitleConversationContext,
	formatTitleUserMessage,
	MAX_TINY_MESSAGE_CHARS,
	preprocessTinyMessage,
	stripCodeBlocks,
} from "@oh-my-pi/pi-coding-agent/tiny/message-preproc";
import {
	isAttachmentOnlyTitleInput,
	isLowSignalTitleInput,
	normalizeGeneratedTitle,
} from "@oh-my-pi/pi-coding-agent/tiny/text";

describe("stripCodeBlocks", () => {
	it("removes literal noise inside a pasted mockup (the reported regression)", () => {
		// A small title model titled this session "Setup Screen for Claude Code v2.1.158"
		// because the version string lived inside the fenced mockup.
		const message =
			"lets plan a setup screen together.\nSomething like\n```\nWelcome to Claude Code v2.1.158\n[splash]\n1. Auto\n2. Dark mode\n```\nsteps: pick provider, pick theme";
		const stripped = stripCodeBlocks(message);
		expect(stripped).toContain("plan a setup screen");
		expect(stripped).not.toContain("Claude Code v2.1.158");
		expect(stripped).toContain("pick provider, pick theme");
	});

	it("handles an unterminated fence by stripping to end of message", () => {
		const stripped = stripCodeBlocks("describe the bug\n```\nthrows here and never closes");
		expect(stripped).toBe("describe the bug");
	});

	it("keeps inline code (single backticks) as high-signal context", () => {
		const stripped = stripCodeBlocks("wire up the `/login` provider step");
		expect(stripped).toContain("`/login`");
	});

	it("falls back to the original when the message is essentially only a code block", () => {
		const message = "```python\ndef merge_sort(a):\n    return a\n```";
		expect(stripCodeBlocks(message)).toBe(message);
	});
});

describe("preprocessTinyMessage", () => {
	it("strips code blocks before middle-truncating", () => {
		const message = `intro prose ${"x".repeat(MAX_TINY_MESSAGE_CHARS)}\n\`\`\`\n${"y".repeat(5000)}\n\`\`\``;
		const prepared = preprocessTinyMessage(message);
		expect(prepared).not.toContain("yyyy");
		expect(prepared.length).toBeLessThanOrEqual(MAX_TINY_MESSAGE_CHARS);
	});

	it("strips ANSI and XML noise while shortening full hashes", () => {
		const prepared = preprocessTinyMessage(
			"\u001b[31m\u001b]8;;https://example.org\u0007merge\u001b]8;;\u0007\u001b[0m <tool>ignore this output</tool> 54783db3f0f17c74cae81976f0e825a909deb71e",
		);
		expect(prepared).toBe("merge 54783db");
	});

	it("preserves both ends with a counted omission marker", () => {
		const prepared = preprocessTinyMessage(`HEAD ${"x".repeat(3000)} TAIL`);
		expect(prepared.startsWith("HEAD ")).toBe(true);
		expect(prepared.endsWith(" TAIL")).toBe(true);
		expect(prepared).toMatch(/\[… \d+ chars omitted …\]/);
		expect(prepared.length).toBeLessThanOrEqual(MAX_TINY_MESSAGE_CHARS);
	});

	it("bounds cleanup cost on huge pastes full of unclosed tags", () => {
		// Each unclosed `<void>` made the paired-tag regex scan to end of input,
		// so an 800 KB paste took ~10s before raw input was windowed.
		const unit = "const p: Promise<void> = run(); ";
		const message = `HEAD ${unit.repeat(Math.ceil((800 * 1024) / unit.length))} TAIL`;
		const started = performance.now();
		const prepared = preprocessTinyMessage(message);
		expect(performance.now() - started).toBeLessThan(1000);
		expect(prepared.startsWith("HEAD ")).toBe(true);
		expect(prepared.endsWith(" TAIL")).toBe(true);
		expect(prepared.length).toBeLessThanOrEqual(MAX_TINY_MESSAGE_CHARS);
	});

	it("keeps prose between two large fenced blocks", () => {
		const message = `\`\`\`\n${"SOURCE_NOISE ".repeat(2000)}\n\`\`\`\nPlease fix login redirect\n\`\`\`\n${"TRACE_NOISE ".repeat(2000)}\n\`\`\``;
		const prepared = preprocessTinyMessage(message);
		expect(prepared).toContain("Please fix login redirect");
		expect(prepared).not.toContain("SOURCE_NOISE");
		expect(prepared).not.toContain("TRACE_NOISE");
	});
});

describe("formatTitleUserMessage", () => {
	it("wraps stripped content in user tags", () => {
		const formatted = formatTitleUserMessage("plan a thing\n```\nnoise\n```");
		expect(formatted.startsWith("<user>\n")).toBe(true);
		expect(formatted.endsWith("\n</user>")).toBe(true);
		expect(formatted).toContain("plan a thing");
		expect(formatted).not.toContain("noise");
	});

	it("preserves ordinary formatted output when no language is selected", () => {
		expect(formatTitleUserMessage("fix parser")).toBe("<user>\nfix parser\n</user>");
	});

	it("appends exactly one language instruction to ordinary messages", () => {
		expect(formatTitleUserMessage("fix parser", "Japanese")).toBe(
			"<user>\nfix parser\n</user>\n\nWrite the title in Japanese.",
		);
	});

	it("passes preformatted chat context through unchanged", () => {
		const context = "<chat>\n<user>\nfix parser\n</user>\n</chat>";
		expect(formatTitleUserMessage(context)).toBe(context);
	});

	it("appends one unescaped, untruncated language instruction to preformatted context", () => {
		const context = "<chat>\n<user>\nfix {{ language }} parser\n</user>\n</chat>";
		const language = "Japanese ".repeat(300);
		expect(formatTitleUserMessage(context, language)).toBe(`${context}\n\nWrite the title in ${language}.`);
	});
});

describe("formatTitleConversationContext", () => {
	it("uses compact chat and think tags after cleaning each turn", () => {
		const formatted = formatTitleConversationContext([
			{ role: "user", text: "fix this <tool>noisy output</tool>" },
			{ role: "assistant", text: "Checking", thinking: "inspect the logs" },
		]);
		expect(formatted).toBe(
			"<chat>\n<user>\nfix this\n</user>\n\n<assistant>\nChecking\n\n<think>\ninspect the logs\n</think>\n</assistant>\n</chat>",
		);
	});
});

describe("normalizeGeneratedTitle", () => {
	it.each([
		['"Investigate the resolver."', "Investigate the resolver"],
		["Docker client/dAemon for TinyVMM", "Docker client/dAemon for TinyVMM"],
		["<title>Fix login</title>", "Fix login"],
		["Fix login</title>", "Fix login"],
		["Explain Python None keyword", "Explain Python None keyword"],
	])("normalizes %s", (output, expected) => {
		expect(normalizeGeneratedTitle(output)).toBe(expected);
	});

	it.each([
		'"None."',
		"<title/>",
		"<title>",
		"<title></title>",
		"<title>none</title>",
		"   ",
		null,
		"..",
		"---",
		"<|open|>response",
		"Fix login<|end|>",
	])("defers unusable title %s", output => expect(normalizeGeneratedTitle(output)).toBeNull());

	it("keeps a control token the user's own message is about", () => {
		const title = "Handle <|endoftext|> in tokenizer";
		expect(normalizeGeneratedTitle(title, "handle <|endoftext|> in the tokenizer")).toBe(title);
		expect(normalizeGeneratedTitle("<|open|>response", "fix the login flow")).toBeNull();
	});

	it("rejects overlong answers by character or word count (#7303)", () => {
		const answer =
			"I don't have context on a \"registration system\" — that's not something I recognize from this conversation, and I don't see any prior discussion or code about it here";
		expect(normalizeGeneratedTitle(answer, "how does the registration system work?")).toBeNull();
		expect(
			normalizeGeneratedTitle("one two three four five six seven eight nine ten eleven twelve thirteen"),
		).toBeNull();
	});
});

describe("normalizeGeneratedTitle source-aware casing", () => {
	it.each([
		["Docker client/dAemon for tinyvmm", "build a docker daemon for tinyvmm", "Docker client/daemon for tinyvmm"],
		["Set up postgresql and Cnpg", "Set up PostgreSQL and CNPG", "Set up PostgreSQL and CNPG"],
		["Cnpg consolidation", "Session about CNPG consolidation", "CNPG consolidation"], // #4220
		["Fix GitHub Api rate limit", "fix the GitHub API rate limit", "Fix GitHub API rate limit"],
		["Cnpg 集群修复", "修复 CNPG 集群故障", "CNPG 集群修复"],
	])("restores distinctive casing in %s using %s", (output, source, expected) => {
		expect(normalizeGeneratedTitle(output, source)).toBe(expected);
	});

	it.each([
		["Use the dAemon API", "the dAemon name is intentional"],
		["Fix GitHub OAuth flow", "fix the login redirect"],
		["Improve TinyVMM startup", "improve tinyvmm startup"],
		["Add retry to the for loop", "For reliability, add retries"],
		["fix the API timeout", "fix the api timeout"],
		["make it work", "just make it WORK already"],
		["Fix login crash", "FIX login crash"],
		["Fix the bug now", "FIX the BUG NOW"],
		["Unify Error handling", "unify ALL ERROR HANDLING everywhere"],
	])("keeps %s despite source casing in %s", (output, source) => {
		expect(normalizeGeneratedTitle(output, source)).toBe(output);
	});
});

describe("isAttachmentOnlyTitleInput", () => {
	it.each([
		["plz fix this [Image #1, 275x588]", true],
		["[Image #1, 757x786] [Image #2, 1568x1195]", true],
		["why do i get this? [Image #1, 610x200]", true],
		["[Video #1, 960x310]", true],
		["can u summarize my changes for v0.2.1 [Image #1, 946x701] user-facing", false],
		["fix this", false],
	])("classifies %s as attachment-only: %s", (input, expected) => {
		expect(isAttachmentOnlyTitleInput(input)).toBe(expected);
	});
});

describe("isLowSignalTitleInput", () => {
	it.each([
		["Hi!", true],
		["good morning", true],
		["thanks!", true],
		["ok cool", true],
		["ping", true],
		["   ", true],
		["👋👋", true],
		["?!", true],
		["42", true],
		["deploy", false],
		["hi, can you fix the login flow", false],
		["<chat>\n<user>\nfix parser\n</user>\n</chat>", false],
		["<chat>\n<user>\nhi\n</user>\n</chat>", true],
	])("classifies %j as low-signal: %s", (input, expected) => {
		expect(isLowSignalTitleInput(input)).toBe(expected);
	});
});

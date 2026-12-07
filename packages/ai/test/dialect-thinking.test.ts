import { expect, it } from "bun:test";
import { createInbandScanner, type Dialect, getDialectDefinition, type InbandScanEvent } from "@oh-my-pi/pi-ai/dialect";

function scan(dialect: Dialect, input: string, { fragmented = false, parseThinking = true } = {}) {
	const scanner = createInbandScanner(dialect, { parseThinking });
	const events: InbandScanEvent[] = [];
	if (fragmented) {
		for (const char of input) events.push(...scanner.feed(char));
	} else events.push(...scanner.feed(input));
	events.push(...scanner.flush());
	return {
		thinking: events
			.filter(e => e.type === "thinkingDelta")
			.map(e => e.delta)
			.join(""),
		visible: events
			.filter(e => e.type === "text")
			.map(e => e.text)
			.join(""),
		calls: events.filter(e => e.type === "toolEnd").map(e => ({ name: e.name, arguments: e.arguments })),
		starts: events.filter(e => e.type === "thinkingStart").length,
		ends: events.filter(e => e.type === "thinkingEnd").length,
	};
}

const dialectCases = [
	["gemma", "<|channel>thought\nreasoning<channel|>", "<|tool_call>call:foo{x:1}<tool_call|>"],
	["gemini", "```thinking\nreasoning\n```", "\n```tool_code\nprint(default_api.foo(x=1))\n```\n"],
	[
		"kimi",
		"<think>\nreasoning\n</think>",
		'<|tool_calls_section_begin|><|tool_call_begin|>functions.foo:0<|tool_call_argument_begin|>{"x":1}<|tool_call_end|><|tool_calls_section_end|>',
	],
] as const;

it.each(dialectCases)(
	"%s uses separate reasoning, tool-call, and visible channels across stream splits",
	(dialect, thought, tools) => {
		const input = `${thought}${tools}answer`;
		const full = scan(dialect, input);
		expect(full.thinking.trim()).toBe("reasoning");
		expect(full.visible.trim()).toBe("answer");
		expect(full.calls).toEqual([{ name: "foo", arguments: { x: 1 } }]);
		expect(scan(dialect, input, { fragmented: true })).toEqual(full);
	},
);

it.each(dialectCases)(
	"%s renders the exact wire markers and preserves them when parsing is disabled",
	(dialect, thought) => {
		expect(getDialectDefinition(dialect).renderThinking("reasoning")).toBe(thought);
		const raw = `${thought}\nanswer`;
		const result = scan(dialect, raw, { parseThinking: false });
		expect(result.starts).toBe(0);
		expect(result.visible).toBe(raw);
	},
);

for (const fragmented of [false, true]) {
	const mode = fragmented ? "one character at a time" : "a whole chunk";
	it(`keeps nested Markdown fences inside Gemini thinking in ${mode}`, () => {
		const thinking = "Plan:\n```rs\nfn main() {}\n```\nThen decide.\n";
		expect(scan("gemini", `\`\`\`thinking\n${thinking}\`\`\`Visible after`, { fragmented })).toEqual({
			thinking,
			visible: "Visible after",
			calls: [],
			starts: 1,
			ends: 1,
		});
	});

	it.each(["Visible after", " after", "Done"])(
		`treats an inline close followed by %j as visible Gemini text in ${mode}`,
		visible => {
			expect(scan("gemini", `\`\`\`thinking\nplan\n\`\`\`${visible}`, { fragmented })).toMatchObject({
				thinking: "plan\n",
				visible,
				starts: 1,
				ends: 1,
			});
		},
	);
}

const dialects: Dialect[] = [
	"anthropic",
	"deepseek",
	"gemini",
	"gemma",
	"glm",
	"harmony",
	"hermes",
	"kimi",
	"qwen3",
	"xml",
];
it.each(dialects)("%s routes its rendered reasoning into thinking, not visible text", dialect => {
	const reasoning = "private chain of thought";
	const rendered = getDialectDefinition(dialect).renderThinking(reasoning);
	const result = scan(dialect, rendered);
	expect(result.thinking).toContain(reasoning);
	expect(result.visible).not.toContain(reasoning);
});

it.each([
	["deepseek", "<think>"],
	["gemini", "```thinking\n"],
	["gemma", "<|channel>thought\n"],
	["glm", "<think>"],
	["kimi", "<think>"],
	["qwen3", "<think>"],
] as const)("%s closes unterminated thinking on flush", (dialect, open) => {
	expect(scan(dialect, `${open}partial`)).toMatchObject({ thinking: "partial", starts: 1, ends: 1 });
});

it("anthropic clears buffered tail of a truncated invoke on flush", () => {
	const scanner = getDialectDefinition("anthropic").createScanner({ parseThinking: true });
	scanner.feed('<invoke name="read"><param');
	expect(scanner.flush()).toEqual([]);
	expect(scanner.flush()).toEqual([]);
});

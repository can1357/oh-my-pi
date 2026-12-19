/**
 * Contracts: history:// transcript serializer (rework-contracts.md §5).
 *
 * - `## user` / `## assistant` headers carry full text.
 * - Thinking blocks are elided entirely.
 * - Each toolCall collapses with its toolResult into ONE `→ name(…) ⇒ …`
 *   line (ok and error variants); result bodies are never dumped.
 * - Custom messages render as one-liners (`[irc] from → me: …`).
 * - No system prompt / tool catalog sections.
 */
import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import { renderAdvisorDeltaChunks } from "@oh-my-pi/pi-coding-agent/advisor/delta-split";
import { formatSessionHistoryMarkdown } from "@oh-my-pi/pi-coding-agent/session/session-history-format";
import { textContent } from "@oh-my-pi/pi-coding-agent/session/transcript/transcript-entry";
import { applyTodoMutation } from "@oh-my-pi/pi-coding-agent/tools/todo-command";
import { INTENT_FIELD } from "@oh-my-pi/pi-wire";

/** An assistant tool call and its paired result; `result` overrides result fields (isError, details). */
function toolPair(name: string, args: Record<string, unknown>, text: string, result: object = {}): unknown[] {
	return [
		{ role: "assistant", content: [{ type: "toolCall", id: "c1", name, arguments: args }], timestamp: 1 },
		{
			role: "toolResult",
			toolCallId: "c1",
			toolName: name,
			content: [{ type: "text", text }],
			isError: false,
			timestamp: 2,
			...result,
		},
	];
}

function bashExecution(command: string): Record<string, unknown> {
	return { role: "bashExecution", command, output: "", exitCode: 0, cancelled: false, truncated: false, timestamp: 2 };
}

const numberedLines = (prefix: string, count: number) =>
	Array.from({ length: count }, (_, i) => `${prefix}${String(i + 1).padStart(4, "0")}`);

const messages = [
	{ role: "user", content: "Please read the config.", timestamp: 1 },
	{
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "SECRET-THOUGHT about the approach" },
			{ type: "text", text: "Reading it now." },
			{ type: "toolCall", id: "tc-1", name: "read", arguments: { path: "src/config.ts" } },
			{ type: "toolCall", id: "tc-2", name: "bash", arguments: { command: "bun test" } },
		],
		stopReason: "toolUse",
		timestamp: 2,
	},
	{
		role: "toolResult",
		toolCallId: "tc-1",
		toolName: "read",
		content: [{ type: "text", text: "const a = 1;\nb\nc" }],
	},
	{
		role: "toolResult",
		toolCallId: "tc-2",
		toolName: "bash",
		content: [{ type: "text", text: "FAIL: 1 test failed" }],
		isError: true,
	},
	{
		role: "custom",
		customType: "irc:incoming",
		content: "full rendered irc prompt that must not appear",
		details: { from: "Main", message: "status update please" },
		timestamp: 5,
	},
];

describe("formatSessionHistoryMarkdown", () => {
	it("shows structured display-only compaction markers to readers without changing advisor input", () => {
		const history = [
			{ role: "compactionSummary", summary: "resume point", method: "remote", tokensBefore: 720, timestamp: 1 },
			{
				role: "custom",
				customType: "idle-compaction-marker",
				content: "\uF017 stale label",
				display: true,
				excludeFromContext: true,
				details: { method: "spotlight", trigger: "cold-resume", tokensBefore: 720, tokensAfter: 320 },
				timestamp: 2,
			},
		];
		const display = formatSessionHistoryMarkdown(history, { audience: "human" });
		expect(display).toContain("[☁️ Server compacted] resume point");
		expect(display).toContain("🔦 Spotlit ❄️ · 720 → 320 tokens");
		expect(display).not.toContain("stale label");
		expect(formatSessionHistoryMarkdown(history).trim()).toBe("[compaction] resume point");
	});

	it("renders role headers, collapses tool pairs to one line, and elides thinking", () => {
		const output = formatSessionHistoryMarkdown(messages);

		expect(output).toContain("## user\n\nPlease read the config.");
		expect(output).toContain("## assistant\n\nReading it now.");
		expect(output).not.toContain("SECRET-THOUGHT");
		// Tool call + result collapse to one line each; bodies are not dumped.
		expect(output).toContain("→ read(src/config.ts) ⇒ ok · 3 lines");
		expect(output).not.toContain("const a = 1;");
		expect(output).toContain("→ bash(bun test) ⇒ error · 1 line — FAIL: 1 test failed");
		// Consumed toolResults do not render a second orphan line.
		expect(output.split("\n").filter(line => line.startsWith("→ "))).toHaveLength(2);
		expect(output).toContain("[irc] Main → me: status update please");
		expect(output).not.toContain("full rendered irc prompt");
		expect(output).not.toContain("System Prompt");
		expect(output).not.toContain("Available Tools");
	});

	it("prefixes an H1 title and renders watched roles as bold labels instead of headers", () => {
		expect(formatSessionHistoryMarkdown(messages, { title: "Spawnling (idle)" })).toStartWith("# Spawnling (idle)\n");
		const watched = formatSessionHistoryMarkdown(messages, { watchedRoles: true });
		expect(watched).toContain("**user**:");
		expect(watched).toContain("**agent**:");
		expect(watched).not.toContain("## user");
		expect(watched).not.toContain("## assistant");
	});

	it("renders an orphan toolResult (truncated history) as its own line", () => {
		const orphan = toolPair("grep", {}, "one match").slice(1);
		expect(formatSessionHistoryMarkdown(orphan)).toContain("→ grep() ⇒ ok · 1 line");
	});

	// Severity precedes note on purpose: the note is picked, not insertion order.
	it.each([
		["glob", { path: "src/**/*.ts" }, "→ glob(src/**/*.ts) ⇒ ok · 1 line"],
		["grep", { pattern: "KEYS", path: "src/s" }, "→ grep(KEYS @ src/s) ⇒ error · 1 line — out"],
		["ast_grep", { pat: "f($$$)", path: "src/**" }, "→ ast_grep(f($$$)) ⇒ ok · 1 line"],
		["ast_edit", { ops: [{ pat: "old($$$A)", out: "new($$$A)" }], paths: ["src/**"] }, "old($$$A)"],
		["advise", { severity: "concern", note: "Avoid it." }, "→ advise(concern: Avoid it.) ⇒ ok · 1 line"],
	])("summarizes a %s call by its primary argument", (name, args, expected) => {
		// grep fails to cover the error variant.
		expect(formatSessionHistoryMarkdown(toolPair(name, args, "out", { isError: name === "grep" }))).toContain(
			expected,
		);
	});

	it("renders a flattened, truncated tool intent comment before the call line only when includeToolIntent", () => {
		const intent = "reading config file with a very very long and descriptive intent that will exceed\nthe limit";
		const pair = toolPair("read", { path: "src/config.ts", [INTENT_FIELD]: intent }, "ok");

		expect(formatSessionHistoryMarkdown(pair, { includeToolIntent: true })).toContain(
			"// reading config file with a very very long and descriptive intent that will exce…\n→ read(src/config.ts) ⇒ ok · 1 line",
		);
		const withoutIntent = formatSessionHistoryMarkdown(pair);
		expect(withoutIntent).not.toContain("// reading config file");
		expect(withoutIntent).toContain("→ read(src/config.ts) ⇒ ok · 1 line");
	});

	it("attributes user bang executions to the user, with a role label only in watched mode", () => {
		const python = { role: "pythonExecution", code: "print(1)", output: "1", exitCode: 0, timestamp: 3 };
		const delta = [
			{ role: "assistant", content: [{ type: "text", text: "I'd run `rm -rf .wt/foo` but will stop here." }] },
			bashExecution("rm -rf .wt/foo"),
			python,
		];
		const bashLine = "→ user-bash! rm -rf .wt/foo ⇒ ok · 0 lines";
		const output = formatSessionHistoryMarkdown(delta, { watchedRoles: true });

		// Under a `**user**:` label after the agent block, so the advisor cannot read it as an agent action.
		const agentIdx = output.indexOf("**agent**:");
		const userIdx = output.indexOf("**user**:");
		expect(agentIdx).toBeGreaterThanOrEqual(0);
		expect(userIdx).toBeGreaterThan(agentIdx);
		expect(output.indexOf(bashLine)).toBeGreaterThan(userIdx);
		expect(output).toContain("→ user-python! print(1) ⇒ ok · 1 line");

		const plain = formatSessionHistoryMarkdown(delta);
		expect(plain).toContain(`## assistant\n\nI'd run`);
		expect(plain).toContain(bashLine);
		expect(plain).not.toContain("**user**:");
	});

	it("middle-truncates an oversized expanded diff but leaves small and mid-size ones byte-identical", () => {
		const renderDiff = (diff: string): string =>
			formatSessionHistoryMarkdown(toolPair("edit", { path: "big.ts" }, "ok", { details: { diff } }), {
				expandEditDiffs: true,
				watchedRoles: true,
			});
		const diffOf = (rows: string[]) => ["--- a/big.ts", "+++ b/big.ts", "@@ -1 +1 @@", ...rows].join("\n");

		const big = renderDiff(diffOf(numberedLines("+row-", 400)));
		expect(big).toContain("```diff");
		expect(big).toContain("+row-0001");
		expect(big).toContain("+row-0400");
		expect(big).not.toContain("+row-0200");
		expect(big).toMatch(/\[…\d+ln elided…\]/);
		// Small, and past the 80-line tool-output cap but inside the diff's own 300-line cap.
		for (const diff of [diffOf(["-const x = 1;", "+const x = 2;"]), diffOf(numberedLines("+row-", 200))]) {
			expect(renderDiff(diff)).toContain(`\`\`\`diff\n${diff}\n\`\`\``);
		}
	});

	it("transforms one-line tool previews before truncating them", () => {
		const secret = `SECRET_${"x".repeat(80)}`;
		const args = { command: `${"p".repeat(100)}${secret}`, [INTENT_FIELD]: `${"i".repeat(65)}${secret}` };
		const output = formatSessionHistoryMarkdown(toolPair("bash", args, "ok"), {
			includeToolIntent: true,
			transformExpandedToolIO: text => text.replace(secret, "[redacted]"),
		});
		expect(output).toContain("[redacted]");
		expect(output).not.toContain(secret.slice(0, 16));
	});

	it("redacts secrets that cross the preview cut at a space or past 8 KiB", () => {
		// Reviewer repro: a two-word secret straddling the 120-char cut, plus a
		// single token longer than any fixed scan window.
		const spaced = "SECRETONE SECRETTWO";
		const long = `LONGSECRET_${"z".repeat(9 * 1024)}`;
		const spacedCommand = `${"p".repeat(105)}${spaced} suffix`;
		const call = (id: string, command: string) => ({ type: "toolCall", id, name: "bash", arguments: { command } });
		const output = formatSessionHistoryMarkdown(
			[
				bashExecution(spacedCommand),
				{ role: "assistant", content: [call("c1", spacedCommand), call("c2", `${"q".repeat(100)}${long}`)] },
			],
			{ transformExpandedToolIO: text => text.replaceAll(spaced, "[redacted]").replaceAll(long, "[redacted]") },
		);

		expect(output).not.toContain("SECRETONE");
		expect(output).not.toContain("LONGSECRET");
		expect(output.match(/\[redacted\]/g)).toHaveLength(3);
	});

	// Current sessions record the submitted draft as `prompt`; older ones carry only `args`.
	const args = "Now explain closures in your own words, focusing on the counter example";
	it.each([
		["submitted draft", { prompt: `/skill:in-your-own-words ${args}` }],
		["legacy args", {}],
	])("preserves a skill-prompt's user text past the 120-char body cap (%s)", (_label, extra) => {
		const body = "Instruction line filling the skill body. ".repeat(20);
		const skillPrompt = {
			role: "custom",
			customType: "skill-prompt",
			content: `[IMPORTANT: User invoked the "in-your-own-words" skill.]\n\n${body}\n\n---\n\nUser: ${args}`,
			display: true,
			attribution: "user",
			details: { name: "in-your-own-words", path: "/skills/in-your-own-words/SKILL.md", args, ...extra },
			timestamp: 1,
		};
		const output = formatSessionHistoryMarkdown([skillPrompt], { watchedRoles: true });
		expect(output).toContain("[skill:in-your-own-words]");
		expect(output).toContain("counter example");
	});
});

describe("shortening label (#12777)", () => {
	const SHORTENED_HERE = "shortened here";
	const ELIDED_HERE = `${SHORTENED_HERE}; the omitted lines were part of the result the agent received`;
	const TOOL_ITSELF = "the tool itself truncated its output";
	const complete = numberedLines("line ", 150).join("\n");
	const small = numberedLines("line ", 20).join("\n");
	const readTranscript = (text: string, details?: unknown) =>
		toolPair("read", { path: "report:raw:1-150" }, text, { details });
	const truncated = { meta: { truncation: { truncatedBy: "middle" } } };
	// Tool-side metadata (summary or meta.limits) is never read, so it makes no completeness claim.
	const limits = { meta: { limits: { matchLimit: { reached: 150, suggestion: 300 } } } };

	it.each([
		["this view's cut", complete, undefined, `Tool result (${ELIDED_HERE}):\n`],
		["this view's cut despite tool-side metadata", complete, limits, `Tool result (${ELIDED_HERE}):\n`],
		["the tool's own truncation on a small result", small, truncated, `Tool result (${TOOL_ITSELF}):\n`],
		["both cuts", complete, truncated, `Tool result (${SHORTENED_HERE}; ${TOOL_ITSELF}):\n`],
		["nothing on an unshortened result", "const a = 1;", undefined, "Tool result:\n"],
	])("labels %s", (_label, text, details, label) => {
		const output = formatSessionHistoryMarkdown(readTranscript(text, details), { expandToolIO: true });
		expect(output).toContain(label);
	});

	it("labels this view's cut on the chunked path the advisor receives", () => {
		const chunks = renderAdvisorDeltaChunks(readTranscript(complete) as AgentMessage[], {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
		});
		const text = (chunks ?? []).map(chunk => (chunk as { content: { text: string }[] }).content[0].text).join("\n");
		expect(text).toContain(`Tool result (${ELIDED_HERE}):\n`);
		expect(text).toMatch(/\[…\d+ln elided…\]/);
	});

	it("keeps hidden todo user-edit snapshots in advisor and history transcripts", () => {
		const appended: AgentMessage[] = [];
		const phases = [
			{
				id: "phase-1",
				name: "Work",
				tasks: [
					{ id: "task-1", content: "First long checklist item to mark complete", status: "in_progress" as const },
					{
						id: "task-2",
						content: "Second checklist item that remains pending after the edit",
						status: "pending" as const,
					},
				],
			},
		];
		const outcome = applyTodoMutation(
			{
				commitTodoPhases: () => {},
				appendMessage: message => appended.push(message),
			},
			phases,
			"done",
			"First long checklist item to mark complete",
		);
		expect(outcome.ok).toBe(true);
		expect(appended).toHaveLength(2);
		expect(appended[1]).toMatchObject({ role: "custom", display: false });

		const chunks = renderAdvisorDeltaChunks(appended, {
			wip: false,
			includeThinking: false,
			advisorRegexSecretValues: new Set(),
		});
		const advisorText = (chunks ?? [])
			.filter(chunk => chunk.role === "user")
			.map(chunk => textContent(chunk.content, "\n"))
			.join("\n");
		expect(advisorText).toContain("Todo edit: /todo done First long checklist item to mark complete");
		expect(advisorText).toContain("Second checklist item that remains pending after the edit");
		expect(advisorText).toContain("**user**:");
	});
});

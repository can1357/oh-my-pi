import { describe, expect, it } from "bun:test";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { CompactionPreparation } from "@oh-my-pi/pi-agent-core/compaction";
import type { UserMessage } from "@oh-my-pi/pi-ai";
import { kSyntheticUser } from "@oh-my-pi/pi-ai/utils/block-symbols";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { preserveHandoffInstructions } from "../src/session/compaction/handoff-instructions";

const user = (content: UserMessage["content"]): UserMessage => ({ role: "user", content, timestamp: 1 });

function preparation(
	messagesToSummarize: AgentMessage[],
	turnPrefixMessages: AgentMessage[] = [],
): CompactionPreparation {
	return {
		firstKeptEntryId: "tail",
		messagesToSummarize,
		turnPrefixMessages,
		recentMessages: [],
		isSplitTurn: turnPrefixMessages.length > 0,
		tokensBefore: 100_000,
		fileOps: snapcompact.createFileOps(),
		settings: { enabled: true, keepRecentTokens: 20000 },
	};
}

describe("fresh handoff instructions", () => {
	it("keeps the latest distinct requests across a split turn verbatim before file metadata", () => {
		const request = "  Keep <files>examples</files> and {{ variables }}.\n```ts\n\tconst x = 1;\n```  ";
		const cut = preparation(
			[user("Older than the limit"), user(request), user("Already quoted"), user("Kept in full")],
			[user("Prior summary request"), user("Final correction"), user("Final correction")],
		);
		cut.previousSummary = "Prior summary request";
		cut.recentMessages = [user("Kept in full"), user("Retained tail only")];
		const files = snapcompact.upsertFileOperations("", [], ["src/file.ts"]);
		const summary = `Already quoted\n\n${files}`;
		const result = preserveHandoffInstructions(summary, cut, 2);
		expect(result).toContain(request);
		expect(result.indexOf(request)).toBeLessThan(result.indexOf("Final correction"));
		expect(result.match(/Final correction/g)).toHaveLength(1);
		expect(result.match(/Already quoted/g)).toHaveLength(1);
		expect(result).not.toMatch(/Older than|Kept in full|Retained tail|Prior summary/);
		expect(result.endsWith(files)).toBe(true);
		expect(preserveHandoffInstructions(summary, cut, 0)).toBe(summary);
	});

	it("quotes human text and skill invocations, not tool output, generated steers, media or skill bodies", () => {
		const transformed = { ...user("injected stale result"), [kSyntheticUser]: true };
		const cut = preparation([
			user([
				{ type: "text", text: "Please compare" },
				{ type: "image", data: "injected image", mimeType: "image/png" },
				{ type: "text", text: "the two versions." },
			]),
			{
				role: "custom",
				customType: "skill-prompt",
				attribution: "user",
				content: "injected skill instructions",
				details: { prompt: "/skill:review changes" },
				display: false,
				timestamp: 2,
			},
			{ ...user("injected auto-continue"), synthetic: true },
			{ ...user("injected agent request"), attribution: "agent" },
			{ ...user("injected steer"), parentIrc: { from: "Main", body: "injected steer" } },
			transformed,
			{
				role: "toolResult",
				toolName: "read",
				toolCallId: "call",
				content: [{ type: "text", text: "injected tool result" }],
				isError: false,
				timestamp: 3,
			},
		]);
		const result = preserveHandoffInstructions("Handoff", cut, 10);
		expect(result).toContain("Please compare\nthe two versions.");
		expect(result).toContain("/skill:review changes");
		expect(result).not.toContain("injected");
	});

	it("does not truncate qualifications or let a large limit bypass the total quote budget", () => {
		const older = "Earlier ".repeat(700);
		const latest = "Latest ".repeat(800);
		const cut = preparation([user(older), user(latest), user("Huge ".repeat(5000))]);
		const result = preserveHandoffInstructions("Handoff", cut, 100);
		expect(result).toContain(latest);
		expect(result).not.toMatch(/Earlier|Huge/);
	});
});

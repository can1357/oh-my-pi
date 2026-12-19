import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-ai";
import { streamAnthropic } from "@oh-my-pi/pi-ai/providers/anthropic";
import type { ContentBlockParam, MessageCreateParams } from "@oh-my-pi/pi-ai/providers/anthropic-wire";
import { requestBodyText } from "@oh-my-pi/pi-ai/utils/request-body";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	assistant,
	latestArchive,
	pinnedModel,
	storedContextTokens,
	useSnapcompactSessions,
} from "./helpers/t-agent-session-6";

const OPUS = pinnedModel("anthropic", "claude-opus-5-5", 1_000_000) as Model<"anthropic-messages">;
const THRESHOLD = 100_000;
const SETTINGS = {
	"compaction.methodOrder": ["snapcompact", "soft"],
	"compaction.autoContinue": false,
	"compaction.keepRecentTokens": 4000,
	"compaction.thresholdTokens": THRESHOLD,
};
const FILLER = "The quick brown fox jumps over the lazy dog while counting sheep in a meadow. ".repeat(32);

const harness = useSnapcompactSessions();

/** Append `turns` user/assistant exchanges, numbered from `from`, each carrying distinct text. */
function appendTurns(sessionManager: SessionManager, from: number, turns: number): void {
	for (let i = from; i < from + turns; i++) {
		const timestamp = Date.now() - (from + turns - i) * 1000;
		sessionManager.appendMessage({
			role: "user",
			content: [{ type: "text", text: `turn ${i}: ${FILLER}` }],
			timestamp,
		});
		sessionManager.appendMessage({
			...assistant(OPUS, `reply ${i}: ${FILLER}`, 1000, 1000),
			timestamp: timestamp + 100,
		});
	}
}

/** The Anthropic request body built for `session`'s current context. */
async function payload(session: AgentSession): Promise<MessageCreateParams> {
	let body: MessageCreateParams | undefined;
	const fetchMock = (async (_input: string | URL | Request, init?: RequestInit) => {
		body = JSON.parse(requestBodyText(init) ?? "{}") as MessageCreateParams;
		return Response.json(
			{ type: "error", error: { type: "invalid_request_error", message: "captured" } },
			{ status: 400 },
		);
	}) as typeof fetch;
	await streamAnthropic(
		OPUS,
		{ systemPrompt: ["Test"], messages: convertToLlm(session.messages, OPUS) },
		{ apiKey: "sk-ant-api-test", cacheRetention: "long", fetch: fetchMock },
	)
		.result()
		.catch(() => undefined);
	if (!body) throw new Error("wire body was not captured");
	return body;
}

/** The compaction summary's wire blocks and the index of the block carrying the stable-prefix breakpoint. */
function archiveBlocks(body: MessageCreateParams): { blocks: ContentBlockParam[]; anchor: number } {
	const first = body.messages[0];
	if (!first || first.role !== "user" || !Array.isArray(first.content)) throw new Error("Expected the summary first");
	const blocks = first.content as ContentBlockParam[];
	const anchor = blocks.findIndex(block => block.type === "image" && block.cache_control != null);
	return { blocks, anchor };
}

function breakpoints(body: MessageCreateParams): number {
	const blocks = [
		...(Array.isArray(body.system) ? body.system : []),
		...(body.tools ?? []),
		...body.messages.flatMap(message => (Array.isArray(message.content) ? message.content : [])),
	];
	return blocks.filter(block => "cache_control" in block && block.cache_control != null).length;
}

describe("snapcompact archive prefix stays cacheable across compactions", () => {
	it("keeps the archive's stable prefix byte-identical, anchored by a breakpoint, and rebuilds it on resume", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "snapcompact-prefix-"));
		try {
			const sessionManager = SessionManager.create(dir, dir);
			appendTurns(sessionManager, 0, 400);
			const session = harness.create(OPUS, SETTINGS, { sessionManager });

			await session.compact(undefined, { mode: "snapcompact" });
			const firstArchive = latestArchive(session);
			expect(firstArchive?.stableFrames).toBeGreaterThan(0);
			const first = archiveBlocks(await payload(session));
			expect(first.anchor).toBeGreaterThan(0);
			// The per-compaction summary follows the stable prefix.
			const summaryIndex = first.blocks.findIndex(
				block => block.type === "text" && block.text.includes("Resume prior conversation"),
			);
			expect(summaryIndex).toBe(first.anchor + 1);

			appendTurns(sessionManager, 400, 200);
			session.agent.replaceMessages(session.buildDisplaySessionContext().messages);
			await session.compact(undefined, { mode: "snapcompact" });
			const secondBody = await payload(session);
			const second = archiveBlocks(secondBody);

			// (a) Byte-identical from the start of the request through the first archive's stable prefix,
			// with a breakpoint on that boundary in both requests.
			expect(second.anchor).toBeGreaterThanOrEqual(first.anchor);
			expect(JSON.stringify(second.blocks.slice(0, first.anchor + 1).map(stripCache))).toBe(
				JSON.stringify(first.blocks.slice(0, first.anchor + 1).map(stripCache)),
			);
			expect(second.blocks[second.anchor]).toHaveProperty("cache_control");
			expect(breakpoints(secondBody)).toBeLessThanOrEqual(4);

			// (b) The full re-render still lands within the 0.6 target.
			expect(storedContextTokens(session)).toBeLessThanOrEqual(0.6 * THRESHOLD);

			// (c) Resuming from the session file rebuilds the same bytes.
			await sessionManager.flush();
			const file = sessionManager.getSessionFile();
			if (!file) throw new Error("Expected a session file");
			const resumed = harness.create(OPUS, SETTINGS, { sessionManager: await SessionManager.open(file, dir) });
			resumed.agent.replaceMessages(resumed.buildDisplaySessionContext().messages);
			expect(JSON.stringify((await payload(resumed)).messages[0])).toBe(JSON.stringify(secondBody.messages[0]));
		} finally {
			fs.rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** A wire block without its breakpoint (the newest-message breakpoint moves between requests). */
function stripCache(block: ContentBlockParam): ContentBlockParam {
	if (!("cache_control" in block)) return block;
	const { cache_control: _, ...rest } = block;
	return rest as ContentBlockParam;
}

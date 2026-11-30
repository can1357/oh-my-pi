/**
 * Contract: an advisor re-sends its own investigation output on every later
 * request. Before each review, maintenance evicts oversized `read`/`grep`/
 * `glob` results from reviews older than the latest one, while the deltas it
 * reviewed stay verbatim. `advisor.evictStaleResults: false` turns it off.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import type { Message } from "@oh-my-pi/pi-ai";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import type { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage, fixedAdvisorTools } from "./helpers/agent-session-setup";
import { createAdvisedSession } from "./helpers/tcodingagen42";

const FILE_CONTENTS = "export const retryBudget = 3; // advisor investigation payload\n".repeat(32);

describe("advisor stale tool-result eviction", () => {
	let tempDir: TempDir;
	let authStorage: AuthStorage;
	let session: AgentSession | undefined;

	beforeAll(() => {
		tempDir = TempDir.createSync("@pi-advisor-tool-result-eviction-");
		authStorage = createInMemoryAuthStorage();
		authStorage.keys.setRuntime("anthropic", "test-key");
	});

	afterEach(async () => {
		await session?.dispose();
		session = undefined;
	});

	afterAll(async () => {
		authStorage.close();
		await tempDir.remove();
	});

	const toolResultTexts = (messages: readonly Message[]): string[] =>
		messages.flatMap(message =>
			message.role === "toolResult"
				? message.content.flatMap(block => (block.type === "text" ? [block.text] : []))
				: [],
		);

	/** Three primary updates, each reviewed; the first review reads the file. */
	async function runThreeReviews(evictStaleResults: boolean) {
		const advisorMock = createMockModel({
			provider: "anthropic",
			responses: [
				{ content: [{ type: "toolCall", name: "read", arguments: { path: "src/retry.ts" } }] },
				{ content: ["Reviewed the retry path."] },
				{ content: ["Nothing new."] },
				{ content: ["Still nothing."] },
			],
		});
		const live = createAdvisedSession({
			authStorage,
			dir: tempDir,
			primary: createMockModel({
				provider: "anthropic",
				responses: Array.from({ length: 3 }, () => ({ content: ["primary complete"] })),
			}),
			settings: {
				"advisor.syncBacklog": "1",
				"advisor.evictStaleResults": evictStaleResults,
				"retry.enabled": false,
			},
			advisorTools: fixedAdvisorTools({
				name: "read",
				label: "Read",
				description: "Mock read tool",
				parameters: type({ "path?": "string" }),
				execute: async () => ({ content: [{ type: "text", text: FILE_CONTENTS }], details: {} }),
			}),
			advisorStreamFn: advisorMock.stream,
		});
		session = live;

		for (const update of ["first update: change the retry budget", "second update", "third update"]) {
			await live.prompt(update);
			expect(await live.waitForAdvisorCatchup(2_000)).toBe(true);
		}
		expect(advisorMock.calls).toHaveLength(4);
		expect(live.getAdvisorAgent()?.state.error).toBeUndefined();
		return advisorMock.calls.map(call => call.context.messages);
	}

	it("keeps the latest review's file contents and stubs them one review later", async () => {
		const [, , second, third] = await runThreeReviews(true);

		// Review 2 follows the review that read the file, so it keeps the contents.
		expect(toolResultTexts(second!)).toContain(FILE_CONTENTS);
		// Review 3 no longer pays for review 1's read; the work under review is untouched.
		const results = toolResultTexts(third!);
		expect(results.some(text => text.startsWith("[Stale result elided - "))).toBe(true);
		expect(results).not.toContain(FILE_CONTENTS);
		expect(JSON.stringify(third)).toContain("first update: change the retry budget");
	});

	it("leaves every result in place when advisor.evictStaleResults is off", async () => {
		expect(toolResultTexts((await runThreeReviews(false))[3]!)).toContain(FILE_CONTENTS);
	});
});

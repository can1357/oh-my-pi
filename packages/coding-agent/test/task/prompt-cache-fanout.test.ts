import { describe, expect, it } from "bun:test";
import type { AssistantMessage, CacheRetention, Context, Model } from "@oh-my-pi/pi-ai";
import { AssistantMessageEventStream } from "@oh-my-pi/pi-ai/utils/event-stream";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import {
	PromptCacheFanout,
	type PromptCacheFanoutMember,
	type PromptCacheHeadClaim,
	type PromptCacheHeadRequest,
	sendWithPromptCacheHead,
} from "@oh-my-pi/pi-coding-agent/task/prompt-cache-fanout";

const gpt = getBundledModel("openai", "gpt-5.6");
const claude = getBundledModel("anthropic", "claude-sonnet-4-5");
const context: Context = {
	systemPrompt: ["static prompt", "<project-context>\nrepo</project-context>", "per-spawn assignment"],
	messages: [{ role: "user", content: "go", timestamp: 0 }],
};

/** A reply the test drives: `output` pushes its first text, `finish` and `fail` end it. */
function reply(model: Model = gpt) {
	const partial: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "stop",
		timestamp: 0,
	};
	const stream = new AssistantMessageEventStream();
	stream.push({ type: "start", partial });
	return {
		stream,
		output: () => stream.push({ type: "text_start", contentIndex: 0, partial }),
		finish: () => stream.push({ type: "done", reason: "stop", message: partial }),
		fail: () => stream.push({ type: "error", reason: "error", error: { ...partial, stopReason: "error" } }),
	};
}

/** A member whose `claimed` settles with the kind of its first claim. */
function join(fanout: PromptCacheFanout): {
	member: PromptCacheFanoutMember;
	claimed: Promise<PromptCacheHeadClaim["kind"]>;
} {
	const member = fanout.join();
	const { promise: claimed, resolve } = Promise.withResolvers<PromptCacheHeadClaim["kind"]>();
	return {
		claimed,
		member: {
			claim: async key => {
				const claim = await member.claim(key);
				resolve(claim.kind);
				return claim;
			},
			leave: member.leave,
		},
	};
}

function request(model: Model = gpt, cacheRetention?: CacheRetention): PromptCacheHeadRequest {
	return { model, context, options: {}, cacheRetention };
}

describe("sendWithPromptCacheHead", () => {
	it("sends the first request at once and holds a sibling's until the leader's first output", async () => {
		const fanout = new PromptCacheFanout();
		const leader = reply();
		const sibling = join(fanout);
		const sent: string[] = [];
		const leaderStream = await sendWithPromptCacheHead(fanout.join(), request(), () => {
			sent.push("leader");
			return leader.stream;
		});
		const siblingSent = sendWithPromptCacheHead(sibling.member, request(), () => {
			sent.push("sibling");
			return reply().stream;
		});
		expect(await sibling.claimed).toBe("wait");
		expect(sent).toEqual(["leader"]);

		leader.output();
		await siblingSent;
		expect(sent).toEqual(["leader", "sibling"]);

		// The head is written: a later sibling no longer waits.
		await sendWithPromptCacheHead(fanout.join(), request(), () => {
			sent.push("late");
			return reply().stream;
		});
		expect(sent).toEqual(["leader", "sibling", "late"]);

		// The leader's own consumer still gets its whole reply.
		leader.finish();
		const events: string[] = [];
		for await (const event of leaderStream) events.push(event.type);
		expect(events).toEqual(["start", "text_start", "done"]);
		expect((await leaderStream.result()).stopReason).toBe("stop");
	});

	it.each([
		["caching is off", request(gpt, "none")],
		["the model shares no head", request(claude)],
	])("sends at once beside a sibling's unfinished first request when %s", async (_case, headRequest) => {
		const fanout = new PromptCacheFanout();
		await sendWithPromptCacheHead(fanout.join(), headRequest, () => reply().stream);
		let sent = false;

		await sendWithPromptCacheHead(fanout.join(), headRequest, () => {
			sent = true;
			return reply().stream;
		});

		expect(sent).toBe(true);
	});

	it("hands the lead to a waiting sibling when the leader fails before any output", async () => {
		const fanout = new PromptCacheFanout();
		const leader = reply();
		const second = reply();
		const secondMember = join(fanout);
		const thirdMember = join(fanout);
		const sent: string[] = [];
		await sendWithPromptCacheHead(fanout.join(), request(), () => {
			sent.push("leader");
			return leader.stream;
		});
		const secondSent = sendWithPromptCacheHead(secondMember.member, request(), () => {
			sent.push("second");
			return second.stream;
		});
		const thirdSent = sendWithPromptCacheHead(thirdMember.member, request(), () => {
			sent.push("third");
			return reply().stream;
		});
		expect(await Promise.all([secondMember.claimed, thirdMember.claimed])).toEqual(["wait", "wait"]);

		leader.fail();
		await secondSent;
		expect(sent).toEqual(["leader", "second"]);

		second.output();
		await thirdSent;
		expect(sent).toEqual(["leader", "second", "third"]);
	});

	it("releases a waiting sibling when the leading subagent ends before its first output", async () => {
		const fanout = new PromptCacheFanout();
		const leader = fanout.join();
		const sibling = join(fanout);
		await sendWithPromptCacheHead(leader, request(), () => reply().stream);
		let sent = false;
		const siblingSent = sendWithPromptCacheHead(sibling.member, request(), () => {
			sent = true;
			return reply().stream;
		});
		expect(await sibling.claimed).toBe("wait");
		expect(sent).toBe(false);

		leader.leave();
		await siblingSent;
		expect(sent).toBe(true);
	});
});

import { afterEach, expect, test } from "bun:test";
import { compact } from "@oh-my-pi/pi-agent-core/compaction";
import { createAssistantMessageEventStream, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { registerCustomApi, unregisterCustomApis } from "@oh-my-pi/pi-ai/api-registry";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { makePreparation, SPLIT_TURN, textReply } from "./helpers/tagent2";

const api = "one-off-summary-test";

afterEach(() => unregisterCustomApis(api));

test("a registered provider can tell every compaction summary from a live turn", async () => {
	const requests: SimpleStreamOptions[] = [];
	registerCustomApi(
		api,
		(_model, _context, options) => {
			requests.push(options ?? {});
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: "stop", message: textReply("Summary") });
			return stream;
		},
		api,
	);
	const model = { ...getBundledModel("google", "gemini-2.5-flash"), api };

	await compact(makePreparation(SPLIT_TURN), model, "key", undefined, undefined, {
		sessionId: "live-conversation",
		oneshotRetry: false,
	});

	// History, split-turn prefix and display summary: a stateful provider must keep all three off the live session.
	expect(requests.map(request => request.oneOff)).toEqual([true, true, true]);
});

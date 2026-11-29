import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import {
	type CompactionPreparation,
	type CompactionSettings,
	DEFAULT_COMPACTION_SETTINGS,
} from "@oh-my-pi/pi-agent-core/compaction";
import type { AssistantMessage, Model } from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import * as snapcompact from "@oh-my-pi/snapcompact";
import { vi } from "bun:test";
import { createAssistantMessage } from "../helpers";

/** Text that only history summary requests carry. */
export const HISTORY_TEXT = "history msg";
/** Text that only the turn-prefix summary request carries. */
export const TURN_PREFIX_TEXT = "turn prefix msg";

export const sonnet = (): Model => getBundledModel("anthropic", "claude-sonnet-4-5");

export const userMessage = (text: string, timestamp = Date.now()): AgentMessage => ({
	role: "user",
	content: text,
	timestamp,
});

export const textReply = (text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage =>
	createAssistantMessage([{ type: "text", text }], stopReason);

/** Spies `completeSimple` to always resolve `reply` (a "summary" text answer by default). */
export const spyComplete = (reply: AssistantMessage = textReply("summary")) =>
	vi.spyOn(ai, "completeSimple").mockResolvedValue(reply);

/** Fields that turn the default preparation into a split turn with a turn-prefix request. */
export const SPLIT_TURN = { isSplitTurn: true, turnPrefixMessages: [userMessage(TURN_PREFIX_TEXT)] };

/** A local (non-remote) compaction preparation: one history exchange, one recent message, no split turn. */
export function makePreparation(
	overrides: Partial<CompactionPreparation> = {},
	settings: Partial<CompactionSettings> = {},
): CompactionPreparation {
	return {
		firstKeptEntryId: "kept-1",
		messagesToSummarize: [userMessage(HISTORY_TEXT), textReply("history reply")],
		turnPrefixMessages: [],
		recentMessages: [userMessage("recent msg")],
		isSplitTurn: false,
		tokensBefore: 12_345,
		fileOps: snapcompact.createFileOps(),
		settings: { ...DEFAULT_COMPACTION_SETTINGS, remoteEnabled: false, ...settings },
		...overrides,
	};
}

export interface CapturedRequest {
	url: string;
	headers: Headers;
	body: Record<string, unknown>;
}

/** A `fetch` stub that records each request and answers with `response` as JSON. */
export function captureFetch(response: unknown) {
	const requests: CapturedRequest[] = [];
	const fetch = async (input: string | URL | Request, init?: RequestInit) => {
		requests.push({
			url: String(input),
			headers: new Headers(init?.headers),
			body: JSON.parse(String(init?.body)) as Record<string, unknown>,
		});
		return Response.json(response);
	};
	return { fetch, requests };
}

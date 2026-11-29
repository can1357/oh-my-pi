import { expect, it } from "bun:test";
import { normalizeResponsesToolCallId } from "@oh-my-pi/pi-ai/utils";

it("preserves opaque call IDs while shortening oversized Responses item IDs", () => {
	const callId = `googleai-ts1:${"a".repeat(80)}.signature`;
	const { callId: actual, itemId } = normalizeResponsesToolCallId(`${callId}|fcr_${"b".repeat(120)}`);
	expect(actual).toBe(callId);
	expect(itemId).toStartWith("fcr_");
	expect(itemId.length).toBeLessThanOrEqual(64);
});

it.each([
	["fcr_12345", "fc"],
	["ctc_12345", "ctc"],
] as const)("preserves valid Responses item ID %s", (itemId, prefix) => {
	expect(normalizeResponsesToolCallId(`call_abc|${itemId}`, prefix)).toEqual({ callId: "call_abc", itemId });
});

it.each([
	["call_abc", "fc"],
	["call_abc|item_legacy", "fc"],
	["call_abc|legacy", "fc"],
	["call_abc|fc_legacy", "ctc"],
] as const)("assigns Responses ID %s a %s item ID", (input, prefix) => {
	const { callId, itemId } = normalizeResponsesToolCallId(input, prefix);
	expect(callId).toBe("call_abc");
	expect(itemId).toStartWith(`${prefix}_`);
});

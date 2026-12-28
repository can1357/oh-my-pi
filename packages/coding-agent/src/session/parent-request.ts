import { isRecord } from "@oh-my-pi/pi-utils";

/**
 * Custom session entry the harness appends when a subagent's own parent messages it, over IRC or by steering a vibe
 * worker; extensions cannot write it. The message itself proves nothing: `pi.sendMessage` can give one any
 * `customType` and `details`.
 */
export const PARENT_REQUEST_ENTRY = "parent-request";

/** What a subagent's parent asked of it after the assignment. */
export interface ParentRequest {
	text: string;
	timestamp: number;
}

/** Whether a custom entry's `data` has the {@link ParentRequest} shape. */
export function isParentRequest(value: unknown): value is ParentRequest {
	return isRecord(value) && typeof value.text === "string" && typeof value.timestamp === "number";
}

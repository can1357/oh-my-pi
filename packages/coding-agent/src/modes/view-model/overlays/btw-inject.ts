/** Labels a steering prompt that has not been sent yet. */
export const BTW_INJECT_LABEL = "Send as steer";

/** Labels a sent steering prompt: it went to the agent whose chat the answer is in. */
export const BTW_INJECTED_LABEL = "Sent to the agent";

/** A displayed `<inject>` block: still sendable, or sent. Blocks in neither state render as plain text. */
export type BtwInjectState = "pending" | "sent";

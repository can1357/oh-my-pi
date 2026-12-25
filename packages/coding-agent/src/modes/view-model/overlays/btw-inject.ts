/** Labels a steering prompt that has not been sent yet. */
export const BTW_INJECT_LABEL = "Send drafted request";

/** Labels sending a topic's every question and answer, next to {@link BTW_INJECT_LABEL}. */
export const BTW_STEER_LABEL = "Send whole side chat";

/** Labels a sent steering prompt. */
export const BTW_INJECTED_LABEL = "Sent to main";

/** A displayed `<inject>` block: still sendable, or sent. Blocks in neither state render as plain text. */
export type BtwInjectState = "pending" | "sent";

/** Enter and the approve key are ignored this long after mount, so a key sent as the prompt appears cannot answer it. */
export const APPROVE_ARM_MS = 500;

/**
 * A key that queued the draft approves only after resting this long. Most terminals report a held key as plain
 * presses, the first after the system's initial repeat delay: 660 ms by default on X11, up to 1.8 s on macOS.
 */
export const QUEUE_REST_MS = 2_000;

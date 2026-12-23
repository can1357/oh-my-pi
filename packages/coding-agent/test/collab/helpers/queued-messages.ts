import { replicationByteLength } from "@oh-my-pi/pi-coding-agent/collab/replication-shrink";

/** The queued-message lists of a collab `state` frame (`SessionState.queuedMessages`). */
export interface QueuedMessageLists {
	steering: string[];
	followUp: string[];
	liveSteered: number;
}

/** What a list ends with when `boundQueuedMessages` cut it for size. */
export const CUT_MARKER = /^…\[\d+ items elided for collab session\]$/;

/** Whether either list was cut for size. */
export function listsWereCut(lists: QueuedMessageLists): boolean {
	return [...lists.steering, ...lists.followUp].some(text => CUT_MARKER.test(text));
}

/**
 * Lists whose JSON encodes to exactly `bytes`: texts of 2000 characters (2003 encoded bytes each, quotes and comma
 * included) alternating over both lists from steering, or all in steering beside a fixed `followUp`. The last text of
 * `padded`, by default the list that got the last text, is extended by the bytes still missing.
 */
export function queueEncodingTo(
	bytes: number,
	options: { padded?: "steering" | "followUp"; followUp?: string[] } = {},
): QueuedMessageLists {
	const queue: QueuedMessageLists = { steering: [], followUp: options.followUp ?? [], liveSteered: 0 };
	let last = queue.steering;
	// Lists of strings always serialize, so the length is never null here.
	for (let i = 0; replicationByteLength(queue)! + 2003 <= bytes; i++) {
		last = options.followUp === undefined && i % 2 === 1 ? queue.followUp : queue.steering;
		last.push("x".repeat(2000));
	}
	const list = options.padded === undefined ? last : queue[options.padded];
	list[list.length - 1] += "x".repeat(bytes - replicationByteLength(queue)!);
	return queue;
}

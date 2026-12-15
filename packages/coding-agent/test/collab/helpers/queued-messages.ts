/** The queued-message lists of a collab `state` frame (`SessionState.queuedMessages`). */
export interface QueuedMessageLists {
	steering: string[];
	followUp: string[];
	liveSteered: number;
}

const encodedBytes = (value: unknown): number => Buffer.byteLength(JSON.stringify(value));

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
	for (let i = 0; encodedBytes(queue) + 2003 <= bytes; i++) {
		last = options.followUp === undefined && i % 2 === 1 ? queue.followUp : queue.steering;
		last.push("x".repeat(2000));
	}
	const list = options.padded === undefined ? last : queue[options.padded];
	list[list.length - 1] += "x".repeat(bytes - encodedBytes(queue));
	return queue;
}

import type { AgentEvent, AgentMessage } from "./types";

export interface InputOccurrence {
	readonly message: AgentMessage;
	disposition: "pending" | "recorded" | "withdrawn" | "released";
}

const batches = new WeakMap<readonly AgentMessage[], readonly InputOccurrence[]>();
const inputEvents = new WeakMap<AgentEvent, InputOccurrence>();
const terminalEvents = new WeakMap<AgentEvent, ReadonlyMap<number, InputOccurrence>>();
const journals = new WeakMap<object, Map<number, InputOccurrence>>();
const undeliveredChecks = new WeakMap<(message: AgentMessage) => boolean, (occurrence: InputOccurrence) => boolean>();

export function createInputOccurrence(message: AgentMessage): InputOccurrence {
	return { message, disposition: "pending" };
}

export function bindInputOccurrences(messages: readonly AgentMessage[], occurrences: readonly InputOccurrence[]): void {
	batches.set(messages, occurrences);
}

/** Hands a batch's provenance over once: an array a host keeps and reuses later starts fresh occurrences. */
export function takeInputOccurrences(messages: readonly AgentMessage[]): readonly InputOccurrence[] {
	const occurrences = batches.get(messages);
	if (!occurrences) return messages.map(message => createInputOccurrence(message));
	batches.delete(messages);
	return occurrences;
}

export function peekInputOccurrences(messages: readonly AgentMessage[]): readonly InputOccurrence[] {
	return batches.get(messages) ?? messages.map(message => createInputOccurrence(message));
}

export function appendInputOccurrences(target: AgentMessage[], occurrences: readonly InputOccurrence[]): void {
	const existing = [...takeInputOccurrences(target), ...occurrences];
	target.push(...occurrences.map(occurrence => occurrence.message));
	batches.set(target, existing);
}

/** Lets the loop ask an agent about one exact acquisition behind its message-level `isUndeliveredQueuedMessage`. */
export function bindUndeliveredCheck(
	callback: (message: AgentMessage) => boolean,
	check: (occurrence: InputOccurrence) => boolean,
): void {
	undeliveredChecks.set(callback, check);
}

export function undeliveredCheck(
	callback: ((message: AgentMessage) => boolean) | undefined,
): ((occurrence: InputOccurrence) => boolean) | undefined {
	return callback && undeliveredChecks.get(callback);
}

export function inputJournal(owner: object): Map<number, InputOccurrence> {
	let journal = journals.get(owner);
	if (!journal) {
		journal = new Map();
		journals.set(owner, journal);
	}
	return journal;
}

export function bindInputEvent(event: AgentEvent, occurrence: InputOccurrence): void {
	inputEvents.set(event, occurrence);
}

export function inputEventOccurrence(event: AgentEvent): InputOccurrence | undefined {
	return inputEvents.get(event);
}

export function bindTerminalOccurrences(event: AgentEvent, journal: ReadonlyMap<number, InputOccurrence>): void {
	if (journal.size > 0) terminalEvents.set(event, new Map(journal));
}

export function terminalOccurrence(event: AgentEvent, index: number): InputOccurrence | undefined {
	return terminalEvents.get(event)?.get(index);
}

export function removeInputOccurrences(
	messages: AgentMessage[],
	journal: Map<number, InputOccurrence>,
	removed: ReadonlySet<InputOccurrence>,
): void {
	let target = 0;
	for (let index = 0; index < messages.length; index++) {
		const occurrence = journal.get(index);
		journal.delete(index);
		if (occurrence && removed.has(occurrence)) continue;
		messages[target] = messages[index];
		if (occurrence) journal.set(target, occurrence);
		target++;
	}
	messages.length = target;
}

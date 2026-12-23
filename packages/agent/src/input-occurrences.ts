import type { AgentEvent, AgentMessage } from "./types";

export interface InputOccurrence {
	readonly message: AgentMessage;
	disposition: "pending" | "recorded" | "withdrawn" | "released";
}

const batches = new WeakMap<readonly AgentMessage[], readonly InputOccurrence[]>();
const inputEvents = new WeakMap<AgentEvent, InputOccurrence>();
const terminalEvents = new WeakMap<AgentEvent, ReadonlyMap<number, InputOccurrence>>();
const journals = new WeakMap<object, Map<number, InputOccurrence>>();

export function createInputOccurrence(message: AgentMessage): InputOccurrence {
	return { message, disposition: "pending" };
}

export function bindInputOccurrences(messages: readonly AgentMessage[], occurrences: readonly InputOccurrence[]): void {
	batches.set(messages, occurrences);
}

export function inputOccurrences(messages: readonly AgentMessage[]): readonly InputOccurrence[] {
	return batches.get(messages) ?? messages.map(message => createInputOccurrence(message));
}

export function appendInputOccurrences(target: AgentMessage[], source: readonly AgentMessage[]): void {
	const existing = [...inputOccurrences(target), ...inputOccurrences(source)];
	target.push(...source);
	batches.set(target, existing);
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

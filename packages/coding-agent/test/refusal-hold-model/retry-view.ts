import type { State } from "./refusal-hold-model";
export interface RetryView {
	record: string;
	preserveFailedTurn: boolean;
	state: "pending" | "present" | "absent";
}
export function terminalGroupOwner(s: State, id: string): string {
	const record = s.conversation.records.find(o => o.id === id);
	if (record?.role !== "toolResult") return id;
	return (
		s.conversation.records.find(
			call =>
				call.role === "assistant" &&
				call.outcome !== undefined &&
				call.request === record.request &&
				call.toolCalls?.includes(record.toolCall!),
		)?.id ?? id
	);
}
export function retryAbsent(s: State, record: string): boolean {
	const owner = terminalGroupOwner(s, record);
	return s.conversation.retryViews?.some(view => view.record === owner && view.state === "absent") ?? false;
}
export function pendingRetryRecords(s: State, expected: readonly string[]): string[] {
	return (s.conversation.retryViews ?? [])
		.filter(view => view.state === "pending" && expected.includes(view.record))
		.map(view => view.record);
}
export function retryProjectionMatches(s: State, expected: readonly string[], actual: readonly string[]): boolean {
	const pending = new Set(pendingRetryRecords(s, expected));
	return (
		JSON.stringify(
			expected.filter(id => {
				const owner = terminalGroupOwner(s, id);
				return !pending.has(owner) || actual.includes(owner);
			}),
		) === JSON.stringify(actual)
	);
}
